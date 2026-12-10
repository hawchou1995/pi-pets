"use strict";

// Pointer hit tests inside the renderer. These do not change the native window's input region.
window.ModelHit = (() => {
  const W = 192, H = 208, COLUMNS = 8, STRIDE = COLUMNS * W;
  const ALPHA_MIN = 24; // Ignore nearly invisible anti-aliasing fringes.
  // Row 0 carries the idle loop and the widget paints only its first six frames there.
  const IDLE_ROW = 0, IDLE_FRAMES = 6;
  let mask = null, frameX = 0, frameY = 0;
  // Painted pixels of each sheet frame, in frame-local source pixels (0..W / 0..H). One scan of the
  // sheet answers "idle", "all" and "current", so a caller never re-reads pixels to measure the pet.
  let frames = [];
  let allBox = null, idleBox = null;

  function union(a, b) {
    if (!b) return a ? { x: a.x, y: a.y, width: a.width, height: a.height } : null;
    if (!a) return { x: b.x, y: b.y, width: b.width, height: b.height };
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return {
      x,
      y,
      width: Math.max(a.x + a.width, b.x + b.width) - x,
      height: Math.max(a.y + a.height, b.y + b.height) - y,
    };
  }

  function setAtlas(image) {
    mask = null;
    frameX = frameY = 0;
    frames = [];
    allBox = idleBox = null;
    const rowCount = image.naturalHeight / H;
    if (image.naturalWidth !== STRIDE || (rowCount !== 9 && rowCount !== 11)) return;
    try {
      // Read one row of frames at a time. Retain one bit per source pixel, not an RGBA image.
      const band = document.createElement("canvas");
      band.width = STRIDE;
      band.height = H;
      const ctx = band.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      const bits = new Uint8Array(STRIDE * image.naturalHeight / 8);
      const boxes = new Array(rowCount * COLUMNS).fill(null);
      for (let r = 0; r < rowCount; r++) {
        ctx.clearRect(0, 0, STRIDE, H);
        ctx.drawImage(image, 0, r * H, STRIDE, H, 0, 0, STRIDE, H);
        const rgba = ctx.getImageData(0, 0, STRIDE, H).data;
        const start = r * H * STRIDE;
        // Every frame is measured in this same pass: a whole-frame box would make a wide sheet look
        // like a big rectangle, so the envelope follows the pixels that actually paint.
        for (let c = 0; c < COLUMNS; c++) {
          let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
          for (let y = 0; y < H; y++) {
            const base = y * STRIDE + c * W;
            for (let x = 0; x < W; x++) {
              const i = base + x;
              if (rgba[4*i+3] < ALPHA_MIN) continue;
              bits[(start+i) >> 3] |= 1 << (i & 7);
              if (x < left) left = x;
              if (x > right) right = x;
              if (y < top) top = y;
              if (y > bottom) bottom = y;
            }
          }
          // An unused or fully transparent frame keeps a null box instead of a zero-area one.
          if (right < left || bottom < top) continue;
          boxes[r * COLUMNS + c] = {
            x: left,
            y: top,
            width: right - left + 1,
            height: bottom - top + 1,
          };
        }
      }
      mask = bits;
      frames = boxes;
      // "all" is every painted frame of the sheet; "idle" only the frames row 0 actually spends.
      for (const box of boxes) allBox = union(allBox, box);
      for (let c = 0; c < Math.min(IDLE_FRAMES, COLUMNS); c++) {
        idleBox = union(idleBox, boxes[IDLE_ROW * COLUMNS + c]);
      }
    } catch {
      // An unreadable sheet has no pointer target. Keyboard and strip controls remain available.
      mask = null;
      frames = [];
      allBox = idleBox = null;
    }
  }

  function atlasHit(atlas, x, y) {
    if (!mask) return false;
    const rect = atlas.getBoundingClientRect();
    if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return false;
    const px = Math.floor((x-rect.left) * W / rect.width);
    const py = Math.floor((y-rect.top) * H / rect.height);
    const i = (frameY + py) * STRIDE + frameX + px;
    return (mask[i >> 3] & (1 << (i & 7))) !== 0;
  }

  function mossHit(x, y) {
    // Account for the SVG viewBox and its live CSS animation, including paint outside the button.
    const svg = document.getElementById("moss");
    for (const shape of svg.querySelectorAll("path")) {
      const matrix = shape.getScreenCTM();
      if (!matrix) continue;
      const point = new DOMPoint(x, y).matrixTransform(matrix.inverse());
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
      const paint = getComputedStyle(shape);
      if (paint.fill !== "none" && Number(paint.fillOpacity) && shape.isPointInFill(point)) return true;
      if (paint.stroke !== "none" && Number(paint.strokeOpacity) && shape.isPointInStroke(point)) return true;
    }
    return false;
  }

  /* ---- Painted outline, in CSS client pixels ---------------------------------------------- */

  // A box only counts when it has a real area and finite edges; nothing else may leave this module.
  function tidy(box) {
    if (!box || !(box.width > 0) || !(box.height > 0)) return null;
    if (![box.x, box.y, box.width, box.height].every(Number.isFinite)) return null;
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  }

  // One frame-local envelope mapped through the atlas element's live CSS box.
  function atlasBounds(box) {
    if (!box) return null;
    const rect = document.getElementById("atlas").getBoundingClientRect();
    const sx = rect.width / W, sy = rect.height / H;
    return tidy({
      x: rect.left + box.x * sx,
      y: rect.top + box.y * sy,
      width: box.width * sx,
      height: box.height * sy,
    });
  }

  /* Moss is a vector pet: the <svg> and the figure button are boxes far larger than the drawing, so
     the outline is the union of the shapes that really paint. Each path is measured in its own user
     space and mapped through a CTM, so a hover/task CSS transform is included instead of guessed;
     a path with neither fill nor stroke is not part of Moss and is skipped. Stroke paint sits half
     a stroke width outside the geometry, which is why the mapped box is padded by it. */
  function mossBounds(live) {
    const svg = document.getElementById("moss");
    if (!svg) return null;
    // The live pose needs the #moss CSS animation, which only getScreenCTM() reports. The static
    // pose is the same drawing at rest, so its CTM is mapped into the figure's client box.
    const origin = live ? null : document.getElementById("figure")?.getBoundingClientRect();
    let box = null;
    for (const shape of svg.querySelectorAll("path")) {
      const paint = getComputedStyle(shape);
      const strokeWidth = parseFloat(paint.strokeWidth) || 0;
      const filled = paint.fill !== "none" && Number(paint.fillOpacity) > 0;
      const stroked = paint.stroke !== "none" && strokeWidth > 0 && Number(paint.strokeOpacity) > 0;
      if (!filled && !stroked) continue;
      const matrix = live ? shape.getScreenCTM() : shape.getCTM();
      if (!matrix) continue;
      const local = shape.getBBox();
      if (!(local.width > 0 || local.height > 0)) continue;
      const scale = Math.max(Math.hypot(matrix.a, matrix.b), Math.hypot(matrix.c, matrix.d));
      const pad = stroked ? (strokeWidth / 2) * scale : 0;
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      const corners = [
        [local.x, local.y],
        [local.x + local.width, local.y],
        [local.x, local.y + local.height],
        [local.x + local.width, local.y + local.height],
      ];
      for (const [cx, cy] of corners) {
        const point = new DOMPoint(cx, cy).matrixTransform(matrix);
        if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
        if (point.x < left) left = point.x;
        if (point.x > right) right = point.x;
        if (point.y < top) top = point.y;
        if (point.y > bottom) bottom = point.y;
      }
      if (!(right >= left && bottom >= top)) continue;
      left -= pad;
      top -= pad;
      right += pad;
      bottom += pad;
      if (origin) {
        left += origin.left;
        right += origin.left;
        top += origin.top;
        bottom += origin.top;
      }
      box = union(box, { x: left, y: top, width: right - left, height: bottom - top });
    }
    return tidy(box);
  }

  const KINDS = new Set(["idle", "all", "current"]);

  return {
    setAtlas,
    clearAtlas() {
      mask = null;
      frames = [];
      allBox = idleBox = null;
    },
    setFrame(row, col) { frameY = row * H; frameX = col * W; },
    hit(x, y) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
      const atlas = document.getElementById("atlas");
      return atlas.hidden ? mossHit(x, y) : atlasHit(atlas, x, y);
    },
    /* The painted envelope of the pet in CSS client pixels: "idle" is the idle row's used frames,
       "all" every painted frame of the sheet, "current" the frame on screen right now. A sheet that
       could not be read, an empty frame or a zero-area box answers null instead of a placeholder. */
    bounds(kind) {
      const key = KINDS.has(kind) ? kind : "all";
      const atlas = document.getElementById("atlas");
      if (!atlas || atlas.hidden) return mossBounds(key === "current");
      if (!mask) return null;
      if (key === "current") {
        const row = Math.floor(frameY / H), col = Math.floor(frameX / W);
        return atlasBounds(frames[row * COLUMNS + col] || null);
      }
      return atlasBounds(key === "idle" ? idleBox : allBox);
    },
  };
})();
