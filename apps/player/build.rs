const COMMANDS: &[&str] = &[
    "player_learning",
    "player_open_receipt",
    "player_bootstrap", "player_take_open", "player_pick", "player_prefs", "player_save_prefs",
    "player_save_position", "player_recent_add", "player_recent_list", "player_default_settings",
    "native_media_open", "native_media_layout", "native_media_control", "native_media_hud",
];

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("player permission manifest failed");
}
