"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const { openLibrary } = require("../package/lib/library.cjs");
function setup(t) {
  const root = fs.mkdtempSync(
    path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), "pet-lib-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const pack = (id, bytes = "a") => ({
  id,
  name: "Buddy",
  mime: "image/webp",
  bytes: Buffer.from(bytes),
});
test("same name from two sources; active pet and bubble setting survive restart", (t) => {
  const root = setup(t),
    lib = openLibrary(root);
  const a = lib.put(pack("codex:buddy")),
    b = lib.put(pack("petdex:buddy"));
  assert.notEqual(a, b);
  lib.choose(a);
  lib.bubbles(false);
  const next = openLibrary(root);
  assert.equal(next.snapshot().active, a);
  assert.equal(next.snapshot().pets.length, 3);
  assert.equal(next.snapshot().bubbles, false);
  assert.equal(next.image(b), "data:image/webp;base64,YQ==");
});
test("failed import or unknown selection leaves current pet untouched", (t) => {
  const lib = openLibrary(setup(t));
  const id = lib.put(pack("codex:buddy"));
  assert.throws(() => lib.put({ ...pack("illegal"), mime: "text/html" }));
  assert.throws(() => lib.choose("../outside"));
  assert.throws(() => lib.image("../outside"));
  assert.equal(lib.snapshot().active, id);
});
test("reimport updates the content; shared images survive replacement", (t) => {
  const lib = openLibrary(setup(t));
  const a = lib.put(pack("x")),
    b = lib.put(pack("y"));
  assert.equal(a, lib.put(pack("x", "b")));
  assert.equal(lib.snapshot().pets.length, 3);
  assert.equal(lib.image(a), "data:image/webp;base64,Yg==");
  assert.equal(lib.image(b), "data:image/webp;base64,YQ==");
});
