"use strict";
const { openLibrary } = require("./lib/library.cjs");
const { fromCode, fromZip } = require("./lib/import.cjs");
const { startTasks } = require("./lib/tasks.cjs");
const { fetchBytes } = require("./lib/transport.cjs");
const { DEFAULT_PET, fetchDefaultPet } = require("./lib/default-pet.cjs");
const { randomUUID } = require("node:crypto");
const NAME = "pi-pets.open";
const MAX = 8 * 1024 * 1024;
let library,
  stop,
  job,
  task,
  pending,
  generation = 0;
let attached, openRequest, defaultStatus;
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
  attached = false;
  openRequest = 0;
  defaultStatus = null;
  stop = await startTasks(
    pi,
    (value, kind) => {
      task = { ...value, kind, at: Date.now() };
    },
    applyDelegation,
  );
  await pi.commands.register({
    id: NAME,
    title: "Open Pi Pets",
    run: async () => {
      openRequest++;
      await pi.ui.openPanel({ title: "Pi Pets" });
    },
  });
  await pi.ui.openPanel({ title: "Pi Pets" });
  if (pi.plugin.getManifest()?.permissions?.includes("net.fetch")) void seedDefault(generation);
}
async function onUnload() {
  generation++;
  try {
    if (stop) await stop();
  } finally {
    stop = null;
    library = null;
    pending = null;
    job = null;
    await pi.commands.unregister(NAME);
  }
}
async function onPanelInvoke(channel, p = {}) {
  if (!library) throw Error("Plugin is not ready");
  switch (channel) {
    case "pet.attach": {
      const openBook = attached || openRequest > 0;
      attached = true;
      return { openBook, openRequest };
    }
    case "pet.state":
      return { ...library.snapshot(), task, delegation, job, openRequest, defaultStatus: library.needsDefault() ? defaultStatus : null };
    case "pet.choose":
      library.choose(p.id);
      return true;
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
        job = { token: p.token, status: "done", id: library.put(pending) };
      } catch (e) {
        job = {
          token: p.token,
          status: "error",
          message: String(e.message).slice(0, 180),
        };
      } finally {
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
      const bytes = p.kind === "zip" ? inputBytes(p.base64) : null;
      const epoch = generation,
        token = randomUUID();
      job = { token, status: "working" };
      Promise.resolve()
        .then(() =>
          bytes ? fromZip(bytes) : fromCode(p.code, p.source, transport),
        )
        .then((pack) => {
          if (generation !== epoch) return;
          pending = pack;
          job = { token, status: "decode" };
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
    default:
      throw Error("Unsupported operation");
  }
}
module.exports = { onLoad, onUnload, onPanelInvoke };
