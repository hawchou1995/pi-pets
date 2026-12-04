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

test("snapshot exposes global size plus per-pet description and source, and persists them", (t) => {
  const root = setup(t),
    lib = openLibrary(root);
  assert.equal(lib.snapshot().size, 100);
  assert.deepEqual(lib.snapshot().pets, [
    { id: "sprout", name: "Moss", revision: "builtin", description: null, source: "builtin" },
  ]);
  assert.equal(lib.size(120), true);
  const boba = lib.put({
    ...pack("petdex:boba", "b"),
    name: "Boba",
    source: "petdex",
    description: "A calm cup of boba.\u0000 Extra   words",
  });
  const zipped = lib.put({ ...pack("zip:fixture", "c"), source: "zip", description: null });
  const legacy = lib.put(pack("legacy:pet", "d"));
  const listed = Object.fromEntries(lib.snapshot().pets.map((p) => [p.id, p]));
  assert.equal(listed[boba].source, "petdex");
  assert.equal(listed[boba].description, "A calm cup of boba. Extra words");
  assert.equal(listed[zipped].source, "zip");
  assert.equal(listed[zipped].description, null);
  assert.equal(listed[legacy].source, "unknown");
  assert.equal(listed[legacy].description, null);
  assert.throws(() => lib.put({ ...pack("bad:source", "e"), source: "elsewhere" }), /Invalid pet source/);
  assert.throws(() => lib.put({ ...pack("bad:description", "f"), description: 42 }), /Invalid pet description/);
  lib.choose(boba);
  lib.bubbles(false);
  const reopened = openLibrary(root);
  assert.equal(reopened.snapshot().size, 120);
  assert.equal(reopened.snapshot().active, boba);
  assert.equal(reopened.snapshot().bubbles, false);
  assert.equal(reopened.snapshot().pets.length, 4);
  assert.equal(reopened.snapshot().pets.find((p) => p.id === boba).description, "A calm cup of boba. Extra words");
  assert.equal(reopened.snapshot().pets.find((p) => p.id === legacy).source, "unknown");
  assert.equal(reopened.snapshot().pets.find((p) => p.id === legacy).description, null);
});

test("size accepts integer percentages 60..150 and leaves the library unchanged on rejection", (t) => {
  const root = setup(t),
    lib = openLibrary(root),
    id = lib.put(pack("codex:buddy"));
  assert.equal(lib.size(60), true);
  assert.equal(lib.snapshot().size, 60);
  assert.equal(lib.size(150), true);
  assert.equal(lib.snapshot().size, 150);
  for (const bad of [59, 151, 100.5, "120", null, undefined, NaN, Infinity])
    assert.throws(() => lib.size(bad), /between 60 and 150/);
  assert.equal(lib.snapshot().size, 150);
  assert.equal(openLibrary(root).snapshot().size, 150);
  assert.equal(lib.snapshot().active, id);
  assert.equal(lib.snapshot().pets.length, 2);
});

test("old indexes without size, description, or source keep pets, selection and bubbles", (t) => {
  const root = setup(t),
    lib = openLibrary(root);
  const id = lib.put({ ...pack("petdex:deepseek", "e"), name: "大肥鱼" });
  lib.choose(id);
  lib.bubbles(false);
  const index = path.join(root, "library-v1", "pets.json");
  const old = JSON.parse(fs.readFileSync(index, "utf8"));
  delete old.size;
  for (const pet of old.pets) {
    delete pet.description;
    delete pet.source;
  }
  fs.writeFileSync(index, JSON.stringify(old));
  const reopened = openLibrary(root),
    snap = reopened.snapshot();
  assert.equal(snap.size, 100);
  assert.equal(snap.active, id);
  assert.equal(snap.bubbles, false);
  assert.equal(snap.pets.length, 2);
  assert.equal(snap.pets[1].name, "大肥鱼");
  assert.equal(snap.pets[1].source, "unknown");
  assert.equal(snap.pets[1].description, null);
  assert.equal(reopened.image(id), "data:image/webp;base64,ZQ==");
  fs.writeFileSync(index, JSON.stringify({ ...old, size: 42 }));
  assert.equal(openLibrary(root).snapshot().size, 100);
  const third = openLibrary(root);
  third.choose("sprout");
  const after = openLibrary(root);
  assert.equal(after.snapshot().active, "sprout");
  assert.equal(after.snapshot().pets.length, 2);
  assert.equal(after.snapshot().pets[1].name, "大肥鱼");
  assert.equal(after.snapshot().pets[1].source, "unknown");
  assert.equal(after.snapshot().pets[1].description, null);
});
