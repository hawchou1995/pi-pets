"""PetFit × session-stack geometry acceptance in a real Chromium page.

    CHROME_PATH=<chromium/chrome binary> python tests/session_fit_ui.py

The UI side of the contract is a 350px container (#bubble.session-stack[data-mode="cards"],
330px card + 10px side room) whose inner stack grows 56px + 28px per visible card with a
180ms height transition, exactly like package/renderer/style.css.  This file injects that
structure into the real index.html and drives only window.PetFit.schedule(), so it exercises the
fitter independently of the session-card renderer.  The native window is a fake desktop whose
resizeTo/moveTo requests the Python driver mirrors into the real viewport, matching the
way the host grants a size asynchronously.

Covered:
  * idle window stays within the 150x176 starting window; book is still 285x380;
  * the 350px stack opens centred, grows through a CSS height transition without clipping;
  * shrinking back to one card and hiding the stack retract the window completely;
  * a pet docked at the top work-area edge flips the stack below without moving the pet;
  * left/right work-area edges keep the whole 350px container inside the window;
  * dragging the pet with the stack open moves both, keeps the stack inside, and does not
    ratchet or keep resizing;
  * repeating schedule() without a geometry change causes no native resize loop.
"""
import json
import os
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = Path(os.getenv("PI_PET_PACKAGE") or (ROOT / "package"))
URL = (PACKAGE / "renderer" / "index.html").as_uri()
CHROME = os.getenv("CHROME_PATH") or None
WORK = {"left": 0, "top": 0, "width": 1920, "height": 1040}
INITIAL = (150, 176)
BOOK = (285, 380)
STACK_W = 350
SLACK = 8  # widget-fit.js SLACK: 8px around the measured envelope
ROUND = 2.5  # CSS/display rounding allowance for a position delta
CONTAIN = 0.05  # no part of the stack may leave the window / work area

FIXTURE = r"""
(() => {
  const cfg = window.__osConfig;
  const os = (window.__os = {
    screens: cfg.screens, active: 0, min: 120,
    x: cfg.x, y: cfg.y, w: cfg.w, h: cfg.h,
    moves: [], resizes: [], pending: null,
  });
  os.avail = os.screens[0];
  const hide = (target, name, read) =>
    Object.defineProperty(target, name, { configurable: true, get: read });
  hide(screen, 'availLeft', () => os.avail.left);
  hide(screen, 'availTop', () => os.avail.top);
  hide(screen, 'availWidth', () => os.avail.width);
  hide(screen, 'availHeight', () => os.avail.height);
  hide(window, 'screenX', () => Math.round(os.x));
  hide(window, 'screenY', () => Math.round(os.y));
  hide(window, 'outerWidth', () => os.w);
  hide(window, 'outerHeight', () => os.h);
  hide(window, 'devicePixelRatio', () => 1);
  hide(navigator, 'userAgent', () =>
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) PiDesktop/0.9.0 Chrome/138.0.7204.50 Electron/38.1.2 Safari/537.36');
  hide(navigator, 'platform', () => 'Win32');
  const clamp = (v, lo, hi) => (hi < lo ? lo : Math.min(hi, Math.max(lo, v)));
  function refit() {
    const a = (os.avail = os.screens[os.active]);
    os.x = clamp(os.x, a.left, Math.max(a.left, a.left + a.width - os.w));
    os.y = clamp(os.y, a.top, Math.max(a.top, a.top + a.height - os.h));
  }
  function grant(width, height) {
    os.w = Math.max(os.min, Math.round(width));
    os.h = Math.max(os.min, Math.round(height));
    refit();
    os.pending = [os.w, os.h];
  }
  window.moveTo = (x, y) => {
    os.moves.push([Number(x), Number(y)]);
    if (Number.isFinite(x)) os.x = x;
    if (Number.isFinite(y)) os.y = y;
    refit();
  };
  window.resizeTo = (width, height) => {
    os.resizes.push([Number(width), Number(height)]);
    grant(width, height);
  };
  refit();

  Element.prototype.setPointerCapture = function () {};
  Element.prototype.releasePointerCapture = function () {};
  Element.prototype.hasPointerCapture = function () { return false; };

  // Synthetic 8x9 atlas: one centred 76x100 opaque body (with a hole) in every 192x208 cell.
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
        g.clearRect(x + 28, y + 33, 20, 34);
      }
    }
    sheetUrl = cv.toDataURL();
    return sheetUrl;
  };
  window.sample = {
    active: 'atlas-test', size: 100, bubbles: true, openRequest: 0,
    pets: [
      { id: 'sprout', name: 'Moss', revision: 'builtin', source: 'builtin' },
      { id: 'atlas-test', name: 'Fixture', revision: '9', source: 'petdex' },
    ],
    task: { state: 'idle', text: '', at: 0 },
    delegation: { running: null, notice: null },
  };
  window.__invoke = async (channel, payload) => {
    if (channel === 'app.getAppearance') return { locale: 'zh-CN' };
    if (channel === 'pet.attach') return { openBook: false, openRequest: 0 };
    if (channel === 'pet.state') return window.sample;
    if (channel === 'pet.image') return sheet();
    if (channel === 'pet.size' || channel === 'pet.choose' || channel === 'pet.bubbles') return true;
    return true;
  };
  window.pluginBridge = { invoke: (channel, payload) => window.__invoke(channel, payload) };
})();
"""

# The stack layout contract, injected after the page's own CSS so it stays self-contained.
STACK_CSS = r"""
html.pet-fit #bubble.session-stack[data-mode="cards"] {
  position: relative;
  width: 350px;
  max-width: none;
  max-height: none;
  overflow: visible;
  padding: 8px 10px 10px;
  background: transparent;
  border: 0;
  border-radius: 0;
  box-shadow: none;
  text-align: start;
}
#bubble.session-stack[data-mode="cards"] .fit-stack {
  position: relative;
  width: 100%;
  height: calc(56px + 28px * var(--fit-extra, 0));
  transition: height 180ms cubic-bezier(0.2, 0.9, 0.25, 1);
}
#bubble.session-stack[data-mode="cards"] .fit-card {
  position: absolute;
  left: 0;
  top: calc(28px * var(--fit-index, 0));
  width: 330px;
  height: 56px;
  border-radius: 28px;
  background: #f4f4f3;
  color: #14171a;
  box-shadow: 0 6px 16px rgba(18, 26, 34, 0.16);
}
@media (prefers-reduced-motion: reduce) {
  #bubble.session-stack[data-mode="cards"] .fit-stack { transition: none; }
}
"""

SET_STACK = r"""
([count, fresh]) => {
  const bubble = document.getElementById('bubble');
  if (fresh) {
    bubble.hidden = true;
    bubble.className = '';
    delete bubble.dataset.mode;
  }
  let stack = bubble.querySelector('.fit-stack');
  if (!stack) {
    bubble.hidden = false;
    bubble.classList.add('session-stack');
    bubble.dataset.mode = 'cards';
    bubble.replaceChildren();
    stack = document.createElement('div');
    stack.className = 'fit-stack';
    bubble.append(stack);
  }
  stack.style.setProperty('--fit-extra', String(Math.max(0, count - 1)));
  const cards = [...stack.children];
  while (cards.length < count) {
    const card = document.createElement('div');
    card.className = 'fit-card';
    card.textContent = '会话 ' + cards.length;
    card.style.setProperty('--fit-index', String(cards.length));
    stack.append(card);
    cards.push(card);
  }
  while (cards.length > count) cards.pop().remove();
  window.PetFit.schedule();
}
"""

HIDE_STACK = r"""
() => {
  const bubble = document.getElementById('bubble');
  bubble.hidden = true;
  window.PetFit.schedule();
}
"""

POINTER = r"""
([kind, dx, dy]) => {
  const fig = document.getElementById('figure');
  if (kind === 'pointerdown') {
    const r = fig.getBoundingClientRect();
    // 40% across, 50% down is inside the synthetic opaque body (the centre is its hole).
    const cx = r.left + r.width * 0.4;
    const cy = r.top + r.height * 0.5;
    window.__ptr = { cx, cy, sx: window.screenX + cx, sy: window.screenY + cy };
  }
  const o = window.__ptr;
  const target = kind === 'pointerup' ? window : fig;
  target.dispatchEvent(new PointerEvent(kind, {
    bubbles: true, cancelable: true, composed: true,
    pointerId: 7, pointerType: 'mouse', isPrimary: true, button: 0,
    buttons: kind === 'pointerup' ? 0 : 1,
    clientX: o.cx + dx, clientY: o.cy + dy,
    screenX: o.sx + dx, screenY: o.sy + dy,
  }));
}
"""

MEASURE = r"""
() => {
  const q = (id) => document.getElementById(id);
  const rect = (el) => {
    if (!el || el.hidden) return null;
    const b = el.getBoundingClientRect();
    return {
      x: +b.x.toFixed(2), y: +b.y.toFixed(2), w: +b.width.toFixed(2), h: +b.height.toFixed(2),
      right: +b.right.toFixed(2), bottom: +b.bottom.toFixed(2),
    };
  };
  const bubble = q('bubble'), fig = q('figure'), stage = q('stage'), book = q('book');
  const idle = window.ModelHit.bounds('idle');
  const os = window.__os;
  const m = {
    inner: [innerWidth, innerHeight],
    os: { x: os.x, y: os.y, w: os.w, h: os.h },
    resizes: os.resizes.length,
    bubble: rect(bubble), fig: rect(fig), book: rect(book),
    cards: document.querySelectorAll('#bubble .fit-card').length,
    bubbleScroll: bubble.hidden ? null :
      [bubble.scrollWidth, bubble.clientWidth, bubble.scrollHeight, bubble.clientHeight],
    below: stage.classList.contains('pet-below'),
    fit: window.PetFit && window.PetFit.enabled,
    idle: idle ? { x: idle.x, y: idle.y, w: idle.width, h: idle.height } : null,
    bookHidden: book.hidden,
  };
  m.modelScreen = m.idle ? { x: +((m.os.x + m.idle.x).toFixed(2)), y: +((m.os.y + m.idle.y).toFixed(2)), w: m.idle.w, h: m.idle.h } : null;
  if (m.bubble) {
    m.bubbleScreen = {
      x: +(m.os.x + m.bubble.x).toFixed(2), y: +(m.os.y + m.bubble.y).toFixed(2),
      w: m.bubble.w, h: m.bubble.h,
    };
  }
  return m;
}
"""


def pump(page, ms):
    """Mirror every granted window size into the real viewport, as the OS would."""
    end = time.monotonic() + ms / 1000
    while time.monotonic() < end:
        pending = page.evaluate("__os.pending")
        if pending:
            page.evaluate("__os.pending = null")
            page.set_viewport_size({"width": int(pending[0]), "height": int(pending[1])})
            page.wait_for_timeout(20)
        else:
            page.wait_for_timeout(10)


def settle(page, quiet=0.45, timeout=6.0):
    """Pump viewport grants until the window, pan and bubble geometry stay still."""
    last = None
    since = None
    start = time.monotonic()
    while time.monotonic() - start < timeout:
        pump(page, 0.05)
        m = page.evaluate(MEASURE)
        sig = json.dumps(
            {k: m[k] for k in ("inner", "os", "bubble", "book", "cards", "below", "idle", "resizes")},
            sort_keys=True,
        )
        now = time.monotonic()
        if sig == last:
            if now - since >= quiet and page.evaluate("__os.pending") is None:
                return m
        else:
            last = sig
            since = now
    raise AssertionError("geometry kept changing; last=%s" % sig)


def after_transition(page, count, label, settle_ms=100):
    """Change the visible cards, wait for the CSS height transition to end, then measure.

    The window has to fit the finished stack right away; waiting for a later 450ms poll (or the
    300ms resize watchdog) would leave the card edge clipped on screen in the meantime.
    """
    page.evaluate(
        """() => {
          window.__te = false;
          const stack = document.querySelector('#bubble .fit-stack');
          const done = (event) => {
            if (event.propertyName !== 'height') return;
            window.__te = true;
            stack.removeEventListener('transitionend', done);
          };
          stack.addEventListener('transitionend', done);
        }"""
    )
    page.evaluate(SET_STACK, [count, False])
    deadline = time.monotonic() + 2.0
    while not page.evaluate("window.__te") and time.monotonic() < deadline:
        pump(page, 0.02)
    check(page.evaluate("window.__te"), f"{label}: stack height transition never ended")
    pump(page, settle_ms)
    return page.evaluate(MEASURE)


def open_page(browser, x, y):
    page = browser.new_page(
        viewport={"width": INITIAL[0], "height": INITIAL[1]},
        device_scale_factor=1,
        locale="zh-CN",
        reduced_motion="no-preference",
    )
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    cfg = {"screens": [WORK], "x": x, "y": y, "w": INITIAL[0], "h": INITIAL[1]}
    page.add_init_script("window.__osConfig = %s;" % json.dumps(cfg))
    page.add_init_script(FIXTURE)
    page.goto(URL)
    page.wait_for_timeout(60)
    settle(page)
    # Freeze host polling and cosmetic animation: from now on only the test (like the card UI)
    # and PetFit's own geometry events may change the page.
    page.evaluate(
        "window.__invoke = async (c, p) => c === 'pet.state' ? new Promise(() => {}) : "
        "(c === 'pet.attach' ? {openBook:false, openRequest:0} : true)"
    )
    page.evaluate("() => { try { clearInterval(anim); clearInterval(motionTimer); } catch {} }")
    page.add_style_tag(content=STACK_CSS)
    return page, errors


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)


def inside(inner, outer, tol=CONTAIN):
    return (
        inner["x"] >= outer["x"] - tol
        and inner["y"] >= outer["y"] - tol
        and inner["x"] + inner["w"] <= outer["x"] + outer["w"] + tol
        and inner["y"] + inner["h"] <= outer["y"] + outer["h"] + tol
    )


def no_clip(m, label):
    b = m["bubble"]
    check(b is not None, f"{label}: stack bubble is not visible")
    iw, ih = m["inner"]
    check(
        b["x"] >= -CONTAIN and b["y"] >= -CONTAIN and b["right"] <= iw + CONTAIN and b["bottom"] <= ih + CONTAIN,
        f"{label}: bubble clipped by window: bubble={b} inner={m['inner']}",
    )
    sw, cw, sh, ch = m["bubbleScroll"]
    check(sw <= cw + 0.05 and sh <= ch + 0.05, f"{label}: bubble content clipped/scrolls: {m['bubbleScroll']}")
    scr = m["bubbleScreen"]
    check(
        scr["x"] >= WORK["left"] - CONTAIN
        and scr["y"] >= WORK["top"] - CONTAIN
        and scr["x"] + scr["w"] <= WORK["left"] + WORK["width"] + CONTAIN
        and scr["y"] + scr["h"] <= WORK["top"] + WORK["height"] + CONTAIN,
        f"{label}: bubble leaves work area: {scr}",
    )
    # The crop box hugs the measured envelope plus 8px SLACK on every side.
    mod = m["modelScreen"]
    if m["below"]:
        union_h = (scr["y"] + scr["h"]) - mod["y"]
    else:
        union_h = (mod["y"] + mod["h"]) - scr["y"]
    want_h = union_h + 2 * SLACK
    check(
        abs(ih - want_h) <= ROUND + 1.5,
        f"{label}: window height {ih} does not hug stack+pet ({want_h:.1f}): bubble={scr} model={mod}",
    )
    check(abs(iw - (STACK_W + 2 * SLACK)) <= ROUND, f"{label}: window width {iw} is not {STACK_W + 2 * SLACK}")
    check(m["fit"] is True, f"{label}: PetFit disabled itself")


def same_model(m, base, label, tol=1.5):
    mod, ref = m["modelScreen"], base["modelScreen"]
    check(
        abs(mod["x"] - ref["x"]) <= tol and abs(mod["y"] - ref["y"]) <= tol,
        f"{label}: pet moved from {ref} to {mod}",
    )
    check(
        abs(mod["w"] - (base["idle"]["w"] if base["idle"] else mod["w"])) <= 1
        and abs(mod["h"] - (base["idle"]["h"] if base["idle"] else mod["h"])) <= 1,
        f"{label}: pet resized from {base['idle']} to {mod}",
    )


def scenario_center(browser):
    page, errors = open_page(browser, 880, 560)
    try:
        idle = settle(page)
        check(idle["inner"][0] <= INITIAL[0] and idle["inner"][1] <= INITIAL[1],
              f"idle window {idle['inner']} exceeds the 150x176 start")
        base = idle
        page.evaluate(SET_STACK, [1, True])
        m = settle(page)
        check(abs(m["bubble"]["w"] - STACK_W) < 0.5, f"container width {m['bubble']['w']} != 350")
        check(m["cards"] == 1 and abs(m["bubble"]["h"] - 74) < 0.6, f"1-card bubble {m['bubble']}")
        no_clip(m, "1 card")
        same_model(m, base, "1 card")

        # 1 -> 3 cards: the stack animates 56px -> 112px over 180ms. UI calls schedule() once;
        # once that animation has ended the window must already hold the final height, not a
        # stale intermediate that is only repaired by a later poll or timer.
        before = m["resizes"]
        m = after_transition(page, 3, "3 cards")
        check(m["cards"] == 3 and abs(m["bubble"]["h"] - 130) < 0.6, f"3-card bubble {m['bubble']}")
        no_clip(m, "3 cards after transition")
        same_model(m, base, "3 cards after transition")
        check(m["resizes"] - before <= 2, f"3 cards caused {m['resizes'] - before} native resizes")
        m = settle(page)
        no_clip(m, "3 cards settled")

        # 3 -> 1 card: the window must retract to the smaller bubble straight away.
        m = after_transition(page, 1, "1 card shrink")
        check(abs(m["bubble"]["h"] - 74) < 0.6, f"shrunk bubble {m['bubble']}")
        no_clip(m, "1 card after shrink")
        same_model(m, base, "1 card after shrink")
        m = settle(page)
        no_clip(m, "1 card shrink settled")

        # Hide the stack: back to the idle crop box and the original pet place.
        page.evaluate(HIDE_STACK)
        m = settle(page)
        check(m["bubble"] is None, "hidden stack still visible")
        check(m["inner"] == idle["inner"], f"window did not retract: {m['inner']} vs {idle['inner']}")
        same_model(m, base, "hidden stack")

        # No re-measure loop: repeat schedule() with no geometry change.
        before = m["resizes"]
        for _ in range(12):
            page.evaluate("window.PetFit.schedule()")
            pump(page, 0.04)
        m = settle(page)
        check(m["resizes"] == before, f"repeated schedule() caused {m['resizes'] - before} resizes")
        check(m["inner"] == idle["inner"], "idle geometry drifted after repeated schedule()")
        check(not errors, f"page errors: {errors}")
    finally:
        page.close()


def scenario_top_edge(browser):
    page, errors = open_page(browser, 880, 560)
    try:
        settle(page)
        page.evaluate("() => { PetFit.beginDrag(); PetFit.dragTo(880, 0); PetFit.endDrag(); }")
        top = settle(page)
        check(top["os"]["y"] == 0 or top["modelScreen"]["y"] < 60, f"pet did not dock at top: {top['os']} {top['modelScreen']}")
        base = top
        page.evaluate(SET_STACK, [3, True])
        m = settle(page)
        check(m["below"] is True, "stack at the top edge did not flip below the pet")
        check(m["bubbleScreen"]["y"] >= m["modelScreen"]["y"] + m["modelScreen"]["h"] - 1,
              f"flipped stack is not below the pet: bubble={m['bubbleScreen']} model={m['modelScreen']}")
        no_clip(m, "top-edge flip")
        same_model(m, base, "top-edge flip")
        page.evaluate(HIDE_STACK)
        m = settle(page)
        check(m["below"] is False, "mode did not return above after hiding the stack")
        check(m["inner"] == top["inner"], f"top-edge window did not retract: {m['inner']} vs {top['inner']}")
        same_model(m, base, "top-edge hidden")
        check(not errors, f"page errors: {errors}")
    finally:
        page.close()


def scenario_edge(browser, edge, x, target_x):
    page, errors = open_page(browser, x, 500)
    try:
        settle(page)
        page.evaluate("([x]) => { PetFit.beginDrag(); PetFit.dragTo(x, 500); PetFit.endDrag(); }", [target_x])
        base = settle(page)
        page.evaluate(SET_STACK, [3, True])
        m = settle(page)
        no_clip(m, f"{edge} edge")
        check(abs(m["bubble"]["w"] - STACK_W) < 0.5, f"{edge}: stack changed width {m['bubble']['w']}")
        page.evaluate(HIDE_STACK)
        m = settle(page)
        check(m["bubble"] is None, f"{edge}: stack did not hide")
        check(m["inner"] == base["inner"], f"{edge}: window did not retract: {m['inner']} vs {base['inner']}")
        same_model(m, base, f"{edge} hidden")
        check(not errors, f"page errors: {errors}")
    finally:
        page.close()


def scenario_book(browser):
    page, errors = open_page(browser, 880, 560)
    try:
        idle = settle(page)
        page.evaluate("document.getElementById('figure').click()")
        m = settle(page)
        check(m["bookHidden"] is False and m["book"] is not None, "book did not open")
        check(m["inner"] == list(BOOK), f"book window {m['inner']} != 285x380")
        check(inside(m["book"], {"x": 0, "y": 0, "w": m["inner"][0], "h": m["inner"][1]}), f"book clipped: {m['book']}")
        page.evaluate("document.getElementById('close').click()")
        m = settle(page)
        check(m["bookHidden"] is True, "book did not close")
        check(m["inner"] == idle["inner"], f"book close did not retract: {m['inner']} vs {idle['inner']}")
        same_model(m, idle, "book closed")

        # Book still owns the 285x380 window when a session stack is also present.
        page.evaluate(SET_STACK, [3, True])
        expanded = settle(page)
        no_clip(expanded, "stack before book")
        page.evaluate("document.getElementById('figure').click()")
        m = settle(page)
        check(m["bookHidden"] is False and m["inner"] == list(BOOK), f"book with stack: {m['inner']}")
        page.evaluate("document.getElementById('close').click()")
        m = settle(page)
        check(m["bookHidden"] is True, "book with stack did not close")
        no_clip(m, "stack after book close")
        same_model(m, idle, "stack after book close")
        check(not errors, f"page errors: {errors}")
    finally:
        page.close()


def scenario_drag(browser):
    page, errors = open_page(browser, 880, 560)
    try:
        idle = settle(page)
        page.evaluate(SET_STACK, [3, True])
        before = settle(page)
        no_clip(before, "drag start")
        dx, dy = 48, 32
        page.evaluate(POINTER, ["pointerdown", 0, 0])
        for step in (0.25, 0.5, 0.75, 1.0):
            page.evaluate(POINTER, ["pointermove", dx * step, dy * step])
            pump(page, 0.03)
        page.evaluate(POINTER, ["pointerup", dx, dy])
        after = settle(page)
        moved_x = after["os"]["x"] - before["os"]["x"]
        moved_y = after["os"]["y"] - before["os"]["y"]
        check(abs(moved_x - dx) <= ROUND and abs(moved_y - dy) <= ROUND,
              f"drag moved window ({moved_x},{moved_y}) instead of ({dx},{dy})")
        check(abs((after["modelScreen"]["x"] - before["modelScreen"]["x"]) - moved_x) <= ROUND
              and abs((after["modelScreen"]["y"] - before["modelScreen"]["y"]) - moved_y) <= ROUND,
              f"pet did not follow the window: {before['modelScreen']} -> {after['modelScreen']}")
        no_clip(after, "after drag")
        check(after["cards"] == 3, f"drag changed cards: {after['cards']}")
        same_model(after, {"modelScreen": after["modelScreen"], "idle": before["idle"]}, "drag size")
        check(abs(after["modelScreen"]["w"] - idle["idle"]["w"]) <= 1
              and abs(after["modelScreen"]["h"] - idle["idle"]["h"]) <= 1, "drag resized the pet")
        check(after["resizes"] == before["resizes"], "drag with an open stack triggered a native resize")
        check(not errors, f"page errors: {errors}")
    finally:
        page.close()


def main():
    scenarios = [
        ("center: open, transition, shrink, hide, no loop", scenario_center),
        ("top edge: flip below, preserve pet, retract", scenario_top_edge),
        ("left edge: keep 350px stack inside", lambda b: scenario_edge(b, "left", 0, 0)),
        ("right edge: keep 350px stack inside", lambda b: scenario_edge(b, "right", 1770, 1920)),
        ("book: 285x380 kept before/after stack", scenario_book),
        ("drag: pet and open stack follow, no resize", scenario_drag),
    ]
    failures = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=CHROME)
        try:
            for name, fn in scenarios:
                try:
                    fn(browser)
                    print("PASS", name)
                except AssertionError as exc:
                    failures.append((name, str(exc)))
                    print("FAIL", name)
                    print("    ", exc)
        finally:
            browser.close()
    if failures:
        print("\n%d scenario(s) failed" % len(failures))
        raise SystemExit(1)
    print("\nall %d scenarios passed" % len(scenarios))


if __name__ == "__main__":
    main()
