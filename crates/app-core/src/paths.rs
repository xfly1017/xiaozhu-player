//! 独立应用的路径、命令行与文件类型校验。
//! 用户直接选择的文件（双击/拖放/命令行/打开方式）不要求在小注共享目录内；
//! 但必须绝对路径、真实文件、扩展名在已核实白名单内，命令行参数一律当文件处理。
use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub const VIDEO: &[&str] = &["mp4", "mkv", "avi", "mov", "flv", "wmv", "webm", "m4v", "mpeg", "mpg", "ts", "m2ts"];
pub const AUDIO: &[&str] = &["mp3", "wav", "flac", "aac", "m4a", "ogg", "opus", "wma", "ape"];

#[derive(Debug, PartialEq, Clone)]
pub enum Action {
    Run,
    Version,
    SelfCheck,
    Register,
    Unregister,
    DefaultSettings,
}

#[derive(Debug, PartialEq, Clone)]
pub struct Cli {
    pub action: Action,
    pub files: Vec<PathBuf>,
    pub start: Option<f64>,
    pub page: Option<u32>,
    pub new_window: bool,
    pub toolhub_root: Option<PathBuf>,
}

/// 解析启动参数（含 argv[0]）。不存在的路径不在解析阶段报错，留到打开时给出明确提示。
pub fn parse_cli<I: IntoIterator<Item = OsString>>(args: I) -> Result<Cli, String> {
    let mut iter = args.into_iter();
    let _program = iter.next();
    let mut cli = Cli { action: Action::Run, files: Vec::new(), start: None, page: None, new_window: false, toolhub_root: None };
    let mut action_set = false;
    let mut rest_are_files = false;
    while let Some(arg) = iter.next() {
        let text = arg.to_string_lossy().into_owned();
        if rest_are_files {
            cli.files.push(PathBuf::from(arg));
            continue;
        }
        match text.as_str() {
            "--" => rest_are_files = true,
            "--version" | "-V" => set_action(&mut cli.action, &mut action_set, Action::Version)?,
            "--self-check" => set_action(&mut cli.action, &mut action_set, Action::SelfCheck)?,
            "--register" => set_action(&mut cli.action, &mut action_set, Action::Register)?,
            "--unregister" => set_action(&mut cli.action, &mut action_set, Action::Unregister)?,
            "--default-apps" => set_action(&mut cli.action, &mut action_set, Action::DefaultSettings)?,
            "--new-window" => cli.new_window = true,
            "--start" => cli.start = Some(parse_start(&iter.next().ok_or("--start 缺少秒数")?.to_string_lossy())?),
            "--page" => cli.page = Some(parse_page(&iter.next().ok_or("--page 缺少页码")?.to_string_lossy())?),
            _ if text.starts_with("--start=") => cli.start = Some(parse_start(&text[8..])?),
            _ if text.starts_with("--page=") => cli.page = Some(parse_page(&text[7..])?),
            _ if text.starts_with("--toolhub-root=") => {
                let value = &text["--toolhub-root=".len()..];
                if value.is_empty() { return Err("--toolhub-root 缺少目录".into()); }
                cli.toolhub_root = Some(PathBuf::from(value));
            }
            _ if text.starts_with("--") => return Err(format!("不支持的参数：{text}")),
            _ => cli.files.push(PathBuf::from(arg)),
        }
    }
    Ok(cli)
}

fn set_action(slot: &mut Action, set: &mut bool, next: Action) -> Result<(), String> {
    if *set && *slot != next {
        return Err("一次只能执行一个管理动作".into());
    }
    *slot = next;
    *set = true;
    Ok(())
}

fn parse_start(raw: &str) -> Result<f64, String> {
    let value: f64 = raw.parse().map_err(|_| "起始时间必须是数字（秒）")?;
    if !value.is_finite() || !(0.0..=864000.0).contains(&value) {
        return Err("起始时间超出范围".into());
    }
    Ok(value)
}

fn parse_page(raw: &str) -> Result<u32, String> {
    let value: u32 = raw.parse().map_err(|_| "页码必须是正整数")?;
    if value == 0 { return Err("页码必须从 1 开始".into()); }
    Ok(value)
}

pub fn current_dir() -> PathBuf {
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

/// 命令行里的相对路径按当前工作目录解析；不做 shell 展开、不执行任何内容。
pub fn absolutize(path: &Path) -> PathBuf {
    if path.is_absolute() { path.to_path_buf() } else { current_dir().join(path) }
}

pub fn extension_of(path: &Path) -> String {
    path.extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase()
}

pub fn media_kind(extension: &str) -> Option<&'static str> {
    if AUDIO.contains(&extension) { Some("audio") }
    else if VIDEO.contains(&extension) { Some("video") }
    else { None }
}

pub fn validate_media_file(path: &Path) -> Result<&'static str, String> {
    if !path.is_absolute() { return Err("请选择有效的本地音视频文件".into()); }
    let kind = media_kind(&extension_of(path)).ok_or("请选择支持的本地音视频文件")?;
    let meta = std::fs::metadata(path).map_err(|_| "音视频文件不存在或不可读".to_string())?;
    if !meta.is_file() { return Err("请选择有效的本地音视频文件".into()); }
    Ok(kind)
}

pub fn validate_pdf_file(path: &Path) -> Result<(), String> {
    if !path.is_absolute() || extension_of(path) != "pdf" { return Err("请选择有效的 PDF 文件".into()); }
    let meta = std::fs::metadata(path).map_err(|_| "PDF 文件不存在或不可读".to_string())?;
    if !meta.is_file() { return Err("请选择有效的 PDF 文件".into()); }
    Ok(())
}

pub fn validate_xmind_file(path: &Path) -> Result<(), String> {
    if !path.is_absolute() || extension_of(path) != "xmind" { return Err("请选择有效的 XMind 文件".into()); }
    let meta = std::fs::metadata(path).map_err(|_| "XMind 文件不存在或不可读".to_string())?;
    if !meta.is_file() { return Err("请选择有效的 XMind 文件".into()); }
    Ok(())
}

pub fn exe_dir() -> PathBuf {
    std::env::current_exe().ok().and_then(|path| path.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn local_app_data() -> PathBuf {
    std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir)
}

/// 应用自己的数据目录：`%LOCALAPPDATA%\Xiaozhu\<App>`。
pub fn data_dir(app: &str) -> PathBuf {
    local_app_data().join("Xiaozhu").join(app)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(items: &[&str]) -> Vec<OsString> {
        items.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_files_with_spaces_cjk_and_flags() {
        let cli = parse_cli(args(&["xiaozhu-player.exe", r"D:\课程 资料\第一集 (1).mkv", "第二集.mp4", "--start=12.5", "--new-window"])).unwrap();
        assert_eq!(cli.action, Action::Run);
        assert_eq!(cli.files, vec![PathBuf::from(r"D:\课程 资料\第一集 (1).mkv"), PathBuf::from("第二集.mp4")]);
        assert_eq!(cli.start, Some(12.5));
        assert!(cli.new_window);
    }

    #[test]
    fn player_paths_are_never_treated_as_flags_or_commands() {
        let cli = parse_cli(args(&["p.exe", "--", "--not-a-flag.mp4"])).unwrap();
        assert_eq!(cli.files, vec![PathBuf::from("--not-a-flag.mp4")]);
        assert!(parse_cli(args(&["p.exe", "--evil=1"])).is_err());
        assert!(parse_cli(args(&["p.exe", "--start", "nan"])).is_err());
        assert!(parse_cli(args(&["p.exe", "--start", "999999"])).is_err());
    }

    #[test]
    fn page_and_actions_parse() {
        let cli = parse_cli(args(&["xiaozhu-reader.exe", "资料.pdf", "--page", "15"])).unwrap();
        assert_eq!(cli.page, Some(15));
        assert!(parse_cli(args(&["r.exe", "--page", "0"])).is_err());
        assert!(parse_cli(args(&["r.exe", "--register", "--unregister"])).is_err());
        assert_eq!(parse_cli(args(&["r.exe", "--unregister"])).unwrap().action, Action::Unregister);
    }

    #[test]
    fn media_whitelist_covers_requested_formats() {
        for ext in ["mp4", "mkv", "avi", "mov", "flv", "wmv", "webm", "m4v", "mpeg", "mpg", "ts", "m2ts"] {
            assert_eq!(media_kind(ext), Some("video"), "{ext}");
        }
        for ext in ["mp3", "wav", "flac", "aac", "m4a", "ogg", "opus", "wma", "ape"] {
            assert_eq!(media_kind(ext), Some("audio"), "{ext}");
        }
        assert_eq!(media_kind("exe"), None);
        assert_eq!(media_kind("srt"), None);
    }

    #[test]
    fn validation_requires_absolute_real_file_with_known_extension() {
        let dir = std::env::temp_dir().join(format!("xiaozhu-paths-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let video = dir.join("课程 01 (完整版).mkv");
        std::fs::write(&video, b"x").unwrap();
        assert_eq!(validate_media_file(&video).unwrap(), "video");
        assert!(validate_media_file(Path::new("relative.mp4")).is_err());
        assert!(validate_media_file(&dir.join("missing.mp4")).is_err());
        assert!(validate_media_file(&dir.join("cmd.exe")).is_err());
        let pdf = dir.join("材料.pdf");
        assert!(validate_pdf_file(&pdf).is_err(), "不存在的 PDF 要拒绝");
        std::fs::write(&pdf, b"%PDF-1.4").unwrap();
        assert!(validate_pdf_file(&pdf).is_ok());
        assert!(validate_pdf_file(&video).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
