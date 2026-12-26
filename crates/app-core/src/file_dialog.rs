//! 原生文件选择框（Win32 GetOpenFileNameW），不依赖 WebView 的 File System Access API。
use std::path::PathBuf;

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    #[repr(C)]
    pub struct OpenFileName {
        pub size: u32, pub owner: isize, pub instance: isize, pub filter: *const u16, pub custom_filter: *mut u16,
        pub max_custom: u32, pub filter_index: u32, pub file: *mut u16, pub max_file: u32,
        pub file_title: *mut u16, pub max_file_title: u32, pub initial_dir: *const u16, pub title: *const u16,
        pub flags: u32, pub file_offset: u16, pub extension_offset: u16, pub default_extension: *const u16,
        pub custom_data: isize, pub hook: *const c_void, pub template_name: *const u16,
        pub reserved: *mut c_void, pub reserved_flags: u32, pub flags_ex: u32,
    }
    #[link(name = "comdlg32")]
    extern "system" {
        pub fn GetOpenFileNameW(data: *mut OpenFileName) -> i32;
        pub fn GetSaveFileNameW(data: *mut OpenFileName) -> i32;
    }
    pub fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() }
}

#[cfg(windows)]
pub fn save_xmind(owner: isize) -> Option<PathBuf> {
    save_as(owner, "XMind\0*.xmind\0", "xmind")
}

#[cfg(windows)]
pub fn save_as(owner: isize, filter: &str, extension: &str) -> Option<PathBuf> {
    let filter = win::wide(filter);
    let ext = win::wide(extension);
    let mut buffer = vec![0u16; 32768];
    let mut info: win::OpenFileName = unsafe { std::mem::zeroed() };
    info.size = std::mem::size_of_val(&info) as u32;
    info.owner = owner;
    info.filter = filter.as_ptr();
    info.filter_index = 1;
    info.default_extension = ext.as_ptr();
    info.file = buffer.as_mut_ptr();
    info.max_file = buffer.len() as u32;
    info.flags = 0x80000 | 0x800 | 8 | 2; // Explorer、路径存在、保留工作目录、覆盖确认
    if unsafe { win::GetSaveFileNameW(&mut info) } == 0 { return None; }
    Some(PathBuf::from(String::from_utf16(&buffer[..buffer.iter().position(|v| *v == 0)?]).ok()?))
}

/// 选择一个或多个文件。`filter` 使用 Windows 对话框语法。
#[cfg(windows)]
pub fn pick_files(owner: isize, title: &str, filter: &str, allow_multi: bool) -> Result<Vec<PathBuf>, String> {
    let filter = win::wide(filter);
    let title = win::wide(title);
    let mut buffer = vec![0u16; 65536];
    let mut info: win::OpenFileName = unsafe { std::mem::zeroed() };
    info.size = std::mem::size_of::<win::OpenFileName>() as u32;
    info.owner = owner;
    info.filter = filter.as_ptr();
    info.filter_index = 1;
    info.file = buffer.as_mut_ptr();
    info.max_file = buffer.len() as u32;
    info.title = title.as_ptr();
    const OFN_ALLOWMULTISELECT: u32 = 0x0000_0200;
    const OFN_EXPLORER: u32 = 0x0008_0000;
    const OFN_FILEMUSTEXIST: u32 = 0x0000_1000;
    const OFN_NOCHANGEDIR: u32 = 0x0000_0008;
    info.flags = OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_NOCHANGEDIR | if allow_multi { OFN_ALLOWMULTISELECT } else { 0 };
    if unsafe { win::GetOpenFileNameW(&mut info) } == 0 { return Ok(Vec::new()); }
    let end = buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len());
    let first = String::from_utf16_lossy(&buffer[..end]);
    let rest = &buffer[end + 1..];
    let second_end = rest.iter().position(|c| *c == 0).unwrap_or(0);
    if second_end == 0 {
        return Ok(vec![PathBuf::from(first)]);
    }
    // 多选时：第一段是目录，其后每段是一个文件名，以空串结束。
    let dir = PathBuf::from(&first);
    let mut files = Vec::new();
    let mut start = 0usize;
    while start < rest.len() {
        let Some(stop) = rest[start..].iter().position(|c| *c == 0) else { break };
        if stop == 0 { break; }
        let name = String::from_utf16_lossy(&rest[start..start + stop]);
        files.push(dir.join(name));
        start += stop + 1;
    }
    Ok(files)
}

#[cfg(not(windows))]
pub fn pick_files(_owner: isize, _title: &str, _filter: &str, _allow_multi: bool) -> Result<Vec<PathBuf>, String> {
    Err("文件选择目前只支持 Windows".into())
}
