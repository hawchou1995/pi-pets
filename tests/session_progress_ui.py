"""Real-page acceptance for subagent/todo progress on the session-card status line.

    CHROME_PATH=<chrome> PI_PET_PACKAGE=<package dir> python tests/session_progress_ui.py

The page is the real package/renderer/index.html running behind a synthetic bridge whose
pet.state carries anonymous sessionCards. Everything is local: no network, no host, no real
user data. Exits non-zero on the first failed check.

Covered flow: completed main turn with running subagents loses the green check and shows the
activity icon and the progress status line instead of a stale "turn ended" text; counts update
3 -> 6 -> 0; todo progress keeps 0/N, N/N, clears when total is zero, and absent progress data
keeps the legacy status/icon/title; cards stay isolated from each other; long titles and the
covered 28px band still show both numbers without overlap; hover/focus actions never cover the
numbers; English copy; failure/aborted main turns stay distinguishable; collapse/expand keeps
progress; reply/open/dismiss remain functional.
"""
import os
import shutil
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = Path(os.getenv("PI_PET_PACKAGE") or ROOT / "package").resolve()
URL = (PACKAGE / "renderer" / "index.html").as_uri()
CARD = '.session-card[data-session-id="%s"]'
ZH_PROGRESS = "6 个子代理运行中 · 待办 3/5"


def chrome_path():
    candidates = [os.getenv("CHROME_PATH"), os.getenv("CHROME_BIN")]
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"):
        found = shutil.which(name)
        if found:
            candidates.append(found)
    if os.name == "nt":
        local = os.getenv("LOCALAPPDATA")
        if local:
            candidates.append(str(Path(local) / "Google" / "Chrome" / "Application" / "chrome.exe"))
        for base in (os.getenv("PROGRAMFILES"), os.getenv("PROGRAMFILES(X86)")):
            if base:
                candidates.append(str(Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe"))
    for path in candidates:
        if path and Path(path).is_file():
            return path
    return None


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)


INIT = r"""
(() => {
  const cards = () => [
    {sessionId:'p-alpha', turnId:'pt-alpha', title:'整理季度文档', state:'idle', kind:'completed',
     text:'本轮已结束', textEn:'This turn has ended', at:500,
     runningSubagents:3, todoProgress:{completed:3,total:5}},
    {sessionId:'p-beta', turnId:'pt-beta', title:'生成项目摘要', state:'running',
     text:'正在汇总文件', textEn:'Summarizing files', at:400,
     runningSubagents:0, todoProgress:{completed:0,total:4}},
    {sessionId:'p-gamma', turnId:'pt-gamma', title:'核对归档清单', state:'failed', kind:'failed',
     text:'核对失败：缺少附件', textEn:'Failed: attachment missing', at:300},
  ];
  window.__locale = window.__locale || 'zh-CN';
  window.__mode = 'cards';
  window.__bubbles = true;
  window.__calls = [];
  window.sessionState = { cards: cards(), actions: {open:true, reply:true, stop:true} };
  window.pluginBridge = {
    invoke: async (c, p) => {
      p = p || {};
      window.__calls.push({c, p: JSON.parse(JSON.stringify(p))});
      if (c === 'app.getAppearance') return {locale: window.__locale};
      if (c === 'pet.attach') return {openBook:false, openRequest:0, sessionCards: window.sessionState.cards.slice(), sessionActions: window.sessionState.actions};
      if (c === 'pet.state') {
        const s = {
          size:100, active:'sprout', pets:[{id:'sprout', name:'Moss', revision:'builtin', source:'builtin'}],
          bubbles: window.__bubbles, openRequest:0,
          task: {state:'running', kind:'tool', text:'旧任务正文', at: Date.now()},
          delegation: {running:null, notice:null},
          sessionActions: window.sessionState.actions,
        };
        if (window.__mode !== 'legacy') s.sessionCards = window.sessionState.cards.slice();
        return s;
      }
      if (c === 'pet.dismissSession') {
        window.sessionState.cards = window.sessionState.cards.filter(x => !(x.sessionId === p.sessionId && x.turnId === p.turnId));
        return {ok:true};
      }
      if (c === 'pet.openSession') return {ok:true};
      if (c === 'pet.replySession') return {ok:true};
      if (c === 'pet.stopSession') return {ok:true};
      if (c === 'pet.bubbles') { window.__bubbles = !!p.enabled; return true; }
      if (c === 'ui.revealView' || c === 'ui.closePanel' || c === 'pet.choose' || c === 'pet.size') return true;
      return true;
    },
    on: () => () => {},
  };
  try { Object.defineProperty(window, 'screenX', {configurable:true, get: () => 0}); } catch (e) {}
  try { Object.defineProperty(window, 'screenY', {configurable:true, get: () => 0}); } catch (e) {}
})();
"""


def card(page, sid):
    return page.locator(CARD % sid)


def set_cards(page, cards, actions=None):
    page.evaluate(
        """([cards, actions]) => {
          window.sessionState.cards = cards;
          if (actions) window.sessionState.actions = actions;
        }""",
        [cards, actions],
    )


def wait_cards(page, count=3):
    page.wait_for_function(
        "(n) => document.querySelectorAll('#bubble.session-stack .session-card').length === n",
        arg=count,
        timeout=4000,
    )
    page.wait_for_function(
        "() => [...document.querySelectorAll('.session-card')].every(el => { const cs = getComputedStyle(el); return cs.transform === 'none' && cs.opacity === '1'; })",
        timeout=2000,
    )


def wait_status(page, sid, expected):
    page.wait_for_function(
        """([sid, expected]) => {
          const el = document.querySelector('.session-card[data-session-id="' + sid + '"] .sc-status');
          return !!el && el.textContent === expected;
        }""",
        arg=[sid, expected],
        timeout=4000,
    )


def card_state(page, sid):
    return card(page, sid).evaluate(
        """el => {
          const status = el.querySelector('.sc-status');
          const title = el.querySelector('.sc-title');
          const main = el.querySelector('.sc-main');
          const icon = el.querySelector('.sc-icon');
          const ic = getComputedStyle(icon);
          const cardRect = el.getBoundingClientRect();
          const sRect = status.getBoundingClientRect();
          const tRect = title.getBoundingClientRect();
          const actions = el.querySelector('.sc-actions');
          const aRect = actions ? actions.getBoundingClientRect() : null;
          const close = el.querySelector('[data-action="dismiss"]');
          const cRect = close ? close.getBoundingClientRect() : null;
          const overlap = (a, b) => a && b && a.left < b.right - 0.6 && a.right > b.left + 0.6 && a.top < b.bottom - 0.6 && a.bottom > b.top + 0.6;
          return {
            status: status.textContent,
            statusTone: status.dataset.tone || '',
            statusClipped: status.scrollWidth > status.clientWidth + 0.5,
            statusRect: {l: sRect.left, r: sRect.right, t: sRect.top, b: sRect.bottom},
            title: title.textContent,
            titleClipped: title.scrollWidth > title.clientWidth + 0.5,
            titleRect: {l: tRect.left, r: tRect.right, t: tRect.top, b: tRect.bottom},
            cardRect: {l: cardRect.left, r: cardRect.right, t: cardRect.top, b: cardRect.bottom},
            iconKind: icon.dataset.icon || '', iconBg: ic.backgroundColor, iconDisplay: ic.display,
            iconHasSvg: !!icon.querySelector('svg'),
            stop: el.querySelectorAll('[data-action="stop"]').length,
            reply: el.querySelectorAll('[data-action="reply"]').length,
            front: el.dataset.front === 'true',
            progress: el.dataset.progress || '',
            mainTitle: main.title,
            mainAria: main.getAttribute('aria-label') || '',
            statusInsideCard: sRect.left >= cardRect.left - 0.6 && sRect.right <= cardRect.right + 0.6 &&
                              sRect.top >= cardRect.top - 0.6 && sRect.bottom <= cardRect.bottom + 0.6,
            titleStatusOverlap: overlap(tRect, sRect),
            statusActionsOverlap: overlap(sRect, aRect),
            titleActionsOverlap: overlap(tRect, aRect),
            statusCloseOverlap: overlap(sRect, cRect),
            titleCloseOverlap: overlap(tRect, cRect),
          };
        }"""
    )


def is_green(bg):
    r, g, b = [int(x) for x in bg[4:-1].split(",")[:3]]
    return g > r + 30 and g > b + 30


def is_blue(bg):
    r, g, b = [int(x) for x in bg[4:-1].split(",")[:3]]
    return b > r + 40 and b > g + 30


def is_red(bg):
    r, g, b = [int(x) for x in bg[4:-1].split(",")[:3]]
    return r > g + 40 and r > b + 40


def numbers_visible(state, label):
    check(not state["statusClipped"], f"{label}: progress status is clipped: {state['status']!r}")
    check(state["statusInsideCard"], f"{label}: status leaves the card: {state}")
    check(not state["statusActionsOverlap"] and not state["titleActionsOverlap"], f"{label}: actions cover text: {state}")
    check(not state["statusCloseOverlap"] and not state["titleCloseOverlap"], f"{label}: close covers text: {state}")
    check(not state["titleStatusOverlap"], f"{label}: title overlaps status: {state}")


def run_zh(browser):
    bad = []
    context = browser.new_context(viewport={"width": 400, "height": 380}, locale="zh-CN", device_scale_factor=1)
    page = context.new_page()
    page.on("pageerror", lambda e: bad.append(str(e)))
    page.add_init_script(INIT)
    page.goto(URL, wait_until="load")
    wait_cards(page)
    page.mouse.move(4, 4)
    page.evaluate("document.activeElement && document.activeElement.blur()")
    page.wait_for_timeout(250)

    # ---- 1. completed main turn with 3 subagents + 3/5 todos: no green check, no stale text ----
    wait_status(page, "p-alpha", "3 个子代理运行中 · 待办 3/5")
    a = card_state(page, "p-alpha")
    check(a["front"], "newest card is front: " + str(a))
    check("本轮已结束" not in a["status"], "stale ended text must not remain beside progress: " + a["status"])
    check(a["iconKind"] == "running" and a["iconHasSvg"], "completed turn with running subagents uses the activity icon: " + str(a))
    check(is_blue(a["iconBg"]) and not is_green(a["iconBg"]), "running subagent card must not show the green completed disc: " + a["iconBg"])
    check(a["stop"] == 0, "finished main turn with running subagents must not offer stop: " + str(a))
    check(a["reply"] == 1, "finished main turn still offers reply")
    check("整理季度文档" in a["mainTitle"] and "3 个子代理运行中" in a["mainTitle"] and "待办 3/5" in a["mainTitle"],
          "native title carries full progress semantics: " + a["mainTitle"])
    check(a["mainTitle"] == a["mainAria"], f"title and aria-label must match: {a['mainTitle']} vs {a['mainAria']}")
    numbers_visible(a, "alpha 3 subagents front")

    # hover/focus reveals actions without covering either number.
    card(page, "p-alpha").hover()
    page.wait_for_timeout(220)
    act = card(page, "p-alpha").evaluate("""el => {
      const actions = el.querySelector('.sc-actions'), close = el.querySelector('[data-action="dismiss"]');
      return {op: getComputedStyle(actions).opacity, closeOp: getComputedStyle(close).opacity};
    }""")
    check(act["op"] == "1" and act["closeOp"] == "1", "hover reveals actions: " + str(act))
    hovered = card_state(page, "p-alpha")
    numbers_visible(hovered, "alpha hovered with actions visible")
    page.mouse.move(4, 4)
    page.wait_for_timeout(200)

    # ---- 2. 3 -> 6; todo 3/5 -> 5/5; both numbers stay visible -------------------------------
    cards = page.evaluate("window.sessionState.cards")
    cards[0]["runningSubagents"] = 6
    set_cards(page, cards)
    wait_status(page, "p-alpha", "6 个子代理运行中 · 待办 3/5")
    a6 = card_state(page, "p-alpha")
    check(a6["iconKind"] == "running" and is_blue(a6["iconBg"]), "6 running keeps activity icon: " + str(a6["iconKind"]))
    numbers_visible(a6, "alpha 6 subagents front")

    cards6 = page.evaluate("window.sessionState.cards")
    cards6[0]["todoProgress"] = {"completed": 5, "total": 5}
    set_cards(page, cards6)
    wait_status(page, "p-alpha", "6 个子代理运行中 · 待办 5/5")
    a55 = card_state(page, "p-alpha")
    numbers_visible(a55, "alpha 5/5 todo front")

    # ---- 3. cross-card isolation: beta/gamma keep their own semantics -------------------------
    b = card_state(page, "p-beta")
    check(b["status"] == "待办 0/4", "running turn with 0/4 todos keeps 0/N progress: " + b["status"])
    check(b["stop"] == 1, "live running turn still offers stop: " + str(b))
    numbers_visible(b, "beta covered 0/4")
    g = card_state(page, "p-gamma")
    check(g["status"] == "核对失败：缺少附件", "no progress data keeps the legacy status: " + g["status"])
    check(g["iconKind"] == "failed" and is_red(g["iconBg"]), "no progress failed card keeps red cross")
    check(g["mainTitle"] == "打开会话 核对归档清单", "no progress title stays legacy: " + g["mainTitle"])
    check(g["mainAria"] == g["mainTitle"], "no progress aria stays legacy")

    # changing beta must not touch alpha/gamma; changing alpha must not touch beta.
    cards_iso = page.evaluate("window.sessionState.cards")
    cards_iso[1]["runningSubagents"] = 2
    cards_iso[1]["todoProgress"] = {"completed": 1, "total": 4}
    set_cards(page, cards_iso)
    wait_status(page, "p-beta", "2 个子代理运行中 · 待办 1/4")
    check(card_state(page, "p-alpha")["status"] == "6 个子代理运行中 · 待办 5/5", "beta change must not alter alpha")
    check(card_state(page, "p-gamma")["status"] == "核对失败：缺少附件", "beta change must not alter gamma")
    cards_iso = page.evaluate("window.sessionState.cards")
    cards_iso[0]["runningSubagents"] = 7
    set_cards(page, cards_iso)
    wait_status(page, "p-alpha", "7 个子代理运行中 · 待办 5/5")
    check(card_state(page, "p-beta")["status"] == "2 个子代理运行中 · 待办 1/4", "alpha change must not alter beta")
    numbers_visible(card_state(page, "p-alpha"), "alpha 7 subagents front")

    # ---- 4. 6 -> 0: remaining todos stay, completed check returns -----------------------------
    cards_zero = page.evaluate("window.sessionState.cards")
    cards_zero[0]["runningSubagents"] = 0
    cards_zero[0]["todoProgress"] = {"completed": 5, "total": 5}
    set_cards(page, cards_zero)
    wait_status(page, "p-alpha", "待办 5/5")
    az = card_state(page, "p-alpha")
    check("子代理" not in az["status"], "zero running subagents hides the subagent phrase: " + az["status"])
    check(az["iconKind"] == "completed" and is_green(az["iconBg"]), "finished turn with zero running subagents restores completed check: " + str(az))
    check("待办 5/5" in az["mainTitle"] and "子代理" not in az["mainTitle"], "title reflects todo-only progress: " + az["mainTitle"])
    numbers_visible(az, "alpha todo 5/5 front")

    # 0/N still shown; total zero hides; clearing progress restores legacy text.
    cards_zero[0]["todoProgress"] = {"completed": 0, "total": 5}
    set_cards(page, cards_zero)
    wait_status(page, "p-alpha", "待办 0/5")
    numbers_visible(card_state(page, "p-alpha"), "alpha todo 0/5 front")
    cards_zero = page.evaluate("window.sessionState.cards")
    cards_zero[0]["todoProgress"] = {"completed": 0, "total": 0}
    set_cards(page, cards_zero)
    wait_status(page, "p-alpha", "本轮已结束")
    az0 = card_state(page, "p-alpha")
    check(az0["iconKind"] == "completed" and is_green(az0["iconBg"]), "zero total hides progress and keeps completed icon")
    check(az0["mainTitle"] == "打开会话 整理季度文档", "hidden progress restores legacy title: " + az0["mainTitle"])
    cards_zero = page.evaluate("window.sessionState.cards")
    cards_zero[0].pop("todoProgress", None)
    set_cards(page, cards_zero)
    wait_status(page, "p-alpha", "本轮已结束")

    # ---- 5. running subagents alone (no todo) and total zero + running ------------------------
    cards_run = page.evaluate("window.sessionState.cards")
    cards_run[0]["runningSubagents"] = 6
    cards_run[0]["todoProgress"] = {"completed": 0, "total": 0}
    set_cards(page, cards_run)
    wait_status(page, "p-alpha", "6 个子代理运行中")
    ar = card_state(page, "p-alpha")
    check(ar["iconKind"] == "running" and not is_green(ar["iconBg"]), "subagents-only progress drops green check")
    numbers_visible(ar, "alpha subagents only front")

    # ---- 6. failed / aborted main turn stays distinguishable while subagents run --------------
    cards_fail = page.evaluate("window.sessionState.cards")
    cards_fail[2]["runningSubagents"] = 2
    cards_fail[2]["todoProgress"] = {"completed": 2, "total": 3}
    set_cards(page, cards_fail)
    wait_status(page, "p-gamma", "2 个子代理运行中 · 待办 2/3")
    gf = card_state(page, "p-gamma")
    check(gf["iconKind"] == "failed" and is_red(gf["iconBg"]), "failed main turn keeps its red cross: " + str(gf))
    check(gf["stop"] == 0, "failed main turn never offers stop")
    numbers_visible(gf, "gamma failed covered progress")
    cards_fail = page.evaluate("window.sessionState.cards")
    cards_fail[2]["kind"] = "aborted"
    cards_fail[2]["state"] = "idle"
    set_cards(page, cards_fail)
    page.wait_for_function(
        """() => { const el = document.querySelector('.session-card[data-session-id="p-gamma"]'); return el && el.dataset.kind === 'aborted'; }""",
        timeout=4000,
    )
    wait_status(page, "p-gamma", "2 个子代理运行中 · 待办 2/3")
    ga = card_state(page, "p-gamma")
    check(ga["iconKind"] == "aborted" and is_red(ga["iconBg"]), "aborted main turn keeps its red cross: " + str(ga))
    check(ga["stop"] == 0, "aborted main turn never offers stop")

    # ---- 7. long title + covered band still show both numbers --------------------------------
    cards_long = page.evaluate("window.sessionState.cards")
    cards_long[0]["title"] = "整理季度文档并核对所有附件目录与归档编号的完整清单说明"
    cards_long[0]["runningSubagents"] = 6
    cards_long[0]["todoProgress"] = {"completed": 3, "total": 5}
    cards_long[1]["runningSubagents"] = 2
    cards_long[1]["todoProgress"] = {"completed": 1, "total": 4}
    set_cards(page, cards_long)
    wait_status(page, "p-alpha", ZH_PROGRESS)
    page.mouse.move(4, 4)
    page.wait_for_timeout(200)
    af = card_state(page, "p-alpha")
    check(af["front"] and af["titleClipped"], "long front title truncates inside its line: " + str(af))
    check(af["status"] == ZH_PROGRESS, "long title keeps full progress status")
    numbers_visible(af, "long title front")

    # Hover the covered middle card (beta): alpha moves to the non-front band, still both numbers.
    box_b = card(page, "p-beta").bounding_box()
    page.mouse.move(box_b["x"] + 150, box_b["y"] + 42)
    page.wait_for_timeout(250)
    check(card_state(page, "p-alpha")["front"] is False or card_state(page, "p-beta")["front"], "beta front state")
    covered = card_state(page, "p-alpha")
    check(not covered["front"], "alpha is now a covered band card")
    check(covered["status"] == ZH_PROGRESS, "covered band keeps full progress text: " + covered["status"])
    numbers_visible(covered, "alpha long title covered band")
    front_b = card_state(page, "p-beta")
    check(front_b["status"] == "2 个子代理运行中 · 待办 1/4", "new front card shows its own progress: " + front_b["status"])
    numbers_visible(front_b, "beta front long state")
    page.mouse.move(4, 4)
    page.wait_for_timeout(220)

    # Narrow 285px non-fit window: both numbers still fit without overflow.
    page.set_viewport_size({"width": 285, "height": 380})
    page.wait_for_timeout(220)
    narrow = card_state(page, "p-alpha")
    numbers_visible(narrow, "narrow 285 front")
    page.mouse.move(4, 4)
    box_b = card(page, "p-beta").bounding_box()
    page.mouse.move(box_b["x"] + 120, box_b["y"] + 42)
    page.wait_for_timeout(220)
    narrow_band = card_state(page, "p-alpha")
    numbers_visible(narrow_band, "narrow 285 covered band")
    page.mouse.move(4, 4)
    page.wait_for_timeout(200)
    page.set_viewport_size({"width": 400, "height": 380})
    page.wait_for_timeout(220)

    # ---- 8. collapse / expand keeps progress, badge counts cards ----------------------------
    page.locator("#petDock").hover()
    page.wait_for_timeout(240)
    toggle = page.locator("#sessionToggle")
    check(toggle.get_attribute("data-action") == "collapse", "expanded stack offers collapse")
    toggle.click()
    page.wait_for_timeout(220)
    check(page.locator("#bubble").is_hidden(), "collapse hides the stack")
    check(toggle.get_attribute("data-action") == "expand", "collapsed stack offers expand")
    badge = toggle.locator(".sc-badge").text_content()
    check(badge == "3", "badge keeps the card count, not the subagent count: " + badge)
    page.locator("#petDock").hover()
    page.wait_for_timeout(200)
    toggle.click()
    page.wait_for_timeout(220)
    check(page.locator("#bubble").is_visible(), "expand shows the stack again")
    check(card_state(page, "p-alpha")["status"] == ZH_PROGRESS, "progress survives collapse/expand")
    page.mouse.move(4, 4)
    page.wait_for_timeout(220)

    # ---- 9. replies, open and dismiss keep working -------------------------------------------
    page.evaluate("window.__calls.length = 0")
    card(page, "p-beta").locator(".sc-main").click()
    page.wait_for_timeout(120)
    opens = [c for c in page.evaluate("window.__calls") if c["c"] == "pet.openSession"]
    check(len(opens) == 1 and opens[0]["p"] == {"sessionId": "p-beta"}, "body click opens its session: " + str(opens))

    page.mouse.move(4, 4)
    page.wait_for_timeout(200)
    # beta is front; reply opens the in-place editor, Escape restores the progress line.
    box_b = card(page, "p-beta").bounding_box()
    page.mouse.move(box_b["x"] + 150, box_b["y"] + 42)
    page.wait_for_timeout(200)
    card(page, "p-beta").locator('[data-action="reply"]').click()
    page.wait_for_timeout(150)
    check(card(page, "p-beta").locator(".sc-input").count() == 1, "reply editor opens on a card with progress")
    card(page, "p-beta").locator(".sc-input").press("Escape")
    page.wait_for_timeout(150)
    check(card_state(page, "p-beta")["status"] == "2 个子代理运行中 · 待办 1/4", "progress returns after closing the editor")

    page.evaluate("window.__calls.length = 0")
    box_b = card(page, "p-beta").bounding_box()
    page.mouse.move(box_b["x"] + 150, box_b["y"] + 42)
    page.wait_for_timeout(200)
    card(page, "p-beta").locator('[data-action="dismiss"]').click()
    page.wait_for_timeout(700)
    calls = page.evaluate("window.__calls")
    check(len([c for c in calls if c["c"] == "pet.dismissSession"]) == 1, "dismiss still calls host")
    check(card(page, "p-beta").count() == 0, "dismissed card leaves")
    check(card_state(page, "p-alpha")["status"] == ZH_PROGRESS, "dismissing another card keeps alpha progress")
    check(not bad, "page errors: " + str(bad))
    context.close()


EN_INIT = INIT.replace("window.__locale = window.__locale || 'zh-CN';", "window.__locale = window.__locale || 'en-US';")


def run_en(browser):
    bad = []
    context = browser.new_context(viewport={"width": 400, "height": 380}, locale="en-US", device_scale_factor=1)
    page = context.new_page()
    page.on("pageerror", lambda e: bad.append(str(e)))
    page.add_init_script(EN_INIT)
    page.goto(URL, wait_until="load")
    wait_cards(page)
    page.mouse.move(4, 4)
    page.evaluate("document.activeElement && document.activeElement.blur()")
    page.wait_for_timeout(250)

    wait_status(page, "p-alpha", "3 subagents running · To-do 3/5")
    a = card_state(page, "p-alpha")
    check(a["iconKind"] == "running" and is_blue(a["iconBg"]) and not is_green(a["iconBg"]), "en: no green check for running subagents")
    check("This turn has ended" not in a["status"], "en: stale ended text is replaced")
    check("整理季度文档" in a["mainTitle"] and "3 subagents running" in a["mainTitle"] and "To-do 3/5" in a["mainTitle"],
          "en: native title carries progress: " + a["mainTitle"])
    check(a["mainTitle"] == a["mainAria"], "en: title and aria match")
    numbers_visible(a, "en alpha front 3 subagents")

    cards_en = page.evaluate("window.sessionState.cards")
    cards_en[0]["runningSubagents"] = 6
    set_cards(page, cards_en)
    wait_status(page, "p-alpha", "6 subagents running · To-do 3/5")
    numbers_visible(card_state(page, "p-alpha"), "en alpha front 6 subagents")

    # English covered band with a long title still shows both numbers.
    cards_en = page.evaluate("window.sessionState.cards")
    cards_en[0]["title"] = "Prepare the quarterly archive index and attach every supporting document"
    cards_en[1]["runningSubagents"] = 1
    cards_en[1]["todoProgress"] = {"completed": 1, "total": 5}
    set_cards(page, cards_en)
    wait_status(page, "p-alpha", "6 subagents running · To-do 3/5")
    wait_status(page, "p-beta", "1 subagent running · To-do 1/5")
    page.mouse.move(4, 4)
    page.wait_for_timeout(200)
    numbers_visible(card_state(page, "p-alpha"), "en long front")
    box_b = card(page, "p-beta").bounding_box()
    page.mouse.move(box_b["x"] + 150, box_b["y"] + 42)
    page.wait_for_timeout(240)
    check(card_state(page, "p-beta")["front"], "en: beta front")
    numbers_visible(card_state(page, "p-alpha"), "en covered band")
    front_b = card_state(page, "p-beta")
    check(front_b["status"] == "1 subagent running · To-do 1/5", "en singular subagent copy: " + front_b["status"])
    numbers_visible(front_b, "en beta front")

    # zero running keeps todo only; clearing progress restores English legacy text.
    cards_en = page.evaluate("window.sessionState.cards")
    cards_en[0]["runningSubagents"] = 0
    set_cards(page, cards_en)
    wait_status(page, "p-alpha", "To-do 3/5")
    check(card_state(page, "p-alpha")["iconKind"] == "completed", "en: check returns when subagents reach zero")
    cards_en = page.evaluate("window.sessionState.cards")
    cards_en[0].pop("todoProgress", None)
    set_cards(page, cards_en)
    wait_status(page, "p-alpha", "This turn has ended")
    check(card_state(page, "p-alpha")["iconKind"] == "completed", "en: no progress keeps legacy completed state")

    # Narrow viewport in English.
    page.set_viewport_size({"width": 285, "height": 380})
    cards_n = page.evaluate("window.sessionState.cards")
    cards_n[0]["runningSubagents"] = 6
    cards_n[0]["todoProgress"] = {"completed": 3, "total": 5}
    set_cards(page, cards_n)
    wait_status(page, "p-alpha", "6 subagents running · To-do 3/5")
    page.wait_for_timeout(220)
    numbers_visible(card_state(page, "p-alpha"), "en narrow 285 front")
    check(not bad, "en page errors: " + str(bad))
    context.close()


def main():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=chrome_path(), headless=True, args=["--force-device-scale-factor=1"])
        try:
            run_zh(browser)
            run_en(browser)
        finally:
            browser.close()
    print("PASS: session progress UI acceptance")


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print("FAIL:", exc)
        sys.exit(1)
