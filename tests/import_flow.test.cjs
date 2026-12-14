"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const { onLoad, onUnload, onPanelInvoke: call } = require("../package/main.js");
const { crc32 } = require("../package/lib/zip.cjs");
// A plausible container deliberately lacking decodable pixels: the renderer must veto it.
function brokenWebP() {
  const b = Buffer.alloc(28);
  b.write("RIFF");
  b.writeUInt32LE(20, 4);
  b.write("WEBPVP8L", 8);
  b.writeUInt32LE(8, 16);
  b[20] = 0x2f;
  b.writeUInt32LE(((1872 - 1) << 14) | (1536 - 1), 21);
  return b;
}
// A real stored-only ZIP: codex-pets.net hands the whole package over as an archive.
function storedZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, value] of entries) {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(0x81a40000, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, eocd]);
}
test("host import waits for decoder approval and refuses stale tickets", async (t) => {
  const root = fs.mkdtempSync(
    path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), "pi-pets-flow-"),
  );
  const urls = [];
  global.pi = {
    plugin: {
      getDataPath: async () => root,
      getManifest: () => ({ permissions: [] }),
    },
    commands: { register: async () => {}, unregister: async () => {} },
    events: { on() {}, off() {} },
    ui: { openPanel: async () => {} },
    net: {
      fetch: async (req) => {
        urls.push(req.url);
        assert.equal(req.responseType, "base64");
        const data = req.url.endsWith("/api/install/test")
          ? Buffer.from(
              "https://assets.petdex.dev/curated/test/petjson.json\nhttps://assets.petdex.dev/curated/test/sprite.webp",
            )
          : req.url.endsWith(".json")
            ? Buffer.from(
                '{"displayName":"Test","spritesheetPath":"spritesheet.webp"}',
              )
            : brokenWebP();
        return { status: 200, bodyBase64: data.toString("base64") };
      },
    },
  };
  try {
    await onLoad();
    const { token } = await call("pet.import", {
      kind: "code",
      source: "petdex",
      code: "test",
    });
    await new Promise((r) => setImmediate(r));
    const s = await call("pet.state");
    assert.equal(s.job.status, "decode", s.job.message);
    assert.equal(s.active, "sprout");
    assert.match(
      await call("pet.preview", { token }),
      /^data:image\/webp;base64,/,
    );
    await assert.rejects(
      call("pet.finish", { token: "wrong", valid: true }),
      /Expired/,
    );
    await call("pet.finish", { token, valid: false });
    const after = await call("pet.state");
    assert.equal(after.active, "sprout");
    assert.equal(after.pets.length, 1);
    assert.equal(after.job.status, "error");
    assert.equal(urls.length, 3);
    await assert.rejects(call("pet.finish", { token, valid: true }), /Expired/);
  } finally {
    await onUnload();
    delete global.pi;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("codex-pets.net import validates the downloaded ZIP and keeps one entry per site id", async () => {
  const root = fs.mkdtempSync(
    path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), "pi-pets-codex-"),
  );
  const archive = storedZip([
    [
      "pet.json",
      Buffer.from(
        JSON.stringify({
          id: "site-manifest-id-differs",
          displayName: "Guga",
          description: "Sleepy guga.",
          spritesheetPath: "spritesheet.webp",
        }),
      ),
    ],
    ["spritesheet.webp", brokenWebP()],
  ]);
  const urls = [];
  let status = 200;
  global.pi = {
    plugin: {
      getDataPath: async () => root,
      getManifest: () => ({ permissions: [] }),
    },
    commands: { register: async () => {}, unregister: async () => {} },
    events: { on() {}, off() {} },
    ui: { openPanel: async () => {} },
    net: {
      fetch: async (req) => {
        urls.push(req.url);
        return status === 200
          ? { status, bodyBase64: archive.toString("base64") }
          : { status, bodyBase64: "" };
      },
    },
  };
  try {
    await onLoad();
    const start = (code) =>
      call("pet.import", { kind: "code", source: "codex", code, community: true, sidebar: true });
    const importPet = async (code) => {
      const { token } = await start(code);
      await new Promise((r) => setImmediate(r));
      const pending = await call("pet.job", { token });
      assert.equal(pending.status, "decode", pending.message);
      await call("pet.finish", { token, valid: true });
      return call("pet.state");
    };
    const first = await importPet("guga");
    assert.equal(first.pets.length, 2);
    const guga = first.pets.find((pet) => pet.name === "Guga");
    assert.equal(guga.source, "codex");
    // The same site id re-imports over its own entry instead of adding a second one.
    const second = await importPet("guga");
    assert.equal(second.pets.length, 2);
    assert.equal(second.pets.find((pet) => pet.name === "Guga").id, guga.id);
    assert.deepEqual(urls, Array(2).fill("https://codex-pets.net/api/pets/guga/download"));

    // An upstream failure must leave the stored collection and the active pet untouched.
    status = 500;
    const failed = await start("missing");
    await new Promise((r) => setImmediate(r));
    assert.equal((await call("pet.job", { token: failed.token })).status, "error");
    const after = await call("pet.state");
    assert.equal(after.pets.length, 2);
    assert.equal(after.active, first.active);
    assert.ok(urls.at(-1).endsWith("/missing/download"));
  } finally {
    await onUnload();
    delete global.pi;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
