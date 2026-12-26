//! Windows 应用身份与默认应用设置入口。

/// 为当前进程设置独立的 AppUserModelID（任务栏分组与通知身份）。
pub fn set_app_user_id(id: &str) {
    #[cfg(windows)] unsafe {
        let wide: Vec<u16> = id.encode_utf16().chain(Some(0)).collect();
        let _ = set_app_id(wide.as_ptr());
    }
    #[cfg(not(windows))] { let _ = id; }
}

#[cfg(windows)]
#[link(name = "shell32")]
extern "system" { fn SetCurrentProcessExplicitAppUserModelID(id: *const u16) -> i32; }

#[cfg(windows)]
unsafe fn set_app_id(id: *const u16) -> i32 { SetCurrentProcessExplicitAppUserModelID(id) }

/// 打开 Windows 官方「默认应用」设置页面。只带注册的 Capabilities 名称，
/// 不修改 UserChoice，也不绕过系统选择流程。
pub fn open_default_apps(app_capability: &str) -> Result<(), String> {
    #[cfg(windows)] {
        let target = format!("ms-settings:defaultapps?registeredAppUser={app_capability}");
        if shell_open(&target) { return Ok(()); }
        if shell_open("ms-settings:defaultapps") { return Ok(()); }
        Err("无法打开 Windows 默认应用设置".into())
    }
    #[cfg(not(windows))] { let _ = app_capability; Err("目前只支持 Windows".into()) }
}

#[cfg(windows)]
fn shell_open(target: &str) -> bool {
    #[link(name = "shell32")]
    extern "system" { fn ShellExecuteW(window: *mut std::ffi::c_void, operation: *const u16, file: *const u16, params: *const u16, dir: *const u16, show: i32) -> *mut std::ffi::c_void; }
    let op: Vec<u16> = "open".encode_utf16().chain(Some(0)).collect();
    let file: Vec<u16> = target.encode_utf16().chain(Some(0)).collect();
    let result = unsafe { ShellExecuteW(std::ptr::null_mut(), op.as_ptr(), file.as_ptr(), std::ptr::null(), std::ptr::null(), 1) };
    (result as isize) > 32
}
