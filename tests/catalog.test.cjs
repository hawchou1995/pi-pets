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

// A row in the shape codex-pets.net actually serves: `id`, an optional owner name beside a handle,
// a cover poster, like/view counters and timestamps the site files its sorts by.
const codexRow = n => ({
  id: "guga-" + n, displayName: "Guga " + n, description: "A cat",
  ownerName: "Kit", ownerHandle: "@kit", uploadedAt: "2026-01-0" + ((n % 9) + 1) + "T00:00:00Z",
  likeCount: n, viewCount: n * 2,
  posterUrl: "https://codex-pets.net/assets/pets/v/1/guga/poster.webp",
  spritesheetUrl: "https://codex-pets.net/assets/pets/v/1/guga/spritesheet.webp",
  tags: ["cat"],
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
  assert.deepEqual(first.items[0], { slug: "cat-0", name: "Cat 0", author: "Kit", description: "A cat",
    image: "https://assets.petdex.dev/cat.webp", fallbackImage: null,
    preview: "https://assets.petdex.dev/pets/cat-0/preview.webp",
    stats: { downloads: null, likes: null, views: null } });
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

test("Codex asks the site for one page at a time instead of prefetching the catalog", async () => {
  const calls = [];
  const total = 346, totalPages = 15;
  const catalog = createCatalog(async raw => {
    const url = new URL(raw);
    calls.push(url);
    assert.equal(url.origin + url.pathname, "https://codex-pets.net/api/pets");
    assert.equal(url.searchParams.get("pageSize"), "24");
    assert.equal(url.searchParams.has("q"), false);
    assert.equal(url.searchParams.has("sort"), false);
    const at = Number(url.searchParams.get("page"));
    const start = (at - 1) * 24;
    const pets = Array.from({ length: Math.max(0, Math.min(24, total - start)) }, (_, i) => codexRow(start + i));
    return json({ pets, page: at, pageSize: 24, total, totalPages });
  });
  const args = { source: "codex", query: "" };
  const first = await catalog(args);
  assert.equal(first.items.length, 24);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.items[0], { slug: "guga-0", name: "Guga 0", author: "Kit", description: "A cat",
    image: "https://codex-pets.net/assets/pets/v/1/guga/poster.webp",
    fallbackImage: "https://codex-pets.net/assets/pets/v/1/guga/spritesheet.webp",
    preview: null,
    stats: { downloads: null, likes: 0, views: 0 } });
  assert.deepEqual(await catalog(args), first);
  const last = await catalog({ ...args, page: totalPages - 1 });
  assert.equal(last.items.length, 10);
  assert.equal(last.hasMore, false);
  assert.deepEqual(await catalog({ ...args, page: totalPages }), { items: [], hasMore: false });
  assert.deepEqual(calls.map(u => u.searchParams.get("page")), ["1", "15", "16"]);
});

test("Codex searches server-side with q and a 1-based page, and an empty page ends paging", async () => {
  const urls = [];
  const catalog = createCatalog(async raw => {
    const url = new URL(raw);
    urls.push(url);
    const at = Number(url.searchParams.get("page"));
    if (at === 3) return json({ pets: [], page: 3, pageSize: 24, total: 48, totalPages: 2 });
    return json({ pets: [codexRow(0)], page: at, pageSize: 24, total: 1, totalPages: 1 });
  });
  const first = await catalog({ source: "codex", query: "  咕嘎 cat  " });
  assert.equal(urls[0].searchParams.get("q"), "咕嘎 cat");
  assert.equal(urls[0].searchParams.get("page"), "1");
  assert.equal(first.items[0].slug, "guga-0");
  assert.equal(first.hasMore, false);
  assert.deepEqual(await catalog({ source: "codex", query: "咕嘎 cat", page: 2 }), { items: [], hasMore: false });
  assert.equal(urls[1].searchParams.get("page"), "3");
  // A payload without `pets` is an error, not an empty page.
  const broken = createCatalog(async () => json({ page: 1 }));
  await assert.rejects(broken({ source: "codex" }), /Invalid Codex catalog/);
});

test("Codex lists one card per id and drops rows it cannot address", async () => {
  const rows = [codexRow(0), codexRow(0), { id: "guga-1" }, { id: "../outside" }, { displayName: "No id" }];
  const catalog = createCatalog(async () => json({ pets: rows, page: 1, pageSize: 24, total: 5, totalPages: 1 }));
  const { items, hasMore } = await catalog({ source: "codex" });
  assert.deepEqual(items.map(item => item.slug), ["guga-0", "guga-1"]);
  assert.deepEqual(items[1], { slug: "guga-1", name: "guga-1", author: "", description: "", image: null,
    fallbackImage: null, preview: null, stats: { downloads: null, likes: null, views: null } });
  assert.equal(hasMore, false);
});

test("a long but legal Codex id reaches a catalog card untruncated while malformed ids are dropped", async () => {
  const long = "a".repeat(40) + "-" + "b".repeat(39); // 80 characters, the shape the site serves
  assert.equal(long.length, 80);
  const rows = [
    { id: long, displayName: "Long One", description: "A cat" },
    { id: "guga--v2", displayName: "Double dash" },
    { id: "guga-", displayName: "Trailing dash" },
    { id: "-guga", displayName: "Leading dash" },
  ];
  const catalog = createCatalog(async () => json({ pets: rows, page: 1, pageSize: 24, total: 4, totalPages: 1 }));
  const { items } = await catalog({ source: "codex" });
  assert.deepEqual(items.map(item => item.slug), [long]);
  assert.equal(items[0].slug.length, 80);
  assert.equal(items[0].name, "Long One");
  // Petdex keeps its own 64-character cap: the same long id is not a Petdex slug.
  const petdex = createCatalog(async () => json({ pets: [{ slug: long, displayName: "Long One" }], total: 1 }));
  assert.deepEqual(await petdex({ source: "petdex" }), { items: [], hasMore: false });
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
  for (const args of [{ source: "petdex", sort: "created_at" }, { source: "codex", sort: "installed" },
    { source: "codex", sort: "downloads" }, { source: "codex", sort: "recent" },
    { source: "petdex", sort: "recent " }, { source: "petdex", sort: "RECENT" },
    { source: "petdex", sort: 24 }, { source: "codex", sort: ["views"] },
    { source: "petdex", sort: "__proto__" }])
    await assert.rejects(catalog(args), /sort/);
  assert.equal(calls, 0);
  // Every rank each site does own is accepted, and the empty one is the unchanged default request.
  for (const sort of ["recent", "popular", "installed", "", null, undefined])
    assert.deepEqual((await catalog({ source: "petdex", sort })).items, []);
  for (const sort of ["created_at", "likes", "views", "", null, undefined])
    assert.deepEqual((await catalog({ source: "codex", sort })).items, []);
});

test("Codex maps its ranks onto the site's own sort names and sends none by default", async () => {
  const urls = [];
  const catalog = createCatalog(async raw => {
    const url = new URL(raw);
    urls.push(url);
    return json({ pets: [codexRow(0)], page: 1, pageSize: 24, total: 1, totalPages: 1 });
  });
  await catalog({ source: "codex" });
  assert.equal(urls[0].searchParams.has("sort"), false);
  await catalog({ source: "codex", sort: "created_at" });
  await catalog({ source: "codex", sort: "likes" });
  await catalog({ source: "codex", sort: "views" });
  assert.deepEqual(urls.slice(1).map(u => u.searchParams.get("sort")), ["new", "popular", "views"]);
  // Rank, query and page are each part of the cache key: a repeat is served from memory.
  assert.equal(urls.length, 4);
  await catalog({ source: "codex", sort: "likes" });
  assert.equal(urls.length, 4);
});

test("a Codex like rank and the Petdex popular rank never share a cache entry", async () => {
  const urls = [];
  const catalog = createCatalog(async raw => {
    const url = new URL(raw);
    urls.push(url);
    if (url.hostname === "petdex.dev") return json({ pets: [dexRow(0)], total: 1, nextCursor: null });
    return json({ pets: [codexRow(0)], page: 1, pageSize: 24, total: 1, totalPages: 1 });
  });
  const dex = await catalog({ source: "petdex", query: "cat", sort: "popular" });
  const codex = await catalog({ source: "codex", query: "cat", sort: "likes" });
  assert.equal(urls.length, 2);
  assert.equal(urls[0].pathname, "/api/pets/search");
  assert.equal(urls[1].pathname, "/api/pets");
  assert.deepEqual(urls.map(u => u.hostname), ["petdex.dev", "codex-pets.net"]);
  assert.equal(dex.items[0].slug, "cat-0");
  assert.equal(codex.items[0].slug, "guga-0");
});

test("Codex reads the fields the site publishes and nothing that only looks like them", async () => {
  const rows = [
    { id: "guga", displayName: "Guga", ownerName: "Ana", ownerHandle: "@ana", description: "A bird",
      posterUrl: "https://codex-pets.net/assets/pets/v/1777721201758/guga/poster.webp",
      spritesheetUrl: "https://codex-pets.net/assets/pets/v/1777721201758/guga/spritesheet.webp",
      likeCount: 9, viewCount: 90 },
    { id: "owl", ownerHandle: "@owl", spritesheetUrl: "/assets/pets/v/1/owl/spritesheet.webp" },
    { id: "cat", displayName: "  Cat  ", description: "x".repeat(700),
      posterUrl: "https://evil.example/poster.webp", spritesheetUrl: "https://codex-pets.net:8443/s.webp" },
    { id: "dog", posterUrl: "https://kit:secret@codex-pets.net/p.webp", spritesheetUrl: "http://codex-pets.net/p.webp" },
    { id: "fox", posterUrl: "https://assets.codex-pets.net/p.webp", spritesheetUrl: "https://codex-pet.org/p.webp" },
    { id: "no fields" },
  ];
  const catalog = createCatalog(async () => json({ pets: rows, page: 1, pageSize: 24, total: 6, totalPages: 1 }));
  const { items } = await catalog({ source: "codex" });
  assert.deepEqual(items.map(i => [i.slug, i.name, i.author, i.image]), [
    ["guga", "Guga", "Ana", "https://codex-pets.net/assets/pets/v/1777721201758/guga/poster.webp"],
    ["owl", "owl", "@owl", "https://codex-pets.net/assets/pets/v/1/owl/spritesheet.webp"],
    ["cat", "Cat", "", null],
    ["dog", "dog", "", null],
    ["fox", "fox", "", null],
  ]);
  assert.equal(items[2].description.length, 480);
});

// Counters are data, not decoration: a published zero is a real zero, while a missing, negative,
// fractional, wrongly typed or out-of-range value is null and never becomes zero. Nothing is inferred
// from a neighbouring field, and neither site's numbers fill the other's card.
test("published counters survive as numbers while missing and impossible ones stay null", async () => {
  const petdex = [
    { slug: "zero", metrics: { zipDownloadCount: 0, likeCount: 0 } },
    { slug: "mixed", metrics: { zipDownloadCount: 12, likeCount: 0 } },
    { slug: "no-metrics" },
    { slug: "empty", metrics: {} },
    { slug: "negative", metrics: { zipDownloadCount: -3, likeCount: -0 } },
    { slug: "fractional", metrics: { zipDownloadCount: 1.5, likeCount: 2 } },
    { slug: "wrong-type", metrics: { zipDownloadCount: "9", likeCount: true } },
    { slug: "unsafe", metrics: { zipDownloadCount: 2 ** 53, likeCount: Number.MAX_SAFE_INTEGER } },
    // `installCount` is an installation total, at the top level or inside `metrics`, and `viewCount`
    // is not one of the fields this site publishes: neither may reach a counter.
    { slug: "decoy", installCount: 500, viewCount: 90, metrics: { installCount: 400, likeCount: 3 } },
  ];
  const catalog = createCatalog(async () => json({ pets: petdex, total: petdex.length, nextCursor: null }));
  const { items } = await catalog({ source: "petdex" });
  assert.deepEqual(items.map(item => [item.slug, item.stats.downloads, item.stats.likes, item.stats.views]), [
    ["zero", 0, 0, null],
    ["mixed", 12, 0, null],
    ["no-metrics", null, null, null],
    ["empty", null, null, null],
    ["negative", null, 0, null],
    ["fractional", null, 2, null],
    ["wrong-type", null, null, null],
    ["unsafe", null, Number.MAX_SAFE_INTEGER, null],
    ["decoy", null, 3, null],
  ]);
  const codex = [
    { id: "zero", downloadCount: 0, likeCount: 0, viewCount: 0 },
    { id: "none" },
    { id: "negative", downloadCount: -1, likeCount: -2, viewCount: -3 },
    { id: "fractional", downloadCount: 0.5, likeCount: 2, viewCount: 3 },
    { id: "wrong-type", downloadCount: "4", likeCount: null, viewCount: false },
    { id: "unsafe", downloadCount: 2 ** 53, likeCount: Number.MAX_SAFE_INTEGER, viewCount: -0 },
    // A Petdex-shaped payload must not fill a Codex card: `metrics` is that site's, not this one's.
    { id: "decoy", installCount: 99, metrics: { zipDownloadCount: 42, likeCount: 7 }, likeCount: 5 },
  ];
  const site = createCatalog(async () => json({ pets: codex, page: 1, pageSize: 24, total: codex.length, totalPages: 1 }));
  const { items: cards } = await site({ source: "codex" });
  assert.deepEqual(cards.map(item => [item.slug, item.stats.downloads, item.stats.likes, item.stats.views]), [
    ["zero", 0, 0, 0],
    ["none", null, null, null],
    ["negative", null, null, null],
    ["fractional", null, 2, 3],
    ["wrong-type", null, null, null],
    ["unsafe", null, Number.MAX_SAFE_INTEGER, 0],
    ["decoy", null, 5, null],
  ]);
});

test("a Petdex preview is built from a safe slug under the asset host and costs no request", async () => {
  const calls = [];
  const rows = [
    { slug: "boba", spritesheetPath: "https://assets.petdex.dev/pets/boba/sprite.webp" },
    { slug: "no-picture" },
    { slug: "evil", spritesheetUrl: "https://evil.example/sprite.webp" },
    { slug: "lookalike", spritesheetUrl: "https://petdex.dev.example/sprite.webp" },
    { slug: "relative", spritesheetUrl: "/pets/002/sprite.webp" },
  ];
  const catalog = createCatalog(async raw => {
    calls.push(raw);
    return json({ pets: rows, total: rows.length, nextCursor: null });
  });
  const { items } = await catalog({ source: "petdex" });
  const card = Object.fromEntries(items.map(item => [item.slug, item]));
  assert.equal(card.boba.preview, "https://assets.petdex.dev/pets/boba/preview.webp");
  assert.equal(card.boba.image, "https://assets.petdex.dev/pets/boba/sprite.webp");
  assert.equal(card.relative.preview, "https://assets.petdex.dev/pets/relative/preview.webp");
  for (const slug of ["no-picture", "evil", "lookalike"]) assert.equal(card[slug].preview, null, slug);
  // Whatever the slug looks like, a preview keeps one host and one path shape and carries no secrets.
  for (const item of items) {
    if (!item.preview) continue;
    const url = new URL(item.preview);
    assert.equal(url.protocol, "https:");
    assert.equal(url.hostname, "assets.petdex.dev");
    assert.equal(url.username + url.password + url.port, "");
    assert.equal(url.pathname, `/pets/${item.slug}/preview.webp`);
  }
  // The catalog never spends a request on a picture, and a repeated page stays cached.
  assert.equal(calls.length, 1);
  await catalog({ source: "petdex" });
  assert.equal(calls.length, 1);
});

test("a Codex card shows its poster and keeps a different safe spritesheet as the fallback", async () => {
  const base = "https://codex-pets.net/assets/pets/v/1/";
  const rows = [
    { id: "both", posterUrl: base + "both/poster.webp", spritesheetUrl: base + "both/spritesheet.webp" },
    { id: "poster", posterUrl: base + "poster/poster.webp" },
    { id: "sheet", spritesheetUrl: base + "sheet/spritesheet.webp" },
    { id: "same", posterUrl: base + "same/cover.webp", spritesheetUrl: base + "same/cover.webp" },
    { id: "bad-poster", posterUrl: "https://evil.example/p.webp", spritesheetUrl: base + "bad-poster/spritesheet.webp" },
    { id: "bad-both", posterUrl: "https://evil.example/p.webp", spritesheetUrl: "https://evil.example/s.webp" },
  ];
  const catalog = createCatalog(async () => json({ pets: rows, page: 1, pageSize: 24, total: rows.length, totalPages: 1 }));
  const { items } = await catalog({ source: "codex" });
  assert.deepEqual(items.map(item => [item.slug, item.image, item.fallbackImage, item.preview]), [
    ["both", base + "both/poster.webp", base + "both/spritesheet.webp", null],
    ["poster", base + "poster/poster.webp", null, null],
    ["sheet", base + "sheet/spritesheet.webp", null, null],
    ["same", base + "same/cover.webp", null, null],
    ["bad-poster", base + "bad-poster/spritesheet.webp", null, null],
    ["bad-both", null, null, null],
  ]);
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
      else if (url === "https://codex-pets.net/api/pets?page=1&pageSize=24") data = json({ pets: [] });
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
