"use strict";
const $ = (id) => document.getElementById(id);
const call = (channel, payload) => window.pluginBridge.invoke(channel, payload);
const copy = {
  en: {
    book: "Pet book",
    close: "Close",
    active: "Your pet",
    bubbles: "Task bubbles",
    source: "Pet website",
    code: "Pet code, link or install command",
    add: "Import pet",
    zip: "Or choose a ZIP (up to 8 MiB)",
    busy: "Importing…",
    done: "Imported and selected:",
    offline: "Pet host disconnected",
    idle: "Resting",
    running: "Working",
    waiting: "Waiting",
    review: "Ready",
    failed: "Trouble",
    size: "Choose a ZIP no larger than 8 MiB.",
    drag: "Drag to move",
  },
  "zh-CN": {
    book: "宠物册",
    close: "收起",
    active: "当前宠物",
    bubbles: "显示任务气泡",
    source: "宠物来源",
    code: "宠物代码、详情链接或安装命令",
    add: "导入宠物",
    zip: "或选择 ZIP 文件（最大 8 MiB）",
    busy: "正在导入…",
    done: "已导入并切换：",
    offline: "宠物暂未连上宿主",
    idle: "歇一会儿",
    running: "忙着呢",
    waiting: "等你一下",
    review: "有结果了",
    failed: "遇到问题",
    size: "请选择不超过 8 MiB 的 ZIP 文件。",
    drag: "按住拖动",
  },
};
const en = copy.en,
  zh = copy["zh-CN"];
let words = en,
  signature = "",
  sheetKey = "",
  jobToken = "",
  activeState = "idle",
  frame = 0,
  atlasRows = 9,
  stopped = false,
  timer;
const rows = {
  idle: [0, 6],
  running: [7, 6],
  waiting: [6, 6],
  review: [8, 6],
  failed: [5, 8],
};
function locale(value) {
  words = /^zh/i.test(value || navigator.language) ? zh : en;
  document.documentElement.lang = words === zh ? "zh-CN" : "en";
  document
    .querySelectorAll("[data-key]")
    .forEach((e) => (e.textContent = words[e.dataset.key]));
  $("open").title = words.book;
  $("grip").title = words.drag;
}
function book(open) {
  $("book").hidden = !open;
  $("stage").inert = open;
  $("open").setAttribute("aria-expanded", String(open));
  $(open ? "pets" : "open").focus();
}
$("open").onclick = () => book(true);
$("close").onclick = () => book(false);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("book").hidden) book(false);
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
$("pets").onchange = () =>
  call("pet.choose", { id: $("pets").value }).catch((e) =>
    message(e.message, true),
  );
$("bubbles").onchange = () =>
  call("pet.bubbles", { enabled: $("bubbles").checked }).catch((e) =>
    message(e.message, true),
  );
async function render(s) {
  const p = s.pets.find((x) => x.id === s.active);
  if (!p) return;
  const sig = JSON.stringify(s.pets);
  if (sig !== signature) {
    $("pets").replaceChildren(...s.pets.map((p) => new Option(p.name, p.id)));
    signature = sig;
  }
  $("pets").value = p.id;
  $("name").textContent = p.name;
  $("bubbles").checked = s.bubbles;
  if (s.task.state !== activeState) {
    activeState = Object.hasOwn(rows, s.task.state) ? s.task.state : "idle";
    frame = 0;
  }
  $("stage").dataset.state = activeState;
  $("pose").textContent = words[activeState];
  const text = words === en ? s.task.textEn || s.task.text : s.task.text;
  const visible =
    s.bubbles &&
    text &&
    (Date.now() - s.task.at < 14000 || activeState === "waiting");
  if ($("bubble").textContent !== text) $("bubble").textContent = text || "";
  $("bubble").hidden = !visible;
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
const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
const anim = setInterval(() => {
  if ($("atlas").hidden || document.hidden) return;
  const [row, n] = rows[activeState];
  const col = reduce.matches ? 0 : frame++ % n;
  $("atlas").style.backgroundPosition =
    `${(col * 100) / 7}% ${(row * 100) / (atlasRows - 1)}%`;
}, 145);
async function poll() {
  try {
    await render(await call("pet.state"));
  } catch (e) {
    $("pose").textContent = words.offline;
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
    clearInterval(anim);
  },
  { once: true },
);
void poll();
