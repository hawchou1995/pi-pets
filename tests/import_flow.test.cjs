"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const { onLoad, onUnload, onPanelInvoke: call } = require("../package/main.js");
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
