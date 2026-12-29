//! One WebView2 session per visible window. All callbacks execute on the
//! window's COM apartment, and retain only weak references to the session.
use super::REFRESH;
use crate::Action;
use std::{
    cell::{Cell, OnceCell, RefCell},
    env,
    path::PathBuf,
    rc::Rc,
    sync::mpsc::Sender,
    time::{Duration, Instant},
};
use webview2_com::{
    CoTaskMemPWSTR, CreateCoreWebView2ControllerCompletedHandler,
    CreateCoreWebView2EnvironmentCompletedHandler, DownloadStartingEventHandler,
    Microsoft::Web::WebView2::Win32::*, NavigationStartingEventHandler,
    NewWindowRequestedEventHandler, PermissionRequestedEventHandler, ProcessFailedEventHandler,
    WebMessageReceivedEventHandler,
};
use windows::{
    core::{Interface, Result, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{E_FAIL, HWND, RECT},
        System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
    },
};
use windows_sys::Win32::{
    Foundation::RECT as ClientRect,
    UI::WindowsAndMessaging::{
        GetClientRect, GetForegroundWindow, IsIconic, PostMessageW, WM_CLOSE,
    },
};

pub struct Apartment;

impl Apartment {
    pub fn init() -> Result<Self> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? }
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

pub enum Page {
    Pair,
    Recent,
}

pub struct Browser {
    hwnd: HWND,
    tx: Sender<Action>,
    controller: OnceCell<ICoreWebView2Controller>,
    document: OnceCell<ICoreWebView2>,
    created: Instant,
    failed: Cell<bool>,
    ready: Cell<bool>,
    pending_page: Cell<Option<Page>>,
    sent: RefCell<String>,
}

impl Drop for Browser {
    fn drop(&mut self) {
        if let Some(c) = self.controller.take() {
            let _ = unsafe { c.Close() };
        }
    }
}

impl Browser {
    pub fn open(hwnd: HWND, tx: Sender<Action>) -> Result<Rc<Self>> {
        let host = Rc::new(Self {
            hwnd,
            tx,
            controller: OnceCell::new(),
            document: OnceCell::new(),
            created: Instant::now(),
            failed: Cell::new(false),
            ready: Cell::new(false),
            pending_page: Cell::new(None),
            sent: RefCell::new(String::new()),
        });
        let weak = Rc::downgrade(&host);
        let callback = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
            move |result, environment| {
                if let Some(host) = weak.upgrade() {
                    if result
                        .and_then(|_| host.create_controller(environment.ok_or(E_FAIL)?))
                        .is_err()
                    {
                        host.report_error();
                    }
                }
                Ok(())
            },
        ));
        let data = env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or(E_FAIL)?
            .join("ChatArchive/Desktop/WebView2");
        unsafe {
            CreateCoreWebView2EnvironmentWithOptions(
                PCWSTR::null(),
                &HSTRING::from(data.as_os_str()),
                None,
                &callback,
            )?;
        }
        Ok(host)
    }

    fn report_error(&self) {
        self.failed.set(true);
        unsafe {
            PostMessageW(self.hwnd.0, REFRESH, 0, 0);
        }
    }

    fn create_controller(self: &Rc<Self>, environment: ICoreWebView2Environment) -> Result<()> {
        let weak = Rc::downgrade(self);
        let callback = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(
            move |result, controller| {
                if let Some(host) = weak.upgrade() {
                    if result
                        .and_then(|_| host.configure(controller.ok_or(E_FAIL)?))
                        .is_err()
                    {
                        host.report_error();
                    }
                } else if let Some(controller) = controller {
                    // WM_CLOSE may arrive while WebView2 is still starting.
                    let _ = unsafe { controller.Close() };
                }
                Ok(())
            },
        ));
        unsafe { environment.CreateCoreWebView2Controller(self.hwnd, &callback) }
    }

    fn configure(self: &Rc<Self>, controller: ICoreWebView2Controller) -> Result<()> {
        let controller = self.controller.get_or_init(|| controller);
        unsafe {
            controller
                .cast::<ICoreWebView2Controller4>()?
                .SetAllowExternalDrop(false)?;
            let page = controller.CoreWebView2()?;
            let settings = page.Settings()?.cast::<ICoreWebView2Settings4>()?;
            settings.SetIsWebMessageEnabled(true)?;
            settings.SetAreDevToolsEnabled(false)?;
            settings.SetAreBrowserAcceleratorKeysEnabled(false)?;
            settings.SetAreDefaultContextMenusEnabled(false)?;
            settings.SetAreDefaultScriptDialogsEnabled(false)?;
            settings.SetIsStatusBarEnabled(false)?;
            settings.SetAreHostObjectsAllowed(false)?;
            settings.SetIsPasswordAutosaveEnabled(false)?;
            settings.SetIsGeneralAutofillEnabled(false)?;
            settings.SetIsBuiltInErrorPageEnabled(false)?;
            Self::restrict_navigation(&page)?;

            let weak = Rc::downgrade(self);
            let mut token = 0;
            page.add_WebMessageReceived(
                &WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                    if let (Some(host), Some(args)) = (weak.upgrade(), args) {
                        host.receive(args)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            let weak = Rc::downgrade(self);
            page.add_ProcessFailed(
                &ProcessFailedEventHandler::create(Box::new(move |_, args| {
                    if let (Some(host), Some(args)) = (weak.upgrade(), args) {
                        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                        args.ProcessFailedKind(&mut kind)?;
                        if matches!(
                            kind,
                            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
                                | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                        ) {
                            host.report_error();
                        }
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            self.resize();
            let html = crate::desktop_html();
            page.NavigateToString(&HSTRING::from(html))?;
            let _ = self.document.set(page);
        }
        Ok(())
    }

    unsafe fn restrict_navigation(page: &ICoreWebView2) -> Result<()> {
        // The only top-level navigation is the host's own NavigateToString.
        // The inline document also denies subresource requests via CSP.
        let mut first = true;
        let mut token = 0;
        page.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut raw = PWSTR::null();
                    args.Uri(&mut raw)?;
                    let uri = CoTaskMemPWSTR::from(raw).to_string();
                    let embedded = uri == "about:blank" || uri.starts_with("data:text/html");
                    args.SetCancel(!first || !embedded)?;
                    first = false;
                }
                Ok(())
            })),
            &mut token,
        )?;
        page.add_FrameNavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.SetCancel(true)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        page.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.SetHandled(true)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        page.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        page.cast::<ICoreWebView2_4>()?.add_DownloadStarting(
            &DownloadStartingEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.SetCancel(true)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        Ok(())
    }

    unsafe fn receive(&self, args: ICoreWebView2WebMessageReceivedEventArgs) -> Result<()> {
        let mut source = PWSTR::null();
        args.Source(&mut source)?;
        if CoTaskMemPWSTR::from(source).to_string() != "about:blank" {
            return Ok(());
        }
        let mut raw = PWSTR::null();
        args.TryGetWebMessageAsString(&mut raw)?;
        let message = CoTaskMemPWSTR::from(raw).to_string();
        if message.len() > 8192 {
            return Ok(());
        }
        let Ok(data) = serde_json::from_str::<serde_json::Value>(&message) else {
            return Ok(());
        };
        match data.get("action").and_then(|a| a.as_str()) {
            Some("ready") => {
                self.ready.set(true);
                self.sent.borrow_mut().clear();
                PostMessageW(self.hwnd.0, REFRESH, 0, 0);
                self.focus();
            }
            Some("hide") => {
                PostMessageW(self.hwnd.0, WM_CLOSE, 0, 0);
            }
            Some(_) if self.ready.get() => crate::handle_message(&message, &self.tx),
            _ => {}
        }
        Ok(())
    }

    pub fn request_page(&self, page: Page) {
        self.pending_page.set(Some(page));
    }

    pub fn publish(&self, json: String) -> Result<()> {
        if self.failed.get()
            || (!self.ready.get() && self.created.elapsed() > Duration::from_secs(20))
        {
            return Err(E_FAIL.into());
        }
        let Some(page) = self.document.get().filter(|_| self.ready.get()) else {
            return Ok(());
        };
        if *self.sent.borrow() != json {
            unsafe {
                page.PostWebMessageAsJson(&HSTRING::from(&json))?;
            }
            self.sent.replace(json);
        }
        if let Some(target) = self.pending_page.take() {
            let message = match target {
                Page::Pair => r#"{"page":"pair"}"#,
                Page::Recent => r#"{"page":"recent"}"#,
            };
            unsafe {
                page.PostWebMessageAsJson(&HSTRING::from(message))?;
            }
        }
        Ok(())
    }

    pub fn resize(&self) {
        let Some(c) = self.controller.get() else {
            return;
        };
        unsafe {
            let visible = IsIconic(self.hwnd.0) == 0;
            let mut r = ClientRect::default();
            if visible && GetClientRect(self.hwnd.0, &mut r) != 0 {
                let _ = c.SetBounds(RECT {
                    left: 0,
                    top: 0,
                    right: r.right,
                    bottom: r.bottom,
                });
            }
            let _ = c.SetIsVisible(visible);
        }
    }

    pub fn moved(&self) {
        if let Some(c) = self.controller.get() {
            let _ = unsafe { c.NotifyParentWindowPositionChanged() };
        }
    }

    pub fn focus(&self) {
        // Creating a WebView is asynchronous; the user may have switched away.
        if let Some(c) = self
            .controller
            .get()
            .filter(|_| unsafe { GetForegroundWindow() == self.hwnd.0 })
        {
            let _ = unsafe { c.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC) };
        }
    }
}
