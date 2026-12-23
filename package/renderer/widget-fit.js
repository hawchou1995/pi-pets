"use strict";

/* Pi Pets · native window fit ---------------------------------------------------------------
   The pet lives in a native window that has to be as small as the paint it shows and as large
   as the bubble, hint, menu or pet book it is showing right now. The renderer keeps a
   panel-sized #stage and pans it inside the window (see the html.pet-fit rules in style.css),
   so shrinking the window never shrinks the pet and growing it never moves the pet on screen.

   Contract used by the rest of the renderer:

     window.PetFit.schedule()    ask for a re-layout on the next animation frame
     window.PetFit.beginDrag()   freeze the measured box for a pointer gesture
     window.PetFit.endDrag()     re-align on the last visible / idle frame
     window.PetFit.dragTo(x, y)  move the native window so the model follows the pointer,
                                 x and y being the window's top-left in screen DIP

   widget.js owns the pointer gesture for the pet and the rail, so this file never listens for
   pointerdown/pointerup itself: a caller that wants a frozen measurement brackets its own drag
   with beginDrag()/endDrag().

   Model rects come from ModelHit.bounds("idle"|"all"|"current"), which answers CSS client
   pixels. "all" sizes the crop box, "idle" is the resting pose that has to reach a work-area
   edge; the rail and the white strip are chrome that stays inside the crop box and is never
   part of the model.

   Every rect is taken back into stage layout pixels by removing the translate this file applied,
   so the pan is never read back as if it were geometry, and a frozen measurement stays valid once
   the pan moves. The pan itself goes to its own CSS variables on the independent `translate`
   property, so an existing transform on the stage is never overwritten, and it is only reported
   (as "pet-fit:pan") when it really changed.

   The pet book and the action menu are siblings of #stage: they are laid out against the window
   itself, so they are never panned; the panel case only resizes and moves the bare window.
*/
window.PetFit = (() => {
  const PANEL = { w: 285, h: 380 }; // the pet book layout, mirrored from manifest.json
  const SLACK = 8; // transparent room kept around the model inside the crop box
  const MIN = { w: 120, h: 120 }; // A platform may impose a larger measured minimum.
  const EPS = 1; // a whole DIP of difference is worth a native call
  const ECHO = 2; // our own resizeTo coming back, rounded by the display scale
  const RETRY_MS = 300; // spacing of the "can the host resize this window" probes
  const RETRIES = 3;
  const RESIZE_MS = 150; // one native resize per this much time, whatever asks for a fit
  const PROBE_MS = 1400; // first re-probe after the host refused the fit
  const PROBE_MAX = 30000;

  const html = document.documentElement;
  const $ = (id) => document.getElementById(id);
  const num = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
  const clamp = (n, lo, hi) => (n < lo ? lo : n > hi ? hi : n);

  let enabled = false; // driving the native window
  let fluid = false; // host refused a size: classic layout, ready to try again
  let pinned = { rail: "", bar: "" }; // where the rail and strip were last placed
  let queued = 0;
  let settleTimer = 0;
  let retryTimer = 0;
  let probeTimer = 0;
  let probeGap = 0;
  let retries = 0;
  let applied = null; // { box, want, off, dx, dy, origin }
  let pan = { x: 0, y: 0 }; // the translate the stage is showing right now
  let requested = null; // [innerWidth, innerHeight] we last asked for
  let resizedAt = 0;
  let lock = null; // frozen measurements while a caller holds a drag
  let held = 0;
  let roam = false; // the drag left the display this window is on
  let areaKey = ""; // the work area the clamp is following
  let mode = "above"; // where the bubble sits relative to the pet

  const shown = (id) => {
    const node = $(id);
    return Boolean(node) && !node.hidden;
  };

  /* ---- measurement ------------------------------------------------------------------ */

  function raw(node) {
    if (!node || node.hidden) return null;
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
  }

  /* ModelHit.bounds() is the pixel-tight measure and the only source of the model rect. When a
     build does not answer it, the pet's own element box is the tightest honest bound: the crop
     box then never guesses at pixels nobody measured. */
  function maskBox(which) {
    const hit = window.ModelHit;
    if (!hit || typeof hit.bounds !== "function") return null;
    let b;
    try {
      b = hit.bounds(which);
    } catch {
      return null;
    }
    if (!b) return null;
    const x = Number(b.x),
      y = Number(b.y),
      w = Number(b.width),
      h = Number(b.height);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
    return w > 0 && h > 0 ? { x, y, w, h } : null;
  }

  /* Every rect becomes stage layout pixels: the translate this file applied is taken straight back
     out, so a control that was moved inside the window is never mistaken for model geometry and a
     measurement frozen at the start of a drag stays valid after the pan changed. */
  function measure() {
    const stage = $("stage");
    if (!stage) return null;
    const box = stage.getBoundingClientRect();
    const origin = { x: box.left - pan.x, y: box.top - pan.y };
    const local = (r) => ({ x: r.x - pan.x - origin.x, y: r.y - pan.y - origin.y, w: r.w, h: r.h });
    const hull = maskBox("all") || raw($("figure")) || raw($("petDock"));
    if (!hull) return null;
    const overlays = [];
    for (const id of ["bubble", "hint"]) {
      const b = raw($(id));
      if (b) overlays.push(local(b));
    }
    const chrome = [];
    for (const id of ["rail", "bar"]) {
      const b = raw($(id));
      if (b) chrome.push(local(b));
    }
    const all = local(hull);
    const dock = raw($("petDock"));
    return {
      origin,
      dock: dock ? local(dock) : null,
      all,
      idle: local(maskBox("idle") || hull),
      overlays,
      chrome,
    };
  }

  function union(a, b) {
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return {
      x,
      y,
      w: Math.max(a.x + a.w, b.x + b.w) - x,
      h: Math.max(a.y + a.h, b.y + b.h) - y,
    };
  }

  /* The rail and the strip are the controls that have to stay reachable, so they are placed inside
     the pet's own painted box: the only part of the dock that is guaranteed to be in the window
     when the pet is docked on a work-area wall. They are chrome, never model geometry - the crop
     box and the pan are computed from the model alone, so a control that had to be moved back can
     never drag the pet off the edge it was pushed against. */
  function placeChrome(m) {
    if (!m.dock) return false;
    const rail = `${Math.round(m.dock.x + m.dock.w - m.idle.x - m.idle.w)}px`;
    const bar = `${Math.round(m.dock.y + m.dock.h - m.idle.y - m.idle.h)}px`;
    if (rail === pinned.rail && bar === pinned.bar) return false;
    pinned = { rail, bar };
    html.style.setProperty("--pet-fit-rail-right", rail);
    html.style.setProperty("--pet-fit-bar-bottom", bar);
    return true;
  }

  /* A measurement that already has the chrome where it belongs: the controls are placed from the
     model box first, then everything is measured again, once. */
  function snapshot() {
    const m = measure();
    if (!m) return null;
    return placeChrome(m) ? measure() || m : m;
  }

  /* The pieces that may not be cropped away: the resting pose, whatever bubble or hint is up, and
     the rail and strip. The window is allowed to touch a work-area wall; these are not. */
  function visible(m) {
    let r = m.idle;
    for (const o of m.overlays) r = union(r, o);
    for (const c of m.chrome) r = union(r, c);
    return r;
  }

  /* The work area of the screen the widget is on, in DIP. availLeft/availTop are negative on a
     monitor left of or above the primary one, so negative window coordinates are legitimate. */
  function area() {
    const s = window.screen || {};
    const width = num(s.availWidth, 0) > 0 ? num(s.availWidth) : Math.max(num(window.outerWidth, PANEL.w), PANEL.w);
    const height = num(s.availHeight, 0) > 0 ? num(s.availHeight) : Math.max(num(window.outerHeight, PANEL.h), PANEL.h);
    return { left: num(s.availLeft, 0), top: num(s.availTop, 0), width, height };
  }

  /* The display this window is on, in DIP: the work area's own origin plus the full screen size. A
     drag that leaves it has its pointer on another display, which is the only case the intent is
     handed to the host without the current work area's clamp. */
  function physical(a) {
    const s = window.screen || {};
    const w = num(s.width, 0) > 0 ? num(s.width) : a.width;
    const h = num(s.height, 0) > 0 ? num(s.height) : a.height;
    return { left: a.left, top: a.top, right: a.left + w, bottom: a.top + h };
  }

  /* window.screen is the only source of the clamp. A different work area means the host moved the
     window onto another display: the clamp follows that display and the cross-screen exemption of
     the drag ends right there. */
  function adopt(a) {
    const key = `${a.left}|${a.top}|${a.width}|${a.height}`;
    if (key === areaKey) return false;
    areaKey = key;
    roam = false;
    return true;
  }

  /* ---- layout ----------------------------------------------------------------------- */

  /* The crop box of an idle pet: the whole painted envelope, whatever bubble or hint is visible,
     and the rail and strip, inflated by SLACK. A minimum window size leaves more room than the
     model needs, and that surplus is split evenly so the pet never drifts. A bubble that is taller
     than the panel may grow the window past the panel, but never past the work area. */
  function hug(m, a) {
    let rect = m.all;
    for (const r of m.overlays) rect = union(rect, r);
    for (const r of m.chrome) rect = union(rect, r);
    const w = Math.max(MIN.w, Math.min(Math.round(rect.w + SLACK * 2), Math.round(a.width)));
    const h = Math.max(MIN.h, Math.min(Math.round(rect.h + SLACK * 2), Math.round(a.height)));
    return {
      x: Math.round(rect.x - (w - rect.w) / 2),
      y: Math.round(rect.y - (h - rect.h) / 2),
      w,
      h,
    };
  }

  function desiredFor(m, a) {
    const modelX = applied?.want.x ?? (num(window.screenX) + pan.x + m.origin.x + m.idle.x);
    const modelY = applied?.want.y ?? (num(window.screenY) + pan.y + m.origin.y + m.idle.y);
    return {
      x: clamp(Math.round(modelX), a.left, Math.max(a.left, a.left + a.width - Math.ceil(m.idle.w))),
      y: clamp(Math.round(modelY), a.top, Math.max(a.top, a.top + a.height - Math.ceil(m.idle.h))),
    };
  }

  /* The crop box is mapped onto the window by a translate, so the pet keeps its place: a stage
     point p is drawn at p + (dx, dy) whatever the window size is. The pan lives in independent
     variables, so it never has to carry (or overwrite) a transform of its own, and only a real
     change is reported: widget.js re-places the menu and the hit shape on that event. */
  function paint(dx, dy) {
    const x = Math.round(dx);
    const y = Math.round(dy);
    if (x === pan.x && y === pan.y) return false;
    pan = { x, y };
    html.style.setProperty("--pet-fit-dx", `${x}px`);
    html.style.setProperty("--pet-fit-dy", `${y}px`);
    window.dispatchEvent(new Event("pet-fit:pan"));
    return true;
  }

  /* Bubble above the pet, or below it when the pet already sits against the top edge. The mode
     only changes the stage's own layout; the pan below keeps the pet where it already is. */
  function setMode(next) {
    if (mode === next) return;
    mode = next;
    $("stage")?.classList?.toggle("pet-below", next === "below");
  }

  // This widget is frameless. During a native resize outer/inner can describe
  // different frames; their transient difference is not a decoration to add.
  const atSize = (w, h) =>
    Math.abs(num(window.innerWidth) - w) <= ECHO && Math.abs(num(window.innerHeight) - h) <= ECHO;

  /* One native resize per RESIZE_MS at most: a bubble whose text is repainted on every tick asks
     for a fit each time, and the host must not receive a resize for each of them. */
  function resize(w, h) {
    if (atSize(w, h)) return;
    const now = performance.now();
    if (!requested || requested[0] !== w || requested[1] !== h) retries = 0;
    requested = [w, h];
    if (now - resizedAt < RESIZE_MS) return;
    resizedAt = now;
    try {
      window.resizeTo(w, h);
    } catch {
      refuse();
    }
  }

  function move(x, y) {
    if (Math.abs(num(window.screenX) - x) <= EPS && Math.abs(num(window.screenY) - y) <= EPS) return;
    try {
      window.moveTo(x, y);
    } catch {
      /* settle() still pans the pet inside whatever window the host keeps. */
    }
  }

  /* Where the crop box sits inside the window, on one axis, in stage layout pixels: an offset of
     `off` draws a stage point p at p + off. want is the offset that keeps the resting pose in its
     place; it is only pulled back as far as the rail, the strip and any bubble need to stay
     visible. When a window is too small to hold all of them, the resting pose wins. */
  /* Whole-DIP offset inside [lo, hi] when the band holds an integer, so a rounded pan can never
     step a clamped stack edge half a pixel out of the window. */
  function whole(value, lo, hi) {
    const low = Math.ceil(lo);
    const high = Math.floor(hi);
    if (low <= high) return clamp(Math.round(value), low, high);
    return clamp(Math.round(value), Math.floor(lo), Math.ceil(hi));
  }

  function axis(want, model, all, size) {
    const allLo = -all.x;
    const allHi = size - all.w - all.x;
    if (allLo > allHi) {
      const lo = -model.x;
      return whole(want, lo, Math.max(lo, size - model.w - model.x));
    }
    return whole(want, allLo, allHi);
  }

  /* One crop box, one desired resting position, one origin. The origin asked of the host is
     always inside the work area; where the window could not go, the crop box is shifted inside it
     instead, so the resting pose still reaches the place it was pushed to, and the rail, the strip
     and a bubble are clamped back into the window by the real client size. */
  function apply(box, m, desired, a) {
    // The real window is the truth, but a pending shrink must not be anticipated as room.
    const iw = Math.max(1, Math.round(Math.min(num(window.innerWidth, box.w), box.w)));
    const ih = Math.max(1, Math.round(Math.min(num(window.innerHeight, box.h), box.h)));
    const originX = Math.round(
      clamp(desired.x - m.idle.x + box.x, a.left, Math.max(a.left, a.left + a.width - box.w)),
    );
    const originY = Math.round(
      clamp(desired.y - m.idle.y + box.y, a.top, Math.max(a.top, a.top + a.height - box.h)),
    );
    const vis = visible(m);
    const off = {
      x: axis(desired.x - originX - m.idle.x, { x: m.idle.x, w: m.idle.w }, vis, iw),
      y: axis(desired.y - originY - m.idle.y, { x: m.idle.y, w: m.idle.h }, {x: vis.y, w: vis.h}, ih),
    };
    const dx = Math.round(off.x - m.origin.x);
    const dy = Math.round(off.y - m.origin.y);
    paint(dx, dy);
    applied = {
      box,
      want: { x: Math.round(desired.x), y: Math.round(desired.y) },
      off: { x: off.x, y: off.y },
      dx,
      dy,
      origin: { x: originX, y: originY },
    };
    if (atSize(box.w, box.h)) {
      requested = [box.w, box.h];
      move(originX, originY);
    } else {
      resize(box.w, box.h);
      if (!fluid && !retryTimer) retryTimer = setTimeout(verify, RETRY_MS);
    }
    settleSoon();
  }

  /* moveTo() is asynchronous, and the host may clamp the window or answer with another size. Read
     the real origin and the real client size back and place the crop box again from the wanted
     position: it is recomputed, never accumulated, so the pet cannot walk away from an edge. */
  function settle() {
    clearTimeout(settleTimer);
    settleTimer = 0;
    if (!enabled || fluid || !applied || roam) return;
    const m = snapshot();
    if (!m) return;
    const st = applied;
    const iw = Math.max(1, Math.round(num(window.innerWidth, st.box.w)));
    const ih = Math.max(1, Math.round(num(window.innerHeight, st.box.h)));
    const wx = num(window.screenX);
    const wy = num(window.screenY);
    const vis = visible(m);
    const off = {
      x: axis(st.want.x - wx - m.idle.x, { x: m.idle.x, w: m.idle.w }, vis, iw),
      y: axis(st.want.y - wy - m.idle.y, { x: m.idle.y, w: m.idle.h }, {x: vis.y, w: vis.h}, ih),
    };
    const dx = Math.round(off.x - m.origin.x);
    const dy = Math.round(off.y - m.origin.y);
    paint(dx, dy);
    applied = { ...st, off: { x: off.x, y: off.y }, dx, dy, origin: { x: wx, y: wy } };
  }

  function settleSoon() {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(settle, 32);
  }

  /* Both candidates are measured; the first one that keeps the whole visible set inside the work
     area wins, and "above" is the fallback so a pet squeezed between both edges still shows. */
  function pickMode(a, desired, hasOverlay) {
    const order = hasOverlay && mode === "below" ? ["below", "above"] : hasOverlay ? ["above", "below"] : ["above"];
    let fallbackMode = mode;
    let fallbackM = null;
    let fallbackBox = null;
    for (const candidate of order) {
      setMode(candidate);
      const m = measure();
      if (!m) break;
      const box = hug(m, a);
      const top = desired.y - (m.idle.y - box.y);
      const bottom = top + box.h;
      if (!fallbackM) {
        fallbackMode = candidate;
        fallbackM = m;
        fallbackBox = box;
      }
      if (top >= a.top - 0.5 && bottom <= a.top + a.height + 0.5) return { m, box };
    }
    setMode(fallbackMode);
    return fallbackM ? { m: fallbackM, box: fallbackBox } : null;
  }

  function fit() {
    if (!enabled || fluid || held || shown("menu")) return;
    const a = area();
    adopt(a);
    const first = snapshot();
    if (!first) return;
    const desired = desiredFor(first, a);
    if (shown("book")) {
      // Only the book needs the panel-sized window.
      setMode("above");
      const m = measure() || first;
      apply({ x: 0, y: 0, w: PANEL.w, h: PANEL.h }, m, desired, a);
      return;
    }
    const pick = pickMode(a, desired, first.overlays.length > 0);
    if (pick) apply(pick.box, pick.m, desired, a);
  }

  function schedule() {
    if (queued) return;
    queued = setTimeout(() => {
      queued = 0;
      fit();
    }, 16);
  }

  /* ---- drag hand-off ---------------------------------------------------------------- */

  /* widget.js owns the gesture; this only freezes the metrics it measures from, so an
     animation frame cannot change the box under a live drag. */
  function beginDrag() {
    held += 1;
    if (!lock) {
      lock = snapshot();
      if (lock) {
        lock.clientX = lock.origin.x + lock.idle.x + pan.x;
        lock.clientY = lock.origin.y + lock.idle.y + pan.y;
      }
    }
    clearTimeout(settleTimer);
    settleTimer = 0;
  }

  function endDrag() {
    held = Math.max(0, held - 1);
    if (held) return;
    const m = lock;
    lock = null;
    roam = false;
    if (m && applied) applied.want = desiredFor(m, area());
    fit();
    schedule();
  }

  /* The pointer asks for a window origin; the resting pose is what stays inside the work area.
     When the pointer leaves the display this window is on, the intent is handed to the host
     unclamped, so the drag can carry the window onto the next screen: whatever work area
     window.screen reports there is what the next layout and clamp use. Nothing here needs a new
     permission, and no coordinate is kept outside a screen once the gesture ends. */
  function dragTo(x, y) {
    if (!enabled || fluid) return false;
    const m = lock || measure();
    if (!m) return false;
    const ix = Number.isFinite(x) ? Math.round(x) : num(window.screenX);
    const iy = Number.isFinite(y) ? Math.round(y) : num(window.screenY);
    const want = {
      x: ix + (m.clientX ?? (pan.x + m.origin.x + m.idle.x)),
      y: iy + (m.clientY ?? (pan.y + m.origin.y + m.idle.y)),
    };
    // Let the OS select the monitor from the requested window position.
    move(ix, iy);
    if (applied) {
      const a = area();
      adopt(a);
      applied.want = want;
      const bounded = desiredFor(m, a);
      applied.want = bounded;
      settle();
      // Preserve the intent until release; the OS may report a new monitor next frame.
      applied.want = want;
    }
    return true;
  }

  /* ---- wiring ----------------------------------------------------------------------- */

  const SIZE_VAR = /--pet-size:\s*([^;]+)/;
  const sizeOf = (text) => {
    const m = SIZE_VAR.exec(text || "");
    return m ? m[1].trim() : "";
  };
  const textOf = (id) => {
    const node = $(id);
    return node ? node.textContent || "" : "";
  };
  const words = () => `${textOf("bubble")}\u0000${textOf("hint")}`;

  let observer = null;
  let dpi = null;
  let lastSize = "";
  let lastWords = "";

  /* Visibility and the words of a bubble are observed; a bubble that is repainted with the same
     text is not news. #atlas repaints its background every animation tick, so nothing here watches
     its style; #stage is written by this file and is never observed. */
  function watchDom() {
    observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.target === html) {
          const size = sizeOf(html.getAttribute("style"));
          if (size === lastSize || size === sizeOf(record.oldValue)) continue;
          lastSize = size;
          schedule();
          continue;
        }
        if (record.type !== "attributes") {
          // A new bubble text changes the box the window has to hold; the same words do not.
          const text = words();
          if (text === lastWords) continue;
          lastWords = text;
        }
        schedule();
        return;
      }
    });
    for (const id of ["menu", "book"]) {
      const node = $(id);
      if (node) observer.observe(node, { attributes: true, attributeFilter: ["hidden"] });
    }
    // The bubble and the hint are re-measured on every text they really show (one fit per change,
    // throttled native resize below) and on their own visibility.
    for (const id of ["bubble", "hint"]) {
      const node = $(id);
      if (node) {
        observer.observe(node, {
          attributes: true,
          attributeFilter: ["hidden"],
          childList: true,
          characterData: true,
          subtree: true,
        });
        // A CSS transition can change the measured box after the DOM change that started it
        // (the session-card stack animates its height). Re-fit once the transition/animation
        // settles; schedule() coalesces with whatever asked before it, so this is one follow-up
        // fit, not a per-frame resize loop.
        for (const type of ["transitionend", "transitioncancel", "animationend"]) {
          node.addEventListener(type, (event) => {
            // Card controls fade on hover. Only the stack's height changes the window bounds.
            if (node.dataset.mode === "cards" && event.target !== node &&
                event.propertyName !== "height") return;
            schedule();
          });
        }
      }
    }
    const atlas = $("atlas");
    if (atlas) observer.observe(atlas, { attributes: true, attributeFilter: ["hidden"] });
    observer.observe(html, { attributes: true, attributeFilter: ["style"], attributeOldValue: true });
  }

  function watchDpi() {
    dpi?.removeEventListener?.("change", onDpi);
    dpi = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    dpi.addEventListener?.("change", onDpi);
  }

  function onDpi() {
    MIN.w = MIN.h = 120;
    watchDpi();
    applyClass();
    schedule();
  }

  function onResize() {
    if (!enabled) return;
    const w = num(window.innerWidth);
    const h = num(window.innerHeight);
    if (!requested) return schedule();
    // Our own resizeTo coming back, possibly rounded by the display scale, is not a new size; the
    // crop box is placed again against the size that really arrived, without a second native call.
    if (Math.abs(w - requested[0]) <= ECHO && Math.abs(h - requested[1]) <= ECHO) {
      if (!fluid) schedule();
      return;
    }
    if (fluid) {
      // The host moved the window on its own, so it can resize it too: try the fit again.
      retryFit();
      return;
    }
    schedule();
  }

  /* A host that answers a different size would clip a panel-sized stage inside a small window.
     That is not a reason to give up for good: the classic panel layout is restored at the panel
     size and the fit is probed again, with a widening gap every time. */
  function verify() {
    retryTimer = 0;
    if (!enabled || fluid || !requested) return;
    if (held) {
      retryTimer = setTimeout(verify, RETRY_MS);
      return;
    }
    if (atSize(...requested)) {
      retries = 0;
      probeGap = 0;
      return;
    }
    const [w, h] = requested;
    const actual = [num(window.innerWidth), num(window.innerHeight)];
    if (retries > 0 && actual.every((v, i) => {
      const d = v - requested[i];
      return Math.abs(d) <= ECHO || (requested[i] === 120 && d > 0 && d <= 24);
    })) {
      if (w === 120) MIN.w = Math.max(w, actual[0]);
      if (h === 120) MIN.h = Math.max(h, actual[1]);
      retries = 0;
      fit();
      return;
    }
    if (retries < RETRIES) {
      retries += 1;
      schedule();
      retryTimer = setTimeout(verify, RETRY_MS);
      return;
    }
    // Keep the last granted client rectangle during a silent refusal. Expanding
    // an already compact window to the book size would recreate the obstruction.
    settle();
    probeGap = Math.min(probeGap ? probeGap * 2 : PROBE_MS, PROBE_MAX);
    retryTimer = setTimeout(() => { retryTimer = 0; retries = 0; schedule(); }, probeGap);
  }

  /* The host would not take a size. The classic layout needs the panel box, so the window is put
     back to it (best effort, one call) instead of being left as narrow as the last crop, and the
     fit is probed again later: never a resize per frame, and never a permanent refusal. */
  function refuse() {
    if (!enabled || fluid) return;
    fluid = true;
    roam = false;
    retries = 0;
    applied = null;
    html.classList.remove("pet-fit");
    for (const name of [
      "--pet-fit-dx",
      "--pet-fit-dy",
      "--pet-fit-stage-w",
      "--pet-fit-stage-h",
      "--pet-fit-rail-right",
      "--pet-fit-bar-bottom",
    ]) {
      html.style.removeProperty(name);
    }
    pinned = { rail: "", bar: "" };
    pan = { x: 0, y: 0 };
    try {
      window.resizeTo(PANEL.w, PANEL.h);
    } catch {
      /* the classic layout still works at whatever size the host keeps */
    }
    requested = [PANEL.w, PANEL.h];
    resizedAt = performance.now();
    clearTimeout(probeTimer);
    probeGap = probeGap ? Math.min(probeGap * 2, PROBE_MAX) : PROBE_MS;
    probeTimer = setTimeout(retryFit, probeGap);
  }

  function retryFit() {
    probeTimer = 0;
    if (!enabled || !fluid) return;
    fluid = false;
    retries = 0;
    applyClass();
    schedule();
    clearTimeout(retryTimer);
    retryTimer = 0;
  }

  function applyClass() {
    html.style.setProperty("--pet-fit-stage-w", `${PANEL.w}px`);
    html.style.setProperty("--pet-fit-stage-h", `${PANEL.h}px`);
    html.classList.add("pet-fit");
  }

  /* A real native window is the only place a fixed panel stage may be panned inside a crop box.
     A plain browser tab (the hit-mask test page) keeps the classic layout, and a test fixture
     that simulates resizeTo and the outer geometry opts in explicitly. */
  function nativeWindow() {
    if (!document.querySelector('meta[name="pi-pets-native-window"]')) return false;
    if (typeof window.moveTo !== "function" || typeof window.resizeTo !== "function") return false;
    if (!(num(window.outerWidth, 0) > 0 && num(window.outerHeight, 0) > 0)) return false;
    if (/Electron/i.test(window.navigator.userAgent || "")) return true;
    if (window.petWindow && typeof window.petWindow === "object") return true;
    return window.__PI_PETS_FIT_FIXTURE__ === true;
  }

  function init() {
    if (enabled || !nativeWindow()) return;
    applyClass();
    enabled = true;
    lastSize = sizeOf(html.getAttribute("style"));
    lastWords = words();
    watchDom();
    watchDpi();
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", () => {
      held = 0;
      lock = null;
      roam = false;
      schedule();
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) schedule();
    });
    window.addEventListener("load", schedule, { once: true });
    window.addEventListener(
      "pagehide",
      () => {
        observer?.disconnect();
        clearTimeout(settleTimer);
        clearTimeout(retryTimer);
        clearTimeout(probeTimer);
        clearTimeout(queued);
      },
      { once: true },
    );
    // Lay out once synchronously: the panel-sized stage must never be shown untranslated inside
    // the small initial window, not even for one frame.
    // Coalesce the initial fallback pose and the first decoded atlas measurement.
    resizedAt = performance.now() + RESIZE_MS;
    fit();
    schedule();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }

  return {
    schedule,
    beginDrag,
    endDrag,
    dragTo,
    fit: () => fit(),
    get enabled() {
      return enabled && !fluid;
    },
  };
})();
