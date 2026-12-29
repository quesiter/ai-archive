//! Native tray stays alive when the on-demand WebView2 window is closed.
#[path = "webhost.rs"]
mod webhost;
use crate::{Action, View};
use std::{
    cell::{Cell, RefCell},
    mem::size_of,
    ptr::{null, null_mut},
    rc::Rc,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::Sender,
        Arc, Mutex,
    },
};
use webhost::{Apartment, Browser, Page};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::Gdi::*,
        System::LibraryLoader::GetModuleHandleW,
        UI::{HiDpi::*, Shell::*, WindowsAndMessaging::*},
    },
};

const ACTIVATE: u32 = WM_APP + 42;
const TRAY: u32 = WM_APP + 43;
const NIN_KEYSELECT: u32 = NIN_SELECT | 1;
const REFRESH: u32 = WM_APP + 44;
const OPEN: i32 = 101;
const WEB: i32 = 104;
const RECENT: i32 = 105;
const PAIR: i32 = 106;
const PAUSE: i32 = 107;
const LOGS: i32 = 108;
const STARTUP: i32 = 109;
const EXIT: i32 = 110;

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

// The message loop owns this object for the entire lifetime of the HWND.
// Only the UI thread accesses it. Do not hold locks across window calls:
// SendMessage and the popup menu's nested loop can re-enter the window proc.
struct Ui {
    hwnd: HWND,
    icon: HICON,
    browser: RefCell<Option<Rc<Browser>>>,
    tip: RefCell<Option<String>>,
    version4: Cell<bool>,
    taskbar_created: u32,
    view: Arc<Mutex<View>>,
    tx: Sender<Action>,
    shutdown: Arc<AtomicBool>,
}

impl Ui {
    fn snapshot(&self) -> std::sync::MutexGuard<'_, View> {
        self.view.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn tray_data(&self) -> NOTIFYICONDATAW {
        NOTIFYICONDATAW {
            cbSize: size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: self.hwnd,
            uID: 1,
            ..Default::default()
        }
    }

    unsafe fn refresh(&self) {
        let status = self.snapshot().status.clone();
        let add = self.tip.borrow().is_none();
        if self.tip.borrow().as_ref() != Some(&status) {
            let mut data = self.tray_data();
            data.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP | NIF_SHOWTIP;
            data.hIcon = self.icon;
            data.uCallbackMessage = TRAY;
            let mut end = 0;
            for ch in format!("知言归藏 ChatArchive · {status}").chars() {
                if end + ch.len_utf16() >= data.szTip.len() {
                    break;
                }
                end += ch.encode_utf16(&mut data.szTip[end..]).len();
            }
            // Explorer may still be starting at sign-in. Retry failed adds on
            // the next tick and re-register after the TaskbarCreated broadcast.
            if Shell_NotifyIconW(if add { NIM_ADD } else { NIM_MODIFY }, &data) != 0 {
                if add {
                    data.Anonymous.uVersion = NOTIFYICON_VERSION_4;
                    self.version4
                        .set(Shell_NotifyIconW(NIM_SETVERSION, &data) != 0);
                }
                *self.tip.borrow_mut() = Some(status.clone());
            } else {
                self.tip.borrow_mut().take();
            }
        }
        if let Some(browser) = self.browser() {
            let snapshot = self.snapshot().to_json();
            if browser.publish(snapshot).is_err() {
                self.web_error();
            }
        }
    }

    // Release the RefCell borrow before making a COM call. COM may re-enter
    // the host window procedure during focus and layout changes.
    fn browser(&self) -> Option<Rc<Browser>> {
        self.browser.borrow().clone()
    }

    unsafe fn activate(&self, page: Option<Page>) {
        if IsIconic(self.hwnd) != 0 {
            ShowWindow(self.hwnd, SW_RESTORE);
        } else {
            ShowWindow(self.hwnd, SW_SHOW);
        }
        SetForegroundWindow(self.hwnd);
        let browser = if let Some(existing) = self.browser() {
            existing
        } else {
            let Ok(browser) =
                Browser::open(windows::Win32::Foundation::HWND(self.hwnd), self.tx.clone())
            else {
                self.web_error();
                return;
            };
            self.browser.replace(Some(browser.clone()));
            browser
        };
        if let Some(page) = page {
            browser.request_page(page);
        }
        self.refresh();
        browser.focus();
    }

    unsafe fn hide(&self) {
        ShowWindow(self.hwnd, SW_HIDE);
        drop(self.browser.take());
    }

    unsafe fn web_error(&self) {
        self.hide();
        crate::platform::notify("无法打开桌面界面，请检查 Microsoft Edge WebView2 运行时和本机存储空间。后台服务仍在运行。");
    }

    unsafe fn send(&self, action: Action) {
        if self.tx.send(action).is_err() {
            DestroyWindow(self.hwnd);
        }
    }

    unsafe fn menu(&self) {
        let (status, paused, needs_pairing, pairing, autostart) = {
            let view = self.snapshot();
            (
                view.status.replace('&', "&&"),
                view.paused,
                view.needs_pairing,
                view.pairing,
                view.autostart,
            )
        };
        let menu = CreatePopupMenu();
        if menu.is_null() {
            return;
        }
        let item = |id: i32, title: &str, flags| {
            AppendMenuW(menu, MF_STRING | flags, id as usize, wide(title).as_ptr());
        };
        item(0, &format!("知言归藏 · {status}"), MF_GRAYED);
        AppendMenuW(menu, MF_SEPARATOR, 0, null());
        item(OPEN, "打开知言归藏", 0);
        SetMenuDefaultItem(menu, OPEN as u32, 0);
        item(WEB, "打开管理页面", 0);
        item(RECENT, "最近同步", 0);
        item(
            PAIR,
            if needs_pairing {
                "配对本机…"
            } else {
                "重新配对…"
            },
            0,
        );
        item(
            PAUSE,
            if paused {
                "继续同步"
            } else {
                "暂停同步"
            },
            if pairing || needs_pairing {
                MF_GRAYED
            } else {
                0
            },
        );
        item(LOGS, "查看日志", 0);
        AppendMenuW(menu, MF_SEPARATOR, 0, null());
        item(
            STARTUP,
            "登录时自动启动",
            if autostart { MF_CHECKED } else { 0 },
        );
        item(EXIT, "退出知言归藏", 0);
        let mut p = POINT::default();
        GetCursorPos(&mut p);
        SetForegroundWindow(self.hwnd);
        let command = TrackPopupMenu(
            menu,
            TPM_RIGHTBUTTON | TPM_RETURNCMD,
            p.x,
            p.y,
            0,
            self.hwnd,
            null(),
        );
        DestroyMenu(menu);
        PostMessageW(self.hwnd, WM_NULL, 0, 0);
        match command {
            OPEN => self.activate(None),
            WEB => self.send(Action::OpenWeb),
            RECENT => self.activate(Some(Page::Recent)),
            PAIR => self.activate(Some(Page::Pair)),
            PAUSE => self.send(Action::TogglePause),
            LOGS => self.send(Action::OpenLogs),
            STARTUP => self.send(Action::ToggleAutostart),
            EXIT => {
                let _ = self.tx.send(Action::Exit);
                DestroyWindow(self.hwnd);
            }
            _ => {}
        }
    }
}

const STYLE: u32 = WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN;

unsafe fn work_area(hwnd: HWND) -> RECT {
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &mut info) != 0 {
        info.rcWork
    } else {
        RECT {
            right: GetSystemMetrics(SM_CXSCREEN),
            bottom: GetSystemMetrics(SM_CYSCREEN),
            ..Default::default()
        }
    }
}

unsafe fn outer_size(hwnd: HWND, width: i32, height: i32) -> POINT {
    let dpi = GetDpiForWindow(hwnd).max(96);
    let px = |value: i32| (value * dpi as i32 + 48) / 96;
    let mut r = RECT {
        right: px(width),
        bottom: px(height),
        ..Default::default()
    };
    AdjustWindowRectExForDpi(&mut r, STYLE, 0, 0, dpi);
    let work = work_area(hwnd);
    POINT {
        x: (r.right - r.left).min(work.right - work.left),
        y: (r.bottom - r.top).min(work.bottom - work.top),
    }
}

unsafe fn center(hwnd: HWND) {
    let work = work_area(hwnd);
    let size = outer_size(hwnd, 940, 640);
    SetWindowPos(
        hwnd,
        null_mut(),
        work.left + (work.right - work.left - size.x) / 2,
        work.top + (work.bottom - work.top - size.y) / 2,
        size.x,
        size.y,
        SWP_NOZORDER | SWP_NOACTIVATE,
    );
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    let Some(ui) = (GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const Ui).as_ref() else {
        return DefWindowProcW(hwnd, msg, wp, lp);
    };
    match msg {
        WM_TIMER if ui.shutdown.load(Ordering::Acquire) => {
            DestroyWindow(hwnd);
        }
        WM_TIMER | REFRESH => ui.refresh(),
        ACTIVATE => ui.activate(None),
        TRAY => match lp as u32 & 0xffff {
            NIN_SELECT | NIN_KEYSELECT => ui.activate(None),
            WM_LBUTTONUP if !ui.version4.get() => ui.activate(None),
            WM_RBUTTONUP if !ui.version4.get() => ui.menu(),
            WM_CONTEXTMENU => ui.menu(),
            _ => {}
        },
        WM_GETMINMAXINFO if lp != 0 => {
            (*(lp as *mut MINMAXINFO)).ptMinTrackSize = outer_size(hwnd, 620, 480);
        }
        WM_DPICHANGED if lp != 0 => {
            let r = &*(lp as *const RECT);
            SetWindowPos(
                hwnd,
                null_mut(),
                r.left,
                r.top,
                r.right - r.left,
                r.bottom - r.top,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
        WM_SIZE => {
            if let Some(browser) = ui.browser() {
                browser.resize();
            }
        }
        WM_MOVE => {
            if let Some(browser) = ui.browser() {
                browser.moved();
            }
        }
        WM_SETFOCUS => {
            if let Some(browser) = ui.browser() {
                browser.focus();
            }
        }
        WM_CLOSE => ui.hide(),
        WM_ENDSESSION if wp != 0 => {
            let _ = ui.tx.send(Action::Exit);
            DestroyWindow(hwnd);
        }
        WM_DESTROY => {
            drop(ui.browser.take());
            Shell_NotifyIconW(NIM_DELETE, &ui.tray_data());
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            PostQuitMessage(0);
        }
        _ if msg != 0 && msg == ui.taskbar_created => {
            ui.tip.borrow_mut().take();
            ui.refresh();
        }
        _ => return DefWindowProcW(hwnd, msg, wp, lp),
    }
    0
}

pub fn run(
    view: Arc<Mutex<View>>,
    tx: Sender<Action>,
    shutdown: Arc<AtomicBool>,
) -> Result<(), String> {
    let _apartment = Apartment::init().map_err(|error| error.to_string())?;
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let instance = GetModuleHandleW(null());
        let mut icon = LoadIconW(instance, 1 as _);
        if icon.is_null() {
            icon = LoadIconW(null_mut(), IDI_APPLICATION);
        }
        let class = WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            hInstance: instance,
            hIcon: icon,
            hCursor: LoadCursorW(null_mut(), IDC_ARROW),
            hbrBackground: GetSysColorBrush(COLOR_WINDOW),
            lpszClassName: w!("ChatArchiveTrayWindow"),
            ..Default::default()
        };
        if RegisterClassW(&class) == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let hwnd = CreateWindowExW(
            0,
            class.lpszClassName,
            w!("知言归藏 ChatArchive"),
            STYLE,
            0,
            0,
            0,
            0,
            null_mut(),
            null_mut(),
            instance,
            null(),
        );
        if hwnd.is_null() {
            return Err(std::io::Error::last_os_error().to_string());
        }
        ShowWindow(hwnd, SW_HIDE);
        if SetTimer(hwnd, 1, 1000, None) == 0 {
            let err = std::io::Error::last_os_error();
            DestroyWindow(hwnd);
            return Err(err.to_string());
        }
        let ui = Ui {
            hwnd,
            icon,
            browser: RefCell::new(None),
            tip: RefCell::new(None),
            version4: Cell::new(false),
            taskbar_created: RegisterWindowMessageW(w!("TaskbarCreated")),
            view,
            tx,
            shutdown,
        };
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, &ui as *const Ui as isize);
        center(hwnd);
        ui.refresh();
        if std::env::args_os().len() == 1 {
            ui.activate(None);
        }
        let mut msg = MSG::default();
        let result = loop {
            match GetMessageW(&mut msg, null_mut(), 0, 0) {
                -1 => break Err(std::io::Error::last_os_error().to_string()),
                0 => break Ok(()),
                _ => {}
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        };
        if IsWindow(hwnd) != 0 {
            DestroyWindow(hwnd);
        }
        UnregisterClassW(class.lpszClassName, instance);
        result
    }
}
