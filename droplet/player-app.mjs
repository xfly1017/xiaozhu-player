// 小注播放器独立窗口：复用共享的播放器交互层（独立播放器逻辑与主桌面完全一致），
// 这里只做文件打开队列、播放列表/续播、本地偏好持久化和窗口动作。
import { mountIndependentPlayer, initialVideoSize, seriesResume } from "./independent-player.mjs";
import { bindTitleBar, syncMaximizeButton, windowIcon } from "./window-controls.mjs";

const invoke = window.__TAURI__.core.invoke;
const event = window.__TAURI__.event;
const currentWindow = window.__TAURI__.window.getCurrentWindow();
const content = document.querySelector("#content");
const status = document.querySelector(".tool-status");
const caption = document.querySelector(".tool-caption");
const openButton = document.querySelector("#openButton");
const defaultButton = document.querySelector("#defaultButton");

const prefs = { volume: 100, speed: 1, muted: false };
let positions = {};
const prefsReady = invoke("player_prefs").then(saved => {
  if (Number.isFinite(saved?.volume)) prefs.volume = saved.volume;
  if (Number.isFinite(saved?.speed)) prefs.speed = saved.speed;
  prefs.muted = saved?.muted === true;
  positions = saved?.positions && typeof saved.positions === "object" ? saved.positions : {};
  return saved;
}).catch(() => prefs);

let playlist = [];
let index = -1;
let currentPath = null;
let lastSave = 0;
let endedHandled = false;
let pickMedia;

function showError(error) {
  status.textContent = String(error?.message || error);
}

function savePrefs(patch) {
  Object.assign(prefs, patch);
  invoke("player_save_prefs", patch).catch(() => {});
}

let lastRecovery = -Infinity;
let opening = 0;
let transfer = null;
const replyReady = event.listen("player-learning-result", ({payload}) => {
  if (transfer && payload?.id === transfer.id) transfer.finish(payload);
});

async function toLearning(confirmed) {
  if (transfer || opening || !currentPath) return;
  if (!confirmed) return pickMedia.confirmEdition();
  const path = currentPath, id = crypto.randomUUID(), state = pickMedia.state();
  let timer;
  const response = new Promise(finish => { transfer = {id, finish}; });
  try {
    await replyReady;
    if (!state.paused) await pickMedia.togglePlay();
    await saveNow();
    status.textContent = "正在打开小注学习…";
    timer = setTimeout(() => transfer?.finish({message:"学习窗口接管超时"}), 185000);
    await invoke("player_learning", {request:{id,path,position:state.position,paused:state.paused,...prefs}});
    const reply = await response;
    if (!reply.ok) throw new Error(reply.message || "学习窗口未能接管视频");
    if (currentPath === path) await currentWindow.close();
  } catch (error) {
    if (!state.paused && currentPath === path && pickMedia.state().paused) await pickMedia.togglePlay().catch(showError);
    showError(error);
  } finally { clearTimeout(timer); transfer = null; }
}
pickMedia = mountIndependentPlayer(content, title => {
  caption.textContent = title;
  status.textContent = "";
  document.body.classList.add("has-file");
}, showError, state => onPlayerState(state), {
  mode: "auto",
  overlayBar: true,
  dragWindow: () => currentWindow.startDragging(),
  caption,
  onTranscript: toLearning,
  onExit: async ({ position, paused }) => {
    if (opening || !currentPath || endedHandled) return;
    if (paused || performance.now() - lastRecovery < 30000) {
      status.textContent = "播放组件已退出，请重新打开文件";
      return;
    }
    lastRecovery = performance.now();
    await openAt(index, position, { automatic: true });
  },
  prefs: () => prefs,
  onPrefs: savePrefs,
  onPart: delta => stepPlaylist(delta),
  toggleFullscreen: async () => {
    const next = !(await currentWindow.isFullscreen());
    await currentWindow.setFullscreen(next);
    return next;
  },
});
content.classList.add("media-content");

let savedPause = null;
let fitPending = false;
let firstShow;
function revealPlayer() {
  return firstShow ??= currentWindow.show().then(() => currentWindow.setFocus()).catch(showError);
}
async function fitVideo(width, height, path) {
  const api = window.__TAURI__.window;
  const [monitor, maximized, fullscreen] = await Promise.all([
    api.currentMonitor(), currentWindow.isMaximized(), currentWindow.isFullscreen()
  ]);
  if (!monitor || maximized || fullscreen || currentPath !== path || opening) return;
  const title = Math.round(content.getBoundingClientRect().top * window.devicePixelRatio);
  const size = initialVideoSize(width, height, monitor.workArea?.size ?? monitor.size, title);
  await currentWindow.setSize(new window.__TAURI__.dpi.PhysicalSize(size.width, size.height));
  if (currentPath === path && !opening) await currentWindow.center();
}
function onPlayerState(state) {
  if (!currentPath) return;
  if (fitPending && !opening && state.videoWidth > 0 && state.videoHeight > 0) {
    fitPending = false;
    if (state.albumArt) revealPlayer();
    else fitVideo(state.videoWidth, state.videoHeight, currentPath).catch(showError).finally(revealPlayer);
  }
  if (state.ended) {
    if (!endedHandled) {
      endedHandled = true;
      positions[currentPath] = {position:0, ended:true, updated:Date.now()/1000};
      invoke("player_save_position", { path: currentPath, position: Number(state.position) || 0, duration: Number(state.duration) || 0, ended: true }).catch(() => {});
      if (playlist.length > 1 && index + 1 < playlist.length) openAt(index + 1, 0, { automatic: true });
    }
    return;
  }
  endedHandled = false;
  if (state.paused && savedPause === state.position) return;
  if (!state.paused) savedPause = null;
  if (Number.isFinite(state.position)) {
    positions[currentPath] = { position: state.position, duration: Number(state.duration) || 0, updated:Date.now()/1000 };
  }
  const now = Date.now();
  if (state.paused || now - lastSave > 2500) {
    if (state.paused) savedPause = state.position;
    lastSave = now;
    invoke("player_save_position", {
      path: currentPath, position: Number(state.position) || 0, duration: Number(state.duration) || 0, ended: false,
    }).catch(() => {});
  }
}

async function saveNow() {
  if (!currentPath || endedHandled) return;
  const state = pickMedia.state();
  if (!state?.active || !Number.isFinite(state.position)) return;
  positions[currentPath] = {position:state.position, duration:state.duration, updated:Date.now()/1000};
  await invoke("player_save_position", {
    path: currentPath, position: Number(state.position) || 0, duration: Number(state.duration) || 0, ended: false,
  }).catch(() => {});
}

async function openAt(target, start = null, { automatic = false, list = playlist, fit = false } = {}) {
  if (target < 0 || target >= list.length) return false;
  await prefsReady;
  const path = list[target];
  const saved = positions[path];
  let resume = start;
  if (resume == null && saved && saved.position > 5 && (!saved.duration || saved.position < saved.duration - 5)) resume = saved.position;
  try {
    opening++;
    const opened = await pickMedia(path, resume).finally(() => { opening--; });
    if (!opened) return false;
    playlist = list;
    index = target;
    currentPath = path;
    fitPending = fit;
    savedPause = null;
    endedHandled = false;
    lastSave = Date.now();
    caption.textContent = path.split(/[\\/]/).pop() || path;
    document.body.classList.add("has-file");
    status.textContent = "";
    pickMedia.setParts?.(playlist.length > 1 ? playlist.length : 0, target, playlist);
    if (!automatic) invoke("player_recent_add", { path }).catch(() => {});
    return true;
  } catch (error) {
    status.textContent = "打开失败：" + String(error?.message || error);
    return false;
  }
}

async function openPaths(paths, start = null, resumeSeries = false) {
  const list = (Array.isArray(paths) ? paths : []).filter(path => typeof path === "string" && path);
  if (!list.length) return;
  await prefsReady;
  if (!opening && currentPath) await saveNow();
  if (resumeSeries && start == null) {
    const resume = seriesResume(list, positions);
    return openAt(resume.index, resume.position, {list, fit:true});
  }
  return openAt(0, start ?? null, { list, fit: true });
}

async function stepPlaylist(delta) {
  const next = index + delta;
  if (next < 0 || next >= playlist.length) return;
  await openAt(next, 0);
}

async function openForward(payload) {
  if (!payload?.files?.length) return;
  let ok = false;
  try { ok = await openPaths(payload.files, payload.start ?? null, !!payload.receipt); }
  finally {
    if (payload.receipt) await invoke("player_open_receipt", {ticket: payload.receipt, ok: !!ok});
  }
}

async function takePending() {
  await openForward(await invoke("player_take_open"));
}

// 先登记打开队列的唤醒事件，再领取启动参数里的文件，避免启动阶段漏消息。
const ready = event.listen("xiaozhu-open-files", () => { takePending().catch(showError); });
(async () => {
  await ready;
  const boot = await invoke("player_bootstrap");
  await prefsReady;
  if (boot?.mpvReady === false) status.textContent = boot.mpvError || "未找到可用的播放组件 mpv";
  await openForward(boot);
  if (!fitPending) revealPlayer();
  else setTimeout(revealPlayer, 1500);
})().catch(error => { showError(error); revealPlayer(); });

openButton.onclick = () => {
  invoke("player_pick").then(files => {
    if (Array.isArray(files) && files.length) return openPaths(files);
  }).catch(showError);
};
defaultButton.onclick = () => {
  status.textContent = "";
  invoke("player_default_settings")
    .then(() => { status.textContent = "已打开 Windows 默认应用设置，请在列表中选择“小注播放器”。"; })
    .catch(error => { status.textContent = "无法打开默认应用设置：" + String(error?.message || error); });
};
document.addEventListener("keydown", keyEvent => {
  if (keyEvent.target?.matches?.(".series-menu")) return;
  if (keyEvent.ctrlKey || keyEvent.metaKey || keyEvent.altKey) return;
  if (!pickMedia.state().active) return;
  const key = keyEvent.key;
  const run = action => { Promise.resolve(action()).catch(showError); };
  if (key === " " || key.toLowerCase() === "k") { keyEvent.preventDefault(); run(() => pickMedia.togglePlay()); }
  else if (key === "ArrowLeft") { keyEvent.preventDefault(); run(() => pickMedia.seekRelative(-5)); }
  else if (key === "ArrowRight") { keyEvent.preventDefault(); run(() => pickMedia.seekRelative(5)); }
  else if (key === "ArrowUp") { keyEvent.preventDefault(); run(() => pickMedia.nudgeVolume(5)); }
  else if (key === "ArrowDown") { keyEvent.preventDefault(); run(() => pickMedia.nudgeVolume(-5)); }
  else if (key.toLowerCase() === "m") { run(() => pickMedia.toggleMute()); }
  else if (key.toLowerCase() === "f") { run(() => pickMedia.toggleFullscreen()); }
  else if (key === "Escape" && pickMedia.isFullscreen()) { run(() => pickMedia.toggleFullscreen()); }
});

for (const button of document.querySelectorAll(".xz-control")) {
  button.style.setProperty("--icon", windowIcon(button.dataset.action));
  button.onclick = async () => {
    try {
      const action = button.dataset.action;
      if (action === "close") { await saveNow(); await currentWindow.close(); return; }
      if (action === "maximize") { await currentWindow.toggleMaximize(); await syncMaximizeButton(currentWindow); return; }
      await currentWindow[action]();
    } catch (error) { showError(error); }
  };
}
currentWindow.onResized?.(() => { syncMaximizeButton(currentWindow).catch(() => {}); });
syncMaximizeButton(currentWindow).catch(() => {});
bindTitleBar(currentWindow, caption.closest("header"));

// 资源管理器拖放：Tauri 原生拖放事件，路径直接当本地文件处理。
window.__TAURI__.webview?.getCurrentWebview?.()?.onDragDropEvent?.(dropEvent => {
  if (dropEvent.payload?.type === "drop") {
    openPaths(dropEvent.payload.paths || []).catch(showError);
  }
})?.catch?.(() => {});

window.addEventListener("beforeunload", () => { saveNow().catch(() => {}); });
