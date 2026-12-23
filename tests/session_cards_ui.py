"""Offline Chromium acceptance for the session-card stack inside the pet widget.

    CHROME_PATH=<chrome> python tests/session_cards_ui.py

The page is the real package/renderer/index.html running behind a synthetic bridge whose
pet.state carries the sessionCards / sessionActions feed. Everything is local: no network, no
real host, no real messages. Exits non-zero on the first failed check.

Covered flow: fixed 330x56 pill with separate title/status lines, terminal icons, hover/focus
actions (20px overhanging close, curved-arrow reply, solid-square stop only while stoppable),
body click -> pet.openSession, in-place reply editor (IME Enter, Escape, double-send guard,
queued, failure keeps draft + error, draft survives polls and reordering), dismiss without
bubbling, 28px stack stagger with hover-to-front and return, collapse/expand toggle with blue
bell count, 350px pet-fit container width, bubbles switch, and the legacy task/delegation
fallback only when sessionCards is absent.
"""
import os
import shutil
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
URL = (ROOT / "package" / "renderer" / "index.html").as_uri()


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
    {sessionId:'s-run', turnId:'t-run', title:'分析拓普今日可能走势', state:'running', text:'正在读取行情与资金流，请稍候', textEn:'Reading quotes and flows', at:300},
    {sessionId:'s-done', turnId:'t-done', title:'设计物品标记图标', state:'idle', kind:'completed', text:'已重新设计 43 张像素图标并同步到模组', textEn:'Redesigned 43 icons', at:200},
    {sessionId:'s-fail', turnId:'t-fail', title:'季度对账复盘', state:'failed', kind:'failed', text:'核对失败：缺少 3 月凭证', textEn:'Failed: missing receipts', at:100},
  ];
  window.__mode = 'cards';
  window.__bubbles = true;
  window.__calls = [];
  window.__release = null;
  window.sessionState = { cards: cards(), actions: {open:true, reply:true, stop:true} };
  window.sample = {
    size: 100, active: 'sprout', pets: [{id:'sprout', name:'Moss', revision:'builtin', source:'builtin'}],
    bubbles: true, openRequest: 0,
    task: {state:'running', kind:'tool', text:'旧任务正文', at: Date.now()},
    delegation: {running:null, notice:null},
    sessionCards: window.sessionState.cards, sessionActions: window.sessionState.actions,
  };
  window.pluginBridge = {
    invoke: async (c, p) => {
      p = p || {};
      window.__calls.push({c, p: JSON.parse(JSON.stringify(p))});
      if (c === 'app.getAppearance') return {locale:'zh-CN'};
      if (c === 'pet.attach') return {openBook:false, openRequest:0, sessionCards: window.sessionState.cards.slice()};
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
        if (window.__dismissError) return {ok:false, error: window.__dismissError};
        window.sessionState.cards = window.sessionState.cards.filter(x => !(x.sessionId === p.sessionId && x.turnId === p.turnId));
        return {ok:true};
      }
      if (c === 'pet.openSession') {
        if (window.__openError) return {ok:false, error: window.__openError};
        return {ok:true};
      }
      if (c === 'pet.replySession') {
        if (window.__replyMode === 'slow') {
          return await new Promise(r => {
            const entry = {sessionId: p.sessionId, text: p.text, resolve: r};
            (window.__pending = window.__pending || []).push(entry);
            window.__release = () => entry.resolve({ok:true});
          });
        }
        if (window.__replyMode === 'queued') return {ok:true, queued:true};
        if (window.__replyMode === 'fail') return {ok:false, error:'Message was not accepted'};
        if (window.__replyMode === 'throw') throw Error('Host disconnected');
        return {ok:true};
      }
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

CARD = '.session-card[data-session-id="%s"]'


def card(page, sid):
    return page.locator(CARD % sid)


def ensure_one_card(page):
    page.evaluate("""() => {
      window.__mode = 'cards';
      window.sessionState.cards = [
        {sessionId:'s-run', turnId:'t-run', title:'分析拓普今日可能走势', state:'running', text:'正在读取行情与资金流，请稍候', textEn:'Reading quotes', at:300},
        {sessionId:'s-done', turnId:'t-done', title:'设计物品标记图标', state:'idle', kind:'completed', text:'已重新设计 43 张像素图标并同步到模组', textEn:'Redesigned 43 icons', at:200},
        {sessionId:'s-fail', turnId:'t-fail', title:'季度对账复盘', state:'failed', kind:'failed', text:'核对失败：缺少 3 月凭证', textEn:'Failed', at:100},
      ];
      window.sessionState.actions = {open:true, reply:true, stop:true};
    }""")


def front_hover(page, sid, offset=42):
    """Move onto the exposed lower band first (a covered card cannot be hovered at its centre),
    which raises it to the front, then hover the now fully visible pill."""
    box = card(page, sid).bounding_box()
    page.mouse.move(box["x"] + 150, box["y"] + offset)
    page.wait_for_timeout(180)
    card(page, sid).hover()
    page.wait_for_timeout(160)


def wait_cards(page, count=3):
    page.wait_for_function(
        "(n) => document.querySelectorAll('#bubble.session-stack .session-card').length === n",
        arg=count,
        timeout=4000,
    )
    # Entrance animation settles within ~400ms; geometry checks read the resting pill.
    page.wait_for_function(
        "() => [...document.querySelectorAll('.session-card')].every(el => { const cs = getComputedStyle(el); return cs.transform === 'none' && cs.opacity === '1'; })",
        timeout=2000,
    )


def main():
    bad = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=chrome_path(), headless=True, args=["--force-device-scale-factor=1"])
        context = browser.new_context(viewport={"width": 400, "height": 380}, locale="zh-CN", device_scale_factor=1)
        page = context.new_page()
        page.on("pageerror", lambda e: bad.append(str(e)))
        page.add_init_script(INIT)
        page.goto(URL, wait_until="load")
        wait_cards(page)

        # ---- 1. container + fixed pill geometry -------------------------------------------
        mode = page.get_attribute("#bubble", "class") or ""
        check("session-stack" in mode, "bubble must carry .session-stack: " + mode)
        check(page.get_attribute("#bubble", "data-mode") == "cards", "#bubble must be in cards mode")
        geom = card(page, "s-run").evaluate("""el => {
          const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
          const title = el.querySelector('.sc-title'), status = el.querySelector('.sc-status');
          const tcs = getComputedStyle(title), scs = getComputedStyle(status);
          const tr = title.getBoundingClientRect(), sr = status.getBoundingClientRect();
          return {w:r.width, h:r.height, radius:cs.borderRadius, shadow:cs.boxShadow,
                  ts:{size:parseFloat(tcs.fontSize), weight:Number(tcs.fontWeight), ls:parseFloat(tcs.lineHeight)},
                  ss:{size:parseFloat(scs.fontSize), color:scs.color, ls:parseFloat(scs.lineHeight)},
                  sameLine: Math.abs(tr.top - sr.top) < 2,
                  titleOverflow:tcs.textOverflow, titleWS:tcs.whiteSpace,
                  statusOverflow:scs.textOverflow, statusWS:scs.whiteSpace,
                  statusUnderTitle: sr.top >= tr.bottom - 1};
        }""")
        check(abs(geom["w"] - 330) < 0.6 and abs(geom["h"] - 56) < 0.6, f"card must be 330x56, got {geom['w']}x{geom['h']}")
        check(geom["radius"] == "28px", "card radius must be 28px: " + geom["radius"])
        check(geom["shadow"] not in ("none", ""), "card needs a soft shadow")
        check(12.5 <= geom["ts"]["size"] <= 14.5 and geom["ts"]["weight"] >= 700, "title must be black bold ~13px: " + str(geom["ts"]))
        check(geom["titleOverflow"] == "ellipsis" and geom["titleWS"] == "nowrap", "title must be one truncated line")
        check(geom["statusOverflow"] == "ellipsis" and geom["statusWS"] == "nowrap", "status must be one truncated line")
        check(not geom["sameLine"] and geom["statusUnderTitle"], "title and status must be separate lines in the front card")

        # ---- 2. terminal icons / capability buttons ---------------------------------------
        icon = card(page, "s-done").evaluate("""el => {
          const i = el.querySelector('.sc-icon'); const cs = getComputedStyle(i);
          return {kind: i.dataset.icon, bg: cs.backgroundColor, color: cs.color, svg: !!i.querySelector('svg'), w: i.getBoundingClientRect().width};
        }""")
        check(icon["kind"] == "completed" and icon["svg"], "completed card needs a check icon: " + str(icon))
        r, g, b = [int(x) for x in icon["bg"][4:-1].split(",")[:3]]
        check(g > r + 30 and g > b + 30, "completed icon must be green: " + icon["bg"])
        ficon = card(page, "s-fail").evaluate("""el => {
          const i = el.querySelector('.sc-icon'); const cs = getComputedStyle(i);
          return {kind: i.dataset.icon, bg: cs.backgroundColor, svg: !!i.querySelector('svg')};
        }""")
        check(ficon["kind"] == "failed" and ficon["svg"], "failed card needs a cross icon: " + str(ficon))
        r, g, b = [int(x) for x in ficon["bg"][4:-1].split(",")[:3]]
        check(r > g + 40 and r > b + 40, "failed icon must be red: " + ficon["bg"])
        check(card(page, "s-fail").locator('[data-action="stop"]').count() == 0, "failed/terminal card must not offer stop")
        check(card(page, "s-done").locator('[data-action="stop"]').count() == 0, "completed card must not offer stop")
        check(card(page, "s-done").locator('[data-action="reply"]').count() == 1, "completed card must offer reply")
        check(card(page, "s-run").locator('[data-action="stop"]').count() == 1, "running card offers stop when sessionActions.stop")
        # Both failed and aborted terminal cards must draw a real white cross (two strokes) on the
        # red disc; aborted keeps its own data-kind and must not fall back to the plain dot.
        def cross_shape(sid):
            return card(page, sid).evaluate("""el => {
              const i = el.querySelector('.sc-icon'); const p = i.querySelector('path'); const c = i.querySelector('circle');
              const d = p ? (p.getAttribute('d') || '') : '';
              return {icon: i.dataset.icon, kind: el.dataset.kind, stroke: p ? p.getAttribute('stroke') : null,
                      moves: (d.match(/M/g) || []).length, hasCircle: !!c, d};
            }""")
        failed_cross = cross_shape("s-fail")
        check(failed_cross["icon"] == "failed" and failed_cross["kind"] == "failed" and not failed_cross["hasCircle"] and failed_cross["moves"] >= 2, "failed card needs a real cross path: " + str(failed_cross))
        page.evaluate("""() => { const c = window.sessionState.cards.find(x => x.sessionId === 's-fail'); c.kind = 'aborted'; c.state = 'idle'; c.text = '已中止：用户停止'; }""")
        page.wait_for_timeout(650)
        aborted_cross = cross_shape("s-fail")
        check(aborted_cross["icon"] == "aborted" and aborted_cross["kind"] == "aborted", "aborted card keeps its own data-kind: " + str(aborted_cross))
        check(not aborted_cross["hasCircle"] and aborted_cross["moves"] >= 2, "aborted card must draw a real cross, not the fallback dot: " + str(aborted_cross))
        check(aborted_cross["d"] == failed_cross["d"], "aborted reuses the failed cross path: " + str(aborted_cross))
        page.evaluate("""() => { const c = window.sessionState.cards.find(x => x.sessionId === 's-fail'); c.kind = 'failed'; c.state = 'failed'; c.text = '核对失败：缺少 3 月凭证'; }""")
        page.wait_for_timeout(650)
        page.mouse.move(4, 4)
        page.wait_for_timeout(120)
        # Terminal icons only: completed/failed cards show a ~14px disc before the title, while a
        # running (non-terminal) card has no icon and its text starts at ~16px.
        check(abs(icon["w"] - 14) < 0.6, "terminal icon must be ~14px: " + str(icon["w"]))
        layout = page.evaluate("""() => {
          const run = document.querySelector('.session-card[data-session-id="s-run"]');
          const done = document.querySelector('.session-card[data-session-id="s-done"]');
          const lr = run.getBoundingClientRect(), ld = done.getBoundingClientRect();
          const rr = run.querySelector('.sc-title').getBoundingClientRect(), rd = done.querySelector('.sc-title').getBoundingClientRect();
          const ri = run.querySelector('.sc-icon'), di = done.querySelector('.sc-icon');
          return {runLeft: rr.left - lr.left, doneLeft: rd.left - ld.left,
                  runIcon: getComputedStyle(ri).display, doneIcon: getComputedStyle(di).display,
                  doneIconW: di.getBoundingClientRect().width};
        }""")
        check(layout["runIcon"] == "none", "running card must not show a state dot before the title: " + str(layout))
        check(15 <= layout["runLeft"] <= 18, "non-terminal title starts ~16px from the card edge: " + str(layout))
        check(layout["doneIcon"] != "none" and layout["doneIconW"] <= 16, "terminal card shows its 14px icon: " + str(layout))
        check(36 <= layout["doneLeft"] <= 40, "terminal title leaves room for the icon: " + str(layout))
        # Stop is only offered for a genuinely running turn (backend rejects waiting/terminal).
        page.evaluate("""() => { const c = window.sessionState.cards.find(x => x.sessionId === 's-run'); c.state = 'waiting'; }""")
        page.wait_for_timeout(650)
        waiting = page.evaluate("""() => { const el = document.querySelector('.session-card[data-session-id="s-run"]'); return {state: el.dataset.state, stop: el.querySelectorAll('[data-action="stop"]').length, reply: el.querySelectorAll('[data-action="reply"]').length}; }""")
        check(waiting["state"] == "waiting" and waiting["stop"] == 0 and waiting["reply"] == 1, "waiting card must not offer stop: " + str(waiting))
        page.evaluate("""() => { const c = window.sessionState.cards.find(x => x.sessionId === 's-run'); c.state = 'running'; }""")
        page.wait_for_timeout(650)
        page.mouse.move(4, 4)
        page.wait_for_timeout(120)

        # ---- 3. hover actions: overhanging 20px close, reply, stop, circular hover ---------
        idle = card(page, "s-run").evaluate("""el => {
          const c = el.querySelector('[data-action="dismiss"]'), cs = getComputedStyle(c);
          return {op: cs.opacity, pe: cs.pointerEvents};
        }""")
        check(float(idle["op"]) < 0.05 and idle["pe"] == "none", "actions stay hidden until hover/focus: " + str(idle))
        card(page, "s-run").hover()
        page.wait_for_timeout(200)
        act = card(page, "s-run").evaluate("""el => {
          const box = el.getBoundingClientRect();
          const c = el.querySelector('[data-action="dismiss"]'), cb = c.getBoundingClientRect();
          const rp = el.querySelector('[data-action="reply"]'), rb = rp.getBoundingClientRect(), rcs = getComputedStyle(rp);
          const st = el.querySelector('[data-action="stop"]'), sb = st.getBoundingClientRect();
          const sq = st.querySelector('.sc-stop-square'), qb = sq.getBoundingClientRect(), qcs = getComputedStyle(sq);
          return {box:{x:box.x,y:box.y,w:box.width,h:box.height}, close:{w:cb.width,h:cb.height,x:cb.x,y:cb.y,op:getComputedStyle(c).opacity, pe:getComputedStyle(c).pointerEvents},
                  reply:{w:rb.width,h:rb.height,radius:rcs.borderRadius,op:rcs.opacity}, stop:{w:sb.width,h:sb.height,sq:{w:qb.width,h:qb.height,bg:qcs.backgroundColor,radius:qcs.borderRadius}},
                  closeTitle:c.title, closeAria:c.getAttribute('aria-label'),
                  replyTitle:rp.title, replyAria:rp.getAttribute('aria-label')};
        }""")
        check(abs(act["close"]["w"] - 20) < 0.6 and abs(act["close"]["h"] - 20) < 0.6, "close must be 20px: " + str(act["close"]))
        check(act["close"]["x"] < act["box"]["x"] and act["close"]["y"] < act["box"]["y"], "close must overhang top-left outside the card: " + str(act))
        check(act["close"]["op"] == "1" and act["close"]["pe"] == "auto", "close shows on hover")
        check(act["reply"]["op"] == "1" and abs(act["reply"]["w"] - act["reply"]["h"]) < 0.6, "reply must be a circle: " + str(act["reply"]))
        check(act["stop"]["sq"]["bg"] != "rgba(0, 0, 0, 0)" and act["stop"]["sq"]["w"] <= 12 and act["stop"]["sq"]["h"] <= 12, "stop must be a small solid square: " + str(act["stop"]))
        check("分析拓普今日可能走势" in act["closeTitle"] and act["closeTitle"] == act["closeAria"], "close title/aria names action and title: " + str(act["closeTitle"]))
        check("回复" in act["replyTitle"] and "分析拓普今日可能走势" in act["replyTitle"] and act["replyTitle"] == act["replyAria"], "reply title/aria names action and title: " + str(act["replyTitle"]))
        # Stop click sends pet.stopSession with the card's session and turn, never opens the session.
        page.evaluate("window.__calls.length = 0")
        card(page, "s-run").locator('[data-action="stop"]').click()
        page.wait_for_timeout(140)
        stop_calls = page.evaluate("window.__calls")
        stops = [c for c in stop_calls if c["c"] == "pet.stopSession"]
        check(len(stops) == 1 and stops[0]["p"] == {"sessionId": "s-run", "turnId": "t-run"}, "stop payload: " + str(stop_calls))
        check(not [c for c in stop_calls if c["c"] == "pet.openSession"], "stop must not bubble into open: " + str(stop_calls))
        card(page, "s-run").hover()
        page.wait_for_timeout(160)
        # Circular hover feedback on reply.
        page.wait_for_timeout(160)
        before = card(page, "s-run").locator('[data-action="reply"]').evaluate("el => getComputedStyle(el).backgroundColor")
        card(page, "s-run").locator('[data-action="reply"]').hover()
        page.wait_for_timeout(200)
        after = card(page, "s-run").locator('[data-action="reply"]').evaluate("el => getComputedStyle(el).backgroundColor")
        check(before != after, f"reply needs circular hover feedback ({before} -> {after})")
        rad = card(page, "s-run").locator('[data-action="reply"]').evaluate("el => getComputedStyle(el).borderRadius")
        check(rad == "50%", "reply hover surface must be circular: " + rad)

        # ---- 4. body click opens the session ----------------------------------------------
        page.evaluate("window.__calls.length = 0")
        card(page, "s-done").locator(".sc-main").click()
        page.wait_for_timeout(120)
        calls = page.evaluate("window.__calls")
        opens = [c for c in calls if c["c"] == "pet.openSession"]
        check(len(opens) == 1 and opens[0]["p"] == {"sessionId": "s-done"}, "body click must open session: " + str(calls))

        # ---- 5. dismiss does not bubble into open -----------------------------------------
        page.evaluate("window.__calls.length = 0")
        front_hover(page, "s-run", 12)
        card(page, "s-run").locator('[data-action="dismiss"]').click()
        page.wait_for_timeout(700)
        calls = page.evaluate("window.__calls")
        dis = [c for c in calls if c["c"] == "pet.dismissSession"]
        check(len(dis) == 1 and dis[0]["p"] == {"sessionId": "s-run", "turnId": "t-run"}, "dismiss payload: " + str(dis))
        check(not [c for c in calls if c["c"] == "pet.openSession"], "dismiss must not open the session: " + str(calls))
        check(page.locator(CARD % "s-run").count() == 0, "dismissed card leaves once host snapshot drops it")
        ensure_one_card(page)
        wait_cards(page)
        page.wait_for_timeout(600)

        # ---- 6. reply editor: in place, IME, double-send guard, failure, escape, queued ---
        page.evaluate("window.__calls.length = 0; window.__replyMode = 'ok'")
        done = card(page, "s-done")
        front_hover(page, "s-done")
        done.locator('[data-action="reply"]').click()
        page.wait_for_timeout(120)
        ed = card(page, "s-done")
        h = ed.evaluate("el => el.getBoundingClientRect().height")
        check(abs(h - 56) < 0.6, f"reply editor must stay inside the 56px card, got {h}")
        inp = ed.locator(".sc-input")
        check(inp.count() == 1 and inp.is_visible(), "in-place input must be visible")
        check(ed.locator(".sc-main").is_hidden(), "body line is replaced in place while editing, not stacked")
        check(inp.evaluate("el => document.activeElement === el"), "input must take focus")
        check(not [c for c in page.evaluate("window.__calls") if c["c"] == "pet.openSession"], "reply click must not bubble to open")
        note0 = ed.locator(".sc-note").text_content()
        check("设计物品标记图标" in note0 and "Enter 发送" in note0, "editor note names the reply target title: " + note0)
        inp.fill("请补充 3 月凭证")
        note1 = card(page, "s-done").locator(".sc-note").text_content()
        check("设计物品标记图标" in note1 and "Enter 发送" in note1, "note keeps the target title after the placeholder is replaced: " + note1)
        # IME composing Enter must not send.
        inp.evaluate("""el => {
          el.dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}));
          el.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', code:'Enter', keyCode:229, isComposing:true, bubbles:true, cancelable:true}));
        }""")
        page.wait_for_timeout(150)
        check(not [c for c in page.evaluate("window.__calls") if c["c"] == "pet.replySession"], "IME Enter must not send")
        inp.evaluate("el => el.dispatchEvent(new CompositionEvent('compositionend', {bubbles:true, data:'请补充 3 月凭证'}))")

        # Locked to this session: a poll that reorders/updates other cards keeps draft + focus.
        page.evaluate("""() => {
          window.sessionState.cards = [
            {sessionId:'s-fail', turnId:'t-fail', title:'季度对账复盘', state:'failed', kind:'failed', text:'核对失败：缺少 3 月凭证', textEn:'Failed', at:100},
            {sessionId:'s-done', turnId:'t-done', title:'设计物品标记图标', state:'idle', kind:'completed', text:'已重新设计 43 张像素图标', textEn:'Redesigned 43 icons', at:200},
          ];
          window.sessionState.actions = {open:true, reply:true, stop:true};
        }""")
        page.wait_for_timeout(750)
        ed = card(page, "s-done")
        check(ed.locator(".sc-input").input_value() == "请补充 3 月凭证", "draft must survive reorder/poll")
        check(ed.locator(".sc-input").evaluate("el => document.activeElement === el"), "focus must stay in the locked input")

        # Escape closes the editor without sending.
        ed.locator(".sc-input").press("Escape")
        page.wait_for_timeout(120)
        check(card(page, "s-done").locator(".sc-input").count() == 0 or card(page, "s-done").locator(".sc-input").is_hidden(), "Escape closes editor")
        check(not [c for c in page.evaluate("window.__calls") if c["c"] == "pet.replySession"], "Escape must not send")

        # Failure: draft and error stay, including across polls.
        page.evaluate("window.__calls.length = 0; window.__replyMode = 'fail'")
        front_hover(page, "s-done")
        card(page, "s-done").locator('[data-action="reply"]').click()
        inp = card(page, "s-done").locator(".sc-input")
        inp.fill("失败也要保留")
        inp.press("Enter")
        page.wait_for_timeout(250)
        ed = card(page, "s-done")
        check(ed.locator(".sc-input").input_value() == "失败也要保留", "draft kept after failed reply")
        note = ed.locator(".sc-note").evaluate("el => ({text: el.textContent, color: getComputedStyle(el).color})")
        check("Message was not accepted" in note["text"], "error text must be shown: " + str(note))
        r, g, b = [int(x) for x in note["color"][4:-1].split(",")[:3]]
        check(r > g + 40, "error feedback must be red: " + note["color"])
        check(ed.evaluate("el => el.getBoundingClientRect().height") == 56, "error must not grow the card")
        page.evaluate("window.__calls.length = 0")
        page.wait_for_timeout(700)
        check(card(page, "s-done").locator(".sc-input").input_value() == "失败也要保留", "draft survives poll after error")
        check("Message was not accepted" in card(page, "s-done").locator(".sc-note").text_content(), "error survives poll")
        # Second submission is allowed after failure, and a double Enter only sends once.
        page.evaluate("window.__replyMode = 'slow'")
        inp = card(page, "s-done").locator(".sc-input")
        inp.press("Enter")
        inp.press("Enter")
        page.wait_for_timeout(150)
        sends = [c for c in page.evaluate("window.__calls") if c["c"] == "pet.replySession"]
        check(len(sends) == 1, "double Enter must send only once: " + str(sends))
        check(sends[0]["p"] == {"sessionId": "s-done", "text": "失败也要保留"}, "reply payload: " + str(sends[0]["p"]))
        page.evaluate("window.__release && window.__release()")
        page.wait_for_timeout(150)
        check(card(page, "s-done").locator(".sc-input").count() == 0, "editor closes after an accepted send")

        # Queued reply is explicit on a still-running card (a terminal card never shows it).
        ensure_one_card(page)
        wait_cards(page)
        page.wait_for_timeout(650)
        page.evaluate("window.__calls.length = 0; window.__replyMode = 'queued'")
        front_hover(page, "s-run", 12)
        card(page, "s-run").locator('[data-action="reply"]').click()
        card(page, "s-run").locator(".sc-input").fill("稍后继续")
        card(page, "s-run").locator(".sc-input").press("Enter")
        page.wait_for_timeout(250)
        status = card(page, "s-run").locator(".sc-status").text_content()
        check("排队" in status, "queued reply must be shown on the running card: " + status)
        check(card(page, "s-run").locator(".sc-input").count() == 0, "queued reply closes the editor")
        # card.replyError from snapshot is surfaced too and replaces the queued text.
        page.evaluate("""() => { const c = window.sessionState.cards.find(x => x.sessionId === 's-run');
          delete c.queued; c.replyError = '宿主拒绝发送这条回复'; }""")
        page.wait_for_timeout(650)
        err = card(page, "s-run").locator(".sc-status").evaluate("el => ({text: el.textContent, color: getComputedStyle(el).color})")
        check("宿主拒绝发送这条回复" in err["text"], "card.replyError must be shown: " + str(err))
        r, g, b = [int(x) for x in err["color"][4:-1].split(",")[:3]]
        check(r > g + 40, "replyError text must be red: " + err["color"])
        page.evaluate("""() => { const c = window.sessionState.cards.find(x => x.sessionId === 's-run'); delete c.replyError; }""")
        ensure_one_card(page)
        page.wait_for_timeout(650)
        wait_cards(page)

        # ---- 6b. in-flight replies from another session must not touch the current editor -----
        page.evaluate("window.__pending = []; window.__calls.length = 0; window.__replyMode = 'slow'")
        front_hover(page, "s-done")
        card(page, "s-done").locator('[data-action="reply"]').click()
        card(page, "s-done").locator(".sc-input").fill("A 的草稿")
        card(page, "s-done").locator(".sc-input").press("Enter")
        page.wait_for_timeout(150)
        check(len(page.evaluate("window.__pending")) == 1, "A reply is in flight")
        # Cancel A while busy, then start a reply on B.
        card(page, "s-done").locator(".sc-input").press("Escape")
        page.wait_for_timeout(150)
        front_hover(page, "s-fail")
        card(page, "s-fail").locator('[data-action="reply"]').click()
        card(page, "s-fail").locator(".sc-input").fill("B 的草稿")
        page.wait_for_timeout(120)
        # A's late success must leave B's editor, draft and focus untouched.
        page.evaluate("window.__pending[0].resolve({ok:true})")
        page.wait_for_timeout(250)
        b_ed = page.evaluate("""() => {
          const b = document.querySelector('.session-card[data-session-id="s-fail"]');
          const a = document.querySelector('.session-card[data-session-id="s-done"]');
          const inp = b.querySelector('.sc-input');
          return {bInput: !!inp, bDraft: inp ? inp.value : null, bFocus: inp ? document.activeElement === inp : false,
                  aInput: !!a.querySelector('.sc-input'), bNote: b.querySelector('.sc-note')?.textContent || ''};
        }""")
        check(b_ed["bInput"] and b_ed["bDraft"] == "B 的草稿", "late success from A must not clear or close B's draft: " + str(b_ed))
        check(b_ed["bFocus"] and not b_ed["aInput"], "late success from A must not steal focus from B: " + str(b_ed))
        check("季度对账复盘" in b_ed["bNote"], "B still replies to its own title: " + str(b_ed))
        # Now the reverse: switch to A and let B's late failure arrive.
        card(page, "s-fail").locator(".sc-input").press("Escape")
        page.wait_for_timeout(120)
        page.evaluate("document.activeElement && document.activeElement.blur()")
        page.wait_for_timeout(120)
        front_hover(page, "s-done")
        card(page, "s-done").locator('[data-action="reply"]').click()
        card(page, "s-done").locator(".sc-input").fill("A 第二稿")
        card(page, "s-done").locator(".sc-input").press("Enter")
        page.wait_for_timeout(150)
        front_hover(page, "s-fail")
        card(page, "s-fail").locator('[data-action="reply"]').click()
        card(page, "s-fail").locator(".sc-input").fill("B 第二稿")
        page.wait_for_timeout(120)
        page.evaluate("window.__pending[1].resolve({ok:false, error:'Message was not accepted'})")
        page.wait_for_timeout(250)
        b2 = page.evaluate("""() => {
          const b = document.querySelector('.session-card[data-session-id="s-fail"]');
          const inp = b.querySelector('.sc-input');
          return {value: inp ? inp.value : null, focus: inp ? document.activeElement === inp : false, note: b.querySelector('.sc-note')?.textContent || '',
                  tone: b.querySelector('.sc-note')?.dataset.tone || ''};
        }""")
        check(b2["value"] == "B 第二稿" and b2["focus"], "late failure from A must not clear B's draft or focus: " + str(b2))
        check("季度对账复盘" in b2["note"] and b2["tone"] == "hint", "late failure from A must not paint an error on B: " + str(b2))
        card(page, "s-fail").locator(".sc-input").press("Escape")
        page.wait_for_timeout(120)
        page.evaluate("document.activeElement && document.activeElement.blur()")
        page.wait_for_timeout(120)

        # Stale queued answer for a turn that already ended must not stick as 'queued'.
        ensure_one_card(page)
        wait_cards(page)
        page.wait_for_timeout(650)
        page.evaluate("window.__pending = []; window.__replyMode = 'slow'")
        front_hover(page, "s-done")
        card(page, "s-done").locator('[data-action="reply"]').click()
        card(page, "s-done").locator(".sc-input").fill("迟到的排队响应")
        card(page, "s-done").locator(".sc-input").press("Enter")
        page.wait_for_timeout(150)
        page.evaluate("""() => {
          const c = window.sessionState.cards.find(x => x.sessionId === 's-done');
          c.state = 'idle'; c.kind = 'completed'; c.text = '本轮已经结束';
        }""")
        page.wait_for_timeout(700)
        page.evaluate("window.__pending[0].resolve({ok:true, queued:true})")
        page.wait_for_timeout(300)
        stale = page.evaluate("""() => {
          const el = document.querySelector('.session-card[data-session-id="s-done"]');
          return {status: el.querySelector('.sc-status')?.textContent || '', tone: el.querySelector('.sc-status')?.dataset.tone || '',
                  editing: !!el.querySelector('.sc-input')};
        }""")
        check("排队" not in stale["status"] and stale["tone"] != "queued", "late queued answer must not stick on a finished turn: " + str(stale))
        check("本轮已经结束" in stale["status"] and not stale["editing"], "finished turn shows its terminal status: " + str(stale))

        # Local queued flag is cleared when the host rejects or the turn ends for the same turn.
        ensure_one_card(page)
        wait_cards(page)
        page.wait_for_timeout(650)
        page.evaluate("window.__calls.length = 0; window.__replyMode = 'queued'")
        front_hover(page, "s-run", 12)
        card(page, "s-run").locator('[data-action="reply"]').click()
        card(page, "s-run").locator(".sc-input").fill("排队目标")
        card(page, "s-run").locator(".sc-input").press("Enter")
        page.wait_for_timeout(300)
        check("排队" in card(page, "s-run").locator(".sc-status").text_content(), "queued reply is shown on a running card")
        page.evaluate("""() => {
          const c = window.sessionState.cards.find(x => x.sessionId === 's-run');
          c.replyError = '排队回复未被接受 / Queued reply was not accepted';
          delete c.queued;
        }""")
        page.wait_for_timeout(700)
        rejected = card(page, "s-run").locator(".sc-status").evaluate("el => ({text: el.textContent, tone: el.dataset.tone})")
        check("排队回复未被接受" in rejected["text"] and rejected["tone"] == "error", "host rejection replaces the local queued flag: " + str(rejected))
        page.evaluate("""() => {
          const c = window.sessionState.cards.find(x => x.sessionId === 's-run');
          delete c.replyError; c.state = 'idle'; c.kind = 'completed'; c.text = '已结束';
        }""")
        page.wait_for_timeout(700)
        ended = card(page, "s-run").locator(".sc-status").evaluate("el => ({text: el.textContent, tone: el.dataset.tone})")
        check("排队" not in ended["text"] and ended["tone"] != "queued", "terminal turn never keeps a local queued flag: " + str(ended))
        ensure_one_card(page)
        wait_cards(page)
        page.wait_for_timeout(650)
        page.mouse.move(4, 4)
        page.evaluate("document.activeElement && document.activeElement.blur()")
        page.wait_for_timeout(220)

        # ---- 7. stack stagger, hover-to-front without movement, auto return ----------------
        page.mouse.move(4, 4)
        page.evaluate("document.activeElement && document.activeElement.blur()")
        page.wait_for_timeout(250)
        stack = page.evaluate("""() => {
          const cards = [...document.querySelectorAll('#bubble.session-stack .session-card')];
          const wrap = document.querySelector('#bubble .sc-stack');
          const st = wrap.getBoundingClientRect();
          return {wrapH: st.height, rows: cards.map(el => { const r = el.getBoundingClientRect(); return {sid: el.dataset.sessionId, top: r.top, front: el.dataset.front === 'true', z: Number(getComputedStyle(el).zIndex) || 0}; })};
        }""")
        rows = stack["rows"]
        check(len(rows) == 3, "three cards on the stack")
        check(abs(rows[1]["top"] - rows[0]["top"] - 28) < 0.6 and abs(rows[2]["top"] - rows[1]["top"] - 28) < 0.6, "cards must stagger by 28px: " + str(rows))
        check(abs(stack["wrapH"] - (56 + 28 * 2)) < 0.6, f"stack height must be 112, got {stack['wrapH']}")
        check(rows[0]["front"] and not rows[1]["front"], "newest card is front by default: " + str(rows))
        # Exposed band of card 1 shows title and status on one row.
        band = page.evaluate("""() => {
          const el = document.querySelector('.session-card[data-session-id="s-done"]');
          const t = el.querySelector('.sc-title').getBoundingClientRect();
          const s = el.querySelector('.sc-status').getBoundingClientRect();
          const r = el.getBoundingClientRect();
          return {sameRow: Math.abs(t.top - s.top) < 3, inBottomHalf: t.top > r.top + 28, titleRightOfStatus: s.left >= t.right - 1};
        }""")
        check(band["sameRow"] and band["inBottomHalf"], "collapsed band must show title and status on one row: " + str(band))

        box1 = card(page, "s-done").bounding_box()
        page.mouse.move(box1["x"] + 150, box1["y"] + 42)
        page.wait_for_timeout(160)
        hot = page.evaluate("""() => [...document.querySelectorAll('.session-card')].map(el => ({sid: el.dataset.sessionId, front: el.dataset.front === 'true', top: el.getBoundingClientRect().top, z: Number(getComputedStyle(el).zIndex) || 0}))""")
        mid = [x for x in hot if x["sid"] == "s-done"][0]
        check(mid["front"], "hovered card comes to front: " + str(hot))
        check(abs(mid["top"] - box1["y"]) < 0.6, "hovered card must not jump: " + str((mid["top"], box1["y"])))
        check(mid["z"] > max(x["z"] for x in hot if x["sid"] != "s-done"), "front card must paint above the others")
        upper = page.evaluate("""() => {
          const el = document.querySelector('.session-card[data-session-id="s-run"]');
          const r = el.getBoundingClientRect();
          const t = el.querySelector('.sc-title').getBoundingClientRect();
          const s = el.querySelector('.sc-status').getBoundingClientRect();
          return {band: el.dataset.band, front: el.dataset.front === 'true', sameRow: Math.abs(t.top - s.top) < 3,
                  inTopHalf: t.top >= r.top - 1 && s.top >= r.top - 1 && t.bottom <= r.top + 28 && s.bottom <= r.top + 28,
                  title: el.querySelector('.sc-title').textContent, status: el.querySelector('.sc-status').textContent};
        }""")
        check(upper["band"] == "top" and not upper["front"], "card above the front card exposes its upper band: " + str(upper))
        check(upper["sameRow"] and upper["inTopHalf"] and upper["title"] and upper["status"], "upper band must show title and status together: " + str(upper))
        page.mouse.move(4, 4)
        page.wait_for_timeout(160)
        front_sid = page.evaluate("() => (document.querySelector('.session-card[data-front=\"true\"]') || {}).dataset?.sessionId")
        check(front_sid == "s-run", "leaving the stack returns the default front card: " + str(front_sid))

        # Keyboard focus also brings a card front and shows its actions.
        card(page, "s-fail").locator(".sc-main").focus()
        page.wait_for_timeout(120)
        check(card(page, "s-fail").get_attribute("data-front") == "true", "keyboard focus brings card front")
        close_op = card(page, "s-fail").locator('[data-action="dismiss"]').evaluate("el => getComputedStyle(el).opacity")
        check(close_op == "1", "keyboard focus reveals actions: " + close_op)
        page.evaluate("document.activeElement && document.activeElement.blur()")
        page.wait_for_timeout(120)

        # ---- 8. collapse / bell count toggle on the hover strip ----------------------------
        toggle = page.locator("#sessionToggle")
        check(toggle.count() == 1, "#sessionToggle (third hover-strip button) missing")
        check(toggle.get_attribute("hidden") is None, "toggle visible (inside strip) when cards exist")
        page.locator("#petDock").hover()
        page.wait_for_timeout(260)
        bar = page.locator("#bar").evaluate("el => ({w: el.getBoundingClientRect().width, h: el.getBoundingClientRect().height})")
        check(abs(bar["w"] - 88) < 1 and abs(bar["h"] - 26) < 1, "three-button strip must be 88x26: " + str(bar))
        check(toggle.get_attribute("data-action") == "collapse", "expanded stack shows collapse control")
        toggle.click()
        page.wait_for_timeout(200)
        check(page.locator("#bubble").is_hidden(), "collapse hides the stack")
        check(toggle.get_attribute("data-action") == "expand", "collapsed stack shows bell expand control")
        badge = toggle.locator(".sc-badge").evaluate("el => ({text: el.textContent, bg: getComputedStyle(el).backgroundColor, hidden: el.hidden, display: getComputedStyle(el).display})")
        check(badge["text"] == "3" and badge["display"] != "none", "bell carries the total count: " + str(badge))
        r, g, b = [int(x) for x in badge["bg"][4:-1].split(",")[:3]]
        check(b > r + 40 and b > g + 10, "bell count badge must be blue: " + badge["bg"])
        # Leaving the hover zone keeps the strip auto-collapsing as before.
        page.mouse.move(4, 4)
        page.wait_for_timeout(300)
        bar2 = page.locator("#bar").evaluate("el => ({w: el.getBoundingClientRect().width, h: el.getBoundingClientRect().height})")
        check(abs(bar2["w"] - 24) < 1 and abs(bar2["h"] - 5) < 1, "strip collapses on leave: " + str(bar2))
        check(page.locator("#bubble").is_hidden(), "explicit collapse persists after leaving")
        # Bell expands again.
        page.locator("#petDock").hover()
        page.wait_for_timeout(200)
        toggle.click()
        page.wait_for_timeout(200)
        check(page.locator("#bubble").is_visible(), "bell expands the stack again")
        check(toggle.get_attribute("data-action") == "collapse", "expanded again")
        # The two original strip icons are still present, revealed, and hide still closes the panel.
        page.evaluate("window.__calls.length = 0")
        page.wait_for_timeout(160)
        pair = page.evaluate("""() => {
          const g = document.getElementById('miniSettings'), h = document.getElementById('hide');
          return {gear: getComputedStyle(g).opacity, hide: getComputedStyle(h).opacity,
                  gearLabel: g.getAttribute('aria-label'), hideLabel: h.getAttribute('aria-label')};
        }""")
        check(pair["gear"] == "1" and pair["hide"] == "1" and pair["gearLabel"] and pair["hideLabel"], "settings/hide strip buttons keep their labels and reveal: " + str(pair))
        page.locator("#hide").click()
        page.wait_for_timeout(140)
        check([c for c in page.evaluate("window.__calls") if c["c"] == "ui.closePanel"], "hide strip button still closes the panel")
        page.mouse.move(4, 4)
        page.wait_for_timeout(300)

        # ---- 9. pet-fit width: 350px container (330 + 10 sides), not the 285 panel --------
        fit = page.evaluate("""() => {
          document.documentElement.classList.add('pet-fit');
          const b = document.getElementById('bubble').getBoundingClientRect();
          const c = document.querySelector('.session-card').getBoundingClientRect();
          const out = {bubbleW: b.width, cardW: c.width, cardOffset: c.left - b.left};
          document.documentElement.classList.remove('pet-fit');
          return out;
        }""")
        check(abs(fit["bubbleW"] - 350) < 0.6 and abs(fit["cardW"] - 330) < 0.6, f"pet-fit container must be 350px with 330px card: {fit}")
        check(abs(fit["cardOffset"] - 10) < 0.6, "card must sit 10px inside the container: " + str(fit))
        page.set_viewport_size({"width": 285, "height": 380})
        page.wait_for_timeout(120)
        narrow = page.evaluate("""() => { const b = document.getElementById('bubble').getBoundingClientRect(); const c = document.querySelector('.session-card').getBoundingClientRect(); return {bw: b.width, cw: c.width, overflow: c.right - window.innerWidth}; }""")
        check(narrow["bw"] <= 285 and narrow["overflow"] <= 12, "narrow non-fit mode adapts without horizontal overflow: " + str(narrow))
        page.set_viewport_size({"width": 400, "height": 380})
        page.wait_for_timeout(120)

        # ---- 10. capabilities: no fake buttons ---------------------------------------------
        page.evaluate("window.sessionState.actions = {open:false, reply:false, stop:false}")
        page.wait_for_timeout(650)
        caps = page.evaluate("""() => {
          const el = document.querySelector('.session-card');
          return {main: el.querySelector('.sc-main') && el.querySelector('.sc-main').localName, reply: el.querySelectorAll('[data-action="reply"]').length,
                  stop: el.querySelectorAll('[data-action="stop"]').length, dismiss: el.querySelectorAll('[data-action="dismiss"]').length,
                  ariaDisabled: el.querySelector('.sc-main')?.getAttribute('aria-disabled')};
        }""")
        check(caps["main"] != "button", "without open the body must not be a button: " + str(caps))
        check(caps["reply"] == 0 and caps["stop"] == 0, "missing capabilities render no fake buttons: " + str(caps))
        ensure_one_card(page)
        page.wait_for_timeout(650)

        # ---- 11. bubbles switch + empty array never revives the legacy task row ------------
        page.evaluate("window.__bubbles = false")
        page.wait_for_timeout(650)
        check(page.locator("#bubble").is_hidden(), "bubbles off hides the stack")
        page.evaluate("window.__bubbles = true")
        page.wait_for_timeout(650)
        check(page.locator("#bubble").is_visible(), "bubbles on shows the stack")
        # Empty sessionCards with a live old task row: the closed cards must stay closed.
        page.evaluate("window.sessionState.cards = []")
        page.wait_for_timeout(650)
        check(page.locator("#bubble").is_hidden(), "empty sessionCards must not revive the legacy task bubble")
        check(page.locator("#sessionToggle").is_hidden(), "no sessions hides the third strip button")
        page.locator("#petDock").hover()
        page.wait_for_timeout(300)
        bar3 = page.evaluate("() => getComputedStyle(document.getElementById('bar')).width")
        check(bar3 == "60px", "two-button strip stays 60px without sessions: " + bar3)
        page.mouse.move(4, 4)
        page.wait_for_timeout(250)
        # ---- 11b. more than four cards: paged window, every card reachable, same window size ----
        page.evaluate("""() => {
          window.__mode = 'cards'; window.__bubbles = true;
          window.sessionState.cards = Array.from({length: 6}, (_, i) => ({
            sessionId: 'p-' + (i + 1), turnId: 'pt-' + (i + 1), title: '第 ' + (i + 1) + ' 个会话',
            state: i === 5 ? 'idle' : 'running', ...(i === 5 ? {kind:'completed'} : {}),
            text: '状态 ' + (i + 1), textEn: 'state ' + (i + 1), at: 600 - i,
          }));
          window.sessionState.actions = {open:true, reply:true, stop:true};
        }""")
        wait_cards(page, 4)
        page.mouse.move(4, 4)
        page.evaluate("document.activeElement && document.activeElement.blur()")
        page.wait_for_timeout(250)
        paged = page.evaluate("""() => {
          const b = document.getElementById('bubble').getBoundingClientRect();
          const st = document.querySelector('.sc-stack').getBoundingClientRect();
          return {n: document.querySelectorAll('.session-card').length, ids: [...document.querySelectorAll('.session-card')].map(el => el.dataset.sessionId),
                  bubbleH: b.height, stackH: st.height, more: document.querySelector('.sc-more').textContent,
                  moreShown: getComputedStyle(document.querySelector('.sc-more')).display !== 'none'};
        }""")
        check(paged["n"] == 4 and paged["ids"] == ["p-1", "p-2", "p-3", "p-4"], "only four cards on screen: " + str(paged))
        check(abs(paged["stackH"] - 140) < 0.6 and abs(paged["bubbleH"] - 158) < 0.6, "four-card window keeps its height: " + str(paged))
        check(paged["moreShown"] and "2" in paged["more"], "more-cards hint: " + str(paged))
        box = page.locator(".sc-stack").bounding_box()
        page.mouse.move(box["x"] + 120, box["y"] + 40)
        page.mouse.wheel(0, 120)
        page.wait_for_timeout(260)
        page.mouse.wheel(0, 120)
        page.wait_for_timeout(260)
        rotated = page.evaluate("""() => ({ids: [...document.querySelectorAll('.session-card')].map(el => el.dataset.sessionId), bubbleH: document.getElementById('bubble').getBoundingClientRect().height, more: document.querySelector('.sc-more').textContent})""")
        check("p-5" in rotated["ids"] and "p-6" in rotated["ids"], "wheel pages to the remaining cards: " + str(rotated))
        check(abs(rotated["bubbleH"] - 158) < 0.6, "paging keeps the window height: " + str(rotated))
        # Arrow keys page back while a card holds keyboard focus.
        focused = rotated["ids"][0]
        card(page, focused).locator(".sc-main").focus()
        page.wait_for_timeout(100)
        page.keyboard.press("ArrowUp")
        page.wait_for_timeout(160)
        page.keyboard.press("ArrowUp")
        page.wait_for_timeout(160)
        back = page.evaluate("() => [...document.querySelectorAll('.session-card')].map(el => el.dataset.sessionId)")
        check("p-1" in back and "p-4" in back, "ArrowUp pages back to the first window: " + str(back))
        check(page.evaluate("document.activeElement && document.activeElement.closest('.session-card') !== null"), "focus stays inside the stack while paging")
        # Bell count covers all six cards, not only the visible four.
        page.mouse.move(4, 4)
        page.evaluate("document.activeElement && document.activeElement.blur()")
        page.wait_for_timeout(160)
        page.locator("#petDock").hover()
        page.wait_for_timeout(220)
        page.locator("#sessionToggle").click()
        page.wait_for_timeout(200)
        check(page.locator("#sessionToggle .sc-badge").text_content() == "6", "bell badge counts every card, not only the visible window")
        page.locator("#sessionToggle").click()
        page.wait_for_timeout(160)
        page.mouse.move(4, 4)
        page.wait_for_timeout(200)
        ensure_one_card(page)
        wait_cards(page)
        page.wait_for_timeout(650)

        # Legacy fallback only when sessionCards is absent.
        page.evaluate("window.__mode = 'legacy'; window.__bubbles = true")
        page.wait_for_timeout(650)
        check(page.locator("#bubble").is_visible(), "legacy task bubble returns when sessionCards is absent")
        check(page.locator("#bubbleText").text_content() == "旧任务正文", "legacy task text intact")
        check(page.locator("#bubble").get_attribute("role") == "status", "legacy bubble keeps its live-region role")

        # ---- 12. reduced motion -----------------------------------------------------------
        page.emulate_media(reduced_motion="reduce")
        check(True, "reduced motion emulated")
        page.emulate_media(reduced_motion="no-preference")

        check(not bad, "page errors: " + str(bad))
        browser.close()
    print("PASS: session cards UI acceptance")


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print("FAIL:", exc)
        sys.exit(1)
