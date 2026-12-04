"use strict";
const { openLibrary } = require("./lib/library.cjs");
const { fromCode, fromZip } = require("./lib/import.cjs");
const { startTasks } = require("./lib/tasks.cjs");
const { fetchBytes } = require("./lib/transport.cjs");
const { randomUUID } = require("node:crypto");
const NAME = "pi-pets.open";
const MAX = 8 * 1024 * 1024;
let library,
  stop,
  job,
  task,
  pending,
  generation = 0;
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
const transport = (url, maxBytes) => fetchBytes(req => pi.net.fetch(req), url, maxBytes);
async function onLoad() {
  generation++;
  library = openLibrary(await pi.plugin.getDataPath());
  task = { state: "idle", text: "", at: 0 };
  job = null;
  stop = await startTasks(pi, (value) => {
    task = { ...value, at: Date.now() };
  });
  await pi.commands.register({
    id: NAME,
    title: "Open Pi Pets",
    run: () => pi.ui.openPanel({ title: "Pi Pets" }),
  });
  await pi.ui.openPanel({ title: "Pi Pets" });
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
    case "pet.state":
      return { ...library.snapshot(), task, job };
    case "pet.choose":
      library.choose(p.id);
      return true;
    case "pet.bubbles":
      library.bubbles(p.enabled);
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
