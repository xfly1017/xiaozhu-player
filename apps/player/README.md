# 小注独立播放器

状态为已部署，版本 1.6，日期 2026-12-21。范围为 Windows 独立播放。来源为本目录 src/main.rs、../../droplet/player-app.mjs 和平台 player_delivery.py。未决为真人语音续播、首帧计时和鼠标手感。

标题或空白区域双击可最大化及还原，右上角三键共用桌面窗口规范。学习平台和独立播放器共用 player-overlay.lua。脚本每 100 毫秒读取 %LOCALAPPDATA%/Xiaozhu/speaker-duck.until，生效时临时降低 15 dB，释放或 12 秒未续期时每步恢复 5 dB。用户音量和播放状态保持不变。修改 Lua 后须重新构建两个程序。见[验收与回退](../../../../docs/operations/OH2P_LOCAL_FIRST_ROUTING.md)。

直接打开本机文件不要求工作引擎运行。普通语音和水滴点播由面板交付，学习窗口仍内嵌 mpv。播放器发起学习整理走反向接口 `POST /api/desktop/learning/player`，等待工作台接管后才关闭原窗口。

## 从控制面板打开

已认证的桌面父页调用 `POST /api/desktop/player/open`，沿用面板会话。示例仅展示请求体，路径须替换为授权检索返回的逻辑路径。

```json
{"paths":["shared/example/01.mp4","shared/example/02.mp4"],"resume_series":true}
```

- 仅整剧匹配传入 `resume_series: true`，按当前列表恢复观看位置。指定集数时将目标放在首位，省略该字段，从 0 秒开始。直接双击文件仍遵循本地单文件进度。
- 每个路径均检查授权、媒体类型及文件存在性。列表最多 1000 项，同时受 Windows 命令行长度限制。拒绝原因包括 `invalid_playlist`、`playlist_too_long`、`media_unavailable`、`player_unavailable` 和 `player_launch_failed`。
- HTTP 成功后仍须检查 `data.opened`。只有播放器完成加载并发出对应事件才为真。失败或超时时读取 `data.message`，先核对窗口，避免重复播放。不要手工配置 `XIAOZHU_OPEN_RECEIPT`。

## 构建与验证

在 `platform/desktop` 执行 `node --test tests/*.test.cjs` 和 `cargo build --offline --release -p xiaozhu-player`。构建不替换安装版。部署需同步面板、播放器及相应中继代码，核对[版本与回退](../../../../docs/context/CURRENT_STATE.md)。详见[播放器规范](../../../../docs/specifications/PLAYER_P0_SCOPE.md)和[点播排障](../../../../docs/operations/OH2P_LOCAL_FIRST_ROUTING.md)。
