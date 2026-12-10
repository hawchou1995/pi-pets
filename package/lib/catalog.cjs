"use strict";

const { validSource, normalizeSlug } = require("./import.cjs");
const PAGE = 24, TTL = 5 * 60_000, INDEX_LIMIT = 8 * 1024 * 1024, SEARCH_LIMIT = 512 * 1024;
const origins = { petdex: "https://petdex.dev", codex: "https://codex-pet.org" };

// The Codex index publishes exactly these four fields. Nothing stands in for them: a row that only
// carries `installs`, `favorites`, `impressions` or a camelCase date has no download, like, view or
// creation time, and ranking by a number the site never published would invent an order.
const FIELDS = ["created_at", "downloads", "likes", "views"];

// Ordering is a property of each site's whole index, never of one page. Petdex names its orders and
// ranks them itself; Codex ships one flat list, so its orders are exactly those of its own fields.
// The empty string is "the site's own order", which is what the page asks for until someone picks.
const SORTS = { petdex: ["recent", "popular", "installed"], codex: FIELDS };

function clean(value, max) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim().slice(0, max) : "";
}

// Upstream calls an author either a plain string (manifest, creator) or a record with a name, and
// older rows carry the serialized "@{name=…; imageUrl=…}" form of that record. Only the name is
// ever shown, so the image URL and the rest of the record never reach the page.
function person(value) {
  if (typeof value === "string") {
    const named = /^@?\{\s*name\s*=\s*([^;{}]*)/i.exec(value);
    return clean(named ? named[1] : value, 96);
  }
  return value && typeof value === "object" ? clean(value.name, 96) : "";
}

function imageUrl(value, source) {
  if (typeof value !== "string" || !value || value.length > 2048) return null;
  const origin = origins[source];
  try {
    const url = new URL(value, origin);
    if (url.protocol !== "https:" || url.username || url.password || ![origin, origin.replace("://", "://assets.")].includes(url.origin)) return null;
    return url.href;
  } catch { return null; }
}

function normalize(row, source) {
  if (typeof row?.slug !== "string") return null;
  let slug;
  try { slug = normalizeSlug(row.slug, source); } catch { return null; }
  const dex = source === "petdex";
  return {
    slug, name: clean(dex ? row.displayName : row.name, 96) || slug,
    author: person(dex ? row.submittedBy : row.creator),
    description: clean(row.description, 480),
    image: imageUrl(dex ? row.spritesheetUrl ?? row.spritesheetPath : row.image_url, source),
  };
}

// The Codex index is one whole-catalog list: a card per slug, first row wins.
function unique(items) {
  const seen = new Set();
  return items.filter(item => !seen.has(item.slug) && seen.add(item.slug));
}

function pageOf(items, start) {
  return { items: items.slice(start, start + PAGE), hasMore: start + PAGE < items.length };
}

// The community APIs disagree on how a page ends: Petdex reports `total` and a numeric
// `nextCursor`, older Codex payloads only a row count. Never infer "more" from an empty string or
// a cursor that did not advance, or a short last page turns into an endless one.
function hasMore(data, start, rows) {
  const total = data?.total;
  if (Number.isSafeInteger(total) && total >= 0) return start + rows < total;
  const next = data?.nextCursor;
  if (typeof next === "number" && Number.isSafeInteger(next)) return next > start;
  if (typeof next === "string" && next) return next !== String(start);
  if (data && Object.hasOwn(data, "nextCursor")) return false;
  return rows >= PAGE;
}

// A rank the page may ask for, checked before any transport so a bad value costs no request.
function sortValue(source, value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || !SORTS[source].includes(value)) throw Error("Invalid catalog sort");
  return value;
}

function field(row, key) {
  if (!row || typeof row !== "object" || !Object.hasOwn(row, key)) return undefined;
  return row[key];
}

// Anything that is not a finite, non-negative number is missing, never zero: a pet without the
// counter belongs after the ones that have it, so an unknown or impossible value never poses as the
// smallest true one.
function count(value) {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

// A timestamp is an ISO string, epoch seconds or epoch milliseconds; normalizing to milliseconds
// keeps one ordering even when a payload mixes the three.
function stamp(value) {
  const parsed = count(value);
  if (parsed !== null) return parsed < 1e11 ? parsed * 1000 : parsed;
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  return Number.isFinite(at) && at >= 0 ? at : null;
}

const MEASURE = { created_at: stamp, downloads: count, likes: count, views: count };

function metrics(row) {
  const out = {};
  for (const key of FIELDS) out[key] = MEASURE[key](field(row, key));
  return out;
}

// Stable descending order with missing values last: rows the ranking cannot separate keep the
// site's own order, so turning a page never reshuffles cards of equal rank.
function ranked(entries, key) {
  return entries
    .map((entry, at) => ({ entry, at }))
    .sort((a, b) => {
      const x = a.entry.metrics[key], y = b.entry.metrics[key];
      if (x === null || y === null) return x === y ? a.at - b.at : x === null ? 1 : -1;
      return y - x || a.at - b.at;
    })
    .map(pair => pair.entry);
}

function createCatalog(transport, now = Date.now) {
  const cache = new Map(), pending = new Map(), ranks = new WeakMap();
  let recent = [];
  async function cached(url, cap, parse) {
    const time = now(), hit = cache.get(url);
    if (hit && time < hit.expires) return hit.value;
    if (pending.has(url)) return pending.get(url);
    recent = recent.filter(at => time - at < 10_000);
    if (recent.length >= 16 || pending.size >= 4) throw Error("Catalog rate limit: try again shortly");
    recent.push(time);
    const work = (async () => {
      const bytes = await transport(url, cap);
      if (!Buffer.isBuffer(bytes) || bytes.length > cap) throw Error("Invalid catalog response size");
      const value = parse(JSON.parse(bytes.toString("utf8")));
      cache.delete(url);
      if (cache.size >= 64) cache.delete(cache.keys().next().value);
      cache.set(url, { value, expires: now() + TTL });
      return value;
    })();
    pending.set(url, work);
    try { return await work; } finally { pending.delete(url); }
  }

  // Ordering the whole index costs one pass; the result lives as long as the index it came from,
  // so paging and re-picking a rank never re-sort the same catalog twice.
  function ordered(index, key) {
    if (!key) return index;
    let byKey = ranks.get(index);
    if (!byKey) ranks.set(index, byKey = new Map());
    if (!byKey.has(key)) byKey.set(key, ranked(index, key));
    return byKey.get(key);
  }

  return async function catalog({ source, query = "", page = 0, sort = "" }) {
    validSource(source);
    sort = sortValue(source, sort);
    if (typeof query !== "string" || query.length > 160) throw Error("Invalid catalog query");
    if (!Number.isSafeInteger(page) || page < 0 || page > 100_000) throw Error("Invalid catalog page");
    query = query.trim();
    const start = page * PAGE;
    if (source === "codex") {
      const index = await cached(origins.codex + "/api/pets", INDEX_LIMIT, rows => {
        if (!Array.isArray(rows)) throw Error("Invalid Codex catalog");
        return unique(rows.map(row => {
          const item = normalize(row, source);
          if (!item) return null;
          const tags = Array.isArray(row.tags) ? row.tags.slice(0, 32).map(t => clean(t, 64)) : [];
          const search = [item.slug, item.name, item.author, item.description, ...tags].join("\n").toLowerCase();
          return { item, search, slug: item.slug, metrics: metrics(row) };
        }).filter(Boolean));
      });
      const needle = query.toLowerCase();
      const list = ordered(index, sort);
      return pageOf(list.filter(entry => entry.search.includes(needle)).map(entry => entry.item), start);
    }
    // Petdex serves both the empty-query browse and the keyword search from one paged endpoint, and
    // that is the only response that carries descriptions. `cursor` is an integer offset, and the
    // rank is the site's own so a page is that slice of the globally ordered catalog.
    const url = new URL("/api/pets/search", origins.petdex);
    const params = { limit: String(PAGE), cursor: String(start) };
    if (query) params.q = query;
    if (sort) params.sort = sort;
    url.search = new URLSearchParams(params).toString();
    const current = await cached(url.href, SEARCH_LIMIT, data => {
      if (!Array.isArray(data?.pets)) throw Error("Invalid Petdex search results");
      const items = unique(data.pets.map(row => normalize(row, source)).filter(Boolean));
      return { items, hasMore: hasMore(data, start, data.pets.length) };
    });
    if (!start) return current;
    // Petdex sometimes repeats the previous page's last slug. Keep offsets based on raw rows.
    url.searchParams.set("cursor", String(start - PAGE));
    const previous = cache.get(url.href);
    if (!previous || now() >= previous.expires) return current;
    const shown = new Set(previous.value.items.map(item => item.slug));
    return { ...current, items: current.items.filter(item => !shown.has(item.slug)) };
  };
}
module.exports = { createCatalog };
