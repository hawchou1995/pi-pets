"use strict";

const { createHash } = require("node:crypto");
const { displayName, manifestDescription, readManifest, validateSprite } = require("./atlas.cjs");
const { unzip } = require("./zip.cjs");

const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const MAX_SCRIPT_BYTES = 128 * 1024;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_SPRITE_BYTES = 4 * 1024 * 1024;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
// codex-pets.net validates its route ids with /^[a-z0-9]+(?:-[a-z0-9]+)*$/ (adapters/cloudflare-worker
// src/api/constants.ts and validation.ts): single dashes only, never a leading or trailing dash, and
// the site itself sets no length limit. The only local ceiling is the IPC code field, capped at 4096
// characters before any request is built, so a long but structurally valid id is kept whole.
const CODEX_CODE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_CODE_LENGTH = 4096;
const PETDEX_HOSTS = new Set(["petdex.dev"]);
const CODEX_HOSTS = new Set(["codex-pets.net"]);
// The former Codex site stays recognised only so its links can be refused with a clear message;
// nothing in this file ever requests these hosts.
const RETIRED_CODEX_HOSTS = new Set(["codex-pet.org", "assets.codex-pet.org"]);

function validSource(source) {
  if (source !== "petdex" && source !== "codex") throw new Error('source must be "petdex" or "codex"');
  return source;
}

function normalizeSlug(value, source) {
  const slug = String(value || "").trim().toLowerCase();
  if (source === "codex") {
    if (slug.length > MAX_CODE_LENGTH || !CODEX_CODE.test(slug)) throw new Error("invalid codex pet code");
    return slug;
  }
  if (!SLUG.test(slug) || slug.length > 64) throw new Error(`invalid ${source} pet code`);
  return slug;
}

// One identity string per community pet. The library hashes it into the stored pet id and the
// settings page hashes the same string to match catalog tiles against local pets, so both sides
// must call this function. Petdex keeps its historical "petdex:<slug>". Codex now lives on
// codex-pets.net and uses the site-qualified "codex-pets.net:<id>", which never collides with the
// pets already imported from the retired codex-pet.org site ("codex:<slug>").
const IDENTITY_PREFIX = { petdex: "petdex", codex: "codex-pets.net" };
function petIdentity(source, code) {
  validSource(source);
  return `${IDENTITY_PREFIX[source]}:${String(code === undefined || code === null ? "" : code).trim().toLowerCase()}`;
}

function sourceFromHost(hostname) {
  if (PETDEX_HOSTS.has(hostname.toLowerCase())) return "petdex";
  if (CODEX_HOSTS.has(hostname.toLowerCase())) return "codex";
  return null;
}

function decodeSegment(value, label) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`unsupported ${label} pet link`);
  }
}

// codex-pets.net publishes the same pet as a hash route (/#/pets/<id>), a share link
// (/share/<id>), an API record (/api/pets/<id>) and a download link
// (/api/pets/<id>/download?v=...). Only the id is taken from any of them: every request is built
// from the validated id afterwards, so tracking parameters never reach the network.
function codexRouteCode(url) {
  const hash = url.hash.startsWith("#/") ? url.hash.slice(1).split("?")[0] : "";
  // The hash route only exists at the site root: a link on any other path that also carries one
  // would name two different pets, so it is refused instead of picking one.
  if (url.pathname === "/" || url.pathname === "") {
    const route = hash.match(/^\/pets\/([^/]+)\/?$/);
    return route ? decodeSegment(route[1], "codex-pets.net") : null;
  }
  if (hash) throw new Error("unsupported codex-pets.net pet link");
  const share = url.pathname.match(/^\/share\/([^/]+)\/?$/);
  if (share) return decodeSegment(share[1], "codex-pets.net");
  const api = url.pathname.match(/^\/api\/pets\/([^/]+)(?:\/download)?\/?$/);
  return api ? decodeSegment(api[1], "codex-pets.net") : null;
}

function codeFromUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const source = sourceFromHost(url.hostname);
  if (!source) return null;
  if (url.protocol !== "https:" || url.username || url.password || url.port) throw new Error("pet links must use the official HTTPS site");
  if (source === "petdex") {
    const match = url.pathname.match(/^\/(?:pets|install|api\/install)\/([^/]+)\/?$/);
    if (!match) throw new Error(`unsupported ${source} pet link`);
    return { source, slug: decodeSegment(match[1], source) };
  }
  const slug = codexRouteCode(url);
  if (!slug) throw new Error(`unsupported ${source} pet link`);
  return { source, slug };
}

function parseCode(text, source) {
  if (source !== undefined && source !== null) validSource(source);
  if (typeof text !== "string" || text.trim().length === 0 || text.length > 8192) throw new Error("enter a pet code, official pet link, or install command");
  const input = text.trim();
  const urls = input.match(/https?:\/\/[^\s'"<>]+/gi) || [];
  const linked = urls.map(codeFromUrl).filter(Boolean);
  if (linked.length) {
    const unique = new Map(linked.map((item) => [`${item.source}:${item.slug.toLowerCase()}`, item]));
    if (unique.size !== 1) throw new Error("text contains more than one pet link");
    const item = [...unique.values()][0];
    return { source: item.source, code: normalizeSlug(item.slug, item.source) };
  }

  const command = input.replace(/^(?:\$|>)\s*/, "");
  const petdexCommand = command.match(/^npx\s+(?:--yes\s+)?petdex\s+install\s+([a-z0-9][a-z0-9-]{0,63})\s*$/i);
  const codexCommand = command.match(/^npx\s+(?:--yes\s+)?(?:codex-pets|codex-pet-installer)\s+add\s+([a-z0-9][a-z0-9-]*)\s*$/i);
  const found = petdexCommand ? { source: "petdex", slug: petdexCommand[1] } : codexCommand ? { source: "codex", slug: codexCommand[1] } : null;
  if (found) {
    return { source: found.source, code: normalizeSlug(found.slug, found.source) };
  }

  if (/^https?:\/\//i.test(input)) {
    let host;
    try { host = new URL(input).hostname.toLowerCase(); } catch { /* reported below */ }
    if (host && RETIRED_CODEX_HOSTS.has(host)) throw new Error("codex-pet.org links are retired; use a https://codex-pets.net link");
    if (host && (host === "petdex.dev" || CODEX_HOSTS.has(host))) throw new Error("unsupported official pet URL");
    throw new Error("only official pet links are supported");
  }
  if (!source) throw new Error('a bare pet code requires source "petdex" or "codex"');
  return { source, code: normalizeSlug(input, source) };
}

/**
 * transport must cap the response while streaming (not only after buffering),
 * stay on HTTPS, and permit at most three redirects. Redirects must remain
 * within the originating service: petdex.dev -> petdex.dev/assets.petdex.dev;
 * assets.petdex.dev -> itself; codex-pets.net -> itself. This callback returns
 * only bytes, so it is the boundary that must enforce redirect targets and the
 * supplied byte cap.
 */
async function request(transport, url, maxBytes) {
  let result;
  try {
    result = await transport(url, maxBytes);
  } catch (error) {
    throw new Error(`download failed for ${new URL(url).hostname}: ${error && error.message ? error.message : error}`);
  }
  if (!Buffer.isBuffer(result)) throw new Error("transport must return a Buffer");
  if (result.length > maxBytes) throw new Error(`response exceeds ${maxBytes} byte limit`);
  return result;
}

function safePetdexAsset(raw, suffix) {
  let url;
  try { url = new URL(raw); } catch { throw new Error("Petdex installer contains an invalid asset URL"); }
  if (url.protocol !== "https:" || url.hostname !== "assets.petdex.dev" || url.username || url.password || url.port || url.search || url.hash) {
    throw new Error("Petdex installer points outside the approved asset host");
  }
  if (!suffix.test(url.pathname)) throw new Error("Petdex installer has an unsupported asset path");
  return url.href;
}

function petdexAssets(scriptBytes) {
  const text = scriptBytes.toString("utf8");
  const matches = [...text.matchAll(/https:\/\/[^\s'"<>]+/g)].map((match) => match[0].replace(/[),;]+$/, ""));
  const jsonUrls = matches.filter((url) => /petjson(?:-[a-z0-9]+)?\.json$/i.test(new URL(url).pathname));
  const spriteUrls = matches.filter((url) => /sprite(?:-[a-z0-9]+)?\.(?:webp|png)$/i.test(new URL(url).pathname));
  if (jsonUrls.length !== 1 || spriteUrls.length !== 1) throw new Error("Petdex installer must name exactly one petjson and one spritesheet");
  return {
    manifestUrl: safePetdexAsset(jsonUrls[0], /\/petjson(?:-[a-z0-9]+)?\.json$/i),
    spriteUrl: safePetdexAsset(spriteUrls[0], /\/sprite(?:-[a-z0-9]+)?\.(?:webp|png)$/i),
  };
}

function safeManifestSpritePath(value) {
  const path = typeof value === "string" && value.trim() ? value.trim() : "spritesheet.webp";
  if (path.length > 512 || path.startsWith("/") || path.includes("\\") || path.includes(":") || /[\u0000-\u001f\u007f]/.test(path)) {
    throw new Error("invalid pet manifest: unsafe spritesheetPath");
  }
  const parts = path.split("/");
  if (parts.some((part) => !part || part === ".." || part.toLowerCase() === "__proto__")) throw new Error("invalid pet manifest: unsafe spritesheetPath");
  const normalized = parts.filter((part) => part !== ".").join("/");
  if (!/\.(?:png|webp)$/i.test(normalized)) throw new Error("invalid pet manifest: spritesheetPath must name a PNG or WebP");
  return normalized;
}

const ZIP_SOURCES = new Set(["petdex", "codex"]);
function zipSource(manifest) {
  for (const value of [manifest && manifest.source, manifest && manifest.metadata && manifest.metadata.source]) {
    if (typeof value !== "string") continue;
    const normalized = value.trim().toLowerCase();
    if (ZIP_SOURCES.has(normalized)) return normalized;
  }
  return "zip";
}

function buildResult(source, code, manifest, spriteBytes, fallbackName, spritePath) {
  const safePath = safeManifestSpritePath(spritePath || manifest.spritesheetPath);
  const info = validateSprite(spriteBytes, safePath);
  return {
    id: petIdentity(source, code),
    name: displayName(manifest, fallbackName || code),
    mime: info.mime,
    bytes: spriteBytes,
    description: manifestDescription(manifest),
    source,
  };
}

async function communityAssets(code, transport) {
  let bytes;
  try {
    bytes = await request(transport, `https://petdex.dev/api/install-pet/${code}`, MAX_JSON_BYTES);
  } catch (error) {
    // Older listings may only publish the text installer. Never downgrade malformed metadata.
    if (/HTTP (?:404|410)$/.test(error.message)) return null;
    throw error;
  }
  const payload = JSON.parse(bytes.toString("utf8"));
  const row = payload?.pet ?? payload;
  if (!row || (row.slug !== undefined && row.slug !== code)) throw Error("Unexpected Petdex metadata");
  const manifestUrl = row.petJsonUrl ?? row.petJsonPath ?? row.manifestUrl;
  return {
    manifestUrl: safePetdexAsset(manifestUrl, /\.json$/i),
    spriteUrl: safePetdexAsset(row.spritesheetUrl ?? row.spritesheetPath ?? row.spriteUrl, /\.(?:webp|png)$/i),
  };
}

async function fromPetdex(code, transport, community) {
  let assets = community ? await communityAssets(code, transport) : null;
  if (!assets) {
    const script = await request(transport, `https://petdex.dev/api/install/${code}`, MAX_SCRIPT_BYTES);
    assets = petdexAssets(script); // Extract URLs only; the installer is never executed.
  }
  const [manifestBytes, spriteBytes] = await Promise.all([
    request(transport, assets.manifestUrl, MAX_JSON_BYTES),
    request(transport, assets.spriteUrl, MAX_SPRITE_BYTES),
  ]);
  const manifest = readManifest(manifestBytes);
  return buildResult("petdex", code, manifest, spriteBytes, code, manifest.spritesheetPath || "spritesheet.webp");
}

// codex-pets.net serves the whole package as a ZIP, so the response runs through exactly the same
// archive checks as a manual ZIP import: one pet.json, a safe in-package spritesheet path, real
// atlas geometry. The stored identity comes from the requested site id, never from the ZIP's own
// manifest id, because the two are allowed to differ and the site id is the stable one.
async function fromCodex(code, transport) {
  const archive = await request(transport, `https://codex-pets.net/api/pets/${encodeURIComponent(code)}/download`, MAX_ARCHIVE_BYTES);
  const { manifest, spriteEntry, info } = readZipPackage(archive);
  return {
    id: petIdentity("codex", code),
    name: displayName(manifest, code),
    mime: info.mime,
    bytes: spriteEntry.bytes,
    description: manifestDescription(manifest),
    source: "codex",
  };
}

async function fromCode(text, source, transport, { community = false } = {}) {
  if (typeof transport !== "function") throw new Error("transport must be async (url, maxBytes) => Buffer");
  const parsed = parseCode(text, source);
  if (community && (parsed.source !== source || text !== parsed.code)) throw Error("Expected a community pet slug");
  return parsed.source === "petdex" ? fromPetdex(parsed.code, transport, community) : fromCodex(parsed.code, transport);
}

function normalizedAssetPath(manifestPath, assetPath) {
  const base = manifestPath.includes("/") ? manifestPath.slice(0, manifestPath.lastIndexOf("/")) : "";
  const combined = base ? `${base}/${assetPath}` : assetPath;
  const parts = [];
  for (const part of combined.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") throw new Error("invalid pet manifest: spritesheetPath escapes its package directory");
    parts.push(part);
  }
  return parts.join("/").normalize("NFC").toLowerCase();
}

function readZipPackage(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new Error("ZIP input must be a Buffer");
  if (buffer.length > MAX_ARCHIVE_BYTES) throw new Error("ZIP archive exceeds 8 MiB");
  const entries = unzip(buffer);
  const files = entries.filter((entry) => !entry.directory);
  const manifestFiles = files.filter((entry) => entry.name.split("/").pop().toLowerCase() === "pet.json");
  if (manifestFiles.length !== 1) throw new Error("ZIP must contain exactly one pet.json");
  const manifestEntry = manifestFiles[0];
  const manifest = readManifest(manifestEntry.bytes);
  const spritePath = safeManifestSpritePath(manifest.spritesheetPath);
  const lookup = new Map(files.map((entry) => [entry.name.normalize("NFC").toLowerCase(), entry]));
  const spriteEntry = lookup.get(normalizedAssetPath(manifestEntry.name, spritePath)) || lookup.get(spritePath.normalize("NFC").toLowerCase());
  if (!spriteEntry) throw new Error(`ZIP spritesheet not found: ${spritePath}`);
  const info = validateSprite(spriteEntry.bytes, spritePath);
  return { manifest, spritePath, spriteEntry, info };
}

function fromZip(buffer) {
  const { manifest, spriteEntry, info } = readZipPackage(buffer);
  const hash = createHash("sha256").update(buffer).digest("hex");
  return {
    id: `zip:${hash}`,
    name: displayName(manifest, manifest.id || "ZIP pet"),
    mime: info.mime,
    bytes: spriteEntry.bytes,
    description: manifestDescription(manifest),
    source: zipSource(manifest),
  };
}

module.exports = { fromCode, fromZip, parseCode, petIdentity, validSource, normalizeSlug };
