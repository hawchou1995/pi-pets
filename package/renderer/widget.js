"use strict";
const $ = (id) => document.getElementById(id);
const call = (channel, payload) => window.pluginBridge.invoke(channel, payload);
const copy = {
  en: {
    book: "Pet book",
    close: "Close",
    pets: "Pets",
    sizeLabel: "Size",
    resetSize: "Reset",
    sizeFailed: "Could not save the size.",
    srcBuiltin: "Built-in pet",
    srcPetdex: "From Petdex",
    srcCodex: "From Codex Pets",
    srcZip: "From a local ZIP",
    srcUnknown: "Imported pet",
    bubbles: "Task bubbles",
    source: "Pet website",
    code: "Pet code, link or install command",
    add: "Import pet",
    zip: "Or choose a ZIP (up to 8 MiB)",
    busy: "Importing…",
    done: "Imported and selected:",
    offline: "Pet host disconnected",
    started: "Tail up, let's go!",
    working: "Swimming along!",
    waiting: "Fins still. Your turn!",
    review: "Back at the surface!",
    failed: "Oof, hit a rock.",
    aborted: "Fins down for now.",
    defaultLoading: "Fetching the default pet from Petdex…",
    defaultUnavailable: "The default pet could not be loaded. Moss will stay for now.",
    size: "Choose a ZIP no larger than 8 MiB.",
    actions: "Pet actions",
    settings: "Settings",
    newTask: "New task",
    sidebarHint: "Couldn't open. Use Pet Settings in the PID sidebar.",
    createFailed: "Couldn't open New task.",
    hideButton: "Hide",
    hideFailed: "Could not hide the panel.",
    drag: "Drag to move",
    pet: "Pet",
  },
  "zh-CN": {
    book: "宠物册",
    close: "收起",
    pets: "宠物",
    sizeLabel: "大小",
    resetSize: "重置",
    sizeFailed: "未能保存大小，已恢复原尺寸。",
    srcBuiltin: "内置宠物",
    srcPetdex: "来自 Petdex",
    srcCodex: "来自 Codex Pets",
    srcZip: "来自本地 ZIP",
    srcUnknown: "已导入的宠物",
    bubbles: "显示任务气泡",
    source: "宠物来源",
    code: "宠物代码、详情链接或安装命令",
    add: "导入宠物",
    zip: "或选择 ZIP 文件（最大 8 MiB）",
    busy: "正在导入…",
    done: "已导入并切换：",
    offline: "宠物暂未连上宿主",
    started: "摆尾开工！",
    working: "扑腾扑腾，接着干！",
    waiting: "停鳍等你。",
    review: "冒个泡，来交接啦！",
    failed: "哎呀，撞礁了。",
    aborted: "收鳍，这轮先停。",
    defaultLoading: "正在从 Petdex 接大肥鱼回来…",
    defaultUnavailable: "大肥鱼暂时没游过来，Moss 先陪你。",
    size: "请选择不超过 8 MiB 的 ZIP 文件。",
    actions: "宠物操作",
    settings: "设置",
    newTask: "新建任务",
    sidebarHint: "未能打开，请点 PID 左侧「宠物设置」",
    createFailed: "未能打开新建任务",
    hideButton: "隐藏",
    hideFailed: "未能隐藏浮窗。",
    drag: "拖动移动",
    pet: "宠物",
  },
};
const en = copy.en,
  zh = copy["zh-CN"];
let words = en,
  sheetKey = "",
  jobToken = "",
  activeState = "idle",
  frame = 0,
  atlasRows = 9,
  stopped = false,
  timer;
let openRequest = 0, attached = false;
let bubbleTimer, delegationTimer, hintTimer;
const BUBBLE_MS = 8000;
const HINT_MS = 6000;
// A terminal delegation notice owns its own 8s window, counted from that notice's own timestamp.
const DELEGATION_MS = 8000;
const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
// Imported sheets carry a first-class jumping row (row 4, 5 frames). Row 3 (waving) is not used.
const JUMP = { row: 4, frames: 5 };
const rows = {
  idle: [0, 6],
  running: [7, 6],
  waiting: [6, 6],
  review: [8, 6],
  failed: [5, 8],
};
/* Thumbnails read the same idle row/frame count as the dock sprite, cropped straight out of the
   pet's own sheet (row 0, 6 frames) so the gallery never needs a second atlas layout. */
window.PetGallery?.configure({
  row: rows.idle[0],
  frames: rows.idle[1],
  root: $("book"),
});
window.PetGallery?.setImageSource((id) => call("pet.image", { id }));
let navigation = {newTask:false, settings:false};
function renderShortcut() {
  const label = navigation.newTask ? words.newTask : words.settings;
  $("miniSettings").title = label;
  $("miniSettings").setAttribute("aria-label", label);
  $("gearIcon").toggleAttribute("hidden", navigation.newTask);
  $("pencilIcon").toggleAttribute("hidden", !navigation.newTask);
}
function locale(value) {
  words = /^zh/i.test(value || navigator.language) ? zh : en;
  document.documentElement.lang = words === zh ? "zh-CN" : "en";
  document
    .querySelectorAll("[data-key]")
    .forEach((e) => (e.textContent = words[e.dataset.key]));
  renderShortcut();
  $("hide").title = words.hideButton;
  $("hide").setAttribute("aria-label", words.hideButton);
  $("menu").setAttribute("aria-label", words.actions);
  $("rail").title = words.drag;
  $("figure").setAttribute("aria-label", words.pet);
  $("petGrid").setAttribute("aria-label", words.pets);
  // Source fallbacks are localized text, so card copy is repainted after a language switch.
  if (lastPets) paintGrid(lastPets);
  sessionCards?.setLang?.(words === zh ? "zh-CN" : "en");
}

/* PetFit owns the native window's position and size once it is loaded, and it starts from the
   painted envelope ModelHit.bounds() reports. Every change that can move that envelope asks it to
   run again, so nothing here has to guess where the window should be. */
function scheduleFit() {
  try {
    window.PetFit?.schedule?.();
  } catch {
    /* A refusing or throwing fitter never breaks the widget itself. */
  }
}

/* PetFit exists on every page, but only an enabled fitter may own the window geometry: in a normal
   tab, or when this window cannot be moved at all, it is present with .enabled === false and the
   legacy drag and settings paths stay the only owner. */
function petFitOwns() {
  return window.PetFit?.enabled === true;
}

/* A click opens the book; exceeding the drag threshold moves the window, never the layout. */
const DRAG_PX = 6;
let drag = null;
let stockSize = null;
let stockRequested = null;
/* Moss animates outside the figure box, so the hit shape and the drag clamp share one padded box. */
function figureBox() {
  const { x, y, width, height } = $("figure").getBoundingClientRect();
  return $("atlas").hidden
    ? { x: x - 6, y: y - 22, width: width + 12, height: height + 25 }
    : { x, y, width, height };
}
/* The clamp follows what stays on screen: the pet plus its rail and bar. Transient
   bubbles and menus resize too often to make a stable edge, so they are left out. */
function clampBox() {
  const parts = [figureBox()];
  for (const node of [$("rail"), $("bar")]) {
    if (node.hidden) continue;
    const { x, y, width, height } = node.getBoundingClientRect();
    if (width && height) parts.push({ x, y, width, height });
  }
  const left = Math.min(...parts.map(p => p.x));
  const top = Math.min(...parts.map(p => p.y));
  const right = Math.max(...parts.map(p => p.x + p.width));
  const bottom = Math.max(...parts.map(p => p.y + p.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}
function dragCancel() {
  if (drag?.moved) {
    // One owner per gesture: a drag PetFit began is ended through PetFit, so the host bridge is only
    // told about a move the legacy branch really made.
    if (!drag.petFit) window.petWindow?.endDrag();
    clipInterrupt("run");
  }
  // PetFit is told once per press it began, whether or not the 6px threshold was crossed. Release,
  // pointercancel, lostpointercapture, window blur and pagehide all funnel through here.
  if (drag?.petFit && typeof window.PetFit?.endDrag === "function") {
    try {
      window.PetFit.endDrag();
    } catch {
      /* The window keeps whatever position the last dragTo() reached. */
    }
  }
  drag = null;
}
function dragHit(event) {
  const rect = $("figure").getBoundingClientRect();
  return (
    event.clientX >= rect.left &&
    event.clientX <= rect.right &&
    event.clientY >= rect.top &&
    event.clientY <= rect.bottom
  );
}
/* The current frame's real painted pixels decide whether the pet itself answers a pointer. A
   transparent pixel or any unanswered mask answers no pet gesture; the bar, the rail and the book
   keep their own controls. This is a renderer filter only, never a native window shape or an
   OS-level passthrough, and it fails closed: no mask means no pet gesture. */
function opaqueHit(event) {
  return window.ModelHit?.hit(event.clientX, event.clientY) === true;
}
function dragApply(event) {
  if (drag.petFit && petFitOwns() && typeof window.PetFit?.dragTo === "function") {
    // PetFit owns position and size for a capture it began: a legacy move or a stock resize beside
    // it would be a second write to the same window in the same frame, and the drag would drift.
    window.PetFit.dragTo(drag.wx + event.screenX - drag.sx, drag.wy + event.screenY - drag.sy);
    return;
  }
  if (window.petWindow) {
    window.petWindow.move(drag.cx, drag.cy, drag.bounds);
  } else {
    window.moveTo(Math.round(drag.wx + event.screenX - drag.sx), Math.round(drag.wy + event.screenY - drag.sy));
    // On Windows, a move can feed fractional-DPI rounding back into the next window size.
    if (drag.stockSize) {
      stockRequested = drag.stockSize;
      window.resizeTo(...drag.stockSize);
    }
  }
}
function stockDragSize() {
  if (window.petWindow || !navigator.platform.startsWith("Win") || window.devicePixelRatio % 1 === 0) return null;
  // resizeTo takes an outer size, and outerWidth matches the real window bounds exactly.
  // innerWidth adds its own fractional-scaling rounding on top, which drifts by two DIP
  // per drag and would be mistaken for a user resize.
  const size = window.outerWidth > 0 && window.outerHeight > 0
    ? [window.outerWidth, window.outerHeight]
    : [window.innerWidth, window.innerHeight];
  // Our own resizeTo lands one to two DIP off under fractional scaling. A size still
  // matching what we last asked for is that echo, not the user resizing the window, so
  // adopting it as the next baseline would ratchet the window wider on every drag.
  const echo = stockRequested && size.every((dimension, i) => Math.abs(dimension - stockRequested[i]) <= 2);
  if (!stockSize || (!echo && size.some((dimension, i) => Math.abs(dimension - stockSize[i]) > 2))) stockSize = size;
  return stockSize;
}
function dragStart(event) {
  if (drag || !event.isPrimary || event.button !== 0) return;
  // A press on a transparent pixel of the pet never becomes a gesture, so a drag cannot start from
  // nothing. The rail is a real control and keeps its own press whatever the pet is painting.
  if (event.currentTarget.id === "figure" && !opaqueHit(event)) {
    event.preventDefault(); // A click in empty space must not focus the pet button either.
    return;
  }
  const box = clampBox();
  drag = {
    id: event.pointerId,
    sx: event.screenX,
    sy: event.screenY,
    cx: event.clientX,
    cy: event.clientY,
    wx: Number(window.screenX) || 0,
    wy: Number(window.screenY) || 0,
    stockSize: null,
    moved: false,
    bounds: [box.x, box.y, box.width, box.height],
    figure: event.currentTarget.id === "figure",
    petFit: false,
  };
  try {
    event.currentTarget.setPointerCapture(event.pointerId);
  } catch {
    dragCancel();
    return;
  }
  // The capture is confirmed, so an enabled PetFit may own the window from this press on. Only a
  // press it accepted takes the move over; a refused or disabled one stays with the legacy paths
  // below, unchanged.
  if (petFitOwns() && typeof window.PetFit?.beginDrag === "function") {
    try {
      window.PetFit.beginDrag();
      drag.petFit = true;
    } catch {
      drag.petFit = false;
    }
  }
  // The fractional-DPI stock resize only belongs to the frameless fallback: while PetFit or the host
  // bridge owns the window, its size is left alone.
  drag.stockSize = drag.petFit ? null : stockDragSize();
}
function dragMove(event) {
  if (!drag || event.pointerId !== drag.id) return;
  if (!drag.moved) {
    if (Math.hypot(event.screenX - drag.sx, event.screenY - drag.sy) < DRAG_PX) return;
    drag.moved = true;
    motion.x = Number(window.screenX) || 0;
    motion.y = Number(window.screenY) || 0;
    motion.until = 0;
    motion.armed = "";
  }
  dragApply(event);
}
function dragEnd(event) {
  dragMove(event);
  if (!drag || event.pointerId !== drag.id) return;
  const open = drag.figure && !drag.moved && opaqueHit(event) && $("book").hidden;
  // Capture can keep the pointer over the figure without a fresh pointerenter on release.
  const hover = drag.moved && event.pointerType === "mouse" && dragHit(event);
  dragCancel();
  if (open) book(true);
  else if (hover) hoverStart();
}
for (const handle of [$("figure"), $("rail")]) {
  handle.addEventListener("pointerdown", dragStart);
  handle.addEventListener("pointermove", dragMove);
  for (const type of ["pointercancel", "lostpointercapture"]) {
    handle.addEventListener(type, (event) => {
      if (drag?.id === event.pointerId) dragCancel();
    });
  }
}
// Also catch releases over the transparent stage when the handle did not retain capture.
window.addEventListener("pointerup", dragEnd);
$("figure").addEventListener("click", (event) => {
  // detail 0 is Enter/Space or an assistive-technology activation; pointer clicks are already
  // resolved by the gesture above, so a mouse click never opens the book twice.
  if (event.detail !== 0) return;
  if ($("book").hidden) book(true);
});
/* The rail is hidden whenever the menu or the book covers that side of the window. */
function syncRail() {
  $("rail").hidden = !$("menu").hidden || !$("book").hidden;
}
function book(open) {
  if (open) {
    menuClose(false);
    dragCancel();
  }
  // The host's settings call also moves and resizes this very window, so it is only used while no
  // other owner has the geometry; with PetFit the book is one more envelope change to re-measure.
  if ($("book").hidden === open) {
    if (petFitOwns()) scheduleFit();
    else window.petWindow?.settings(open);
  }
  $("book").hidden = !open;
  $("figure").setAttribute("aria-expanded", String(open));
  $("stage").inert = open;
  syncRail();
  // Thumbnails only load (and only animate) while the book is open.
  window.PetGallery?.setOpen(open);
  // Opening lands on the size slider, the first control of the section, and closing returns to the
  // pet itself; a mouse-driven return does not expand the white strip, because the strip only opens
  // for :hover or :focus-visible. The removed pet <select> is never a focus target any more.
  const target = $(open ? "petSize" : "figure");
  if (target && typeof target.focus === "function") target.focus({ preventScroll: true });
}
/* In-widget two-item action menu: replaces the native Window menu on the pet. */
let menuAnchor = null;
function menuPlace() {
  const menu = $("menu");
  const rect = menuAnchor;
  const gap = 6;
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const { availLeft, availTop, availWidth, availHeight } = window.screen;
  const left = Math.max(0, availLeft - window.screenX);
  const top = Math.max(0, availTop - window.screenY);
  const right = Math.min(window.innerWidth, availLeft + availWidth - window.screenX);
  const bottom = Math.min(window.innerHeight, availTop + availHeight - window.screenY);
  const x = rect ? rect.left : (left + right - width) / 2;
  const y = rect ? rect.bottom + 4 : (top + bottom - height) / 2;
  const px = Math.round(Math.max(left + gap, Math.min(x, right - width - gap))) + "px";
  const py = Math.round(Math.max(top + gap, Math.min(y, bottom - height - gap))) + "px";
  if (menu.style.left !== px) menu.style.left = px;
  if (menu.style.top !== py) menu.style.top = py;
}
window.addEventListener("resize", () => { if (!$("menu").hidden) menuPlace(); });
function menuOpen(anchor) {
  dragCancel();
  menuAnchor = anchor;
  $("menu").hidden = false;
  menuPlace();
  syncRail();
  $("menuSettings").focus({ preventScroll: true });
}
function menuClose(restore = true) {
  if (!$("menu").hidden) {
    $("menu").hidden = true;
    menuAnchor = null;
    if (restore) $("miniSettings").focus({ preventScroll: true });
  }
  syncRail();
}
function menuItems() {
  return [$("menuSettings"), $("menuHide")];
}
function showHint(value) {
  const out = $("hint");
  clearTimeout(hintTimer);
  out.textContent = value || "";
  out.hidden = !value;
  if (value) hintTimer = setTimeout(() => { out.hidden = true; }, HINT_MS);
}
/* The host offers no "is the pet window open" query, so the plugin infers presence from this
   window's own poll. Saying goodbye lets the next open request create a window immediately instead
   of waiting out that liveness window; a missing bridge is not an error here. */
function detach() {
  try {
    void call("pet.detach").catch(() => {});
  } catch {
    /* No bridge: the missing poll alone tells the plugin this window is gone. */
  }
}
let hiding = false;
async function hidePanel() {
  // ui.closePanel is the confirmed host channel; a second click while it is in flight is ignored.
  if (hiding) return;
  hiding = true;
  menuClose(false);
  detach();
  try {
    await call("ui.closePanel");
  } catch {
    // The panel stays open on failure; focus returns to the pet instead of a collapsed strip button.
    showHint(words.hideFailed);
    if ($("book").hidden) $("figure").focus({ preventScroll: true });
  } finally {
    hiding = false;
  }
}
function anchorOf(event) {
  const bar = event.target?.closest?.("#bar");
  if (bar) return bar;
  const active = document.activeElement;
  return active && $("petDock").contains(active) ? active : $("petDock");
}
function dockControl(target) {
  // The white strip and the rail are independent controls; only the pet itself is masked.
  return Boolean(target?.closest?.("#bar, #rail"));
}
$("petDock").addEventListener("contextmenu", (event) => {
  // The host listens on window in the bubble phase and ignores defaultPrevented, so the pet's own
  // right-click must stop propagation as well as cancel the default.
  event.preventDefault();
  event.stopPropagation();
  // Keeping the event here stops a transparent pixel from handing the click to the host window menu,
  // and opening nothing keeps the pet's own Settings menu closed as well.
  if (!dockControl(event.target) && !opaqueHit(event)) return;
  menuOpen({left: event.clientX, bottom: event.clientY});
});
/* Settings and the menu stay client-side: no host system menu, and no pet menu from the book. */
for (const id of ["menu", "book"]) {
  $(id).addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
}
/* Keyboard equivalent of the right-click menu, for any focused control inside the dock. */
$("petDock").addEventListener("keydown", (event) => {
  if (!((event.key === "F10" && event.shiftKey) || event.key === "ContextMenu")) return;
  event.preventDefault();
  menuOpen(anchorOf(event).getBoundingClientRect());
});
$("menu").addEventListener("keydown", (event) => {
  const items = menuItems();
  const index = items.indexOf(document.activeElement);
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
  } else if (event.key === "Home" || event.key === "End") {
    event.preventDefault();
    items[event.key === "Home" ? 0 : items.length - 1].focus();
  } else if (event.key === "Tab") {
    menuClose(false);
  }
});
$("menu").addEventListener("focusout", (event) => {
  if (event.relatedTarget && !$("menu").contains(event.relatedTarget)) menuClose(false);
});
window.addEventListener(
  "pointerdown",
  (event) => {
    const menu = $("menu");
    if (!menu.hidden && !menu.contains(event.target)) menuClose(false);
  },
  true,
);
let navigating = false;
function acceptedReveal(result) {
  return result !== false && result?.ok !== false;
}
async function revealSettings() {
  try {
    return acceptedReveal(await call("ui.revealView", { viewId: "pi-pets-settings" }));
  } catch {
    return false;
  }
}
async function navigate(create) {
  menuClose(false);
  if (navigating) return;
  // A fresh gesture supersedes any earlier failure notice, so a stale hint can never be read as
  // the result of this attempt.
  showHint("");
  navigating = true;
  try {
    if (create) {
      let opened = false;
      try {
        opened = (await call("pet.newTask"))?.ok === true;
      } catch {
        opened = false;
      }
      if (!opened) showHint(words.createFailed);
      return;
    }
    let opened = false;
    if (navigation.settings) {
      try {
        opened = (await call("pet.openSettings"))?.ok === true;
      } catch {
        opened = false;
      }
    }
    // Legacy hosts without the dedicated action keep the old revealView entry; an adapted host
    // whose dedicated call was refused also gets this single retry. Only an actual success (not a
    // rejection, explicit false or {ok:false}) suppresses the hint.
    if (!opened) opened = await revealSettings();
    if (!opened) showHint(words.sidebarHint);
  } finally {
    navigating = false;
  }
}
$("menuSettings").onclick = () => navigate(false);
$("menuHide").onclick = () => void hidePanel();
$("miniSettings").onclick = () => navigate(navigation.newTask);
$("hide").onclick = () => void hidePanel();
$("close").onclick = () => book(false);
/* Hover entrance and each drag direction play up to three passes on the 145ms ticker
   (jump row 4 x 5 frames, run row 1 right / row 2 left x 8), unless the gesture ends first.
   Each clip starts at frame 0 and hands the pose back to the live task state on completion. */
const PASSES = 3;
let gesture = null;
function clipStop() {
  if (!gesture) return;
  gesture = null;
  $("stage").classList.remove("jump", "walk", "walk-left");
}
function clipInterrupt(kind) {
  if (gesture?.kind !== kind) return;
  clipStop();
  const [row, count] = rows[activeState];
  paintAtlasFrame(row, reduce.matches ? 0 : frame % count);
}
function clipStart(kind, dir) {
  // Reduced motion never starts a gesture; a running one is cancelled instead of replayed later.
  if (reduce.matches) return;
  const frames = kind === "run" ? RUN.frames : JUMP.frames;
  const stage = $("stage");
  const direction = kind === "run" ? dir : "";
  const restartMoss = $("atlas").hidden && gesture?.kind === kind && gesture.dir === direction;
  stage.classList.remove("jump", "walk", "walk-left");
  // A remove/add within one event would otherwise leave the same CSS animation running.
  if (restartMoss) void getComputedStyle($("moss")).animationName;
  gesture = { kind, dir: direction, tick: 0, total: frames * PASSES };
  stage.classList.add(kind === "run" ? "walk" : "jump");
  if (direction === "left") stage.classList.add("walk-left");
  if (kind === "jump") paintAtlasFrame(JUMP.row, 0);
}
function hoverStart() {
  // Hover never interrupts a held drag.
  if (drag) return;
  clipStart("jump");
}
// One trigger per entrance; leaving interrupts only the hover clip, not a held drag.
$("petDock").addEventListener("pointerenter", () => hoverStart());
$("petDock").addEventListener("pointerleave", () => clipInterrupt("jump"));
reduce.addEventListener?.("change", () => { if (reduce.matches) clipStop(); });
/* No renderer-side focus/blur inference: dragging or refocusing the window must never open the
   book. It opens only from the explicit entries below (pet activation, right-click Settings, the
   launcher payload, openRequest/pet.attach from the host) plus Escape to close. */
window.addEventListener("blur", () => {
  dragCancel();
  menuClose(false);
});
window.pluginBridge.on?.("launcher:payload", () => book(true));
window.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (!$("menu").hidden) {
    event.preventDefault();
    menuClose();
  } else if (!$("book").hidden) book(false);
});
function message(value, error = false) {
  $("message").textContent = value;
  $("message").dataset.error = String(error);
}
function busy(flag) {
  $("add").disabled = flag;
  $("zip").disabled = flag;
}
async function importPet(payload) {
  try {
    busy(true);
    message(words.busy);
    jobToken = (await call("pet.import", payload)).token;
  } catch (e) {
    busy(false);
    message(e.message, true);
  }
}
$("importer").onsubmit = (e) => {
  e.preventDefault();
  void importPet({
    kind: "code",
    source: $("source").value,
    code: $("code").value.trim(),
  });
};
$("zip").onchange = async () => {
  const file = $("zip").files[0];
  if (!file) return;
  try {
    if (file.size > 8 * 1024 * 1024) throw Error(words.size);
    busy(true);
    const base64 = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(",")[1]);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
    await importPet({ kind: "zip", base64 });
  } catch (e) {
    busy(false);
    message(e.message, true);
  } finally {
    $("zip").value = "";
  }
};
/* ---- Pet size: live preview while dragging, one serialized write per release ------------- */
const clampSize = (value) => {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return 100;
  return Math.min(150, Math.max(60, n));
};
let sizeCommitted = 100;
let sizeApplied = 0;
let sizeWriting = false;
let sizeQueued = null;
let sizeTouching = false;
function applySize(value) {
  const pct = clampSize(value);
  // 100% keeps the original 144px dock base; 60% = 86.4px, 150% = 216px, still clipped by the
  // viewport (and by the rail/white-strip margins in CSS). The strip and the bubble never scale.
  document.documentElement.style.setProperty("--pet-size", `${(pct * 144) / 100}px`);
  document.documentElement.style.setProperty("--pet-factor", String(pct / 150));
  const slider = $("petSize");
  if (slider.value !== String(pct)) slider.value = String(pct);
  slider.setAttribute("aria-valuetext", `${pct}%`);
  const out = $("sizeValue");
  if (out.textContent !== `${pct}%`) out.textContent = `${pct}%`;
  // The pet's painted box follows this CSS size, so PetFit re-measures once per real change and a
  // poll that only repeats the committed percentage stays silent.
  if (sizeApplied !== pct) {
    sizeApplied = pct;
    scheduleFit();
  }
}
async function writeSize(value) {
  const pct = clampSize(value);
  if (sizeWriting) {
    // Only the newest queued size survives, so two releases can never land out of order.
    sizeQueued = pct;
    return;
  }
  sizeWriting = true;
  let current = pct;
  try {
    while (current !== null) {
      sizeQueued = null;
      try {
        await call("pet.size", { percent: current });
        sizeCommitted = current;
      } catch (e) {
        // Recover: the slider returns to the last accepted size and the reason is shown.
        sizeQueued = null;
        applySize(sizeCommitted);
        message(e?.message || words.sizeFailed, true);
      }
      current = sizeQueued;
    }
  } finally {
    sizeWriting = false;
  }
}
$("petSize").addEventListener("input", () => {
  // Dragging previews immediately; nothing is written until the gesture settles.
  sizeTouching = true;
  applySize($("petSize").value);
});
$("petSize").addEventListener("change", () => {
  sizeTouching = false;
  // Normalize the committed value right away (an out-of-range value becomes 60 or 150) instead of
  // waiting for the next poll, then persist that integer once.
  const pct = clampSize($("petSize").value);
  applySize(pct);
  void writeSize(pct);
});
for (const type of ["pointerup", "pointercancel", "keyup", "blur"]) {
  $("petSize").addEventListener(type, () => {
    sizeTouching = false;
  });
}
$("resetSize").onclick = () => {
  sizeTouching = false;
  applySize(100);
  void writeSize(100);
};
applySize(100);

/* ---- Pet grid: real buttons with aria-pressed, thumbnails from the pet's own idle row ------ */
const SOURCE_KEYS = new Set(["builtin", "petdex", "codex", "zip", "unknown"]);
const SOURCE_COPY = {
  builtin: "srcBuiltin",
  petdex: "srcPetdex",
  codex: "srcCodex",
  zip: "srcZip",
  unknown: "srcUnknown",
};
const cards = new Map();
let lastPets = null;
let activeId = "";
let choosing = 0;
function sourceOf(pet) {
  if (pet?.id === "sprout") return "builtin";
  return SOURCE_KEYS.has(pet?.source) ? pet.source : "unknown";
}
function descOf(pet) {
  const text = typeof pet?.description === "string" ? pet.description.trim() : "";
  // Names and descriptions are written with textContent only; a pet without a description shows
  // its localized source instead.
  return text ? text.slice(0, 240) : words[SOURCE_COPY[sourceOf(pet)]] || words.srcUnknown;
}
function paintMedia(container, pet) {
  const source = sourceOf(pet);
  const revision = typeof pet?.revision === "string" ? pet.revision : "";
  // The revision is part of the key: a re-import that reuses the pet id but ships a new sheet has
  // to replace the media node, which also makes the gallery reload the thumbnail.
  if (
    container.dataset.media === source &&
    container.dataset.petId === pet.id &&
    container.dataset.revision === revision
  )
    return;
  window.PetGallery?.forget(container.firstElementChild);
  let node;
  if (source === "builtin") {
    // The dock sprite owns the #moss id, so the thumbnail is a clone with every id stripped: the
    // document never carries duplicate ids and no id rule leaks into the thumbnail.
    node = $("moss").cloneNode(true);
    node.removeAttribute("id");
    node.removeAttribute("style");
    node.querySelectorAll("[id]").forEach((child) => child.removeAttribute("id"));
    node.setAttribute("aria-hidden", "true");
    node.setAttribute("focusable", "false");
  } else {
    node = document.createElement("canvas");
    node.setAttribute("aria-hidden", "true");
  }
  node.classList.add("petMedia");
  container.replaceChildren(node);
  container.dataset.media = source;
  container.dataset.petId = pet.id;
  container.dataset.revision = revision;
  if (node.localName === "canvas") window.PetGallery?.watch(node, pet.id);
}
function setActive(id) {
  activeId = typeof id === "string" ? id : "";
  for (const [key, card] of cards) {
    const pressed = String(key === activeId);
    if (card.button.getAttribute("aria-pressed") !== pressed) {
      card.button.setAttribute("aria-pressed", pressed);
    }
  }
  const pet = lastPets?.find((item) => item.id === activeId);
  if (pet) paintMedia($("sizePreview"), pet);
}
function choosePet(id) {
  if (!id || id === activeId) return;
  const previous = activeId;
  // Selecting keeps the panel open and leaves focus on the clicked card; only the pressed state
  // changes, and a failed choice is rolled back.
  setActive(id);
  choosing += 1;
  call("pet.choose", { id })
    .catch((e) => {
      setActive(previous);
      message(e?.message || String(e), true);
    })
    .finally(() => {
      choosing -= 1;
    });
}
function cardFor(pet) {
  let card = cards.get(pet.id);
  if (card) return card;
  const li = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "petCard";
  button.dataset.petId = pet.id;
  button.setAttribute("aria-pressed", "false");
  const thumb = document.createElement("span");
  thumb.className = "thumb";
  const name = document.createElement("span");
  name.className = "petName";
  const desc = document.createElement("span");
  desc.className = "petDesc";
  button.append(thumb, name, desc);
  li.append(button);
  button.addEventListener("click", () => choosePet(pet.id));
  card = { li, button, thumb, name, desc };
  cards.set(pet.id, card);
  return card;
}
function paintGrid(pets) {
  if (!Array.isArray(pets)) return;
  const list = pets.filter((pet) => pet && typeof pet.id === "string" && pet.id);
  if (!list.length) return;
  lastPets = list;
  const grid = $("petGrid");
  const seen = new Set();
  list.forEach((pet, index) => {
    seen.add(pet.id);
    const card = cardFor(pet);
    const name = typeof pet.name === "string" && pet.name ? pet.name : pet.id;
    if (card.name.textContent !== name) card.name.textContent = name;
    const desc = descOf(pet);
    if (card.desc.textContent !== desc) card.desc.textContent = desc;
    paintMedia(card.thumb, pet);
    // Cards are only moved when the pet list itself changes, so a poll never rebuilds the grid,
    // restarts a thumbnail or takes focus away.
    const current = grid.children[index];
    if (current !== card.li) grid.insertBefore(card.li, current || null);
  });
  for (const [id, card] of [...cards]) {
    if (seen.has(id)) continue;
    window.PetGallery?.forget(card.thumb.firstElementChild);
    card.li.remove();
    cards.delete(id);
  }
  setActive(activeId);
}
$("bubbles").onchange = () =>
  call("pet.bubbles", { enabled: $("bubbles").checked }).catch((e) =>
    message(e.message, true),
  );
/* ---- Bubble rows: the task line keeps its 8s TTL; delegation is a second row in the same box --- */
const NOTICE_STATES = new Set(["review", "failed", "idle"]);
let bubbleShown = false,
  delegationShown = false,
  cardsMode = false;
/* Session cards: whenever the host publishes sessionCards the card stack owns #bubble, so the old
   task/delegation rows are suppressed instead of being stacked as a third line. Only a host that
   does not send sessionCards at all keeps the legacy task bubble. */
const sessionCards = window.SessionCards?.mount({
  root: $("bubble"),
  call: (channel, payload) => call(channel, payload),
  scheduleFit: () => scheduleFit(),
  onChange: (info) => syncSessionToggle(info),
});
const TOGGLE_ICONS =
  '<svg class="sc-ico sc-ico-chevron" viewBox="0 0 14 14" width="14" height="14" aria-hidden="true" focusable="false"><path d="M2.6 8.8 7 4.4l4.4 4.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
  '<svg class="sc-ico sc-ico-bell" viewBox="0 0 14 14" width="14" height="14" aria-hidden="true" focusable="false"><g fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M3.3 9.7V6.2a3.7 3.7 0 0 1 7.4 0v3.5l1 1.1H2.3z"/><path d="M5.7 12.2a1.4 1.4 0 0 0 2.6 0"/></g></svg><span class="sc-badge" aria-hidden="true" hidden></span>';
/* Third hover-strip button: the up-chevron collapses the stack; the bell with the blue total
   count expands it again. It only exists while the host feed actually has cards. */
function syncSessionToggle(info) {
  const toggle = $("sessionToggle");
  if (!toggle) return;
  const active = Boolean(info && info.active && info.hasCards);
  $("bar").classList.toggle("has-sessions", active);
  toggle.hidden = !active;
  if (!active) {
    toggle.dataset.action = "collapse";
    toggle.setAttribute("aria-expanded", "true");
    toggle.removeAttribute("title");
    toggle.removeAttribute("aria-label");
    if (toggle.firstElementChild) toggle.replaceChildren();
    return;
  }
  if (!toggle.querySelector(".sc-ico")) toggle.innerHTML = TOGGLE_ICONS;
  const count = Number(info.count) || 0;
  const collapsed = Boolean(info.collapsed);
  const label =
    words === zh
      ? `${collapsed ? "展开" : "收起"}会话卡片（${count}）`
      : `${collapsed ? "Expand" : "Collapse"} session cards (${count})`;
  toggle.dataset.action = collapsed ? "expand" : "collapse";
  toggle.setAttribute("aria-expanded", String(!collapsed));
  toggle.title = label;
  toggle.setAttribute("aria-label", label);
  const badge = toggle.querySelector(".sc-badge");
  if (badge) {
    badge.hidden = !collapsed;
    badge.textContent = collapsed ? String(count) : "";
  }
}
$("sessionToggle").onclick = () => sessionCards?.toggle?.();
// Both rows share one bubble container, so it stays open while either row has something to say.
function syncBubble() {
  if (cardsMode) return; // the card stack owns #bubble.hidden in this mode
  $("bubble").hidden = !(bubbleShown || delegationShown);
}
function delegationText(item) {
  const text = words === en ? item.textEn || item.text : item.text || item.textEn;
  return typeof text === "string" ? text : "";
}
/* A running delegation stays visible for as long as it runs (no 8s TTL) and a terminal notice for
   the 8s counted from its own notice.at, and the two are separate lines of the same span: a run
   that is still in flight never hides a teammate's finished/failed notice. An unknown state is
   ignored instead of guessed, and every write below is a no-op when the text did not change, so the
   polite live region never replays on a poll. */
function paintDelegation(value, enabled) {
  clearTimeout(delegationTimer);
  delegationTimer = null;
  const feed = enabled && value && typeof value === "object" ? value : null;
  const running = feed?.running && typeof feed.running === "object" ? feed.running : null;
  const notice = feed?.notice && typeof feed.notice === "object" ? feed.notice : null;
  const runningText = running ? delegationText(running).trim() : "";
  let noticeText = "",
    left = 0;
  if (notice && NOTICE_STATES.has(notice.state)) {
    const at = Number.isFinite(notice.at) ? notice.at : Date.now();
    left = at + DELEGATION_MS - Date.now();
    if (left > 0) noticeText = delegationText(notice).trim();
  }
  // The running row keeps its line first; the notice follows it while its own window is open.
  const text = [runningText, noticeText].filter(Boolean).join("\n");
  // data-notice keeps the running hook first, because the existing row styles read it; a terminal
  // notice only owns the attribute once nothing is running any more.
  const state = runningText ? "running" : noticeText ? notice.state : "";
  const out = $("delegation");
  delegationShown = Boolean(text);
  if (out.textContent !== text) out.textContent = text;
  if (out.dataset.notice !== state) out.dataset.notice = state;
  out.hidden = !text;
  // The 8s window belongs to the notice's own at: when it elapses this same paint runs again with
  // the very same feed, so only the notice line disappears (the running line, the task row above it
  // and the bubble switch stay exactly as they were) while a still-running row keeps the bubble up.
  if (noticeText) delegationTimer = setTimeout(() => paintDelegation(value, enabled), left);
  syncBubble();
}
function paintBubble(task, enabled, delegation) {
  const text = words === en ? task.textEn || task.text : task.text;
  const left = task.at + BUBBLE_MS - Date.now();
  clearTimeout(bubbleTimer);
  bubbleTimer = null;
  bubbleShown = Boolean(enabled && text && Number.isFinite(left) && left > 0);
  if (bubbleShown) {
    let lead = words[task.state];
    if (task.state === "running") lead = ["started", "title"].includes(task.kind) ? words.started : words.working;
    if (task.state === "idle") lead = words.aborted;
    if ($("bubbleLead").textContent !== lead) $("bubbleLead").textContent = lead || "";
    if ($("bubbleText").textContent !== text) $("bubbleText").textContent = text;
    bubbleTimer = setTimeout(() => { bubbleShown = false; syncBubble(); }, left);
  }
  // The task row is hidden, not deleted, once its own TTL is over: a delegation row that outlives it
  // then keeps the shared bubble open without leaving stale task text behind.
  $("bubbleLead").hidden = !bubbleShown;
  $("bubbleText").hidden = !bubbleShown;
  paintDelegation(delegation, enabled);
  syncBubble();
}
async function render(s) {
  const p = s.pets.find((x) => x.id === s.active);
  if (!p) return;
  // The grid is reconciled, never rebuilt: an unchanged poll leaves buttons, thumbnails, animation
  // and focus exactly where they are.
  paintGrid(s.pets);
  if (!choosing) setActive(s.active);
  // A poll never overwrites a size the user is dragging or a write that is still in flight.
  if (Number.isFinite(s.size)) {
    sizeCommitted = clampSize(s.size);
    if (!sizeWriting && !sizeTouching) applySize(sizeCommitted);
  }
  if (s.openRequest > openRequest) {
    openRequest = s.openRequest;
    if ($("book").hidden) book(true);
  }
  $("connection").hidden = true;
  const status = s.defaultStatus === "loading" ? words.defaultLoading : s.defaultStatus === "unavailable" ? words.defaultUnavailable : "";
  if ($("defaultStatus").textContent !== status) $("defaultStatus").textContent = status;
  $("defaultStatus").hidden = !status;
  $("bubbles").checked = s.bubbles;
  if (s.task.state !== activeState) {
    const next = Object.hasOwn(rows, s.task.state) ? s.task.state : "idle";
    // Settling back into the idle loop is the one transition whose painted box has to be re-measured;
    // a working pose changes frames far too often to be a geometry event of its own.
    if (next === "idle" && activeState !== "idle") scheduleFit();
    activeState = next;
    frame = 0;
    // A task/idle transition never replays a gesture: only a real pointer entrance or a new travel
    // segment starts one, and it always runs its three passes to the end.
  }
  $("stage").dataset.state = activeState;
  const newTask = s.navigation?.newTask === true;
  const settings = s.navigation?.settings === true;
  if (newTask !== navigation.newTask || settings !== navigation.settings) {
    navigation = {newTask, settings};
    renderShortcut();
  }
  if (Array.isArray(s.sessionCards)) {
    // Cards mode: the session stack owns #bubble. Old task/delegation rows are cleared and hidden
    // so they never land under the cards as a third line; an empty array hides the stack and never
    // revives a closed card through the legacy task row.
    cardsMode = true;
    clearTimeout(bubbleTimer);
    bubbleTimer = null;
    clearTimeout(delegationTimer);
    delegationTimer = null;
    bubbleShown = false;
    delegationShown = false;
    $("bubbleLead").hidden = true;
    $("bubbleText").hidden = true;
    $("delegation").hidden = true;
    sessionCards?.update({
      cards: s.sessionCards,
      actions: s.sessionActions || {},
      bubbles: s.bubbles !== false,
    });
  } else {
    if (cardsMode) {
      cardsMode = false;
      sessionCards?.update({ cards: null });
    }
    paintBubble(s.task, s.bubbles, s.delegation);
  }
  const j = s.job;
  if (j?.status === "decode") {
    busy(true);
    jobToken = j.token;
    const src = await call("pet.preview", { token: j.token });
    const image = new Image();
    image.src = src;
    let valid = false;
    try {
      await image.decode();
      valid = image.naturalWidth > 0 && image.naturalHeight > 0;
    } catch {
      /* Reject before committing the selection. */
    }
    await call("pet.finish", { token: j.token, valid });
  } else if (j?.status === "working") busy(true);
  else if (j && (jobToken === j.token || $("add").disabled)) {
    busy(false);
    jobToken = "";
    message(
      j.status === "done"
        ? `${words.done} ${s.pets.find((p) => p.id === j.id)?.name || ""}`
        : j.message,
      j.status === "error",
    );
  }
  const key = `${p.id}:${p.revision}`;
  if (key !== sheetKey) {
    const atlas = $("atlas");
    const built = p.id === "sprout";
    if (!built) {
      const img = await call("pet.image", { id: p.id });
      const image = new Image();
      image.src = img;
      // Keep the old image and mask paired until decoding succeeds. A failed switch leaves both intact.
      await image.decode();
      atlasRows = image.naturalHeight / 208;
      window.ModelHit.setAtlas(image);
      atlas.style.backgroundSize = `800% ${100 * atlasRows}%`;
      atlas.style.backgroundPosition = "0% 0%";
      atlas.style.backgroundImage = `url("${img}")`;
    } else {
      atlas.style.backgroundImage = "none";
      window.ModelHit.clearAtlas();
    }
    $("moss").style.display = built ? "" : "none";
    atlas.hidden = built;
    sheetKey = key;
    frame = 0;
    // A new sheet, or a switch back to the builtin drawing, is a new painted outline.
    scheduleFit();
  }
}
/* Sample actual window movement during a drag for animation only. Vertical-only travel keeps
   the last horizontal direction. A 360ms quiet gap or reversal starts a fresh three passes.
   Once released, a late native position update must not replace a new hover clip. */
const RUN = { right: 1, left: 2, frames: 8 };
const MOVE_SAMPLE_MS = 100;
const MOVE_SETTLE_MS = 360;
const motion = { x: 0, y: 0, dir: "right", armed: "", until: 0 };
function sampleMotion() {
  if (!drag?.moved) return;
  const x = Number(window.screenX) || 0;
  const y = Number(window.screenY) || 0;
  const dx = x - motion.x;
  const dy = y - motion.y;
  motion.x = x;
  motion.y = y;
  if (!dx && !dy) return;
  const now = Date.now();
  // The quiet gap closes the previous segment, so a later same-direction move is a new segment and
  // gets its own three passes instead of silently continuing the frames of the finished one.
  if (now > motion.until) motion.armed = "";
  if (dx) motion.dir = dx > 0 ? "right" : "left";
  motion.until = now + MOVE_SETTLE_MS;
  // Continuous travel in one direction triggers exactly one clip; only a reversal (or a new
  // segment) starts another set of three passes, and that one always begins at its own frame 0.
  if (motion.armed === motion.dir) return;
  motion.armed = motion.dir;
  clipStart("run", motion.dir);
}
const motionTimer = setInterval(sampleMotion, MOVE_SAMPLE_MS);
function paintAtlasFrame(row, col) {
  const atlas = $("atlas");
  // The mask frame and the background position are written together, and only while this element is
  // the one on screen, so a hit test never reads a mask for a frame that is not painted.
  if (atlas.hidden) return;
  window.ModelHit?.setFrame(row, col);
  atlas.style.backgroundPosition = `${(col * 100) / 7}% ${(row * 100) / (atlasRows - 1)}%`;
}
const anim = setInterval(() => {
  if (document.hidden) return;
  const still = reduce.matches;
  // Keep the gesture interruptible while its final frame is still visible.
  if (still || (gesture && gesture.tick >= gesture.total)) clipStop();
  const [baseRow, baseFrames] = rows[activeState];
  let row = baseRow,
    count = baseFrames,
    col;
  if (gesture) {
    if (gesture.kind === "run") {
      row = RUN[gesture.dir];
      count = RUN.frames;
    } else {
      row = JUMP.row;
      count = JUMP.frames;
    }
    // The gesture has its own cursor: the clip starts at frame 0 on every trigger and walks
    // 0..count-1 once per pass, so a pass can never begin mid-clip.
    col = gesture.tick % count;
    gesture.tick += 1;
  } else col = still ? 0 : frame++ % count;
  paintAtlasFrame(row, col);
}, 145);
async function poll() {
  try {
    if (!attached) {
      const info = await call("pet.attach", { visible: document.visibilityState === "visible" });
      openRequest = info.openRequest;
      attached = true;
      if (info.openBook) book(true);
    }
    await render(await call("pet.state"));
  } catch {
    $("connection").textContent = words.offline;
    $("connection").hidden = false;
  } finally {
    if (!stopped) timer = setTimeout(poll, 450);
  }
}
/* A minimized or hidden window keeps polling from a throttled timer, so the plugin cannot tell it
   apart from a running pet by heartbeats alone. Visibility edges are reported instead, so a pet
   nobody can see stops counting as one and the next request may ask the host to restore it. */
function reportVisibility() {
  try {
    void call("pet.visible", { visible: document.visibilityState === "visible" }).catch(() => {});
  } catch {
    /* No bridge: nothing to report. */
  }
}
document.addEventListener("visibilitychange", reportVisibility);
locale(navigator.language);
call("app.getAppearance")
  .then((a) => locale(a?.locale))
  .catch(() => {});
window.pluginBridge.on?.("appearance:changed", (a) => locale(a?.locale));
window.addEventListener(
  "pagehide",
  () => {
    stopped = true;
    detach();
    clearTimeout(timer);
    clearTimeout(bubbleTimer);
    clearTimeout(delegationTimer);
    clearTimeout(hintTimer);
    clearInterval(anim);
    clearInterval(motionTimer);
    clipStop();
    dragCancel();
    sessionCards?.dispose?.();
    window.PetGallery?.stop();
  },
  { once: true },
);
/* The host's settings write also moves and resizes this window, so it is only used while PetFit is
   not the one owning the geometry.
   PetFit answers that question inside its own DOMContentLoaded init, and widget-fit.js registers
   that listener before this file runs, so ownership is only honest once DOMContentLoaded has fired:
   a DOMContentLoaded listener added here is queued behind the fitter's. Reading PetFit before that
   point would always answer "not enabled" and hand a fitting window to the legacy settings move. */
function startGeometry() {
  if (petFitOwns()) scheduleFit();
  else window.petWindow?.settings(!$("book").hidden);
}
// A script that arrives after the document is parsed sees PetFit's synchronous init instead.
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startGeometry, { once: true });
else startGeometry();
void poll();

if (window.petWindow) {
  const regions = ["figure", "rail", "bar", "bubble", "hint", "menu", "book"].map($);
  let frame = 0;
  let previous = "";
  /* One reflow per frame for every geometry event: a native resize, a PetFit pan of the window, a
     region appearing or the pet changing size all merge into the same animation frame, so the
     native shape is written once. Menu placement is independent of the animated shape. */
  function updateHitShape() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const visible = regions.flatMap(node => {
        if (node.hidden || (!$("book").hidden && node.id !== "book")) return [];
        // Moss animates outside the figure box, so both the shape and the drag clamp use figureBox().
        const { x, y, width, height } =
          node.id === "figure" ? figureBox() : node.getBoundingClientRect();
        return [[x, y, width, height]];
      });
      const current = JSON.stringify(visible);
      if (current === previous) return;
      previous = current;
      window.petWindow.shape(visible);
    });
  }
  const resize = new ResizeObserver(updateHitShape);
  const mutation = new MutationObserver(updateHitShape);
  for (const node of [...regions, $("stage"), $("atlas")]) {
    resize.observe(node);
    mutation.observe(node, { attributes: true, attributeFilter: ["hidden", "style", "inert"] });
  }
  // The native resize and PetFit's own pan are the same geometry event: one handler, one frame.
  window.addEventListener("resize", updateHitShape);
  window.addEventListener("pet-fit:pan", updateHitShape);
  window.addEventListener("pagehide", () => {
    resize.disconnect();
    mutation.disconnect();
    cancelAnimationFrame(frame);
  }, { once: true });
  updateHitShape();
}
