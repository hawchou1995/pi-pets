"use strict";
const { openLibrary, petLibraryId } = require("./lib/library.cjs");
const { fromCode, fromZip, petIdentity } = require("./lib/import.cjs");
const { createCatalog } = require("./lib/catalog.cjs");
const { startTasks } = require("./lib/tasks.cjs");
const { createSessionCards } = require("./lib/session-cards.cjs");
const { fetchBytes } = require("./lib/transport.cjs");
const { DEFAULT_PET, fetchDefaultPet } = require("./lib/default-pet.cjs");
const { randomUUID } = require("node:crypto");
const NAME = "pi-pets.open";
const MAX = 8 * 1024 * 1024;
// The host has no "is the pet window open" query, and ui.openPanel() reuses an existing window by
// raising and focusing it. The plugin therefore reads the poll the widget already sends (pet.attach
// then pet.state every 450 ms): a window that stopped calling is gone. 3 s is several missed polls.
const PANEL_LIVENESS_MS = 3000;
let library,
  stop,
  job,
  task,
  pending,
  cards,
  generation = 0;
let attached, visible, openRequest, handledRequest, panelSeen, opening, defaultStatus;
let catalog, sidebarJob, communityJob, decodeTimer;
let delegation = { running: null, notice: null };
function inputBytes(base64) {
  if (
    typeof base64 !== "string" ||
    !base64.length ||
    base64.length > 4 * Math.ceil(MAX / 3) ||
    base64.length % 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)
  )
    throw Error("Invalid ZIP data (8 MiB maximum)");
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > MAX) throw Error("ZIP exceeds 8 MiB");
  return bytes;
}
/* Subagent delegation is a second, independent feed: the renderer paints one extra line inside the
   same bubble, so a running delegation keeps that bubble open past the 8s task TTL. Only the
   structured shape is accepted here, ids and raw prompt/error text never pass through, and an
   unknown notice state is dropped instead of guessed. */
const DELEGATION_STATES = new Set(["review", "failed", "idle"]);
const DELEGATION_TEXT = 120;
function delegationLine(value, fallback) {
  if (!value || typeof value !== "object") return fallback;
  const clean = (v) =>
    typeof v === "string" ? [...v.replace(/\s+/g, " ").trim()].slice(0, DELEGATION_TEXT).join("") : "";
  const textEn = clean(value.textEn),
    textZh = clean(value.text);
  // One locale may be missing from the feed; the copy that exists then serves both languages.
  if (!textEn && !textZh) return fallback;
  return { text: textZh || textEn, textEn: textEn || textZh };
}
function applyDelegation(value) {
  if (!value || typeof value !== "object") return;
  // The feed may report either half alone: a missing key keeps the previous value.
  const next = { running: delegation.running, notice: delegation.notice };
  if (Object.hasOwn(value, "running"))
    next.running = value.running ? delegationLine(value.running, null) : null;
  if (Object.hasOwn(value, "notice")) {
    const notice = value.notice;
    const state =
      notice && typeof notice === "object" && DELEGATION_STATES.has(notice.state) ? notice.state : null;
    const line = state ? delegationLine(notice, null) : null;
    if (!line) next.notice = null;
    else {
      const previous = delegation.notice;
      const incoming = Number.isFinite(notice.at) ? notice.at : null;
      // A redelivery of the identical notice keeps its first timestamp, so the renderer's 8s
      // terminal window can never restart on a poll; a genuinely newer settlement that happens to
      // carry the same wording still lands with its own (later) timestamp.
      const same =
        previous &&
        previous.state === state &&
        previous.text === line.text &&
        previous.textEn === line.textEn;
      next.notice = {
        state,
        text: line.text,
        textEn: line.textEn,
        at: same ? Math.max(previous.at, incoming ?? previous.at) : incoming ?? Date.now(),
      };
    }
  }
  delegation = next;
}
/* One window per request. ui.openPanel() always ends in existing.show()/existing.focus() for a
   window that is already there, so it is only called while no pet is running; a request that
   arrives while the pet is alive is delivered through pet.state instead. The SDK has no focus
   switch, so a window that really has to be restored or created is shown and focused by the host -
   the plugin never claims otherwise, it only refuses to raise a pet that is already on screen. */
function panelAlive(now = Date.now()) {
  // A minimized or hidden window keeps polling, so a heartbeat alone is not presence: the widget
  // reports its own visibility too, and a pet nobody can see is not a running pet.
  if (attached !== true || visible !== true || panelSeen <= 0) return false;
  return now - panelSeen <= PANEL_LIVENESS_MS;
}
/* `book` marks a request that also asks for the pet book (the command). The settings page only wants
   the pet window on screen, so its request carries no book: it never bumps the book counter and can
   therefore never pop the book on a new, restored or already running window. */
async function openWindow(book = false) {
  // A request that arrives while the pet is running is answered by that window's own poll, so the
  // plugin never calls ui.openPanel() for it: the host would show() and focus() a window that is
  // already up. A book request answered this way is spent, so a later reconnect of the same window
  // must not deliver it a second time.
  if (panelAlive()) {
    if (book) handledRequest = openRequest;
    return { opened: false };
  }
  // A request that is still opening owns the window: a second caller waits for it instead of asking
  // the host again, so two quick requests can never turn into two windows. A rejection clears the
  // shared promise, so the caller sees the error and the next attempt is a fresh one.
  if (!opening) {
    opening = Promise.resolve()
      .then(() => pi.ui.openPanel({ title: "Pi Pets" }))
      .finally(() => {
        opening = null;
      });
  }
  // The new window identifies itself through pet.attach, and it may already have done so before the
  // host confirmed the open: nothing here clears that attach, so a window that is up is never asked
  // for a second time.
  await opening;
  return { opened: true };
}
const transport = (url, maxBytes) => fetchBytes(req => pi.net.fetch(req), url, maxBytes);
async function seedDefault(epoch) {
  if (!library.needsDefault()) return;
  try {
    if (library.selectCachedDefault(DEFAULT_PET)) return;
    defaultStatus = "loading";
    const pack = await fetchDefaultPet(transport);
    if (generation === epoch && library.needsDefault()) library.put(pack);
    if (generation === epoch) defaultStatus = null;
  } catch {
    if (generation === epoch) defaultStatus = library.needsDefault() ? "unavailable" : null;
  }
}
async function onLoad() {
  generation++;
  library = openLibrary(await pi.plugin.getDataPath());
  library.identifyCachedDefault(DEFAULT_PET);
  task = { state: "idle", text: "", at: 0 };
  delegation = { running: null, notice: null };
  job = null;
  catalog = createCatalog(transport);
  sidebarJob = communityJob = false;
  attached = false;
  visible = false;
  openRequest = 0;
  handledRequest = 0;
  panelSeen = 0;
  opening = null;
  defaultStatus = null;
  cards = createSessionCards(pi);
  await cards.ready();
  stop = await startTasks(
    pi,
    (value, kind) => {
      task = { ...value, kind, at: Date.now() };
    },
    applyDelegation,
    { cards },
  );
  await pi.commands.register({
    id: NAME,
    title: "Open Pi Pets",
    run: async () => {
      // The command also asks for the book. The request is counted before the window opens: a window
      // created by this request has to see its own request on pet.attach, while a second run reaches
      // the running widget instead.
      openRequest++;
      await openWindow(true);
    },
  });
  // Startup shows the pet without a book request.
  await openWindow();
  if (pi.plugin.getManifest()?.permissions?.includes("net.fetch")) void seedDefault(generation);
}
async function onUnload() {
  generation++;
  try {
    if (stop) await stop();
  } finally {
    clearTimeout(decodeTimer);
    catalog = null;
    stop = null;
    library = null;
    cards = null;
    pending = null;
    job = null;
    opening = null;
    visible = false;
    panelSeen = 0;
    await pi.commands.unregister(NAME);
  }
}
async function onPanelInvoke(channel, p = {}) {
  if (!library) throw Error("Plugin is not ready");
  switch (channel) {
    // Read-only view of the shared library, so the sidebar settings page never mutates state by
    // merely opening: imports and writes stay on the existing channels below.
    case "pet.newTask":
      return cards.newTask();
    case "pet.openSettings":
      return cards.openSettings();
    case "pet.settings":
      return library.snapshot();
    // The settings page's own entry to the desktop pet: show the pet, never the book. It carries no
    // book request, so a window this request creates or restores opens without one, and a book
    // request the command already spent stays spent. A window that is up is never raised or
    // duplicated: only the host can restore a pet, and it focuses whatever it restores.
    case "pet.open":
      return openWindow();
    case "pet.attach": {
      panelSeen = Date.now();
      // The widget reports whether the window can actually be seen; a minimized or hidden window is
      // not a running pet, so the next request may ask the host to restore it.
      visible = p.visible !== false;
      // A window answers each request once. A reconnect of the same window replays an already
      // delivered request, so it must not pop the book again.
      const openBook = openRequest > handledRequest;
      handledRequest = openRequest;
      attached = true;
      await cards.ready();
      return { openBook, openRequest, sessionCards: cards.snapshot() };
    }
    // Visibility edges only: the poll below carries no visibility, so a window that is minimized
    // (and therefore still polling from a throttled timer) stops counting as a running pet.
    case "pet.visible":
      if (typeof p.visible !== "boolean") throw Error("Invalid visibility");
      visible = p.visible;
      if (visible) panelSeen = Date.now();
      return true;
    // The widget reports that it is going away (hide button, window closed) so the next request may
    // create a window again without waiting out the liveness window.
    case "pet.detach":
      attached = false;
      visible = false;
      panelSeen = 0;
      return true;
    case "pet.catalog": {
      const result = await catalog(p);
      return { ...result, items: result.items.map(item => ({ ...item, libraryId: petLibraryId(petIdentity(p.source, item.slug)) })) };
    }
    case "pet.job":
      if (!job || p.token !== job.token) throw Error("Expired import token");
      return { ...job };
    case "pet.state": {
      // The widget's 450 ms poll is the only presence signal the host offers.
      panelSeen = Date.now();
      await cards.ready();
      return { ...library.snapshot(), task, delegation, job: sidebarJob ? null : job, openRequest, defaultStatus: library.needsDefault() ? defaultStatus : null, sessionCards: cards.snapshot(), sessionActions: cards.actions(), navigation: cards.navigation() };
    }
    case "pet.choose":
      library.choose(p.id);
      return true;
    // Both entries delete through this one channel: the id is checked here, the library keeps its
    // built-in guard, its atomic index write and the shared-image rule. The caller gets the new
    // snapshot, which is exactly what the grid paints next.
    case "pet.remove":
      if (typeof p.id !== "string" || !p.id) throw Error("Invalid pet id");
      library.remove(p.id);
      return library.snapshot();
    case "pet.bubbles":
      library.bubbles(p.enabled);
      return true;
    case "pet.size":
      library.size(p.percent);
      return true;
    case "pet.image":
      return library.image(p.id);
    case "pet.preview":
      if (!pending || job?.status !== "decode" || p.token !== job.token)
        throw Error("Expired preview");
      return `data:${pending.mime};base64,${pending.bytes.toString("base64")}`;
    case "pet.finish": {
      if (!pending || job?.status !== "decode" || p.token !== job.token)
        throw Error("Expired preview");
      try {
        if (p.valid !== true) throw Error("Image could not be decoded");
        job = { token: p.token, status: "done", id: library.put(pending, { activate: !communityJob }) };
      } catch (e) {
        job = {
          token: p.token,
          status: "error",
          message: String(e.message).slice(0, 180),
        };
      } finally {
        clearTimeout(decodeTimer);
        pending = null;
      }
      return true;
    }
    case "pet.import": {
      if (job?.status === "working" || job?.status === "decode")
        throw Error("Another import is running");
      if (p.kind !== "zip" && p.kind !== "code")
        throw Error("Unknown import type");
      if (
        p.kind === "code" &&
        (typeof p.code !== "string" ||
          p.code.length > 4096 ||
          !["petdex", "codex"].includes(p.source))
      )
        throw Error("Invalid pet code");
      for (const flag of ["sidebar", "community"]) {
        if (p[flag] !== undefined && typeof p[flag] !== "boolean") throw Error("Invalid import flag");
      }
      if (p.community && (!p.sidebar || p.kind !== "code")) throw Error("Expected a sidebar community code import");
      const bytes = p.kind === "zip" ? inputBytes(p.base64) : null;
      const epoch = generation,
        token = randomUUID();
      sidebarJob = p.sidebar === true;
      communityJob = p.community === true;
      job = { token, status: "working" };
      Promise.resolve()
        .then(() =>
          bytes ? fromZip(bytes) : fromCode(p.code, p.source, transport, { community: communityJob }),
        )
        .then((pack) => {
          if (generation !== epoch) return;
          pending = pack;
          job = { token, status: "decode" };
          if (sidebarJob) {
            // The sidebar can disappear without sending finish. Do not hand its ticket to the widget.
            decodeTimer = setTimeout(() => {
              if (job?.token !== token || job.status !== "decode") return;
              pending = null;
              job = { token, status: "error", message: "Sidebar preview expired" };
            }, 60_000);
            decodeTimer.unref?.();
          }
        })
        .catch((error) => {
          if (generation === epoch)
            job = {
              token,
              status: "error",
              message: String(error.message || error).slice(0, 180),
            };
        });
      return { token };
    }
    // Session cards: every channel validates the card first and answers { ok } instead of throwing,
    // so the widget can keep a draft on failure and never acts on a session it does not show.
    case "pet.dismissSession":
      return cards.dismiss(p.sessionId, p.turnId);
    case "pet.openSession":
      return cards.open(p.sessionId);
    case "pet.replySession":
      return cards.reply(p.sessionId, p.text);
    case "pet.stopSession":
      return cards.stop(p.sessionId, p.turnId);
    default:
      throw Error("Unsupported operation");
  }
}
module.exports = { onLoad, onUnload, onPanelInvoke };
