const ICONS = {
  minimize: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 1"><path fill="#1f1f1f" d="M0 0 H10 V1 H0 Z"/></svg>',
  maximize: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path fill="#1f1f1f" fill-rule="evenodd" d="M0 0 H10 V10 H0 Z M1 1 H9 V9 H1 Z"/></svg>',
  restore: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path fill="#1f1f1f" fill-rule="evenodd" d="M0 2H8V10H0Z M1 3H7V9H1Z M2 0H10V8H9V1H2Z"/></svg>',
  close: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path fill="#1f1f1f" d="M1.25734,0.55026 L10.44977,9.74266 L9.74265,10.44977 L0.55022,1.25736 Z"/><path fill="#1f1f1f" d="M10.44977,1.25736 L1.25734,10.44977 L0.55022,9.74266 L9.74265,0.55026 Z"/></svg>'
};

export function windowIcon(name) {
  if (!ICONS[name]) return "";
  return `url("data:image/svg+xml,${encodeURIComponent(ICONS[name])}")`;
}

export async function syncMaximizeButton(currentWindow, root = document) {
  const button = root.querySelector('.xz-control[data-action="maximize"], .window-control[data-action="maximize"]');
  if (!button || !currentWindow?.isMaximized) return;
  const maximized = await currentWindow.isMaximized();
  button.style.setProperty("--icon", windowIcon(maximized ? "restore" : "maximize"));
  button.setAttribute("aria-label", maximized ? "还原" : "最大化或还原");
}

export function applyWindowIcons(root = document) {
  for (const button of root.querySelectorAll(".xz-control, .window-control")) {
    const name = button.dataset.action;
    if (!ICONS[name]) continue;
    button.style.setProperty("--icon", windowIcon(name));
  }
}

export function bindTitleBar(currentWindow, bar, root = document) {
  if (!bar || bar.dataset.titleBound) return;
  bar.dataset.titleBound = "1";
  const free = event => event.button === 0 && !event.target.closest("button,a,input,select,textarea,[contenteditable],[role=tab],.xz-tab,.xz-controls,.tool-actions");
  let down;
  bar.addEventListener("pointerdown", event => { down = free(event) ? event : null; });
  bar.addEventListener("pointermove", event => {
    if (!down || event.pointerId !== down.pointerId || !(event.buttons & 1)) return;
    if (Math.hypot(event.clientX-down.clientX,event.clientY-down.clientY) < 4) return;
    down = null;
    currentWindow.startDragging().catch(console.error);
  });
  for (const type of ["pointerup","pointercancel"]) bar.addEventListener(type, () => { down = null; });
  bar.addEventListener("dblclick", event => {
    if (!free(event)) return;
    event.preventDefault();
    currentWindow.toggleMaximize().then(() => syncMaximizeButton(currentWindow, root)).catch(console.error);
  });
}

export function bindWindowControls(currentWindow, root = document) {
  bindTitleBar(currentWindow, root.matches?.("header") ? root : root.querySelector("header.xz-chrome"), root);
  applyWindowIcons(root);
  for (const button of root.querySelectorAll(".xz-control")) {
    if (button.dataset.chromeBound === "1") continue;
    button.dataset.chromeBound = "1";
    button.addEventListener("click", () => {
      const action = button.dataset.action;
      const call = action === "maximize" ? currentWindow.toggleMaximize()
        : action === "close" ? currentWindow.close()
        : currentWindow[action]();
      call.then(() => action === "maximize" ? syncMaximizeButton(currentWindow, root) : undefined).catch(console.error);
    });
  }
  currentWindow.onResized?.(() => { syncMaximizeButton(currentWindow, root).catch(() => {}); });
  return syncMaximizeButton(currentWindow, root);
}
