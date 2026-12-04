"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { fromCode, fromZip } = require("../package/lib/import.cjs");
const { crc32 } = require("../package/lib/zip.cjs");

const enabled = process.env.PI_PETS_LIVE_IMPORT === "1";
const { fetchBytes } = require("../package/lib/transport.cjs");
function transport(url, maxBytes) {
  return fetchBytes(async req => {
    const response = await fetch(req.url, {headers:req.headers,redirect:req.redirect,signal:AbortSignal.timeout(req.timeoutMs)});
    const chunks = []; let total = 0;
    if (response.body) for await (const value of response.body) {
      total += value.length;
      if (total > req.maxResponseBytes) throw Error("response exceeds byte limit");
      chunks.push(value);
    }
    return {status:response.status,headers:Object.fromEntries(response.headers),bodyBase64:Buffer.concat(chunks,total).toString("base64")};
  },url,maxBytes);
}

function storedZip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = Buffer.from(file.bytes);
    const crc = crc32(data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    local.push(localHeader, name, data);
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt32LE(0x81a40000, 38);
    centralHeader.writeUInt32LE(offset, 42);
    central.push(centralHeader, name);
    offset += localHeader.length + name.length + data.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBytes, end]);
}

test("live Petdex Boba code and official ZIP", { skip: !enabled, timeout: 90000 }, async () => {
  const online = await fromCode("boba", "petdex", transport);
  assert.equal(online.id, "petdex:boba");
  assert.equal(online.name, "Boba");
  assert.equal(online.mime, "image/webp");
  assert.ok(online.bytes.length > 0 && online.bytes.length <= 4 * 1024 * 1024);

  // Petdex directly serves this ZIP from its public asset host (kept in memory).
  const officialZip = await transport("https://assets.petdex.dev/curated/boba/v2/boba.zip", 8 * 1024 * 1024);
  const packed = fromZip(officialZip);
  assert.equal(packed.name, "Boba");
  assert.equal(packed.mime, online.mime);
  assert.deepEqual(packed.bytes, online.bytes);
});

test("live Codex ikkun command and site-equivalent ZIP built from its public API assets", { skip: !enabled, timeout: 90000 }, async () => {
  // Explicit command source overrides the caller's dropdown value.
  const online = await fromCode("npx codex-pet-installer add ikkun", "petdex", transport);
  assert.equal(online.id, "codex:ikkun");
  assert.equal(online.name, "ikkun");
  assert.equal(online.mime, "image/webp");
  assert.ok(online.bytes.length > 0 && online.bytes.length <= 4 * 1024 * 1024);

  // The Codex detail page builds its ZIP in the browser from these two API files.
  const manifest = await transport("https://codex-pet.org/api/pets/ikkun/files/pet.json", 256 * 1024);
  const siteEquivalentZip = storedZip([
    { name: "pet.json", bytes: manifest },
    { name: "spritesheet.webp", bytes: online.bytes },
  ]);
  const packed = fromZip(siteEquivalentZip);
  assert.equal(packed.name, online.name);
  assert.equal(packed.mime, online.mime);
  assert.deepEqual(packed.bytes, online.bytes);

  // The Codex site also directly publishes a sample ZIP as creator documentation.
  const officialSampleZip = await transport("https://codex-pet.org/samples/happydog-sample.codex-pet.zip", 8 * 1024 * 1024);
  assert.equal(fromZip(officialSampleZip).name, "HappyDog Sample");
});
