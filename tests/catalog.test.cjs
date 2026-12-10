"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createCatalog } = require("../package/lib/catalog.cjs");
const { fromCode } = require("../package/lib/import.cjs");
const { onLoad, onUnload, onPanelInvoke: call } = require("../package/main.js");

const json = value => Buffer.from(JSON.stringify(value));
const dexRow = n => ({
  slug: "cat-" + n, displayName: "Cat " + n, submittedBy: { name: "Kit" },
  description: "A cat", spritesheetPath: "https://assets.petdex.dev/cat.webp",
});

test("Petdex search encodes the query and pages by integer cursor, not offset", async () => {
  const calls = [];
  const catalog = createCatalog(async raw => {
    const url = new URL(raw);
    calls.push(url);
    assert.equal(url.origin + url.pathname, "https://petdex.dev/api/pets/search");
    assert.equal(url.searchParams.get("q"), "A&B 猫");
    assert.equal(url.searchParams.get("limit"), "24");
    assert.equal(url.searchParams.has("offset"), false);
    const cursor = Number(url.searchParams.get("cursor"));
    return json({ pets: Array.from({ length: cursor ? 1 : 24 }, (_, i) => dexRow(cursor + i)),
      nextCursor: cursor ? null : 24 });
  });
  const args = { source: "petdex", query: "A&B 猫" };
  const first = await catalog(args);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.items[0], { slug: "cat-0", name: "Cat 0", author: "Kit",
    description: "A cat", image: "https://assets.petdex.dev/cat.webp" });
  const last = await catalog({ ...args, page: 1 });
  assert.equal(last.items[0].slug, "cat-24");
  assert.equal(last.hasMore, false);
  assert.deepEqual(await catalog(args), first);
  assert.deepEqual(calls.map(u => u.searchParams.get("cursor")), ["0", "24"]);
});

test("Petdex browses the paged search endpoint so every page carries descriptions", async () => {
  const calls = [];
  const rows = Array.from({ length: 25 }, (_, n) => ({ ...dexRow(n), spritesheetUrl: "/cat.webp" }));
  rows.push({ slug: "../outside" });
  rows[1].slug = rows[0].slug; // a duplicated row is one card, not two
  rows[24].spritesheetUrl = "https://petdex.dev.example/cat.webp";
  const catalog = createCatalog(async raw => {
    const url = new URL(raw);
    calls.push(url);
    assert.equal(url.origin + url.pathname, "https://petdex.dev/api/pets/search");
    assert.equal(url.searchParams.has("q"), false);
    assert.equal(url.searchParams.get("limit"), "24");
    const start = Number(url.searchParams.get("cursor"));
    return json({ pets: rows.slice(start, start + 24), total: rows.length,
      nextCursor: start + 24 < rows.length ? start + 24 : null });
  });
  const args = { source: "petdex", query: "" };
  const first = await catalog(args);
  assert.equal(first.items.length, 23);
  assert.equal(first.items[0].image, "https://petdex.dev/cat.webp");
  assert.equal(first.hasMore, true);
  const last = await catalog({ ...args, page: 1 });
  assert.equal(last.items.length, 1);
  assert.equal(last.items[0].slug, "cat-24");
  assert.equal(last.items[0].image, null);
  assert.equal(last.hasMore, false);
  assert.deepEqual(await catalog({ ...args, page: 2 }), { items: [], hasMore: false });
  assert.deepEqual(calls.map(u => u.searchParams.get("cursor")), ["0", "24", "48"]);
});

test("Petdex drops a repeated boundary card without changing the next cursor", async () => {
  const offsets = [];
  const catalog = createCatalog(async raw => {
    const offset = Number(new URL(raw).searchParams.get("cursor"));
    offsets.push(offset);
    return json({ pets: [dexRow(offset ? offset - 1 : 0), dexRow(offset + 23)], total: 72 });
  });
  const slugs = async page => (await catalog({ source: "petdex", page })).items.map(i => i.slug);
  assert.deepEqual(await slugs(0), ["cat-0", "cat-23"]);
  assert.deepEqual(await slugs(1), ["cat-47"]);
  assert.deepEqual(await slugs(2), ["cat-71"]);
  assert.deepEqual(await slugs(1), ["cat-47"]);
  assert.deepEqual(offsets, [0, 24, 48]);
});

test("community authors arrive as records, plain strings, or serialized records", async () => {
  const rows = [
    { slug: "rec", displayName: "Rec", submittedBy: { name: "Kit", imageUrl: "https://img.example/k" }, description: "a" },
    { slug: "str", displayName: "Str", submittedBy: "Alex", description: "b" },
    { slug: "old", displayName: "Old", submittedBy: "@{name=Zed; imageUrl=https://img.example/z}", description: "c" },
    { slug: "none" },
  ];
  const catalog = createCatalog(async () => json({ pets: rows, total: rows.length, nextCursor: null }));
  const { items, hasMore } = await catalog({ source: "petdex" });
  assert.deepEqual(items.map(item => item.author), ["Kit", "Alex", "Zed", ""]);
  assert.deepEqual(items.map(item => item.name), ["Rec", "Str", "Old", "none"]);
  // A missing blurb stays missing: the page adds its own placeholder, the catalog never invents text.
  assert.deepEqual(items.map(item => item.description), ["a", "b", "c", ""]);
  assert.equal(hasMore, false);
});

test("a page ends on total, a numeric cursor, or the row count, never on an empty cursor", async () => {
  const rows = n => Array.from({ length: n }, (_, i) => dexRow(i));
  const ends = async payload => {
    const catalog = createCatalog(async () => json(payload));
    return (await catalog({ source: "petdex", page: 0 })).hasMore;
  };
  assert.equal(await ends({ pets: rows(24), nextCursor: "" }), false);
  assert.equal(await ends({ pets: rows(24), nextCursor: "0" }), false);
  assert.equal(await ends({ pets: rows(24), nextCursor: 24 }), true);
  assert.equal(await ends({ pets: rows(24), nextCursor: 0 }), false);
  assert.equal(await ends({ pets: rows(24), total: 25 }), true);
  assert.equal(await ends({ pets: rows(23), total: 24 }), true);
  assert.equal(await ends({ pets: rows(23), total: 23 }), false);
  assert.equal(await ends({ pets: rows(24) }), true);
  assert.equal(await ends({ pets: rows(3) }), false);
});

test("Codex shares one in-flight index across local filters, pages and tags, then refreshes", async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({
    slug: "kit-" + i, name: "Kit", creator: "Alex", description: "Friendly",
    tags: i === 24 ? ["Calico"] : [], image_url: "/kit.png",
  }));
  let calls = 0, clock = 1;
  const catalog = createCatalog(async url => {
    assert.equal(url, "https://codex-pet.org/api/pets");
    calls++;
    return json(rows);
  }, () => clock);
  const search = (query, page = 0) => catalog({ source: "codex", query, page });
  const [first, last] = await Promise.all([search("AlEx"), search("FRIENDLY", 1)]);
  assert.equal(first.items.length, 24);
  assert.equal(first.hasMore, true);
  assert.deepEqual(last, { items: [{ slug: "kit-24", name: "Kit", author: "Alex",
    description: "Friendly", image: "https://codex-pet.org/kit.png" }], hasMore: false });
  assert.deepEqual(await search("calico"), last);
  assert.equal(calls, 1);
  clock += 6 * 60_000;
  await search("kit");
  assert.equal(calls, 2);
});

test("Codex lists one card per slug and never repeats a row across pages", async () => {
  const rows = Array.from({ length: 26 }, (_, i) => ({
    slug: "kit-" + (i === 24 ? 5 : i), name: "Kit " + i, creator: "Alex", description: "Friendly",
    image_url: "/kit.png",
  }));
  const catalog = createCatalog(async () => json(rows));
  const first = await catalog({ source: "codex" });
  const second = await catalog({ source: "codex", page: 1 });
  assert.equal(first.items.length, 24);
  assert.equal(second.items.length, 1);
  assert.equal(second.items[0].slug, "kit-25");
  assert.equal(second.hasMore, false);
  const seen = [...first.items, ...second.items].map(item => item.slug);
  assert.equal(new Set(seen).size, seen.length);
});

test("catalog rejects invalid input before transport, caps responses, and limits cache misses", async () => {
  let calls = 0, clock = 0;
  const catalog = createCatalog(async () => { calls++; return json({ pets: [] }); }, () => clock);
  for (const args of [{ source: "__proto__" }, { source: "petdex", page: -1 },
    { source: "petdex", page: 1.5 }, { source: "codex", query: {} }])
    await assert.rejects(catalog(args));
  assert.equal(calls, 0);
  const search = query => catalog({ source: "petdex", query });
  for (let n = 0; n < 16; n++) await search("q" + n);
  await assert.rejects(search("fresh"), /rate limit/);
  await search("q0");
  assert.equal(calls, 16);
  clock += 10_001;
  await search("fresh");
  assert.equal(calls, 17);
  const oversized = createCatalog(async (_url, cap) => Buffer.alloc(cap + 1));
  await assert.rejects(oversized({ source: "petdex", query: "x" }), /response size/);
});

test("Petdex keeps its own order until a rank is picked, then pages that rank", async () => {
  const urls = [];
  const catalog = createCatalog(async raw => {
    const url = new URL(raw);
    urls.push(url);
    assert.equal(url.origin + url.pathname, "https://petdex.dev/api/pets/search");
    const cursor = Number(url.searchParams.get("cursor"));
    return json({ pets: Array.from({ length: 24 }, (_, i) => dexRow(cursor + i)), total: 72 });
  });
  const plain = await catalog({ source: "petdex" });
  assert.equal(plain.items.length, 24);
  // Nothing changes for the default request: the site's own order carries no rank parameter.
  assert.equal(urls[0].searchParams.has("sort"), false);
  await catalog({ source: "petdex", sort: "popular" });
  await catalog({ source: "petdex", sort: "popular", page: 1 });
  await catalog({ source: "petdex", sort: "popular" });
  assert.deepEqual(urls.slice(1).map(u => [u.searchParams.get("sort"), u.searchParams.get("cursor")]),
    [["popular", "0"], ["popular", "24"]]);
  await catalog({ source: "petdex", sort: "installed" });
  assert.equal(urls.at(-1).searchParams.get("sort"), "installed");
});

test("a rank belongs to one site only and is rejected before any transport", async () => {
  let calls = 0;
  const catalog = createCatalog(async () => { calls++; return json({ pets: [], total: 0 }); });
  for (const args of [{ source: "petdex", sort: "created_at" }, { source: "codex", sort: "popular" },
    { source: "petdex", sort: "recent " }, { source: "petdex", sort: "RECENT" },
    { source: "petdex", sort: 24 }, { source: "codex", sort: ["views"] },
    { source: "petdex", sort: "__proto__" }])
    await assert.rejects(catalog(args), /sort/);
  assert.equal(calls, 0);
  // Every rank each site does own is accepted, and the empty one is the unchanged default request.
  for (const sort of ["recent", "popular", "installed", "", null, undefined])
    assert.deepEqual((await catalog({ source: "petdex", sort })).items, []);
  assert.equal(calls, 4);
});

test("Codex ranks the whole index, so the top card is not just the top of page one", async () => {
  const rows = Array.from({ length: 25 }, (_, n) => ({
    slug: "kit-" + n, name: "Kit " + n, creator: "Alex",
    downloads: n === 24 ? "999" : 100 + n, image_url: "/kit.png",
  }));
  let calls = 0;
  const catalog = createCatalog(async url => {
    calls++;
    assert.equal(url, "https://codex-pet.org/api/pets");
    return json(rows);
  });
  const first = await catalog({ source: "codex", sort: "downloads" });
  const second = await catalog({ source: "codex", sort: "downloads", page: 1 });
  assert.deepEqual(first.items.slice(0, 3).map(i => i.slug), ["kit-24", "kit-23", "kit-22"]);
  assert.equal(first.hasMore, true);
  assert.deepEqual(second.items.map(i => i.slug), ["kit-0"]);
  assert.equal(second.hasMore, false);
  // The site's own order is still what an unsorted request gets, and one index serves every rank.
  const plain = await catalog({ source: "codex" });
  assert.deepEqual(plain.items.slice(0, 2).map(i => i.slug), ["kit-0", "kit-1"]);
  assert.equal(calls, 1);
});

test("missing, decoy and impossible counters sort last instead of posing as zero", async () => {
  const rows = [
    { slug: "iso", name: "Iso", created_at: "2025-03-01T00:00:00Z", downloads: 10, likes: 4, views: 8 },
    { slug: "sec", name: "Sec", created_at: 1735689600, downloads: "10", likes: "4", views: "12" },
    { slug: "none", name: "None" },
    // The same numbers under other names: none of these is created_at, downloads, likes or views.
    { slug: "decoy", name: "Decoy", createdAt: "2026-01-01T00:00:00Z", published_at: "2026-01-01T00:00:00Z",
      installs: 999, favorites: 900, likeCount: 900, impressions: 900 },
    { slug: "tie", name: "Tie", created_at: 1736035200, downloads: 10, likes: 9, views: 8 },
    { slug: "neg", name: "Neg", created_at: -1, downloads: -5, likes: "-3", views: -2 },
  ];
  let calls = 0;
  const catalog = createCatalog(async () => { calls++; return json(rows); });
  const order = async sort => (await catalog({ source: "codex", sort })).items.map(item => item.slug);
  // Largest counter first, equal counters in the site's order, everything unusable after them.
  assert.deepEqual(await order("downloads"), ["iso", "sec", "tie", "none", "decoy", "neg"]);
  assert.deepEqual(await order("likes"), ["tie", "iso", "sec", "none", "decoy", "neg"]);
  assert.deepEqual(await order("views"), ["sec", "iso", "tie", "none", "decoy", "neg"]);
  // Newest first: an ISO date, epoch seconds and epoch milliseconds compare as one timeline.
  assert.deepEqual(await order("created_at"), ["iso", "tie", "sec", "none", "decoy", "neg"]);
  assert.deepEqual((await catalog({ source: "codex" })).items.map(item => item.slug),
    ["iso", "sec", "none", "decoy", "tie", "neg"]);
  assert.equal(calls, 1);
});

const manifestUrl = "https://assets.petdex.dev/pets/test/petjson.json";
const spriteUrl = "https://assets.petdex.dev/pets/test/sprite.webp";
test("malformed community metadata never invokes a fallback or contacts another origin", async () => {
  for (const fields of [{ slug: "other" }, { spritesheetUrl: "https://example.org/sprite.webp" }]) {
    const calls = [];
    await assert.rejects(fromCode("test", "petdex", async url => {
      calls.push(url);
      return json({ slug: "test", petJsonUrl: manifestUrl, spritesheetUrl: spriteUrl, ...fields });
    }, { community: true }));
    assert.deepEqual(calls, ["https://petdex.dev/api/install-pet/test"]);
  }
});

test("community fallback reads official installer URLs only when metadata is missing", async () => {
  const calls = [];
  const pack = await fromCode("test", "petdex", async url => {
    calls.push(url);
    if (url.endsWith("/install-pet/test")) throw Error("Download: HTTP 404");
    if (url.endsWith("/install/test")) return Buffer.from(["exit 1", manifestUrl, spriteUrl].join("\n"));
    if (url === manifestUrl) return json({ displayName: "Test" });
    if (url === spriteUrl) return sprite();
    throw Error("Unexpected download");
  }, { community: true });
  assert.equal(pack.id, "petdex:test");
  assert.deepEqual(calls, ["https://petdex.dev/api/install-pet/test", "https://petdex.dev/api/install/test",
    manifestUrl, spriteUrl]);
});

// Enough geometry for the host's preflight; these tests explicitly simulate the decoder reply.
function sprite() {
  const b = Buffer.alloc(28);
  b.write("RIFF"); b.writeUInt32LE(20, 4); b.write("WEBPVP8L", 8);
  b.writeUInt32LE(8, 16); b[20] = 0x2f; b.writeUInt32LE((1871 << 14) | 1535, 21);
  return b;
}

test("sidebar owns decode; abandoned tickets expire; only manual finish selects the pet", async t => {
  const root = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), "pi-catalog-"));
  const calls = [];
  global.pi = {
    plugin: { getDataPath: async () => root, getManifest: () => ({ permissions: [] }) },
    commands: { register() {}, unregister() {} }, events: { on() {}, off() {} }, ui: { openPanel() {} },
    net: { fetch: async ({ url }) => {
      calls.push(url);
      let data;
      if (url.endsWith("/api/install-pet/test"))
        data = json({ slug: "test", petJsonUrl: manifestUrl, spritesheetUrl: spriteUrl });
      else if (url.endsWith("/api/install/test")) data = Buffer.from([manifestUrl, spriteUrl].join("\n"));
      else if (url === manifestUrl) data = json({ displayName: "Test", spritesheetPath: "sprite.webp" });
      else if (url === spriteUrl) data = sprite();
      else if (url === "https://codex-pet.org/api/pets") data = json([]);
      else throw Error("Unexpected URL " + url);
      return { status: 200, bodyBase64: data.toString("base64") };
    } },
  };
  try {
    await onLoad();
    assert.deepEqual(await call("pet.catalog", { source: "codex" }), { items: [], hasMore: false });
    const args = { kind: "code", source: "petdex", code: "test", sidebar: true };
    await assert.rejects(call("pet.import", { ...args, community: true, kind: "zip" }));
    let expire;
    const schedule = global.setTimeout;
    t.mock.method(global, "setTimeout", (fn, ms, ...rest) => {
      if (ms === 60_000) expire = fn;
      return schedule(fn, ms, ...rest);
    });
    const start = async community => {
      const ticket = await call("pet.import", { ...args, community });
      await new Promise(resolve => setImmediate(resolve));
      const job = await call("pet.job", ticket);
      assert.equal(job.status, "decode", job.message);
      assert.equal((await call("pet.state")).job, null);
      return ticket;
    };
    const abandoned = await start(true);
    await assert.rejects(call("pet.import", args), /running/);
    expire();
    assert.equal((await call("pet.job", abandoned)).status, "error");
    await assert.rejects(call("pet.preview", abandoned), /Expired/);
    const ticket = await start(true);
    await assert.rejects(call("pet.job", abandoned), /Expired/);
    await assert.rejects(call("pet.finish", { ...abandoned, valid: true }), /Expired/);
    assert.match(await call("pet.preview", ticket), /^data:image\/webp;base64,/);
    await call("pet.finish", { ...ticket, valid: true });
    const added = await call("pet.job", ticket);
    assert.equal(added.status, "done");
    const state = await call("pet.settings");
    assert.equal(state.active, "sprout");
    assert.ok(state.pets.some(p => p.id === added.id));
    assert.ok(!calls.some(u => u.endsWith("/api/install/test")));
    const manual = await start(false);
    await call("pet.finish", { ...manual, valid: true });
    assert.equal((await call("pet.settings")).active, added.id);
    assert.equal((await call("pet.state")).job, null);
  } finally {
    try { await onUnload(); } finally {
      delete global.pi;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
