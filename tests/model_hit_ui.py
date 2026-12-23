"""Offline Chromium regression: test mouse delivery against known artwork, not the hit-test helper."""
import os
from base64 import b64encode
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

URL = (Path(__file__).resolve().parents[1] / "package/renderer/index.html").as_uri()
FIXTURE = """
window.sample = {active:'atlas-test', size:100, bubbles:true, openRequest:0,
  navigation:{newTask:false, settings:true},
  pets:[{id:'sprout', name:'Moss', revision:'builtin', source:'builtin'},
        {id:'atlas-test', name:'Fixture', revision:'11', source:'petdex'}],
  task:{state:'idle', text:'', at:0}, delegation:{running:null, notice:null}};
window.moves = []; window.moveTo = (x,y) => moves.push([x,y]);
window.hostMenus = 0; window.addEventListener('contextmenu', () => ++hostMenus);
const sheets = new Map();
function testSheet(rows) {
  if (!sheets.has(rows)) {
    const cv=document.createElement('canvas'); cv.width=1536; cv.height=208*rows;
    const g=cv.getContext('2d');
    for(let r=0; r<rows; r++) for(let c=0; c<7; c++) {
      const x=192*c + ((r+c+(rows===9)) % 2 ? 100 : 16), y=208*r+52;
      g.fillRect(x,y,76,100); g.clearRect(x+28,y+33,20,34);
    }
    sheets.set(rows,cv.toDataURL());
  }
  return sheets.get(rows);
}
window.openSettingsCalls = [];
window.revealViewCalls = [];
window.allCalls = [];
window.pluginBridge = {invoke: async (c,p) => {
  window.allCalls.push(c);
  if(c==='pet.state') return sample;
  if(c==='pet.settings') return {active:sample.active, size:sample.size, bubbles:sample.bubbles, pets:sample.pets};
  if(c==='pet.openSettings') { window.openSettingsCalls.push(p === undefined ? null : p); return {ok:true}; }
  if(c==='ui.revealView') {
    window.revealViewCalls.push(p === undefined ? null : p);
    const error = new Error('plugin does not declare a work panel view');
    error.code = 'NOT_FOUND';
    throw error;
  }
  if(c==='pet.attach') return {openBook:false,openRequest:0};
  if(c==='app.getAppearance') return {locale:'zh-CN'};
  if(c==='pet.image') return testSheet(Number(sample.pets[1].revision));
  return true;
}};
"""


def run(page):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.add_init_script(FIXTURE)
    page.goto(URL)
    atlas, figure = page.locator("#atlas"), page.locator("#figure")
    book, menu = page.locator("#book"), page.locator("#menu")
    expect(atlas).to_be_visible()
    # Pin the real painter so its 145 ms interval cannot advance mid-gesture.
    page.evaluate("clearInterval(anim)")

    def point(x, y):
        b = figure.bounding_box()
        return b["x"] + x*b["width"]/192, b["y"] + y*b["height"]/208

    def clicks(xy, solid):
        for button, panel in (("left", book), ("right", menu)):
            page.mouse.click(*xy, button=button)
            assert panel.is_visible() == solid, (button, xy, solid)
            if solid:
                if button == "left":
                    page.locator("#close").click()
                else:
                    page.keyboard.press("Escape")
            expect(panel).to_be_hidden()
        assert page.evaluate("hostMenus") == 0

    def drag(xy, solid):
        page.evaluate("moves.length=0")
        page.mouse.move(*xy); page.mouse.down()
        page.mouse.move(4, 12, steps=4); page.mouse.up()
        assert bool(page.evaluate("moves.length")) == solid, ("drag", xy, solid)
        expect(book).to_be_hidden()

    # Native frame size: adjacent columns are exactly one CSS pixel apart.
    viewport = page.viewport_size
    page.set_viewport_size({**viewport, "width": 288})
    native_size = page.add_style_tag(content="#petDock { width: 192px }")
    page.evaluate("paintAtlasFrame(0,0)")
    box = atlas.bounding_box()
    assert (box["width"], box["height"]) == (192, 208) and box == figure.bounding_box(), box
    assert all(box[k] == int(box[k]) for k in ("x", "y")), box
    # Read the rendered frame independently of the hit mask: outside/body and hole/body.
    png = atlas.screenshot(omit_background=True, scale="css")
    alphas = page.evaluate("""async b64 => {
      const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
      const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height;
      const ctx = cv.getContext('2d'); ctx.drawImage(img, 0, 0);
      return [15, 16, 63, 64].map(x => ctx.getImageData(x,100,1,1).data[3]);
    }""", b64encode(png).decode("ascii"))
    assert alphas == [0, 255, 0, 255], ("unexpected edge or hole pixels", alphas)
    clicks(point(15, 100), False)
    clicks(point(16, 100), True)

    # A press starting in the hole cannot become a click or drag when it re-enters paint.
    for release_x in (64, 75):
        page.evaluate("moves.length=0")
        figure.evaluate("""el => {
          delete el.dataset.press;
          el.addEventListener('pointerdown', e => {
            el.dataset.press = String(el.hasPointerCapture(e.pointerId));
          }, {once:true});
        }""")
        page.mouse.move(*point(63, 100)); page.mouse.down()
        assert figure.get_attribute("data-press") == "false", "hole press missed or captured"
        page.mouse.move(*point(release_x, 100)); page.mouse.up()
        assert page.evaluate("moves.length") == 0, ("drag started in hole", release_x)
        expect(book).to_be_hidden()
        expect(menu).to_be_hidden()
    native_size.evaluate("el => el.remove()")
    page.set_viewport_size(viewport)

    for rows in (11, 9):
        page.evaluate("(n)=>{sample.pets[1].revision=String(n);return render(sample)}", rows)
        for size in (60, 100, 150):
            page.evaluate("(v)=>{sample.size=v;applySize(v)}", size)
            for row, col in ((0, 0), (0, 1), (rows-1, 2), (3, 2)):
                page.evaluate("([r,c])=>paintAtlasFrame(r,c)", [row, col])
                left = 100 if (row + col + (rows == 9)) % 2 else 16
                clicks(point(left+10, 100), True)
                clicks(point(left+38, 100), False)  # transparent hole inside painted body
                clicks(point(left+65, 100), True)
                clicks(point(180 if left == 16 else 12, 100), False)
            # Capture only starts from paint, but must survive leaving the model.
            drag(point(left+10, 100), True)
            drag(point(left+38, 100), False)

    # Failed decode must not detach the mask from the still-visible previous image.
    decode_failed = page.evaluate("""async () => {
      const saved = pluginBridge.invoke;
      pluginBridge.invoke = (c, p) => c === 'pet.image' ? 'data:image/png;base64,AAAA' : saved(c,p);
      const state = {...sample, pets:sample.pets.map(p=>({...p,revision:'broken'}))};
      try { await render(state); return false; } catch { return true; }
      finally { pluginBridge.invoke = saved; }
    }""")
    assert decode_failed, "invalid image unexpectedly decoded"
    page.evaluate("paintAtlasFrame(0,1)")
    clicks(point(26, 100), True)
    clicks(point(54, 100), False)
    # A painted press followed by a frame change to transparent is not a click.
    page.evaluate("paintAtlasFrame(0,1)")  # 9-row fixture: left body
    xy = point(26, 100)
    page.mouse.move(*xy); page.mouse.down()
    page.evaluate("paintAtlasFrame(0,7)")  # entirely empty
    page.mouse.up(); expect(book).to_be_hidden()
    clicks(xy, False)
    for key in ("Enter", "Space"):
        figure.focus(); page.keyboard.press(key)
        expect(book).to_be_visible(); page.locator("#close").click()
    figure.focus(); page.keyboard.press("Shift+F10")
    expect(menu).to_be_visible(); page.keyboard.press("Escape")
    # New settings contract, exercised with navigation {newTask:false, settings:true}: the mini
    # strip button and the right-click menu entry each invoke pet.openSettings exactly once, stay
    # on this page (no settings.html?surface=widget, no #returnToPet) and close the menu only.
    def calls():
        return page.evaluate("window.openSettingsCalls.length")

    def stay():
        return page.evaluate("() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }")

    def stayed(marker, label):
        assert page.evaluate("() => window.__stay") == marker, (label, "navigated away")
        assert page.url == URL, (label, page.url)
        assert page.evaluate("window.moves.length") == moves_before, (label, "pet moved")
        expect(atlas).to_be_visible(); expect(book).to_be_hidden(); expect(menu).to_be_hidden()
        expect(page.locator("#hint")).to_be_hidden()

    def wait_open_settings(marker, before, label):
        page.wait_for_function("(n) => window.openSettingsCalls.length > n", arg=before, timeout=3000)
        assert calls() == before + 1, (label, calls(), before)
        stayed(marker, label)

    assert page.evaluate(
        "sample.navigation && sample.navigation.newTask === false && sample.navigation.settings === true"
    )
    moves_before = page.evaluate("window.moves.length")
    before = calls(); marker = stay()
    page.locator("#miniSettings").focus(); page.locator("#miniSettings").click()
    wait_open_settings(marker, before, "miniSettings")
    before = calls(); marker = stay()
    figure.focus(); page.keyboard.press("Shift+F10")
    expect(menu).to_be_visible()
    page.locator("#menuSettings").click()
    wait_open_settings(marker, before, "menuSettings")
    assert page.evaluate("window.revealViewCalls.length") == 0, page.evaluate("window.revealViewCalls")
    assert "session/create" not in page.evaluate("window.allCalls"), page.evaluate("window.allCalls")
    assert page.evaluate("window.hostMenus") == 0

    # Unadapted host fallback: missing navigation or {newTask:false, settings:false} keeps the
    # gear and attempts the legacy ui.revealView once from either entry. The bridge rejects it
    # like an unadapted PID 0.25.1 (sidebar views filtered), so only then is the short hint shown;
    # no openSettings, no page change and no pet movement.
    gear = page.locator("#miniSettings").inner_html()
    for label, setup in (
        ("settings:false", "sample.navigation = {newTask:false, settings:false}"),
        ("no navigation", "delete sample.navigation"),
    ):
        page.evaluate("() => { %s; return render(sample); }" % setup)
        assert page.locator("#miniSettings").inner_html() == gear, (label, "gear changed")
        for entry in ("miniSettings", "menuSettings"):
            before = calls()
            before_reveal = page.evaluate("window.revealViewCalls.length")
            moves_before = page.evaluate("window.moves.length")
            marker = stay()
            if entry == "miniSettings":
                page.locator("#petDock").hover(); page.locator("#miniSettings").click()
            else:
                figure.focus(); page.keyboard.press("Shift+F10")
                expect(menu).to_be_visible(); page.locator("#menuSettings").click()
            hint = page.locator("#hint")
            expect(hint).to_be_visible()
            assert page.evaluate("window.revealViewCalls.length") == before_reveal + 1, (
                label, entry, page.evaluate("window.revealViewCalls"))
            assert page.evaluate("window.revealViewCalls.at(-1)") == {"viewId": "pi-pets-settings"}, (
                label, entry, page.evaluate("window.revealViewCalls"))
            text = hint.text_content() or ""
            assert text == "未能打开，请点 PID 左侧「宠物设置」", (label, entry, text)
            assert calls() == before, (label, entry, "unexpected pet.openSettings", calls())
            assert page.evaluate("window.moves.length") == moves_before, (label, entry, "pet moved")
            assert page.evaluate("() => window.__stay") == marker, (label, entry, "navigated away")
            assert page.url == URL, (label, entry, page.url)
            expect(atlas).to_be_visible(); expect(book).to_be_hidden()
            if menu.is_visible():
                page.keyboard.press("Escape")
            expect(menu).to_be_hidden()
    page.evaluate("() => { sample.navigation = {newTask:false, settings:true}; return render(sample); }")
    assert page.locator("#miniSettings").inner_html() == gear
    page.mouse.move(3, 3)
    assert page.evaluate("window.hostMenus") == 0
    rail = page.locator("#rail").bounding_box()
    drag((rail["x"]+rail["width"]/2, rail["y"]+rail["height"]/2), True)

    page.evaluate("()=>{sample.active='sprout';return render(sample)}")
    expect(atlas).to_be_hidden()
    # Test an actual transformed SVG (not the old bounding box). Use its own user coordinates.
    page.evaluate("""moss.style.transform='translateY(-12px) rotate(12deg)'""")
    def svg_point(x, y):
        return page.evaluate("([x,y])=>{const p=new DOMPoint(x,y).matrixTransform(moss.getScreenCTM());return [p.x,p.y]}", [x,y])
    clicks(svg_point(52, 65), True)
    clicks(svg_point(8, 22), False)
    drag(svg_point(52, 65), True)
    drag(svg_point(8, 22), False)
    assert not errors, errors
    print("PASS: 8x9/8x11, three sizes, frame/skin changes, painted body/holes/padding, "
          "release on empty frame, captured drag, transformed Moss, keyboard/gear/rail")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROME_PATH") or None)
        try:
            run(browser.new_page(viewport={"width": 285, "height": 380}, reduced_motion="reduce"))
        finally:
            browser.close()
