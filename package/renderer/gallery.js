"use strict";
/* Idle-frame thumbnails for the pet grid and the size row preview.
   A whole 1536x1872/2288 sheet is never kept around: a card only loads while it intersects the
   open panel, at most two sheets decode at a time, and the idle strip of that one sheet is
   cropped into a small canvas that is dropped again as soon as the card scrolls away or the panel
   closes. Off-screen cards keep the last painted frame; nothing is preloaded while the panel is
   closed. */
(function () {
  const COLS = 8; // every supported sheet is 8 columns wide
  const CELL_W = 192; // reference cell, used until the real sheet has been measured
  const CELL_H = 208;
  const STRIP_W = 96; // downsampled idle frame width; the card canvas is around 66x72 CSS px
  const MAX_LOADS = 2;
  // Only the no-IntersectionObserver fallback needs a cap: with a real observer every visible card
  // is loaded (two at a time) and off-screen cards are released again, so none stays blank.
  const MAX_FALLBACK_READY = 8;
  const FRAME_MS = 160;
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  const slots = new Map();
  let row = 0;
  let frames = 6;
  let root = null;
  let observer = null;
  let fetchImage = null;
  let open = false;
  let loads = 0;
  let ticker = null;

  function live() {
    return open && !document.hidden;
  }

  function onEntries(entries) {
    for (const entry of entries) {
      const slot = slots.get(entry.target);
      if (!slot) continue;
      slot.wanted = entry.isIntersecting === true && live();
      if (!slot.wanted) release(slot, false);
    }
    pump();
  }

  function observe(target) {
    if (observer) observer.observe(target);
  }

  function configure(options) {
    if (!options) return;
    if (Number.isInteger(options.row) && options.row >= 0) row = options.row;
    if (Number.isInteger(options.frames) && options.frames > 0) frames = options.frames;
    if (options.root instanceof Element && options.root !== root) {
      if (observer) observer.disconnect();
      root = options.root;
      observer =
        typeof IntersectionObserver === "function"
          ? new IntersectionObserver(onEntries, { root, threshold: 0 })
          : null;
      for (const slot of slots.values()) {
        if (observer) observer.observe(slot.canvas);
        else slot.wanted = live();
      }
    }
  }

  function setImageSource(fn) {
    fetchImage = typeof fn === "function" ? fn : null;
  }

  function setOpen(value) {
    open = value === true;
    if (!open) {
      stopTicker();
      for (const slot of slots.values()) {
        slot.wanted = false;
        release(slot, false);
      }
      return;
    }
    for (const slot of slots.values()) {
      // A failed decode is retried only when the panel is opened again, never in a scroll loop.
      if (slot.state === "error") slot.state = "blank";
      if (!observer) slot.wanted = live();
    }
    pump();
    startTicker();
  }

  function watch(canvas, id) {
    if (!canvas || typeof id !== "string" || !id) return;
    let slot = slots.get(canvas);
    if (slot) {
      if (slot.id === id) return;
      release(slot, true);
      slot.id = id;
      slot.state = "blank";
      slot.frame = 0;
      if (!observer) slot.wanted = live();
    } else {
      canvas.width = 1;
      canvas.height = 1;
      slot = {
        canvas,
        id,
        state: "blank",
        strip: null,
        frame: 0,
        token: 0,
        cellW: CELL_W,
        cellH: CELL_H,
        wanted: false,
      };
      slots.set(canvas, slot);
      observe(canvas);
      if (!observer) slot.wanted = live();
    }
    pump();
  }

  function forget(target) {
    if (!target || typeof target !== "object") return;
    const slot = slots.get(target);
    if (!slot) return;
    release(slot, true);
    if (observer) observer.unobserve(target);
    slots.delete(target);
  }

  /* Drops the decoded strip but keeps whatever frame is already on the card canvas, so scrolling
     back never shows an empty slot. */
  function release(slot, hard) {
    slot.token += 1;
    slot.strip = null;
    if (slot.state === "loading" || slot.state === "ready") slot.state = "blank";
    if (hard) slot.wanted = false;
    if (!anyReady()) stopTicker();
  }

  function anyReady() {
    for (const slot of slots.values()) if (slot.state === "ready" && slot.strip) return true;
    return false;
  }

  function pump() {
    // Nothing is fetched while the panel is closed, and without an image source the queue stays
    // untouched instead of spinning.
    if (!live() || typeof fetchImage !== "function") return;
    while (loads < MAX_LOADS) {
      // A real observer never caps the visible cards; the fallback keeps a bounded set alive.
      if (observer && readyCount() >= MAX_FALLBACK_READY * 8) return;
      if (!observer && readyCount() >= MAX_FALLBACK_READY) return;
      const next = nextWanted();
      if (!next) return;
      start(next);
    }
  }

  function readyCount() {
    let count = 0;
    for (const slot of slots.values()) {
      if (slot.state === "ready" || slot.state === "loading") count += 1;
    }
    return count;
  }

  function nextWanted() {
    for (const slot of slots.values()) {
      if (slot.wanted && slot.state === "blank") return slot;
    }
    return null;
  }

  function start(slot) {
    if (typeof fetchImage !== "function") return;
    const token = slot.token + 1;
    slot.token = token;
    slot.state = "loading";
    loads += 1;
    void (async () => {
      let img = null;
      try {
        const src = await fetchImage(slot.id);
        if (typeof src !== "string" || !src) throw Error("no image");
        img = new Image();
        img.src = src;
        await img.decode();
        const width = img.naturalWidth;
        const height = img.naturalHeight;
        if (!width || !height) throw Error("empty image");
        const cellW = width / COLS;
        const cellH = cellW * (CELL_H / CELL_W);
        // The strip keeps the idle row only, downsampled to ~96x104 per frame: a card canvas is
        // about 66x72 CSS px, so the smaller strip is enough and costs ~60 KB instead of ~1 MB.
        const strip = document.createElement("canvas");
        strip.width = Math.max(1, Math.round(STRIP_W * frames));
        strip.height = Math.max(1, Math.round(STRIP_W * (CELL_H / CELL_W)));
        const ctx = strip.getContext("2d");
        if (!ctx) throw Error("no canvas");
        // Only the idle row is cropped; the full sheet is dropped right after this draw.
        ctx.drawImage(img, 0, row * cellH, cellW * frames, cellH, 0, 0, strip.width, strip.height);
        if (token !== slot.token || !slots.has(slot.canvas)) return;
        slot.cellW = strip.width / frames;
        slot.cellH = strip.height;
        slot.strip = strip;
        slot.frame = 0;
        slot.state = "ready";
        paint(slot);
        startTicker();
      } catch {
        if (token === slot.token && slots.has(slot.canvas)) {
          slot.strip = null;
          slot.state = "error";
          placeholder(slot);
        }
      } finally {
        if (img) img.src = "";
        img = null;
        loads -= 1;
        pump();
      }
    })();
  }

  /* A dedicated pixel buffer for the visible card, sized from the untransformed layout box (the
     size-row preview is CSS-scaled, so getBoundingClientRect would double-apply that scale). */
  function surface(slot) {
    const canvas = slot.canvas;
    const cssH = canvas.clientHeight || CELL_H / 2;
    const cssW = canvas.clientWidth || cssH * (CELL_W / CELL_H);
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(cssW * scale));
    const height = Math.max(1, Math.round(cssH * scale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    return canvas.getContext("2d");
  }

  function paint(slot) {
    const strip = slot.strip;
    if (!strip) return;
    const ctx = surface(slot);
    if (!ctx) return;
    const canvas = slot.canvas;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    const cellW = slot.cellW || CELL_W;
    const cellH = slot.cellH || CELL_H;
    const sx = slot.frame * cellW;
    ctx.drawImage(strip, sx, 0, cellW, cellH, 0, 0, canvas.width, canvas.height);
  }

  /* Generic silhouette for a pet whose image cannot be fetched or decoded; the card stays a normal
     button, so a broken image never blocks selection. */
  function placeholder(slot) {
    const ctx = surface(slot);
    if (!ctx) return;
    const canvas = slot.canvas;
    const w = canvas.width;
    const h = canvas.height;
    const unit = Math.min(w, h);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#e3e8dd";
    ctx.beginPath();
    ctx.ellipse(w / 2, h * 0.64, w * 0.3, h * 0.24, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(w / 2, h * 0.34, unit * 0.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#8d9d92";
    for (const dx of [-0.06, 0.06]) {
      ctx.beginPath();
      ctx.arc(w / 2 + unit * dx, h * 0.34, Math.max(1, unit * 0.022), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function step() {
    if (!live() || reduce.matches) {
      stopTicker();
      return;
    }
    let painted = false;
    for (const slot of slots.values()) {
      if (slot.state !== "ready" || !slot.strip || !slot.wanted) continue;
      slot.frame = (slot.frame + 1) % frames;
      paint(slot);
      painted = true;
    }
    if (!painted) stopTicker();
  }

  function startTicker() {
    if (ticker || reduce.matches || !live() || !anyReady()) return;
    ticker = setInterval(step, FRAME_MS);
  }

  function stopTicker() {
    if (!ticker) return;
    clearInterval(ticker);
    ticker = null;
  }

  document.addEventListener("visibilitychange", () => {
    if (!live()) stopTicker();
    else startTicker();
  });
  reduce.addEventListener?.("change", () => {
    if (reduce.matches) stopTicker();
    else startTicker();
  });

  window.PetGallery = {
    configure,
    setImageSource,
    setOpen,
    watch,
    forget,
    stop() {
      stopTicker();
      if (observer) observer.disconnect();
      observer = null;
      for (const slot of slots.values()) release(slot, true);
      slots.clear();
      open = false;
    },
  };
})();
