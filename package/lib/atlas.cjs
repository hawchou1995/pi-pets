"use strict";

const zlib = require("node:zlib");

const MAX_SPRITE_BYTES = 4 * 1024 * 1024;
const CANVASES = new Set(["1536x1872", "1536x2288"]);

let pngCrcTable;
function crc32(bytes) {
  if (!pngCrcTable) {
    pngCrcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let bit = 0; bit < 8; bit += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      pngCrcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = pngCrcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function reject(message) {
  throw new Error(`invalid sprite: ${message}`);
}

function checkCanvas(width, height) {
  if (!CANVASES.has(`${width}x${height}`)) {
    reject(`canvas ${width}x${height} is not a supported 8x9 or 8x11 sheet of 192x208 frames`);
  }
  return { width, height };
}

function pngDimensions(bytes) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(signature)) reject("bad PNG signature");
  let offset = 8;
  let width;
  let height;
  let bitDepth;
  let colorType;
  let interlace;
  let sawHeader = false;
  let sawPalette = false;
  let paletteEntries = 0;
  let sawData = false;
  let endedData = false;
  let sawEnd = false;
  const imageData = [];
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) reject("truncated PNG chunk");
    const length = bytes.readUInt32BE(offset);
    const typeOffset = offset + 4;
    const dataOffset = offset + 8;
    const end = dataOffset + length;
    if (end + 4 > bytes.length) reject("PNG chunk exceeds file bounds");
    const type = bytes.toString("ascii", typeOffset, dataOffset);
    if (!/^[A-Za-z]{4}$/.test(type) || (type.charCodeAt(2) & 0x20)) reject("invalid PNG chunk type");
    const expectedCrc = bytes.readUInt32BE(end);
    if (crc32(bytes.subarray(typeOffset, end)) !== expectedCrc) reject(`PNG ${type} CRC mismatch`);
    if (!sawHeader && type !== "IHDR") reject("IHDR is not the first PNG chunk");
    if (type === "IHDR") {
      if (sawHeader || length !== 13) reject("invalid PNG IHDR");
      width = bytes.readUInt32BE(dataOffset);
      height = bytes.readUInt32BE(dataOffset + 4);
      bitDepth = bytes[dataOffset + 8];
      colorType = bytes[dataOffset + 9];
      if (bytes[dataOffset + 10] !== 0 || bytes[dataOffset + 11] !== 0) reject("unsupported PNG compression or filter method");
      interlace = bytes[dataOffset + 12];
      if (interlace > 1) reject("unsupported PNG interlace method");
      sawHeader = true;
    } else if (type === "PLTE") {
      if (sawPalette || sawData || length === 0 || length > 768 || length % 3 !== 0 || colorType === 0 || colorType === 4) reject("invalid PNG palette");
      paletteEntries = length / 3;
      sawPalette = true;
    } else if (type === "IDAT") {
      if (endedData) reject("PNG IDAT chunks are not contiguous");
      sawData = true;
      imageData.push(bytes.subarray(dataOffset, end));
    } else if (type === "IEND") {
      if (length !== 0 || !sawData || sawEnd) reject("invalid PNG IEND");
      sawEnd = true;
      if (end + 4 !== bytes.length) reject("trailing bytes after PNG IEND");
    } else {
      if (sawData) endedData = true;
      if (!(type.charCodeAt(0) & 0x20) && !["IHDR", "PLTE", "IDAT", "IEND"].includes(type)) reject(`unknown critical PNG chunk ${type}`);
    }
    if (type !== "IDAT" && sawData && type !== "IEND") endedData = true;
    offset = end + 4;
    if (sawEnd) break;
  }
  if (!sawHeader || !sawData || !sawEnd) reject("incomplete PNG");
  checkCanvas(width, height);

  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 })[colorType];
  const validDepths = ({ 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] })[colorType];
  if (!channels || !validDepths.includes(bitDepth)) reject("unsupported PNG color type or bit depth");
  if (colorType === 3 && !sawPalette) reject("indexed PNG has no palette");
  if (colorType === 3 && paletteEntries > (1 << bitDepth)) reject("PNG palette exceeds indexed bit depth");

  const passes = interlace === 0
    ? [[0, 0, 1, 1]]
    : [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
  const rowBytes = [];
  let expectedInflated = 0;
  const bitsPerPixel = channels * bitDepth;
  for (const [x0, y0, dx, dy] of passes) {
    const passWidth = width <= x0 ? 0 : Math.ceil((width - x0) / dx);
    const passHeight = height <= y0 ? 0 : Math.ceil((height - y0) / dy);
    if (!passWidth || !passHeight) continue;
    const rowLength = Math.ceil((passWidth * bitsPerPixel) / 8);
    rowBytes.push({ rowLength, passHeight });
    expectedInflated += (rowLength + 1) * passHeight;
  }
  let decoded;
  try {
    // checkCanvas has already limited the canvas to one of two known grids.
    decoded = zlib.inflateSync(Buffer.concat(imageData), { maxOutputLength: expectedInflated });
  } catch (error) {
    reject(`PNG image data cannot be inflated: ${error.message}`);
  }
  if (decoded.length !== expectedInflated) reject("PNG decoded pixel size does not match its canvas");
  let cursor = 0;
  for (const pass of rowBytes) {
    for (let row = 0; row < pass.passHeight; row += 1) {
      if (decoded[cursor] > 4) reject("invalid PNG row filter");
      cursor += pass.rowLength + 1;
    }
  }
  return { width, height, mime: "image/png" };
}

function readWebpChunkSize(bytes, offset) {
  if (offset + 8 > bytes.length) reject("truncated WebP chunk header");
  const size = bytes.readUInt32LE(offset + 4);
  const data = offset + 8;
  const end = data + size;
  if (end + (size & 1) > bytes.length) reject("WebP chunk exceeds file bounds");
  if ((size & 1) && bytes[end] !== 0) reject("non-zero WebP chunk padding");
  return { type: bytes.toString("ascii", offset, offset + 4), size, data, end, next: end + (size & 1) };
}

function webpDimensions(bytes) {
  if (bytes.length < 20 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP") {
    reject("bad WebP RIFF signature");
  }
  if (bytes.readUInt32LE(4) !== bytes.length - 8) reject("WebP RIFF length mismatch");
  let offset = 12;
  let width;
  let height;
  let extended = false;
  let sawImage = false;
  while (offset < bytes.length) {
    const chunk = readWebpChunkSize(bytes, offset);
    if (chunk.type === "VP8X") {
      if (offset !== 12 || extended || chunk.size !== 10) reject("invalid WebP VP8X header");
      extended = true;
      width = 1 + bytes[chunk.data + 4] + (bytes[chunk.data + 5] << 8) + (bytes[chunk.data + 6] << 16);
      height = 1 + bytes[chunk.data + 7] + (bytes[chunk.data + 8] << 8) + (bytes[chunk.data + 9] << 16);
    } else if (chunk.type === "VP8L") {
      if (sawImage || chunk.size < 6 || bytes[chunk.data] !== 0x2f) reject("invalid WebP VP8L image data");
      sawImage = true;
      const bits = bytes.readUInt32LE(chunk.data + 1);
      const imageWidth = (bits & 0x3fff) + 1;
      const imageHeight = ((bits >>> 14) & 0x3fff) + 1;
      if (extended && (width !== imageWidth || height !== imageHeight)) reject("WebP frame size differs from canvas");
      if (!extended) ({ width, height } = { width: imageWidth, height: imageHeight });
    } else if (chunk.type === "VP8 ") {
      if (sawImage || chunk.size < 11 || bytes[chunk.data + 3] !== 0x9d || bytes[chunk.data + 4] !== 0x01 || bytes[chunk.data + 5] !== 0x2a) {
        reject("invalid WebP VP8 image data");
      }
      sawImage = true;
      const imageWidth = bytes.readUInt16LE(chunk.data + 6) & 0x3fff;
      const imageHeight = bytes.readUInt16LE(chunk.data + 8) & 0x3fff;
      if (extended && (width !== imageWidth || height !== imageHeight)) reject("WebP frame size differs from canvas");
      if (!extended) ({ width, height } = { width: imageWidth, height: imageHeight });
    }
    offset = chunk.next;
  }
  if (offset !== bytes.length || !sawImage || !width || !height) reject("incomplete WebP image");
  checkCanvas(width, height);
  return { width, height, mime: "image/webp" };
}

function validateSprite(bytes, expectedPath) {
  if (!Buffer.isBuffer(bytes)) reject("sprite must be a Buffer");
  if (bytes.length === 0 || bytes.length > MAX_SPRITE_BYTES) reject("sprite must be at most 4 MiB");
  let info;
  if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80) info = pngDimensions(bytes);
  else if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF") info = webpDimensions(bytes);
  else reject("only PNG and WebP spritesheets are supported");
  if (expectedPath) {
    const ext = String(expectedPath).split(".").pop().toLowerCase();
    if ((info.mime === "image/png" && ext !== "png") || (info.mime === "image/webp" && ext !== "webp")) {
      reject("sprite filename extension does not match its image type");
    }
  }
  return info;
}

function readManifest(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > 256 * 1024) throw new Error("invalid pet manifest: size must be at most 256 KiB");
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`invalid pet manifest JSON: ${error.message}`);
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("invalid pet manifest: expected an object");
  return manifest;
}

function displayName(manifest, fallback) {
  const value = [manifest.displayName, manifest.name, manifest.title, fallback].find((item) => typeof item === "string" && item.trim());
  const name = String(value || "Pet").trim();
  if (name.length > 128 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error("invalid pet manifest: invalid display name");
  return name;
}

const MAX_DESCRIPTION = 280;

function cleanDescription(value, limit = MAX_DESCRIPTION) {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, limit) : null;
}

function manifestDescription(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return null;
  for (const box of [manifest, manifest.metadata]) {
    if (!box || typeof box !== "object" || Array.isArray(box)) continue;
    for (const field of ["description", "summary"]) {
      const value = cleanDescription(box[field]);
      if (value) return value;
    }
  }
  return null;
}

module.exports = { MAX_DESCRIPTION, MAX_SPRITE_BYTES, cleanDescription, displayName, manifestDescription, readManifest, validateSprite };
