"use strict";

const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const test = require("node:test");
const { fromCode, fromZip, parseCode } = require("../package/lib/import.cjs");
const { crc32 } = require("../package/lib/zip.cjs");
const { MAX_DESCRIPTION } = require("../package/lib/atlas.cjs");

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([header, typeBytes, data, crc]);
}

function makePng(width = 1536, height = 1872) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rowBytes = width * 4 + 1;
  const raw = Buffer.alloc(rowBytes * height);
  const imageData = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", imageData),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeWebp(width = 1536, height = 1872) {
  const image = Buffer.alloc(8);
  image[0] = 0x2f;
  image.writeUInt32LE(((height - 1) << 14) | (width - 1), 1);
  image[5] = 0x00;
  image[6] = 0x00;
  const chunk = Buffer.alloc(8 + image.length);
  chunk.write("VP8L", 0, "ascii");
  chunk.writeUInt32LE(image.length, 4);
  image.copy(chunk, 8);
  const body = Buffer.concat([Buffer.from("WEBP", "ascii"), chunk]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function makeZip(items, { method = 8, corruptCrc = false } = {}) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const item of items) {
    const name = Buffer.from(item.name, "utf8");
    const data = Buffer.isBuffer(item.bytes) ? item.bytes : Buffer.from(item.bytes || "");
    const entryMethod = item.name.endsWith("/") ? 0 : item.method === undefined ? method : item.method;
    const compressed = item.name.endsWith("/") ? Buffer.alloc(0) : entryMethod === 8 ? zlib.deflateRawSync(data) : Buffer.from(data);
    let crc = crc32(data);
    if (corruptCrc && item.name === corruptCrc) crc ^= 0x01020304;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(entryMethod, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(entryMethod, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(item.name.endsWith("/") ? 0x41ed0010 : 0x81a40000, 38);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, name);
    localOffset += local.length + name.length + compressed.length;
  }
  const centralBytes = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralBytes, eocd]);
}

const png = makePng();
const webp = makeWebp();

function manifest(name, sprite = "spritesheet.webp") {
  return Buffer.from(JSON.stringify({ id: "pet", displayName: name, spritesheetPath: sprite }));
}

test("parseCode recognizes bare source codes, official detail URLs, and install commands", () => {
  assert.deepEqual(parseCode("boba", "petdex"), { source: "petdex", code: "boba" });
  assert.deepEqual(parseCode("https://petdex.dev/pets/boba", "petdex"), { source: "petdex", code: "boba" });
  assert.deepEqual(parseCode("https://petdex.dev/api/install/boba", "petdex"), { source: "petdex", code: "boba" });
  assert.deepEqual(parseCode("npx petdex install boba"), { source: "petdex", code: "boba" });
  assert.deepEqual(parseCode("https://codex-pet.org/zh/pets/ikkun/"), { source: "codex", code: "ikkun" });
  assert.deepEqual(parseCode("$ npx codex-pet-installer add ikkun"), { source: "codex", code: "ikkun" });
  assert.deepEqual(parseCode("npx codex-pets add ikkun"), { source: "codex", code: "ikkun" });
  assert.throws(() => parseCode("boba"), /requires source/);
  assert.throws(() => parseCode("https://evil.example/pets/boba", "petdex"), /official/);
  assert.deepEqual(parseCode("boba", "codex"), { source: "codex", code: "boba" });
  assert.deepEqual(parseCode("https://petdex.dev/pets/boba", "codex"), { source: "petdex", code: "boba" });
  assert.deepEqual(parseCode("npx codex-pet-installer add ikkun", "petdex"), { source: "codex", code: "ikkun" });
  assert.throws(() => parseCode("npx petdex install ../boba", "petdex"), /invalid|enter/);
});

test("fromCode follows Petdex public installer URLs without executing its script", async () => {
  const script = Buffer.from([
    "# Petdex installer",
    "$slug = 'boba'",
    "Invoke-WebRequest -Uri 'https://assets.petdex.dev/curated/boba/petjson-v2.json'",
    "Invoke-WebRequest -Uri 'https://assets.petdex.dev/curated/boba/sprite-v2.png'",
  ].join("\n"));
  const responses = new Map([
    ["https://petdex.dev/api/install/boba", script],
    ["https://assets.petdex.dev/curated/boba/petjson-v2.json", manifest("Boba", "spritesheet.png")],
    ["https://assets.petdex.dev/curated/boba/sprite-v2.png", png],
  ]);
  const calls = [];
  const result = await fromCode("npx petdex install boba", undefined, async (url, maxBytes) => {
    calls.push({ url, maxBytes });
    assert.ok(responses.has(url), `unexpected URL ${url}`);
    return responses.get(url);
  });
  assert.equal(result.id, "petdex:boba");
  assert.equal(result.name, "Boba");
  assert.equal(result.mime, "image/png");
  assert.equal(result.bytes, png);
  assert.deepEqual(calls.map((call) => call.maxBytes), [128 * 1024, 256 * 1024, 4 * 1024 * 1024]);
  assert.ok(calls.every((call) => new URL(call.url).protocol === "https:"));
});
test("fromCode enforces transport-provided response caps", async () => {
  await assert.rejects(
    () => fromCode("boba", "petdex", async (_url, maxBytes) => Buffer.alloc(maxBytes + 1)),
    /response exceeds/,
  );
});


test("fromCode follows Codex API and namespaces same-named pets by source", async () => {
  const responses = new Map([
    ["https://codex-pet.org/api/pets/ikkun", Buffer.from(JSON.stringify({ pet: { slug: "ikkun", name: "Ikkun" } }))],
    ["https://codex-pet.org/api/pets/ikkun/files/pet.json", manifest("Ikkun")],
    ["https://codex-pet.org/api/pets/ikkun/files/spritesheet.webp", webp],
  ]);
  const result = await fromCode("https://codex-pet.org/zh/pets/ikkun/", undefined, async (url) => responses.get(url));
  assert.deepEqual({ id: result.id, name: result.name, mime: result.mime, bytes: result.bytes }, {
    id: "codex:ikkun", name: "Ikkun", mime: "image/webp", bytes: webp,
  });
  assert.notEqual(result.id, "petdex:ikkun");
});

test("fromZip accepts stored and deflated nested packages and isolates identity by archive hash", () => {
  const archive = makeZip([
    { name: "bundle/", bytes: Buffer.alloc(0) },
    { name: "bundle/art/", bytes: Buffer.alloc(0) },
    { name: "bundle/pet.json", bytes: manifest("Nested Pet", "art/spritesheet.png") },
    { name: "bundle/art/spritesheet.png", bytes: png },
    { name: "LICENSE.txt", bytes: "fixture only" },
  ]);
  const pet = fromZip(archive);
  assert.match(pet.id, /^zip:[a-f0-9]{64}$/);
  assert.equal(pet.name, "Nested Pet");
  assert.equal(pet.mime, "image/png");
  assert.deepEqual(pet.bytes, png);
  assert.equal(fromZip(archive).id, pet.id);

  const stored = makeZip([
    { name: "pet.json", bytes: manifest("Stored Pet") },
    { name: "spritesheet.webp", bytes: webp },
  ], { method: 0 });
  assert.equal(fromZip(stored).mime, "image/webp");
  assert.notEqual(fromZip(stored).id, pet.id);
});

test("ZIP rejects traversal, duplicates, ambiguous manifests, corruption, bombs and unsupported methods", () => {
  const validManifest = manifest("Bad Pack");
  assert.throws(() => fromZip(makeZip([
    { name: "../pet.json", bytes: validManifest },
    { name: "spritesheet.webp", bytes: webp },
  ])), /unsafe|absolute/);
  assert.throws(() => fromZip(makeZip([
    { name: "pet.json", bytes: validManifest },
    { name: "PET.JSON", bytes: validManifest },
    { name: "spritesheet.webp", bytes: webp },
  ])), /duplicate|exactly one/);
  assert.throws(() => fromZip(makeZip([
    { name: "a/pet.json", bytes: validManifest },
    { name: "b/pet.json", bytes: validManifest },
    { name: "spritesheet.webp", bytes: webp },
  ])), /exactly one/);
  assert.throws(() => fromZip(makeZip([
    { name: "pet.json", bytes: validManifest },
    { name: "spritesheet.webp", bytes: webp },
  ], { corruptCrc: "spritesheet.webp" })), /CRC|differ/);
  const badPayload = makeZip([
    { name: "pet.json", bytes: validManifest },
    { name: "spritesheet.webp", bytes: webp },
  ], { method: 0 });
  const spriteOffset = 30 + Buffer.byteLength("pet.json") + validManifest.length + 30 + Buffer.byteLength("spritesheet.webp");
  badPayload[spriteOffset] ^= 0x01;
  assert.throws(() => fromZip(badPayload), /CRC mismatch/);
  assert.throws(() => fromZip(makeZip([
    { name: "pet.json", bytes: validManifest },
    { name: "spritesheet.webp", bytes: webp },
    { name: "huge.bin", bytes: Buffer.alloc(9 * 1024 * 1024) },
  ])), /expanded archive exceeds/);
  assert.throws(() => fromZip(makeZip([
    { name: "pet.json", bytes: validManifest },
    { name: "spritesheet.webp", bytes: Buffer.alloc(4 * 1024 * 1024 + 1) },
  ])), /at most 4 MiB/);
  assert.throws(() => fromZip(makeZip([
    { name: "pet.json", bytes: validManifest },
    { name: "spritesheet.webp", bytes: webp, method: 12 },
  ])), /compression method/);
  assert.throws(() => fromZip(Buffer.alloc(8 * 1024 * 1024 + 1)), /exceeds 8 MiB/);
});

test("ZIP rejects unsafe manifest asset paths and image canvas or container damage", () => {
  assert.throws(() => fromZip(makeZip([
    { name: "pet.json", bytes: manifest("Escape", "../spritesheet.webp") },
    { name: "spritesheet.webp", bytes: webp },
  ])), /unsafe|escapes/);
  assert.throws(() => fromZip(makeZip([
    { name: "pet.json", bytes: manifest("Bad Canvas") },
    { name: "spritesheet.webp", bytes: makeWebp(1536, 2080) },
  ])), /canvas/);
  const damaged = Buffer.from(png);
  damaged[damaged.length - 5] ^= 0xff;
  assert.throws(() => fromZip(makeZip([
    { name: "pet.json", bytes: manifest("Damaged PNG", "spritesheet.png") },
    { name: "spritesheet.png", bytes: damaged },
  ])), /CRC|PNG/);
});

function manifestWith(extra, name = "Pet", sprite = "spritesheet.webp") {
  return Buffer.from(JSON.stringify({ id: "pet", displayName: name, spritesheetPath: sprite, ...extra }));
}

test("ZIP imports carry a sanitized manifest description and only a reliable ecosystem source", () => {
  const pack = (petManifest) =>
    makeZip([
      { name: "pet.json", bytes: petManifest },
      { name: "spritesheet.webp", bytes: webp },
    ]);
  const described = fromZip(pack(manifestWith({ description: "A sleepy desktop cat.\u0001  Purrs softly." }, "Sleepy")));
  assert.equal(described.description, "A sleepy desktop cat. Purrs softly.");
  assert.equal(described.source, "zip");
  assert.equal(described.name, "Sleepy");
  assert.match(described.id, /^zip:[a-f0-9]{64}$/);

  assert.equal(fromZip(pack(manifestWith({ summary: "Summary text" }, "Summary Pet"))).description, "Summary text");
  const nested = fromZip(pack(manifestWith({ metadata: { description: "Nested description", source: "petdex" } }, "Nested")));
  assert.equal(nested.description, "Nested description");
  assert.equal(nested.source, "petdex");
  assert.equal(fromZip(pack(manifestWith({ source: "Codex" }, "Codex Pet"))).source, "codex");
  assert.equal(fromZip(pack(manifestWith({ source: "boba" }, "No Source"))).source, "zip");
  const bare = fromZip(pack(manifestWith({}, "Bare")));
  assert.equal(bare.description, null);
  assert.equal(bare.source, "zip");
  assert.equal(fromZip(pack(manifestWith({ description: "x".repeat(400) }, "Long"))).description.length, MAX_DESCRIPTION);
});

test("code imports carry their source and a sanitized manifest description", async () => {
  const script = Buffer.from([
    "https://assets.petdex.dev/curated/boba/petjson.json",
    "https://assets.petdex.dev/curated/boba/sprite.webp",
  ].join("\n"));
  const petdex = await fromCode("boba", "petdex", async (url) => {
    if (url === "https://petdex.dev/api/install/boba") return script;
    if (url.endsWith(".json")) return manifestWith({ description: "Petdex description" }, "Boba");
    return webp;
  });
  assert.equal(petdex.id, "petdex:boba");
  assert.equal(petdex.source, "petdex");
  assert.equal(petdex.description, "Petdex description");

  const codex = await fromCode("ikkun", "codex", async (url) => {
    if (url === "https://codex-pet.org/api/pets/ikkun") {
      return Buffer.from(JSON.stringify({ pet: { slug: "ikkun", name: "Ikkun" } }));
    }
    if (url.endsWith("/pet.json")) return manifestWith({ summary: "Codex summary" }, "Ikkun");
    return webp;
  });
  assert.equal(codex.id, "codex:ikkun");
  assert.equal(codex.source, "codex");
  assert.equal(codex.description, "Codex summary");
});
