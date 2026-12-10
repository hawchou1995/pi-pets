// Opt-in: compare the plugin's two-page results to the same live upstream response.
"use strict";
const assert = require("node:assert/strict");
const {createCatalog} = require("../package/lib/catalog.cjs");
const {normalizeSlug} = require("../package/lib/import.cjs");
(async () => {
  let raw, request;
  const catalog = createCatalog(async (url, cap) => {
    const r = await fetch(url, {signal: AbortSignal.timeout(25000)});
    assert.ok(r.ok, String(r.status));
    const bytes = Buffer.from(await r.arrayBuffer());
    assert.ok(bytes.length <= cap);
    raw = JSON.parse(bytes); request = new URL(url);
    return bytes;
  });
  for (const [source, sorts] of Object.entries({petdex:["recent","popular","installed"],codex:["created_at","downloads","likes","views"]})) {
    for (const query of ["","cat"]) for (const sort of sorts) {
      let last = Infinity; const seen = new Set();
      for (const page of [0,1]) {
        const {items} = await catalog({source,query,page,sort});
        assert.ok(items.length && items.length <= 24);
        const rows = source === "codex" ? raw : raw.pets;
        if (source === "petdex") {
          assert.equal(request.searchParams.get("sort"),sort);
          assert.equal(request.searchParams.get("cursor"),String(page*24));
          assert.equal(request.searchParams.get("q")||"",query);
        }
        const bySlug = new Map();
        for (const r of rows) {
          let slug;
          try {slug=normalizeSlug(r.slug,source);} catch {continue;}
          if (!bySlug.has(slug)) bySlug.set(slug,r);
        }
        const metric = r => {
          switch(sort) {
            case "recent": return Date.parse(r.approvedAt);
            case "popular": return r.metrics.likeCount;
            case "installed": return r.metrics.installCount;
            case "created_at": return Date.parse(r.created_at);
            default: return Number(r[sort]);
          }
        };
        for (const {slug} of items) {
          const m=metric(bySlug.get(slug));
          assert.ok(Number.isFinite(m) && m <= last,JSON.stringify({source,query,sort,page,slug,last,m}));
          assert.ok(!seen.has(slug)); seen.add(slug); last=m;
        }
        if(source==="codex" && !query) {
          const ranks=[...bySlug.values()].map(metric).filter(Number.isFinite).sort((a,b)=>b-a);
          assert.deepEqual(items.map(i=>metric(bySlug.get(i.slug))),ranks.slice(page*24,(page+1)*24));
        }
      }
      console.log("PASS",source,sort,JSON.stringify(query),seen.size,"across two pages");
    }
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
