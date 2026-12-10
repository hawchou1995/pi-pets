"use strict";
/* Preferences own the confirmed snapshot. PetStudio shares its write lock and never attaches
   to, resizes, or reads task state from the floating widget. */
(() => {
  const SIZE_MIN = 60;
  const SIZE_MAX = 150;
  const SIZE_DEFAULT = 100;
  const copy = {
    en: {
      title: "Pet Settings",
      legend: "Pet settings",
      lead: "Pick the pet, its size, and whether task bubbles appear.",
      petLabel: "Pet",
      sizeLabel: "Size",
      reset: "Reset to 100%",
      bubbles: "Show task bubbles",
      saving: "Saving…",
      saved: "Saved.",
      loadFailed: "Could not read the pet settings.",
      saveFailed: "Could not save. The previous value is back.",
      badSize: "Size must stay between 60 and 150.",
      srcBuiltin: "Built-in",
      srcPetdex: "Petdex",
      srcCodex: "Codex Pets",
      srcZip: "Local ZIP",
      srcUnknown: "Imported",
    },
    "zh-CN": {
      title: "宠物设置",
      legend: "宠物设置项",
      lead: "选择宠物、大小，以及是否显示任务气泡。",
      petLabel: "宠物",
      sizeLabel: "大小",
      reset: "重置为 100%",
      bubbles: "显示任务气泡",
      saving: "正在保存…",
      saved: "已保存。",
      loadFailed: "未能读取宠物设置。",
      saveFailed: "保存失败，已恢复原来的值。",
      badSize: "大小需在 60 到 150 之间。",
      srcBuiltin: "内置",
      srcPetdex: "Petdex",
      srcCodex: "Codex Pets",
      srcZip: "本地 ZIP",
      srcUnknown: "已导入",
    },
  };
  const bridge = window.pluginBridge;
  const byId = (id) => document.getElementById(id);
  const fields = byId("fields");
  const form = byId("settings");
  const heading = byId("heading");
  const size = byId("petSize");
  const sizeValue = byId("sizeValue");
  const reset = byId("resetSize");
  const bubbles = byId("bubbles");
  const status = byId("status");
  let words = copy["zh-CN"];
  let state = null;
  // Bumped on every state the page accepts, so a read that started earlier can tell it went stale.
  let epoch = 0;
  let writing = false;
  let importing = false;
  let studio;
  let statusKind = null;
  let statusError = null;

  function invoke(channel, payload) {
    return bridge.invoke(channel, payload);
  }

  function sourceLabel(source) {
    if (source === "builtin") return words.srcBuiltin;
    if (source === "petdex") return words.srcPetdex;
    if (source === "codex") return words.srcCodex;
    if (source === "zip") return words.srcZip;
    return words.srcUnknown;
  }

  function valid(value) {
    if (!value || typeof value !== "object") return false;
    if (typeof value.active !== "string" && value.active !== null) return false;
    if (!Number.isInteger(value.size) || value.size < SIZE_MIN || value.size > SIZE_MAX) return false;
    if (typeof value.bubbles !== "boolean") return false;
    if (!Array.isArray(value.pets)) return false;
    return value.pets.every(
      (pet) => pet && typeof pet.id === "string" && pet.id && typeof pet.name === "string",
    );
  }

  function renderStatus() {
    if (!statusKind) {
      status.textContent = "";
      status.dataset.state = "idle";
      return;
    }
    const base =
      statusKind === "saving"
        ? words.saving
        : statusKind === "saved"
          ? words.saved
          : statusKind === "loadFailed"
            ? words.loadFailed
            : statusKind === "badSize"
              ? words.badSize
              : words.saveFailed;
    // Backend messages are short diagnostics; the wording above stays ours and localized.
    const detail =
      statusError && statusKind !== "saving"
        ? String(statusError.message || statusError)
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 160)
        : "";
    status.textContent = detail ? `${base} ${detail}` : base;
    status.dataset.state = statusKind === "saving" ? "busy" : statusKind === "saved" ? "saved" : "error";
  }

  function setStatus(kind, error) {
    statusKind = kind || null;
    statusError = kind ? error || null : null;
    byId("retrySettings").hidden = kind !== "loadFailed" || !bridge;
    renderStatus();
  }

  function paint() {
    if (!state) return;
    size.value = String(state.size);
    sizeValue.textContent = `${state.size}%`;
    bubbles.checked = state.bubbles === true;
    syncControls();
  }

  function syncControls() {
    fields.disabled = !state || writing || importing;
    studio?.update(state, fields.disabled);
  }

  async function refresh(afterImport = false) {
    if (writing || (importing && !afterImport) || !bridge) return false;
    const seen = ++epoch;
    try {
      const snapshot = await invoke("pet.settings");
      if (seen !== epoch) return false;
      if (!valid(snapshot)) throw Error("Invalid settings payload");
      // A focus refresh must not reset a slider that the user is still dragging.
      const draft = !afterImport && state && size.value !== String(state.size) ? size.value : null;
      state = snapshot;
      paint();
      if (draft !== null) {
        size.value = draft;
        sizeValue.textContent = draft + "%";
      }
      if (statusKind === "loadFailed") setStatus(null);
      return true;
    } catch (error) {
      if (seen === epoch) setStatus("loadFailed", error);
      return false;
    }
  }

  async function guard(task) {
    if (!state || writing || importing) return false;
    writing = true;
    // Locked while a write is in flight, so a fast second edit cannot be dropped or painted over.
    epoch++;
    syncControls();
    setStatus("saving");
    try {
      const patch = await task();
      if (state && patch && typeof patch === "object") {
        state = { ...state, ...patch };
        epoch++;
      }
      paint();
      setStatus("saved");
      return true;
    } catch (error) {
      // paint() restores the last confirmed value, so the form never keeps an unsaved edit.
      paint();
      setStatus("saveFailed", error);
      return false;
    } finally {
      writing = false;
      syncControls();
    }
  }

  function choosePet(id) {
    if (!state) return Promise.resolve(false);
    if (!state.pets.some((pet) => pet.id === id) || id === state.active) return Promise.resolve(false);
    return guard(async () => {
      await invoke("pet.choose", { id });
      return { active: id };
    });
  }

  // The red cross on a card asks here only after its own confirmation: the page never deletes from
  // a stray click. Moss is refused on both sides, and a removal is a guarded write like any other,
  // so a busy page cannot drop a second edit and the confirmed snapshot replaces the stale one.
  function removePet(id) {
    if (!state || typeof id !== "string" || !id || id === "sprout") return Promise.resolve(false);
    if (!state.pets.some((pet) => pet.id === id)) return Promise.resolve(false);
    return guard(async () => {
      const snapshot = await invoke("pet.remove", { id });
      if (!valid(snapshot)) throw Error("Invalid settings payload");
      return snapshot;
    });
  }

  function saveSize(percent) {
    const value = percent === undefined ? Number(size.value) : percent;
    if (!Number.isInteger(value) || value < SIZE_MIN || value > SIZE_MAX) {
      if (state) {
        size.value = String(state.size);
        sizeValue.textContent = `${state.size}%`;
      }
      setStatus("badSize");
      return Promise.resolve(false);
    }
    if (!state || value === state.size) return Promise.resolve(false);
    return guard(async () => {
      await invoke("pet.size", { percent: value });
      return { size: value };
    });
  }

  function saveBubbles() {
    if (!state) return Promise.resolve(false);
    const enabled = bubbles.checked === true;
    if (enabled === state.bubbles) return Promise.resolve(false);
    return guard(async () => {
      await invoke("pet.bubbles", { enabled });
      return { bubbles: enabled };
    });
  }

  function commit(kind) {
    if (!state || writing) return Promise.resolve(false);
    if (kind === "size") return saveSize();
    return saveBubbles();
  }

  function setLocale(value) {
    words = /^zh/i.test(String(value || navigator.language || "")) ? copy["zh-CN"] : copy.en;
    const lang = words === copy["zh-CN"] ? "zh-CN" : "en";
    document.documentElement.lang = lang;
    // One title per locale: Chinese shows 宠物设置, English shows Pet Settings, never both.
    document.title = words.title;
    if (heading) {
      heading.lang = lang;
      heading.textContent = words.title;
    }
    for (const node of document.querySelectorAll("[data-copy]")) {
      const text = words[node.getAttribute("data-copy")];
      if (typeof text === "string") node.textContent = text;
    }
    renderStatus();
    studio?.localize();
  }

  // The host only reports a theme when it has one; otherwise the stylesheet follows the OS.
  function setTheme(value) {
    if (value === "light" || value === "dark") document.documentElement.dataset.theme = value;
    else delete document.documentElement.dataset.theme;
  }

  function wire() {
    form.addEventListener("submit", (event) => event.preventDefault());
    // The slider label follows the thumb instantly; only the settled value is written.
    size.addEventListener("input", () => {
      sizeValue.textContent = `${Number(size.value) || SIZE_DEFAULT}%`;
    });
    size.addEventListener("change", () => void commit("size"));
    reset.addEventListener("click", () => {
      size.value = String(SIZE_DEFAULT);
      sizeValue.textContent = `${SIZE_DEFAULT}%`;
      void saveSize(SIZE_DEFAULT);
    });
    bubbles.addEventListener("change", () => void commit("bubbles"));
    // Coming back to the view (sidebar switch, window focus) re-reads the shared library, so an
    // import done in the pet window shows up here.
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) void refresh();
    });
    window.addEventListener("focus", () => void refresh());
  }

  function boot() {
    studio = window.PetStudio.mount({
      invoke, sourceLabel, choosePet, removePet,
      beginImport() {
        if (!state || writing || importing) return false;
        importing = true;
        epoch++;
        setStatus(null);
        syncControls();
        return true;
      },
      endImport() { importing = false; syncControls(); },
      reloadLibrary: () => refresh(true),
    });
    byId("retrySettings").onclick = () => void refresh();
    syncControls();
    setLocale(navigator.language);
    if (!bridge || typeof bridge.invoke !== "function") {
      fields.disabled = true;
      setStatus("loadFailed");
      return;
    }
    wire();
    bridge
      .invoke("app.getAppearance")
      .then((appearance) => {
        if (!appearance || typeof appearance !== "object") return;
        setTheme(appearance.theme);
        setLocale(appearance.locale);
      })
      .catch(() => {});
    bridge.on?.("appearance:changed", (appearance) => {
      if (!appearance || typeof appearance !== "object") return;
      setTheme(appearance.theme);
      setLocale(appearance.locale);
    });
    void refresh();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
  else boot();
})();
