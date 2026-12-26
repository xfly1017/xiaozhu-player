//! 小注独立桌面应用的共享内核：独立 EXE 与主桌面程序都复用这里的基础能力，
//! 不重复实现第二套设置、单实例、路径校验、依赖定位或文件关联逻辑。
//!
//! 数据归属：每个应用只写自己的 `%LOCALAPPDATA%\Xiaozhu\<App>\` 目录；
//! 共享依赖登记（mpv / ToolHub 根）写在 `%LOCALAPPDATA%\Xiaozhu\Dependencies\`。
pub mod association;
pub mod file_dialog;
pub mod ipc;
pub mod mind_assets;
pub mod mpv;
pub mod paths;
pub mod settings;
pub mod sha256;
pub mod winutil;

// 复用主桌面工程里已有的播放器原生适配，避免两份实现漂移。
#[path = "../../../src/native_media.rs"]
pub mod native_media;
