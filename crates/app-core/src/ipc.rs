//! 单实例与本地进程间通信：Windows 命名互斥量 + 命名管道。
//! 只在当前用户会话内按固定管道名转发「打开哪些文件」这类明确消息，
//! 不监听网络、不执行自由命令。非 Windows 平台退化为总是取得实例。
use std::path::PathBuf;

const PIPE_BUFFER: usize = 64 * 1024;

#[derive(Debug, PartialEq, Clone)]
pub struct Forward {
    pub paths: Vec<PathBuf>,
    pub start: Option<f64>,
    pub page: Option<u32>,
}

impl Forward {
    pub fn encode(&self) -> String {
        let paths: Vec<String> = self.paths.iter().map(|path| path.to_string_lossy().into_owned()).collect();
        serde_json::json!({ "paths": paths, "start": self.start, "page": self.page }).to_string()
    }

    pub fn decode(text: &str) -> Option<Forward> {
        let value: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
        let paths = value["paths"].as_array()?.iter().filter_map(|item| item.as_str()).map(PathBuf::from).collect::<Vec<_>>();
        if value["paths"].as_array().map(Vec::is_empty).unwrap_or(true) { return None; }
        let start = value["start"].as_f64().filter(|n| n.is_finite() && *n >= 0.0);
        let page = value["page"].as_u64().filter(|n| *n >= 1).map(|n| n as u32);
        Some(Forward { paths, start, page })
    }
}

/// 取得当前用户的单实例所有权。返回 `None` 表示已有实例在运行。
pub struct InstanceGuard {
    #[cfg(windows)]
    handle: *mut std::ffi::c_void,
}

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        pub fn CreateMutexW(attrs: *mut c_void, initial: i32, name: *const u16) -> *mut c_void;
        pub fn GetLastError() -> u32;
        pub fn CloseHandle(handle: *mut c_void) -> i32;
        pub fn CreateNamedPipeW(name: *const u16, open_mode: u32, pipe_mode: u32, max_instances: u32,
            out_size: u32, in_size: u32, default_timeout: u32, security: *mut c_void) -> *mut c_void;
        pub fn ConnectNamedPipe(handle: *mut c_void, overlapped: *mut c_void) -> i32;
        pub fn DisconnectNamedPipe(handle: *mut c_void) -> i32;
        pub fn GetNamedPipeClientProcessId(handle: *mut c_void, pid: *mut u32) -> i32;
        pub fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        pub fn QueryFullProcessImageNameW(handle: *mut c_void, flags: u32, name: *mut u16, len: *mut u32) -> i32;
        pub fn ReadFile(handle: *mut c_void, buffer: *mut u8, len: u32, read: *mut u32, overlapped: *mut c_void) -> i32;
    }
    pub fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() }
    pub fn pipe_path(name: &str) -> String { format!(r"\\.\pipe\{name}") }
    pub const ERROR_ALREADY_EXISTS: u32 = 183;
    pub const INVALID_HANDLE: *mut c_void = -1isize as *mut c_void;
    pub const PIPE_ACCESS_DUPLEX: u32 = 3;
    pub const PIPE_UNLIMITED_INSTANCES: u32 = 255;
}

impl InstanceGuard {
    pub fn acquire(mutex_name: &str) -> Result<Option<InstanceGuard>, String> {
        #[cfg(windows)] {
            let wide = win::wide(mutex_name);
            let handle = unsafe { win::CreateMutexW(std::ptr::null_mut(), 0, wide.as_ptr()) };
            if handle.is_null() { return Err("无法创建单实例锁".into()); }
            if unsafe { win::GetLastError() } == win::ERROR_ALREADY_EXISTS {
                unsafe { win::CloseHandle(handle); }
                return Ok(None);
            }
            Ok(Some(InstanceGuard { handle }))
        }
        #[cfg(not(windows))] { let _ = mutex_name; Ok(Some(InstanceGuard {})) }
    }
}

impl Drop for InstanceGuard {
    fn drop(&mut self) {
        #[cfg(windows)] unsafe { win::CloseHandle(self.handle); }
    }
}

/// 把一条消息发给已经运行的实例。返回 false 表示没有可连接的实例。
#[cfg(windows)]
pub fn send_message(pipe_name: &str, message: &str) -> bool {
    use std::io::Write;
    let path = win::pipe_path(pipe_name);
    for _ in 0..5 {
        match std::fs::OpenOptions::new().read(true).write(true).open(&path) {
            Ok(mut stream) => {
                let mut payload = message.as_bytes().to_vec();
                payload.push(b'\n');
                return stream.write_all(&payload).is_ok();
            }
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(30)),
        }
    }
    false
}

#[cfg(not(windows))]
pub fn send_message(_pipe_name: &str, _message: &str) -> bool { false }

/// 启动管道服务线程，逐条把收到的文本交给回调。线程随进程退出结束。
#[cfg(windows)]
pub fn serve(pipe_name: &str, on_message: impl Fn(String) + Send + 'static) -> Result<(), String> {
    let player_request = pipe_name == "xiaozhu-learning-player";
    let wide = win::wide(&win::pipe_path(pipe_name));
    std::thread::Builder::new().name("xiaozhu-ipc".into()).spawn(move || loop {
        let handle = unsafe {
            win::CreateNamedPipeW(wide.as_ptr(), win::PIPE_ACCESS_DUPLEX, 8, win::PIPE_UNLIMITED_INSTANCES,
                PIPE_BUFFER as u32, PIPE_BUFFER as u32, 0, std::ptr::null_mut())
        };
        if handle.is_null() || handle == win::INVALID_HANDLE { std::thread::sleep(std::time::Duration::from_millis(100)); continue; }
        let connected = unsafe { win::ConnectNamedPipe(handle, std::ptr::null_mut()) } != 0 || unsafe { win::GetLastError() } == 535;
        if connected {
            let mut buffer = vec![0u8; PIPE_BUFFER];
            let mut read = 0u32;
            let ok = unsafe { win::ReadFile(handle, buffer.as_mut_ptr(), buffer.len() as u32, &mut read, std::ptr::null_mut()) } != 0;
            if ok && read > 0 && (!player_request || from_player(handle)) {
                let text = String::from_utf8_lossy(&buffer[..read as usize]).into_owned();
                for line in text.lines().filter(|line| !line.trim().is_empty()) { on_message(line.to_string()); }
            }
            unsafe { win::DisconnectNamedPipe(handle); }
        }
        unsafe { win::CloseHandle(handle); }
    }).map(|_| ()).map_err(|_| "无法启动本地消息监听".to_string())
}

#[cfg(windows)]
fn from_player(pipe: *mut std::ffi::c_void) -> bool {
    let mut pid = 0;
    let mut name = [0u16; 32768];
    let mut len = name.len() as u32;
    unsafe {
        if win::GetNamedPipeClientProcessId(pipe, &mut pid) == 0 { return false; }
        let process = win::OpenProcess(0x1000, 0, pid);
        if process.is_null() { return false; }
        let ok = win::QueryFullProcessImageNameW(process, 0, name.as_mut_ptr(), &mut len);
        win::CloseHandle(process);
        if ok == 0 { return false; }
    }
    let path = String::from_utf16_lossy(&name[..len as usize]);
    matches!(path.rsplit('\\').next().unwrap_or("").to_lowercase().as_str(),
        "xiaozhu-player.exe" | "小注播放器.exe")
}

#[cfg(not(windows))]
pub fn serve(_pipe_name: &str, _on_message: impl Fn(String) + Send + 'static) -> Result<(), String> { Ok(()) }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forward_message_round_trips_with_cjk_and_spaces() {
        let message = Forward {
            paths: vec![PathBuf::from(r"D:\课程 资料\第一集 (1).mkv"), PathBuf::from(r"D:\a\b.mp4")],
            start: Some(12.5),
            page: None,
        };
        let decoded = Forward::decode(&message.encode()).unwrap();
        assert_eq!(decoded, message);
        assert!(Forward::decode("{\"paths\":[]}").is_none());
        assert!(Forward::decode("not json").is_none());
        assert!(Forward::decode("{\"paths\":[\"a\"],\"start\":-3}").unwrap().start.is_none());
    }

    #[cfg(windows)]
    #[test]
    fn second_instance_is_detected_and_message_is_delivered() {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let mutex = format!("Local\\XiaozhuIpcTest-{}-{stamp}", std::process::id());
        let pipe = format!("xiaozhu-ipc-test-{}-{stamp}", std::process::id());
        let guard = InstanceGuard::acquire(&mutex).unwrap();
        assert!(guard.is_some(), "第一个实例应取得锁");
        assert!(InstanceGuard::acquire(&mutex).unwrap().is_none(), "第二个实例必须看到已有实例");
        let (tx, rx) = std::sync::mpsc::channel();
        serve(&pipe, move |text| { let _ = tx.send(text); }).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(120));
        let forward = Forward { paths: vec![PathBuf::from(r"D:\中文 路径\a.mp4")], start: None, page: Some(3) };
        assert!(send_message(&pipe, &forward.encode()));
        let received = rx.recv_timeout(std::time::Duration::from_secs(3)).expect("应收到转发消息");
        assert_eq!(Forward::decode(&received).unwrap(), forward);
        drop(guard);
        assert!(InstanceGuard::acquire(&mutex).unwrap().is_some(), "释放后可重新取得锁");
    }
}
