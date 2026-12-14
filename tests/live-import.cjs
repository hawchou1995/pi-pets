"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { fromCode, fromZip } = require("../package/lib/import.cjs");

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

// codex-pets.net publishes exactly one ZIP per pet (pet.json plus its spritesheet), so the live run
// fetches that archive at most once per pet and re-reads the same bytes for every way a pet can be
// named. Nothing is assembled from separate API files any more.
const archives = new Map(), fetches = new Map();
function downloadOnce(url) {
  if (!archives.has(url)) {
    fetches.set(url, (fetches.get(url) || 0) + 1);
    archives.set(url, transport(url, 8 * 1024 * 1024));
  }
  return archives.get(url);
}

// The importer must rebuild the wire request from the validated site id alone, so a named pet costs
// one GET regardless of which link or command named it.
function siteTransport(expected) {
  const urls = [];
  return {
    urls,
    send: async (url, maxBytes) => {
      urls.push(url);
      assert.equal(url, expected, "the download URL is rebuilt from the site id");
      assert.ok(maxBytes <= 8 * 1024 * 1024);
      return downloadOnce(url);
    },
  };
}

async function codexPack(code) {
  const url = `https://codex-pets.net/api/pets/${code}/download`;
  const raw = await downloadOnce(url);
  return { url, raw, packed: fromZip(raw) };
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

test("live Codex Pets guga ZIP: page, share link and official command name one package", { skip: !enabled, timeout: 120000 }, async () => {
  const { url, raw, packed } = await codexPack("guga");
  // fromZip reads the manifest as data; only the source-qualified identity distinguishes the sites.
  assert.equal(packed.mime, "image/webp");
  assert.ok(raw.length <= 8 * 1024 * 1024);
  assert.ok(packed.bytes.length > 0 && packed.bytes.length <= 4 * 1024 * 1024);
  // guga is 咕嘎 on the site; the manifest name wins over the id.
  assert.match(packed.name, /guga|咕嘎/i);
  assert.ok(packed.id.startsWith("zip:"), "a bare ZIP keeps its archive-hash identity");

  for (const [input, source] of [
    ["guga", "codex"],
    ["https://codex-pets.net/#/pets/guga", undefined],
    ["https://codex-pets.net/share/guga", "codex"],
    // The command outranks the caller's dropdown, exactly like the Petdex command does.
    ["npx codex-pets add guga", "petdex"],
  ]) {
    const wire = siteTransport(url);
    const online = await fromCode(input, source, wire.send);
    assert.deepEqual(wire.urls, [url], JSON.stringify(input));
    assert.equal(online.id, "codex-pets.net:guga");
    assert.notEqual(online.id, "codex:guga");
    assert.equal(online.source, "codex");
    assert.equal(online.name, packed.name);
    assert.equal(online.mime, packed.mime);
    assert.deepEqual(online.bytes, packed.bytes);
    console.log("PASS", JSON.stringify(input), "->", online.id, online.name, packed.bytes.length, "bytes");
  }
  assert.equal(fetches.get(url), 1, "one archive per pet, however it was named");
});

test("live Codex Pets si-gemini-v2-origin ZIP matches the same package read directly", { skip: !enabled, timeout: 120000 }, async () => {
  const { url, raw, packed } = await codexPack("si-gemini-v2-origin");
  // The archive is read as data here too, exactly like a manual ZIP import.
  assert.equal(packed.mime, "image/webp");
  assert.ok(raw.length <= 8 * 1024 * 1024);
  // The 11-row atlas (1536x2288) must pass the same geometry checks as a manual import.
  assert.ok(packed.bytes.length > 0 && packed.bytes.length <= 4 * 1024 * 1024);
  assert.ok(packed.name.length > 0);

  const wire = siteTransport(url);
  const online = await fromCode("npx codex-pets add si-gemini-v2-origin", undefined, wire.send);
  assert.deepEqual(wire.urls, [url]);
  assert.equal(online.id, "codex-pets.net:si-gemini-v2-origin");
  assert.notEqual(online.id, `codex:${online.id.split(":").pop()}`);
  assert.equal(online.name, packed.name);
  assert.equal(online.mime, packed.mime);
  assert.deepEqual(online.bytes, packed.bytes);
  console.log("PASS codex-pets.net:si-gemini-v2-origin", online.name, packed.bytes.length, "bytes");
});
