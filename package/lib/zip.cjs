"use strict";

const zlib = require("node:zlib");

const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 32;
const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const DESCRIPTOR_SIGNATURE = 0x08074b50;

let crcTable;
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let bit = 0; bit < 8; bit += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function fail(message) {
  throw new Error(`invalid ZIP: ${message}`);
}

function decodeName(raw, flags) {
  if (flags & 0x0800) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      fail("entry name is not valid UTF-8");
    }
  }
  if (raw.some((byte) => byte > 0x7f)) fail("non-ASCII entry name lacks the UTF-8 flag");
  return raw.toString("ascii");
}

function normalizeEntryName(name, directory) {
  if (!name || name.length > 1024 || /[\u0000-\u001f\u007f]/.test(name)) fail("unsafe entry name");
  if (name.includes("\\") || name.includes(":") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    fail(`absolute or platform-specific path: ${name}`);
  }
  if (directory !== name.endsWith("/")) fail(`file/directory marker mismatch: ${name}`);
  const parts = name.split("/");
  if (directory) parts.pop();
  if (!parts.length || parts.some((part) => !part || part === "." || part === ".." || part.length > 255)) {
    fail(`unsafe path segment: ${name}`);
  }
  for (const part of parts) {
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) fail(`reserved path segment: ${name}`);
  }
  return parts.join("/").normalize("NFC");
}

function findEocd(buffer) {
  const first = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= first; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== EOCD_SIGNATURE) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength === buffer.length) return offset;
  }
  fail("end-of-central-directory record not found");
}

function unzip(buffer) {
  if (!Buffer.isBuffer(buffer)) fail("input must be a Buffer");
  if (buffer.length < 22 || buffer.length > MAX_ARCHIVE_BYTES) fail("archive size must be between 22 bytes and 8 MiB");
  const eocd = findEocd(buffer);
  const disk = buffer.readUInt16LE(eocd + 4);
  const centralDisk = buffer.readUInt16LE(eocd + 6);
  const diskEntries = buffer.readUInt16LE(eocd + 8);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (disk || centralDisk || diskEntries !== entryCount) fail("multi-disk archives are not supported");
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) fail("ZIP64 archives are not supported");
  if (entryCount > MAX_ENTRIES) fail("archive has too many entries");
  if (centralOffset + centralSize !== eocd) fail("central directory bounds are inconsistent");

  const entries = [];
  const names = new Map();
  let cursor = centralOffset;
  let expandedTotal = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > eocd || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) fail("malformed central directory");
    const madeBy = buffer.readUInt16LE(cursor + 4) >>> 8;
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const diskStart = buffer.readUInt16LE(cursor + 34);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const nextCentral = cursor + 46 + nameLength + extraLength + commentLength;
    if (nextCentral > eocd) fail("truncated central directory entry");
    if (diskStart || compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) fail("multi-disk or ZIP64 entry is not supported");
    if (method !== 0 && method !== 8) fail(`compression method ${method} is not supported`);
    const allowedFlags = 0x0808 | (method === 8 ? 0x0006 : 0);
    if (flags & ~allowedFlags) fail("encrypted or unsupported entry flags");
    const rawName = buffer.subarray(cursor + 46, cursor + 46 + nameLength);
    const name = decodeName(rawName, flags);
    const directory = name.endsWith("/");
    const normalized = normalizeEntryName(name, directory);
    const key = normalized.toLowerCase();
    if (names.has(key)) fail(`duplicate entry: ${name}`);
    names.set(key, directory ? "directory" : "file");

    const unixMode = madeBy === 3 ? (externalAttrs >>> 16) & 0xffff : 0;
    const type = unixMode & 0xf000;
    if (type && type !== 0x8000 && type !== 0x4000) fail(`non-regular file entry: ${name}`);
    if (directory !== (type === 0x4000 || name.endsWith("/"))) fail(`entry type mismatch: ${name}`);
    if (directory && (size || compressedSize || expectedCrc)) fail(`directory has payload: ${name}`);
    if (!directory) {
      expandedTotal += size;
      if (size > MAX_EXPANDED_BYTES || expandedTotal > MAX_EXPANDED_BYTES) fail("expanded archive exceeds 8 MiB");
    }

    if (localOffset + 30 > centralOffset || buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) fail(`invalid local header: ${name}`);
    const localFlags = buffer.readUInt16LE(localOffset + 6);
    const localMethod = buffer.readUInt16LE(localOffset + 8);
    const localCrc = buffer.readUInt32LE(localOffset + 14);
    const localCompressed = buffer.readUInt32LE(localOffset + 18);
    const localSize = buffer.readUInt32LE(localOffset + 22);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    if (localFlags !== flags || localMethod !== method) fail(`local and central headers disagree: ${name}`);
    if (localNameLength !== rawName.length || dataOffset + compressedSize > centralOffset) fail(`invalid payload bounds: ${name}`);
    if (!buffer.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(rawName)) fail(`local entry name differs: ${name}`);
    if (!(flags & 0x0008) && (localCrc !== expectedCrc || localCompressed !== compressedSize || localSize !== size)) {
      fail(`local sizes or CRC differ: ${name}`);
    }
    if ((flags & 0x0008) && ((localCrc && localCrc !== expectedCrc) || (localCompressed && localCompressed !== compressedSize) || (localSize && localSize !== size))) {
      fail(`local descriptor values differ: ${name}`);
    }

    const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);
    let content;
    try {
      if (method === 0) {
        if (compressedSize !== size) fail(`stored entry size differs: ${name}`);
        content = Buffer.from(compressed);
      } else {
        content = zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(1, size + 1) });
      }
    } catch (error) {
      if (error && error.message && error.message.startsWith("invalid ZIP:")) throw error;
      fail(`cannot inflate ${name}: ${error.message}`);
    }
    if (content.length !== size) fail(`expanded size differs: ${name}`);
    if (crc32(content) !== expectedCrc) fail(`CRC mismatch: ${name}`);

    let recordEnd = dataOffset + compressedSize;
    if (flags & 0x0008) {
      let descriptorOffset = recordEnd;
      if (descriptorOffset + 4 <= centralOffset && buffer.readUInt32LE(descriptorOffset) === DESCRIPTOR_SIGNATURE) descriptorOffset += 4;
      if (descriptorOffset + 12 > centralOffset) fail(`truncated data descriptor: ${name}`);
      const descriptorCrc = buffer.readUInt32LE(descriptorOffset);
      const descriptorCompressed = buffer.readUInt32LE(descriptorOffset + 4);
      const descriptorSize = buffer.readUInt32LE(descriptorOffset + 8);
      if (descriptorCrc !== expectedCrc || descriptorCompressed !== compressedSize || descriptorSize !== size) fail(`data descriptor differs: ${name}`);
      recordEnd = descriptorOffset + 12;
    }

    entries.push({ name: normalized, directory, bytes: directory ? null : content, localOffset, recordEnd });
    cursor = nextCentral;
  }
  if (cursor !== eocd) fail("central directory entry count or size differs");

  const paths = new Map(entries.map((entry) => [entry.name.toLowerCase(), entry.directory ? "directory" : "file"]));
  for (const entry of entries) {
    const parts = entry.name.split("/");
    for (let count = 1; count < parts.length; count += 1) {
      const parent = parts.slice(0, count).join("/").toLowerCase();
      if (paths.get(parent) === "file") fail(`file is also used as a directory: ${entry.name}`);
    }
    if (!entry.directory && paths.get(entry.name.toLowerCase()) === "directory") fail(`file/directory collision: ${entry.name}`);
  }
  const records = [...entries].sort((a, b) => a.localOffset - b.localOffset);
  for (let index = 1; index < records.length; index += 1) {
    if (records[index].localOffset < records[index - 1].recordEnd) fail("overlapping local file records");
  }
  return entries;
}

module.exports = { crc32, unzip };
