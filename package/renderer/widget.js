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
function locale(value) {
  words = /^zh/i.test(value || navigator.language) ? zh : en;
  document.documentElement.lang = words === zh ? "zh-CN" : "en";
  document
    .querySelectorAll("[data-key]")
    .forEach((e) => (e.textContent = words[e.dataset.key]));
  $("miniSettings").title = words.settings;
  $("miniSettings").setAttribute("aria-label", words.settings);
  $("hide").title = words.hideButton;
  $("hide").setAttribute("aria-label", words.hideButton);
  $("menu").setAttribute("aria-label", words.actions);
  $("rail").title = words.drag;
  $("figure").setAttribute("aria-label", words.pet);
  $("petGrid").setAttribute("aria-label", words.pets);
  // Source fallbacks are localized text, so card copy is repainted after a language switch.
  if (lastPets) paintGrid(lastPets);
}

/* One pointer gesture on the pet covers both entries: a sub-6px click opens the book, while travel
   of 6 CSS px or more moves the real window with window.moveTo. The threshold locks until release,
   so dragging out and back is never a click, and right-click never drives the move. */
const DRAG_PX = 6;
let drag = null;
function dragCancel() {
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
function dragApply(event) {
  const x = Math.round(drag.wx + (event.screenX - drag.sx));
  const y = Math.round(drag.wy + (event.screenY - drag.sy));
  try {
    window.moveTo(x, y);
  } catch {
    /* Without window.moveTo the gesture stays inert; no movement is claimed. */
  }
}
$("figure").addEventListener("pointerdown", (event) => {
  // Only the left button of a single primary pointer starts a click-or-drag gesture, and a live
  // gesture is never replaced by a second pointer going down.
  if (drag || !event.isPrimary || event.button !== 0) return;
  drag = {
    id: event.pointerId,
    sx: event.screenX,
    sy: event.screenY,
    wx: Number(window.screenX) || 0,
    wy: Number(window.screenY) || 0,
    moved: false,
  };
  try {
    $("figure").setPointerCapture(event.pointerId);
  } catch {
    dragCancel();
  }
});
$("figure").addEventListener("pointermove", (event) => {
  if (!drag || event.pointerId !== drag.id) return;
  if (!drag.moved) {
    if (Math.hypot(event.screenX - drag.sx, event.screenY - drag.sy) < DRAG_PX) return;
    drag.moved = true;
  }
  dragApply(event);
});
$("figure").addEventListener("pointerup", (event) => {
  if (!drag || event.pointerId !== drag.id) return;
  // The last delivered position counts: a release that has already travelled past the 6px
  // threshold is a drag even if no pointermove reported it, so it moves the window once (same
  // threshold and the same dragApply as pointermove) instead of opening the book.
  if (!drag.moved && Math.hypot(event.screenX - drag.sx, event.screenY - drag.sy) >= DRAG_PX) {
    drag.moved = true;
    dragApply(event);
  }
  const open = !drag.moved && dragHit(event) && $("book").hidden;
  dragCancel();
  if (open) book(true);
});
// A cancel/lost capture only ends the gesture of the pointer that owns it; another pointer's
// cancel must not drop the live drag.
$("figure").addEventListener("pointercancel", (event) => {
  if (drag && event.pointerId === drag.id) dragCancel();
});
$("figure").addEventListener("lostpointercapture", (event) => {
  if (drag && event.pointerId === drag.id) dragCancel();
});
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
  const rect = menuAnchor?.getBoundingClientRect?.();
  const gap = 6;
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const maxX = Math.max(gap, window.innerWidth - width - gap);
  const maxY = Math.max(gap, window.innerHeight - height - gap);
  const x = rect ? rect.left : (window.innerWidth - width) / 2;
  const y = rect ? rect.bottom + 4 : (window.innerHeight - height) / 2;
  menu.style.left = `${Math.round(Math.min(Math.max(x, gap), maxX))}px`;
  menu.style.top = `${Math.round(Math.min(Math.max(y, gap), maxY))}px`;
}
function menuOpen(anchor) {
  dragCancel();
  menuAnchor = anchor || $("petDock");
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
let hiding = false;
async function hidePanel() {
  // ui.closePanel is the confirmed host channel; a second click while it is in flight is ignored.
  if (hiding) return;
  hiding = true;
  menuClose(false);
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
$("petDock").addEventListener("contextmenu", (event) => {
  // The host listens on window in the bubble phase and ignores defaultPrevented, so the pet's own
  // right-click must stop propagation as well as cancel the default.
  event.preventDefault();
  event.stopPropagation();
  menuOpen(anchorOf(event));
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
  menuOpen(anchorOf(event));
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
$("menuSettings").onclick = () => book(true);
$("menuHide").onclick = () => void hidePanel();
$("miniSettings").onclick = () => book(true);
$("hide").onclick = () => void hidePanel();
$("close").onclick = () => book(false);
/* Pointer gestures: a real hover entrance and each travel direction play one fixed clip exactly
   three times on the same 145ms ticker (jump row 4 x 5 frames, run row 1 right / row 2 left x 8).
   The gesture owns its own cursor, so the base task/idle counter is never shared, a trigger always
   rewinds to frame 0, and a finished clip hands the pose straight back to the live task state. */
const PASSES = 3;
let gesture = null;
function clipStop() {
  if (!gesture) return;
  gesture = null;
  $("stage").classList.remove("jump", "walk", "walk-left");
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
}
function hoverStart() {
  // Drag outranks hover: a live run clip (or a motion segment that is still settling) keeps its own
  // three passes, so only a genuine new entrance with nothing travelling restarts the hop.
  if (drag || (gesture && gesture.kind === "run")) return;
  if (Date.now() <= motion.until) return;
  clipStart("jump");
}
// One real entrance is one trigger: dwell time is irrelevant, and leaving does not truncate a clip.
$("petDock").addEventListener("pointerenter", () => hoverStart());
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
  delegationShown = false;
// Both rows share one bubble container, so it stays open while either row has something to say.
function syncBubble() {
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
    activeState = Object.hasOwn(rows, s.task.state) ? s.task.state : "idle";
    frame = 0;
    // A task/idle transition never replays a gesture: only a real pointer entrance or a new travel
    // segment starts one, and it always runs its three passes to the end.
  }
  $("stage").dataset.state = activeState;
  paintBubble(s.task, s.bubbles, s.delegation);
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
      await image.decode();
      atlasRows = image.naturalHeight / 208;
      atlas.style.backgroundSize = `800% ${100 * atlasRows}%`;
      atlas.style.backgroundImage = `url("${img}")`;
    } else atlas.style.backgroundImage = "none";
    $("moss").style.display = built ? "" : "none";
    atlas.hidden = built;
    sheetKey = key;
    frame = 0;
  }
}
/* Window movement: the rail drags natively and the pet drag calls window.moveTo, so this samples
   screenX/screenY for both. Any 1px+ displacement plays the run clip of the travel direction;
   vertical-only travel keeps the last horizontal direction. One direction is triggered once per
   motion segment (a 360ms quiet gap opens the next one), a reversal starts a fresh three passes,
   and stopping never truncates a clip that is already running. */
const RUN = { right: 1, left: 2, frames: 8 };
const MOVE_SAMPLE_MS = 100;
const MOVE_SETTLE_MS = 360;
const motion = { x: null, y: null, dir: "right", armed: "", until: 0 };
/* ---- Edge docking: the pet is flush with the display edge the window has reached ------------- */
/* The window itself is what travels, so screenX/screenY (sampled by sampleMotion below) are compared
   with the current display's work area. screen.availLeft/availTop are CSS px and can legitimately be
   negative (a monitor left of / above the primary one) or 0, so every field is checked with
   Number.isFinite instead of a truthiness fallback, and an unusable work area (missing, zero or
   negative size) leaves the normal layout alone instead of snapping on a guess. Each edge is
   one-sided against the work-area end with a 1 CSS px tolerance, and the window must still overlap
   that work area, so a stale screen record or a move to another monitor never snaps the pet onto an
   edge the window is nowhere near. A host that lets the window travel a little past the edge is
   compensated by a shift that stays 0 at the edge, so the #figure box keeps sitting on the usable
   canvas instead of being pushed off-screen. Nothing here moves or clamps the window itself. */
const EDGE_PX = 1;
let edgeX = "",
  edgeY = "",
  edgeShiftX = 0,
  edgeShiftY = 0;
const edgeShift = (value, limit) => Math.min(Math.max(value, 0), limit);
const NO_EDGE = { x: "", y: "", sx: 0, sy: 0 };
function edgeOf() {
  const scr = window.screen;
  const availLeft = Number(scr?.availLeft);
  const availTop = Number(scr?.availTop);
  const availWidth = Number(scr?.availWidth);
  const availHeight = Number(scr?.availHeight);
  const width = Number(window.innerWidth);
  const height = Number(window.innerHeight);
  if (![availLeft, availTop, availWidth, availHeight, width, height].every(Number.isFinite)) {
    return NO_EDGE;
  }
  if (!(availWidth > 0) || !(availHeight > 0) || !(width > 0) || !(height > 0)) return NO_EDGE;
  const left = Number(window.screenX) || 0;
  const top = Number(window.screenY) || 0;
  const right = left + width;
  const bottom = top + height;
  const workRight = availLeft + availWidth;
  // Reached the end AND still overlapping the work area on that axis: both halves are needed, so a
  // position on another display is never read as this display's edge.
  const atLeft = left <= availLeft + EDGE_PX && right > availLeft;
  const atRight = !atLeft && right >= workRight - EDGE_PX && left < workRight;
  const atTop = top <= availTop + EDGE_PX && bottom > availTop;
  return {
    x: atLeft ? "left" : atRight ? "right" : "",
    y: atTop ? "top" : "",
    sx: atLeft ? edgeShift(availLeft - left, width) : atRight ? edgeShift(right - workRight, width) : 0,
    sy: atTop ? edgeShift(availTop - top, height) : 0,
  };
}
function syncEdge() {
  const next = edgeOf();
  const stage = $("stage");
  if (next.x !== edgeX) {
    edgeX = next.x;
    if (next.x) stage.dataset.edgeX = next.x;
    else delete stage.dataset.edgeX;
  }
  if (next.y !== edgeY) {
    edgeY = next.y;
    if (next.y) stage.dataset.edgeY = next.y;
    else delete stage.dataset.edgeY;
  }
  // Only written when it changes, so an unchanged edge is not a style recalculation every 100ms.
  if (next.sx !== edgeShiftX) {
    edgeShiftX = next.sx;
    stage.style.setProperty("--edge-x-shift", `${next.sx}px`);
  }
  if (next.sy !== edgeShiftY) {
    edgeShiftY = next.sy;
    stage.style.setProperty("--edge-y-shift", `${next.sy}px`);
  }
}
function sampleMotion() {
  // The same 100ms sample drives the edge layout: screenX/screenY are the only host-free truth for
  // where this window sits on its display, and the check is pure arithmetic (no layout read).
  syncEdge();
  const x = Number(window.screenX) || 0;
  const y = Number(window.screenY) || 0;
  if (motion.x === null) {
    motion.x = x;
    motion.y = y;
    return;
  }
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
// The first sample also runs at load, so a panel that is already docked never shows one normal frame.
syncEdge();
const motionTimer = setInterval(sampleMotion, MOVE_SAMPLE_MS);
const anim = setInterval(() => {
  if (document.hidden) return;
  const still = reduce.matches;
  // Reduced motion cancels the running gesture at once; nothing is replayed when it is restored.
  if (still) clipStop();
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
    // Exactly PASSES passes: the tick after the last frame drops the gesture, so the next tick draws
    // the current task/idle pose again and a same-direction continuation cannot reset or restart it.
    if (gesture.tick >= gesture.total) clipStop();
  } else col = still ? 0 : frame++ % count;
  const atlas = $("atlas");
  if (atlas.hidden) return;
  atlas.style.backgroundPosition =
    `${(col * 100) / 7}% ${(row * 100) / (atlasRows - 1)}%`;
}, 145);
async function poll() {
  try {
    if (!attached) {
      const info = await call("pet.attach");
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
locale(navigator.language);
call("app.getAppearance")
  .then((a) => locale(a?.locale))
  .catch(() => {});
window.pluginBridge.on?.("appearance:changed", (a) => locale(a?.locale));
window.addEventListener(
  "pagehide",
  () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(bubbleTimer);
    clearTimeout(delegationTimer);
    clearTimeout(hintTimer);
    clearInterval(anim);
    clearInterval(motionTimer);
    clipStop();
    dragCancel();
    window.PetGallery?.stop();
  },
  { once: true },
);
void poll();
