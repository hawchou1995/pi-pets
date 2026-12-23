"use strict";
/* The settings page's own entry to the desktop pet (pet.open) and the one-window rule behind it.
   The plugin half runs against the real main.js with a fake host; the page half runs in a vm with a
   minimal DOM, so both the click path and the request path are exercised without a browser. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { onLoad, onUnload, onPanelInvoke } = require("../package/main.js");

const PACKAGE = path.resolve(__dirname, "../package");
const ENTRY_SOURCE = fs.readFileSync(path.join(PACKAGE, "renderer/pet-entry.js"), "utf8");

function setup(t) {
  const root = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), "pet-entry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/* The host the plugin talks to: ui.openPanel is whatever the test needs it to be, and every call is
   recorded so "one window per request" is an observation, not a promise. The registered command is
   kept so the old book entry can be driven beside the settings entry. */
let command = null;
function host(root, openPanel) {
  const opened = [];
  global.pi = {
    plugin: { getDataPath: async () => root, getManifest: () => ({ permissions: [] }) },
    events: { on() {}, off() {} },
    commands: { register: async (value) => { command = value.run; }, unregister: async () => {} },
    ui: {
      openPanel: async (value) => {
        opened.push(value);
        return openPanel ? openPanel(value) : undefined;
      },
    },
  };
  return opened;
}

async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/* Minimal page for pet-entry.js: one button, one status output, one bridge. */
function page({ lang = "zh-CN", bridge } = {}) {
  const nodes = {
    openPet: {
      textContent: "",
      disabled: false,
      listeners: [],
      addEventListener(type, handler) {
        if (type === "click") this.listeners.push(handler);
      },
    },
    petEntryStatus: { textContent: "", dataset: {} },
  };
  const document = {
    readyState: "complete",
    documentElement: { lang },
    getElementById: (id) => nodes[id] || null,
    addEventListener() {},
  };
  const window = {};
  if (bridge) window.pluginBridge = bridge;
  vm.runInContext(
    ENTRY_SOURCE,
    vm.createContext({ document, window, navigator: { language: lang }, console, MutationObserver: undefined }),
    { filename: "pet-entry.js" },
  );
  return {
    nodes,
    click: async () => {
      for (const handler of nodes.openPet.listeners) handler();
      await tick();
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("the settings page declares the pet entry and loads exactly one entry script", () => {
  const html = fs.readFileSync(path.join(PACKAGE, "renderer/settings.html"), "utf8");
  assert.match(html, /<button id="openPet"[^>]*>/);
  assert.match(html, /<output id="petEntryStatus"[^>]*role="status"/);
  assert.equal((html.match(/pet-entry\.js/g) || []).length, 1);
  // The entry sits above the section nav, i.e. at the top of the page.
  assert.ok(html.indexOf('id="openPet"') < html.indexOf('id="sections"'));
  // No inline script: the page keeps its own CSP.
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/);
  // settings.js and settings.css stay in charge of the preferences.
  assert.match(html, /<script src="settings\.js"><\/script>/);
});

test("a click asks the plugin once, drops repeats while in flight, and reports both outcomes", async () => {
  const pending = deferred();
  const calls = [];
  const bridge = {
    on() {},
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      return pending.promise;
    },
  };
  const view = page({ bridge });
  assert.equal(view.nodes.openPet.textContent, "打开桌宠");
  assert.equal(view.nodes.openPet.disabled, false);

  await view.click();
  assert.deepEqual(calls, [{ channel: "pet.open", payload: undefined }]);
  assert.equal(view.nodes.openPet.disabled, true, "the button stays disabled while the request runs");
  assert.equal(view.nodes.petEntryStatus.textContent, "正在请求打开桌宠…");

  await view.click(); // repeat: no second request, no second window
  assert.equal(calls.length, 1);

  pending.resolve({ opened: true, openRequest: 1 });
  await tick();
  assert.equal(view.nodes.petEntryStatus.textContent, "已请求打开桌宠。");
  assert.equal(view.nodes.petEntryStatus.dataset.state, "saved");
  assert.equal(view.nodes.openPet.disabled, false);

  // A window that was already running is reported as such, not as a fresh open.
  const second = deferred();
  bridge.invoke = async () => second.promise;
  await view.click();
  second.resolve({ opened: false, openRequest: 0 });
  await tick();
  assert.equal(view.nodes.petEntryStatus.textContent, "桌宠窗口已在运行。");
  assert.equal(view.nodes.petEntryStatus.dataset.state, "idle");
});

test("a failed request stays retryable and a missing bridge leaves the entry inert", async () => {
  const bridge = { on() {}, invoke: async () => Promise.reject(new Error("host busy")) };
  const view = page({ bridge });
  await view.click();
  assert.equal(view.nodes.petEntryStatus.dataset.state, "error");
  assert.match(view.nodes.petEntryStatus.textContent, /^未能打开桌宠。/);
  assert.match(view.nodes.petEntryStatus.textContent, /host busy/);
  assert.equal(view.nodes.openPet.disabled, false, "the user can press it again");

  bridge.invoke = async () => ({ opened: true, openRequest: 2 });
  await view.click();
  assert.equal(view.nodes.petEntryStatus.textContent, "已请求打开桌宠。");

  const bare = page({});
  assert.equal(bare.nodes.openPet.disabled, true);
  await bare.click();
  assert.equal(bare.nodes.petEntryStatus.textContent, "", "nothing pretends to open a pet");
});

test("the entry label follows the document language", async () => {
  const view = page({ lang: "en-US", bridge: { on() {}, invoke: async () => ({ opened: true }) } });
  assert.equal(view.nodes.openPet.textContent, "Open desktop pet");
  await view.click();
  assert.equal(view.nodes.petEntryStatus.textContent, "Desktop pet requested.");
});

test("the settings entry shows the pet and never opens the book", async (t) => {
  const root = setup(t);
  const opened = host(root);
  try {
    await onLoad();
    assert.equal(opened.length, 1, "startup shows the pet window");
    assert.deepEqual(opened[0], { title: "Pi Pets" }, "no focus or visibility switch is invented");
    // A. A running window: the entry asks for nothing, so no book request is counted anywhere.
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 0, sessionCards: [] });
    assert.deepEqual(await onPanelInvoke("pet.open"), { opened: false });
    assert.equal(opened.length, 1, "a running pet is reached without asking the host again");
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 0, sessionCards: [] });
    // B. The pet is gone: the entry creates the window, and that new window carries no book request.
    assert.equal(await onPanelInvoke("pet.detach"), true);
    assert.deepEqual(await onPanelInvoke("pet.open"), { opened: true });
    assert.equal(opened.length, 2, "a pet that is gone is created again by the host");
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 0, sessionCards: [] });
    // C. A hidden window is only restored by the host; the restored page opens no book either.
    assert.equal(await onPanelInvoke("pet.visible", { visible: false }), true);
    assert.deepEqual(await onPanelInvoke("pet.open"), { opened: true });
    assert.equal(opened.length, 3);
    assert.deepEqual(await onPanelInvoke("pet.attach", { visible: true }), { openBook: false, openRequest: 0, sessionCards: [] });
    assert.deepEqual(await onPanelInvoke("pet.attach", { visible: true }), { openBook: false, openRequest: 0, sessionCards: [] });
    // D. A repeat click while the request is in flight never becomes a second window or a book.
    assert.equal(await onPanelInvoke("pet.detach"), true);
    const first = onPanelInvoke("pet.open");
    const second = onPanelInvoke("pet.open");
    assert.deepEqual(await first, { opened: true });
    assert.deepEqual(await second, { opened: true });
    assert.equal(opened.length, 4, "the repeat waited for the first request");
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 0, sessionCards: [] });
  } finally {
    await onUnload();
    delete global.pi;
  }
});

test("the command keeps its own single book request", async (t) => {
  const root = setup(t);
  const opened = host(root);
  try {
    await onLoad();
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 0, sessionCards: [] });
    // A running window answers the command through its poll; that request is spent once.
    await command();
    assert.equal((await onPanelInvoke("pet.state")).openRequest, 1);
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 1, sessionCards: [] });
    assert.equal(opened.length, 1, "the command reached the running widget");
    // A pet that is gone is restored by the command, and only that new window opens the book.
    assert.equal(await onPanelInvoke("pet.detach"), true);
    await command();
    assert.equal(opened.length, 2);
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: true, openRequest: 2, sessionCards: [] });
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 2, sessionCards: [] });
    // The settings entry afterwards neither adds a book request nor replays the spent one.
    assert.deepEqual(await onPanelInvoke("pet.open"), { opened: false });
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 2, sessionCards: [] });
  } finally {
    await onUnload();
    delete global.pi;
  }
});

test("presence is inferred from the poll, not from a flag that never expires", async (t) => {
  const root = setup(t);
  const opened = host(root);
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  try {
    await onLoad();
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 0, sessionCards: [] });
    now += 1000; // the pet is still polling
    await onPanelInvoke("pet.state");
    assert.deepEqual(await onPanelInvoke("pet.open"), { opened: false });
    assert.equal(opened.length, 1, "a live pet is never asked for again");
    now += 10000; // polling stopped: the window is gone
    assert.deepEqual(await onPanelInvoke("pet.open"), { opened: true });
    assert.equal(opened.length, 2, "a silent window no longer blocks the next request");
  } finally {
    Date.now = real;
    await onUnload();
    delete global.pi;
  }
});

test("two requests while a window is opening still produce one window", async (t) => {
  const root = setup(t);
  const gate = deferred();
  let calls = 0;
  const opened = host(root, async () => {
    calls += 1;
    // Startup resolves at once; the request that opens the window is held until both callers wait.
    if (calls > 1) await gate.promise;
  });
  try {
    await onLoad();
    await onPanelInvoke("pet.detach");
    const first = onPanelInvoke("pet.open");
    const second = onPanelInvoke("pet.open");
    gate.resolve();
    assert.deepEqual(await first, { opened: true });
    assert.deepEqual(await second, { opened: true });
    // Startup plus one host call for the request that started the window.
    assert.equal(opened.length, 2, "the second request waited for the first instead of asking again");
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 0, sessionCards: [] });
  } finally {
    await onUnload();
    delete global.pi;
  }
});

test("a rejected open is reported and the next request retries cleanly", async (t) => {
  const root = setup(t);
  let fail = true;
  let calls = 0;
  const opened = host(root, async () => {
    calls += 1;
    // Startup succeeds; only the explicit requests run into the failing host.
    if (calls > 1 && fail) throw Error("host busy");
  });
  try {
    await onLoad();
    await onPanelInvoke("pet.detach");
    await assert.rejects(() => onPanelInvoke("pet.open"), /host busy/);
    // Nothing was confirmed, so the pet is still considered gone and no book request was created.
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 0, sessionCards: [] });
    await onPanelInvoke("pet.detach");
    fail = false;
    assert.deepEqual(await onPanelInvoke("pet.open"), { opened: true });
    assert.equal(opened.length, 3, "the retry created the window");
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 0, sessionCards: [] });
  } finally {
    await onUnload();
    delete global.pi;
  }
});

test("a window that attaches before ui.openPanel resolves is never asked for again", async (t) => {
  const root = setup(t);
  const gate = deferred();
  let calls = 0;
  const opened = host(root, async () => {
    calls += 1;
    // Startup resolves at once; the explicit request is held, like a host that is still loading.
    if (calls > 1) await gate.promise;
  });
  try {
    await onLoad();
    await onPanelInvoke("pet.detach");
    const request = onPanelInvoke("pet.open");
    // The new page loads and posts pet.attach while the host has not confirmed the open yet.
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 0, sessionCards: [] });
    gate.resolve();
    assert.deepEqual(await request, { opened: true });
    // That early attach is not forgotten by the reply: the pet is live, so the next request is
    // answered without raising the window again.
    assert.deepEqual(await onPanelInvoke("pet.open"), { opened: false });
    assert.equal(opened.length, 2, "only startup and the one real open asked the host");
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 0, sessionCards: [] });
  } finally {
    await onUnload();
    delete global.pi;
  }
});

test("a minimized window stops counting as a running pet and is restored by the host", async (t) => {
  const root = setup(t);
  const opened = host(root);
  try {
    await onLoad();
    // A visible window answers the heartbeat: requests are answered, not reopened.
    assert.deepEqual(await onPanelInvoke("pet.attach", { visible: true }), { openBook: false, openRequest: 0, sessionCards: [] });
    assert.deepEqual(await onPanelInvoke("pet.open"), { opened: false });
    // The window was minimized: it keeps polling from a throttled timer, but nobody can see it.
    assert.equal(await onPanelInvoke("pet.visible", { visible: false }), true);
    assert.equal((await onPanelInvoke("pet.state")).openRequest, 0);
    assert.deepEqual(await onPanelInvoke("pet.open"), { opened: true }, "a hidden pet is restored, not raised");
    assert.equal(opened.length, 2);
    // Restored and visible again: the next request is answered without the host.
    assert.equal(await onPanelInvoke("pet.visible", { visible: true }), true);
    assert.deepEqual(await onPanelInvoke("pet.open"), { opened: false });
    assert.equal(opened.length, 2);
    assert.deepEqual(await onPanelInvoke("pet.attach"), { openBook: false, openRequest: 0, sessionCards: [] });
    await assert.rejects(() => onPanelInvoke("pet.visible", {}), /Invalid visibility/);
  } finally {
    await onUnload();
    delete global.pi;
  }
});
