"use strict";
/* The red cross of the sidebar studio page (#localGrid). The studio wraps every pet card in its own
   div.localPetSlot, so the cross is a real, separate button next to the selection button - never a
   nested button and never a second child of the grid itself. The confirmation is a native <dialog>,
   so Escape, Tab, the focus trap and the focus restore come from the platform. */
(() => {
  const BUILTIN = "sprout";
  const CROSS = "\u00d7";
  // The entry supplies the list and the guarded write; every word belongs here so the question is
  // always the same one, in the page's own language.
  const copy = {
    en: {
      remove: "Remove",
      title: "Remove pet?",
      body: "\u201c{name}\u201d is removed from the local library.",
      confirm: "Confirm",
      cancel: "Cancel",
      failed: "The pet could not be removed.",
    },
    "zh-CN": {
      remove: "\u5220\u9664",
      title: "\u79fb\u9664\u5ba0\u7269\uff1f",
      body: "\u201c{name}\u201d \u4f1a\u4ece\u672c\u5730\u5e93\u79fb\u9664\u3002",
      confirm: "\u786e\u8ba4",
      cancel: "\u53d6\u6d88",
      failed: "\u672a\u80fd\u79fb\u9664\u8fd9\u53ea\u5ba0\u7269\u3002",
    },
  };
  const words = () => (/^zh/i.test(String(document.documentElement?.lang || "")) ? copy["zh-CN"] : copy.en);
  const fill = (text, name) => text.replace("{name}", () => name);
  const clean = (value) =>
    [...String(value === null || value === undefined ? "" : value).replace(/\s+/g, " ").trim()]
      .slice(0, 96)
      .join("");

  function nameOf(card, id) {
    const label = card && typeof card.querySelector === "function" ? card.querySelector("strong, .petName") : null;
    return clean(label?.textContent) || id;
  }

  let ui = null;
  function dialog() {
    if (ui) return ui;
    const node = document.createElement("dialog");
    node.className = "localRemoveDialog";
    node.setAttribute("aria-labelledby", "localRemoveHeading");
    const form = document.createElement("form");
    // A dialog-method form cannot navigate if a submit ever escapes the handler below, which keeps
    // the page's form-action 'none' policy satisfied.
    form.method = "dialog";
    form.className = "localRemoveForm";
    const heading = document.createElement("h2");
    heading.className = "localRemoveHeading";
    heading.id = "localRemoveHeading";
    const text = document.createElement("p");
    text.className = "localRemoveText";
    const error = document.createElement("p");
    error.className = "localRemoveError";
    error.setAttribute("role", "alert");
    error.hidden = true;
    const actions = document.createElement("div");
    actions.className = "localRemoveActions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "localRemoveCancel";
    const confirm = document.createElement("button");
    confirm.type = "submit";
    confirm.className = "localRemoveConfirm";
    actions.append(cancel, confirm);
    form.append(heading, text, error, actions);
    node.append(form);
    document.body.append(node);
    const state = { node, heading, text, error, cancel, confirm, job: null, busy: false };
    ui = state;
    cancel.addEventListener("click", () => node.close("cancel"));
    // Escape is the cancel answer. While a write is in flight the question stays on screen: a dialog
    // that closes under a running submit is exactly the half-finished state the confirmation exists
    // to prevent.
    node.addEventListener("cancel", (event) => {
      if (state.busy && typeof event.preventDefault === "function") event.preventDefault();
    });
    node.addEventListener("close", () => {
      state.busy = false;
      state.job = null;
    });
    // Enter submits because Confirm is the form's submit button, and focus starts on Cancel, so the
    // safe answer is one Enter away.
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void settle();
    });
    return state;
  }

  function finish(state, value) {
    state.busy = false;
    state.job = null;
    // The dialog may already be closed: closing again is not a second submit and must not throw.
    if (state.node.open) state.node.close(value);
  }

  async function settle() {
    const state = ui;
    const job = state && state.job;
    if (!job || state.busy) return;
    // Set before the first await, so a second submit can never start a second write.
    state.busy = true;
    state.error.hidden = true;
    state.confirm.disabled = true;
    state.cancel.disabled = true;
    try {
      const done = await job.removePet(job.id);
      // false means the entry refused or already reported the outcome on its own status line.
      finish(state, done === false ? "failed" : "removed");
    } catch (problem) {
      if (!state.node.open) return;
      state.busy = false;
      state.confirm.disabled = false;
      state.cancel.disabled = false;
      state.error.textContent = clean(problem && problem.message ? problem.message : words().failed);
      state.error.hidden = false;
      state.confirm.focus();
    }
  }

  function ask(id, name, removePet) {
    if (typeof removePet !== "function" || !id || id === BUILTIN) return;
    const line = words();
    const label = clean(name) || id;
    const state = dialog();
    if (typeof state.node.showModal !== "function") {
      // No <dialog> support: one platform prompt instead of a cross that does nothing.
      if (window.confirm(`${line.title}\n${fill(line.body, label)}`)) {
        Promise.resolve(removePet(id)).catch(() => {});
      }
      return;
    }
    state.heading.textContent = line.title;
    state.text.textContent = fill(line.body, label);
    state.cancel.textContent = line.cancel;
    state.confirm.textContent = line.confirm;
    state.error.hidden = true;
    state.error.textContent = "";
    state.cancel.disabled = false;
    state.confirm.disabled = false;
    state.busy = false;
    state.job = { id, removePet };
    if (!state.node.open) state.node.showModal();
    state.cancel.focus();
  }

  // Called by the studio at the end of its own repaint: the grid it owns, the pets it just painted,
  // whether the page is locked, and the page's guarded write. Idempotent, so a poll or a locale
  // switch only re-labels the buttons that are already there.
  function sync(options) {
    const config = options && typeof options === "object" ? options : {};
    const grid = config.grid;
    if (!grid || typeof grid.querySelectorAll !== "function") return;
    const slots = grid.querySelectorAll(".localPetSlot");
    if (!slots.length) return;
    const locked = config.locked === true;
    const removePet = typeof config.removePet === "function" ? config.removePet : null;
    const names = new Map();
    if (Array.isArray(config.pets)) {
      for (const pet of config.pets) {
        if (pet && typeof pet.id === "string" && pet.id)
          names.set(pet.id, typeof pet.name === "string" ? pet.name : "");
      }
    }
    for (const slot of slots) {
      const card = slot.querySelector("button.petCard");
      const id = card?.dataset?.id;
      const cross = slot.querySelector("button.localRemove");
      // Moss is the built-in fallback the library itself refuses, and a page with no write behind it
      // gets no cross at all instead of a dead mark.
      if (!removePet || !id || id === BUILTIN) {
        if (cross) cross.remove();
        continue;
      }
      const name = names.get(id) || nameOf(card, id);
      let button = cross;
      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.className = "localRemove";
        button.textContent = CROSS;
        slot.append(button);
      }
      button.dataset.remove = id;
      // A real button needs its own name: the card's label belongs to the selection button.
      button.setAttribute("aria-label", `${words().remove}: ${name}`);
      button.title = `${words().remove}: ${name}`;
      button.disabled = locked;
      button.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (button.disabled) return;
        ask(id, name, removePet);
      };
    }
  }

  window.LocalRemove = { sync };
})();
