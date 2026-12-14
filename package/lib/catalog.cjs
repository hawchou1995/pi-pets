"use strict";

const { validSource, normalizeSlug } = require("./import.cjs");
const PAGE = 24, TTL = 5 * 60_000, LIMIT = 512 * 1024;
const ORIGIN = { petdex: "https://petdex.dev", codex: "https://codex-pets.net" };
const HOSTS = { petdex: ["petdex.dev", "assets.petdex.dev"], codex: ["codex-pets.net"] };
const PETDEX_ASSETS = "https://assets.petdex.dev";

function clean(value, max) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim().slice(0, max) : "";
}

// An author is a plain string, a record with a name, or the serialized "@{name=…; imageUrl=…}" older form.
function person(value) {
  if (typeof value === "string") {
    const named = /^@?\{\s*name\s*=\s*([^;{}]*)/i.exec(value);
    return clean(named ? named[1] : value, 96);
  }
  return value && typeof value === "object" ? clean(value.name, 96) : "";
}

// A picture comes only from that site's own hosts, over HTTPS, with no credentials and no odd port.
function imageUrl(value, source) {
  if (typeof value !== "string" || !value || value.length > 2048) return null;
  try {
    const url = new URL(value, ORIGIN[source]);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    return HOSTS[source].includes(url.hostname) ? url.href : null;
  } catch { return null; }
}

// A published zero is a real zero; any other non-count (string, boolean, negative, fraction, unsafe) is null.
function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value || 0 : null;
}

// Everything that differs between the two catalogs; `offset` marks the integer cursor Petdex pages by
// (codex-pets.net counts 1-based pages instead).
const CODEX_SORT = { created_at: "new", likes: "popular", views: "views" };
const SITES = {
  petdex: {
    origin: ORIGIN.petdex, path: "/api/pets/search", error: "Invalid Petdex search results",
    sorts: ["recent", "popular", "installed"], offset: true,
    // One endpoint serves browse and search; `cursor` is an integer offset and boundary slugs repeat.
    params: (page, query, sort) => new URLSearchParams({ limit: PAGE, cursor: page * PAGE,
      ...(query && { q: query }), ...(sort && { sort }) }).toString(),
    cover: row => ({ image: imageUrl(row.spritesheetUrl ?? row.spritesheetPath, "petdex"), fallbackImage: null }),
    id: row => row.slug,
    author: row => person(row.submittedBy),
    // No preview field in the list; the site's own pet page uses a bounded six-frame strip, built here
    // from the already validated slug and only when the row has a safe picture. `installCount` is an
    // installation total, never a download or a view.
    preview: (image, slug) => image && `${PETDEX_ASSETS}/pets/${slug}/preview.webp`,
    stats: row => ({ downloads: count(row.metrics?.zipDownloadCount), likes: count(row.metrics?.likeCount), views: null }),
  },
  codex: {
    origin: ORIGIN.codex, path: "/api/pets", error: "Invalid Codex catalog",
    sorts: Object.keys(CODEX_SORT),
    // The site ranks likes and views only, under its own names, and serves 1-based pages.
    params: (page, query, sort) => new URLSearchParams({ page: page + 1, pageSize: PAGE,
      ...(query && { q: query }), ...(sort && { sort: CODEX_SORT[sort] }) }).toString(),
    cover: row => {
      const poster = imageUrl(row.posterUrl, "codex"), sheet = imageUrl(row.spritesheetUrl, "codex");
      return { image: poster || sheet, fallbackImage: poster && sheet && poster !== sheet ? sheet : null };
    },
    id: row => row.id,
    author: row => clean(row.ownerName, 96) || clean(row.ownerHandle, 96),
    stats: row => ({ downloads: count(row.downloadCount), likes: count(row.likeCount), views: count(row.viewCount) }),
  },
};

// The fields both sites publish under the same name are read once here. `slug` is the identity every
// other field is built from, so a row without a legal one is dropped rather than shown.
function normalize(row, source) {
  if (!row || typeof row !== "object") return null;
  const site = SITES[source], id = site.id(row);
  if (typeof id !== "string") return null;
  try {
    const slug = normalizeSlug(id, source), { image, fallbackImage } = site.cover(row);
    return { slug, name: clean(row.displayName, 96) || slug, author: site.author(row),
      description: clean(row.description, 480), image, fallbackImage,
      preview: site.preview?.(image, slug) ?? null, stats: site.stats(row) };
  } catch { return null; }
}

// One card per slug: a page that repeats a row still paints one card for it.
function unique(items) {
  const seen = new Set();
  return items.filter(item => !seen.has(item.slug) && seen.add(item.slug));
}

// A page never claims another from an empty page, an empty cursor or a cursor that did not advance,
// so paging always terminates. Both sites publish `total`; Petdex compares the rows it just returned
// and an integer `nextCursor`, codex-pets.net compares whole page slots and `totalPages`.
function hasMore(source, data, page, rows) {
  const start = page * PAGE, total = data?.total;
  if (SITES[source].offset) {
    if (Number.isSafeInteger(total) && total >= 0) return start + rows < total;
    const next = data?.nextCursor;
    if (typeof next === "number" && Number.isSafeInteger(next)) return next > start;
    if (typeof next === "string" && next) return next !== String(start);
    return data && Object.hasOwn(data, "nextCursor") ? false : rows >= PAGE;
  }
  if (!rows) return false;
  if (Number.isSafeInteger(total) && total >= 0) return start + PAGE < total;
  const pages = data?.totalPages;
  return Number.isSafeInteger(pages) && pages >= 0 ? page + 1 < pages : rows >= PAGE;
}

// A rank the page may ask for, checked before any transport so a bad value costs no request.
function sortValue(source, value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || !SITES[source].sorts.includes(value)) throw Error("Invalid catalog sort");
  return value;
}

function createCatalog(transport, now = Date.now) {
  const cache = new Map(), pending = new Map();
  let recent = [];
  async function cached(url, parse) {
    const time = now(), hit = cache.get(url);
    if (hit && time < hit.expires) return hit.value;
    if (pending.has(url)) return pending.get(url);
    recent = recent.filter(at => time - at < 10_000);
    if (recent.length >= 16 || pending.size >= 4) throw Error("Catalog rate limit: try again shortly");
    recent.push(time);
    const work = (async () => {
      const bytes = await transport(url, LIMIT);
      if (!Buffer.isBuffer(bytes) || bytes.length > LIMIT) throw Error("Invalid catalog response size");
      const value = parse(JSON.parse(bytes.toString("utf8")));
      cache.delete(url);
      if (cache.size >= 64) cache.delete(cache.keys().next().value);
      cache.set(url, { value, expires: now() + TTL });
      return value;
    })();
    pending.set(url, work);
    try { return await work; } finally { pending.delete(url); }
  }

  // One request per page: source, rank, keyword and page are all in the URL, so every combination is
  // cached on its own and no page is ever cut out of a cached whole-catalog list.
  return async function catalog({ source, query = "", page = 0, sort = "" }) {
    validSource(source);
    const site = SITES[source];
    sort = sortValue(source, sort);
    if (typeof query !== "string" || query.length > 160) throw Error("Invalid catalog query");
    if (!Number.isSafeInteger(page) || page < 0 || page > 100_000) throw Error("Invalid catalog page");
    query = query.trim();
    const pageUrl = at => `${site.origin}${site.path}?${site.params(at, query, sort)}`;
    const current = await cached(pageUrl(page), data => {
      if (!Array.isArray(data?.pets)) throw Error(site.error);
      return { items: unique(data.pets.map(row => normalize(row, source)).filter(Boolean)),
        hasMore: hasMore(source, data, page, data.pets.length) };
    });
    if (!site.offset || !page) return current;
    // Petdex repeats the previous page's last slug. Keep offsets based on raw rows.
    const previous = cache.get(pageUrl(page - 1));
    if (!previous || now() >= previous.expires) return current;
    const shown = new Set(previous.value.items.map(item => item.slug));
    return { ...current, items: current.items.filter(item => !shown.has(item.slug)) };
  };
}
module.exports = { createCatalog };
