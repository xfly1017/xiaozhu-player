// 播放器交互层：画面由 mpv 原生子窗口渲染，控制栏由 lua 画在视频渲染层，
// 这里只做三件事——命中判定、把状态推给 lua、把动作翻译成受控命令。
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// 与 player-overlay.lua 的 layout() 必须逐项一致，改一处就要改另一处。
// 尺寸基准是 QQ 影音同一窗口下的实测像素（参考窗口 798×538），不按窗口高度取比例。
const REF = { w: 798, bar: 53, play: 36, side: 12, vol: 14, full: 14, fs: 12, gap: 25, pad: 19, pitch: 36 };

function metrics(w, h) {
  let s = 1;
  // 极矮窗格兜底：控制栏最多占画面 20%（lua 侧同一公式）。
  if (REF.bar * s > h * 0.2) s = (h * 0.2) / REF.bar;
  const bar = Math.round(REF.bar * s);
  const top = h - bar;
  const cy = top + Math.round(bar * 0.53);
  const play = Math.round(REF.play * s);
  const icon = Math.round(REF.side * s);
  const vol = Math.round(REF.vol * s);
  const full = Math.round(REF.full * s);
  const fs = Math.round(REF.fs * s);
  const gap = Math.round(REF.gap * s);
  const pad = Math.round(REF.pad * s);
  const pitch = Math.round(REF.pitch * s);
  const compact = w < 560;
  const tiny = w < 400;
  const showPrev = !tiny;
  const showNext = !tiny;
  let group = play;
  if (showPrev) group += icon + gap;
  if (showNext) group += icon + gap;
  const gx = Math.round((w - group) / 2);
  const prevX = gx;
  const playX = showPrev ? gx + icon + gap : gx;
  const nextX = playX + play + gap;
  // 右侧从右往左：全屏、音量、倍速、文字稿。与 lua 的 right_slots() 一致。
  const fullCX = w - pad - full / 2;
  const volCX = fullCX - pitch;
  const speedCX = volCX - pitch;
  const scriptCX = speedCX - pitch;
  return { w, h, s, bar, play, icon, vol, full, fs, gap, pad, pitch, top, cy, prevX, playX, nextX, fullCX, volCX, speedCX, scriptCX, showPrev, showNext, compact, tiny };
}

const near = (x, y, cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;

// 音量滑杆的矩形，命中与拖动换算共用同一套公式。
function volumeTrack(m) {
  const trackH = Math.min(m.bar * 1.15, m.cy - m.vol / 2 - 12);
  const sw = Math.max(6, Math.round(m.bar * 0.10));
  const sx = m.volCX - sw / 2;
  const sy = m.cy - m.vol * 0.5 - 10 - trackH;
  return { x: sx, y: sy, w: sw, h: trackH };
}

function hitTest(m, x, y, hud) {
  if (hud.hover === "vol" || hud.volume_open) {
    const t = volumeTrack(m);
    if (x >= t.x - 8 && x <= t.x + t.w + 8 && y >= t.y - 4 && y <= t.y + t.h + 4) return "vol-slider";
  }
  // 进度条热区：视觉 3px，可点范围上下放宽，便于长视频定位。
  if (y >= m.top - 12 && y <= m.top + 10) return "seek";
  if (y < m.top - 12) return null;
  // 图标本身很小，命中半径不能跟着缩，否则点不中。
  const small = Math.max(m.icon * 1.6, 14);
  if (near(x, y, m.playX + m.play / 2, m.cy, Math.max(m.play * 0.6, 16))) return "play";
  if (m.showPrev && near(x, y, m.prevX + m.icon / 2, m.cy, small)) return "prev";
  if (m.showNext && near(x, y, m.nextX + m.icon / 2, m.cy, small)) return "next";
  if (near(x, y, m.fullCX, m.cy, Math.max(m.full * 1.1, 14))) return "full";
  if (near(x, y, m.volCX, m.cy, Math.max(m.vol * 1.1, 14))) return "vol";
  if (Math.abs(x - m.speedCX) <= m.fs * 1.6 && Math.abs(y - m.cy) <= m.fs * 1.2) return "speed";
  if (near(x, y, m.scriptCX, m.cy, Math.max(m.fs * 1.4, 14))) return "script";
  return "bar";
}

export function seriesMenuLayout(width, height, scale, total, offset) {
  const row = Math.max(1, Math.round(30 * scale));
  const count = Math.min(total, Math.floor(height / row), 40);
  const x = Math.min(Math.round(10 * scale), Math.max(0, width - 1));
  return {x, width:Math.min(width-x, Math.round(240 * scale)), row, count,
    first: Math.max(0, Math.min(offset, total-count))};
}

export function seriesResume(files, positions) {
  let index = 0, latest = -1;
  for (const [n, path] of files.entries()) {
    const updated = Number(positions[path]?.updated);
    if (updated > latest) { latest = updated; index = n; }
  }
  const item = positions[files[index]];
  if (item?.ended) return {index:(index + 1) % files.length, position:0};
  const position = Number(item?.position);
  return {index, position:Number.isFinite(position) && position > 0 &&
    (!item.duration || position < item.duration) ? position : 0};
}

export function initialVideoSize(width, height, work, title) {
  const scale = Math.min(1, work.width * 0.8 / width, (work.height * 0.8 - title) / height);
  return { width: Math.round(width * scale), height: Math.round(height * scale) + title };
}

export function mountIndependentPlayer(root, onTitle, onError, onState = () => {}, options = {}) {
  const invoke = options.invoke || window.__TAURI__.core.invoke;
  root.innerHTML = `<div class="video-surface"></div>`;
  const surface = root.querySelector(".video-surface");

  let active = false, paused = true, position = 0, polling = false, hidden = false, disposed = false, generation = 0;
  // 用户点下播放/暂停时立刻翻转本地意图。500ms 轮询只校准未被新操作覆盖的状态。
  let pauseEpoch = 0;
  let volume = 100, speed = 1, duration = 0, muted = false;
  let fullscreen = false;
  // fixed：独立窗口非全屏，控制栏常显；auto：全屏与工作台窗格，鼠标离开立即隐藏。
  let baseMode = options.mode === "auto" ? "auto" : "fixed";
  const hud = { visible: false, hover: null, hover_x: null, dragging: false, preview: null, parts: 0, index: 0, volume_open: false, volume: 1 };

  let sessionId = null;
  let flightClient = null;
  const instance = globalThis.crypto?.randomUUID?.() || `player-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  // session 是原生层分配的会话号。client 只标识这一次打开，用来取消尚未返回的请求。
  const control = (action, value = null, session = sessionId, extra = null) => {
    const args = { action, value };
    if (session != null) args.intent = session;
    if (extra?.client) args.client = extra.client;
    if (extra?.automatic) args.automatic = true;
    return invoke("native_media_control", args);
  };
  const releaseOwned = (session, client, automatic = false) => {
    if (session == null && !client) return Promise.resolve();
    return control("close", null, session, { client, automatic }).catch(() => {});
  };

  // ---------------------------------------------------------------- 与 lua 同步
  let hudTimer = null, hudDirty = false, hudSending = false;
  function pushHud(immediate = false) {
    hudDirty = true;
    if (immediate) {
      clearTimeout(hudTimer);
      hudTimer = null;
      flushHud();
      return;
    }
    if (hudTimer) return;
    hudTimer = setTimeout(flushHud, 60);
  }
  async function flushHud() {
    hudTimer = null;
    if (!hudDirty || disposed || !active || hudSending) return;
    const ticket = generation;
    hudDirty = false;
    const payload = JSON.stringify({ ...hud, fullscreen, docked: !isAuto() && !options.overlayBar, overlay_bar: !!options.overlayBar });
    if (ticket !== generation || disposed || !active) return;
    hudSending = true;
    try { await invoke("native_media_hud", { payload }); }
    catch (error) { if (ticket === generation && !disposed) onError(error); }
    finally {
      hudSending = false;
      if (hudDirty && active && !disposed) pushHud();
    }
  }

  // ---------------------------------------------------------------- 布局
  let layoutRetry = null;
  async function layout() {
    clearTimeout(layoutRetry);
    if (!active || hidden || disposed) return;
    const ticket = generation;
    const box = surface.getBoundingClientRect();
    // 控制栏画在画面内，mpv 占满整个内容区，不再为 DOM 栏让出高度。
    const applied = await invoke("native_media_layout", { rect: { x: box.x, y: box.y, width: box.width, height: box.height } });
    if (ticket !== generation || disposed) return;
    if (applied === false) {
      clearTimeout(layoutRetry);
      layoutRetry = setTimeout(() => layout().catch(onError), 40);
    }
  }
  const observer = new ResizeObserver(() => layout().catch(onError));
  observer.observe(surface);

  // ---------------------------------------------------------------- 显隐
  let idleTimer = null;
  function isAuto() { return baseMode === "auto" || fullscreen; }
  function show() {
    if (hud.visible) return;
    hud.visible = true;
    pushHud(true);
  }
  function hide() {
    if (!hud.visible) return;
    hud.visible = false;
    hud.hover = null;
    hud.hover_x = null;
    hud.dragging = false;
    hud.preview = null;
    hud.volume_open = false;
    pushHud(true);
  }
  function armIdle() {
    clearTimeout(idleTimer);
    // 全屏时鼠标不会离开窗口，只能靠空闲收起；工作台窗格由 leave 精确收起。
    if (fullscreen) idleTimer = setTimeout(() => { if (!hud.dragging) hide(); }, 2500);
  }

  // ---------------------------------------------------------------- 动作
  async function toggleFullscreen() {
    if (!options.toggleFullscreen) return;
    try {
      setFullscreen(await options.toggleFullscreen());
      layout().catch(onError);
    } catch (error) { onError(error); }
  }

  async function cycleSpeed() {
    const index = SPEEDS.findIndex(v => Math.abs(v - speed) < 0.01);
    speed = SPEEDS[(index + 1) % SPEEDS.length];
    await control("speed", speed);
    options.onPrefs?.({ volume, speed, muted });
    pushHud();
  }

  async function toggleMute() {
    muted = !muted;
    await control("volume", muted ? 0 : volume);
    hud.volume = muted ? 0 : volume / 100;
    options.onPrefs?.({ volume, speed, muted });
    pushHud();
  }

  async function applyVolume(value) {
    volume = clamp(Math.round(value), 0, 100);
    muted = volume === 0;
    hud.volume = volume / 100;
    hud.volume_open = true;
    await control("volume", volume);
    options.onPrefs?.({ volume, speed, muted });
    pushHud();
  }

  function setHover(zone, x) {
    const next = zone === "bar" ? null : zone;
    const open = next === "vol" || next === "vol-slider";
    // 进度条悬停要显示"会跳到哪"，所以把横坐标一起带过去。
    const hoverX = next === "seek" ? Math.round(x) : null;
    if (hud.hover === next && hud.volume_open === open && hud.hover_x === hoverX) return;
    hud.hover = next;
    hud.volume_open = open;
    hud.hover_x = hoverX;
    pushHud();
  }

  // 键盘快捷键与外部调用共用的公开动作；行为与鼠标点击完全一致。
  function togglePlay() {
    pauseEpoch += 1;
    paused = !paused;
    return control(paused ? "pause" : "resume");
  }
  function seekRelative(delta) {
    const base = Number(position) || 0;
    const limit = duration > 0 ? duration : base + Math.max(0, delta);
    const target = clamp(base + delta, 0, limit);
    position = target;
    return control("seek", target);
  }

  // ---------------------------------------------------------------- 指针
  let down = null;          // { zone, x, y, at }
  let dragging = null;      // { lastSeek }
  let preview = 0;
  let lastClick = { at: 0, x: 0, y: 0 };
  let clickTimer = null;
  let volumeDrag = false;
  // 切集要换文件，属于业务动作，由宿主注入的处理函数执行。
  let partHandler = options.onPart || null;
  const caption = options.caption;
  const customMenu = !!(caption && options.overlayBar);
  const menu = caption?.ownerDocument.createElement(customMenu ? "button" : "select");
  let labels = [], selected = 0, menuDown = -1, leaveTimer;
  const closeMenu = () => {
    if (!hud.series) return;
    delete hud.series;
    menuDown = -1;
    menu.setAttribute("aria-expanded", "false");
    pushHud(true);
  };
  function paintMenu(first) {
    const scale = window.devicePixelRatio || 1;
    const box = surface.getBoundingClientRect();
    const m = seriesMenuLayout(Math.round(box.width*scale), Math.round(box.height*scale), scale, labels.length, first);
    if (!m.count) return closeMenu();
    const rows = labels.slice(m.first, m.first+m.count).map(name => {
      const chars = Array.from(name);
      return chars.length > 30 ? chars.slice(0,29).join("")+"…" : name;
    });
    hud.series = {...m, rows, selected};
    menu.setAttribute("aria-expanded", "true");
    show();
    pushHud(true);
  }
  async function choosePart(n) {
    closeMenu();
    if (n === hud.index || menu.disabled) return;
    menu.disabled = true;
    try { await partHandler?.(n - hud.index); }
    catch (error) { onError(error); }
    finally { menu.disabled = false; }
  }
  function enterWindow() {
    clearTimeout(leaveTimer);
    if (active) show();
  }
  function leaveWindow() {
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(() => { closeMenu(); if (!dragging && !volumeDrag) hide(); }, 90);
  }
  if (customMenu) {
    menu.type = "button";
    menu.setAttribute("aria-expanded", "false");
    menu.onclick = () => {
      if (hud.series) return closeMenu();
      selected = hud.index;
      paintMenu(Math.max(0, selected - 3));
    };
    menu.onkeydown = event => {
      const m = hud.series;
      if (!m) return;
      if (event.key === "Escape" || event.key === "Tab") { closeMenu(); return; }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault(); choosePart(selected); return;
      }
      if (!["ArrowDown","ArrowUp"].includes(event.key)) return;
      event.preventDefault();
      selected = clamp(selected + (event.key === "ArrowDown" ? 1 : -1), 0, labels.length-1);
      paintMenu(clamp(m.first, selected-m.count+1, selected));
    };
    const bar = caption.parentElement;
    bar.addEventListener("pointermove", enterWindow);
    bar.addEventListener("pointerleave", leaveWindow);
    bar.addEventListener("pointerdown", e => { if (e.target !== menu) closeMenu(); });
    window.addEventListener("blur", closeMenu);
    window.addEventListener("resize", closeMenu);
  }
  if (menu) {
    menu.className = "series-menu";
    menu.setAttribute("aria-label", "播放系列");
    menu.hidden = true;
    caption.after(menu);
    menu.onchange = async () => {
      const delta = Number(menu.value) - hud.index;
      menu.value = String(hud.index);
      if (!delta || menu.disabled) return;
      menu.disabled = true;
      try { await partHandler?.(delta); }
      catch (error) { onError(error); }
      finally { menu.disabled = false; }
    };
  }

  const ratioAt = (m, x) => clamp(x / m.w, 0, 1);

  function pointer(event) {
    const p = event.payload || event;
    const kind = p.kind;
    if (!active || disposed) return;
    if (customMenu) {
      if (kind === "leave") { leaveWindow(); return; }
      enterWindow();
      const m = hud.series;
      if (m) {
        const row = Math.floor(p.y / m.row);
        const hit = p.x >= m.x && p.x < m.x+m.width && row >= 0 && row < m.count ? row + m.first : -1;
        if (kind === "wheel") paintMenu(m.first - 3*Math.sign(p.delta));
        if (kind === "move" && hit >= 0 && hit !== selected) {
          selected = hit;
          hud.series.selected = hit;
          pushHud();
        }
        if (kind === "down") {
          down = null;
          menuDown = hit;
          if (hit < 0) closeMenu();
        }
        if (kind === "up" && hit >= 0 && menuDown === hit) choosePart(hit);
        return;
      }
    }
    if (hud.confirm_edition) {
      const s = Math.min(1, p.width / 340, p.height / 164);
      const x = (p.x - p.width / 2) / s, y = (p.y - p.height / 2) / s;
      const choice = y >= 15 && y <= 53 && Math.abs(x) >= 8 && Math.abs(x) <= 110 ? Math.sign(x) : 0;
      if (kind === "down") down = { choice };
      if (kind === "up") {
        const accepted = choice && choice === down?.choice;
        down = null;
        if (accepted) {
          hud.confirm_edition = false;
          pushHud(true);
          if (choice > 0) options.onTranscript?.(true);
        }
      }
      return;
    }
    if (kind === "leave") {
      clearTimeout(idleTimer);
      if (isAuto()) hide();
      else setHover(null);
      return;
    }
    const w = Number(p.width) || 0, h = Number(p.height) || 0;
    if (w <= 0 || h <= 0) return;
    const m = metrics(w, h);
    if (kind === "wheel") {
      if (!hud.visible) show();
      armIdle();
      const step = Math.sign(Number(p.delta) || 0);
      if (step) applyVolume(volume + step * 5).catch(onError);
      return;
    }
    if (kind === "move") {
      if (options.dragWindow && !fullscreen && down?.zone === null && p.left &&
          Math.hypot(p.x - down.x, p.y - down.y) > 5) {
        down = null;
        clearTimeout(clickTimer);
        clickTimer = null;
        options.dragWindow().catch(onError);
        return;
      }
      if (!hud.visible) show();
      armIdle();
      if (dragging) {
        preview = ratioAt(m, p.x) * duration;
        hud.hover_x = Math.round(p.x);
        hud.preview = preview;
        hud.dragging = true;
        pushHud();
        // 拖动期间按 10Hz 提交，避免每次移动都触发一次精确 seek。
        if (Date.now() - dragging.lastSeek > 100) {
          dragging.lastSeek = Date.now();
          control("seek", preview).catch(onError);
        }
        return;
      }
      if (volumeDrag) {
        const t = volumeTrack(m);
        applyVolume((t.y + t.h - p.y) / t.h * 100).catch(onError);
        return;
      }
      setHover(hitTest(m, p.x, p.y, hud), p.x);
      return;
    }
    if (kind === "down") {
      if (!hud.visible) show();
      armIdle();
      const zone = hitTest(m, p.x, p.y, hud);
      down = { zone, x: p.x, y: p.y, at: Date.now() };
      if (zone === "seek") {
        dragging = { lastSeek: 0 };
        preview = ratioAt(m, p.x) * duration;
        hud.dragging = true;
        hud.preview = preview;
        hud.hover = "seek";
        hud.hover_x = Math.round(p.x);
        pushHud(true);
      }
      if (zone === "vol-slider") volumeDrag = true;
      return;
    }
    if (kind === "up") {
      if (dragging) {
        const target = ratioAt(m, p.x) * duration;
        dragging = null;
        hud.dragging = false;
        hud.preview = null;
        if (duration > 0) control("seek", target).catch(onError);
        pushHud(true);
        down = null;
        return;
      }
      if (volumeDrag) { volumeDrag = false; down = null; return; }
      const zone = hitTest(m, p.x, p.y, hud);
      const start = down;
      down = null;
      const moved = start ? Math.hypot(p.x - start.x, p.y - start.y) : 999;
      if (start && moved <= 8 && zone && zone !== "bar" && zone !== "seek" && zone === start.zone) {
        switch (zone) {
          case "play": {
            // 不看过期的轮询结果：连续点击按本地意图交替下发，后一次覆盖前一次。
            togglePlay().catch(onError);
            break;
          }
          case "prev": partHandler?.(-1); break;
          case "next": partHandler?.(1); break;
          case "speed": cycleSpeed().catch(onError); break;
          case "script": if (active) options.onTranscript?.(false); break;
          case "vol": toggleMute().catch(onError); break;
          case "full": toggleFullscreen().catch(onError); break;
        }
        return;
      }
      // 画面区域：双击切全屏，单击播放/暂停。
      const now = Date.now();
      const inPicture = start && moved <= 8 && !zone && !start.zone;
      if (inPicture && clickTimer && now - lastClick.at <= 180 &&
          Math.hypot(lastClick.x - p.x, lastClick.y - p.y) <= 8) {
        clearTimeout(clickTimer);
        clickTimer = null;
        lastClick.at = 0;
        toggleFullscreen().catch(onError);
        return;
      }
      if (inPicture) {
        // 双击的第一下不能立刻切换播放状态，否则双击进入全屏前会先暂停一次。
        clearTimeout(clickTimer);
        const ticket = generation;
        clickTimer = setTimeout(() => {
          clickTimer = null;
          if (ticket === generation && active && !disposed) togglePlay().catch(onError);
        }, 180);
      }
      lastClick = { at: now, x: p.x, y: p.y };
      return;
    }
  }

  let unlisten;
  const listen = options.listen || (async fn => window.__TAURI__.event.listen("native-media-pointer", fn));
  listen(pointer).then(fn => { if (disposed || !fn) { fn?.(); return; } unlisten = fn; }).catch(onError);

  // ---------------------------------------------------------------- 状态轮询
  const timer = setInterval(async () => {
    if (!active || polling || disposed) return;
    const current = generation;
    const pauseSeen = pauseEpoch;
    polling = true;
    try {
      const state = await control("status");
      if (disposed || !active || current !== generation || state?.stale) return;
      if (state.released) {
        active = false; paused = true; sessionId = null; flightClient = null;
        hud.visible = false;
        return;
      }
      if (state.exited && options.onExit) {
        await options.onExit({ position, paused: paused || state.paused });
        return;
      }
      if (pauseSeen === pauseEpoch && typeof state.paused === "boolean") paused = state.paused;
      position = Number(state.position) || 0;
      duration = Number(state.duration) || 0;
      onState(state);
    } catch (error) { onError(error); } finally { polling = false; }
  }, 500);

  const dispose = () => {
    disposed = true; generation++;
    const session = sessionId, client = flightClient;
    sessionId = null; flightClient = null; active = false;
    clearInterval(timer); clearTimeout(hudTimer); clearTimeout(idleTimer); clearTimeout(clickTimer);
    observer.disconnect(); unlisten?.();
    window.removeEventListener("beforeunload", dispose);
    window.removeEventListener("resize", refresh);
    window.removeEventListener("scroll", refresh, true);
    releaseOwned(session, client);
  };
  const refresh = () => layout().catch(onError);
  window.addEventListener("resize", refresh);
  window.addEventListener("scroll", refresh, true);
  window.addEventListener("beforeunload", dispose, { once: true });

  const stale = (ticket) => disposed || ticket !== generation;
  const pick = async (reference = null, start = null, transfer = null) => {
    hud.confirm_edition = false;
    clearTimeout(clickTimer);
    clickTimer = null;
    dragging = down = null;
    volumeDrag = false;
    const ticket = ++generation;
    const client = `${instance}:${ticket}`;
    flightClient = client;
    let result;
    try {
      result = await invoke("native_media_open", { reference, start, client });
    } catch (error) {
      if (stale(ticket)) return false;
      throw error;
    }
    // 过期的打开只携带自己的 client 或自己的 session_id。
    // 不能发不带目标的 close，否则会把已经在播的下一次会话关掉。
    if (!result || result.stale || stale(ticket)) {
      await releaseOwned(result?.session_id ?? null, client, true);
      return false;
    }
    const mine = result.session_id ?? null;
    sessionId = mine;
    hidden = false; active = true;
    position = Number(start) || 0;
    // 宿主可以注入本地偏好（独立播放器保存的音量/倍速）；没有注入时保持原默认值。
    const prefs = transfer || options.prefs?.() || null;
    volume = prefs ? clamp(Math.round(Number(prefs.volume ?? 100)), 0, 100) : 100;
    muted = prefs ? prefs.muted === true || volume === 0 : false;
    speed = prefs ? (SPEEDS.find(v => Math.abs(v - Number(prefs.speed)) < 0.01) ?? 1) : 1;
    duration = 0; paused = true;
    hud.preview = null; hud.dragging = false; hud.hover = null; hud.volume = muted ? 0 : volume / 100;
    onTitle(result.title);
    const abandon = async () => {
      await releaseOwned(mine, client, true);
      if (sessionId === mine) sessionId = null;
    };
    if (stale(ticket)) { await abandon(); return false; }
    await layout();
    if (stale(ticket)) { await abandon(); return false; }
    hud.visible = baseMode === "fixed" && !fullscreen;
    pushHud(true);
    if (stale(ticket)) { await abandon(); return false; }
    if (volume !== 100 || muted) await control("volume", muted ? 0 : volume, mine);
    if (speed !== 1) await control("speed", speed, mine);
    if (stale(ticket)) return false;
    if (transfer?.paused) { await control("pause", null, mine); return !stale(ticket); }
    const resumed = await control("resume", null, mine, { automatic: true });
    if (resumed?.continuation_canceled || resumed?.stale) return false;
    if (stale(ticket)) return false;
    paused = Boolean(resumed?.user_paused || resumed?.paused);
    return true;
  };
  pick.dispose = dispose;
  pick.confirmEdition = () => {
    if (!active) return;
    clearTimeout(clickTimer);
    hud.confirm_edition = true;
    pushHud(true);
  };
  pick.refreshLayout = refresh;
  pick.hide = () => { hidden = true; hud.visible = false; pushHud(true); invoke("native_media_layout", { rect: null }).catch(onError); };
  pick.show = () => { hidden = false; refresh(); };
  pick.close = async () => {
    generation++;
    const session = sessionId, client = flightClient;
    sessionId = null; flightClient = null; active = false;
    hud.visible = false;
    await releaseOwned(session, client);
  };
  pick.state = () => ({ active, paused, position, duration });
  pick.setParts = (parts, index, entries, earlier = []) => {
    hud.parts = Number(parts) || 0;
    hud.index = Number(index) || 0;
    if (customMenu) {
      closeMenu();
      labels = parts && entries ? entries.map(item => (item.path || item).split(/[\\/]/).pop()) : [];
      menu.hidden = !labels.length;
      caption.hidden = !menu.hidden;
      menu.textContent = labels[hud.index] || "";
      menu.title = menu.textContent;
    } else if (menu) {
      if (entries) {
        menu.replaceChildren();
        [...earlier, ...entries].forEach((item, i) => {
          const row = menu.ownerDocument.createElement("option");
          const path = item.path || item;
          row.textContent = path.split(/[\\/]/).pop();
          row.value = String(i - earlier.length);
          row.disabled = i < earlier.length;
          menu.append(row);
        });
      } else if (!parts) menu.replaceChildren();
      menu.hidden = !menu.options.length;
      caption.hidden = !menu.hidden;
      menu.value = String(hud.index);
      menu.title = caption.textContent;
    }
    pushHud();
  };
  function setFullscreen(value) {
    fullscreen = Boolean(value);
    hud.visible = true;
    pushHud(true);
    armIdle();
  }
  pick.setFullscreen = setFullscreen;
  // 同一个窗口既可能被独立打开，也可能被学习工作台贴到窗格里：
  // 后者要求鼠标离开立即收起，所以模式由宿主在装载学习会话时切换。
  pick.setMode = value => {
    baseMode = value === "auto" ? "auto" : "fixed";
    hud.visible = baseMode === "fixed";
    pushHud(true);
  };
  pick.setPartHandler = fn => { partHandler = fn; };
  pick.cycleSpeed = cycleSpeed;
  pick.togglePlay = togglePlay;
  pick.seekRelative = seekRelative;
  pick.nudgeVolume = value => applyVolume(volume + value);
  pick.toggleMute = toggleMute;
  pick.toggleFullscreen = toggleFullscreen;
  pick.isFullscreen = () => fullscreen;
  return pick;
}

export function mountWorkspacePlayer(root, bridge, hooks = {}) {
  const listeners = new Set();
  const status = document.createElement("p");
  const host = document.createElement("div"); host.className = "embedded-player";
  const open = document.createElement("button"); open.textContent = "打开音视频";
  root.replaceChildren(open, status, host);
  const notify = state => { for (const fn of listeners) fn(state); };
  let partHandler = null;
  const pick = mountIndependentPlayer(host, title => { status.textContent = ""; open.hidden = true; }, error => { status.textContent = String(error?.message || error); }, state => notify({ ...state, kind: "status" }), {
    mode: "auto",
    onPart: delta => partHandler?.(delta),
    onTranscript: () => hooks.onTranscript?.(),
    invoke: (command, args) => bridge(command.replace("native_media_", ""), args),
    listen: async fn => {
      const handler = event => {
        if (event.source === window.parent && event.data?.type === "xiaozhu-media-pointer") fn({ payload: event.data.pointer });
      };
      window.addEventListener("message", handler);
      return () => window.removeEventListener("message", handler);
    },
  });
  open.onclick = () => pick().catch(error => { status.textContent = String(error); });
  const dispose = () => { listeners.clear(); pick.dispose(); root.replaceChildren(); };
  dispose.openPath = async (reference, options = {}) => { if (!await pick(reference, options.position ?? null)) throw new Error("媒体未能打开"); };
  dispose.onStatus = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  for (const name of ["refreshLayout", "hide", "show", "state", "setParts", "setFullscreen", "cycleSpeed", "setMode", "setPartHandler"]) dispose[name] = pick[name];
  dispose.setPartHandler = fn => { partHandler = fn; };
  dispose.close = async () => { await pick.close(); notify({ kind: "closed" }); open.hidden = false; };
  return dispose;
}
