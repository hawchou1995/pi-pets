"use strict";

const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const test = require("node:test");
const { fromCode, fromZip, parseCode, petIdentity } = require("../package/lib/import.cjs");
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
// codex-pets.net ships the whole package as a ZIP whose manifest id may differ from the site id.
function codexZip({ id = "site-id-mismatch", name = "Guga", description, sprite = webp, spritePath = "spritesheet.webp", extraManifest = {} } = {}) {
  const petJson = Buffer.from(
    JSON.stringify({
      id,
      displayName: name,
      ...(description ? { description } : {}),
      spritesheetPath: spritePath,
      ...extraManifest,
    }),
  );
  return makeZip([
    { name: "pet.json", bytes: petJson },
    { name: spritePath, bytes: sprite },
  ]);
}

test("parseCode recognizes bare source codes, official links, and install commands", () => {
  assert.deepEqual(parseCode("boba", "petdex"), { source: "petdex", code: "boba" });
  assert.deepEqual(parseCode("https://petdex.dev/pets/boba", "petdex"), { source: "petdex", code: "boba" });
  assert.deepEqual(parseCode("https://petdex.dev/api/install/boba", "petdex"), { source: "petdex", code: "boba" });
  assert.deepEqual(parseCode("npx petdex install boba"), { source: "petdex", code: "boba" });
  for (const link of [
    "https://codex-pets.net/#/pets/guga",
    "https://codex-pets.net/share/guga",
    "https://codex-pets.net/share/guga/",
    "https://codex-pets.net/api/pets/guga",
    "https://codex-pets.net/api/pets/guga/download",
    "https://codex-pets.net/api/pets/guga/download/",
    "https://codex-pets.net/api/pets/guga/download?v=1777721201758",
    "https://codex-pets.net/#/pets/guga?utm_source=share",
  ]) {
    assert.deepEqual(parseCode(link), { source: "codex", code: "guga" });
  }
  assert.deepEqual(parseCode("$ npx codex-pets add guga"), { source: "codex", code: "guga" });
  assert.deepEqual(parseCode("npx codex-pet-installer add guga"), { source: "codex", code: "guga" });
  assert.deepEqual(parseCode("npx codex-pets add si-gemini-v2-origin"), { source: "codex", code: "si-gemini-v2-origin" });
  assert.deepEqual(parseCode("boba", "codex"), { source: "codex", code: "boba" });
  assert.deepEqual(parseCode("https://petdex.dev/pets/boba", "codex"), { source: "petdex", code: "boba" });
  assert.deepEqual(parseCode("npx codex-pet-installer add ikkun", "petdex"), { source: "codex", code: "ikkun" });
  assert.throws(() => parseCode("boba"), /requires source/);
  assert.throws(() => parseCode("https://evil.example/pets/boba", "petdex"), /official/);
  assert.throws(() => parseCode("npx petdex install ../boba", "petdex"), /invalid|enter/);
  // The retired site and every look-alike host are refused before any transport call.
  assert.throws(() => parseCode("https://codex-pet.org/zh/pets/ikkun/"), /retired/);
  assert.throws(() => parseCode("https://assets.codex-pet.org/pets/ikkun"), /retired/);
  assert.throws(() => parseCode("http://codex-pets.net/share/guga"), /HTTPS/);
  assert.throws(() => parseCode("https://codex-pets.net:8443/share/guga"), /HTTPS/);
  assert.throws(() => parseCode("https://user:pass@codex-pets.net/share/guga"), /HTTPS/);
  assert.throws(() => parseCode("https://codex-pets.net.evil.example/share/guga"), /official/);
  assert.throws(() => parseCode("https://codex-pets.net/share/..%2F..%2Fetc"), /invalid/);
  assert.throws(() => parseCode("https://codex-pets.net/api/pets/guga/files/pet.json"), /unsupported/);
  assert.throws(() => parseCode("https://codex-pets.net/share/guga/extra"), /unsupported/);
  // /share/<id>/download and a hash route on a non-root path would name two different pets.
  assert.throws(() => parseCode("https://codex-pets.net/share/guga/download"), /unsupported/);
  assert.throws(() => parseCode("https://codex-pets.net/share/guga#/pets/other"), /unsupported/);
  assert.throws(() => parseCode("https://codex-pets.net/api/pets/guga/download#/pets/other"), /unsupported/);
  assert.throws(() => parseCode("https://codex-pets.net/#/pets/guga/extra"), /unsupported/);
  // There is no /pets/<id> page on the new site; the share and hash routes are the public ones.
  assert.throws(() => parseCode("https://codex-pets.net/pets/guga"), /unsupported/);
  assert.throws(() => parseCode("https://codex-pets.net/api/pets/"), /unsupported/);
});
// codex-pets.net accepts /^[a-z0-9]+(?:-[a-z0-9]+)*$/ and sets no length limit of its own; the only
// local ceiling is the 4096-character IPC code field. A long legal id stays whole everywhere.
const LONG_CODEX_ID = "guga-" + "a".repeat(75); // 80 characters, valid upstream shape

test("Codex ids follow the upstream route shape and keep their full length", async () => {
  assert.equal(LONG_CODEX_ID.length, 80);
  assert.deepEqual(parseCode(LONG_CODEX_ID, "codex"), { source: "codex", code: LONG_CODEX_ID });
  assert.deepEqual(parseCode(`npx codex-pets add ${LONG_CODEX_ID}`), { source: "codex", code: LONG_CODEX_ID });
  assert.deepEqual(parseCode(`npx codex-pet-installer add ${LONG_CODEX_ID}`), { source: "codex", code: LONG_CODEX_ID });
  for (const link of [
    `https://codex-pets.net/share/${LONG_CODEX_ID}`,
    `https://codex-pets.net/api/pets/${LONG_CODEX_ID}`,
    `https://codex-pets.net/api/pets/${LONG_CODEX_ID}/download?v=1777721201758`,
    `https://codex-pets.net/#/pets/${LONG_CODEX_ID}`,
  ]) {
    assert.deepEqual(parseCode(link), { source: "codex", code: LONG_CODEX_ID });
  }
  // Typed case is normalised and the whole id reaches the wire request, never a shortened prefix.
  const seen = [];
  const pet = await fromCode(LONG_CODEX_ID.toUpperCase(), "codex", async (url) => {
    seen.push(url);
    return codexZip({ name: "Guga" });
  });
  assert.deepEqual(seen, [`https://codex-pets.net/api/pets/${LONG_CODEX_ID}/download`]);
  assert.equal(pet.id, petIdentity("codex", LONG_CODEX_ID));
  assert.equal(pet.id, `codex-pets.net:${LONG_CODEX_ID}`);

  // Upstream structure: single dashes between non-empty groups, never doubled or at either end.
  for (const bad of ["guga--v2", "guga-", "guga--", "-guga"]) {
    assert.throws(() => parseCode(bad, "codex"), /invalid codex pet code/);
    assert.throws(() => parseCode(`https://codex-pets.net/share/${bad}`), /invalid codex pet code/);
    assert.throws(() => parseCode(`https://codex-pets.net/api/pets/${bad}/download`), /invalid codex pet code/);
  }
  for (const bad of ["guga--v2", "guga-", "guga--"]) {
    assert.throws(() => parseCode(`npx codex-pets add ${bad}`), /invalid codex pet code/);
  }
  // A leading dash cannot start an install command, so the text is refused as a code, not a command.
  assert.throws(() => parseCode("npx codex-pets add -guga"), /requires source|invalid/);
  // 4096 characters is the local ceiling; one more is refused before any request is built.
  const maxId = "a".repeat(4096);
  assert.deepEqual(parseCode(maxId, "codex"), { source: "codex", code: maxId });
  assert.throws(() => parseCode("a".repeat(4097), "codex"), /invalid codex pet code/);
  assert.throws(() => parseCode(`https://codex-pets.net/share/${"a".repeat(4097)}`), /invalid codex pet code/);
  // Unsafe path segments stay refused.
  assert.throws(() => parseCode("https://codex-pets.net/share/..%2F..%2Fetc"), /invalid codex pet code/);

  // Petdex keeps its own 64-character cap; its slug shape allows consecutive interior hyphens, which
  // only Codex rejects, so nothing above loosened either rule.
  const dexMax = "a".repeat(64);
  assert.deepEqual(parseCode(dexMax, "petdex"), { source: "petdex", code: dexMax });
  assert.deepEqual(parseCode(`npx petdex install ${dexMax}`), { source: "petdex", code: dexMax });
  assert.throws(() => parseCode("a".repeat(65), "petdex"), /invalid petdex pet code/);
  assert.deepEqual(parseCode("boba--v2", "petdex"), { source: "petdex", code: "boba--v2" });
  assert.throws(() => parseCode(`https://petdex.dev/pets/${"a".repeat(65)}`), /invalid petdex pet code/);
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


test("fromCode follows the codex-pets.net ZIP download and binds identity to the requested site id", async () => {
  const calls = [];
  const archive = codexZip({ id: "manifest-only-id", name: "Guga", description: "Sleepy guga." });
  const transport = async (url, maxBytes) => {
    calls.push({ url, maxBytes });
    assert.equal(url, "https://codex-pets.net/api/pets/guga/download");
    return archive;
  };
  const viaLink = await fromCode("https://codex-pets.net/#/pets/guga", undefined, transport);
  assert.deepEqual(
    { id: viaLink.id, name: viaLink.name, mime: viaLink.mime, source: viaLink.source, description: viaLink.description },
    { id: "codex-pets.net:guga", name: "Guga", mime: "image/webp", source: "codex", description: "Sleepy guga." },
  );
  assert.deepEqual(viaLink.bytes, webp);
  assert.deepEqual(calls.map((call) => call.maxBytes), [8 * 1024 * 1024]);
  assert.notEqual(viaLink.id, "codex:guga");
  assert.notEqual(viaLink.id, "petdex:guga");

  // The share link, a download link carrying a cache-busting query and the official command all
  // resolve to the same stable identity, and the wire request is always rebuilt from the id alone.
  for (const input of [
    "https://codex-pets.net/share/guga",
    "https://codex-pets.net/api/pets/guga/download?v=1777721201758",
    "npx codex-pets add guga",
  ]) {
    assert.equal((await fromCode(input, undefined, transport)).id, viaLink.id);
  }
  assert.deepEqual(calls.map((call) => call.url), Array(4).fill("https://codex-pets.net/api/pets/guga/download"));
});

test("Petdex and codex-pets.net keep same-named pets apart", async () => {
  const script = Buffer.from([
    "https://assets.petdex.dev/curated/guga/petjson.json",
    "https://assets.petdex.dev/curated/guga/sprite.webp",
  ].join("\n"));
  const petdex = await fromCode("guga", "petdex", async (url) => {
    if (url === "https://petdex.dev/api/install/guga") return script;
    if (url.endsWith(".json")) return manifest("Guga");
    return webp;
  });
  const codex = await fromCode("guga", "codex", async () => codexZip({ name: "Guga" }));
  assert.equal(petdex.id, "petdex:guga");
  assert.equal(codex.id, "codex-pets.net:guga");
  assert.notEqual(petdex.id, codex.id);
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

  const codex = await fromCode("ikkun", "codex", async () => codexZip({
    id: "site-ikkun-id",
    name: "Ikkun",
    extraManifest: { summary: "Codex summary" },
  }));
  assert.equal(codex.id, "codex-pets.net:ikkun");
  assert.equal(codex.source, "codex");
  assert.equal(codex.description, "Codex summary");
});

test("petIdentity is the single identity input for imports and catalog tiles", () => {
  assert.equal(petIdentity("petdex", "guga"), "petdex:guga");
  assert.equal(petIdentity("codex", "guga"), "codex-pets.net:guga");
  assert.equal(petIdentity("codex", " Guga "), "codex-pets.net:guga");
  assert.notEqual(petIdentity("codex", "guga"), "codex:guga");
  assert.throws(() => petIdentity("zip", "guga"), /source/);
});

test("codex-pets.net downloads are validated as archives before anything reaches the library", async () => {
  const reject = (archive, pattern) =>
    assert.rejects(() => fromCode("guga", "codex", async () => archive), pattern);
  await reject(Buffer.alloc(8 * 1024 * 1024 + 1), /response exceeds/);
  await reject(Buffer.from("not a zip"), /invalid ZIP/);
  await reject(makeZip([{ name: "spritesheet.webp", bytes: webp }]), /exactly one pet.json/);
  await reject(makeZip([
    { name: "pet.json", bytes: manifest("Guga", "../spritesheet.webp") },
    { name: "spritesheet.webp", bytes: webp },
  ]), /unsafe|escapes/);
  await reject(makeZip([
    { name: "pet.json", bytes: manifest("Guga") },
    { name: "art/spritesheet.webp", bytes: webp },
  ]), /spritesheet not found/);
  await reject(makeZip([
    { name: "pet.json", bytes: manifest("Guga") },
    { name: "spritesheet.webp", bytes: makeWebp(1536, 2080) },
  ]), /canvas/);
  await reject(makeZip([
    { name: "pet.json", bytes: manifest("Guga") },
    { name: "spritesheet.webp", bytes: webp, method: 12 },
  ]), /compression method/);
  await assert.rejects(
    () => fromCode("guga", "codex", async () => { throw new Error("HTTP 500"); }),
    /download failed for codex-pets\.net: HTTP 500/,
  );
  // The retired site never gets a request, so a stale link cannot write or read anything.
  const seen = [];
  await assert.rejects(
    () => fromCode("https://codex-pet.org/zh/pets/ikkun/", undefined, async (url) => { seen.push(url); return webp; }),
    /retired/,
  );
  assert.deepEqual(seen, []);
});

test("codex-pets.net packages may nest their spritesheet under their own folder", async () => {
  const nested = await fromCode("si-gemini-v2-origin", "codex", async () => makeZip([
    { name: "pack/", bytes: Buffer.alloc(0) },
    { name: "pack/pet.json", bytes: manifest("Gemini Origin", "art/sheet.webp") },
    { name: "pack/art/sheet.webp", bytes: webp },
  ]));
  assert.equal(nested.id, "codex-pets.net:si-gemini-v2-origin");
  assert.equal(nested.name, "Gemini Origin");
  assert.deepEqual(nested.bytes, webp);
});
