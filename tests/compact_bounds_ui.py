"""Independent Chromium acceptance for the compact native window (idle pet size + visible margins).

    python tests/compact_bounds_ui.py
    CHROME_PATH=<chromium binary> python tests/compact_bounds_ui.py

    # Negative control: the same file, pointed at a read-only copy of the v0.3.5 baseline package,
    # has to FAIL the acceptance (that is how "it fails before the fix" is demonstrated).
    PI_PET_PACKAGE=<baseline package> PI_PET_BASELINE=1 python tests/compact_bounds_ui.py

    PI_PET_PACKAGE  package directory to load (default: this repository's ``package/``), read only.
    PI_PET_BASELINE ``1`` marks the run as a negative control: the acceptance must be violated.

The widget is a frameless native window: its position and size belong to the operating system, and
``window.moveTo`` / ``window.resizeTo`` are only requests. This file rebuilds that contract inside a
real Chromium page and judges the result from screenshots, never from a bounds rectangle the
renderer reports about itself:

* Fake desktop (``__os``, installed before the renderer runs, behind a ``resizeTo`` that really
  drives the page): one or more work areas (origins may be negative - a monitor left of and above
  the primary one), configurable device pixel ratio, and a 120 CSS px minimum window size. Every
  moveTo/resizeTo is recorded, the *whole* window is clamped into a work area, a request below the
  minimum is raised to it, and the granted size is mirrored into the real viewport by the driver, so
  the renderer re-lays out at the size the system actually granted. While a pointer holds the
  window the window follows that pointer and is clamped into the monitor the pointer is on, which is
  how a real drag crosses a monitor edge.
* The page reports itself as the Electron 38 host window the plugin really runs in.
* The atlas is a synthetic 1536x1872 sheet (8x9 cells) whose every cell paints the same centred
  76x100 opaque body with an interior hole, so no animation frame can move the measured rectangle.
* The pet's visible pixels come from a real screenshot (alpha >= 24/255, with the white strip, the
  rail, the bubble, the hint, the book and the menu hidden), and the window is judged against them:

  size      idle 100% keeps the model at its 144px dock size (57x75 CSS px for this sheet);
  place     no visible pixel leaves the window on its top, left, right or bottom edge;
  room      the window is at most 2 * SLACK_MAX px wider/taller than the visible content around the
            pet (pet + the white strip, the rail and any visible bubble), and no single edge is
            farther from the pet than that content plus the same allowance. The one exception is a
            pet that the screen pixels prove is docked on the opposite wall: everything the system
            floor adds beyond the pet then has to show up on this side, so the unavoidable remainder
            of the smallest honest window is accepted there and nowhere else;
  screen    the pet's own screen coordinates (screenshot pixels placed by the origin the system
            granted) stay inside the work area on all four sides, and reach every wall the window
            itself is parked on within 2 CSS px;
  stable    every reading is taken twice with a settle in between; both reads must agree, so a
            layout still moving is never judged.
  ratchet   repeated drags into the same wall, a settings round trip and a bubble TTL all return to
            the same window size and the same model size.

Accepted contract, in the words of the failure it prevents (v0.3.5 fails all of it):

1. The idle window is a compact crop box around the pet, not the 285x380 panel. Pre-fix the pet sits
   in a 285x380 window with 114 CSS px of empty space on its left, 114 on its right and 233 above
   its head.
2. The idle model keeps the size the user picked: shrinking the window to the crop box never scales
   the pet (the fluid layout clamps #petDock to the viewport, so a naive crop shrinks it).
3. The system clamps the whole window: when a drag pushes the window past a work-area wall, the
   granted origin is legal, the gesture really went past the boundary, and the pet's visible pixels
   still stay inside the window instead of being pushed out with the request.
4. A drag that leaves one monitor lands on the one beside it: the window follows the pointer across
   the shared edge, is clamped into the monitor it reached, and paints the pet there.
5. Repeated drags, opening/closing settings and a short bubble return to the same idle bounds: no
   size ratchet, no drifting crop box, no leftover pan.
6. Negative work-area origins and 1.25x/2x device pixel ratios behave exactly like the 1x case.

Not covered here (state of the environment, not of the widget): a real window manager, native input
routing between stacked windows, ``BrowserWindow.setShape``, and an installed plugin. Headless
Chromium never owns a native window, so "the system clamped it" is this harness' fake desktop, and
the window position is a recorded screen coordinate, not a measured OS rectangle.
"""
import json
import os
import re
from base64 import b64encode
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = Path(os.getenv("PI_PET_PACKAGE") or ROOT / "package").resolve()
URL = (PACKAGE / "renderer/index.html").as_uri()
BASELINE = os.getenv("PI_PET_BASELINE") == "1"

LEGACY = (285, 380)  # v0.3.5 native widget size, the reference the crop box has to improve on
MIN_WINDOW = 120  # what this fake system refuses to go below, in CSS px (whole window, both axes)
SLACK_MAX = 24  # accepted empty room per side, beyond the visible content (design slack 8 + floor)
ROUND = 2  # CSS px allowed for display-scale / layout rounding
DIP = 2.0  # CSS px allowed between the pet's painted edge and the wall its window is parked on
BODY = (76, 100)  # opaque body inside every 192x208 atlas cell (58..134, 52..152)
ALPHA = 24  # "visible pixel" cut, the same threshold the renderer's own mask uses
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "PiDesktop/0.9.0 Chrome/138.0.7204.50 Electron/38.1.2 Safari/537.36"
)
EDGES = ("left", "right", "top", "bottom")
OPPOSITE = {"left": "right", "right": "left", "top": "bottom", "bottom": "top"}

PRIMARY = {"left": 0, "top": 0, "width": 1920, "height": 1080}
LEFT_OF_PRIMARY = {"left": -1920, "top": -180, "width": 1920, "height": 1040}
SMALL = {"left": 0, "top": 0, "width": 1440, "height": 900}

FIXTURE = r"""
(() => {
  const cfg = window.__osConfig;
  // The fake desktop is one native window, so its state survives a document reload in the same
  // browsing context. window.name is per browsing context and also works on file:// pages, where
  // session storage may be unavailable.
  const KEY = "__piPetsCompactOs";
  let stored = null;
  try {
    const all = JSON.parse(window.name || "{}");
    stored = all && all[KEY];
  } catch {
    stored = null;
  }
  const restored =
    stored && [stored.x, stored.y, stored.w, stored.h].every(Number.isFinite) &&
    stored.w > 0 && stored.h > 0;
  const os = (window.__os = {
    screens: cfg.screens, active: cfg.screen | 0, min: cfg.min, dpr: cfg.dpr, legacy: cfg.legacy,
    x: restored ? stored.x : cfg.x,
    y: restored ? stored.y : cfg.y,
    w: restored ? stored.w : cfg.w,
    h: restored ? stored.h : cfg.h,
    moves: restored && Array.isArray(stored.moves) ? stored.moves : [],
    resizes: restored && Array.isArray(stored.resizes) ? stored.resizes : [],
    fits: restored && Array.isArray(stored.fits) ? stored.fits : [],
    pending: restored && Array.isArray(stored.pending) ? stored.pending : null,
    pointer: null, grab: null,
  });
  os.avail = os.screens[os.active];
  os.save = () => {
    try {
      const all = JSON.parse(window.name || "{}");
      all[KEY] = { x: os.x, y: os.y, w: os.w, h: os.h,
        moves: os.moves, resizes: os.resizes, fits: os.fits, pending: os.pending };
      window.name = JSON.stringify(all);
    } catch {
      /* The fake desktop still works for this document if the name cannot be written. */
    }
  };
  const hide = (target, name, read) =>
    Object.defineProperty(target, name, { configurable: true, get: read });
  // The work area of the monitor the window is on, the window origin/size and the display scale are
  // the only source of truth the renderer has about the desktop.
  hide(screen, 'availLeft', () => os.avail.left);
  hide(screen, 'availTop', () => os.avail.top);
  hide(screen, 'availWidth', () => os.avail.width);
  hide(screen, 'availHeight', () => os.avail.height);
  hide(window, 'screenX', () => Math.round(os.x));
  hide(window, 'screenY', () => Math.round(os.y));
  hide(window, 'outerWidth', () => os.w);
  hide(window, 'outerHeight', () => os.h);
  hide(window, 'devicePixelRatio', () => os.dpr);
  // A frameless Pi Desktop plugin window on Windows: the host is an Electron 38 shell.
  hide(navigator, 'userAgent', () => cfg.userAgent);
  hide(navigator, 'platform', () => 'Win32');

  const clamp = (value, low, high) => (high < low ? low : Math.min(high, Math.max(low, value)));
  const gap = (s, x, y) => Math.hypot(
    Math.max(s.left - x, 0, x - (s.left + s.width)),
    Math.max(s.top - y, 0, y - (s.top + s.height)),
  );
  // The monitor under a point, or the nearest one when the point left the desktop altogether.
  function monitorAt(x, y) {
    const hit = os.screens.findIndex((s) =>
      x >= s.left && x < s.left + s.width && y >= s.top && y < s.top + s.height);
    if (hit >= 0) return hit;
    let best = os.active, bestGap = Infinity;
    os.screens.forEach((s, i) => {
      const d = gap(s, x, y);
      if (d < bestGap) { bestGap = d; best = i; }
    });
    return best;
  }
  // Dragging this renderer is not native caption dragging: only an actual moveTo
  // request can change the owning monitor. Never teleport a window from the pointer.
  function refit() {
    os.active = monitorAt(os.x + os.w / 2, os.y + os.h / 2);
    const a = (os.avail = os.screens[os.active]);
    os.x = clamp(os.x, a.left, Math.max(a.left, a.left + a.width - os.w));
    os.y = clamp(os.y, a.top, Math.max(a.top, a.top + a.height - os.h));
    os.save();
  }
  function grant(width, height) {
    os.w = Math.max(os.min, Math.round(width));
    os.h = Math.max(os.min, Math.round(height));
    refit();
    os.pending = [os.w, os.h]; // the driver mirrors this into the real page viewport
    os.save();
  }
  window.moveTo = (x, y) => {
    os.moves.push([Number(x), Number(y)]);
    if (Number.isFinite(x)) os.x = x;
    if (Number.isFinite(y)) os.y = y;
    refit();
  };
  window.resizeTo = (width, height) => {
    os.resizes.push([Number(width), Number(height)]);
    if (os.legacy) { os.save(); return; } // the v0.3.5 baseline never asked, so nothing shrinks
    grant(width, height);
  };
  // A host that owns the window may expose the same request as one object instead of two calls.
  os.fit = (box) => {
    const b = box && typeof box === 'object' ? box : {};
    os.fits.push(b);
    if (os.legacy) { os.save(); return false; }
    if (Number.isFinite(b.width) && Number.isFinite(b.height)) grant(b.width, b.height);
    if (Number.isFinite(b.x) && Number.isFinite(b.y)) window.moveTo(b.x, b.y);
    os.save();
    return true;
  };
  refit();
  // A pointer event created here has no capture identity, so the widget's own setPointerCapture
  // guard would cancel every synthetic gesture. Moves are dispatched straight at the handle the
  // widget listens on, which is exactly what capture would have guaranteed.
  Element.prototype.setPointerCapture = function () {};
  Element.prototype.releasePointerCapture = function () {};
  Element.prototype.hasPointerCapture = function () { return false; };
  // The desktop sees the pointer before the page does; the fake window manager needs it to know
  // which monitor a live drag has reached.
  for (const kind of ['pointerdown', 'pointermove', 'pointerup']) {
    window.addEventListener(kind, (event) => {
      os.pointer = [event.screenX, event.screenY];
      if (kind === 'pointerdown' && event.buttons) {
        os.grab = [event.screenX - os.x, event.screenY - os.y];
      }
      if (kind === 'pointerup') os.grab = null;
    }, true);
  }

  // Synthetic known-alpha artwork: 8 columns x 9 rows of 192x208 cells, the same centred body in
  // every cell so the measured rectangle cannot depend on the frame that happens to be painted.
  let sheetUrl = '';
  const sheet = () => {
    if (sheetUrl) return sheetUrl;
    const cv = document.createElement('canvas');
    cv.width = 1536;
    cv.height = 208 * 9;
    const g = cv.getContext('2d');
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 8; c++) {
        const x = 192 * c + 58;
        const y = 208 * r + 52;
        g.fillRect(x, y, 76, 100);
        g.clearRect(x + 28, y + 33, 20, 34); // transparent hole inside the body
      }
    }
    sheetUrl = cv.toDataURL();
    return sheetUrl;
  };

  window.sample = {
    active: 'atlas-test',
    size: 100,
    bubbles: true,
    navigation: { newTask: false, settings: true },
    openRequest: 0,
    pets: [
      { id: 'sprout', name: 'Moss', revision: 'builtin', source: 'builtin' },
      { id: 'atlas-test', name: 'Fixture', revision: '9', source: 'petdex' },
    ],
    task: { state: 'idle', text: '', at: 0 },
    delegation: { running: null, notice: null },
  };
  window.hostMenus = 0;
  window.openSettingsCalls = [];
  window.revealViewCalls = [];
  window.allChannels = [];
  window.addEventListener('contextmenu', () => { window.hostMenus += 1; });
  window.pluginBridge = {
    on: () => () => {},
    invoke: async (channel, payload) => {
      window.allChannels.push(channel);
      // The 0.25.1 host only reveals non-sidebar work-panel views; this plugin declares just the
      // sidebar settings view, so revealView is rejected instead of reporting a false success.
      if (channel === 'ui.revealView') {
        window.revealViewCalls.push(payload === undefined ? null : payload);
        const error = new Error('plugin does not declare a work panel view');
        error.code = 'NOT_FOUND';
        throw error;
      }
      if (channel === 'pet.state' || channel === 'pet.settings') return window.sample;
      if (channel === 'pet.attach') return { openBook: false, openRequest: 0 };
      if (channel === 'app.getAppearance') return { locale: 'zh-CN' };
      if (channel === 'pet.image') return sheet();
      if (channel === 'pet.size' || channel === 'pet.choose' || channel === 'pet.bubbles') return true;
      if (channel === 'pet.remove') return window.sample;
      if (channel === 'pet.catalog') return { items: [], total: 0, page: 1, hasMore: false };
      if (channel === 'pet.openSettings') {
        window.openSettingsCalls.push(payload === undefined ? null : payload);
        return { ok: true };
      }
      if (channel === 'pet.open') return { opened: false };
      if (channel === 'pet.import') return { token: 'test' };
      if (channel === 'pet.job' || channel === 'pet.preview') {
        const error = new Error('Expired import token');
        error.code = 'INVALID_PARAMS';
        throw error;
      }
      // A host-side bounds request is answered by the same fake window manager.
      if (channel === 'pet.fit' || channel === 'pet.bounds' || channel === 'pet.window') {
        return window.__os.fit(payload);
      }
      return true;
    },
  };
})();
"""

ALPHA_BOX = r"""
async ([b64, alpha]) => {
  const img = new Image();
  img.src = 'data:image/png;base64,' + b64;
  await img.decode();
  const cv = document.createElement('canvas');
  cv.width = img.width;
  cv.height = img.height;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, cv.width, cv.height).data;
  let x0 = -1, y0 = -1, x1 = -1, y1 = -1;
  for (let y = 0; y < cv.height; y++) {
    for (let x = 0; x < cv.width; x++) {
      if (data[(y * cv.width + x) * 4 + 3] >= alpha) {
        if (x0 < 0 || x < x0) x0 = x;
        if (y0 < 0 || y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
    }
  }
  return { x0, y0, x1, y1, w: cv.width, h: cv.height };
}
"""

HIDE_OTHER_PAINT = r"""
() => {
  const restored = [];
  for (const id of ['bar', 'rail', 'bubble', 'hint', 'book', 'menu']) {
    const node = document.getElementById(id);
    if (!node) continue;
    restored.push([id, node.style.visibility]);
    node.style.visibility = 'hidden';
  }
  return restored;
}
"""

RESTORE_PAINT = r"""
(restored) => {
  for (const [id, value] of restored) {
    const node = document.getElementById(id);
    if (node) node.style.visibility = value;
  }
}
"""

LAYOUT = r"""
() => {
  const rect = (id) => {
    const node = document.getElementById(id);
    if (!node || node.hidden) return null;
    const box = node.getBoundingClientRect();
    return box.width > 0 && box.height > 0
      ? { x: box.x, y: box.y, w: box.width, h: box.height }
      : null;
  };
  return { figure: rect('figure'), bar: rect('bar'), rail: rect('rail'),
           bubble: rect('bubble'), hint: rect('hint') };
}
"""

POINTER = r"""
([kind, x, y, screenX, screenY, buttons]) => {
  const node = document.getElementById('figure');
  node.dispatchEvent(new PointerEvent(kind, {
    bubbles: true, cancelable: true, composed: true,
    pointerId: 7, pointerType: 'mouse', isPrimary: true, button: 0, buttons,
    clientX: x, clientY: y, screenX, screenY,
  }));
}
"""


# ---- window manager driver ---------------------------------------------------------------------
def os_state(page):
    return page.evaluate(
        """() => ({
             x: __os.x, y: __os.y, w: __os.w, h: __os.h, legacy: __os.legacy,
             screens: __os.screens.map((s) => ({ left: s.left, top: s.top,
                                                 width: s.width, height: s.height })),
             active: __os.active,
             avail: { left: __os.avail.left, top: __os.avail.top,
                      width: __os.avail.width, height: __os.avail.height },
             moves: __os.moves.slice(), resizes: __os.resizes.slice(), fits: __os.fits.slice(),
           })"""
    )


def os_settle(page, limit=8):
    """Mirror every granted window size into the real viewport, the way the system would."""
    for _ in range(limit):
        pending = page.evaluate("__os.pending")
        if not pending:
            return
        page.evaluate("() => { __os.pending = null; __os.save(); }")
        page.set_viewport_size({"width": int(pending[0]), "height": int(pending[1])})
        page.wait_for_timeout(60)
    raise AssertionError("the widget kept asking for a new window size")


def settle(page, steps=3):
    """Let the renderer react to the granted size: frames, polls and settle timers.

    Size requests are mirrored in short steps, so a host that answers within one frame is modelled
    and the widget's own "did the host refuse my size" watchdog never sees a stale innerWidth.
    """
    for _ in range(max(1, steps) * 4):
        os_settle(page)
        page.clock.run_for(50)
        page.wait_for_timeout(10)
    os_settle(page)


def open_settings_calls(page):
    return page.evaluate("() => window.openSettingsCalls.length")


def stay_marker(page):
    """A document-scoped marker: any navigation or reload wipes it."""
    return page.evaluate(
        "() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }"
    )


def wait_for(page, check, label, tries=80):
    """Pump the fake clock and microtasks until a new-contract action has landed."""
    for _ in range(tries):
        if check():
            return
        page.clock.run_for(20)
        page.wait_for_timeout(10)
    raise AssertionError(label)


def assert_open_settings(page, marker, before_calls, label):
    """New settings contract: one pet.openSettings call, same page, menu closed, no hint."""
    wait_for(
        page,
        lambda: open_settings_calls(page) > before_calls,
        "%s did not invoke pet.openSettings" % label,
    )
    assert open_settings_calls(page) == before_calls + 1, (
        "%s invoked pet.openSettings %d times, expected exactly one"
        % (label, open_settings_calls(page) - before_calls)
    )
    assert page.evaluate("() => window.__stay") == marker, "%s navigated away" % label
    assert page.url == URL, "%s left the widget page: %s" % (label, page.url)
    assert page.evaluate("() => window.revealViewCalls.length") == 0, (
        "%s repeated the legacy revealView after a dedicated success: %r"
        % (label, page.evaluate("() => window.revealViewCalls"))
    )
    assert "session/create" not in page.evaluate("() => window.allChannels"), (
        "%s invoked session/create: %r" % (label, page.evaluate("() => window.allChannels"))
    )
    expect(page.locator("#menu")).to_be_hidden()
    expect(page.locator("#book")).to_be_hidden()
    expect(page.locator("#hint")).to_be_hidden()


def bounds_of(state):
    return {
        "x": state["os"]["x"], "y": state["os"]["y"],
        "w": state["os"]["w"], "h": state["os"]["h"],
        "inner": state["inner"],
    }


def bounds_restored(before, after):
    """The native window origin/size and the granted client size all came back unchanged."""
    return (
        abs(after["x"] - before["x"]) <= 0.5
        and abs(after["y"] - before["y"]) <= 0.5
        and abs(after["w"] - before["w"]) <= 0.5
        and abs(after["h"] - before["h"]) <= 0.5
        and abs(after["inner"][0] - before["inner"][0]) <= ROUND + 1
        and abs(after["inner"][1] - before["inner"][1]) <= ROUND + 1
    )

# ---- measurement -------------------------------------------------------------------------------
def expected_model(page):
    """The model size the chosen percentage promises, independent of any window geometry."""
    dock = page.evaluate(
        """() => parseFloat(getComputedStyle(document.documentElement)
             .getPropertyValue('--pet-size')) || 144"""
    )
    # 100% is the 144px dock base; the figure keeps the dock's 12/13 aspect and the atlas frame is
    # painted into that box, so the known 76x100 body scales with it.
    return (BODY[0] * dock / 192.0, BODY[1] * (dock * 13 / 12) / 208.0)


def measure(page):
    """Visible pet pixels (screenshot) plus the window geometry, all in window CSS px."""
    restored = page.evaluate(HIDE_OTHER_PAINT)
    try:
        png = page.screenshot(omit_background=True, scale="css", animations="disabled")
        box = page.evaluate(ALPHA_BOX, [b64encode(png).decode("ascii"), ALPHA])
        inner = page.evaluate("() => [innerWidth, innerHeight]")
        layout = page.evaluate(LAYOUT)
    finally:
        page.evaluate(RESTORE_PAINT, restored)
    width, height = inner
    model = None
    if box and box["x1"] >= 0:
        kx = width / box["w"]
        ky = height / box["h"]
        model = {
            "left": box["x0"] * kx,
            "top": box["y0"] * ky,
            "right": (box["x1"] + 1) * kx,
            "bottom": (box["y1"] + 1) * ky,
        }
        model["w"] = model["right"] - model["left"]
        model["h"] = model["bottom"] - model["top"]
    insets = None
    if model:
        insets = {
            "top": model["top"],
            "left": model["left"],
            "right": width - model["right"],
            "bottom": height - model["bottom"],
        }
    return {
        "inner": (width, height),
        "model": model,
        "insets": insets,
        "layout": layout,
        "content": content_box(model, layout),
        "os": os_state(page),
    }


def content_box(model, layout):
    """The visible content the crop box has to cover: the pet plus its own chrome and overlay."""
    parts = []
    if model:
        parts.append({"x": model["left"], "y": model["top"], "w": model["w"], "h": model["h"]})
    for key in ("rail", "bar", "bubble", "hint"):
        rect = layout.get(key)
        if rect:
            parts.append(dict(rect))
    if not parts:
        return None
    x = min(p["x"] for p in parts)
    y = min(p["y"] for p in parts)
    right = max(p["x"] + p["w"] for p in parts)
    bottom = max(p["y"] + p["h"] for p in parts)
    return {"x": x, "y": y, "w": right - x, "h": bottom - y}


def walls(area):
    return {
        "left": area["left"],
        "top": area["top"],
        "right": area["left"] + area["width"],
        "bottom": area["top"] + area["height"],
    }


def screen_rect(state):
    """The pet's visible rectangle in screen DIP.

    The alpha box comes from the screenshot, the origin from the fake system's own record: nothing
    here is a rectangle the renderer reports about itself, so a window that claims to be somewhere
    it is not is caught.
    """
    model = state["model"]
    if not model:
        return None
    x, y = state["os"]["x"], state["os"]["y"]
    return {
        "left": x + model["left"],
        "top": y + model["top"],
        "right": x + model["right"],
        "bottom": y + model["bottom"],
    }


def docked(state):
    """The sides where the painted pixels themselves sit on a work-area wall."""
    rect = screen_rect(state)
    if rect is None:
        return set()
    wall = walls(state["os"]["avail"])
    return {side for side in EDGES if abs(rect[side] - wall[side]) <= DIP}


def judge(state, size, compact=True):
    """Every reason this state is not an accepted compact crop box of the pet (empty = accepted)."""
    bad = []
    model, insets, content = state["model"], state["insets"], state["content"]
    width, height = state["inner"]
    if not model:
        return ["the pet is not painted at all (no visible pixel in the window)"]
    if abs(model["w"] - size[0]) > 1.5 or abs(model["h"] - size[1]) > 1.5:
        bad.append(
            "idle model is %.1fx%.1f CSS px, expected %.1fx%.1f: 100%% must keep the dock size"
            % (model["w"], model["h"], size[0], size[1])
        )
    # Place: no visible pixel may leave the window on any of the four sides.
    for side, value in insets.items():
        if value < -1.5:
            bad.append("%s: %.1f CSS px of the pet is outside the window" % (side, -value))
    if not compact:
        # While a bubble is up the window is allowed to grow to hold it; the pet may not move out
        # of the window, and the bubble itself must stay visible, which content-inside covers.
        return bad
    if content is None:
        return bad + ["no visible content to compare the window with"]
    # Room: the window may add SLACK_MAX per side beyond the visible content, no more.
    for axis, span, total in (("width", "w", width), ("height", "h", height)):
        limit = max(content[span] + 2 * SLACK_MAX, MIN_WINDOW) + ROUND
        if total > limit:
            bad.append(
                "window is %s %.1f CSS px for %.1f px of content (accepted at most %.1f)"
                % (axis, total, content[span], limit)
            )
    # Top / left / right / bottom: the pet may not be farther from an edge than the content it
    # needs plus that same allowance, in any state (idle, or docked against a work-area wall).
    limits = {
        "top": max(0.0, model["top"] - content["y"]),
        "left": max(0.0, model["left"] - content["x"]),
        "right": max(0.0, content["x"] + content["w"] - model["right"]),
        "bottom": max(0.0, content["y"] + content["h"] - model["bottom"]),
    }
    at_wall = docked(state)
    for side in EDGES:
        allowed = limits[side] + 2 * SLACK_MAX + ROUND
        if insets[side] > allowed and OPPOSITE[side] in at_wall:
            # The pet is pinned to the opposite wall by its own pixels, so the room the system floor
            # (or the smallest verified crop box, which the room check above already caps) adds
            # beyond the pet has to land on this side. Only that remainder is accepted, and only
            # for the axis whose wall was proven - a floating window keeps the plain allowance.
            total, own = (width, model["w"]) if side in ("left", "right") else (height, model["h"])
            allowed = max(allowed, total - own + ROUND)
        if insets[side] > allowed:
            bad.append(
                "%s: %.1f CSS px of empty space around the pet, accepted at most %.1f"
                % (side, insets[side], allowed)
            )
    return bad


def screen_edges(state, compact=True):
    """The painted picture against the desktop, in its own screen coordinates.

    All four edges must stay inside the work area, and every edge the window itself is parked on a
    wall has to be reached by the pixels within DIP - the window being in the right place is not
    the same as the pet being drawn there.
    """
    rect = screen_rect(state)
    if rect is None:
        return ["the pet is not painted at all"]
    os_ = state["os"]
    wall = walls(os_["avail"])
    frame = {
        "left": os_["x"],
        "top": os_["y"],
        "right": os_["x"] + os_["w"],
        "bottom": os_["y"] + os_["h"],
    }
    bad = []
    for side in EDGES:
        outward = rect[side] - wall[side]
        if side in ("left", "top"):
            outward = -outward
        if outward > DIP:
            bad.append(
                "the pet's %s pixels are %.1f CSS px outside the work area" % (side, outward)
            )
        if compact and abs(frame[side] - wall[side]) <= 0.5:
            gap = abs(rect[side] - wall[side])
            if gap > DIP:
                bad.append(
                    "%s: the window is parked on the work-area wall but the painted edge is "
                    "%.1f CSS px away from it (accepted %.1f)" % (side, gap, DIP)
                )
    return bad


def content_inside(state):
    content = state["content"]
    if content is None:
        return ["no visible content in the window"]
    width, height = state["inner"]
    bad = []
    if content["x"] < -1.5:
        bad.append("content is %.1f CSS px left of the window" % -content["x"])
    if content["y"] < -1.5:
        bad.append("content is %.1f CSS px above the window" % -content["y"])
    if content["x"] + content["w"] > width + 1.5:
        bad.append(
            "content is %.1f CSS px right of the window"
            % (content["x"] + content["w"] - width)
        )
    if content["y"] + content["h"] > height + 1.5:
        bad.append(
            "content is %.1f CSS px below the window"
            % (content["y"] + content["h"] - height)
        )
    return bad


def same(a, b, tolerance=0.5):
    if (a["model"] is None) != (b["model"] is None):
        return False
    if a["model"]:
        for key in ("left", "top", "right", "bottom"):
            if abs(a["model"][key] - b["model"][key]) > tolerance:
                return False
    if abs(a["inner"][0] - b["inner"][0]) > tolerance or abs(a["inner"][1] - b["inner"][1]) > tolerance:
        return False
    if (a["content"] is None) != (b["content"] is None):
        return False
    if a["content"]:
        for key in ("x", "y", "w", "h"):
            if abs(a["content"][key] - b["content"][key]) > tolerance:
                return False
    return True


def read_stable(page, tries=4):
    """Only judge a settled layout: two consecutive readings of the same state must agree."""
    previous = None
    current = None
    for _ in range(tries):
        settle(page, 2)
        current = measure(page)
        if previous is not None and same(previous, current):
            return current
        previous = current
    raise AssertionError(
        "the layout never settled: %r vs %r"
        % (previous and (previous["inner"], previous["model"]),
           current and (current["inner"], current["model"]))
    )


# ---- gestures ----------------------------------------------------------------------------------
def press_point(state):
    """A painted pixel of the pet: 12% in from its left, 25% down from its top (left of the hole)."""
    model = state["model"]
    return (model["left"] + 0.12 * model["w"], model["top"] + 0.25 * model["h"])


def desktop_edge(state, edge):
    """How far the whole desktop reaches on that side: no monitor lies beyond it."""
    screens = state["os"]["screens"]
    return {
        "left": min(s["left"] for s in screens),
        "right": max(s["left"] + s["width"] for s in screens),
        "top": min(s["top"] for s in screens),
        "bottom": max(s["top"] + s["height"] for s in screens),
    }[edge]


def screen_target(edge, state):
    """Far beyond the outermost edge of the desktop: no monitor can hold a window there."""
    reach = 500.0
    return {
        "left": (desktop_edge(state, "left") - reach, None),
        "right": (desktop_edge(state, "right") + reach, None),
        "top": (None, desktop_edge(state, "top") - reach),
        "bottom": (None, desktop_edge(state, "bottom") + reach),
    }[edge]


def drag(page, state, target):
    """One real widget gesture: press painted pixels, travel to a screen point, release.

    The pointer travels in *screen* space (that is what a drag across the desktop does), so the
    intent leaves the work area - and, on a multi-monitor desktop, the monitor - and the fake
    system has to follow it and clamp the window. Returns the acting channel and the gesture end.
    """
    x, y = press_point(state)
    origin = state["os"]
    sx = origin["x"] + x
    sy = origin["y"] + y
    ex = sx if target[0] is None else target[0]
    ey = sy if target[1] is None else target[1]
    # The real widget owns the gesture end to end: its own handlers call beginDrag()/dragTo()/
    # endDrag() when the build exposes PetFit and fall back to window.moveTo() when it does not, so
    # one gesture covers both builds without this file guessing which one it is talking to.
    owner = page.evaluate("window.PetFit?.enabled === true")
    page.evaluate(POINTER, ["pointerdown", x, y, sx, sy, 1])
    for step in (0.4, 0.75, 1.0):
        page.evaluate(POINTER, ["pointermove", x, y, sx + (ex - sx) * step, sy + (ey - sy) * step, 1])
    page.evaluate(POINTER, ["pointerup", x, y, ex, ey, 0])
    return ("pointer+PetFit" if owner else "pointer+legacy"), (ex, ey)


def assert_clamped(state, edge, gesture):
    """The window the system granted is legal and the user's gesture really went past the boundary.

    The last moveTo request is not the proof: the renderer clamps its own request to the monitor it
    is on, so what has to hold is that the gesture (the intent) crossed the outermost boundary and
    that the granted window is a legal one that stops there.
    """
    os_ = state["os"]
    a = os_["avail"]
    assert inside_work_area(state), (
        "the granted window %r is not inside the work area %r"
        % ((os_["x"], os_["y"], os_["w"], os_["h"]), a)
    )
    beyond = desktop_edge(state, edge)
    if edge in ("left", "right"):
        reach, origin, span = gesture[0], os_["x"], os_["w"]
    else:
        reach, origin, span = gesture[1], os_["y"], os_["h"]
    if edge in ("left", "top"):
        assert reach < beyond, (
            "the gesture stopped at %.1f, it never crossed the %s boundary of the desktop at %.1f"
            % (reach, edge, beyond)
        )
        got = origin
    else:
        assert reach > beyond, (
            "the gesture stopped at %.1f, it never crossed the %s boundary of the desktop at %.1f"
            % (reach, edge, beyond)
        )
        got = origin + span
    wall = {"left": a["left"], "right": a["left"] + a["width"],
            "top": a["top"], "bottom": a["top"] + a["height"]}[edge]
    assert abs(got - wall) <= 0.5, (
        "landed monitor %r has %s wall %.1f; granted window edge %.1f" % (a, edge, wall, got)
    )


def inside_work_area(state):
    a, os_ = state["os"]["avail"], state["os"]
    return (
        os_["x"] >= a["left"] - 0.5
        and os_["x"] + os_["w"] <= a["left"] + a["width"] + 0.5
        and os_["y"] >= a["top"] - 0.5
        and os_["y"] + os_["h"] <= a["top"] + a["height"] + 0.5
    )


def beside(state):
    """The monitor sharing an edge with the one the window is on, or None."""
    here = state["os"]["avail"]
    for screen in state["os"]["screens"]:
        if screen == here:
            continue
        overlap = screen["top"] < here["top"] + here["height"] and screen["top"] + screen["height"] > here["top"]
        touching = (
            abs(screen["left"] - (here["left"] + here["width"])) <= 1
            or abs(screen["left"] + screen["width"] - here["left"]) <= 1
        )
        if overlap and touching:
            return screen
    return None


def cross_screen(page, check, size, window):
    """Drag from the work area the window is on onto the monitor beside it.

    The pointer really leaves one work area, the fake host switches monitor when the intent crosses
    the shared edge, clamps the window into the monitor it reached, and the landing is measured
    there. Three monitors with three separate starting points do not prove any of that.
    """
    bad = []
    before = read_stable(page)
    here = before["os"]["avail"]
    there = beside(before)
    if not there:
        return bad, None
    target = (
        there["left"] + there["width"] / 2.0,
        there["top"] + there["height"] / 2.0,
    )
    channel, _ = drag(page, before, target)
    after = read_stable(page)
    landed = after["os"]["avail"]
    if landed != there:
        bad.append(
            "cross-screen drag (%s): the window stayed on monitor %r instead of following the "
            "pointer onto %r" % (channel, here, there)
        )
    if not inside_work_area(after):
        bad.append(
            "cross-screen drag (%s): the window %r is not inside the monitor it reached %r"
            % (channel, (after["os"]["x"], after["os"]["y"],
                         after["os"]["w"], after["os"]["h"]), landed)
        )
    if abs(after["inner"][0] - window[0]) > ROUND + 1 or abs(after["inner"][1] - window[1]) > ROUND + 1:
        bad.append(
            "cross-screen drag (%s): the window ratcheted from %r to %r"
            % (channel, window, after["inner"])
        )
    rect = screen_rect(after)
    note = "cross-screen %s: monitor %r -> %r, window %r, pet %r" % (
        channel,
        (here["left"], here["top"]),
        (landed["left"], landed["top"]),
        (round(after["os"]["x"], 1), round(after["os"]["y"], 1)),
        rect and {side: round(rect[side], 1) for side in EDGES},
    )
    check(after, size, "cross-screen")
    return bad, note


# ---- cases -------------------------------------------------------------------------------------
def screen_cfg(dpr, screens, active, x, y):
    return {
        "dpr": dpr,
        "userAgent": UA,
        "screens": screens,
        "screen": active,
        "x": x, "y": y,
        "w": LEGACY[0], "h": LEGACY[1], "min": MIN_WINDOW, "legacy": False,
    }


CASES = [
    (
        "two monitors, 1x, dragged across the shared edge",
        screen_cfg(1, [PRIMARY, LEFT_OF_PRIMARY], 0, 240, 120),
    ),
    (
        "monitor left of and above the primary one, 1.25x",
        screen_cfg(1.25, [PRIMARY, LEFT_OF_PRIMARY], 1, -1500, -60),
    ),
    (
        "hi-dpi display, 2x",
        screen_cfg(2, [SMALL], 0, 300, 200),
    ),
]


def open_page(browser, cfg, errors, net):
    page = browser.new_page(
        viewport={"width": LEGACY[0], "height": LEGACY[1]},
        device_scale_factor=cfg["dpr"],
        locale="zh-CN",
        reduced_motion="reduce",
    )
    page.add_init_script("window.__osConfig = %s;" % json.dumps(cfg))
    page.add_init_script(FIXTURE)
    page.clock.install()
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on(
        "request",
        lambda request: net.append(request.url)
        if request.url.startswith(("http://", "https://"))
        else None,
    )
    page.goto(URL)
    settle(page, 6)
    expect(page.locator("#atlas")).to_have_css(
        "background-image", re.compile(r'^url\("data:image/')
    )
    # Pin the painted frame: every cell of the fixture is identical, but a frozen ticker keeps the
    # measured state from depending on the 145ms animation at all.
    page.evaluate("() => { clearInterval(anim); paintAtlasFrame(0, 0); }")
    settle(page, 2)
    return page


def run_case(pw, name, cfg):
    problems = []
    notes = []
    browser = pw.chromium.launch(executable_path=os.getenv("CHROME_PATH") or None)
    try:
        errors, net = [], []
        page = open_page(browser, cfg, errors, net)

        def check(state, size, label, compact=True):
            found = judge(state, size, compact) + content_inside(state) + screen_edges(state, compact)
            if not inside_work_area(state):
                found.append("the window is outside the work area: %r" % (state["os"],))
            for reason in found:
                problems.append("%s %s: %s" % (name, label, reason))

        assert page.evaluate("devicePixelRatio") == cfg["dpr"], (
            "the fake display scale is not in place",
            page.evaluate("devicePixelRatio"),
        )
        assert "Electron/38" in page.evaluate("navigator.userAgent")
        assert page.evaluate("screen.availLeft") == cfg["screens"][cfg["screen"]]["left"]
        # A build that owns the window reports whether its own fit is live. When it disabled itself
        # because the answer it got did not match the size it asked for, every later measurement is
        # meaningless - say so once instead of blaming the crop box for it.
        if page.evaluate("window.PetFit ? window.PetFit.enabled : null") is False:
            problems.append(
                "%s the widget's own window fit disabled itself (it did not get the size it asked for)"
                % name
            )

        size = expected_model(page)
        idle = read_stable(page)
        check(idle, size, "idle")
        window = idle["inner"]
        model_size = (idle["model"]["w"], idle["model"]["h"]) if idle["model"] else (0.0, 0.0)

        # 1. A real drag from this work area onto the monitor beside it: the monitor changes under
        #    the pointer and the window lands (and is clamped) on the one it reached.
        bad, note = cross_screen(page, check, size, window)
        problems += bad
        if note:
            notes.append(note)

        # 2. A real drag beyond each edge of the whole desktop: nothing lies behind that boundary,
        #    so the system has to stop the window there while the pet keeps its size and stays
        #    inside the window on top, left, right and bottom.
        for edge in EDGES:
            before = read_stable(page)
            channel, gesture = drag(page, before, screen_target(edge, before))
            after = read_stable(page)
            try:
                assert_clamped(after, edge, gesture)
            except AssertionError as error:
                problems.append("%s %s drag (%s): %s" % (name, edge, channel, error))
            check(after, size, "%s dock" % edge)

        # 3. No ratchet: the same wall again and again has to return the same window.
        for round_ in range(3):
            before = read_stable(page)
            drag(page, before, screen_target("left", before))
            after = read_stable(page)
            check(after, size, "repeat %d" % (round_ + 1))
            if abs(after["inner"][0] - window[0]) > ROUND or abs(after["inner"][1] - window[1]) > ROUND:
                problems.append(
                    "%s repeat %d: window ratcheted from %r to %r"
                    % (name, round_ + 1, window, after["inner"])
                )
            if after["model"] and (
                abs(after["model"]["w"] - model_size[0]) > ROUND
                or abs(after["model"]["h"] - model_size[1]) > ROUND
            ):
                problems.append(
                    "%s repeat %d: model changed from %r to %r"
                    % (name, round_ + 1, model_size,
                       (after["model"]["w"], after["model"]["h"]))
                )

        if not BASELINE:
            before_menu = read_stable(page)
            # Sample from the contextmenu handler's own turn through the resize watchdog.
            page.evaluate("""() => {
                window.menuFrames = [];
                document.querySelector('#petDock').addEventListener('contextmenu', () => {
                    const sample = () => {
                        const m = document.querySelector('#menu');
                        if (m.hidden) return;
                        const r = m.getBoundingClientRect();
                        menuFrames.push([screenX+r.x, screenY+r.y, r.width, r.height,
                            __os.moves.length, __os.resizes.length]);
                        if (menuFrames.length < 36) requestAnimationFrame(sample);
                    };
                    sample();
                }, {once:true});
            }""")
            before_calls = page.evaluate("[__os.moves.length, __os.resizes.length]")
            page.mouse.click(*press_point(after), button="right")
            expect(page.locator("#menu")).to_be_visible()
            page.clock.run_for(700)
            frames = page.evaluate("menuFrames")
            assert len(frames) == 36 and all(f == frames[0] for f in frames), (name, frames)
            assert frames[0][-2:] == before_calls, (name, frames[0], before_calls)
            for item in ("menuSettings", "menuHide"):
                page.locator("#" + item).click(trial=True)
            # New settings contract: with navigation {newTask:false, settings:true} the menu entry
            # invokes pet.openSettings exactly once, closes only the menu and keeps the widget page
            # and window bounds untouched.
            assert page.evaluate(
                "() => sample.navigation && sample.navigation.newTask === false"
                " && sample.navigation.settings === true"
            ), "the fixture must exercise navigation {newTask:false, settings:true}"
            marker = stay_marker(page)
            settings_calls = open_settings_calls(page)
            page.locator("#menuSettings").click()
            assert_open_settings(page, marker, settings_calls, "%s menuSettings" % name)
            moved_after_menu = page.evaluate("[__os.moves.length, __os.resizes.length]")
            if moved_after_menu != before_calls:
                problems.append(
                    "%s menuSettings moved or resized the window: before=%r after=%r"
                    % (name, before_calls, moved_after_menu)
                )
            after_menu = read_stable(page)
            if not bounds_restored(bounds_of(before_menu), bounds_of(after_menu)):
                problems.append(
                    "%s menuSettings changed the window bounds: before=%r after=%r"
                    % (name, bounds_of(before_menu), bounds_of(after_menu))
                )
            print(name, "36 stable menu samples, no move/resize, both actions reachable; "
                  "menuSettings invoked pet.openSettings once and stayed on the widget", flush=True)

        # 4. Settings and the book through the real button: the settings click lands on the coordinates
        #    the button paints at and invokes pet.openSettings without moving the crop box; the book
        #    then opens via Enter and the idle crop box has to come back exactly once it is closed.
        page.locator("#petDock").hover()
        page.wait_for_timeout(300)  # the strip expands in real time, not on the fake clock
        button = page.locator("#miniSettings")
        expect(button).to_be_visible()
        box = button.bounding_box()
        assert box, "the settings button paints nothing to click"
        inner = page.evaluate("() => [innerWidth, innerHeight]")
        for side, outside in (
            ("left", -box["x"]),
            ("top", -box["y"]),
            ("right", box["x"] + box["width"] - inner[0]),
            ("bottom", box["y"] + box["height"] - inner[1]),
        ):
            if outside > ROUND:
                problems.append(
                    "%s the settings button paints %.1f CSS px outside the window on the %s"
                    % (name, outside, side)
                )
        before_mini_os = os_state(page)
        before_mini = {
            "x": before_mini_os["x"], "y": before_mini_os["y"],
            "w": before_mini_os["w"], "h": before_mini_os["h"],
            "inner": inner,
        }
        marker = stay_marker(page)
        settings_calls = open_settings_calls(page)
        page.mouse.click(box["x"] + box["width"] / 2.0, box["y"] + box["height"] / 2.0)
        if not BASELINE:
            assert_open_settings(page, marker, settings_calls, "%s miniSettings" % name)
            moved_after_mini = page.evaluate("[__os.moves.length, __os.resizes.length]")
            if moved_after_mini != [len(before_mini_os["moves"]), len(before_mini_os["resizes"])]:
                problems.append(
                    "%s miniSettings moved or resized the window: before=%r after=%r"
                    % (name, [len(before_mini_os["moves"]), len(before_mini_os["resizes"])],
                       moved_after_mini)
                )
            returned_mini = read_stable(page)
            if not bounds_restored(before_mini, bounds_of(returned_mini)):
                problems.append(
                    "%s miniSettings changed the window bounds: before=%r after=%r"
                    % (name, before_mini, bounds_of(returned_mini))
                )
            expect(page.locator("#book")).to_be_hidden()
            page.locator("#figure").press("Enter")
        expect(page.locator("#book")).to_be_visible()
        settle(page, 3)
        opened = read_stable(page)
        check(opened, size, "book", compact=False)
        page.keyboard.press("Escape")
        expect(page.locator("#book")).to_be_hidden()
        # Leaving the dock and dropping the focus it restored: :hover and :focus-visible both keep
        # the white strip expanded, and an expanded strip is a different (legitimately larger) box.
        page.mouse.move(1, 1)
        page.evaluate("() => document.activeElement && document.activeElement.blur()")
        page.wait_for_timeout(300)  # the strip collapses in real time, not on the fake clock
        back = read_stable(page)
        check(back, size, "after settings", compact=True)
        if abs(back["inner"][0] - window[0]) > ROUND + 1 or abs(back["inner"][1] - window[1]) > ROUND + 1:
            problems.append(
                "%s after settings: window is %r, idle crop box was %r"
                % (name, back["inner"], window)
            )

        # 5. A short bubble: it may grow the window, the pet may not scale or leave the window, and
        #    the 8s TTL has to land back on the idle crop box.
        page.evaluate(
            "() => { sample.task = {state: 'running', kind: 'tool', text: '短气泡',"
            " at: Date.now()}; }"
        )
        settle(page, 3)
        expect(page.locator("#bubble")).to_be_visible()
        bubbled = read_stable(page)
        check(bubbled, size, "bubble", compact=False)
        page.clock.run_for(9000)
        settle(page, 2)
        expect(page.locator("#bubble")).to_be_hidden()
        after_bubble = read_stable(page)
        check(after_bubble, size, "after bubble")
        if abs(after_bubble["inner"][0] - window[0]) > ROUND + 1 or abs(
            after_bubble["inner"][1] - window[1]
        ) > ROUND + 1:
            problems.append(
                "%s after bubble: window is %r, idle crop box was %r"
                % (name, after_bubble["inner"], window)
            )

        if page.evaluate("hostMenus") != 0:
            problems.append("%s the widget let a context menu reach the host window" % name)
        if net:
            problems.append("%s the page reached the network: %r" % (name, net[:3]))
        if errors:
            problems.append("%s page errors: %r" % (name, errors[:3]))
        summary = "window %dx%d, model %.0fx%.0f" % (
            window[0], window[1], model_size[0], model_size[1],
        )
        for note in notes:
            summary += "; " + note
        page.close()
        return problems, summary
    finally:
        browser.close()


def self_check():
    """The acceptance must reject the pre-fix geometry and accept a tight crop box (non-vacuous)."""
    size = (57.0, 75.0)
    # v0.3.5: a 285x380 panel with the paint where the fluid layout puts it.
    panel = {
        "inner": (285.0, 380.0),
        "model": {"left": 114.0, "top": 233.0, "right": 171.0, "bottom": 308.0, "w": 57.0, "h": 75.0},
        "layout": {
            "figure": {"x": 70.5, "y": 194.0, "w": 144.0, "h": 156.0},
            "bar": {"x": 130.5, "y": 358.0, "w": 24.0, "h": 5.0},
            "rail": {"x": 214.5, "y": 206.5, "w": 8.0, "h": 96.7},
            "bubble": None, "hint": None,
        },
        "os": {"avail": dict(PRIMARY), "screens": [dict(PRIMARY)],
               "x": 0, "y": 0, "w": 285, "h": 380},
    }
    panel["insets"] = {
        "top": panel["model"]["top"],
        "left": panel["model"]["left"],
        "right": 285.0 - panel["model"]["right"],
        "bottom": 380.0 - panel["model"]["bottom"],
    }
    panel["content"] = content_box(panel["model"], panel["layout"])
    rejected = judge(panel, size)
    assert rejected, "the acceptance accepts the pre-fix 285x380 panel: it is not a test"
    crop = dict(panel)
    crop["os"] = dict(panel["os"], w=136, h=125)
    crop["inner"] = (136.0, 125.0)
    crop["model"] = {"left": 19.0, "top": 8.0, "right": 76.0, "bottom": 83.0, "w": 57.0, "h": 75.0}
    crop["layout"] = {
        "figure": {"x": -24.0, "y": -31.0, "w": 144.0, "h": 156.0},
        "bar": {"x": 36.0, "y": 79.0, "w": 24.0, "h": 5.0},
        "rail": {"x": 110.0, "y": -18.0, "w": 8.0, "h": 68.6},
        "bubble": None, "hint": None,
    }
    crop["insets"] = {"top": 8.0, "left": 19.0, "right": 60.0, "bottom": 42.0}
    crop["content"] = content_box(crop["model"], crop["layout"])
    accepted = judge(crop, size)
    assert not accepted, "the acceptance rejects a tight crop box: %r" % (accepted,)
    # The system floor: a 136 px window with the 57 px pet pinned to the right wall leaves 79 px of
    # room on the left, which no layout can spend. Accepting that is the point of the wall rule -
    # and it must not accept the same 79 px for a window that no pixel proves is docked.
    floor = {
        "inner": (136.0, 120.0),
        "model": {"left": 79.0, "top": 22.0, "right": 136.0, "bottom": 97.0, "w": 57.0, "h": 75.0},
        "layout": {
            "figure": {"x": 36.0, "y": 0.0, "w": 144.0, "h": 156.0},
            "bar": {"x": 96.0, "y": 100.0, "w": 24.0, "h": 5.0},
            "rail": {"x": 170.0, "y": 30.0, "w": 8.0, "h": 60.0},
            "bubble": None, "hint": None,
        },
        "insets": {"top": 22.0, "left": 79.0, "right": 0.0, "bottom": 23.0},
        "os": {"avail": dict(PRIMARY), "screens": [dict(PRIMARY)],
               "x": PRIMARY["width"] - 136, "y": 100, "w": 136, "h": 120},
    }
    floor["content"] = content_box(floor["model"], floor["layout"])
    assert not judge(floor, size), (
        "the acceptance rejects the room the system floor leaves beside a pet its pixels prove is "
        "docked: %r" % (judge(floor, size),)
    )
    floating = dict(floor)
    floating["os"] = dict(floor["os"], x=1500)
    assert judge(floating, size), (
        "the acceptance accepts 79 px of empty room with no wall proven: the relaxation is not "
        "gated"
    )
    return rejected


def main():
    print("package under test: %s" % PACKAGE)
    if BASELINE:
        print("negative control: the acceptance must be violated by this package")
    rejected = self_check()
    problems = []
    summaries = []
    with sync_playwright() as pw:
        for name, cfg in CASES:
            found, summary = run_case(pw, name, cfg)
            problems += found
            summaries.append("%s: %s" % (name, summary))
            print("  %s -> %s" % (name, summary))
            if found:
                for reason in found:
                    print("    %s" % reason)
    for line in summaries:
        print("  measured %s" % line)
    if BASELINE:
        assert problems, (
            "the baseline package passed the compact-bounds acceptance: the negative control is "
            "vacuous"
        )
        print(
            "PASS (negative control): the v0.3.5-style package is rejected by the same acceptance - "
            "%d reasons, e.g. %s. Self-check already rejected the panel for: %s"
            % (len(problems), problems[0], rejected[0])
        )
        return
    assert not problems, "compact window bounds not accepted:\n  " + "\n  ".join(problems[:12])
    print(
        "PASS: %d layouts (1x primary with a monitor left of and above it, 1.25x negative-origin "
        "secondary, 2x hi-dpi) each dragged out past all four work-area walls under a fake system "
        "that follows the pointer onto the monitor it reaches, clamps the whole window and refuses "
        "less than %d CSS px, then three repeat drags (no ratchet), the settings entries through "
        "the real button and menu invoking pet.openSettings without leaving the widget, and a short "
        "bubble back to idle; every reading is a screenshot of the "
        "pet's own alpha pixels taken twice after the layout settled - the idle 100%% model keeps "
        "its dock size, no visible pixel leaves the window on top/left/right/bottom, the window "
        "adds at most %d CSS px per side over the visible content except for the room the system "
        "floor forces beside a pet proven docked on the opposite wall, and the painted edges sit "
        "within %.0f CSS px of every wall the window is parked on. The same predicate rejects the "
        "pre-fix 285x380 panel (%s)."
        % (len(CASES), MIN_WINDOW, SLACK_MAX, DIP, rejected[0])
    )


if __name__ == "__main__":
    main()
