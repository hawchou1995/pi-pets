// Opt-in: compare the plugin's paged results to the same live upstream responses.
"use strict";
const assert = require("node:assert/strict");
const {createCatalog} = require("../package/lib/catalog.cjs");
const {normalizeSlug} = require("../package/lib/import.cjs");

// The plugin's sort keys and the ranks codex-pets.net accepts for them. The retired download rank is
// gone: the plugin refuses it before any transport, so the live site is never asked about it.
const CODEX_SORTS = {"": null, created_at: "new", likes: "popular", views: "views"};
const PETDEX_SORTS = ["", "recent", "popular", "installed"];

// One catalog per (source, query, sort) input. createCatalog meters its own requests (16 per 10 s) and
// the live matrix is larger than that, so a shared instance would trip its limiter instead of the
// site. Each of these instances issues at most two requests.
function fresh() {
  const requests = [], responses = [];
  const catalog = createCatalog(async (url, cap) => {
    const r = await fetch(url, {signal: AbortSignal.timeout(25000)});
    assert.ok(r.ok, `${url} -> ${r.status}`);
    const text = await r.text();
    const bytes = Buffer.from(text);
    assert.ok(bytes.length <= cap, `${url} exceeds ${cap}`);
    requests.push(new URL(url));
    responses.push(JSON.parse(text));
    return bytes;
  });
  return {catalog, requests, responses};
}

const clean = (value, max) => typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim().slice(0, max) : "";
// The plugin's counter rule, restated from the raw row: a non-negative safe integer is a real
// counter (a published zero included); anything else is "no number" and stays null.
const counter = value => Number.isSafeInteger(value) && value >= 0 ? value : null;


// A rank the plugin asks for, read from the field that rank is documented to use.
function metric(sort, row) {
  switch (sort) {
    case "created_at": return Date.parse(row.uploadedAt);
    case "likes": return row.likeCount;
    case "views": return row.viewCount;
    case "recent": return Date.parse(row.approvedAt);
    case "popular": return row.metrics?.likeCount;
    case "installed": return row.metrics?.installCount;
    default: return null;
  }
}

// q=<slug> is not a reliable lookup on every site, so the keyword arm only runs when the live search
// really answers that word; otherwise it uses a word the catalog itself published.
async function queriesFor(source) {
  const {catalog} = fresh();
  const hit = await catalog({source, query: "cat", page: 0});
  if (hit.items.length) return ["", "cat"];
  const all = await catalog({source, query: "", page: 0});
  assert.ok(all.items.length, `${source}: the live catalog is empty`);
  const word = all.items
    .map(item => /\b[a-z][a-z0-9]{3,}\b/i.exec(item.name || ""))
    .find(Boolean)?.[0].toLowerCase() || all.items[0].slug;
  const again = await catalog({source, query: word, page: 0});
  assert.ok(again.items.length, `${source}: q=${word} answered nothing`);
  console.log("INFO", source, "q=cat is empty; searching", JSON.stringify(word), "instead");
  return ["", word];
}

(async () => {
  for (const [source, sorts] of [["petdex", PETDEX_SORTS], ["codex", Object.keys(CODEX_SORTS)]]) {
    const queries = await queriesFor(source);
    for (const query of queries) for (const sort of sorts) {
      const {catalog, requests, responses} = fresh();
      let last = Infinity, more = true, walked = 0;
      const seen = new Set();
      // Petdex sometimes repeats the previous page's last slug and the plugin drops that repeat, so
      // page 2's expectation is its own raw page minus the slugs page 1 already published.
      let published = new Set();
      for (const page of [0, 1]) {
        // A page the plugin says does not exist is never walked; every page that is walked has to
        // publish real rows, so an empty answer fails the test instead of passing quietly.
        if (page && !more) {
          console.log("INFO", source, sort || "site order", JSON.stringify(query), "one page only");
          break;
        }
        const {items, hasMore} = await catalog({source, query, page, sort});
        const request = requests.at(-1), raw = responses.at(-1);
        assert.ok(request, `${source} q=${query} sort=${sort} page=${page} made no request`);
        assert.equal(typeof hasMore, "boolean");
        more = hasMore;
        walked++;
        assert.ok(items.length <= 24);
        const label = JSON.stringify({source, query, sort, page});
        if (source === "petdex") {
          // Petdex names its own ranks; the default order may be omitted or sent empty.
          assert.equal(request.searchParams.get("sort") || "", sort, label);
          assert.equal(request.searchParams.get("cursor"), String(page * 24), label);
          assert.equal(request.searchParams.get("q") || "", query, label);
        } else {
          assert.equal(request.origin, "https://codex-pets.net", label);
          assert.equal(request.pathname, "/api/pets", label);
          // The plugin takes a 0-based page; the site takes a 1-based one.
          assert.equal(request.searchParams.get("page"), String(page + 1), label);
          assert.equal(request.searchParams.get("pageSize"), "24", label);
          assert.equal(request.searchParams.get("q") || "", query, label);
          // The default order omits the rank entirely instead of inventing one.
          assert.equal(request.searchParams.get("sort"), CODEX_SORTS[sort], label);
          assert.ok(Array.isArray(raw.pets), label);
          assert.equal(raw.page, page + 1, label);
          assert.equal(raw.pageSize, 24, label);
          assert.ok(Number.isSafeInteger(raw.total) && raw.total >= 0, label);
          assert.ok(Number.isSafeInteger(raw.totalPages) && raw.totalPages >= 1, label);
        }
        const bySlug = new Map();
        for (const r of raw.pets) {
          let slug;
          try {slug = normalizeSlug(source === "petdex" ? r.slug : r.id, source);} catch {continue;}
          if (!bySlug.has(slug)) bySlug.set(slug, r);
        }
        assert.ok(bySlug.size, `${label} upstream page carried no rows`);
        // The published page maps one card per row, in the site's own order, with no invented rows.
        // Codex does not dedup across pages; Petdex drops a slug the previous page already showed.
        const expected = [...bySlug.keys()].filter(slug => !(source === "petdex" && published.has(slug)));
        assert.deepEqual(items.map(i => i.slug), expected, label);
        assert.ok(items.length, `${label} published no cards`);
        for (const item of items) {
          const row = bySlug.get(item.slug);
          if (source === "codex") {
            assert.equal(item.name, clean(row.displayName, 96) || item.slug, `${label} ${item.slug} name`);
            const owners = new Set([clean(row.ownerName, 96), clean(row.ownerHandle, 96), clean(row.ownerHandle, 96).replace(/^@?/, "@")]);
            assert.ok(!item.author || owners.has(item.author), `${label} ${item.slug} author=${item.author}`);
            assert.equal(typeof item.description, "string");
            assert.ok(item.image === null || /^https:\/\//.test(item.image), `${label} ${item.slug} image=${item.image}`);
          }
          // The counters on the card are the same raw row's numbers: exactly three fields, each a
          // non-negative safe integer or null, so a published zero stays a zero and a missing
          // counter never turns into one. installCount is an installation total, never a download.
          assert.deepEqual(Object.keys(item.stats || {}).sort(), ["downloads", "likes", "views"], `${label} ${item.slug} stats keys`);
          for (const field of ["downloads", "likes", "views"]) {
            const value = item.stats[field];
            assert.ok(value === null || (Number.isSafeInteger(value) && value >= 0),
              `${label} ${item.slug} ${field}=${value}`);
          }
          if (source === "codex") {
            assert.equal(item.stats.downloads, counter(row.downloadCount), `${label} ${item.slug} downloads`);
            assert.equal(item.stats.likes, counter(row.likeCount), `${label} ${item.slug} likes`);
            assert.equal(item.stats.views, counter(row.viewCount), `${label} ${item.slug} views`);
          } else {
            assert.equal(item.stats.downloads, counter(row.metrics?.zipDownloadCount), `${label} ${item.slug} downloads`);
            assert.equal(item.stats.likes, counter(row.metrics?.likeCount), `${label} ${item.slug} likes`);
            assert.equal(item.stats.views, null, `${label} ${item.slug} views: petdex publishes no view counter`);
            if (counter(row.metrics?.installCount) !== null && counter(row.metrics?.zipDownloadCount) === null)
              assert.equal(item.stats.downloads, null, `${label} ${item.slug} downloads borrowed installCount`);
          }
          if (sort) {
            const value = metric(sort, row);
            // A live ranking metric must be present and comparable: a missing one fails the test
            // instead of passing as a row that quietly sorts last.
            assert.ok(Number.isFinite(value), `${label} ${item.slug} has no finite ${sort} metric`);
            assert.ok(value <= last, `${label} ${item.slug} ${value} > ${last}`);
            last = value;
          }
          assert.ok(!seen.has(item.slug), `${label} repeats ${item.slug} across pages`);
          seen.add(item.slug);
        }
        published = new Set(items.map(item => item.slug));
      }
      console.log("PASS", source, sort || "site order", JSON.stringify(query), seen.size, "cards over", walked, "page(s)");
    }
  }

  // The retired download rank must cost no request: the plugin rejects it before any transport.
  const retired = fresh();
  await assert.rejects(() => retired.catalog({source: "codex", sort: "downloads"}));
  assert.equal(retired.requests.length, 0, "a retired sort key reached the network");
  // ...and the live site is never probed about it: no sort=downloads request leaves the process.
  console.log("PASS codex drops the retired download rank before any request");
})().catch(e=>{console.error(e);process.exitCode=1;});
