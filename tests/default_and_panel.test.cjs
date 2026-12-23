"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { openLibrary } = require("../package/lib/library.cjs");
const { DEFAULT_PET, fetchDefaultPet } = require("../package/lib/default-pet.cjs");
const { onLoad, onUnload, onPanelInvoke } = require("../package/main.js");
function setup(t) {
  const root = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), "pet-default-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
test("default migrates old Moss, reuses cached Deepseek, and honors later selection of Moss", (t) => {
  const root = setup(t);
  const lib = openLibrary(root);
  assert.equal(lib.needsDefault(), true);
  const id = lib.put({ ...DEFAULT_PET, name: "deepseek酱", bytes: Buffer.from("fixture") });
  const index = path.join(root, "library-v1", "pets.json");
  const old = { ...JSON.parse(fs.readFileSync(index, "utf8")), active: "sprout", bubbles: false };
  delete old.manualSelection;
  delete old.size;
  for (const pet of old.pets) {
    delete pet.description;
    delete pet.source;
  }
  fs.writeFileSync(index, JSON.stringify(old));
  const upgraded = openLibrary(root);
  assert.equal(upgraded.snapshot().size, 100);
  assert.equal(upgraded.snapshot().pets[0].source, "builtin");
  assert.equal(upgraded.snapshot().pets[1].source, "unknown");
  assert.equal(upgraded.snapshot().pets[1].description, null);
  assert.equal(upgraded.selectCachedDefault(DEFAULT_PET), true);
  assert.equal(upgraded.snapshot().active, id);
  assert.equal(upgraded.snapshot().pets[1].name, "大肥鱼");
  assert.equal(upgraded.snapshot().pets[1].source, "petdex");
  assert.equal(upgraded.snapshot().bubbles, false);
  upgraded.choose("sprout");
  const reopened = openLibrary(root);
  assert.equal(reopened.selectCachedDefault(DEFAULT_PET), false);
  assert.equal(reopened.snapshot().active, "sprout");
  assert.equal(reopened.snapshot().size, 100);
  assert.equal(reopened.snapshot().pets[1].source, "petdex");
});
test("an already selected cached default gains the known Petdex source without changing selection", (t) => {
  const root = setup(t);
  const lib = openLibrary(root);
  const id = lib.put({ ...DEFAULT_PET, name: "大肥鱼", bytes: Buffer.from("fixture") });
  lib.choose(id);
  const index = path.join(root, "library-v1", "pets.json");
  const old = JSON.parse(fs.readFileSync(index, "utf8"));
  delete old.pets[0].source;
  fs.writeFileSync(index, JSON.stringify(old));
  const upgraded = openLibrary(root);
  assert.equal(upgraded.snapshot().pets[1].source, "unknown");
  assert.equal(upgraded.identifyCachedDefault(DEFAULT_PET), true);
  assert.equal(upgraded.snapshot().active, id);
  assert.equal(upgraded.snapshot().pets[1].source, "petdex");
  assert.equal(upgraded.snapshot().pets[1].name, "大肥鱼");
  assert.equal(openLibrary(root).snapshot().pets[1].source, "petdex");
});
test("default rejects changed bytes", async () => {
  await assert.rejects(fetchDefaultPet(async () => Buffer.from("changed")), /verified version/);
});
test("startup leaves widget quiet, one request opens one window and a new window opens the book", async (t) => {
  const root = setup(t);
  let run;
  const opened = [];
  global.pi = {
    plugin: {getDataPath:async()=>root,getManifest:()=>({permissions:[]})},
    events: {on(){},off(){}},
    commands: {register: async c => {run=c.run;},unregister:async()=>{}},
    ui: {openPanel:async value => {opened.push(value);}},
  };
  try {
    await onLoad();
    const state = await onPanelInvoke("pet.state");
    assert.equal(state.size, 100);
    assert.deepEqual(state.pets[0], { id: "sprout", name: "Moss", revision: "builtin", description: null, source: "builtin" });
    assert.equal(await onPanelInvoke("pet.size", { percent: 125 }), true);
    assert.equal((await onPanelInvoke("pet.state")).size, 125);
    await assert.rejects(() => onPanelInvoke("pet.size", { percent: 200 }), /between 60 and 150/);
    await assert.rejects(() => onPanelInvoke("pet.size", { percent: "125" }), /between 60 and 150/);
    await assert.rejects(() => onPanelInvoke("pet.size", {}), /between 60 and 150/);
    assert.equal((await onPanelInvoke("pet.state")).size, 125);
    assert.equal(openLibrary(root).snapshot().size, 125);
    assert.deepEqual(await onPanelInvoke("pet.attach"), {openBook:false,openRequest:0,sessionCards:[]});
    await run();
    assert.equal((await onPanelInvoke("pet.state")).openRequest,1);
    // The widget was already attached, so the command reached it through its poll: the attach of
    // that same window - a reconnect - never replays the request as a fresh book.
    assert.deepEqual(await onPanelInvoke("pet.attach"), {openBook:false,openRequest:1,sessionCards:[]});
    // The command reached the running widget instead of asking the host for the window again.
    assert.equal(opened.length, 1);
    // A pet that is gone is restored by the next command, and that new window opens its book once.
    assert.equal(await onPanelInvoke("pet.detach"), true);
    await run();
    assert.deepEqual(await onPanelInvoke("pet.attach"), {openBook:true,openRequest:2,sessionCards:[]});
    assert.deepEqual(await onPanelInvoke("pet.attach"), {openBook:false,openRequest:2,sessionCards:[]});
    assert.equal(opened.length, 2);
  } finally {
    await onUnload();
    delete global.pi;
  }
});
