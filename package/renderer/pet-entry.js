"use strict";
/* The settings page's own way to the desktop pet. This file owns one button and one status line and
   nothing else: preferences stay with settings.js, and the pet itself stays the floating panel.
   A click sends the single pet.open request through the plugin bridge. While the request is in
   flight a second click is dropped, so a repeat can never ask the host for a second window. */
(() => {
  const copy = {
    en: {
      open: "Open desktop pet",
      busy: "Asking the app to show the desktop pet…",
      opened: "Desktop pet requested.",
      already: "The pet window is already running.",
      failed: "Could not open the desktop pet.",
    },
    "zh-CN": {
      open: "打开桌宠",
      busy: "正在请求打开桌宠…",
      opened: "已请求打开桌宠。",
      already: "桌宠窗口已在运行。",
      failed: "未能打开桌宠。",
    },
  };
  let words = copy.en;
  let opening = false;

  const button = () => document.getElementById("openPet");
  const status = () => document.getElementById("petEntryStatus");

  function say(kind, message) {
    const out = status();
    if (!out) return;
    out.textContent = message || "";
    out.dataset.state = kind;
  }

  /* One label per locale, taken from the document language rather than a second host read:
     settings.js already sets <html lang> from the host appearance. */
  function localize() {
    const lang = document.documentElement.lang || navigator.language || "";
    words = /^zh/i.test(String(lang)) ? copy["zh-CN"] : copy.en;
    const target = button();
    if (target) target.textContent = words.open;
  }

  async function open() {
    const bridge = window.pluginBridge;
    if (opening || !bridge || typeof bridge.invoke !== "function") return;
    const target = button();
    opening = true;
    if (target) target.disabled = true;
    say("busy", words.busy);
    try {
      const reply = await bridge.invoke("pet.open");
      // opened === false means a pet window was already running: the request reached it instead of
      // asking the host to show and focus the window again.
      say(reply && reply.opened === false ? "idle" : "saved", reply && reply.opened === false ? words.already : words.opened);
    } catch (error) {
      const detail = String(error?.message || error || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160);
      // A failure leaves the button live, so the user can simply press it again.
      say("error", detail ? `${words.failed} ${detail}` : words.failed);
    } finally {
      opening = false;
      if (target) target.disabled = false;
    }
  }

  function boot() {
    localize();
    const target = button();
    if (target) target.addEventListener("click", () => void open());
    const bridge = window.pluginBridge;
    if (!bridge || typeof bridge.invoke !== "function") {
      // No host bridge: the entry stays visible but inert instead of pretending to open anything.
      if (target) target.disabled = true;
      return;
    }
    // settings.js rewrites <html lang> whenever the host reports another locale.
    if (typeof MutationObserver === "function") {
      new MutationObserver(localize).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["lang"],
      });
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
  else boot();
})();
