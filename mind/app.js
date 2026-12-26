const SVG_NS = "http://www.w3.org/2000/svg";

export function mountMind(root) {
const doc = root.ownerDocument;
const win = doc.defaultView || window;
root.tabIndex = 0;
root.addEventListener("pointerdown", (event) => {
  if (isTextInputTarget(event.target)) return;
  root.focus();
});

const dom = {
  fileInput: root.querySelector("#fileInput"),
  openButton: root.querySelector("#openButton"),
  saveButton: root.querySelector("#saveButton"),
  boldButton: root.querySelector("#boldButton"),
  colorButtons: Array.from(root.querySelectorAll(".color-button")),
  viewport: root.querySelector("#viewport"),
  svg: root.querySelector("#mindmap"),
  stage: root.querySelector("#stage"),
  emptyState: root.querySelector("#emptyState"),
  status: root.querySelector("#status"),
  zoomOut: root.querySelector("#zoomOut"),
  zoomIn: root.querySelector("#zoomIn"),
  zoomLabel: root.querySelector("#zoomLabel"),
  resetView: root.querySelector("#resetView"),
};

const state = {
  scale: 1,
  tx: 80,
  ty: 80,
  currentRoot: null,
  isDragging: false,
  dragStart: null,
  viewStart: null,
  lastFile: null,
  fileHandle: null,
  selectedNode: null,
  editing: null,
  isDirty: false,
  wasDragging: false,
  _justCommitted: false,
  isActive: false,
  capturedPointerId: null,
  pointerDownNodeId: null,
  activePointers: new Map(),
  pinchStart: null,
  resources: new Map(),
  imageDims: new Map(),
  isEditingMode: false,
  undoStack: [],
  redoStack: [],
  registry: new Map(),
  nodeDrag: null,
  widthDrag: null,
  dropHint: null,
};

const layoutDefaults = {
  font: "16px Segoe UI, Microsoft YaHei, Arial, sans-serif",
  rootFont: "700 20px Segoe UI, Microsoft YaHei, Arial, sans-serif",
  horizontalGap: 36,
  rootHorizontalGap: 42,
  verticalGap: 6,
  downGap: 16,
  downIndent: 34,
  siblingGap: 4,
  nodePaddingX: 0,
  nodePaddingY: 0,
  rootPaddingX: 14,
  rootPaddingY: 9,
  lineHeight: 20,
  rootLineHeight: 28,
  minWidth: 0,
  maxWidth: 520,
  underlinePad: 3,
  columnGap: 2,
  collisionPadX: 4,
  collisionPadY: 2,
  underlineSidePad: 0,
  textBaselineOffset: 16,
  rootTextBaselineOffset: 20,
  underlineGap: 6,
  leafTrailingPad: 4,
};

const textMeasure = doc.createElement("canvas").getContext("2d");
textMeasure.font = layoutDefaults.font;

dom.openButton?.addEventListener("click", openFileDialog);
dom.saveButton?.addEventListener("click", () => saveFile());
dom.boldButton.addEventListener("click", toggleSelectedBold);
dom.colorButtons.forEach((button) => {
  button.style.setProperty("--swatch", button.dataset.color);
  button.addEventListener("click", () => setSelectedTextColor(button.dataset.color));
});
updateStyleToolbar();

function updateStyleToolbar() {
  const selected = state.selectedNode;
  dom.boldButton.classList.toggle("active", Boolean(selected?.style?.bold));
  dom.boldButton.disabled = !state.isEditingMode || !selected;
  dom.colorButtons.forEach((button) => {
    button.disabled = !state.isEditingMode || !selected;
    button.classList.toggle("active", Boolean(selected?.style?.color === button.dataset.color));
  });
}

function toggleSelectedBold() {
  if (!state.isEditingMode || !state.selectedNode) return;
  pushHistory();
  state.selectedNode.style = state.selectedNode.style || {};
  state.selectedNode.style.bold = !state.selectedNode.style.bold;
  state.isDirty = true;
  updateStyleToolbar();
  reRender();
}

function setSelectedTextColor(color) {
  if (!state.isEditingMode || !state.selectedNode) return;
  state.selectedNode.style = state.selectedNode.style || {};
  state.selectedNode.style.color = color;
  state.isDirty = true;
  updateStyleToolbar();
  reRender();
}

dom.fileInput.addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  state.fileHandle = null;
  state.lastFile = file;
  await renderFile(file);
  return Boolean(state.currentRoot);
  if (state.currentRoot) startAutoSave();
  event.target.value = "";
});

async function openFileDialog() {
  if ("showOpenFilePicker" in win) {
    try {
      const [handle] = await win.showOpenFilePicker({
        types: [{ description: "XMind Files", accept: { "application/zip": [".xmind"] } }],
      });
      state.fileHandle = handle;
      const file = await handle.getFile();
      state.lastFile = file;
      await renderFile(file);
      if (state.currentRoot) startAutoSave();
    } catch (err) {
      if (err.name !== "AbortError") {
        console.error(err);
        setStatus("打开文件失败");
      }
    }
  } else {
    dom.fileInput.click();
  }
}




  async function renderFile(file) {
  commitEdit();
  try {
    const root = await readXMindFile(file);
    state.registry = new Map();
    rememberNode(root);
    state.undoStack = [];
    state.redoStack = [];
    const measuredRoot = measureTree(root);
    computeLayout(measuredRoot, 0, 0, "right");
    drawTree(measuredRoot);
    if (!restoreCanvas()) focusReadableStart(measuredRoot);
    dom.emptyState.classList.add("hidden");
    state.isDirty = false;
    refreshStatus();
  } catch (error) {
    clearCanvas();
    dom.emptyState.classList.remove("hidden");
    state.currentRoot = null;
    setStatus(error instanceof Error ? error.message : "解析失败");
    console.error(error);
  }

}

root.__zhuLoadXmind = async function loadXmindFromFlutter(payload) {
  root.__zhuViewKey = payload.viewKey;
  const binary = atob(payload.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const file = new File([bytes], payload.name || "mind.xmind", {
    type: "application/zip",
  });
  state.fileHandle = null;
  state.lastFile = file;
  await renderFile(file);
};

root.__zhuSetEditMode = function setEditMode(enabled) {
  state.isEditingMode = Boolean(enabled);
  if (!state.isEditingMode) {
    commitEdit();
    deselectNode();
  }
  root.classList.toggle("is-editing", state.isEditingMode);
  updateStyleToolbar();
  refreshStatus();
};

// 桌面独立窗口复用同一编辑器；自动保存只使用用户选定的可写句柄。
root.__zhuSaveToHandle = async function saveToHandle(handle, { force = false } = {}) {
  commitEdit();
  if ((!state.isDirty && !force) || !state.currentRoot) return;
  const snapshot = JSON.stringify(treeToContentJson(state.currentRoot));
  await saveFile({ autosaveHandle: handle });
  if (snapshot !== JSON.stringify(treeToContentJson(state.currentRoot))) state.isDirty = true;
  refreshStatus();
};
root.__zhuHasChanges = () => state.isDirty || Boolean(state.editing);
root.__zhuIsEditing = () => Boolean(state.editing);
// 可选宿主显示偏好接口；不改变既有Android调用或文件正文。
root.__zhuGetZoom = () => state.scale;
root.__zhuGetDocumentId = () => state.currentRoot?.id || null;
root.__zhuSetZoom = function setZoomFromHost(scale) {
  if (!Number.isFinite(scale) || scale < 0.25 || scale > 12) throw new Error("缩放比例无效");
  const key = viewStorageKey();
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(key) || "null"); } catch { saved = null; }
  if (saved && Math.abs(saved.scale - scale) < 0.001 && Number.isFinite(saved.tx) && Number.isFinite(saved.ty)) {
    state.restoringView = true;
    state.scale = scale;
    state.tx = saved.tx;
    state.ty = saved.ty;
    ensureVisibleCanvas();
    state.restoringView = false;
    updateTransform();
    return;
  }
  const rect = dom.viewport.getBoundingClientRect();
  zoomAt(scale / state.scale, rect.left + rect.width / 2, rect.top + rect.height / 2);
};
root.__zhuFit = fitTree;

root.__zhuZoomOut = function zoomOutFromFlutter() {
  zoomBy(0.86);
};

root.__zhuZoomIn = function zoomInFromFlutter() {
  zoomBy(1.16);
};

root.__zhuResetView = function resetViewFromFlutter() {
  commitEdit();
  if (state.currentRoot) {
    focusReadableStart(state.currentRoot);
  } else {
    state.scale = 1;
    state.tx = 80;
    state.ty = 80;
    updateTransform();
  }
};

root.__zhuSaveCurrent = async function saveCurrentFromFlutter() {
  root.__zhuSetEditMode(false);
  await saveFile({ channel: true });
};

root.__zhuSaveResult = function saveResultFromHost(success) {
  if (success) state.isDirty = false;
  refreshStatus();
};
// 宿主直写模式：生成包含图片等资源的完整 XMind 字节，交给宿主写回指定路径。
// channel 模式（Android）为兼容旧通道不带资源；本接口保留资源，避免覆盖原件时丢失图片。
root.__zhuExportForHost = async function exportForHost({ keepDirty = false } = {}) {
  commitEdit();
  if (!state.currentRoot || typeof JSZip === "undefined") return null;
  const zip = await JSZip.loadAsync(await state.lastFile.arrayBuffer());
  if (state.legacyDocument) {
    updateLegacyTopic(state.currentRoot, state.currentRoot.legacyElement);
    zip.file("content.xml", new XMLSerializer().serializeToString(state.legacyDocument));
  } else {
    zip.file("content.json", JSON.stringify(treeToContentJson(state.currentRoot), null, 2));
  }
  for (const [path, dataUri] of state.resources) {
    try { zip.file(path, dataUrlToBinary(dataUri)); }
    catch (e) { /* skip unreadable resource */ }
  }
  const blob = await zip.generateAsync({ type: "blob", compression: "DEFLATE" });
  const base64 = await blobToBase64(blob);
  if (!keepDirty) state.isDirty = false;
  refreshStatus();
  return base64;
};

dom.zoomOut.addEventListener("click", () => zoomBy(0.86));
dom.zoomIn.addEventListener("click", () => zoomBy(1.16));
root.querySelector("#fitButton")?.addEventListener("click", () => fitTree());
dom.resetView.addEventListener("click", () => {
  commitEdit();
  if (state.currentRoot) {
    focusReadableStart(state.currentRoot);
  } else {
    state.scale = 1;
    state.tx = 80;
    state.ty = 80;
    updateTransform();
  }
});

dom.viewport.addEventListener("wheel", (event) => {
  event.preventDefault();
  const factor = event.deltaY < 0 ? 1.1 : 0.9;
  zoomAt(factor, event.clientX, event.clientY);
}, { passive: false });

dom.viewport.addEventListener("pointerdown", (event) => {
  activateMind();
  state.activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (state.activePointers.size >= 2) {
    beginPinch();
    state.isDragging = false;
    state.dragStart = null;
    state.viewStart = null;
    state.wasDragging = true;
    return;
  }
  if (eventPathHas(event, "width-handle") && state.selectedNode) {
    pushHistory();
    state.widthDrag = {
      node: state.selectedNode,
      startX: event.clientX,
      startWidth: state.selectedNode.width,
    };
    state.isDragging = false;
    state.pendingNode = null;
    try { dom.viewport.setPointerCapture(event.pointerId); } catch { /* 句柄在节点外侧，捕获后仍能收到移动 */ }
    return;
  }
  const nodeGroup = findNodeGroupFromEvent(event);
  state.pointerDownNodeId = nodeGroup?.getAttribute("data-id") || null;
  const pressed = state.pointerDownNodeId && state.currentRoot
    ? findNodeById(state.currentRoot, state.pointerDownNodeId) : null;
  if (state.isEditingMode && pressed && !pressed.isRoot && event.button === 0) {
    state.pendingNode = { node: pressed, x: event.clientX, y: event.clientY };
    state.isDragging = false;
    try { dom.viewport.setPointerCapture(event.pointerId); state.capturedPointerId = event.pointerId; } catch { state.capturedPointerId = null; }
    return;
  }
  state.isDragging = true;
  state.dragStart = { x: event.clientX, y: event.clientY };
  state.viewStart = { x: state.tx, y: state.ty };
  try {
    dom.viewport.setPointerCapture(event.pointerId);
    state.capturedPointerId = event.pointerId;
  } catch {
    state.capturedPointerId = null;
  }
});

dom.viewport.addEventListener("pointermove", (event) => {
  if (state.activePointers.has(event.pointerId)) {
    state.activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  }
  if (state.activePointers.size >= 2) {
    updatePinch();
    return;
  }
  if (state.widthDrag) {
    const dx = (event.clientX - state.widthDrag.startX) / state.scale;
    state.widthDrag.node.customWidth = clamp(state.widthDrag.startWidth + dx, 48, 720);
    reRender();
    return;
  }
  if (state.nodeDrag) {
    updateNodeDrag(event);
    return;
  }
  if (state.pendingNode) {
    const dx = event.clientX - state.pendingNode.x;
    const dy = event.clientY - state.pendingNode.y;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
      state.nodeDrag = { node: state.pendingNode.node };
      state.pendingNode = null;
      state.wasDragging = true;
      dom.viewport.classList.add("dragging");
      updateNodeDrag(event);
    }
    return;
  }
  if (!state.isDragging || !state.dragStart || !state.viewStart) return;
  const dx = event.clientX - state.dragStart.x;
  const dy = event.clientY - state.dragStart.y;
  if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
    dom.viewport.classList.add("dragging");
    state.wasDragging = true;
  }
  state.tx = state.viewStart.x + dx;
  state.ty = state.viewStart.y + dy;
  updateTransform();
});

dom.viewport.addEventListener("pointerup", stopPointerInteraction);
dom.viewport.addEventListener("pointercancel", stopPointerInteraction);
win.addEventListener("beforeunload", (event) => {
  if (state.isDirty) {
    event.preventDefault();
  }
});
win.addEventListener("resize", syncSvgViewport);

dom.viewport.addEventListener("click", (event) => {
  if (state.wasDragging) {
    state.wasDragging = false;
    return;
  }
  if (state._justCommitted) {
    state._justCommitted = false;
    if (eventPathHas(event, "width-handle")) return;
  }
  handleSVGClick(event);
});

dom.viewport.addEventListener("dblclick", (event) => {
  handleSVGDblClick(event);
});

win.addEventListener("keydown", handleKeydown);

function handleKeydown(event) {
  if (!state.isActive) return;
  const target = event.target;
  if (state.editing) return;
  if (isTextInputTarget(target)) return;

  const hasSelection = state.selectedNode && state.currentRoot;
  if (!state.isEditingMode) {
    if (event.key === "Escape" && state.selectedNode) {
      event.preventDefault();
      deselectNode();
    }
    return;
  }

  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
    event.preventDefault();
    if (event.shiftKey) redoEdit(); else undoEdit();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
    event.preventDefault();
    redoEdit();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c" && hasSelection) {
    event.preventDefault();
    state.clipboard = cloneSubtree(state.selectedNode);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "x" && hasSelection && !state.selectedNode.isRoot) {
    event.preventDefault();
    state.clipboard = cloneSubtree(state.selectedNode);
    deleteNode(state.selectedNode);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v" && state.clipboard && hasSelection) {
    event.preventDefault();
    pasteClipboard(state.selectedNode);
    return;
  }
  if (event.key === " " && hasSelection) {
    event.preventDefault();
    toggleFold(state.selectedNode);
    return;
  }
  if (event.key === "Tab") {
    event.preventDefault();
    if (hasSelection) addChild(state.selectedNode);
  } else if (event.key === "Enter") {
    event.preventDefault();
    if (hasSelection) addSibling(state.selectedNode);
  } else if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    if (hasSelection) deleteNode(state.selectedNode);
  } else if (event.key === "Escape") {
    event.preventDefault();
    const lb = root.querySelector("#lightbox");
    if (lb && lb.classList.contains("visible")) {
      closeLightbox();
    } else if (state.nodeDrag) {
      cancelNodeDrag();
    } else if (state.selectedNode) {
      deselectNode();
    }
  } else if (event.key === "F2") {
    event.preventDefault();
    if (hasSelection) startEditing(state.selectedNode);
  } else if ((event.ctrlKey || event.metaKey) && event.key === "s") {
    event.preventDefault();
    if (state.currentRoot) saveFile();
  }
}

root.addEventListener("focusin", activateMind);
root.addEventListener("focusout", (event) => {
  if (root.contains(event.relatedTarget)) return;
  queueMicrotask(() => {
    if (root.contains(root.getRootNode()?.activeElement || doc.activeElement)) return;
    state.isActive = false;
    if (state.selectedNode) deselectNode();
  });
});
root.addEventListener("pointerdown", activateMind);

function activateMind() {
  state.isActive = true;
  // 桌面在Shadow DOM内承载时，document.activeElement只是外层宿主。
  const activeElement = root.getRootNode()?.activeElement || doc.activeElement;
  if (!isTextInputTarget(activeElement) && activeElement !== root) {
    root.focus({ preventScroll: true });
  }
}

function isTextInputTarget(target) {
  return Boolean(
    target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable),
  );
}

async function readXMindFile(file) {
  if (!/\.xmind$/i.test(file.name)) {
    throw new Error("请选择 .xmind 文件");
  }

  const data = await file.arrayBuffer();
  const bytes = new Uint8Array(data);
  const entries = parseZipEntries(bytes);

  state.resources.clear();
  state.imageDims = new Map();
  const IMAGE_EXT = /\.(png|jpe?g|gif|svg|webp|bmp)$/i;
  const resourceEntries = entries.filter((e) => {
    if (!IMAGE_EXT.test(e.name)) return false;
    const n = e.name.toLowerCase();
    if (n.startsWith("thumbnails/") || n.includes("revisions/") || n.includes("meta-inf/")) return false;
    return true;
  });
  for (const entry of resourceEntries) {
    try {
      const bin = await readZipBinary(bytes, entry);
      const ext = (entry.name.split(".").pop() || "").toLowerCase();
      const key = entry.name.replace(/^.*\/resources\//i, "resources/");
      const mime = MIME_MAP[ext] || "image/png";
      const dims = getNativeImageDims(bin, ext);
      if (dims) state.imageDims.set(key, dims);
      state.resources.set(key, arrayBufferToDataUrl(bin, mime));
    } catch (e) { /* skip unreadable resource */ }
  }

  const contentJson = await readZipText(data, "content.json");
  state.legacyDocument = null;
  if (contentJson) {
    const stylesJson = await readZipText(data, "styles.json");
    const styleMap = parseModernStyleMap(stylesJson);
    return parseModernContent(JSON.parse(contentJson), state.resources, styleMap);
  }

  const contentXml = await readZipText(data, "content.xml");
  if (contentXml) {
    const stylesXml = await readZipText(data, "styles.xml");
    const styleMap = parseLegacyStyleMap(stylesXml);
    return parseLegacyContent(contentXml, state.resources, styleMap);
  }

  throw new Error("未找到 content.json 或 content.xml，可能不是受支持的 XMind 文件");
}

async function readZipText(buffer, targetName) {
  const bytes = new Uint8Array(buffer);
  const entries = parseZipEntries(bytes);
  const entry = entries.find((item) => item.name === targetName || item.name.endsWith(`/${targetName}`));
  if (!entry) return null;

  const fileNameLength = readUInt16(bytes, entry.localHeaderOffset + 26);
  const extraLength = readUInt16(bytes, entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + fileNameLength + extraLength;
  const compressed = bytes.slice(dataStart, dataStart + entry.compressedSize);
  const decompressed = await decompressZipEntry(compressed, entry.method);
  return new TextDecoder("utf-8").decode(decompressed);
}

async function readZipBinary(bytes, entry) {
  const dataView = new Uint8Array(bytes);
  const fileNameLength = readUInt16(dataView, entry.localHeaderOffset + 26);
  const extraLength = readUInt16(dataView, entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + fileNameLength + extraLength;
  const compressed = dataView.slice(dataStart, dataStart + entry.compressedSize);
  return await decompressZipEntry(compressed, entry.method);
}

function arrayBufferToDataUrl(buffer, mimeType) {
  const bytes = new Uint8Array(buffer);
  const chunks = [];
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return `data:${mimeType};base64,${btoa(chunks.join(""))}`;
}

function getNativeImageDims(bin, ext) {
  const bytes = new Uint8Array(bin);
  if (ext === "png" && bytes.length > 24) {
    const w = readUInt32BE(bytes, 16);
    const h = readUInt32BE(bytes, 20);
    return { width: w, height: h };
  }
  if (ext === "jpg" || ext === "jpeg") {
    for (let i = 0; i < bytes.length - 2; i++) {
      if (bytes[i] === 0xFF && (bytes[i + 1] === 0xC0 || bytes[i + 1] === 0xC2)) {
        const w = readUInt16BE(bytes, i + 7);
        const h = readUInt16BE(bytes, i + 5);
        return { width: w, height: h };
      }
    }
  }
  return null;
}

function readUInt16BE(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUInt32BE(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function dataUrlToBinary(dataUrl) {
  const base64 = dataUrl.split(",")[1];
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

const MIME_MAP = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  webp: "image/webp",
  bmp: "image/bmp",
};

function parseZipEntries(bytes) {
  const eocdOffset = findEndOfCentralDirectory(bytes);
  const entryCount = readUInt16(bytes, eocdOffset + 10);
  let offset = readUInt32(bytes, eocdOffset + 16);
  const entries = [];

  for (let index = 0; index < entryCount; index += 1) {
    if (readUInt32(bytes, offset) !== 0x02014b50) {
      throw new Error("XMind 文件的 ZIP 目录结构无法识别");
    }

    const method = readUInt16(bytes, offset + 10);
    const compressedSize = readUInt32(bytes, offset + 20);
    const fileNameLength = readUInt16(bytes, offset + 28);
    const extraLength = readUInt16(bytes, offset + 30);
    const commentLength = readUInt16(bytes, offset + 32);
    const localHeaderOffset = readUInt32(bytes, offset + 42);
    const nameStart = offset + 46;
    const nameBytes = bytes.slice(nameStart, nameStart + fileNameLength);
    const name = new TextDecoder("utf-8").decode(nameBytes);

    entries.push({ name, method, compressedSize, localHeaderOffset });
    offset = nameStart + fileNameLength + extraLength + commentLength;
  }

  return entries;
}

async function decompressZipEntry(bytes, method) {
  if (method === 0) return bytes;
  if (method !== 8) {
    throw new Error(`暂不支持 ZIP 压缩方式 ${method}`);
  }
  if (!("DecompressionStream" in window)) {
    throw new Error("当前浏览器不支持离线解压，请使用新版 Edge 或 Chrome");
  }

  try {
    return await inflateWithFormat(bytes, "deflate-raw");
  } catch (error) {
    return inflateWithFormat(bytes, "deflate");
  }
}

async function inflateWithFormat(bytes, format) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function findEndOfCentralDirectory(bytes) {
  const minOffset = Math.max(0, bytes.length - 0xffff - 22);
  for (let offset = bytes.length - 22; offset >= minOffset; offset -= 1) {
    if (readUInt32(bytes, offset) === 0x06054b50) {
      return offset;
    }
  }
  throw new Error("无法识别 .xmind 的 ZIP 结构");
}

function readUInt16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUInt32(bytes, offset) {
  return (
    (bytes[offset]) |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)
  ) >>> 0;
}

function parseModernContent(content, resourceMap, styleMap = new Map()) {
  const sheet = Array.isArray(content) ? content[0] : content;
  const rootTopic = sheet?.rootTopic || sheet?.topic;
  if (!rootTopic) {
    throw new Error("content.json 中没有找到 rootTopic");
  }

  const root = normalizeModernTopic(rootTopic, "right", true, resourceMap, styleMap);
  root.modernDocument = content;
  return root;
}

function normalizeModernTopic(topic, inheritedLayout, isRoot = false, resourceMap, styleMap = new Map()) {
  const layout = normalizeLayout(topic.structureClass || topic.structure || inheritedLayout, "right");
  const children = collectModernChildren(topic).map((child) => normalizeModernTopic(child, layout, false, resourceMap, styleMap));
  const style = extractModernStyle(topic, styleMap);
  const image = extractImage(topic, resourceMap);
  let title = cleanTitle(topic.title || topic.plainTitle || "");

  const widthValue = Number(topic.customWidth || topic.width || 0);
  const notes = topic.notes?.plain?.content || "";
  const labels = Array.isArray(topic.labels) ? topic.labels.map((item) => typeof item === "string" ? item : item?.text).filter(Boolean) : null;
  return {
    id: topic.id || crypto.randomUUID(),
    title,
    layout,
    isRoot,
    children,
    style,
    image,
    folded: topic.branch === "folded" || topic.collapsed === true,
    customWidth: widthValue > 0 ? widthValue : null,
    modernSource: topic,
    modernTitle: title,
    modernStyle: { ...style },
    modernWidth: widthValue > 0 ? widthValue : null,
    modernFolded: topic.branch === "folded" || topic.collapsed === true,
    notes,
    labels,
    href: topic.href || "",
    modernNotes: notes,
    modernLabels: labels ? [...labels] : null,
    modernHref: topic.href || "",
  };
}

function extractImage(topic, resourceMap) {
  const img = topic.image;
  if (!img || !img.src) return null;
  if (!resourceMap) return null;
  const rawSrc = String(img.src);
  if (rawSrc.startsWith("data:")) {
    return { src: rawSrc, zipPath: null, width: Math.max(img.width || 0, 200), height: Math.max(img.height || 0, 150) };
  }
  const path = rawSrc.replace(/^xap:/, "");
  let dataUri = resourceMap.get(path);
  if (!dataUri) {
    const lowerKey = [...resourceMap.keys()].find(k => k.toLowerCase() === path.toLowerCase());
    if (lowerKey) dataUri = resourceMap.get(lowerKey);
  }
  if (!dataUri) return null;
  const native = state.imageDims ? state.imageDims.get(path) : null;
  const xmdW = img.width || 0;
  const xmdH = img.height || 0;
  const nativeW = native ? native.width : 0;
  const nativeH = native ? native.height : 0;
  return {
    src: dataUri,
    zipPath: path,
    width: Math.max(xmdW, nativeW, 200),
    height: Math.max(xmdH, nativeH, 150),
  };
}

function collectModernChildren(topic) {
  const result = [];
  const attached = topic.children?.attached;
  if (Array.isArray(attached)) result.push(...attached);

  const detached = topic.children?.detached;
  if (Array.isArray(detached)) result.push(...detached);

  if (Array.isArray(topic.children)) result.push(...topic.children);
  return result;
}

function parseLegacyContent(rawXml, resourceMap, styleMap = new Map()) {
  const doc = new DOMParser().parseFromString(rawXml, "application/xml");
  if (doc.querySelector("parsererror")) {
    throw new Error("content.xml 解析失败");
  }

  const rootTopic = findLegacyRootTopic(doc);
  if (!rootTopic) {
    throw new Error("content.xml 中没有找到主题");
  }

  state.legacyDocument = doc;
  return normalizeLegacyTopic(rootTopic, "right", true, resourceMap, styleMap);
}

function findLegacyRootTopic(doc) {
  const sheets = Array.from(doc.getElementsByTagName("*")).filter((node) => localName(node) === "sheet");
  for (const sheet of sheets) {
    for (const child of sheet.children) {
      if (localName(child) === "topic") return child;
    }
  }
  return null;
}

function normalizeLegacyTopic(topicEl, inheritedLayout, isRoot = false, resourceMap, styleMap = new Map()) {
  const structure =
    topicEl.getAttribute("structure-class") ||
    topicEl.getAttribute("structure") ||
    topicEl.getAttribute("xhtml:class") ||
    inheritedLayout;
  const layout = normalizeLayout(structure, "right");
  const children = [];

  for (const child of topicEl.children) {
    if (localName(child) !== "children") continue;
    for (const topics of child.children) {
      if (localName(topics) !== "topics") continue;
      for (const topic of topics.children) {
        if (localName(topic) === "topic") {
          children.push(normalizeLegacyTopic(topic, layout, false, resourceMap, styleMap));
        }
      }
    }
  }

  const image = extractLegacyImage(topicEl, resourceMap);
  let title = cleanTitle(getLegacyTitle(topicEl));

  return {
    id: topicEl.getAttribute("id") || crypto.randomUUID(),
    legacyElement: topicEl,
    title,
    layout,
    isRoot,
    children,
    style: extractLegacyStyle(topicEl, styleMap),
    image,
  };
}

function extractLegacyImage(topicEl, resourceMap) {
  if (!resourceMap || resourceMap.size === 0) return null;
  for (const child of topicEl.children) {
    const name = localName(child);
    if (name !== "img" && name !== "image") continue;
    const src = child.getAttribute("xhtml:src") || child.getAttribute("src") || child.getAttributeNS("http://www.w3.org/1999/xlink", "href");
    if (!src) continue;
    const path = String(src).replace(/^xap:/, "");
    let dataUri = resourceMap.get(path);
    if (!dataUri) {
      const lowerKey = [...resourceMap.keys()].find(k => k.toLowerCase() === path.toLowerCase());
      if (lowerKey) dataUri = resourceMap.get(lowerKey);
    }
    if (!dataUri) continue;
    const native = state.imageDims ? state.imageDims.get(path) : null;
    const xmdW = parseInt(child.getAttribute("width")) || parseInt(child.getAttribute("xhtml:width")) || 0;
    const xmdH = parseInt(child.getAttribute("height")) || parseInt(child.getAttribute("xhtml:height")) || 0;
    const nativeW = native ? native.width : 0;
    const nativeH = native ? native.height : 0;
    return {
      src: dataUri,
      zipPath: path,
      width: Math.max(xmdW, nativeW, 200),
      height: Math.max(xmdH, nativeH, 150),
    };
  }
  return null;
}

function getLegacyTitle(topicEl) {
  for (const child of topicEl.children) {
    if (localName(child) === "title") {
      return child.textContent || "";
    }
  }
  return topicEl.getAttribute("title") || "";
}

function normalizeLayout(value, fallback = "right") {
  const raw = String(value || "").toLowerCase();
  if (raw.includes("right") || raw.includes("logic.right") || raw.includes("tree.right")) {
    return "right";
  }
  if (raw.includes("down") || raw.includes("bottom") || raw.includes("tree-down")) {
    return "down";
  }
  if (raw.includes("logic") || raw.includes("tree") || raw.includes("map") || raw.includes("org")) {
    return "right";
  }
  return fallback || "right";
}




function parseModernStyleMap(rawJson) {
  const styles = new Map();
  if (!rawJson) return styles;
  try {
    const data = JSON.parse(rawJson);
    collectModernStyleDefinitions(data, styles);
  } catch (error) {
    console.warn("[styles] styles.json parse failed", error);
  }
  return styles;
}

function collectModernStyleDefinitions(value, styles) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item) => collectModernStyleDefinitions(item, styles));
    return;
  }

  const id = value.id || value.styleId;
  if (id && (value.properties || value.style || value.topic || value.text)) {
    styles.set(String(id), value);
  }

  Object.values(value).forEach((item) => collectModernStyleDefinitions(item, styles));
}

function parseLegacyStyleMap(rawXml) {
  const styles = new Map();
  if (!rawXml) return styles;
  const doc = new DOMParser().parseFromString(rawXml, "application/xml");
  if (doc.querySelector("parsererror")) return styles;

  for (const styleEl of Array.from(doc.getElementsByTagName("*")).filter((node) => localName(node) === "style")) {
    const id = styleEl.getAttribute("id");
    if (!id) continue;
    styles.set(id, styleEl);
  }
  return styles;
}

function extractModernStyle(topic, styleMap = new Map()) {
  const style = {};
  const styleSources = modernStyleSources(topic, styleMap);
  const fill = firstStyleValue(styleSources, ["fill", "backgroundColor", "background-color"]);
  const border = firstStyleValue(styleSources, ["borderLineColor", "border-line-color", "lineColor"]);
  const fontColor = firstStyleValue(styleSources, ["foColor", "fo:color", "color", "fontColor", "textColor"]);
  const fontWeight = firstStyleValue(styleSources, ["foFontWeight", "fo:font-weight", "fontWeight", "font-weight", "font_weight", "bold"]);
  const fontFamily = firstStyleValue(styleSources, ["fo:font-family", "foFontFamily", "fontFamily", "font-family"]);
  const fontSize = firstStyleValue(styleSources, ["fo:font-size", "foFontSize", "fontSize", "font-size"]);
  const fontStyle = firstStyleValue(styleSources, ["fo:font-style", "foFontStyle", "fontStyle", "font-style", "italic"]);
  const decoration = firstStyleValue(styleSources, ["fo:text-decoration", "textDecoration", "text-decoration", "underline"]);
  if (isCssColor(fill)) style.fill = fill;
  if (isCssColor(border)) style.border = border;
  if (isCssColor(fontColor)) style.color = fontColor;
  if (isBoldValue(fontWeight)) style.bold = true;
  if (fontFamily) style.fontFamily = String(fontFamily);
  const size = parseFloat(fontSize);
  if (size > 0) style.fontSize = size;
  if (String(fontStyle).toLowerCase().includes("italic") || fontStyle === true) style.italic = true;
  if (String(decoration).toLowerCase().includes("underline") || decoration === true) style.underline = true;
  const shape = firstStyleValue(styleSources, ["shapeClass", "shape-class", "shape"]);
  const lineColor = firstStyleValue(styleSources, ["lineColor", "line-color", "svg:stroke"]);
  const lineClass = firstStyleValue(styleSources, ["lineClass", "line-class", "linePattern", "line-pattern"]);
  if (shape) style.shape = String(shape);
  if (isCssColor(lineColor)) style.lineColor = lineColor;
  if (lineClass) style.lineStyle = /dash|dot/i.test(String(lineClass)) ? "dashed" : "solid";
  return style;
}

function modernStyleSources(topic, styleMap) {
  const sources = [];
  const add = (value) => {
    if (!value || typeof value !== "object") return;
    sources.push(value.properties || value);
    if (value.style && typeof value.style === "object") sources.push(value.style.properties || value.style);
    if (value.topic && typeof value.topic === "object") sources.push(value.topic.properties || value.topic);
    if (value.text && typeof value.text === "object") sources.push(value.text.properties || value.text);
  };

  const styleIds = [
    topic.styleId,
    topic.style?.id,
    topic.style?.styleId,
    typeof topic.style === "string" ? topic.style : null,
  ].filter(Boolean);

  styleIds.forEach((id) => add(styleMap.get(String(id))));
  add(topic.style);
  add(topic);
  return sources;
}

function extractLegacyStyle(topicEl, styleMap = new Map()) {
  const style = {};
  const sources = legacyStyleSources(topicEl, styleMap);
  const fill = firstLegacyStyleValue(sources, ["fill"]);
  const border = firstLegacyStyleValue(sources, ["border-line-color", "borderLineColor", "line-color"]);
  const fontColor = firstLegacyStyleValue(sources, ["fo:color", "color", "font-color", "fontColor"]);
  const fontWeight = firstLegacyStyleValue(sources, ["fo:font-weight", "font-weight", "fontWeight", "bold"]);
  const fontFamily = firstLegacyStyleValue(sources, ["fo:font-family", "font-family"]);
  const fontSize = firstLegacyStyleValue(sources, ["fo:font-size", "font-size"]);
  const fontStyle = firstLegacyStyleValue(sources, ["fo:font-style", "font-style"]);
  const decoration = firstLegacyStyleValue(sources, ["fo:text-decoration", "text-decoration"]);
  if (isCssColor(fill)) style.fill = fill;
  if (isCssColor(border)) style.border = border;
  if (isCssColor(fontColor)) style.color = fontColor;
  if (isBoldValue(fontWeight)) style.bold = true;
  if (fontFamily) style.fontFamily = String(fontFamily);
  const size = parseFloat(fontSize);
  if (size > 0) style.fontSize = size;
  if (String(fontStyle).toLowerCase().includes("italic")) style.italic = true;
  if (String(decoration).toLowerCase().includes("underline")) style.underline = true;
  return style;
}

function legacyStyleSources(topicEl, styleMap) {
  const sources = [topicEl];
  const styleId = topicEl.getAttribute("style-id") || topicEl.getAttribute("styleId");
  const styleEl = styleId ? styleMap.get(styleId) : null;
  if (styleEl) sources.push(styleEl);

  for (const source of [...sources]) {
    const descendants = source === topicEl
      ? Array.from(source.children || [])
      : Array.from(source.getElementsByTagName ? source.getElementsByTagName("*") : source.children || []);
    for (const child of descendants) {
      const name = localName(child);
      if (name === "topic-properties" || name === "text-properties") {
        sources.push(child);
      }
    }
  }
  return sources;
}

function firstStyleValue(sources, keys) {
  for (const source of sources) {
    for (const key of keys) {
      if (source && source[key] !== undefined && source[key] !== null) return source[key];
    }
  }
  return null;
}

function firstLegacyStyleValue(sources, names) {
  for (const source of sources) {
    for (const name of names) {
      const value = source.getAttribute?.(name);
      if (value !== null && value !== undefined && value !== "") return value;
    }
  }
  return null;
}

function measureTree(node) {
  const font = nodeFont(node);
  const paddingX = node.isRoot ? layoutDefaults.rootPaddingX : layoutDefaults.nodePaddingX;
  const paddingY = node.isRoot ? layoutDefaults.rootPaddingY : layoutDefaults.nodePaddingY;
  const lineHeight = node.isRoot ? layoutDefaults.rootLineHeight : (node.style?.fontSize ? node.style.fontSize + 6 : layoutDefaults.lineHeight);
  const contentLimit = node.customWidth
    ? Math.max(48, node.customWidth - (node.isRoot ? paddingX * 2 : layoutDefaults.underlineSidePad * 2))
    : layoutDefaults.maxWidth - paddingX * 2;
  const lines = wrapText(node.title, contentLimit, font);
  node.textLines = lines;
  const hasText = lines.length > 0;
  if (hasText) {
    node.width = Math.max(
      layoutDefaults.minWidth,
      Math.min(layoutDefaults.maxWidth, Math.max(...lines.map((line) => measureTextWidthWithFont(line, font))) + paddingX * 2),
    );
  } else {
    node.width = layoutDefaults.minWidth;
  }
  node.textWidth = hasText ? Math.max(...lines.map((line) => measureTextWidthWithFont(line, font))) : 0;
  if (!node.isRoot) {
    const trailingPad = node.children.length ? 0 : layoutDefaults.leafTrailingPad;
    node.width = node.textWidth + layoutDefaults.underlineSidePad * 2 + trailingPad;
  } else {
    node.width += 8;
  }

  node.imageHeight = 0;
  node.imageDisplayWidth = 0;
  if (node.image && !node.isRoot) {
    const rawW = node.image.width || 0;
    const rawH = node.image.height || 0;
    node.imageDisplayWidth = Math.min(rawW, 700);
    const ratio = rawH / rawW;
    node.imageHeight = Math.round(node.imageDisplayWidth * ratio);
    node.width = Math.max(node.width, node.imageDisplayWidth + layoutDefaults.underlineSidePad * 2);
    node.textWidth = Math.max(node.textWidth, node.imageDisplayWidth);
  }
  if (node.customWidth) node.width = clamp(node.customWidth, 48, 720);
  node.metaLines = [
    node.labels?.length ? node.labels.join(" · ") : "",
    node.notes ? String(node.notes).slice(0, 80) : "",
    node.href || "",
  ].filter(Boolean);

  node.height = lines.length * lineHeight + paddingY * 2 + (node.isRoot ? 0 : layoutDefaults.underlinePad) + node.metaLines.length * 16 + node.imageHeight + (node.image ? 6 : 0);
  node.boxWidth = node.width + layoutDefaults.collisionPadX * 2;
  node.boxHeight = node.height + layoutDefaults.collisionPadY * 2;
  node.children.forEach(measureTree);
  return node;
}

function computeLayout(node, x, y, inheritedLayout) {
  node.layout = node.layout || inheritedLayout || "right";
  node.x = x;
  node.y = y;

  if (!visibleChildren(node).length) {
    node.subtreeWidth = node.boxWidth;
    node.subtreeHeight = node.boxHeight;
    return node;
  }

  if (node.layout === "down") {
    layoutDown(node);
  } else {
    layoutRight(node);
  }

  return node;
}

function visibleChildren(node) {
  return node.folded ? [] : node.children;
}

function layoutRight(node) {
  const children = visibleChildren(node);
  const childX = node.x + node.width + getHorizontalGap(node);
  children.forEach((child) => computeLayout(child, childX, 0, node.layout));

  const minGap = getSiblingGap(node);
  const heightForSpacing = "subtreeHeight";
  const totalHeight = sum(children.map((child) => child[heightForSpacing])) +
    minGap * Math.max(0, children.length - 1);
  let cursorY = connectionY(node) - totalHeight / 2;
  if (children.length === 1) {
    cursorY = connectionY(node) - (connectionY(children[0]) - children[0].y);
  }

  children.forEach((child) => {
    shiftTree(child, 0, cursorY - child.y);
    cursorY += child[heightForSpacing] + minGap;
  });
  separateSiblingBounds(children, minGap);
  updateSubtreeSize(node);
}

function getHorizontalGap(node) {
  return node.isRoot ? layoutDefaults.rootHorizontalGap : layoutDefaults.horizontalGap;
}

function updateSubtreeSize(node) {
  if (!visibleChildren(node).length) {
    node.subtreeWidth = node.boxWidth;
    node.subtreeHeight = node.boxHeight;
    return;
  }
  const bounds = getTreeBounds(node);
  const self = getNodeBounds(node);
  node.subtreeWidth = Math.max(node.boxWidth, bounds.maxX - self.minX);
  node.subtreeHeight = Math.max(node.boxHeight, bounds.maxY - self.minY);
}

function layoutDown(node) {
  const children = visibleChildren(node);
  const childX = node.x + layoutDefaults.downIndent;
  let cursorY = node.y + node.height + layoutDefaults.downGap;

  children.forEach((child) => {
    computeLayout(child, childX, cursorY, node.layout);
    cursorY += child.subtreeHeight + layoutDefaults.siblingGap;
  });

  const bounds = getChildrenBounds(children);
  const self = getNodeBounds(node);
  node.subtreeWidth = Math.max(node.boxWidth, bounds.maxX - self.minX);
  node.subtreeHeight = Math.max(node.boxHeight, bounds.maxY - self.minY);
}

function getSiblingGap(node) {
  const children = visibleChildren(node);
  const denseGap = children.length > 6 ? 3 : layoutDefaults.verticalGap;
  const multilineGap = children.some((child) => child.textLines.length > 1) ? 8 : denseGap;
  return Math.max(denseGap, multilineGap);
}

function separateSiblingBounds(children, gap) {
  let previousBounds = null;
  children.forEach((child) => {
    const bounds = getTreeBounds(child);
    if (previousBounds && bounds.minY < previousBounds.maxY + gap) {
      shiftTree(child, 0, previousBounds.maxY + gap - bounds.minY);
      previousBounds = getTreeBounds(child);
    } else {
      previousBounds = bounds;
    }
  });
}


function shiftTree(node, dx, dy) {
  node.x += dx;
  node.y += dy;
  node.children.forEach((child) => shiftTree(child, dx, dy));
}

function drawTree(root) {
  clearCanvas();
  state.currentRoot = root;
  syncSvgViewport();
  const bounds = getTreeBounds(root);
  const offsetX = 60 - bounds.minX;
  const offsetY = 60 - bounds.minY;
  shiftTree(root, offsetX, offsetY);

  drawLinks(root);
  drawNodes(root);
}

function reRender() {
  if (!state.currentRoot) return;
  const selectedId = state.selectedNode?.id;
  const anchorX = state.currentRoot.x;
  const anchorY = state.currentRoot.y;

  measureTree(state.currentRoot);
  computeLayout(state.currentRoot, 0, 0, state.currentRoot.layout);
  clearCanvas();
  drawLinks(state.currentRoot);
  drawNodes(state.currentRoot);
  state.tx += (anchorX - state.currentRoot.x) * state.scale;
  state.ty += (anchorY - state.currentRoot.y) * state.scale;
  updateTransform();

  if (selectedId) {
    const node = findNodeById(state.currentRoot, selectedId);
    if (node) highlightNodeGroup(node);
  }
}

function highlightNodeGroup(node) {
  const group = dom.stage.querySelector(`[data-id="${node.id}"]`);
  if (group) group.classList.add("selected");
}

function deselectNode() {
  dom.stage.querySelectorAll(".width-handle").forEach(handle => handle.remove());
  const prev = dom.stage.querySelector(".node.selected");
  if (prev) prev.classList.remove("selected");
  state.selectedNode = null;
  updateStyleToolbar();
  if (state.currentRoot) refreshStatus();
}

function findNodeById(node, id) {
  if (node.id === id) return node;
  for (const child of node.children) {
    const found = findNodeById(child, id);
    if (found) return found;
  }
  return null;
}

function findParent(root, childId) {
  for (const child of root.children) {
    if (child.id === childId) return root;
    const found = findParent(child, childId);
    if (found) return found;
  }
  return null;
}

function handleSVGClick(event) {
  const isImageTarget =
    event.target?.tagName === "image" ||
    (typeof win.SVGImageElement !== "undefined" && event.target instanceof win.SVGImageElement);
  if (isImageTarget) {
    const href = event.target.getAttribute("href") || event.target.getAttributeNS("http://www.w3.org/1999/xlink", "href");
    if (href) { openLightbox(href); return; }
  }
  const nodeGroup = findNodeGroupFromEvent(event);
  const fallbackId = state.pointerDownNodeId;
  state.pointerDownNodeId = null;
  if (nodeGroup || fallbackId) {
    const id = nodeGroup?.getAttribute("data-id") || fallbackId;
    const node = id ? findNodeById(state.currentRoot, id) : null;
    if (node && state.isEditingMode) selectNode(node);
  } else {
    deselectNode();
  }
}

function findNodeGroupFromEvent(event) {
  const path = typeof event.composedPath === "function" ? event.composedPath() : [];
  for (const item of path) {
    if (item === dom.stage || item === dom.svg || item === root) break;
    if (item?.getAttribute?.("data-id")) return item;
  }

  let el = event.target;
  while (el && el !== dom.stage && el !== dom.svg) {
    const id = el.getAttribute("data-id");
    if (id) return el;
    el = el.parentElement;
  }
  return null;
}

function handleSVGDblClick(event) {
  if (!state.isEditingMode) return;
  if (eventPathHas(event, "width-handle") && state.selectedNode) {
    pushHistory();
    state.selectedNode.customWidth = null;
    state.isDirty = true;
    reRender();
    selectNode(state.selectedNode);
    return;
  }
  const nodeGroup = findNodeGroupFromEvent(event);
  const fallbackId = state.pointerDownNodeId || state.selectedNode?.id;
  state.pointerDownNodeId = null;
  if (nodeGroup || fallbackId) {
    const id = nodeGroup?.getAttribute("data-id") || fallbackId;
    const node = id ? findNodeById(state.currentRoot, id) : null;
    if (node) startEditing(node);
  }
}

function openLightbox(src) {
  let lb = root.querySelector("#lightbox");
  if (!lb) {
    lb = doc.createElement("div");
    lb.id = "lightbox";
    lb.className = "lightbox";
    lb.innerHTML = '<button id="lightboxClose" class="lightbox-close" aria-label="关闭"></button><img id="lightboxImg" alt="原图预览">';
    root.appendChild(lb);
  }
  if (!lb._eventsBound) {
    lb._eventsBound = true;
    lb.querySelector("#lightboxClose").addEventListener("click", (e) => { e.stopPropagation(); closeLightbox(); });
    lb.addEventListener("click", (e) => { if (e.target === lb) closeLightbox(); });
  }
  lb.querySelector("img").src = src;
  lb.classList.add("visible");
}

function closeLightbox() {
  const lb = root.querySelector("#lightbox");
  if (lb) lb.classList.remove("visible");
}

function selectNode(node) {
  if (!state.isEditingMode) return;
  deselectNode();
  state.selectedNode = node;
  highlightNodeGroup(node);
  ensureWidthHandle(node);
  updateStyleToolbar();
  dom.status.textContent = `已选中: ${node.title}`;
}

function ensureWidthHandle(node) {
  const group = dom.stage.querySelector(`[data-id="${node.id}"]`);
  if (!group) return;
  let handle = group.querySelector(".width-handle");
  if (!handle) {
    handle = svgEl("rect");
    handle.setAttribute("class", "width-handle");
    handle.setAttribute("fill", "#3b82f6");
    handle.setAttribute("rx", 2);
    handle.style.cursor = "ew-resize";
    group.appendChild(handle);
  }
  handle.setAttribute("x", node.width + 6);
  handle.setAttribute("y", 0);
  handle.setAttribute("width", 5);
  handle.setAttribute("height", Math.max(16, node.height));
}

function startEditing(node) {
  if (!state.isEditingMode) return;
  commitEdit();
  selectNode(node);

  const group = dom.stage.querySelector(`[data-id="${node.id}"]`);
  if (!group) return;
  const ctm = dom.stage.getScreenCTM();
  const vpRect = dom.viewport.getBoundingClientRect();
  const paddingY = node.isRoot ? layoutDefaults.rootPaddingY : layoutDefaults.nodePaddingY;
  const paddingX = node.isRoot ? layoutDefaults.rootPaddingX : layoutDefaults.underlineSidePad;
  const fontSize = node.isRoot ? 20 : 16;

  const nodeX = node.x * ctm.a + ctm.e - vpRect.left;
  const nodeY = (node.y - layoutDefaults.collisionPadY) * ctm.d + ctm.f - vpRect.top;

  const input = doc.createElement("textarea");
  input.className = "node-editor";
  input.value = node.title;
  input.style.left = `${nodeX + paddingX * ctm.a}px`;
  input.style.top = `${nodeY + paddingY * ctm.d}px`;
  input.style.width = `${Math.max(120, node.textWidth + 24) * ctm.a}px`;
  input.style.height = `${Math.max(24, node.height - paddingY * 2 + 8) * ctm.d}px`;
  input.style.fontSize = `${fontSize * ctm.a}px`;
  input.style.fontWeight = node.isRoot || node.style?.bold ? "700" : "400";
  input.style.padding = `${3 * ctm.a}px ${6 * ctm.a}px`;
  input.style.borderRadius = `${4 * ctm.a}px`;

  state.editing = { node: node, input: input };
  dom.viewport.appendChild(input);
  input.addEventListener("pointerdown", (event) => event.stopPropagation());
  input.addEventListener("click", (event) => event.stopPropagation());
  input.addEventListener("dblclick", (event) => event.stopPropagation());
  input.focus();
  input.select();

  input.addEventListener("blur", () => commitEdit());
  let composing = false;
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => { composing = false; });
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.isComposing || composing || event.keyCode === 229) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") return;
    if (event.key === "Escape") {
      event.preventDefault();
      cancelEdit();
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      commitEdit();
    } else if (event.key === "Tab") {
      event.preventDefault();
      commitEdit();
    }
  });
}

function commitEdit() {
  if (!state.editing) return;
  const { node, input } = state.editing;
  const newTitle = input.value.replace(/\r/g, "").trim();
  if (node.title !== newTitle) {
    pushHistory();
    node.title = newTitle;
    state.isDirty = true;
  }
  state.editing = null;
  input.remove();
  state._justCommitted = true;
  if (state.isDirty) reRender();
}

function cancelEdit() {
  if (!state.editing) return;
  const { input } = state.editing;
  state.editing = null;
  input.remove();
}

function addChild(parentNode) {
  if (!state.isEditingMode) return;
  pushHistory();
  const newNode = {
    id: crypto.randomUUID(),
    title: "新主题",
    layout: parentNode.layout,
    isRoot: false,
    children: [],
    style: {},
  };
  parentNode.children.push(newNode);
  rememberNode(newNode);
  state.isDirty = true;
  reRender();
  selectNode(newNode);
  startEditing(newNode);
}

function addSibling(node) {
  if (!state.isEditingMode) return;
  if (node.isRoot) return;
  pushHistory();
  const parent = findParent(state.currentRoot, node.id);
  if (!parent) return;
  const idx = parent.children.indexOf(node);
  const newNode = {
    id: crypto.randomUUID(),
    title: "新主题",
    layout: parent.layout,
    isRoot: false,
    children: [],
    style: {},
  };
  parent.children.splice(idx + 1, 0, newNode);
  rememberNode(newNode);
  state.isDirty = true;
  reRender();
  selectNode(newNode);
  startEditing(newNode);
}

function deleteNode(node) {
  if (!state.isEditingMode) return;
  if (node.isRoot) return;
  pushHistory();
  const parent = findParent(state.currentRoot, node.id);
  if (!parent) return;
  parent.children = parent.children.filter((child) => child.id !== node.id);
  state.isDirty = true;
  deselectNode();
  selectNode(parent);
  reRender();
}

/* ---- Serialization ---- */

function layoutToStructureClass(layout) {
  return layout === "down" ? "org.down" : "org.right";
}

function serializeNode(node) {
  const result = { id: node.id, title: node.title, structureClass: layoutToStructureClass(node.layout) };
  if (node.customWidth) result.customWidth = node.customWidth;
  if (node.folded) result.branch = "folded";

  if (node.style && (node.style.fill || node.style.border || node.style.color || node.style.bold)) {
    result.style = { properties: {} };
    if (node.style.fill) result.style.properties.fill = node.style.fill;
    if (node.style.border) result.style.properties.borderLineColor = node.style.border;
    if (node.style.color) result.style.properties.foColor = node.style.color;
    if (node.style.bold) result.style.properties["fo:font-weight"] = "bold";
  }

  if (node.image && node.image.zipPath) {
    result.image = { src: `xap:${node.image.zipPath}` };
    if (node.image.width) result.image.width = node.image.width;
    if (node.image.height) result.image.height = node.image.height;
  }

  if (node.children && node.children.length > 0) {
    result.children = { attached: node.children.map(serializeNode) };
  }

  return result;
}

function treeToContentJson(root) {
  if (root.modernDocument) {
    const document = JSON.parse(JSON.stringify(root.modernDocument));
    const sheet = Array.isArray(document) ? document[0] : document;
    const key = sheet.rootTopic ? "rootTopic" : "topic";
    const previous = sheet[key];
    sheet[key] = serializeModernTopic(root);
    assertNoRemovedTopicReferences(document, previous, sheet[key]);
    return document;
  }
  return [{ rootTopic: serializeNode(root) }];
}

// 视图只理解部分 XMind 属性；保存以原节点为骨架，未知属性不经视图重建。
function serializeModernTopic(node) {
  if (!node.modernSource) return serializeNode(node);
  const result = JSON.parse(JSON.stringify(node.modernSource));
  if (node.title !== node.modernTitle) {
    result.title = node.title;
    if (Object.hasOwn(result, "plainTitle")) result.plainTitle = node.title;
    // 富文本标题与本次纯文本输入不能同时作为标题来源。
    delete result.attributedTitle;
  }
  const style = node.style || {};
  const originalStyle = node.modernStyle || {};
  const styleChanged = style.color !== originalStyle.color
    || Boolean(style.bold) !== Boolean(originalStyle.bold)
    || Boolean(style.italic) !== Boolean(originalStyle.italic)
    || Boolean(style.underline) !== Boolean(originalStyle.underline)
    || style.fontFamily !== originalStyle.fontFamily
    || style.fontSize !== originalStyle.fontSize
    || style.fill !== originalStyle.fill
    || style.border !== originalStyle.border
    || style.shape !== originalStyle.shape
    || style.lineColor !== originalStyle.lineColor
    || style.lineStyle !== originalStyle.lineStyle;
  if (styleChanged) {
    if (typeof result.style === "string") {
      result.styleId = result.styleId || result.style;
      result.style = {};
    }
    result.style = result.style || {};
    const properties = result.style.properties || (result.style.properties = {});
    if (style.color !== originalStyle.color) {
      const keys = ["foColor", "fo:color", "color", "fontColor", "textColor"];
      for (const key of keys) {
        if (Object.hasOwn(properties, key)) properties[key] = style.color;
        if (Object.hasOwn(result.style, key)) result.style[key] = style.color;
        if (Object.hasOwn(result, key)) result[key] = style.color;
      }
      properties["fo:color"] = style.color;
    }
    if (Boolean(style.italic) !== Boolean(originalStyle.italic)) properties["fo:font-style"] = style.italic ? "italic" : "normal";
    if (Boolean(style.underline) !== Boolean(originalStyle.underline)) properties["fo:text-decoration"] = style.underline ? "underline" : "none";
    if (style.fontFamily !== originalStyle.fontFamily && style.fontFamily) properties["fo:font-family"] = style.fontFamily;
    if (style.fontSize !== originalStyle.fontSize && style.fontSize) properties["fo:font-size"] = `${style.fontSize}px`;
    if (style.fill !== originalStyle.fill && style.fill) properties["svg:fill"] = style.fill;
    if (style.border !== originalStyle.border && style.border) properties["border-line-color"] = style.border;
    if (style.shape !== originalStyle.shape && style.shape) properties["shape-class"] = style.shape;
    if (style.lineColor !== originalStyle.lineColor && style.lineColor) properties["line-color"] = style.lineColor;
    if (style.lineStyle !== originalStyle.lineStyle) properties["line-class"] = style.lineStyle === "dashed" ? "org.xmind.branchConnection.dashed" : "org.xmind.branchConnection.curve";
    if (Boolean(style.bold) !== Boolean(originalStyle.bold)) {
      const keys = ["foFontWeight", "fo:font-weight", "fontWeight", "font-weight", "font_weight", "bold"];
      for (const key of keys) {
        const value = key === "bold" ? Boolean(style.bold) : (style.bold ? "bold" : "normal");
        if (Object.hasOwn(properties, key)) properties[key] = value;
        if (Object.hasOwn(result.style, key)) result.style[key] = value;
        if (Object.hasOwn(result, key)) result[key] = value;
      }
      properties["fo:font-weight"] = style.bold ? "bold" : "normal";
    }
  }
  if ((node.customWidth || null) !== (node.modernWidth || null)) {
    if (node.customWidth) result.customWidth = node.customWidth;
    else delete result.customWidth;
  }
  if (Boolean(node.folded) !== Boolean(node.modernFolded)) {
    result.branch = node.folded ? "folded" : "unfolded";
    if (typeof result.collapsed === "boolean") result.collapsed = Boolean(node.folded);
  }
  if ((node.notes || "") !== (node.modernNotes || "")) {
    result.notes = result.notes || {};
    result.notes.plain = { ...(result.notes.plain || {}), content: node.notes || "" };
  }
  if (JSON.stringify(node.labels || null) !== JSON.stringify(node.modernLabels || null)) {
    if (node.labels?.length) result.labels = node.labels;
    else delete result.labels;
  }
  if ((node.href || "") !== (node.modernHref || "")) {
    if (node.href) result.href = node.href;
    else delete result.href;
  }
  const children = node.children || [];
  if (Array.isArray(result.children)) {
    result.children = children.map(serializeModernTopic);
  } else if (result.children || children.length) {
    result.children = result.children || {};
    const groups = new Map();
    for (const group of ["attached", "detached"]) {
      for (const child of node.modernSource.children?.[group] || []) groups.set(child, group);
    }
    for (const group of ["attached", "detached"]) {
      const members = children.filter(child => (groups.get(child.modernSource) || "attached") === group);
      if (Object.hasOwn(result.children, group) || members.length) {
        result.children[group] = members.map(serializeModernTopic);
      }
    }
  }
  return result;
}

function assertNoRemovedTopicReferences(document, previous, next) {
  const ids = topic => {
    const found = new Set();
    const visit = node => {
      if (node.id) found.add(node.id);
      collectModernChildren(node).forEach(visit);
    };
    visit(topic);
    return found;
  };
  const retained = ids(next);
  const removed = new Set([...ids(previous)].filter(id => !retained.has(id)));
  if (!removed.size) return;
  const inspect = (value, key = "") => {
    if (typeof value === "string" && key !== "id" && removed.has(value)) {
      throw new Error("删除的节点仍被关联或其他内容引用，请先在完整编辑器中处理引用（未保存）");
    }
    if (Array.isArray(value)) value.forEach(item => inspect(item, key));
    else if (value && typeof value === "object") {
      for (const [name, item] of Object.entries(value)) inspect(item, name);
    }
  };
  inspect(document);
}

/* ---- Save ---- */

function updateLegacyTopic(node, element) {
  const doc = element.ownerDocument;
  const create = (name) => doc.createElementNS(element.namespaceURI,
    element.prefix ? element.prefix + ":" + name : name);
  const direct = (parent, name) => Array.from(parent.children)
    .filter((child) => localName(child) === name);

  if (cleanTitle(getLegacyTitle(element)) !== node.title) {
    const title = direct(element, "title")[0] || element.insertBefore(create("title"), element.firstChild);
    title.textContent = node.title;
  }
  const groups = direct(element, "children").flatMap((child) => direct(child, "topics"));
  const retained = new Set(node.children.map((child) => child.legacyElement));
  for (const group of groups) {
    for (const topic of direct(group, "topic")) {
      if (!retained.has(topic)) topic.remove();
    }
  }
  for (const [index, child] of node.children.entries()) {
    if (!child.legacyElement) {
      const siblings = node.children.slice(index + 1);
      const next = siblings.find((sibling) => sibling.legacyElement)?.legacyElement;
      const previous = node.children[index - 1]?.legacyElement;
      let group = next?.parentElement || previous?.parentElement ||
        groups.find((item) => item.getAttribute("type") === "attached");
      if (!group) {
        const children = direct(element, "children")[0] || element.appendChild(create("children"));
        group = children.appendChild(create("topics"));
        group.setAttribute("type", "attached");
        groups.push(group);
      }
      child.legacyElement = create("topic");
      child.legacyElement.setAttribute("id", child.id);
      group.insertBefore(child.legacyElement, next || null);
    }
    updateLegacyTopic(child, child.legacyElement);
  }
}

async function saveFile(options = {}) {
  const { channel = false } = options;
  commitEdit();
  if (!state.currentRoot) return;
  if (typeof JSZip === "undefined") {
    setStatus("JSZip 未加载，无法保存");
    return;
  }

  const zip = channel ? new JSZip() : await JSZip.loadAsync(await state.lastFile.arrayBuffer());
  if (state.legacyDocument) {
    updateLegacyTopic(state.currentRoot, state.currentRoot.legacyElement);
    zip.file("content.xml", new XMLSerializer().serializeToString(state.legacyDocument));
  } else {
    const contentJson = treeToContentJson(state.currentRoot);
    zip.file("content.json", JSON.stringify(contentJson, null, 2));
    // 原生层以原件包合并；不替换原件 metadata 和现有图片资源。
  }

  for (const [path, dataUri] of (channel || state.legacyDocument ? [] : state.resources)) {
    try {
      const bin = dataUrlToBinary(dataUri);
      zip.file(path, bin);
    } catch (e) { /* skip unreadable resource */ }
  }

  const blob = await zip.generateAsync({ type: "blob", compression: "DEFLATE" });

  if (options.autosaveHandle) {
    const writable = await options.autosaveHandle.createWritable();
    try { await writable.write(blob); await writable.close(); }
    catch (error) { await writable.abort().catch(() => {}); throw error; }
    state.isDirty = false;
    refreshStatus();
    return;
  }

  if (channel && win.ZhuMindSave?.postMessage) {
    const base64 = await blobToBase64(blob);
    win.ZhuMindSave.postMessage(JSON.stringify({
      name: state.lastFile?.name || "mindmap.xmind",
      base64,
    }));
    refreshStatus();
    return;
  }

  if (state.fileHandle) {
    try {
      const writable = await state.fileHandle.createWritable();
      await writable.write(blob);
      await writable.close();
      state.isDirty = false;
      refreshStatus();
    } catch {
      fallbackDownload(blob);
    }
  } else {
    fallbackDownload(blob);
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result || "");
      resolve(value.includes(",") ? value.split(",")[1] : value);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function fallbackDownload(blob) {
  const url = URL.createObjectURL(blob);
  const a = doc.createElement("a");
  a.href = url;
  a.download = state.lastFile?.name || "mindmap.xmind";
  root.appendChild(a);
  a.click();
  root.removeChild(a);
  URL.revokeObjectURL(url);
  setStatus("已请求下载副本，原文件未更新");
}

/* ---- Auto Save ---- */

let _autoSaveTimer = null;

function startAutoSave() {
  stopAutoSave();
  _autoSaveTimer = setInterval(() => {
    if (state.isDirty && state.currentRoot && !state.editing) {
      if (state.fileHandle) root.__zhuSaveToHandle(state.fileHandle).catch(() => setStatus("自动保存失败，请重试"));
    }
  }, 30000);
}

function stopAutoSave() {
  if (_autoSaveTimer) {
    clearInterval(_autoSaveTimer);
    _autoSaveTimer = null;
  }
}

/* ---- Status ---- */

function refreshStatus() {
  if (!state.currentRoot) {
    dom.status.textContent = "选择一个 .xmind 文件开始浏览";
    dom.saveButton.classList.remove("dirty");
    return;
  }
  const count = countTopics(state.currentRoot);
  const name = state.lastFile?.name || "未命名文件";
  dom.status.textContent = `${name} - ${count} 个主题`;
}

function drawLinks(node) {
  const children = visibleChildren(node);
  const hasSingleChild = children.length === 1;
  children.forEach((child) => {
    const path = svgEl("path");
    path.setAttribute("class", "link");
    path.setAttribute("d", childLinkPath(node, child));
    if (child.style?.lineColor) path.style.stroke = child.style.lineColor;
    if (child.style?.lineStyle === "dashed") path.setAttribute("stroke-dasharray", "6 4");
    dom.stage.appendChild(path);

    if (hasSingleChild && parentLinkIsFlat(node, child)) {
      const dot = svgEl("circle");
      dot.setAttribute("class", "link-dot");
      dot.setAttribute("cx", midpointXBetween(parentLinkEnd(node), child.x));
      dot.setAttribute("cy", node.y + textCenterYLocal(node));
      dot.setAttribute("r", 3);
      dom.stage.appendChild(dot);
    }

    drawLinks(child);
  });
}

function parentLinkIsFlat(parent, child) {
  return parent.layout !== "down" && Math.abs(connectionY(parent) - connectionY(child)) <= 3;
}

function parentLinkEnd(parent) {
  return parent.x + parent.width;
}

function midpointXBetween(a, b) {
  return (a + b) / 2;
}

function childLinkPath(parent, child) {
  if (parent.layout === "down") {
    const spineX = parent.x + 12;
    const startY = connectionY(parent);
    const endX = child.x;
    const endY = connectionY(child);
    return `M ${spineX} ${startY} V ${endY} H ${endX}`;
  }

  const x1 = parent.x + parent.width;
  const y1 = connectionY(parent);
  const x2 = child.x;
  const y2 = connectionY(child);
  const spineX = x1 + Math.max(18, Math.min(46, (x2 - x1) * 0.5));
  if (Math.abs(y1 - y2) <= 3) {
    return `M ${x1} ${y1} H ${x2}`;
  }
  return `M ${x1} ${y1} H ${spineX} V ${y2} H ${x2}`;
}

function topicLineY(node) {
  return node.y + topicLineLocalY(node);
}

function connectionY(node) {
  return node.isRoot ? node.y + node.height / 2 : topicLineY(node);
}

function textCenterYLocal(node) {
  const paddingY = node.isRoot ? layoutDefaults.rootPaddingY : layoutDefaults.nodePaddingY;
  const baseOffset = node.isRoot ? layoutDefaults.rootTextBaselineOffset : layoutDefaults.textBaselineOffset;
  const fontSize = node.isRoot ? 20 : 16;
  return paddingY + baseOffset - fontSize * 0.35;
}

function topicLineLocalY(node) {
  if (node.isRoot) return node.height / 2;
  const textH = node.textLines.length > 0
    ? layoutDefaults.textBaselineOffset + (node.textLines.length - 1) * layoutDefaults.lineHeight
    : 0;
  return textH + layoutDefaults.underlineGap +
    (node.imageHeight || 0) + (node.image ? 6 : 0);
}

function drawNodes(node) {
  const group = svgEl("g");
  group.setAttribute("class", `node${node.isRoot ? " root" : ""}`);
  group.setAttribute("data-id", node.id);
  group.setAttribute("transform", `translate(${node.x}, ${node.y})`);
  group.style.pointerEvents = "all";

  const hitBox = svgEl("rect");
  hitBox.setAttribute("class", "collision-box");
  hitBox.setAttribute("x", -layoutDefaults.collisionPadX);
  hitBox.setAttribute("y", -layoutDefaults.collisionPadY);
  hitBox.setAttribute("width", node.boxWidth);
  hitBox.setAttribute("height", node.boxHeight);
  hitBox.setAttribute("fill", "rgba(0,0,0,0.001)");
  group.appendChild(hitBox);

  if (!node.isRoot && (node.style?.fill || (node.style?.shape && !/underline/i.test(node.style.shape)))) {
    const ellipse = /ellipse|circle/i.test(node.style.shape || "");
    const box = svgEl(ellipse ? "ellipse" : "rect");
    box.setAttribute("class", "topic-shape");
    if (ellipse) {
      box.setAttribute("cx", node.width / 2);
      box.setAttribute("cy", node.height / 2);
      box.setAttribute("rx", node.width / 2);
      box.setAttribute("ry", node.height / 2);
    } else {
      box.setAttribute("width", node.width);
      box.setAttribute("height", node.height);
      box.setAttribute("rx", /round/i.test(node.style.shape || "") ? 10 : 4);
    }
    if (node.style.fill) box.setAttribute("fill", node.style.fill);
    else box.setAttribute("fill", "transparent");
    if (node.style.border) box.setAttribute("stroke", node.style.border);
    group.appendChild(box);
  }

  if (node.isRoot) {
    const rect = svgEl("rect");
    rect.setAttribute("class", "root-box");
    rect.setAttribute("width", node.width);
    rect.setAttribute("height", node.height);
    rect.setAttribute("rx", 8);
    rect.setAttribute("ry", 8);
    group.appendChild(rect);
  }

  const paddingX = node.isRoot ? layoutDefaults.rootPaddingX : layoutDefaults.underlineSidePad;
  const paddingY = node.isRoot ? layoutDefaults.rootPaddingY : layoutDefaults.nodePaddingY;
  const lineHeight = node.isRoot ? layoutDefaults.rootLineHeight : (node.style?.fontSize ? node.style.fontSize + 6 : layoutDefaults.lineHeight);
  const baseOffset = node.isRoot ? layoutDefaults.rootTextBaselineOffset : layoutDefaults.textBaselineOffset;
  node.textLines.forEach((line, index) => {
    const text = svgEl("text");
    text.setAttribute("x", paddingX);
    text.setAttribute("y", paddingY + baseOffset + index * lineHeight);
    if (node.style?.color) text.style.fill = node.style.color;
    if (node.style?.bold) text.style.fontWeight = "700";
    if (node.style?.italic) text.style.fontStyle = "italic";
    if (node.style?.underline) text.style.textDecoration = "underline";
    if (node.style?.fontFamily) text.style.fontFamily = node.style.fontFamily;
    if (node.style?.fontSize) text.style.fontSize = `${node.style.fontSize}px`;
    text.textContent = line;
    group.appendChild(text);
  });
  node.metaLines?.forEach((line, index) => {
    const meta = svgEl("text");
    meta.setAttribute("class", "meta-line");
    meta.setAttribute("x", paddingX);
    meta.setAttribute("y", paddingY + baseOffset + node.textLines.length * lineHeight + index * 16);
    meta.style.fill = "#64748b";
    meta.style.fontSize = "12px";
    meta.textContent = line;
    group.appendChild(meta);
  });

  if (node.image && node.image.src && !node.isRoot) {
    const textH = node.textLines.length > 0 ? baseOffset + (node.textLines.length - 1) * lineHeight : 0;
    const imgY = paddingY + textH + 6;
    const imageEl = svgEl("image");
    imageEl.setAttribute("x", paddingX);
    imageEl.setAttribute("y", imgY);
    imageEl.setAttribute("width", node.imageDisplayWidth);
    imageEl.setAttribute("height", node.imageHeight);
    imageEl.setAttribute("href", node.image.src);
    imageEl.setAttribute("preserveAspectRatio", "xMidYMid meet");
    imageEl.style.borderRadius = "4px";
    imageEl.style.cursor = "pointer";
    imageEl.style.pointerEvents = "all";
    group.appendChild(imageEl);
  }

  if (!node.isRoot) {
    const underline = svgEl("path");
    underline.setAttribute("class", "topic-line");
    underline.setAttribute("d", `M 0 ${topicLineLocalY(node)} H ${node.width}`);
    if (node.style.border) underline.style.stroke = node.style.border;
    group.appendChild(underline);
  }

  if (state.selectedNode?.id === node.id && state.isEditingMode) {
    const handle = svgEl("rect");
    handle.setAttribute("class", "width-handle");
    handle.setAttribute("x", node.width + 6);
    handle.setAttribute("y", 0);
    handle.setAttribute("width", 5);
    handle.setAttribute("height", Math.max(16, node.height));
    handle.setAttribute("rx", 2);
    handle.setAttribute("fill", "#3b82f6");
    handle.style.cursor = "ew-resize";
    group.appendChild(handle);
  }
  if (node.folded) {
    const mark = svgEl("circle");
    mark.setAttribute("class", "fold-mark");
    mark.setAttribute("cx", node.width + 8);
    mark.setAttribute("cy", node.height / 2);
    mark.setAttribute("r", 4);
    group.appendChild(mark);
  }

  if (node.layout === "down" && visibleChildren(node).length) {
    const badge = svgEl("circle");
    badge.setAttribute("class", "badge");
    badge.setAttribute("cx", node.width + 8);
    badge.setAttribute("cy", node.height / 2);
    badge.setAttribute("r", 4);
    group.appendChild(badge);
  }

  dom.stage.appendChild(group);
  visibleChildren(node).forEach(drawNodes);
}




function wrapText(text, maxTextWidth = layoutDefaults.maxWidth, font = layoutDefaults.font) {
  const source = String(text || "").replace(/\r/g, "").split("\n");
  if (source.length === 1 && !source[0]) return [];
  const lines = [];

  for (const part of source) {
    let line = "";
    for (const token of tokenizeText(part)) {
      const next = line + token;
      if (measureTextWidthWithFont(next, font) > maxTextWidth && line) {
        lines.push(line);
        line = token.trimStart();
      } else {
        line = next;
      }
    }
    lines.push(line || " ");
  }
  return lines.slice(0, 40);
}

function estimateTextWidth(text) {
  return measureTextWidth(text);
}

function nodeFont(node) {
  const size = node.style?.fontSize || (node.isRoot ? 20 : 16);
  const weight = node.isRoot || node.style?.bold ? 700 : 400;
  const italic = node.style?.italic ? "italic " : "";
  const family = node.style?.fontFamily || "Segoe UI, Microsoft YaHei, Arial, sans-serif";
  return `${italic}${weight} ${size}px ${family}`;
}

function measureTextWidth(text) {
  return measureTextWidthWithFont(text, layoutDefaults.font);
}

function measureTextWidthWithFont(text, font) {
  const value = String(text);
  if (font === layoutDefaults.font && /^[\u4e00-\u9fff]{1,6}$/.test(value)) {
    return value.length * 15;
  }
  textMeasure.font = font;
  return Math.ceil(textMeasure.measureText(value).width);
}

function tokenizeText(text) {
  const tokens = [];
  let latin = "";

  for (const char of String(text)) {
    if (/[\u4e00-\u9fff]/.test(char)) {
      if (latin) {
        tokens.push(latin);
        latin = "";
      }
      tokens.push(char);
    } else if (/\s/.test(char)) {
      latin += char;
      tokens.push(latin);
      latin = "";
    } else {
      latin += char;
    }
  }

  if (latin) tokens.push(latin);
  return tokens;
}

function fitTree() {
  if (!state.currentRoot) return;
  commitEdit();
  const bounds = getTreeBounds(state.currentRoot);
  const width = Math.max(1, bounds.maxX - bounds.minX);
  const height = Math.max(1, bounds.maxY - bounds.minY);
  const viewWidth = Math.max(1, dom.viewport.clientWidth - 48);
  const viewHeight = Math.max(1, dom.viewport.clientHeight - 48);
  state.scale = clamp(Math.min(viewWidth / width, viewHeight / height), 0.25, 2);
  state.tx = (dom.viewport.clientWidth - width * state.scale) / 2 - bounds.minX * state.scale;
  state.ty = (dom.viewport.clientHeight - height * state.scale) / 2 - bounds.minY * state.scale;
  updateTransform();
}

function viewStorageKey() {
  // 复制的导图可能共用根 ID。桌面由宿主提供文档身份，空串用于无状态预览。
  if (typeof root.__zhuViewKey === "string") {
    return root.__zhuViewKey ? "xiaozhu.mind.document:" + root.__zhuViewKey : "";
  }
  return state.currentRoot?.id ? `xiaozhu.mind.view:${state.currentRoot.id}` : "";
}

function ensureVisibleCanvas() {
  const width = dom.viewport.clientWidth, height = dom.viewport.clientHeight;
  if (!state.currentRoot || !width || !height) return;
  const {scale, tx, ty} = state;
  function visible(node) {
    const x = node.x * scale + tx, y = node.y * scale + ty;
    return (x < width - 8 && y < height - 8 && x + node.width * scale > 8 && y + node.height * scale > 8)
      || visibleChildren(node).some(visible);
  }
  if (!visible(state.currentRoot)) {
    state.tx = 28 - state.currentRoot.x * scale;
    state.ty = height * 0.42 - (state.currentRoot.y + state.currentRoot.height / 2) * scale;
  }
}

function rememberCanvas() {
  const key = viewStorageKey();
  if (!key || state.restoringView) return;
  try { localStorage.setItem(key, JSON.stringify({ scale: state.scale, tx: state.tx, ty: state.ty })); } catch { /* 无本地存储时只保留本次会话 */ }
}

function restoreCanvas() {
  const key = viewStorageKey();
  if (!key) return false;
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "null");
    if (!saved || !Number.isFinite(saved.scale)) return false;
    state.restoringView = true;
    state.scale = clamp(saved.scale, 0.25, 12);
    state.tx = Number.isFinite(saved.tx) ? saved.tx : 0;
    state.ty = Number.isFinite(saved.ty) ? saved.ty : 0;
    ensureVisibleCanvas();
    updateTransform();
    state.restoringView = false;
    if (state.tx !== saved.tx || state.ty !== saved.ty) rememberCanvas();
    return true;
  } catch { return false; }
  finally { state.restoringView = false; }
}

function focusReadableStart(root) {
  syncSvgViewport();
  state.scale = 1;
  state.tx = 28 - root.x;
  state.ty = dom.viewport.clientHeight * 0.42 - root.y - root.height / 2;
  updateTransform();
}

function syncSvgViewport() {
  const width = Math.max(1, dom.viewport.clientWidth);
  const height = Math.max(1, dom.viewport.clientHeight);
  dom.svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
}

function updateTransform() {
  dom.stage.setAttribute("transform", `translate(${state.tx} ${state.ty}) scale(${state.scale})`);
  dom.zoomLabel.textContent = `${Math.round(state.scale * 100)}%`;
  rememberCanvas();
  if (win.ZhuMindZoom?.postMessage) {
    win.ZhuMindZoom.postMessage(String(Math.round(state.scale * 100)));
  }
}

function zoomBy(factor) {
  commitEdit();
  const rect = dom.viewport.getBoundingClientRect();
  zoomAt(factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
}

function zoomAt(factor, clientX, clientY) {
  commitEdit();
  const rect = dom.viewport.getBoundingClientRect();
  const px = clientX - rect.left;
  const py = clientY - rect.top;
  const beforeX = (px - state.tx) / state.scale;
  const beforeY = (py - state.ty) / state.scale;
  state.scale = clamp(state.scale * factor, 0.25, 12);
  state.tx = px - beforeX * state.scale;
  state.ty = py - beforeY * state.scale;
  updateTransform();
}

function beginPinch() {
  const points = Array.from(state.activePointers.values()).slice(0, 2);
  if (points.length < 2) return;
  state.pinchStart = {
    distance: pointerDistance(points[0], points[1]),
    center: pointerCenter(points[0], points[1]),
    scale: state.scale,
    tx: state.tx,
    ty: state.ty,
  };
  dom.viewport.classList.add("dragging");
}

function updatePinch() {
  const points = Array.from(state.activePointers.values()).slice(0, 2);
  if (points.length < 2) return;
  if (!state.pinchStart) beginPinch();
  if (!state.pinchStart || state.pinchStart.distance <= 0) return;

  const distance = pointerDistance(points[0], points[1]);
  const center = pointerCenter(points[0], points[1]);
  const rect = dom.viewport.getBoundingClientRect();
  const startCenterX = state.pinchStart.center.x - rect.left;
  const startCenterY = state.pinchStart.center.y - rect.top;
  const currentCenterX = center.x - rect.left;
  const currentCenterY = center.y - rect.top;
  const beforeX = (startCenterX - state.pinchStart.tx) / state.pinchStart.scale;
  const beforeY = (startCenterY - state.pinchStart.ty) / state.pinchStart.scale;
  const nextScale = clamp(state.pinchStart.scale * (distance / state.pinchStart.distance), 0.25, 12);

  state.scale = nextScale;
  state.tx = currentCenterX - beforeX * state.scale;
  state.ty = currentCenterY - beforeY * state.scale;
  state.wasDragging = true;
  updateTransform();
}

function pointerDistance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function pointerCenter(a, b) {
  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
  };
}

function stopPointerInteraction(event) {
  state.activePointers.delete(event.pointerId);
  if (state.activePointers.size >= 2) {
    beginPinch();
    return;
  }
  state.pinchStart = null;
  stopDragging(event);
}

function stopDragging(event) {
  if (state.widthDrag) {
    state.widthDrag = null;
    state.isDirty = true;
    state.wasDragging = true;
  }
  state.pendingNode = null;
  if (state.nodeDrag) {
    state.wasDragging = true;
    if (event.type === "pointerup") updateNodeDrag(event);
    finishNodeDrag();
  }
  state.isDragging = false;
  state.dragStart = null;
  state.viewStart = null;
  dom.viewport.classList.remove("dragging");
  if (event.pointerId !== undefined && state.capturedPointerId === event.pointerId) {
    try {
      dom.viewport.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore stale pointer capture state from the host WebView.
    }
    state.capturedPointerId = null;
  }
}

function clearCanvas() {
  dom.stage.replaceChildren();
}

function setStatus(text) {
  dom.status.textContent = text;
}

function svgEl(name) {
  return doc.createElementNS(SVG_NS, name);
}

function localName(node) {
  return node.localName || node.nodeName.split(":").pop();
}

function cleanTitle(title) {
  const raw = String(title || "").replace(/\s+/g, " ").trim();
  if (raw === "未命名主题") return "";
  if (/^[a-z0-9]{20,}$/i.test(raw)) return "";
  if (/\.(png|jpe?g|gif|svg|webp|bmp)$/i.test(raw)) return "";
  return raw;
}

function isCssColor(value) {
  return typeof value === "string" && (/^#[0-9a-f]{3,8}$/i.test(value) || /^rgba?\(/i.test(value));
}

function isBoldValue(value) {
  if (value === true) return true;
  if (typeof value === "number") return value >= 600;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return false;
  if (/^\d+$/.test(normalized)) return Number(normalized) >= 600;
  return normalized === "bold" || normalized === "bolder" || normalized.includes("bold");
}

function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function eventPathHas(event, className) {
  const path = typeof event.composedPath === "function" ? event.composedPath() : [];
  return path.some((item) => item?.classList?.contains?.(className));
}

function rememberNode(node) {
  state.registry.set(node.id, node);
  node.children?.forEach(rememberNode);
}

function captureStructure() {
  const items = [];
  const walk = (node) => {
    items.push({
      id: node.id,
      title: node.title,
      customWidth: node.customWidth ?? null,
      folded: Boolean(node.folded),
      style: { ...(node.style || {}) },
      childIds: (node.children || []).map((child) => child.id),
    });
    node.children?.forEach(walk);
  };
  if (state.currentRoot) walk(state.currentRoot);
  return items;
}

function pushHistory() {
  state.undoStack.push(captureStructure());
  if (state.undoStack.length > 80) state.undoStack.shift();
  state.redoStack = [];
}

function undoEdit() {
  const snapshot = state.undoStack.pop();
  if (!snapshot) return;
  state.redoStack.push(captureStructure());
  applyStructure(snapshot);
}

function redoEdit() {
  const snapshot = state.redoStack.pop();
  if (!snapshot) return;
  state.undoStack.push(captureStructure());
  applyStructure(snapshot);
}

function applyStructure(items) {
  for (const item of items) {
    const node = state.registry.get(item.id);
    if (!node) continue;
    node.title = item.title;
    node.customWidth = item.customWidth;
    node.folded = item.folded;
    node.style = { ...item.style };
    node.children = item.childIds.map((id) => state.registry.get(id)).filter(Boolean);
  }
  state.isDirty = true;
  state.selectedNode = state.selectedNode && state.registry.get(state.selectedNode.id);
  reRender();
  if (state.selectedNode && findNodeById(state.currentRoot, state.selectedNode.id)) selectNode(state.selectedNode);
}

function containsNode(node, targetId) {
  if (!node) return false;
  if (node.id === targetId) return true;
  return node.children?.some((child) => containsNode(child, targetId));
}

function clientToCanvas(event) {
  const transform = dom.stage.getScreenCTM?.();
  if (transform) return new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
  const rect = dom.viewport.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left - state.tx) / state.scale,
    y: (event.clientY - rect.top - state.ty) / state.scale,
  };
}

function updateNodeDrag(event) {
  const point = clientToCanvas(event);
  const hit = findDropTarget(point, state.nodeDrag.node);
  state.dropHint = hit;
  dom.stage.querySelector("[data-drop-hint]")?.remove();
  dom.stage.querySelectorAll(".drop-target").forEach((el) => el.classList.remove("drop-target"));
  if (!hit) return;
  if (hit.place === "child") {
    const box = svgEl("rect");
    const { x, y, width, height } = hit.target;
    for (const [key, value] of Object.entries({
      x:x-3, y:y-3, width:width+6, height:height+6, rx:6,
      "data-drop-hint":"1", "pointer-events":"none", fill:"#2563eb",
      "fill-opacity":0.16, stroke:"#2563eb", "stroke-width":2,
    })) box.setAttribute(key, value);
    dom.stage.appendChild(box);
    dom.stage.querySelector(`[data-id="${hit.target.id}"]`)?.classList.add("drop-target");
    return;
  }
  const y = hit.place === "before" ? hit.target.y - 4 : hit.target.y + hit.target.height + 2;
  const line = svgEl("path");
  line.setAttribute("data-drop-hint", "1");
  line.setAttribute("d", `M ${hit.target.x} ${y} H ${hit.target.x + hit.target.width}`);
  line.setAttribute("stroke", "#2563eb");
  line.setAttribute("stroke-width", 2);
  dom.stage.appendChild(line);
}

function findDropTarget(point, dragged) {
  const nodes = [];
  const visit = (node) => {
    if (node.id === dragged.id || containsNode(dragged, node.id)) return;
    nodes.push(node);
    if (!node.folded) node.children.forEach(visit);
  };
  visit(state.currentRoot);
  let best = null;
  for (const node of nodes) {
    // 实际节点优先于相邻节点的扩展命中区。
    if (point.x >= node.x && point.x <= node.x + node.width &&
        point.y >= node.y && point.y <= node.y + node.height) {
      best = node;
      break;
    }
    const hit = point.x >= node.x - 28 && point.x <= node.x + node.width + 72
      && point.y >= node.y - 18 && point.y <= node.y + node.height + 18;
    if (hit) best = node;
  }
  if (!best) return null;
  if (best.isRoot) return { target: best, place: "child" };
  const body = point.x >= best.x && point.x <= best.x + best.width
    && point.y >= best.y && point.y <= best.y + best.height;
  if (body && point.y > best.y + best.height * 0.2 && point.y < best.y + best.height * 0.8) {
    return { target: best, place: "child" };
  }
  return { target: best, place: point.y < best.y + best.height / 2 ? "before" : "after" };
}

function finishNodeDrag() {
  const drag = state.nodeDrag;
  const hint = state.dropHint;
  state.nodeDrag = null;
  state.dropHint = null;
  if (!drag || !hint) {
    reRender();
    return;
  }
  if (!moveNode(drag.node, hint.target, hint.place)) reRender();
}

function cancelNodeDrag() {
  state.nodeDrag = null;
  state.dropHint = null;
  reRender();
}

function moveNode(node, target, place) {
  if (!node || !target || node.isRoot || node.id === target.id) return false;
  if (containsNode(node, target.id)) return false;
  if (place !== "child" && target.isRoot) return false;
  const parent = findParent(state.currentRoot, node.id);
  if (!parent) return false;
  const targetParent = place === "child" ? target : findParent(state.currentRoot, target.id);
  if (!targetParent) return false;
  pushHistory();
  parent.children = parent.children.filter((child) => child.id !== node.id);
  if (place === "child") {
    target.folded = false;
    target.children.push(node);
  } else {
    const index = targetParent.children.indexOf(target);
    targetParent.children.splice(place === "before" ? index : index + 1, 0, node);
  }
  state.isDirty = true;
  reRender();
  selectNode(node);
  return true;
}

function toggleFold(node) {
  pushHistory();
  node.folded = !node.folded;
  state.isDirty = true;
  reRender();
  selectNode(node);
}

function cloneSubtree(node) {
  return {
    title: node.title,
    layout: node.layout,
    style: { ...(node.style || {}) },
    customWidth: node.customWidth || null,
    folded: Boolean(node.folded),
    image: node.image ? { ...node.image } : null,
    notes: node.notes || "",
    labels: node.labels ? [...node.labels] : null,
    href: node.href || "",
    children: (node.children || []).map(cloneSubtree),
  };
}

function materializeClone(data) {
  const node = {
    id: crypto.randomUUID(),
    title: data.title,
    layout: data.layout || "right",
    isRoot: false,
    children: (data.children || []).map(materializeClone),
    style: { ...(data.style || {}) },
    customWidth: data.customWidth,
    folded: data.folded,
    image: data.image ? { ...data.image } : null,
    notes: data.notes || "",
    labels: data.labels ? [...data.labels] : null,
    href: data.href || "",
  };
  rememberNode(node);
  return node;
}

function pasteClipboard(target) {
  pushHistory();
  const copy = materializeClone(state.clipboard);
  target.children.push(copy);
  state.isDirty = true;
  reRender();
  selectNode(copy);
}

function countTopics(node) {
  return 1 + sum(node.children.map(countTopics));
}

function getChildrenBounds(children) {
  return children.reduce((bounds, child) => mergeBounds(bounds, getTreeBounds(child)), emptyBounds());
}

function getTreeBounds(node) {
  let bounds = getNodeBounds(node);

  for (const child of visibleChildren(node)) {
    bounds = mergeBounds(bounds, getTreeBounds(child));
  }

  return bounds;
}

function getNodeBounds(node) {
  return {
    minX: node.x - layoutDefaults.collisionPadX,
    minY: node.y - layoutDefaults.collisionPadY,
    maxX: node.x + node.width + layoutDefaults.collisionPadX,
    maxY: node.y + node.height + layoutDefaults.collisionPadY,
  };
}

function mergeBounds(a, b) {
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  };
}

function emptyBounds() {
  return {
    minX: Number.POSITIVE_INFINITY,
    minY: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    maxY: Number.NEGATIVE_INFINITY,
  };
}
}
