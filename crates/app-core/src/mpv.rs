//! mpv 可信依赖定位。独立播放器不要求 `XIAOZHU_TOOLHUB_ROOT` 环境变量，
//! 也不扫描任意目录或 PATH：只认下面几类来源，且每次都复核文件真实存在。
//!
//! 查找顺序：
//! 1. 应用目录旁边的自带运行组件 `runtime\mpv\mpv.exe`；
//! 2. 安装/登记阶段写入的受信记录 `%LOCALAPPDATA%\Xiaozhu\Dependencies\mpv.json`（带 SHA-256 时强制校验）；
//! 3. 已登记的 ToolHub 根（`toolhub.json`）里的 `updater/config.json` 中 `id=mpv` 的 `cliPath`；
//! 4. 启动参数 `--toolhub-root` 或环境变量 `XIAOZHU_TOOLHUB_ROOT` 指向的 ToolHub（可选，不是必需）。
use std::path::{Path, PathBuf};
use serde_json::Value;

fn valid_mpv(path: &Path) -> bool {
    path.is_absolute()
        && path.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("mpv.exe"))
        && path.is_file()
}

fn toolhub_mpv(root: &Path) -> Option<PathBuf> {
    if !root.is_absolute() { return None; }
    let data = std::fs::read(root.join("updater").join("config.json")).ok()?;
    let value: Value = serde_json::from_slice(&data).ok()?;
    let tools = value["tools"].as_array()?;
    let matches: Vec<_> = tools.iter().filter(|tool| tool["id"].as_str() == Some("mpv")).collect();
    if matches.len() != 1 { return None; }
    let path = PathBuf::from(matches[0]["cliPath"].as_str()?);
    valid_mpv(&path).then_some(path)
}

/// 读取登记记录。记录存在但校验失败时返回 Err，不静默降级到其它来源。
fn registered_mpv(data_dir: &Path) -> Result<Option<PathBuf>, String> {
    let path = data_dir.join("mpv.json");
    let Ok(data) = std::fs::read(&path) else { return Ok(None); };
    let value: Value = serde_json::from_slice(&data).map_err(|_| "播放器组件登记文件格式错误".to_string())?;
    let cli = value["cliPath"].as_str().map(PathBuf::from).ok_or("播放器组件登记缺少 cliPath")?;
    if !valid_mpv(&cli) { return Err("已登记的 mpv.exe 不存在或不是绝对路径".into()); }
    if let Some(expected) = value["sha256"].as_str().filter(|text| !text.is_empty()) {
        let actual = crate::sha256::file_hex(&cli).map_err(|_| "无法校验已登记的播放器组件".to_string())?;
        if !actual.eq_ignore_ascii_case(expected) {
            return Err("已登记的播放器组件校验失败，请重新登记依赖".into());
        }
    }
    Ok(Some(cli))
}

fn registered_toolhub_root(data_dir: &Path) -> Option<PathBuf> {
    let data = std::fs::read(data_dir.join("toolhub.json")).ok()?;
    let value: Value = serde_json::from_slice(&data).ok()?;
    let root = value["root"].as_str()?;
    let path = PathBuf::from(root);
    path.is_absolute().then_some(path)
}

/// 纯函数形式的解析，便于单测不依赖本机安装。
pub fn resolve_with(
    exe_dir: &Path,
    data_dir: &Path,
    toolhub_root: Option<&Path>,
    env_root: Option<&Path>,
) -> Result<PathBuf, String> {
    let bundled = exe_dir.join("runtime").join("mpv").join("mpv.exe");
    if valid_mpv(&bundled) { return Ok(bundled); }
    if let Some(path) = registered_mpv(data_dir)? { return Ok(path); }
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(root) = registered_toolhub_root(data_dir) { roots.push(root); }
    if let Some(root) = toolhub_root { roots.push(root.to_path_buf()); }
    if let Some(root) = env_root { roots.push(root.to_path_buf()); }
    for root in roots {
        if let Some(path) = toolhub_mpv(&root) { return Ok(path); }
    }
    Err("未找到可用的播放组件 mpv。请运行依赖登记脚本，或在小注 ToolHub 中登记 mpv。".into())
}

pub fn resolve_installed(toolhub_root: Option<&Path>) -> Result<PathBuf, String> {
    let exe_dir = crate::paths::exe_dir();
    let data_dir = crate::paths::data_dir("Dependencies");
    let env_root = std::env::var_os("XIAOZHU_TOOLHUB_ROOT").map(PathBuf::from);
    resolve_with(&exe_dir, &data_dir, toolhub_root, env_root.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("xiaozhu-mpv-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fake_mpv(dir: &Path) -> PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        let exe = dir.join("mpv.exe");
        std::fs::write(&exe, b"fake-mpv").unwrap();
        exe
    }

    fn toolhub_with_mpv(root: &Path, mpv: &Path) {
        std::fs::create_dir_all(root.join("updater")).unwrap();
        let config = serde_json::json!({"tools":[{"id":"mpv","cliPath":mpv.to_string_lossy()}]});
        std::fs::write(root.join("updater/config.json"), config.to_string()).unwrap();
    }

    #[test]
    fn ignores_env_and_uses_bundled_component() {
        let exe = temp("bundled");
        let data = temp("bundled-data");
        let bundled = fake_mpv(&exe.join("runtime").join("mpv"));
        assert_eq!(resolve_with(&exe, &data, None, None).unwrap(), bundled);
        let _ = std::fs::remove_dir_all(&exe); let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn uses_registered_dependency_and_verifies_hash() {
        let exe = temp("registered");
        let data = temp("registered-data");
        let mpv = fake_mpv(&temp("registered-mpv"));
        let hash = crate::sha256::file_hex(&mpv).unwrap();
        std::fs::write(data.join("mpv.json"), serde_json::json!({"cliPath":mpv.to_string_lossy(),"sha256":hash}).to_string()).unwrap();
        assert_eq!(resolve_with(&exe, &data, None, None).unwrap(), mpv);
        // 篡改后必须拒绝，而不是悄悄换别的来源
        std::fs::write(&mpv, b"tampered").unwrap();
        assert!(resolve_with(&exe, &data, None, None).unwrap_err().contains("校验失败"));
        let _ = std::fs::remove_dir_all(&exe); let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(mpv.parent().unwrap());
    }

    #[test]
    fn finds_toolhub_without_env_when_root_registered() {
        let exe = temp("toolhub");
        let data = temp("toolhub-data");
        let hub = temp("toolhub-root");
        let mpv = fake_mpv(&temp("toolhub-mpv"));
        toolhub_with_mpv(&hub, &mpv);
        std::fs::write(data.join("toolhub.json"), serde_json::json!({"root":hub.to_string_lossy()}).to_string()).unwrap();
        // env_root = None，证明不设置 XIAOZHU_TOOLHUB_ROOT 也能定位
        assert_eq!(resolve_with(&exe, &data, None, None).unwrap(), mpv);
        // 没有登记根、没有 env 时不能猜测
        std::fs::remove_file(data.join("toolhub.json")).unwrap();
        assert!(resolve_with(&exe, &data, None, None).is_err());
        let _ = std::fs::remove_dir_all(&exe); let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&hub); let _ = std::fs::remove_dir_all(mpv.parent().unwrap());
    }

    #[test]
    fn rejects_non_mpv_executables_in_toolhub_registration() {
        let exe = temp("reject");
        let data = temp("reject-data");
        let hub = temp("reject-root");
        let bad = temp("reject-bad").join("cmd.exe");
        std::fs::write(&bad, b"x").unwrap();
        toolhub_with_mpv(&hub, &bad);
        assert!(resolve_with(&exe, &data, Some(&hub), None).is_err());
        let _ = std::fs::remove_dir_all(&exe); let _ = std::fs::remove_dir_all(&data);
        let _ = std::fs::remove_dir_all(&hub); let _ = std::fs::remove_dir_all(bad.parent().unwrap());
    }
}
