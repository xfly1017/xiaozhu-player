#![windows_subsystem = "windows"]
//! 小注播放器：可独立运行的桌面播放器（独立 EXE，共享 app-core 内核）。
//! 不依赖小注主程序、工作引擎、ToolHub 服务或环境变量；启动参数里的路径只当待打开文件。
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use xiaozhu_app_core::{association, file_dialog, ipc, mpv, native_media, paths, settings, winutil};

const APP_USER_ID: &str = "Xiaozhu.Player";

#[tauri::command]
async fn player_learning(mut request: Value) -> Result<(), String> {
    request["pid"] = json!(std::process::id());
    if ipc::send_message("xiaozhu-learning-player", &request.to_string()) {
        Ok(())
    } else {
        Err("未能联系小注工作台，请先启动水滴".into())
    }
}
const MUTEX_NAME: &str = "Local\\XiaozhuPlayer.SingleInstance";
const PIPE_NAME: &str = "xiaozhu-player-ipc";
const MEDIA_FILTER: &str = "音视频\0*.mp4;*.mkv;*.webm;*.avi;*.mov;*.flv;*.m4v;*.wmv;*.mpeg;*.mpg;*.ts;*.m2ts;*.mp3;*.wav;*.flac;*.aac;*.m4a;*.ogg;*.opus;*.wma;*.ape\0所有文件\0*.*\0\0";

#[derive(Default)]
struct PendingInner {
    files: Vec<PathBuf>,
    start: Option<f64>,
    receipt: Option<String>,
}

#[derive(Default, Clone)]
struct Pending(std::sync::Arc<Mutex<PendingInner>>);

impl Pending {
    fn push(&self, forward: &ipc::Forward, receipt: Option<String>) {
        if let Ok(mut inner) = self.0.lock() {
            if receipt.is_some() || inner.receipt.is_some() {
                if let Some(old) = inner.receipt.take() { player_open_receipt(old, false); }
                inner.files.clear();
                inner.start = None;
            }
            inner.receipt = receipt;
            inner.files.extend(forward.paths.iter().cloned());
            if forward.start.is_some() { inner.start = forward.start; }
        }
    }
    fn take(&self) -> Value {
        let mut inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let files: Vec<String> = inner.files.drain(..).map(|p| p.to_string_lossy().into_owned()).collect();
        let start = inner.start.take();
        json!({ "files": files, "start": start, "receipt": inner.receipt.take() })
    }
}

fn prefs_path() -> PathBuf { paths::data_dir("Player").join("player.json") }

fn default_prefs() -> Value {
    json!({ "volume": 100, "speed": 1, "muted": false, "recent": [], "positions": {} })
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

#[tauri::command]
fn player_bootstrap(state: tauri::State<Pending>) -> Value {
    let mut value = state.take();
    value["version"] = json!(env!("CARGO_PKG_VERSION"));
    value["appId"] = json!(APP_USER_ID);
    // 带文件启动时，实际打开前会核验 mpv，无需在主线程再读取一次整个组件。
    if value["files"].as_array().is_some_and(|files| !files.is_empty()) { return value; }
    match mpv::resolve_installed(None) {
        Ok(_) => { value["mpvReady"] = json!(true); }
        Err(error) => { value["mpvReady"] = json!(false); value["mpvError"] = json!(error); }
    }
    value
}

#[tauri::command]
fn player_take_open(state: tauri::State<Pending>) -> Value { state.take() }

#[tauri::command]
fn player_open_receipt(ticket: String, ok: bool) {
    if ticket.len()!=32 || !ticket.bytes().all(|b| b.is_ascii_hexdigit()) { return; }
    #[cfg(windows)]
    {
        #[link(name="kernel32")]
        extern "system" {
            fn OpenEventW(access:u32, inherit:i32, name:*const u16) -> isize;
            fn SetEvent(handle:isize) -> i32;
            fn CloseHandle(handle:isize) -> i32;
        }
        let outcome = if ok { "ok" } else { "failed" };
        let name:Vec<u16> = format!("Local\\Xiaozhu.Player.{ticket}.{outcome}").encode_utf16().chain([0]).collect();
        unsafe {
            let event = OpenEventW(2, 0, name.as_ptr());
            if event != 0 { SetEvent(event); CloseHandle(event); }
        }
    }
}

#[tauri::command]
fn player_pick(window: tauri::WebviewWindow) -> Result<Vec<String>, String> {
    let owner = window.hwnd().map(|h| h.0 as isize).map_err(|_| "窗口不可用".to_string())?;
    let files = file_dialog::pick_files(owner, "选择音频或视频", MEDIA_FILTER, true)?;
    Ok(files.into_iter().map(|path| path.to_string_lossy().into_owned()).collect())
}

#[tauri::command]
fn player_prefs() -> Value {
    let mut prefs = default_prefs();
    if let (Some(base), Some(saved)) = (prefs.as_object_mut(), settings::read_json(&prefs_path()).as_object().cloned()) {
        for (key, value) in saved {
            if ["volume", "speed", "muted", "recent", "positions", "window"].contains(&key.as_str()) {
                base.insert(key, value);
            }
        }
    }
    prefs
}

#[tauri::command]
fn player_save_prefs(patch: Value) -> Result<Value, String> {
    let patch = patch.as_object().cloned().ok_or("设置格式错误")?;
    settings::update_json(&prefs_path(), |prefs| {
        if !prefs.is_object() { *prefs = default_prefs(); }
        let Some(target) = prefs.as_object_mut() else { return; };
        if let Some(volume) = patch.get("volume").and_then(Value::as_f64).filter(|v| (0.0..=100.0).contains(v)) {
            target.insert("volume".into(), json!(volume.round() as i64));
        }
        if let Some(speed) = patch.get("speed").and_then(Value::as_f64).filter(|v| (0.25..=4.0).contains(v)) {
            target.insert("speed".into(), json!(speed));
        }
        if let Some(muted) = patch.get("muted").and_then(Value::as_bool) {
            target.insert("muted".into(), json!(muted));
        }
        if let Some(window) = patch.get("window").and_then(Value::as_object) {
            let width = window.get("width").and_then(Value::as_f64).filter(|v| (360.0..=10000.0).contains(v));
            let height = window.get("height").and_then(Value::as_f64).filter(|v| (240.0..=10000.0).contains(v));
            if let (Some(width), Some(height)) = (width, height) {
                target.insert("window".into(), json!({ "width": width, "height": height }));
            }
        }
    })
}

/// 保存播放位置。已播完的记录回到 0，下次从头播放。
#[tauri::command]
fn player_save_position(path: String, position: f64, duration: f64, ended: bool) -> Result<(), String> {
    let file = PathBuf::from(&path);
    if !file.is_absolute() { return Err("播放记录只接受绝对路径".into()); }
    if !position.is_finite() || position < 0.0 { return Err("播放位置无效".into()); }
    let stored = if ended { 0.0 } else { position };
    let duration = if duration.is_finite() && duration > 0.0 { duration } else { 0.0 };
    settings::update_json(&prefs_path(), |prefs| {
        if !prefs.is_object() { *prefs = default_prefs(); }
        let positions = prefs.as_object_mut().unwrap().entry("positions").or_insert_with(|| json!({}));
        if !positions.is_object() { *positions = json!({}); }
        let map = positions.as_object_mut().unwrap();
        map.insert(path.clone(), json!({ "position": stored, "duration": duration, "updated": now_secs(), "ended": ended }));
        // 只保留最近 300 条，避免记录无限增长。
        if map.len() > 300 {
            let mut entries: Vec<(String, u64)> = map.iter().map(|(k, v)| (k.clone(), v["updated"].as_u64().unwrap_or(0))).collect();
            entries.sort_by_key(|(_, updated)| *updated);
            for (old, _) in entries.into_iter().take(map.len() - 300) { map.remove(&old); }
        }
    }).map(|_| ())
}

#[tauri::command]
fn player_recent_add(path: String) -> Result<(), String> {
    let file = PathBuf::from(&path);
    if !file.is_absolute() { return Err("最近播放只接受绝对路径".into()); }
    let title = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    settings::update_json(&prefs_path(), |prefs| {
        if !prefs.is_object() { *prefs = default_prefs(); }
        let recent = prefs.as_object_mut().unwrap().entry("recent").or_insert_with(|| json!([]));
        let mut list: Vec<Value> = recent.as_array().cloned().unwrap_or_default();
        list.retain(|item| item["path"].as_str() != Some(path.as_str()));
        list.insert(0, json!({ "path": path, "title": title, "at": now_secs() }));
        list.truncate(30);
        *recent = Value::Array(list);
    }).map(|_| ())
}

#[tauri::command]
fn player_recent_list() -> Vec<Value> {
    settings::read_json(&prefs_path())["recent"].as_array().cloned().unwrap_or_default()
}

/// 用户点击「设为默认播放器」：先幂等登记本应用的 Capabilities，再打开 Windows 官方默认应用设置。
/// 不修改 UserChoice，不抢占已有默认关联。
#[tauri::command]
fn player_default_settings() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|_| "无法定位当前程序")?;
    association::apply_ops(&association::register_ops(&association::PLAYER, &exe))?;
    winutil::open_default_apps(association::PLAYER.capability)
}

fn run_gui(forward: ipc::Forward, receive_files: bool) {
    winutil::set_app_user_id(APP_USER_ID);
    let pending = Pending::default();
    pending.push(&forward, std::env::var("XIAOZHU_OPEN_RECEIPT").ok());
    let pending_for_server = pending.clone();
    tauri::Builder::default()
        .manage(native_media::MediaState::default())
        .manage(pending)
        .invoke_handler(tauri::generate_handler![
            player_learning, player_open_receipt,
            player_bootstrap, player_take_open, player_pick, player_prefs, player_save_prefs,
            player_save_position, player_recent_add, player_recent_list, player_default_settings,
            native_media::native_media_open, native_media::native_media_layout,
            native_media::native_media_control, native_media::native_media_hud
        ])
        .setup(move |app| {
            native_media::set_standalone(app.state::<native_media::MediaState>().inner(), true);
            let handle = app.handle().clone();
            let pending_ipc = pending_for_server.clone();
            let reply_app = handle.clone();
            ipc::serve(&format!("xiaozhu-learning-result-{}", std::process::id()), move |line| {
                if let Ok(reply) = serde_json::from_str::<Value>(&line) {
                    let _ = reply_app.emit_to("player", "player-learning-result", reply);
                }
            }).map_err(std::io::Error::other)?;
            if receive_files {
                ipc::serve(PIPE_NAME, move |line| {
                    if let Some(message) = ipc::Forward::decode(&line) {
                        let receipt = serde_json::from_str::<Value>(&line).ok()
                            .and_then(|v|v["receipt"].as_str().map(str::to_owned));
                        pending_ipc.push(&message, receipt);
                        if let Some(window) = handle.get_webview_window("player") {
                            if window.is_visible().unwrap_or(false) {
                                if !window.is_maximized().unwrap_or(false) && !window.is_fullscreen().unwrap_or(false) {
                                    let _ = window.center();
                                }
                                let _ = window.unminimize();
                                let _ = window.set_focus();
                            }
                        }
                        let _ = handle.emit_to("player", "xiaozhu-open-files", ());
                    }
                }).map_err(std::io::Error::other)?;
            }
            let mut builder = WebviewWindowBuilder::new(app, "player", WebviewUrl::App("player-app.html".into()))
                .title("小注播放器")
                .inner_size(960.0, 600.0)
                .min_inner_size(160.0, 100.0)
                .decorations(false)
                .center()
                .visible(false);
            if let Some(icon) = app.default_window_icon() { builder = builder.icon(icon.clone()).map_err(|e| std::io::Error::other(e.to_string()))?; }
            let window = builder.build()?;
            let window_handle = app.handle().clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::Destroyed = event {
                    native_media::close_window(&window_handle, "player");
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("xiaozhu-player failed");
}

fn main() {
    let cli = match paths::parse_cli(std::env::args_os()) {
        Ok(cli) => cli,
        Err(error) => { eprintln!("参数错误：{error}"); std::process::exit(2); }
    };
    let exe = std::env::current_exe().unwrap_or_default();
    match cli.action {
        paths::Action::Version => { println!("xiaozhu-player {}", env!("CARGO_PKG_VERSION")); return; }
        paths::Action::SelfCheck => {
            let mpv = mpv::resolve_installed(cli.toolhub_root.as_deref());
            let report = json!({
                "app": APP_USER_ID, "version": env!("CARGO_PKG_VERSION"),
                "exe": exe.to_string_lossy(), "dataDir": paths::data_dir("Player").to_string_lossy(),
                "mpvReady": mpv.is_ok(), "mpv": mpv.as_ref().ok().map(|p| p.to_string_lossy().into_owned()),
                "mpvError": mpv.as_ref().err(),
            });
            println!("{report}");
            std::process::exit(if mpv.is_ok() { 0 } else { 3 });
        }
        paths::Action::Register => {
            match association::apply_ops(&association::register_ops(&association::PLAYER, &exe)) {
                Ok(()) => { println!("registered {}", association::PLAYER.capability); }
                Err(error) => { eprintln!("{error}"); std::process::exit(1); }
            }
            return;
        }
        paths::Action::Unregister => {
            match association::apply_ops(&association::unregister_ops(&association::PLAYER)) {
                Ok(()) => { println!("unregistered {}", association::PLAYER.capability); }
                Err(error) => { eprintln!("{error}"); std::process::exit(1); }
            }
            return;
        }
        paths::Action::DefaultSettings => {
            if let Err(error) = winutil::open_default_apps(association::PLAYER.capability) {
                eprintln!("{error}"); std::process::exit(1);
            }
            return;
        }
        paths::Action::Run => {}
    }
    let files: Vec<PathBuf> = cli.files.iter().map(|path| paths::absolutize(path)).collect();
    let forward = ipc::Forward { paths: files, start: cli.start, page: None };
    if cli.new_window {
        run_gui(forward, false);
        return;
    }
    let mut guard = match ipc::InstanceGuard::acquire(MUTEX_NAME) {
        Ok(Some(guard)) => Some(guard),
        Ok(None) => {
            // 已有实例：优先把打开请求交给它；若它刚好在退出则再尝试取得实例锁。
            let mut message = forward.encode();
            if let Ok(ticket) = std::env::var("XIAOZHU_OPEN_RECEIPT") {
                let mut data:Value = serde_json::from_str(&message).expect("encoded forward");
                data["receipt"] = json!(ticket);
                message = data.to_string();
                if message.len() > 65536 { player_open_receipt(ticket, false); return; }
            }
            if ipc::send_message(PIPE_NAME, &message) { return; }
            std::thread::sleep(Duration::from_millis(300));
            match ipc::InstanceGuard::acquire(MUTEX_NAME) {
                Ok(Some(guard)) => Some(guard),
                _ => { eprintln!("小注播放器正在启动，请稍后重试"); std::process::exit(1); }
            }
        }
        Err(error) => { eprintln!("{error}"); std::process::exit(1); }
    };
    run_gui(forward, true);
    guard.take();
}
