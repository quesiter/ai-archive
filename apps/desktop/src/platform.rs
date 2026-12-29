//! Current-user integration. The GUI has no elevation requirement.
use std::{
    env,
    ffi::OsStr,
    io,
    mem::size_of,
    os::windows::ffi::OsStrExt,
    os::windows::io::AsRawHandle,
    process::Child,
    ptr::{null, null_mut},
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{
            CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, HANDLE,
            WAIT_OBJECT_0,
        },
        System::{JobObjects::*, Registry::*, Threading::*},
        UI::{Shell::ShellExecuteW, WindowsAndMessaging::*},
    },
};

fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain([0]).collect()
}

pub struct Handle(HANDLE);
// Only owned kernel event/job handles are wrapped here. Neither is thread-affine.
unsafe impl Send for Handle {}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}
impl Handle {
    fn new(raw: HANDLE) -> io::Result<Self> {
        if raw.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(raw))
        }
    }
    pub fn signalled(&self) -> bool {
        unsafe { WaitForSingleObject(self.0, 0) == WAIT_OBJECT_0 }
    }
}

const QUIT: *const u16 = w!("Local\\ChatArchive.Desktop.Stop");

pub fn instance(activate: bool) -> io::Result<Option<Handle>> {
    unsafe {
        let event = Handle::new(CreateEventW(null(), 1, 0, QUIT))?;
        if GetLastError() != ERROR_ALREADY_EXISTS {
            return Ok(Some(event));
        }
        if activate {
            let hwnd = FindWindowW(w!("ChatArchiveTrayWindow"), null());
            if !hwnd.is_null() {
                PostMessageW(hwnd, WM_APP + 42, 0, 0);
            }
        }
        Ok(None)
    }
}

pub fn quit() -> io::Result<()> {
    unsafe {
        let event = OpenEventW(EVENT_MODIFY_STATE, 0, QUIT);
        if event.is_null() && GetLastError() == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        let event = Handle::new(event)?;
        if SetEvent(event.0) == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

// A worker cannot keep accessing files or uploading after its desktop host dies.
pub fn child_job(child: &Child) -> io::Result<Handle> {
    unsafe {
        let job = Handle::new(CreateJobObjectW(null(), null()))?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
            || AssignProcessToJobObject(job.0, child.as_raw_handle()) == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }
}

const LOGIN: *const u16 = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
const PRODUCT: *const u16 = w!("ChatArchive");

fn login_command() -> io::Result<Vec<u16>> {
    let mut cmd = std::ffi::OsString::from("\"");
    cmd.push(env::current_exe()?);
    cmd.push("\" --background");
    Ok(wide(cmd))
}

pub fn autostart() -> bool {
    let Ok(expected) = login_command() else {
        return false;
    };
    let mut buf = vec![0u16; expected.len()];
    let mut bytes = (buf.len() * 2) as u32;
    unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            LOGIN,
            PRODUCT,
            RRF_RT_REG_SZ,
            null_mut(),
            buf.as_mut_ptr().cast(),
            &mut bytes,
        ) == 0
            && buf == expected
    }
}

pub fn set_autostart(enabled: bool) -> io::Result<()> {
    let cmd = login_command()?;
    if !enabled && !autostart() {
        return Ok(());
    }
    let mut key = null_mut();
    unsafe {
        let err = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            LOGIN,
            0,
            null(),
            0,
            KEY_SET_VALUE,
            null(),
            &mut key,
            null_mut(),
        );
        if err != 0 {
            return Err(io::Error::from_raw_os_error(err as i32));
        }
        let err = if enabled {
            RegSetValueExW(
                key,
                PRODUCT,
                0,
                REG_SZ,
                cmd.as_ptr().cast(),
                (cmd.len() * 2) as u32,
            )
        } else {
            RegDeleteValueW(key, PRODUCT)
        };
        RegCloseKey(key);
        if err != 0 {
            return Err(io::Error::from_raw_os_error(err as i32));
        }
    }
    Ok(())
}

pub fn open(target: impl AsRef<OsStr>) {
    unsafe {
        if ShellExecuteW(
            null_mut(),
            w!("open"),
            wide(target).as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        ) as isize
            <= 32
        {
            notify("无法打开所选项目，请检查默认浏览器或文件关联。");
        }
    }
}

pub fn notify(text: &str) {
    let text = wide(text);
    std::thread::spawn(move || unsafe {
        MessageBoxW(
            null_mut(),
            text.as_ptr(),
            w!("知言归藏 ChatArchive"),
            MB_ICONINFORMATION | MB_SETFOREGROUND,
        );
    });
}
