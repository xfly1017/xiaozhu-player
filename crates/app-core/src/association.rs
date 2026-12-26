//! Windows 当前用户范围的文件关联登记方案与执行。
//!
//! 只写 `HKCU\Software\Classes\...` 与 `HKCU\Software\RegisteredApplications`，
//! 不申请管理员权限，不写 `.ext` 默认值（不篡改 UserChoice），不覆盖其它应用登记。
//! 每个 ProgID 都带自有前缀；取消登记只删除本应用创建的部分。
use std::path::Path;

pub struct AppAssoc {
    /// RegisteredApplications 下的值名，也是 Capabilities 注册名（例如 XiaozhuPlayer）。
    pub capability: &'static str,
    pub display_name: &'static str,
    pub description: &'static str,
    pub progid_prefix: &'static str,
    /// (扩展名不带点, 类型说明)
    pub types: &'static [(&'static str, &'static str)],
}

pub const PLAYER: AppAssoc = AppAssoc {
    capability: "XiaozhuPlayer",
    display_name: "小注播放器",
    description: "小注播放器：独立运行的音视频播放器",
    progid_prefix: "Xiaozhu.Player",
    types: &[
        ("mp4", "MP4 视频"), ("mkv", "MKV 视频"), ("avi", "AVI 视频"), ("mov", "MOV 视频"),
        ("flv", "FLV 视频"), ("wmv", "WMV 视频"), ("webm", "WebM 视频"), ("m4v", "M4V 视频"),
        ("mpeg", "MPEG 视频"), ("mpg", "MPG 视频"), ("ts", "TS 视频"), ("m2ts", "M2TS 视频"),
        ("mp3", "MP3 音频"), ("wav", "WAV 音频"), ("flac", "FLAC 音频"), ("aac", "AAC 音频"),
        ("m4a", "M4A 音频"), ("ogg", "OGG 音频"), ("opus", "Opus 音频"), ("wma", "WMA 音频"),
        ("ape", "APE 音频"),
    ],
};

pub const READER: AppAssoc = AppAssoc {
    capability: "XiaozhuReader",
    display_name: "小注阅读",
    description: "小注阅读：独立运行的 PDF 与思维导图阅读器",
    progid_prefix: "Xiaozhu.Reader",
    types: &[("pdf", "PDF 文档"), ("xmind", "思维导图")],
};

#[derive(Debug, PartialEq, Clone)]
pub enum Op {
    SetValue { key: String, name: Option<String>, data: String },
    DeleteValue { key: String, name: String },
    DeleteTree { key: String },
}

impl AppAssoc {
    pub fn progid(&self, ext: &str) -> String { format!("{}.{}", self.progid_prefix, ext) }
    fn capabilities_key(&self) -> String { format!(r"Software\Xiaozhu\{}", self.capability) }
    fn registered_apps_key(&self) -> String { r"Software\RegisteredApplications".to_string() }
}

fn quote_exe(exe: &Path) -> String { format!("\"{}\"", exe.display()) }

/// 生成登记操作。纯数据，便于单元测试和审查；真正写注册表只经 `apply_ops`。
pub fn register_ops(app: &AppAssoc, exe: &Path) -> Vec<Op> {
    let exe_text = quote_exe(exe);
    let mut ops = Vec::new();
    let caps = app.capabilities_key();
    ops.push(Op::SetValue { key: caps.clone(), name: None, data: app.capability.to_string() });
    ops.push(Op::SetValue { key: caps.clone(), name: Some("ApplicationName".into()), data: app.display_name.into() });
    ops.push(Op::SetValue { key: caps.clone(), name: Some("ApplicationDescription".into()), data: app.description.into() });
    ops.push(Op::SetValue { key: caps.clone(), name: Some("ApplicationIcon".into()), data: format!("{exe_text},0") });
    for (ext, label) in app.types {
        let progid = app.progid(ext);
        let base = format!(r"Software\Classes\{progid}");
        ops.push(Op::SetValue { key: base.clone(), name: None, data: label.to_string() });
        ops.push(Op::SetValue { key: base.clone(), name: Some("FriendlyTypeName".into()), data: label.to_string() });
        ops.push(Op::SetValue { key: format!(r"{base}\DefaultIcon"), name: None, data: format!("{exe_text},0") });
        ops.push(Op::SetValue { key: format!(r"{base}\shell\open\command"), name: None, data: format!("{exe_text} \"%1\"") });
        // 只声明「可以用本应用打开」，不改扩展名的默认值。
        ops.push(Op::SetValue {
            key: format!(r"Software\Classes\.{ext}\OpenWithProgids"),
            name: Some(progid.clone()),
            data: String::new(),
        });
        ops.push(Op::SetValue { key: format!(r"{caps}\FileAssociations"), name: Some(format!(".{ext}")), data: progid });
    }
    ops.push(Op::SetValue {
        key: app.registered_apps_key(),
        name: Some(app.capability.to_string()),
        data: format!(r"Software\Xiaozhu\{}", app.capability),
    });
    ops
}

pub fn unregister_ops(app: &AppAssoc) -> Vec<Op> {
    let mut ops = Vec::new();
    for (ext, _) in app.types {
        ops.push(Op::DeleteValue {
            key: format!(r"Software\Classes\.{ext}\OpenWithProgids"),
            name: app.progid(ext),
        });
        ops.push(Op::DeleteTree { key: format!(r"Software\Classes\{}", app.progid(ext)) });
    }
    ops.push(Op::DeleteValue { key: app.registered_apps_key(), name: app.capability.to_string() });
    ops.push(Op::DeleteTree { key: app.capabilities_key() });
    ops
}

/// 幂等：重复执行结果一致；只覆盖本应用自己的键值。
#[cfg(windows)]
pub fn apply_ops(ops: &[Op]) -> Result<(), String> {
    for op in ops { apply_one(op)?; }
    Ok(())
}

#[cfg(not(windows))]
pub fn apply_ops(_ops: &[Op]) -> Result<(), String> { Err("文件关联登记目前只支持 Windows".into()) }

#[cfg(windows)]
fn apply_one(op: &Op) -> Result<(), String> {
    match op {
        Op::SetValue { key, name, data } => winreg::set_string("HKCU", key, name.as_deref(), data),
        Op::DeleteValue { key, name } => winreg::delete_value("HKCU", key, name),
        Op::DeleteTree { key } => winreg::delete_tree("HKCU", key),
    }
}

#[cfg(windows)]
mod winreg {
    use std::ffi::c_void;
    type Hkey = *mut c_void;
    #[link(name = "advapi32")]
    extern "system" {
        fn RegCreateKeyExW(key: Hkey, sub: *const u16, reserved: u32, class: *const u16, options: u32,
            sam: u32, security: *const c_void, result: *mut Hkey, disposition: *mut u32) -> i32;
        fn RegSetValueExW(key: Hkey, name: *const u16, reserved: u32, kind: u32, data: *const u8, size: u32) -> i32;
        fn RegDeleteValueW(key: Hkey, name: *const u16) -> i32;
        fn RegDeleteTreeW(key: Hkey, sub: *const u16) -> i32;
        fn RegOpenKeyExW(key: Hkey, sub: *const u16, options: u32, sam: u32, result: *mut Hkey) -> i32;
        fn RegCloseKey(key: Hkey) -> i32;
    }
    const HKCU: Hkey = 0x80000001u32 as i32 as isize as Hkey;
    const KEY_WRITE: u32 = 0x20006;
    const REG_SZ: u32 = 1;
    const REG_NONE: u32 = 0;

    fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() }

    pub fn set_string(root: &str, key_path: &str, name: Option<&str>, data: &str) -> Result<(), String> {
        if root != r"HKCU" { return Err("只允许写入当前用户注册表".into()); }
        let sub = wide(key_path);
        let mut key: Hkey = std::ptr::null_mut();
        let mut disposition = 0u32;
        let status = unsafe { RegCreateKeyExW(HKCU, sub.as_ptr(), 0, std::ptr::null(), 0, KEY_WRITE, std::ptr::null(), &mut key, &mut disposition) };
        if status != 0 { return Err(format!("无法创建注册表键 {key_path}（错误 {status}）")); }
        let result = (|| -> i32 {
            match (name, data.is_empty()) {
                (None, _) => {
                    let text = wide(data);
                    unsafe { RegSetValueExW(key, std::ptr::null(), 0, REG_SZ, text.as_ptr() as *const u8, (text.len() * 2) as u32) }
                }
                (Some(_), true) => unsafe { RegSetValueExW(key, wide(name.unwrap()).as_ptr(), 0, REG_NONE, std::ptr::null(), 0) },
                (Some(value), false) => {
                    let name_w = wide(value);
                    let text = wide(data);
                    unsafe { RegSetValueExW(key, name_w.as_ptr(), 0, REG_SZ, text.as_ptr() as *const u8, (text.len() * 2) as u32) }
                }
            }
        })();
        unsafe { RegCloseKey(key); }
        if result != 0 { Err(format!("注册表写入失败（错误 {result}）")) } else { Ok(()) }
    }

    pub fn delete_value(root: &str, key_path: &str, name: &str) -> Result<(), String> {
        if root != r"HKCU" { return Err("只允许写入当前用户注册表".into()); }
        let sub = wide(key_path);
        let mut key: Hkey = std::ptr::null_mut();
        let status = unsafe { RegOpenKeyExW(HKCU, sub.as_ptr(), 0, KEY_WRITE, &mut key) };
        if status != 0 { return Ok(()); } // 键不存在视为已完成（幂等）
        let name_w = wide(name);
        let result = unsafe { RegDeleteValueW(key, name_w.as_ptr()) };
        unsafe { RegCloseKey(key); }
        // 2 = ERROR_FILE_NOT_FOUND，已经不存在也算成功
        if result != 0 && result != 2 { Err(format!("注册表删除值失败（错误 {result}）")) } else { Ok(()) }
    }

    pub fn delete_tree(root: &str, key_path: &str) -> Result<(), String> {
        if root != r"HKCU" { return Err("只允许写入当前用户注册表".into()); }
        let sub = wide(key_path);
        let result = unsafe { RegDeleteTreeW(HKCU, sub.as_ptr()) };
        if result != 0 && result != 2 { Err(format!("注册表删除键失败（错误 {result}）")) } else { Ok(()) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(ops: &[Op], key: &str, name: Option<&str>) -> Option<String> {
        ops.iter().find_map(|op| match op {
            Op::SetValue { key: k, name: n, data } if k == key && n.as_deref() == name => Some(data.clone()),
            _ => None,
        })
    }

    #[test]
    fn player_registration_declares_capabilities_and_open_commands() {
        let exe = Path::new(r"D:\Apps\小注\Xiaozhu Player\xiaozhu-player.exe");
        let ops = register_ops(&PLAYER, exe);
        let cmd = value(&ops, r"Software\Classes\Xiaozhu.Player.mp4\shell\open\command", None).unwrap();
        assert_eq!(cmd, r#""D:\Apps\小注\Xiaozhu Player\xiaozhu-player.exe" "%1""#);
        assert_eq!(value(&ops, r"Software\Classes\.mp4\OpenWithProgids", Some("Xiaozhu.Player.mp4")).as_deref(), Some(""));
        assert_eq!(value(&ops, r"Software\Xiaozhu\XiaozhuPlayer\FileAssociations", Some(".mp3")).as_deref(), Some("Xiaozhu.Player.mp3"));
        assert_eq!(value(&ops, r"Software\RegisteredApplications", Some("XiaozhuPlayer")).as_deref(), Some(r"Software\Xiaozhu\XiaozhuPlayer"));
        assert_eq!(value(&ops, r"Software\Xiaozhu\XiaozhuPlayer", Some("ApplicationName")).as_deref(), Some("小注播放器"));
        // 不允许出现写扩展名默认值的操作
        assert!(!ops.iter().any(|op| matches!(op, Op::SetValue { key, name: None, .. } if key.starts_with(r"Software\Classes\."))));
    }

    #[test]
    fn reader_registration_is_separate_from_player() {
        let exe = Path::new(r"C:\Xiaozhu\xiaozhu-reader.exe");
        let ops = register_ops(&READER, exe);
        assert_eq!(value(&ops, r"Software\Classes\Xiaozhu.Reader.pdf\shell\open\command", None).as_deref(),
            Some(r#""C:\Xiaozhu\xiaozhu-reader.exe" "%1""#));
        assert_eq!(value(&ops, r"Software\RegisteredApplications", Some("XiaozhuReader")).as_deref(), Some(r"Software\Xiaozhu\XiaozhuReader"));
        assert_eq!(ops.iter().filter(|op| matches!(op, Op::SetValue { key, name: Some(n), .. } if key == r"Software\Xiaozhu\XiaozhuReader\FileAssociations" && n == ".pdf")).count(), 1);
    }

    #[test]
    fn unregister_only_targets_own_keys() {
        let ops = unregister_ops(&READER);
        for op in &ops {
            match op {
                Op::DeleteTree { key } => assert!(key.starts_with(r"Software\Xiaozhu\") || key.starts_with(r"Software\Classes\Xiaozhu.Reader."), "{key}"),
                Op::DeleteValue { key, name } => {
                    assert!(matches!((key.as_str(), name.as_str()),
                        (r"Software\Classes\.pdf\OpenWithProgids", "Xiaozhu.Reader.pdf")
                        | (r"Software\Classes\.xmind\OpenWithProgids", "Xiaozhu.Reader.xmind")
                        | (r"Software\RegisteredApplications", "XiaozhuReader")
                    ), "{key}: {name}");
                }
                _ => panic!("unexpected op"),
            }
        }
        assert!(ops.iter().any(|op| matches!(op, Op::DeleteValue { key, name } if key == r"Software\RegisteredApplications" && name == "XiaozhuReader")));
    }
}
