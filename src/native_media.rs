//! Desktop media adapter：只启动 ToolHub 登记的 mpv，播放源只有两种——
//! 本机文件选择器当场选中的文件，或经本机面板复核过目录授权的逻辑引用。
use std::{fs, io::{Read, Write}, path::{Path, PathBuf}, process::{Child, Command, Stdio}, sync::Mutex, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};
use serde_json::{json, Value};
use tauri::{Emitter, Manager, WebviewWindow};

#[derive(Default)]
pub struct MediaState {
    pub session: Mutex<Option<Session>>,
    /// 本机面板地址（含面板令牌）。只能来自进程启动参数或本机「再次打开」回调，
    /// 不接受前端传入：自动恢复的目录授权必须由面板自己判定。
    pub panel: Mutex<Option<String>>,
    pub control_revision: std::sync::atomic::AtomicU64,
    /// 原生层分配的打开序号。前端重载从 0 计数，不能拿来和这个序号比大小。
    pub open_serial: std::sync::atomic::AtomicU64,
    /// 仍允许装上播放器的那一次打开。0 表示当前没有可装载的打开。
    pub live_serial: std::sync::atomic::AtomicU64,
    pub live: Mutex<LiveOpen>,
    /// 独立播放器模式：mpv 走共享的受信依赖定位，不要求 ToolHub 环境变量；
    /// 打开源只接受本机真实文件（命令行/拖放/文件选择框），不经面板。
    pub standalone: std::sync::atomic::AtomicBool,
}

pub fn set_standalone(state: &MediaState, value: bool) {
    state.standalone.store(value, std::sync::atomic::Ordering::SeqCst);
}

#[derive(Default, Clone)]
pub struct LiveOpen {
    pub label: String,
    pub client: String,
    pub serial: u64,
}

pub fn set_panel(state: &MediaState, url: &str) {
    if let Ok(mut slot) = state.panel.lock() { *slot = Some(url.to_string()); }
}

fn publish_live(state: &MediaState, label: &str, client: &str) -> u64 {
    let serial = state.open_serial.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let mut live = state.live.lock().unwrap_or_else(|err| err.into_inner());
    *live = LiveOpen { label: label.to_string(), client: client.to_string(), serial };
    state.live_serial.store(serial, std::sync::atomic::Ordering::SeqCst);
    serial
}

/// 只取消这一次打开。后一次打开已经接手时，旧 client 不能把序号清掉。
fn cancel_live(state: &MediaState, label: &str, client: &str) -> bool {
    if client.is_empty() { return false; }
    let mut live = state.live.lock().unwrap_or_else(|err| err.into_inner());
    if live.label == label && live.client == client {
        live.client.clear();
        live.serial = 0;
        state.live_serial.store(0, std::sync::atomic::Ordering::SeqCst);
        return true;
    }
    false
}

fn cancel_live_window(state: &MediaState, label: &str) {
    let mut live = state.live.lock().unwrap_or_else(|err| err.into_inner());
    if live.label == label {
        live.client.clear();
        live.serial = 0;
        state.live_serial.store(0, std::sync::atomic::Ordering::SeqCst);
    }
}

fn check_control_revision(state: &MediaState, expected: Option<u64>) -> Result<(), String> {
    if expected.is_some_and(|value| value != state.control_revision.load(std::sync::atomic::Ordering::SeqCst)) {
        Err("连播已被暂停或关闭".into())
    } else { Ok(()) }
}

fn panel_url(state: &MediaState) -> Result<String, String> {
    state.panel.lock().ok().and_then(|slot| slot.clone())
        .ok_or_else(|| "桌面工作台还没有本机面板地址，请从小注开始菜单重新打开".to_string())
}

pub struct Session {
    id: u64,
    user_paused: bool,
    owner: String,
    host: isize,
    child: Child,
    pipe: fs::File,
    pending: Vec<u8>,
    observed: Value,
    source: PathBuf,
    request: u64,
    overlay_script: PathBuf,
}

fn registered_mpv() -> Result<PathBuf, String> {
    let root = std::env::var_os("XIAOZHU_TOOLHUB_ROOT").map(PathBuf::from)
        .filter(|root| root.is_absolute()).ok_or("ToolHub 未配置，无法读取播放器登记")?;
    let data = fs::read(root.join("updater/config.json")).map_err(|_| "ToolHub 播放器登记不可读")?;
    mpv_from_registration(&serde_json::from_slice(&data).map_err(|_| "ToolHub 登记格式错误")?)
}

fn mpv_from_registration(registration: &Value) -> Result<PathBuf, String> {
    let tools = registration["tools"].as_array().ok_or("ToolHub 登记缺少 tools")?;
    let matches: Vec<_> = tools.iter().filter(|tool| tool["id"].as_str() == Some("mpv")).collect();
    if matches.len() != 1 { return Err("请先在 ToolHub 运行登记中配置唯一的 mpv 工具".into()); }
    let path = PathBuf::from(matches[0]["cliPath"].as_str().ok_or("mpv 登记缺少 cliPath")?);
    if !path.is_absolute() || !path.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("mpv.exe")) {
        return Err("mpv 登记必须指向绝对路径的 mpv.exe".into());
    }
    if !path.is_file() { return Err("已登记的 mpv.exe 不存在".into()); }
    Ok(path)
}

fn check_window(window: &WebviewWindow) -> Result<(), String> {
    if !["main", "learning-workspace", "tool-media", "player"].contains(&window.label()) {
        return Err("播放器只能由桌面工作台调用".into());
    }
    Ok(())
}

fn input_window(label: &str) -> bool {
    ["main", "learning-workspace", "tool-media", "player"].contains(&label)
}

fn command_for(action: &str, value: Option<f64>) -> Result<Value, String> {
    match action {
        "pause" => Ok(json!(["set_property", "pause", true])),
        "resume" => Ok(json!(["set_property", "pause", false])),
        "toggle" => Ok(json!(["cycle", "pause"])),
        "fill" => Ok(json!(["set_property", "panscan", 1.0])),
        "fit" => Ok(json!(["set_property", "panscan", 0.0])),
        "seek" if value.is_some_and(|n| n.is_finite() && (0.0..=864000.0).contains(&n)) => Ok(json!(["seek", value.unwrap(), "absolute+exact"])),
        "speed" if value.is_some_and(|n| n.is_finite() && (0.25..=4.0).contains(&n)) => Ok(json!(["set_property", "speed", value.unwrap()])),
        "volume" if value.is_some_and(|n| n.is_finite() && (0.0..=100.0).contains(&n)) => Ok(json!(["set_property", "volume", value.unwrap()])),
        _ => Err("不支持的播放控制或参数超出范围".into()),
    }
}

fn adjust_volume<F>(delta: Option<f64>, mut exchange: F) -> Result<Value, String>
where F: FnMut(Value) -> Result<Value, String> {
    let delta = delta.filter(|n| n.is_finite() && n.fract() == 0.0 && (-100.0..=100.0).contains(n))
        .ok_or("音量增量必须是 -100 到 100 的整数")?;
    let before = exchange(json!(["get_property", "volume"]))?.as_f64()
        .filter(|n| n.is_finite()).ok_or("无法读取当前音量")?;
    let target = (before + delta).clamp(0.0, 100.0);
    exchange(json!(["set_property", "volume", target]))?;
    let after = exchange(json!(["get_property", "volume"]))?.as_f64()
        .filter(|n| n.is_finite()).ok_or("无法确认设置后的音量")?;
    if (after - target).abs() > 1.0 { return Err("音量设置未生效".into()); }
    Ok(json!({"before":before,"target":target,"after":after,
        "clamped":before + delta != target}))
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::{ffi::c_void, os::windows::process::CommandExt};
    type Hwnd = *mut c_void;
    #[repr(C)]
    struct Rect { left:i32, top:i32, right:i32, bottom:i32 }
    // 鼠标离开子窗口不会自动上报，必须登记一次性通知。
    #[repr(C)]
    struct TrackMouseEventData { cb_size:u32, flags:u32, hwnd:Hwnd, hover_time:u32 }
    type SubclassProc = unsafe extern "system" fn(Hwnd,u32,usize,isize,usize,usize)->isize;
    #[link(name="comctl32")]
    extern "system" {
        fn SetWindowSubclass(hwnd:Hwnd,proc:SubclassProc,id:usize,data:usize)->i32;
        fn RemoveWindowSubclass(hwnd:Hwnd,proc:SubclassProc,id:usize)->i32;
        fn DefSubclassProc(hwnd:Hwnd,message:u32,wparam:usize,lparam:isize)->isize;
    }
    #[link(name="user32")]
    extern "system" {
        fn TrackMouseEvent(track:*mut TrackMouseEventData)->i32;
    }
    const WM_MOUSEMOVE: u32 = 0x0200;
    const WM_LBUTTONDOWN: u32 = 0x0201;
    const WM_LBUTTONUP: u32 = 0x0202;
    const WM_MOUSEWHEEL: u32 = 0x020A;
    const WM_MOUSELEAVE: u32 = 0x02A3;
    const TME_LEAVE: u32 = 0x00000002;
    unsafe extern "system" fn media_input(hwnd:Hwnd,message:u32,wparam:usize,lparam:isize,id:usize,data:usize)->isize {
        let window = &*(data as *const WebviewWindow);
        if matches!(message,WM_MOUSEMOVE|WM_LBUTTONDOWN|WM_LBUTTONUP|WM_MOUSEWHEEL|WM_MOUSELEAVE) {
            if message==WM_MOUSEMOVE {
                let mut track=TrackMouseEventData{cb_size:std::mem::size_of::<TrackMouseEventData>() as u32,
                    flags:TME_LEAVE,hwnd,hover_time:0};
                unsafe { TrackMouseEvent(&mut track); }
            }
            let kind=match message {
                WM_MOUSEMOVE=>"move",
                WM_LBUTTONDOWN=>"down",
                WM_LBUTTONUP=>"up",
                WM_MOUSEWHEEL=>"wheel",
                _=>"leave",
            };
            // 滚轮的水平坐标是屏幕坐标，对控制栏无意义；只把增量交给宿主。
            let (x,y,delta)=if message==WM_MOUSEWHEEL {
                (0i32,0i32,((wparam>>16) as u16) as i16 as i32)
            } else if message==WM_MOUSELEAVE {
                (-1i32,-1i32,0i32)
            } else {
                ((lparam as u16) as i16 as i32,((lparam as usize>>16) as u16) as i16 as i32,0i32)
            };
            let mut bounds=Rect {left:0,top:0,right:0,bottom:0};
            if GetClientRect(hwnd,&mut bounds)!=0 {
                let _=window.emit_to(window.label(),"native-media-pointer",json!({
                    "kind":kind,"x":x,"y":y,"delta":delta,"left":wparam & 1 != 0,
                    "width":bounds.right,"height":bounds.bottom}));
            }
            // 抬起事件仍要吞掉，避免 mpv 把它当成自己的点击。
            if message==WM_LBUTTONUP { return 0; }
        }
        if message==0x0082 {
            RemoveWindowSubclass(hwnd,media_input,id);
            let result=DefSubclassProc(hwnd,message,wparam,lparam);
            drop(Box::from_raw(data as *mut WebviewWindow));
            return result;
        }
        DefSubclassProc(hwnd,message,wparam,lparam)
    }
    #[link(name="user32")]
    extern "system" {
        fn CreateWindowExW(ex: u32, class: *const u16, title: *const u16, style: u32,
            x: i32, y: i32, width: i32, height: i32, parent: Hwnd, menu: Hwnd, instance: Hwnd, param: Hwnd) -> Hwnd;
        fn DestroyWindow(hwnd: Hwnd) -> i32;
        fn ShowWindow(hwnd: Hwnd, command: i32) -> i32;
        fn SetWindowPos(hwnd: Hwnd, after: Hwnd, x: i32, y: i32, width: i32, height: i32, flags: u32) -> i32;
        fn GetClientRect(hwnd:Hwnd,rect:*mut Rect)->i32;
    }
    #[link(name="kernel32")]
    extern "system" { fn PeekNamedPipe(handle: Hwnd, buffer: Hwnd, size: u32, read: *mut u32, available: *mut u32, left: *mut u32) -> i32; }

    fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() }

    pub fn pick(window: &WebviewWindow) -> Result<Option<PathBuf>, String> {
        let owner = window.hwnd().map_err(|_| "桌面窗口不可用")?.0 as isize;
        let filter = "音视频\0*.mp4;*.mkv;*.webm;*.avi;*.mov;*.flv;*.m4v;*.wmv;*.mpeg;*.mpg;*.ts;*.m2ts;*.mp3;*.wav;*.flac;*.aac;*.m4a;*.ogg;*.opus;*.wma;*.ape\0\0";
        let files = crate::file_dialog::pick_files(owner, "选择音频或视频", filter, false)?;
        let Some(path) = files.into_iter().next() else { return Ok(None); };
        let extension = path.extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase();
        if !["mp4","mkv","webm","avi","mov","flv","m4v","wmv","mpeg","mpg","ts","m2ts","mp3","wav","flac","aac","m4a","ogg","opus","wma","ape"].contains(&extension.as_str()) || !path.is_file() {
            return Err("请选择支持的本地音视频文件".into());
        }
        Ok(Some(path))
    }

    fn create_host(window: &WebviewWindow) -> Result<isize,String> {
        let parent = window.hwnd().map_err(|_| "桌面窗口不可用")?.0;
        let class = wide("STATIC");
        let host = unsafe { CreateWindowExW(0, class.as_ptr(), std::ptr::null(), 0x40000000 | 0x04000000 | 0x02000000 | 0x00000100,
            0, 0, 1, 1, parent, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) };
        if host.is_null() { return Err("无法创建媒体窗格".into()); }
        if input_window(window.label()) {
            let pointer=Box::into_raw(Box::new(window.clone()));
            if unsafe { SetWindowSubclass(host,media_input,1,pointer as usize) }==0 {
                unsafe { drop(Box::from_raw(pointer));DestroyWindow(host); }
                return Err("无法建立视频鼠标输入通道".into());
            }
        }
        Ok(host as isize)
    }

    pub fn start(window: &WebviewWindow, executable: PathBuf, source: PathBuf, start: Option<f64>) -> Result<Session, String> {
        let (tx,rx)=std::sync::mpsc::channel();
        let ui=window.clone();
        window.run_on_main_thread(move || {
            let result=create_host(&ui);
            if let Err(std::sync::mpsc::SendError(Ok(host)))=tx.send(result) {
                unsafe { DestroyWindow(host as Hwnd); }
            }
        }).map_err(|_| "窗口已关闭")?;
        let host=rx.recv_timeout(Duration::from_secs(5)).map_err(|_| "创建播放窗口超时")?;
        let host=host?;
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let endpoint = format!(r"\\.\pipe\xiaozhu-media-{}-{nonce}", std::process::id());
        let seek = start.map(|value| format!("--start={value:.3}"));
        let overlay_script = std::env::temp_dir().join(format!("xiaozhu-player-{}-{nonce}.lua",std::process::id()));
        fs::write(&overlay_script,include_str!("player-overlay.lua")).map_err(|_| { destroy(host); "播放器浮层初始化失败" })?;
        let mut arguments: Vec<String> = ["--no-config", "--load-scripts=no", "--access-references=no", "--no-input-terminal",
            "--input-default-bindings=no", "--input-cursor=yes", "--input-vo-keyboard=yes", "--osc=no", "--osd-level=0", "--pause=yes", "--keep-open=yes", "--force-window=yes",
            "--save-position-on-quit=no", "--resume-playback=no"]
            .iter().map(|value| value.to_string()).collect();
        // 恢复位置用 --start，而不是启动后再 seek：mpv 还没加载完文件时 seek 会被丢掉。
        if window.label()=="player" { arguments.push("--idle=yes".into()); }
        if let Some(seek) = &seek { arguments.push(seek.clone()); }
        if input_window(window.label()) { arguments.push(format!("--script={}",overlay_script.to_string_lossy())); }
        arguments.push(format!("--wid={}", host as usize));
        arguments.push(format!("--input-ipc-server={endpoint}"));
        arguments.push("--".to_string());
        arguments.push(source.to_string_lossy().into_owned());
        let spawn = Command::new(executable).args(&arguments)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(0x08000000).spawn();
        let mut child = match spawn {
            Ok(child) => child,
            Err(_) => { destroy(host); return Err("已登记的播放器无法启动".into()); }
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        let pipe = loop {
            if let Ok(pipe) = fs::OpenOptions::new().read(true).write(true).open(&endpoint) { break Some(pipe); }
            if Instant::now() >= deadline || child.try_wait().ok().flatten().is_some() { break None; }
            std::thread::sleep(Duration::from_millis(20));
        };
        let Some(pipe) = pipe else {
            let _ = child.kill(); let _ = child.wait(); destroy(host);
            return Err("播放器控制连接未建立".into());
        };
        Ok(Session { id: 0, user_paused: false, owner: window.label().to_string(), host, child, pipe, request: 0, overlay_script, pending: Vec::new(), source, observed: Value::Null })
    }

    pub fn layout(session: &Session, rect: Option<(i32,i32,i32,i32)>) {
        let hwnd = session.host as Hwnd;
        unsafe {
            if let Some((x,y,w,h)) = rect {
                SetWindowPos(hwnd, std::ptr::null_mut(), x,y,w,h,0x0010);
                ShowWindow(hwnd,5);
            } else { ShowWindow(hwnd,0); }
        }
    }

    pub fn available(pipe: &fs::File) -> Result<u32,String> {
        use std::os::windows::io::AsRawHandle;
        let mut available=0;
        let ok=unsafe { PeekNamedPipe(pipe.as_raw_handle(),std::ptr::null_mut(),0,std::ptr::null_mut(),&mut available,std::ptr::null_mut()) };
        if ok == 0 { Err("播放器连接已断开".into()) } else { Ok(available) }
    }

    pub fn destroy(host: isize) {
        #[link(name="user32")]
        extern "system" { fn PostMessageW(hwnd:Hwnd,msg:u32,w:usize,l:isize)->i32; }
        unsafe { PostMessageW(host as Hwnd,0x0010,0,0); }
    }
}

impl Session {
    fn exchange(&mut self, command: Value) -> Result<Value,String> {
        self.send(command)?;
        self.reply(self.request, Instant::now()+Duration::from_secs(2))
    }

    fn send(&mut self,command:Value)->Result<(),String>{
        self.request+=1;
        let payload=json!({"command":command,"request_id":self.request}).to_string()+"\n";
        self.pipe.write_all(payload.as_bytes()).map_err(|_| "播放器连接写入失败".into())
    }

    fn reply(&mut self,id:u64,deadline:Instant)->Result<Value,String>{
        while Instant::now()<deadline {
            if let Some(end)=self.pending.iter().position(|b| *b==b'\n') {
                let line:Vec<_>=self.pending.drain(..=end).collect();
                let response:Value=serde_json::from_slice(&line).map_err(|_| "播放器回执无效")?;
                if response["event"]=="property-change" {
                    if let Some(name)=response["name"].as_str() {
                        self.observed[name]=response["data"].clone();
                    }
                    continue;
                }
                if response["request_id"].as_u64()!=Some(id) { continue; }
                return if response["error"]=="success" { Ok(response["data"].clone()) }
                    else { Err("播放器无法完成此操作".into()) };
            }
            if self.pending.len()>1024*1024 { self.pending.clear(); return Err("播放器回执过大".into()); }
            #[cfg(windows)]
            let available=win::available(&self.pipe)? as usize;
            #[cfg(not(windows))]
            let available:usize=0;
            if available==0 {
                if self.child.try_wait().ok().flatten().is_some() { return Err("播放器已退出".into()); }
                std::thread::sleep(Duration::from_millis(2)); continue;
            }
            let mut bytes=[0;8192];
            let n=self.pipe.read(&mut bytes[..available.min(8192)]).map_err(|_| "播放器连接读取失败")?;
            if n==0 { return Err("播放器连接已断开".into()); }
            self.pending.extend_from_slice(&bytes[..n]);
        }
        Err("播放器响应超时".into())
    }

    fn replace(&mut self,path:&Path,start:f64)->Result<(),String>{
        self.exchange(json!(["set_property","pause",true]))?;
        self.exchange(json!(["loadfile",path,"replace",-1,{"start":format!("{start:.3}")}]))?;
        let deadline=Instant::now()+Duration::from_secs(8);
        while Instant::now()<deadline {
            if self.exchange(json!(["get_property","path"])).ok().and_then(|p|p.as_str().map(PathBuf::from)).as_deref()==Some(path)
                && self.exchange(json!(["get_property","track-list"])).is_ok_and(|v|playable_track(&v))
                && self.exchange(json!(["get_property","time-pos"])).is_ok_and(|v|v.is_number()) {
                self.source=path.to_owned();
                return Ok(());
            }
            if self.exchange(json!(["get_property","idle-active"]))?==true { break; }
            std::thread::sleep(Duration::from_millis(15));
        }
        Err("无法加载媒体".into())
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _=self.child.kill(); let _=self.child.wait();
        #[cfg(windows)] win::destroy(self.host);
        let _ = fs::remove_file(&self.overlay_script);
    }
}

const AUDIO: [&str; 9] = ["mp3","wav","flac","aac","m4a","ogg","opus","wma","ape"];
const VIDEO: [&str; 12] = ["mp4","mkv","webm","avi","mov","flv","m4v","wmv","mpeg","mpg","ts","m2ts"];

fn media_kind(extension: &str) -> &'static str {
    if AUDIO.contains(&extension) { "audio" } else { "video" }
}

#[derive(Debug)]
struct MediaSource { path: PathBuf, kind: &'static str }

/// 打开前的最后一道检查：绝对路径、真实文件、白名单扩展名、大小与面板一致。
///
/// 面板已经做过目录开关 + realpath 检查；这里再查一遍是因为「逻辑引用 -> 真实路径」
/// 之间还有时间差（文件可能被移走/替换），且不能只相信调用方给出的路径。
fn check_source(path:&Path,size:Option<u64>)->Result<&'static str,String> {
    if !path.is_absolute() { return Err("请选择有效的本地音视频文件".into()); }
    let extension=path.extension().and_then(|value|value.to_str()).unwrap_or("").to_ascii_lowercase();
    if !AUDIO.contains(&extension.as_str()) && !VIDEO.contains(&extension.as_str()) {
        return Err("请选择支持的本地音视频文件".into());
    }
    let meta=fs::metadata(path).map_err(|_| "音视频文件已不存在或不可读".to_string())?;
    if !meta.is_file() { return Err("请选择有效的本地音视频文件".into()); }
    if let Some(expected)=size { if meta.len()!=expected { return Err("音视频文件在打开前发生了变化，请重试".into()); } }
    Ok(media_kind(&extension))
}

fn percent_encode(value:&str)->String {
    let mut out=String::with_capacity(value.len());
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(*byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// 解析面板地址：只接受本机回环 http，令牌取自 URL 查询串（由启动脚本注入）。
fn panel_credentials(url:&str)->Result<String,String> {
    let parsed:tauri::Url=url.parse().map_err(|_| "面板地址无效")?;
    if parsed.scheme()!="http" || parsed.host_str()!=Some("127.0.0.1") || parsed.port().is_none() {
        return Err("面板地址必须是本机回环 http 地址".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("面板地址不能包含凭据".into());
    }
    let token=parsed.query_pairs().find(|(key,_)|key=="t").map(|(_,value)|value.into_owned())
        .filter(|value|!value.is_empty()).ok_or("面板会话令牌缺失，请从小注开始菜单重新打开")?;
    Ok(token)
}

fn http_get_json(base:&str,token:&str,target:&str)->Result<Value,String> {
    use std::net::{SocketAddr,TcpStream};
    let parsed:tauri::Url=base.parse().map_err(|_| "面板地址无效")?;
    let port=parsed.port().filter(|_| parsed.host_str()==Some("127.0.0.1") && parsed.scheme()=="http")
        .ok_or("面板地址必须是本机回环 http 地址")?;
    let address=SocketAddr::from(([127,0,0,1],port));
    let mut stream=TcpStream::connect_timeout(&address,Duration::from_secs(2))
        .map_err(|_| "无法连接本机面板确认目录授权".to_string())?;
    stream.set_read_timeout(Some(Duration::from_secs(3))).ok();
    let request=format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-XZ-Panel: {token}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).map_err(|_| "无法向本机面板确认目录授权".to_string())?;
    let mut raw=Vec::new();
    std::io::Read::take(stream,65536u64).read_to_end(&mut raw).map_err(|_| "面板授权响应读取失败".to_string())?;
    let split=raw.windows(4).position(|window|window==b"\r\n\r\n").ok_or("面板授权响应无效")?;
    let head=String::from_utf8_lossy(&raw[..split]);
    let body:Value=serde_json::from_slice(&raw[split+4..]).map_err(|_| "面板授权响应格式错误".to_string())?;
    if !head.starts_with("HTTP/1.1 200") && !head.starts_with("HTTP/1.0 200") {
        let message=body["message"].as_str().unwrap_or("面板拒绝打开这个音视频");
        return Err(message.to_string());
    }
    Ok(body)
}

/// 学习会话恢复：把逻辑引用交给面板现查一次授权，再回到本地复核文件。
fn resolve_reference(base:&str,token:&str,reference:&str)->Result<MediaSource,String> {
    if reference.trim().is_empty() { return Err("请选择有效的本地音视频文件".into()); }
    let target=format!("/api/desktop/media/resolve?path={}",percent_encode(reference));
    let body=http_get_json(base,token,&target)?;
    if body["ok"]!=json!(true) { return Err("面板没有确认这个音视频的授权".into()); }
    let data=&body["data"];
    let path=PathBuf::from(data["absolute"].as_str().ok_or("面板未返回可播放的路径")?);
    // 大小由面板给出并在这里复核：授权之后文件被替换也能拦住。
    let kind=check_source(&path,data["size"].as_u64())?;
    Ok(MediaSource{path,kind})
}

#[tauri::command]
pub async fn native_media_open(window:WebviewWindow,reference:Option<String>,start:Option<f64>,if_control_revision:Option<u64>,client:Option<String>)->Result<Value,String>{
    check_window(&window)?;
    let serial=publish_live(&window.state::<MediaState>(),window.label(),client.as_deref().unwrap_or(""));
    tauri::async_runtime::spawn_blocking(move || {
        let app=window.app_handle().clone();
        open_worker(window,app.state::<MediaState>(),reference,start,if_control_revision,serial)
    }).await.map_err(|_| "播放任务异常退出".to_string())?
}

fn commit_media_switch(state: &MediaState, owner: Option<&str>, target: &str, revision: Option<u64>) -> Result<(),String> {
    check_control_revision(state, revision)?;
    if owner.is_some_and(|label| label != target) {
        if revision.is_some() { return Err("媒体已切换，原窗口已停止连播".into()); }
        // 主动切换时废弃原窗口已排队的续播，避免它反过来抢占新媒体。
        state.control_revision.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
    Ok(())
}

fn open_worker(window:WebviewWindow,state:tauri::State<MediaState>,reference:Option<String>,start:Option<f64>,if_control_revision:Option<u64>,serial:u64)->Result<Value,String>{
    let check_continuation = || check_control_revision(&state, if_control_revision);
    check_continuation()?;
    let executable=if state.standalone.load(std::sync::atomic::Ordering::SeqCst) {
        crate::mpv::resolve_installed(None)?
    } else { registered_mpv()? };
    #[cfg(windows)] {
        // 独立播放器（窗口标签 player）：reference 只作为本机文件路径处理，
        // 必须绝对路径、真实文件、扩展名在白名单内，不经过面板也不需要小注后台。
        // 工作台窗口维持原有两条入口：
        // 1) 带 reference：学习会话恢复/自然语言点播，必须先经面板复核目录授权；
        // 2) 不带 reference：本机文件选择器，属于用户当场做出的选择。
        let (source,kind)=if window.label()=="player" {
            let reference=reference.as_deref().ok_or("缺少要打开的音视频文件")?;
            let path=PathBuf::from(reference);
            if !path.is_absolute() { return Err("请选择有效的本地音视频文件".into()); }
            let kind=check_source(&path,None)?;
            (path,kind)
        } else { match reference.as_deref() {
            Some(reference)=>{
                let base=panel_url(&state)?;
                let token=panel_credentials(&base)?;
                let resolved=resolve_reference(&base,&token,reference)?;
                (resolved.path,resolved.kind)
            }
            None=>{
                let Some(picked)=win::pick(&window)? else { return Ok(Value::Null); };
                let kind=check_source(&picked,None)?;
                (picked,kind)
            }
        } };
        let title=source.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let resume=match start {
            Some(value) if value.is_finite() && (0.0..=864000.0).contains(&value) => Some(value),
            _=>None,
        };
        check_continuation()?;
        if state.live_serial.load(std::sync::atomic::Ordering::SeqCst) != serial {
            return Ok(json!({"stale": true}));
        }
        if window.label()=="player" && state.standalone.load(std::sync::atomic::Ordering::SeqCst) {
            let mut slot=state.session.lock().map_err(|_| "播放器状态不可用")?;
            if let Some(s)=slot.as_mut().filter(|s|s.owner==window.label()) {
                if s.child.try_wait().ok().flatten().is_none() {
                    let previous=s.source.clone();
                    let paused=s.exchange(json!(["get_property","pause"])).ok()==Some(json!(true));
                    let pos=s.exchange(json!(["get_property","time-pos"])).ok().and_then(|v|v.as_f64()).unwrap_or_default();
                    let result=s.replace(&source,resume.unwrap_or_default());
                    let stale=state.live_serial.load(std::sync::atomic::Ordering::SeqCst)!=serial;
                    if stale || result.is_err() {
                        if s.replace(&previous,pos).is_err() {
                            slot.take();
                            return Err("切换失败，原媒体也无法恢复，请重新打开".into());
                        }
                        s.exchange(json!(["set_property","pause",paused]))?;
                        if stale { return Ok(json!({"stale":true})); }
                        result?;
                    }
                    s.id=serial;
                    s.user_paused=false;
                    return Ok(json!({"title":title,"kind":kind,"paused":true,"started_at":resume,"session_id":serial}));
                }
            }
        }
        let mut new=win::start(&window,executable,source,resume)?;
        // 管道就绪早于解码。等待候选时不占用正在播放的会话锁。
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            check_continuation()?;
            if state.live_serial.load(std::sync::atomic::Ordering::SeqCst) != serial {
                return Ok(json!({"stale":true}));
            }
            let tracks = new.exchange(json!(["get_property","track-list"]));
            if tracks.as_ref().is_ok_and(|v| playable_track(v)) &&
                new.exchange(json!(["get_property","time-pos"])).is_ok_and(|v| v.is_number()) {
                break;
            }
            if Instant::now() >= deadline || new.child.try_wait().ok().flatten().is_some() {
                return Err("未能加载可播放的音视频，请检查文件或共享连接".into());
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        let mut slot=state.session.lock().map_err(|_| "播放器状态不可用")?;
        // 启动期间用户关闭，或更新的打开已经接手：丢掉这次进程，不动当前会话。
        if state.live_serial.load(std::sync::atomic::Ordering::SeqCst) != serial {
            drop(new);
            return Ok(json!({"stale": true}));
        }
        commit_media_switch(&state, slot.as_ref().map(|s| s.owner.as_str()), window.label(), if_control_revision)?;
        new.id = serial;
        // default 输入区覆盖整个画面，不依赖自定义鼠标区域。
        // 鼠标统一由宿主转发给播放器组件，避免与mpv自身输入重复执行。
        // 新进程已暂停预加载，替换时同步释放旧进程，返回后前端才开始播放。
        *slot=Some(new);
        Ok(json!({"title":title,"kind":kind,"paused":true,"started_at":resume,"session_id":serial}))
    }
    #[cfg(not(windows))] { let _=(executable,state,reference,start); Err("原生播放目前只支持 Windows".into()) }
}

#[tauri::command]
pub fn native_media_layout(window: WebviewWindow, state: tauri::State<MediaState>, rect: Option<Value>) -> Result<bool,String> {
    check_window(&window)?;
    let bounds=window.inner_size().map_err(|_| "窗口尺寸不可用")?;
    let scale=window.scale_factor().map_err(|_| "窗口缩放不可用")?;
    let parsed=rect.map(|rect| rect_values(&rect,scale,bounds.width,bounds.height)).transpose()?;
    let slot=if parsed.is_some() && state.standalone.load(std::sync::atomic::Ordering::SeqCst) {
        match state.session.try_lock() {
            Ok(slot)=>slot,
            Err(std::sync::TryLockError::WouldBlock)=>return Ok(false),
            Err(_)=>return Err("播放器状态不可用".into()),
        }
    } else { state.session.lock().map_err(|_| "播放器状态不可用")? };
    if slot.as_ref().is_some_and(|session| session.owner != window.label()) { return Ok(false); }
    #[cfg(windows)] if let Some(session)=slot.as_ref() { win::layout(session,parsed); }
    Ok(true)
}

fn rect_values(rect:&Value,scale:f64,width:u32,height:u32)->Result<(i32,i32,i32,i32),String> {
    let mut values=[0.0;4];
    for (index,key) in ["x","y","width","height"].iter().enumerate() {
        values[index]=rect[*key].as_f64().filter(|n|n.is_finite()).ok_or("媒体窗格坐标无效")?*scale;
    }
    let [x,y,w,h]=values;
    if x<0.0 || y<0.0 || w<1.0 || h<1.0 || x+w>width as f64+1.0 || y+h>height as f64+1.0 { return Err("媒体窗格必须位于主窗口内".into()); }
    Ok((x.round() as i32,y.round() as i32,w.round() as i32,h.round() as i32))
}

#[tauri::command]
pub async fn native_media_control(window:WebviewWindow,action:String,value:Option<f64>,if_control_revision:Option<u64>,intent:Option<u64>,client:Option<String>,automatic:Option<bool>)->Result<Value,String>{
    check_window(&window)?;
    
    tauri::async_runtime::spawn_blocking(move || {
        let app=window.app_handle().clone();
        control_worker(window,app.state::<MediaState>(),action,value,if_control_revision,intent,client,automatic)
    }).await.map_err(|_| "播放任务异常退出".to_string())?
}

fn control_worker(window:WebviewWindow,state:tauri::State<MediaState>,action:String,value:Option<f64>,if_control_revision:Option<u64>,intent:Option<u64>,client:Option<String>,automatic:Option<bool>)->Result<Value,String>{
    check_window(&window)?;
    if action=="close" {
        if let Some(client)=client.as_deref() { cancel_live(&state, window.label(), client); }
    }
    if let Err(error)=check_control_revision(&state,if_control_revision) {
        // 新文件已装载但用户刚暂停：保留暂停状态，不把自动恢复误当成手动恢复。
        if action=="resume" { return Ok(json!({"paused":true,"continuation_canceled":true})); }
        return Err(error);
    }
    let mut slot=state.session.lock().map_err(|_| "播放器状态不可用")?;
    if action=="resume" && check_control_revision(&state,if_control_revision).is_err() {
        return Ok(json!({"paused":true,"continuation_canceled":true}));
    }
    if slot.as_ref().is_some_and(|session| session.owner != window.label()) {
        return match action.as_str() {
            "status" => Ok(json!({"released":true,"paused":true})),
            "close" => Ok(Value::Null),
            _ => Err("媒体属于其他窗口".into()),
        };
    }
    if action=="close" {
        // 没有会话号的关闭不能拆掉当前播放。只释放调用方自己的那一次。
        if let Some(id)=intent {
            if slot.as_ref().is_some_and(|session| session.id == id) {
                if automatic != Some(true) {
                    state.control_revision.fetch_add(1,std::sync::atomic::Ordering::SeqCst);
                }
                *slot=None;
            }
        }
        return Ok(Value::Null);
    }
    let session=slot.as_mut().ok_or("当前没有打开的音视频")?;
    if intent.is_some_and(|id| session.id != id) {
        return Ok(json!({"stale":true,"paused":session.user_paused}));
    }
    if matches!(action.as_str(),"pause"|"toggle") {
        state.control_revision.fetch_add(1,std::sync::atomic::Ordering::SeqCst);
    }
    if action=="status" {
        if state.standalone.load(std::sync::atomic::Ordering::SeqCst) {
            if session.child.try_wait().ok().flatten().is_some() {
                return Ok(json!({"exited":true,"paused":session.user_paused}));
            }
            if session.observed.is_null() {
                for (id,key) in ["pause","duration","eof-reached","volume","dwidth","dheight","current-tracks/video/albumart"].iter().enumerate() {
                    session.exchange(json!(["observe_property",id+1,key]))?;
                }
            }
            // 位置查询兼作心跳，读取回执时一起消费 mpv 的属性事件。
            let position=session.exchange(json!(["get_property","time-pos"]))?;
            let props=&session.observed;
            return Ok(json!({"paused":props["pause"],"position":position,"duration":props["duration"],
                "videoWidth":props["dwidth"],"videoHeight":props["dheight"],"albumArt":props["current-tracks/video/albumart"],
                "ended":props["eof-reached"],"volume":props["volume"],"volume_known":props["volume"].is_number(),
                "continuation_allowed":!session.user_paused,"control_revision":state.control_revision.load(std::sync::atomic::Ordering::SeqCst)}));
        }
        let first=session.request+1;
        for key in ["pause","time-pos","duration","eof-reached","volume"] {
            session.send(json!(["get_property",key]))?;
        }
        let deadline=Instant::now()+Duration::from_secs(2);
        let paused=session.reply(first,deadline)?;
        let position=session.reply(first+1,deadline).unwrap_or(Value::Null);
        let duration=session.reply(first+2,deadline).unwrap_or(Value::Null);
        let ended=session.reply(first+3,deadline).unwrap_or(json!(false));
        let volume=session.reply(first+4,deadline).ok().and_then(|v|v.as_f64()).filter(|n| n.is_finite());
        return Ok(json!({"paused":paused,"position":position,"duration":duration,"ended":ended,
            "volume":volume,"volume_known":volume.is_some(),
            "continuation_allowed":!session.user_paused,"control_revision":state.control_revision.load(std::sync::atomic::Ordering::SeqCst)}));
    }
    if action=="volume-by" { return adjust_volume(value, |command| session.exchange(command)); }
    if action=="pause" { session.user_paused=true; }
    // automatic 只来自打开流程。用户已经按过暂停时，这次恢复作废，手动恢复不受影响。
    if action=="resume" && automatic==Some(true) && session.user_paused {
        return Ok(json!({"paused":true,"user_paused":true}));
    }
    if action=="resume" { session.user_paused=false; }
    if action=="toggle" { session.user_paused=session.exchange(json!(["get_property","pause"]))? != json!(true); }
    if action=="resume" && session.exchange(json!(["get_property","eof-reached"])).ok()==Some(json!(true)) {
        session.exchange(json!(["seek",0,"absolute+exact"]))?;
    }
    session.exchange(command_for(&action,value)?)
}

// 控制栏的绘制状态由前端推送：显隐、hover、拖动预览、分段序号。
// 单独一条命令，避免把 JSON 塞进只接受数字的 value 参数里。
#[tauri::command]
pub async fn native_media_hud(window:WebviewWindow,payload:String)->Result<(),String>{
    check_window(&window)?;
    
    tauri::async_runtime::spawn_blocking(move || {
        let app=window.app_handle().clone();
        hud_worker(window,app.state::<MediaState>(),payload)
    }).await.map_err(|_| "播放任务异常退出".to_string())?
}

fn hud_worker(window:WebviewWindow,state:tauri::State<MediaState>,payload:String)->Result<(),String>{
    check_window(&window)?;
    if payload.len()>8192 { return Err("控制栏状态过大".into()); }
    let mut slot=state.session.lock().map_err(|_| "播放器状态不可用")?;
    let session=slot.as_mut().ok_or("当前没有打开的音视频")?;
    session.exchange(json!(["script-message","xiaozhu-hud",payload]))?;
    Ok(())
}

pub fn hide(app:&tauri::AppHandle) {
    if let Ok(slot)=app.state::<MediaState>().session.lock() {
        #[cfg(windows)] if let Some(session)=slot.as_ref() { win::layout(session,None); }
    }
}

pub fn close(app: &tauri::AppHandle) {
    close_window(app, "main");
}

pub fn close_window(app: &tauri::AppHandle, label: &str) {
    app.state::<MediaState>().control_revision.fetch_add(1,std::sync::atomic::Ordering::SeqCst);
    cancel_live_window(&app.state::<MediaState>(), label);
    if let Ok(mut slot) = app.state::<MediaState>().session.lock() {
        // Session::drop终止mpv并销毁原生视频承载窗口。
        if slot.as_ref().is_some_and(|session| session.owner == label) { slot.take(); }
    }
}

fn playable_track(tracks: &Value) -> bool {
    tracks.as_array().is_some_and(|items| items.iter().any(|t|
        t["selected"] == true && matches!(t["type"].as_str(), Some("audio" | "video"))
        && t["albumart"] != true))
}

#[cfg(test)]
mod tests {
    #[test] fn explicit_switch_blocks_old_autoplay_but_allows_new_playlist() {
        let state=MediaState::default();
        assert!(commit_media_switch(&state,Some("study"),"media",None).is_ok());
        assert!(check_control_revision(&state,Some(0)).is_err());
        assert!(commit_media_switch(&state,Some("media"),"study",Some(1)).is_err());
        assert!(commit_media_switch(&state,Some("media"),"media",Some(1)).is_ok());
        assert!(commit_media_switch(&state,Some("media"),"study",None).is_ok());
    }
    #[test] fn loading_requires_selected_media() {
        assert!(!playable_track(&json!([])));
        assert!(!playable_track(&json!([{"type":"video","selected":true,"albumart":true},{"type":"sub","selected":true}])));
        assert!(playable_track(&json!([{"type":"audio","selected":true}])));
        assert!(playable_track(&json!([{"type":"video","selected":true}])));
    }
    use super::*;
    #[test] fn relative_volume_reads_applies_and_verifies() {
        let mut volume=50.0;
        let result=adjust_volume(Some(10.0), |command| {
            if command[0]=="get_property" { Ok(json!(volume)) }
            else { volume=command[2].as_f64().unwrap(); Ok(Value::Null) }
        }).unwrap();
        assert_eq!(result["after"],json!(60.0));
        assert_eq!(result["clamped"],json!(false));
    }
    #[test] fn relative_volume_rejects_invalid_input_before_io() {
        for value in [None,Some(f64::NAN),Some(0.5),Some(101.0)] {
            assert!(adjust_volume(value, |_| panic!("invalid input must not call player")).is_err());
        }
    }
    #[test] fn relative_volume_unknown_read_does_not_write() {
        let mut calls=0;
        assert!(adjust_volume(Some(10.0), |_| { calls+=1; Ok(Value::Null) }).is_err());
        assert_eq!(calls,1);
    }
    #[test] fn relative_volume_detects_failed_apply() {
        assert!(adjust_volume(Some(10.0), |_| Ok(json!(50.0))).is_err());
    }
    #[test] fn relative_volume_clamps_at_boundary() {
        let mut volume=95.0;
        let result=adjust_volume(Some(10.0), |command| {
            if command[0]=="get_property" { Ok(json!(volume)) }
            else { volume=command[2].as_f64().unwrap(); Ok(Value::Null) }
        }).unwrap();
        assert_eq!(result["after"],json!(100.0));
        assert_eq!(result["clamped"],json!(true));
    }
    #[test] fn older_open_client_cannot_cancel_a_newer_open() {
        let state = MediaState::default();
        let first = publish_live(&state, "tool-media", "file-a");
        let second = publish_live(&state, "tool-media", "file-b");
        assert!(second > first);
        assert!(!cancel_live(&state, "tool-media", "file-a"));
        assert_eq!(state.live_serial.load(std::sync::atomic::Ordering::SeqCst), second);
        assert!(cancel_live(&state, "tool-media", "file-b"));
        assert_eq!(state.live_serial.load(std::sync::atomic::Ordering::SeqCst), 0);
        let restarted = publish_live(&state, "tool-media", "file-c");
        assert!(restarted > second, "新窗口的第一次打开不能被历史序号拒绝");
        cancel_live_window(&state, "main");
        assert_eq!(state.live_serial.load(std::sync::atomic::Ordering::SeqCst), restarted);
        cancel_live_window(&state, "tool-media");
        assert_eq!(state.live_serial.load(std::sync::atomic::Ordering::SeqCst), 0);
    }
    #[test] fn queued_autoplay_is_invalidated_by_a_later_control_action() {
        let state=std::sync::Arc::new(MediaState::default());
        let revision=state.control_revision.load(std::sync::atomic::Ordering::SeqCst);
        assert!(check_control_revision(&state,Some(revision)).is_ok());
        let other=state.clone();
        std::thread::spawn(move||{other.control_revision.fetch_add(1,std::sync::atomic::Ordering::SeqCst);}).join().unwrap();
        assert!(check_control_revision(&state,Some(revision)).is_err());
        assert!(check_control_revision(&state,None).is_ok());
    }
    #[test] fn controls_reject_unbounded_or_arbitrary_commands() {
        assert!(command_for("loadfile",None).is_err());
        assert!(command_for("seek",Some(-1.0)).is_err());
        assert!(command_for("speed",Some(f64::NAN)).is_err());
        assert!(command_for("speed",Some(5.0)).is_err());
        assert_eq!(command_for("pause",None).unwrap(),json!(["set_property","pause",true]));
        assert_eq!(command_for("seek",Some(42.0)).unwrap(),json!(["seek",42.0,"absolute+exact"]));
    }
    #[test] fn coordinates_are_scaled_and_bounded() {
        assert_eq!(rect_values(&json!({"x":10,"y":20,"width":200,"height":100}),1.5,1000,800).unwrap(),(15,30,300,150));
        assert!(rect_values(&json!({"x":-1,"y":0,"width":10,"height":10}),1.0,100,100).is_err());
        assert!(rect_values(&json!({"x":90,"y":0,"width":20,"height":10}),1.0,100,100).is_err());
    }
    #[test] fn explicit_path_rejects_relative_scripts_and_unknown_extensions() {
        assert!(check_source(Path::new("note.txt"),None).is_err());
        assert!(check_source(Path::new("C:/Windows/System32/cmd.exe"),None).is_err());
        assert!(check_source(Path::new("relative/lesson.mp4"),None).is_err());
        assert!(check_source(&std::env::temp_dir().join("missing.mp4"),None).is_err());
        assert_eq!(media_kind("mp3"),"audio");
        assert_eq!(media_kind("mkv"),"video");
    }

    #[test] fn existing_media_is_accepted_and_size_mismatch_is_rejected() {
        let path=std::env::temp_dir().join(format!("xiaozhu-media-{}.mp4",std::process::id()));
        fs::write(&path,b"0123456789").expect("write sample");
        assert_eq!(check_source(&path,None).expect("allowed"),"video");
        assert_eq!(check_source(&path,Some(10)).expect("size matches"),"video");
        assert!(check_source(&path,Some(11)).is_err(),"文件在授权后被替换要拒绝");
        let _=fs::remove_file(&path);
    }

    #[test] fn panel_address_must_be_loopback_http_with_token() {
        assert_eq!(panel_credentials("http://127.0.0.1:8123/?t=abc").unwrap(),"abc");
        for bad in ["https://127.0.0.1:8123/?t=abc","http://10.0.0.2:8123/?t=abc",
                    "http://127.0.0.1:8123/","http://user:pass@127.0.0.1:8123/?t=abc",
                    "http://127.0.0.1/?t=abc","not a url"] {
            assert!(panel_credentials(bad).is_err(),"{bad}");
        }
    }

    fn stub_panel(status:&'static str,body:String)->(String,std::thread::JoinHandle<()>) {
        use std::net::TcpListener;
        let listener=TcpListener::bind(("127.0.0.1",0)).expect("bind stub");
        let port=listener.local_addr().unwrap().port();
        let handle=std::thread::spawn(move||{
            for stream in listener.incoming().take(4) {
                let Ok(mut stream)=stream else { continue };
                let mut buffer=[0u8;4096];
                let _=stream.read(&mut buffer);
                let response=format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
                let _=stream.write_all(response.as_bytes());
            }
        });
        (format!("http://127.0.0.1:{port}/?t=test-token"),handle)
    }

    #[test] fn reference_is_resolved_through_the_panel_grant() {
        let path=std::env::temp_dir().join(format!("xiaozhu-grant-{}.mkv",std::process::id()));
        fs::write(&path,b"0123456789").expect("write sample");
        let body=json!({"ok":true,"data":{
            "absolute":path.to_string_lossy(),"size":10,"kind":"video"
        }}).to_string();
        let (base,_handle)=stub_panel("200 OK",body);
        let token=panel_credentials(&base).unwrap();
        let source=resolve_reference(&base,&token,"shared/sh-0000cccc/grant.mkv").expect("allowed");
        assert_eq!(source.kind,"video");
        assert_eq!(source.path,path);
        let _=fs::remove_file(&path);
    }

    #[test] fn reference_is_refused_when_the_panel_denies_it() {
        let body=json!({"ok":false,"code":"invalid","message":"音视频不在已授权的读取目录内"}).to_string();
        let (base,_handle)=stub_panel("400 Bad Request",body);
        let token=panel_credentials(&base).unwrap();
        let error=resolve_reference(&base,&token,"shared/sh-0000cccc/a.mp4").unwrap_err();
        assert!(error.contains("已授权"),"{error}");
    }

    #[test] fn reference_is_refused_when_the_panel_points_at_a_script() {
        let path=std::env::temp_dir().join(format!("xiaozhu-script-{}.cmd",std::process::id()));
        fs::write(&path,b"echo hi").expect("write sample");
        let body=json!({"ok":true,"data":{
            "absolute":path.to_string_lossy(),"size":7,"kind":"video"
        }}).to_string();
        let (base,_handle)=stub_panel("200 OK",body);
        let token=panel_credentials(&base).unwrap();
        assert!(resolve_reference(&base,&token,"shared/x/a.cmd").is_err());
        let _=fs::remove_file(&path);
    }
    #[test] fn registration_has_no_path_or_executable_fallback() {
        assert!(mpv_from_registration(&json!({"tools":[]})).is_err());
        assert!(mpv_from_registration(&json!({"tools":[{"id":"mpv","cliPath":"cmd.exe"}]})).is_err());
        assert!(mpv_from_registration(&json!({"tools":[{"id":"mpv"},{"id":"mpv"}]})).is_err());
    }
}
