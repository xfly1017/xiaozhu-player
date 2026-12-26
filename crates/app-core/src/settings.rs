//! 独立应用的本地配置文件：只写自己的数据目录，原子替换，读坏时退回空对象而不是崩溃。
use std::path::Path;
use serde_json::Value;

pub fn read_json(path: &Path) -> Value {
    std::fs::read(path).ok()
        .and_then(|data| serde_json::from_slice(&data).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| Value::Object(Default::default()))
}

pub fn write_json_atomic(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "无法创建应用数据目录".to_string())?;
    }
    let text = serde_json::to_vec_pretty(value).map_err(|_| "配置序列化失败".to_string())?;
    let mut tmp = path.as_os_str().to_os_string();
    tmp.push(".tmp");
    let tmp = std::path::PathBuf::from(tmp);
    std::fs::write(&tmp, text).map_err(|_| "配置写入失败".to_string())?;
    std::fs::rename(&tmp, path).map_err(|_| "配置替换失败".to_string())
}

pub fn update_json(path: &Path, change: impl FnOnce(&mut Value)) -> Result<Value, String> {
    let mut value = read_json(path);
    change(&mut value);
    write_json_atomic(path, &value)?;
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_survives_corruption() {
        let dir = std::env::temp_dir().join(format!("xiaozhu-settings-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("player.json");
        assert_eq!(read_json(&path), serde_json::json!({}));
        let value = update_json(&path, |v| { v["volume"] = serde_json::json!(60); }).unwrap();
        assert_eq!(value["volume"], 60);
        assert_eq!(read_json(&path)["volume"], 60);
        std::fs::write(&path, b"{broken").unwrap();
        assert_eq!(read_json(&path), serde_json::json!({}));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
