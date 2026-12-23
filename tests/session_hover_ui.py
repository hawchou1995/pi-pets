"""Real-mouse hover stability acceptance for the session status strip (session cards + strip).

    CHROME_PATH=<chrome> python tests/session_hover_ui.py

Two fixtures are reused as-is from the existing suite:

  * tests/session_cards_ui.py INIT: the real renderer in a classic 400x380 page with a synthetic
    sessionCards feed (no PetFit).  Used for hover-to-front geometry / front stability.
  * tests/session_fit_ui.py FIXTURE: the fake native desktop (Electron UA, resizeTo/moveTo
    mirrored into the real viewport) plus a sessionCards feed injected on top.  PetFit is live
    here, so a hover that schedules a re-fit is observable.

What "hover jitter" means here, measured with real mouse moves and per-frame samples:

  1. Hovering a card band must not move any card / .sc-stack / #bubble box, and a stationary
     pointer in an overlap region must keep the same front card frame after frame.
  2. Hovering a session card must not schedule a PetFit re-layout.  The old renderer lets the
     opacity transitionend of .sc-actions / .sc-close (110-120ms hover fades inside #bubble)
     bubble up to widget-fit.js's #bubble "transitionend" listener, which calls schedule() -> fit()
     on every hover in and out.  In the PetFit fixture that re-fit ran 12 extra measurements per
     hover (baseline), while native move/resize counts stayed at 0: the fixture is a simulation
     and did not detect a real window displacement.  ModelHit.bounds() is the fitter's measurement
     entry point, so counting it tells us whether a hover caused a re-layout (old: 12, fixed: 0).
  3. Hovering the bottom hover strip (#petDock -> #bar) under PetFit must not move/resize the
     window or the pan, the strip must settle to 88x26 and stay inside the window.
  4. A real card-count change (3 -> 1) must still re-fit (guard that the fix does not silence
     layout-driven fits).
"""
import json
import time

from playwright.sync_api import sync_playwright

import session_cards_ui as cards_ui
import session_fit_ui as fit_ui

URL = cards_ui.URL
CARD = cards_ui.CARD
TOL = 0.6


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)


# ---- per-frame sampler (real rAF inside the page) ---------------------------------------------
FRAME = r"""
([px, py, n]) => new Promise((resolve) => {
  const out = [];
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect();
    return [+b.x.toFixed(2), +b.y.toFixed(2), +b.width.toFixed(2), +b.height.toFixed(2)]; };
  const grab = () => {
    const cards = [...document.querySelectorAll('#bubble .session-card')];
    const frontEl = document.querySelector('#bubble .session-card[data-front="true"]');
    const hit = px === null ? null : document.elementFromPoint(px, py);
    const underEl = hit && hit.closest ? hit.closest('.session-card') : null;
    const html = getComputedStyle(document.documentElement);
    out.push({
      bubble: r(document.getElementById('bubble')),
      stack: r(document.querySelector('#bubble .sc-stack')),
      cards: cards.map(c => [c.dataset.sessionId, c.dataset.front === 'true', c.dataset.band, ...(r(c) || [])]),
      front: frontEl ? frontEl.dataset.sessionId : '',
      under: underEl ? underEl.dataset.sessionId : null,
      underFront: underEl ? underEl.dataset.front === 'true' : null,
      bar: r(document.getElementById('bar')),
      dock: r(document.getElementById('petDock')),
      stage: r(document.getElementById('stage')),
      pan: html.getPropertyValue('--pet-fit-dx').trim() + ',' + html.getPropertyValue('--pet-fit-dy').trim(),
      inner: [innerWidth, innerHeight],
      os: window.__os ? [window.__os.x, window.__os.y, window.__os.w, window.__os.h,
                         window.__os.moves.length, window.__os.resizes.length] : null,
    });
    if (out.length >= n) resolve(out); else requestAnimationFrame(grab);
  };
  requestAnimationFrame(grab);
})
"""

GEOMETRY = r"""
() => {
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect();
    return [+b.x.toFixed(2), +b.y.toFixed(2), +b.width.toFixed(2), +b.height.toFixed(2)]; };
  return {
    bubble: r(document.getElementById('bubble')),
    stack: r(document.querySelector('#bubble .sc-stack')),
    cards: [...document.querySelectorAll('#bubble .session-card')].map(c => [c.dataset.sessionId, ...(r(c) || [])]),
    bar: r(document.getElementById('bar')),
    dock: r(document.getElementById('petDock')),
    inner: [innerWidth, innerHeight],
  };
}
"""

SIG = r"""
() => {
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect();
    return [+b.x.toFixed(1), +b.y.toFixed(1), +b.width.toFixed(1), +b.height.toFixed(1)]; };
  const os = window.__os || {};
  return {
    inner: [innerWidth, innerHeight],
    os: [os.x, os.y, os.w, os.h],
    bubble: r(document.getElementById('bubble')),
    stack: r(document.querySelector('#bubble .sc-stack')),
    bar: r(document.getElementById('bar')),
    dock: r(document.getElementById('petDock')),
    cards: [...document.querySelectorAll('#bubble .session-card')].map(c => [c.dataset.sessionId, ...(r(c) || [])]),
    n: document.querySelectorAll('#bubble .session-card').length,
    enter: document.querySelectorAll('#bubble .session-card.sc-enter').length,
  };
}
"""


def rect_diff(a, b):
    return max(abs(x - y) for x, y in zip(a, b))


def same_rect(a, b, tol=TOL):
    if a is None or b is None:
        return a is b
    return rect_diff(a, b) <= tol


def assert_frames_stable(frames, label):
    first = frames[0]
    for i, f in enumerate(frames[1:], 1):
        check(f["front"] == first["front"], f"{label}: front card changed at frame {i}: {first['front']} -> {f['front']}")
        check(same_rect(f["bubble"], first["bubble"]), f"{label}: #bubble moved at frame {i}: {first['bubble']} -> {f['bubble']}")
        check(same_rect(f["stack"], first["stack"]), f"{label}: .sc-stack moved at frame {i}: {first['stack']} -> {f['stack']}")
        check(len(f["cards"]) == len(first["cards"]), f"{label}: card count changed at frame {i}")
        for c0, c1 in zip(first["cards"], f["cards"]):
            check(c0[0] == c1[0] and c0[1] == c1[1] and c0[2] == c1[2],
                  f"{label}: card {c0[0]} front/band flickered at frame {i}: {c0} -> {c1}")
            check(same_rect(c0[3:], c1[3:]), f"{label}: card {c0[0]} rect moved at frame {i}: {c0[3:]} -> {c1[3:]}")
        check(f["bar"] == first["bar"] and f["dock"] == first["dock"],
              f"{label}: strip moved at frame {i}: bar {first['bar']}->{f['bar']} dock {first['dock']}->{f['dock']}")
        check(f["pan"] == first["pan"] and f["inner"] == first["inner"] and f["os"] == first["os"],
              f"{label}: window/pan changed at frame {i}: pan {first['pan']}->{f['pan']} inner {first['inner']}->{f['inner']} os {first['os']}->{f['os']}")
    if first["under"] is not None:
        for i, f in enumerate(frames):
            check(f["under"] == f["front"] and f["underFront"] is True,
                  f"{label}: element under the stationary pointer is not the front card at frame {i}: under={f['under']} front={f['front']}")


def real_move(page, x, y):
    """Move in small real increments so pointerover/transition work like a hand-driven mouse."""
    start = page.evaluate("() => window.__hoverPos || [2, 2]")
    steps = 6
    for i in range(1, steps + 1):
        page.mouse.move(start[0] + (x - start[0]) * i / steps, start[1] + (y - start[1]) * i / steps)
        page.wait_for_timeout(12)
    page.mouse.move(x, y)
    page.evaluate("([x, y]) => { window.__hoverPos = [x, y]; }", [x, y])


def park_mouse(page):
    page.mouse.move(2, 2)
    page.evaluate("() => { window.__hoverPos = [2, 2]; }")


# ---- scenario A: classic page (no PetFit) ------------------------------------------------------
def scenario_cards_hover(browser):
    bad = []
    context = browser.new_context(viewport={"width": 400, "height": 380}, locale="zh-CN", device_scale_factor=1)
    page = context.new_page()
    page.on("pageerror", lambda e: bad.append(str(e)))
    page.add_init_script(cards_ui.INIT)
    page.goto(URL, wait_until="load")
    cards_ui.wait_cards(page, 3)
    page.mouse.move(2, 2)
    page.evaluate("() => { document.activeElement && document.activeElement.blur(); }")
    page.wait_for_timeout(200)

    base = page.evaluate(GEOMETRY)
    card_done = page.locator(CARD % "s-done").bounding_box()
    card_run = page.locator(CARD % "s-run").bounding_box()
    check(card_done and card_run, "three cards must be laid out")
    x = card_done["x"] + 150

    # 1. hover the exposed lower band of the covered card (s-done): it must come to front and
    #    nothing may move while the pointer stays there.
    y_band = card_done["y"] + 42
    real_move(page, x, y_band)
    page.wait_for_timeout(320)
    frames = page.evaluate(FRAME, [x, y_band, 20])
    check(len(frames) == 20, "frame sampler returned too few frames")
    assert_frames_stable(frames, "hover covered band")
    check(frames[0]["front"] == "s-done", "hovered card must be the front card: " + str(frames[0]["front"]))
    check(frames[0]["under"] == "s-done" and frames[0]["underFront"], "pointer must stay on the front card")
    for c0, c1 in zip(base["cards"], frames[0]["cards"]):
        check(same_rect(c0[1:], c1[3:]), f"hover moved card {c0[0]}: {c0[1:]} -> {c1[3:]}")
    check(same_rect(base["bubble"], frames[0]["bubble"]) and same_rect(base["stack"], frames[0]["stack"]),
          f"hover moved the stack container: bubble {base['bubble']}->{frames[0]['bubble']} stack {base['stack']}->{frames[0]['stack']}")

    # 2. stationary pointer in the overlap region of s-run (top) and s-done: s-done is front and
    #    covers the overlap, so the front must stay s-done frame after frame.
    y_overlap = card_run["y"] + 42
    check(card_run["y"] + 28 < y_overlap < card_run["y"] + 56, "overlap point must be inside s-run")
    check(card_done["y"] < y_overlap < card_done["y"] + 56, "overlap point must also be inside s-done")
    real_move(page, x, y_overlap)
    page.wait_for_timeout(320)
    frames = page.evaluate(FRAME, [x, y_overlap, 20])
    assert_frames_stable(frames, "stationary pointer in overlap")
    check(frames[0]["front"] == "s-done" and all(f["front"] == "s-done" for f in frames),
          "overlap front must stay stable: " + str([f["front"] for f in frames]))

    # 3. the same overlap point when s-run is front (pointer above the overlap, then down to the
    #    boundary inside the overlap but still on the front card) must keep s-run front.
    real_move(page, x, card_run["y"] + 8)
    page.wait_for_timeout(260)
    check(page.evaluate("() => document.querySelector('.session-card[data-front=\"true\"]').dataset.sessionId") == "s-run",
          "top card must return to front at its exposed top strip")
    real_move(page, x, card_run["y"] + 50)
    page.wait_for_timeout(60)
    frames = page.evaluate(FRAME, [x, card_run["y"] + 50, 20])
    assert_frames_stable(frames, "pointer back into overlap")
    for c0, c1 in zip(base["cards"], frames[0]["cards"]):
        check(same_rect(c0[1:], c1[3:]), f"hover moved card {c0[0]}: {c0[1:]} -> {c1[3:]}")

    # 4. leaving the stack returns the default front without moving anything.
    park_mouse(page)
    page.wait_for_timeout(320)
    left = page.evaluate(GEOMETRY)
    for c0, c1 in zip(base["cards"], left["cards"]):
        check(same_rect(c0[1:], c1[1:]), f"leaving the stack moved card {c0[0]}: {c0[1:]} -> {c1[1:]}")
    check(same_rect(base["bubble"], left["bubble"]) and same_rect(base["stack"], left["stack"]), "leaving the stack moved the container")

    # 5. hover the front card and the reply/close controls: the fades must not move anything.
    box = page.locator(CARD % "s-run").bounding_box()
    real_move(page, box["x"] + 150, box["y"] + 28)
    page.wait_for_timeout(220)
    a = page.evaluate(GEOMETRY)
    act = page.locator(CARD % "s-run").evaluate("""el => {
      const c = el.querySelector('[data-action="dismiss"]'), r = el.querySelector('[data-action="reply"]');
      return {close: c ? getComputedStyle(c).opacity : null, reply: r ? getComputedStyle(r).opacity : null};
    }""")
    check(act["close"] == "1" and act["reply"] == "1", "hover must reveal close/reply controls: " + str(act))
    for c0, c1 in zip(base["cards"], a["cards"]):
        check(same_rect(c0[1:], c1[1:]), f"hover controls moved card {c0[0]}: {c0[1:]} -> {c1[1:]}")
    check(same_rect(base["bubble"], a["bubble"]) and same_rect(base["stack"], a["stack"]), "hover controls moved the container")

    check(not bad, "page errors: " + str(bad))
    page.close()
    context.close()


# ---- scenario B: PetFit native-window fixture + real session cards -----------------------------
FEED_INIT = r"""
(() => {
  const make = () => [
    {sessionId:'s-run', turnId:'t-run', title:'分析拓普今日可能走势', state:'running', text:'正在读取行情与资金流，请稍候', textEn:'Reading quotes', at:300},
    {sessionId:'s-done', turnId:'t-done', title:'设计物品标记图标', state:'idle', kind:'completed', text:'已重新设计 43 张像素图标并同步到模组', textEn:'Redesigned 43 icons', at:200},
    {sessionId:'s-fail', turnId:'t-fail', title:'季度对账复盘', state:'failed', kind:'failed', text:'核对失败：缺少 3 月凭证', textEn:'Failed', at:100},
  ];
  window.__feed = { cards: make(), pause: false };
  window.__actions = { open: true, reply: true, stop: true };
  const orig = window.__invoke;
  window.__invoke = async (channel, payload) => {
    if (channel === 'app.getAppearance') return { locale: 'zh-CN' };
    if (channel === 'pet.attach') {
      return { openBook: false, openRequest: 0, sessionCards: window.__feed.cards.slice(), sessionActions: window.__actions };
    }
    if (channel === 'pet.state') {
      if (window.__feed.pause) await new Promise(resolve => { window.__feed.resume = resolve; });
      return Object.assign({}, window.sample, {
        bubbles: true,
        sessionCards: window.__feed.cards.slice(),
        sessionActions: window.__actions,
      });
    }
    return orig(channel, payload);
  };
})();
"""


def settle_fit(page, quiet=0.45, timeout=9.0):
    last = None
    since = None
    start = time.monotonic()
    while time.monotonic() - start < timeout:
        fit_ui.pump(page, 50)
        m = page.evaluate(SIG)
        sig = json.dumps(m, sort_keys=True)
        now = time.monotonic()
        if sig == last:
            if now - since >= quiet and page.evaluate("__os.pending") is None:
                return m
        else:
            last = sig
            since = now
    raise AssertionError("fit layout never settled; last=%s" % (last,))


def counters(page):
    return page.evaluate("""() => ({
      bounds: window.__bounds || 0,
      resizes: __os.resizes.length,
      moves: __os.moves.length,
      pan: getComputedStyle(document.documentElement).getPropertyValue('--pet-fit-dx') + ',' +
           getComputedStyle(document.documentElement).getPropertyValue('--pet-fit-dy'),
    })""")


def scenario_fit_hover(browser):
    bad = []
    page = browser.new_page(
        viewport={"width": fit_ui.INITIAL[0], "height": fit_ui.INITIAL[1]},
        device_scale_factor=1,
        locale="zh-CN",
        reduced_motion="no-preference",
    )
    page.on("pageerror", lambda e: bad.append(str(e)))
    cfg = {"screens": [fit_ui.WORK], "x": 880, "y": 560, "w": fit_ui.INITIAL[0], "h": fit_ui.INITIAL[1]}
    page.add_init_script("window.__osConfig = %s;" % json.dumps(cfg))
    page.add_init_script(fit_ui.FIXTURE)
    page.add_init_script(FEED_INIT)
    page.goto(URL)
    page.wait_for_timeout(80)
    deadline = time.monotonic() + 8.0
    while time.monotonic() < deadline:
        fit_ui.pump(page, 50)
        if page.evaluate("() => document.querySelectorAll('#bubble .session-card').length") == 3:
            break
    settle_fit(page)
    check(page.evaluate("() => window.PetFit && window.PetFit.enabled === true"), "PetFit must be enabled in this fixture")
    check(page.evaluate("() => document.querySelectorAll('#bubble .session-card').length") == 3, "three session cards must be rendered")
    check(page.evaluate("() => document.querySelectorAll('#bubble .session-card.sc-enter').length") == 0, "card entrance animation must have finished")

    # Freeze the host poll and cosmetic pet timers: from now on only the mouse may change the page.
    page.evaluate("""() => {
      window.__feed.pause = true;
      try { clearInterval(anim); clearInterval(motionTimer); } catch (e) {}
    }""")
    fit_ui.pump(page, 400)

    # Count every PetFit measurement (maskBox -> ModelHit.bounds is fit()'s own entry point).
    page.evaluate("""() => {
      window.__bounds = 0;
      const original = window.ModelHit.bounds;
      window.ModelHit.bounds = function (kind) { window.__bounds += 1; return original.call(window.ModelHit, kind); };
    }""")
    fit_ui.pump(page, 500)
    c = counters(page)
    check(c["bounds"] == 0, "idle page must not re-fit on its own: " + str(c))

    # ---- 1. hover a covered card's exposed band with real mouse moves --------------------------
    page.mouse.move(2, 2)
    fit_ui.pump(page, 200)
    box = page.locator(CARD % "s-done").bounding_box()
    check(box, "s-done card must be laid out")
    hx, hy = box["x"] + 150, box["y"] + 42
    before = counters(page)
    real_move(page, hx, hy)
    fit_ui.pump(page, 750)   # 110-120ms fades + 16ms schedule + fit/settle
    after = counters(page)
    print("Hover measurements:", after["bounds"] - before["bounds"], "moves:", after["moves"] - before["moves"], "resizes:", after["resizes"] - before["resizes"] )
    check(after["bounds"] - before["bounds"] == 0,
          "hovering a session card must not schedule a PetFit re-fit: ModelHit.bounds was called %d time(s) "
          "by the hover (bubbled opacity transitionend of .sc-actions/.sc-close reached #bubble's fit listener)"
          % (after["bounds"] - before["bounds"]))
    check(after["resizes"] == before["resizes"] and after["moves"] == before["moves"],
          f"hovering a card called native move/resize: {before} -> {after}")
    check(after["pan"] == before["pan"], f"hovering a card changed the stage pan: {before['pan']} -> {after['pan']}")

    # stationary pointer on the front card: 20 consecutive frames identical, pointer on front card.
    fit_ui.pump(page, 100)
    frames = page.evaluate(FRAME, [hx, hy, 20])
    assert_frames_stable(frames, "fit: hovered card")
    check(frames[0]["front"] == "s-done" and frames[0]["under"] == "s-done", "hovered card must be front under the pointer")

    # leaving the card must not re-fit either.
    before = counters(page)
    park_mouse(page)
    fit_ui.pump(page, 750)
    after = counters(page)
    check(after["bounds"] - before["bounds"] == 0,
          "leaving a session card scheduled a PetFit re-fit: ModelHit.bounds +%d" % (after["bounds"] - before["bounds"]))
    check(after["resizes"] == before["resizes"] and after["moves"] == before["moves"],
          f"leaving a card called native move/resize: {before} -> {after}")

    # ---- 2. hover the bottom session status strip (#petDock -> #bar) ---------------------------
    dock = page.locator("#petDock").bounding_box()
    check(dock, "petDock must exist")
    sx, sy = dock["x"] + dock["width"] / 2, dock["y"] + dock["height"] * 0.72
    before = counters(page)
    real_move(page, sx, sy)
    fit_ui.pump(page, 750)
    after = counters(page)
    strip = page.evaluate("""() => {
      const b = document.getElementById('bar').getBoundingClientRect();
      const d = document.getElementById('petDock').getBoundingClientRect();
      return {bw: b.width, bh: b.height, bx: b.x, by: b.y, br: b.right, bb: b.bottom,
              iw: innerWidth, ih: innerHeight, hover: document.getElementById('petDock').matches(':hover'),
              hasSessions: document.getElementById('bar').classList.contains('has-sessions'),
              resizes: __os.resizes.length, moves: __os.moves.length, pending: __os.pending};
    }""")
    check(strip["hover"], "pointer must be hovering #petDock")
    check(strip["hasSessions"], "session strip must carry .has-sessions with cards")
    check(abs(strip["bw"] - 88) <= 1 and abs(strip["bh"] - 26) <= 1, f"hovered strip must settle to 88x26: {strip}")
    check(strip["bx"] >= -TOL and strip["by"] >= -TOL and strip["br"] <= strip["iw"] + TOL and strip["bb"] <= strip["ih"] + TOL,
          f"hovered strip must stay inside the window: {strip}")
    check(after["bounds"] - before["bounds"] == 0,
          "hovering the status strip scheduled a PetFit re-fit: ModelHit.bounds +%d" % (after["bounds"] - before["bounds"]))
    check(strip["resizes"] == before["resizes"] and strip["moves"] == before["moves"] and strip["pending"] is None,
          f"hovering the status strip moved/resized the native window: {before} -> {strip}")
    check(after["pan"] == before["pan"], f"hovering the status strip changed the pan: {before['pan']} -> {after['pan']}")
    frames = page.evaluate(FRAME, [sx, sy, 20])
    assert_frames_stable(frames, "fit: hovered status strip")

    # leaving the strip collapses it again, still without a fit/move/resize.
    before = counters(page)
    park_mouse(page)
    fit_ui.pump(page, 600)
    after = counters(page)
    collapsed = page.evaluate("() => { const b = document.getElementById('bar').getBoundingClientRect(); return [b.width, b.height, innerWidth, innerHeight]; }")
    check(abs(collapsed[0] - 24) <= 1 and abs(collapsed[1] - 5) <= 1, f"leaving the strip must collapse it to 24x5: {collapsed}")
    check(after["bounds"] - before["bounds"] == 0,
          "leaving the status strip scheduled a PetFit re-fit: ModelHit.bounds +%d" % (after["bounds"] - before["bounds"]))
    check(after["resizes"] == before["resizes"] and after["moves"] == before["moves"], f"leaving the strip called native move/resize: {before} -> {after}")

    # ---- 3. guard: a real card-count change still has to re-fit --------------------------------
    before = counters(page)
    page.evaluate("""() => {
      window.__feed.cards = [window.__feed.cards[0]];
      window.__feed.pause = false;
      window.__feed.resume?.();
    }""")
    deadline = time.monotonic() + 4.0
    while time.monotonic() < deadline:
        fit_ui.pump(page, 50)
        if page.evaluate("() => document.querySelectorAll('#bubble .session-card').length") == 1:
            break
    settle_fit(page)
    after = counters(page)
    check(page.evaluate("() => document.querySelectorAll('#bubble .session-card').length") == 1, "feed with one card must collapse the stack to one card")
    h1 = page.evaluate("() => document.getElementById('bubble').getBoundingClientRect().height")
    check(abs(h1 - 74) <= 0.8, f"one-card bubble height must retract to 74 (fit still follows the stack height transition): {h1}")
    check(after["bounds"] - before["bounds"] > 0, "a real card-count change must still trigger a PetFit measurement")
    w1 = page.evaluate("() => { const b = document.getElementById('bubble').getBoundingClientRect(); return [innerWidth, innerHeight, b.x, b.y, b.right, b.bottom]; }")
    check(w1[2] >= -TOL and w1[3] >= -TOL and w1[4] <= w1[0] + TOL and w1[5] <= w1[1] + TOL,
          f"one-card stack must stay inside the fitted window: {w1}")

    check(not bad, "page errors: " + str(bad))
    page.close()


def main():
    failures = []
    scenarios = [
        ("classic: card hover geometry + front stability", scenario_cards_hover),
        ("native fit: card/strip hover must not re-fit or move the window", scenario_fit_hover),
    ]
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=cards_ui.chrome_path(), headless=True, args=["--force-device-scale-factor=1"])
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
    print("\nPASS: session hover stability acceptance")


if __name__ == "__main__":
    main()
