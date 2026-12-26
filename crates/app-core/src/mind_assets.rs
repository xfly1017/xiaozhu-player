//! 思维导图编辑器资源的共享加载：运行目录优先（便于热更新），否则使用编译期嵌入的同源资源。
pub fn load_mind_assets(runtime_dir: Option<&std::path::Path>) -> [String; 3] {
    let load = |name: &str, fallback: &str| -> String {
        runtime_dir
            .and_then(|dir| std::fs::read_to_string(dir.join(name)).ok())
            .unwrap_or_else(|| fallback.to_string())
    };
    [
        load("styles.css", include_str!("../../../mind/styles.css")),
        load("jszip.min.js", include_str!("../../../mind/jszip.min.js")),
        load("app.js", include_str!("../../../mind/app.js")),
    ]
}

/// 默认运行目录：与主桌面工程原来使用的路径一致（源码树内构建时可直接读盘）。
pub fn default_runtime_dir() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../../apps/android/app/src/main/assets/mind")
}

#[cfg(test)]
mod tests {
    #[test]
    fn embedded_assets_are_non_empty() {
        let assets = super::load_mind_assets(None);
        assert!(assets.iter().all(|text| !text.is_empty()));
        assert!(assets[2].contains("mountMind") || assets[2].contains("__zhu"));
    }
}
