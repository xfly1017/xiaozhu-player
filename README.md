# Xiaozhu player

Windows x64 portable application. Download the ZIP and matching SHA-256 file from Releases. Check the digest, extract the archive and start `xiaozhu-player.exe`.

Requires WebView2. Playback requires mpv. Provide runtime/mpv/mpv.exe beside the player or use an existing trusted Xiaozhu or ToolHub registration. The ZIP does not include mpv.

## Build

Use Rust MSVC and the Windows SDK. Run `cargo test --workspace --locked --release` and `cargo build --locked --release --manifest-path apps/player/Cargo.toml`. The release workflow checks the executable product version against the tag.
