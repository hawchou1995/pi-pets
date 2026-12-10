"""Renderer acceptance: real pet button (click opens settings, 6px+ drag moves the window), side drag rail fallback, keyboard/menu entries, host contextmenu sentinel, bubbles, card grid, size slider, imports, edge docking against a faked screen work area (left/right/top flush via data-edge-x/y, right rail mirrored inside, top bubble clear of the expanded strip)."""
from pathlib import Path
import os, re
from playwright.sync_api import sync_playwright, expect

url = (Path(__file__).resolve().parents[1] / 'package/renderer/index.html').as_uri()
bar_width = "getComputedStyle(document.getElementById('bar')).width"
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv('CHROME_PATH') or None)
    page = browser.new_page(viewport={'width': 285, 'height': 380}, locale='zh-CN')
    errors, net = [], []
    page.on('pageerror', lambda err: errors.append(str(err)))
    # Nothing on this page may reach the network: cards show text/source labels, and every pet image
    # arrives as a data: URL, so any http(s) request is a defect.
    page.on('request', lambda r: net.append(r.url) if r.url.startswith(('http://', 'https://')) else None)
    page.add_init_script('''
      window.__pos = {x: 60, y: 40};
      try { Object.defineProperty(window, 'screenX', {configurable:true, get: () => window.__pos.x}); } catch (e) {}
      try { Object.defineProperty(window, 'screenY', {configurable:true, get: () => window.__pos.y}); } catch (e) {}
      // Playwright otherwise reports the 285px widget viewport as the entire physical display.
      for (const [key, value] of Object.entries({availLeft:-1920, availTop:-1000, availWidth:3840, availHeight:2080})) {
        Object.defineProperty(screen, key, {configurable:true, value});
      }
      // Simulated window.moveTo: records the requested screen coordinates and mirrors them into the
      // sampled screenX/screenY. A recorded call proves the renderer asked for a native move; it is
      // not proof that the real window moved.
      window.__moves = [];
      window.moveTo = (x, y) => { window.__moves.push([Number(x), Number(y)]); window.__pos = {x:x, y:y}; };
      // Two cards: one carries its own description, one has none and must fall back to its source.
      window.petsFixture = [
        {id:'sprout', name:'Moss', revision:'builtin', source:'builtin', description:'圆滚滚的苔藓团子，喜欢晒太阳。'},
        {id:'boba', name:'Boba', revision:'r1', source:'petdex'},
      ];
      // The size lives on the host, so window.name stands in for the persisted host value: a reload
      // can only show the old percentage if the renderer takes it back from pet.state.size.
      window.sample = {size:Number(window.name)||100,active:'sprout',pets:window.petsFixture,bubbles:true,openRequest:0,task:{state:'idle',text:'',at:0},delegation:{running:null,notice:null}};
      window.calls = []; window.hideFails = false;
      window.pluginBridge = {invoke: async (c,p) => {
        window.calls.push(c);
        if(c==='ui.revealView') {window.reveals=(window.reveals||[]).concat(p.viewId);return true;}
        if(c==='app.getAppearance') return {locale:'zh-CN'};
        if(c==='pet.attach') return {openBook:false,openRequest:sample.openRequest};
        if(c==='pet.state') return sample;
        if(c==='pet.bubbles') {sample.bubbles=p.enabled; return true;}
        if(c==='pet.choose') {sample.active=p.id; return true;}
        if(c==='pet.size') { if(!(Number.isInteger(p.percent)&&p.percent>=60&&p.percent<=150)) throw Error('percent must be an integer in 60..150'); sample.size=p.percent; window.name=String(p.percent); return true; }
        if(c==='ui.closePanel') { if(window.hideFails) throw Error('host has no ui.closePanel'); return true; }
      // Synthetic sheet: 8 columns x 192px and 9 rows x 208px, i.e. exactly the 1536x1872 atlas the
      // renderer assumes (background-size 800% for 8 columns, 9 rows of 208px). Each idle frame of
      // row 0 carries its own opaque colour, so a card canvas frozen on frame 0 keeps one RGBA while
      // a live ticker cycles through six distinct ones.
      if(c==='pet.image') { if(!window.__atlas){
        const cv=document.createElement('canvas'); cv.width=8*192; cv.height=9*208;
        const g=cv.getContext('2d'); g.fillStyle='#333f3a'; g.fillRect(0,0,cv.width,cv.height);
        ['#c9463f','#c9a03f','#4fae57','#3f7fc9','#8a4fc9','#c93f93'].forEach((fill,i)=>{g.fillStyle=fill;g.fillRect(i*192,0,192,208);});
        window.__atlas=cv.toDataURL();
      } return window.__atlas; }
        if(c==='pet.import') {window.last=p;sample.job={token:'a',status:'error',message:'Bad archive'};return {token:'a'};}
        throw Error(c);
      }};''')
    page.clock.install()
    page.goto(url)
    page.clock.run_for(500)
    stage = page.locator('#stage')
    jump = re.compile(r'jump')
    expect(page.locator('#book')).to_be_hidden()
    expect(page.locator('#bubble')).to_be_hidden()
    expect(page.locator('#menu')).to_be_hidden()
    expect(page.locator('#grip, #name, #pose')).to_have_count(0)
    assert page.locator('#open').count() == 0
    expect(page.locator('#bar')).to_have_css('width', '24px')
    expect(page.locator('#bar')).to_have_css('height', '5px')
    expect(page.locator('#miniSettings')).to_have_css('opacity', '0')
    expect(page.locator('#miniSettings')).to_have_css('pointer-events', 'none')
    # The only native drag region is a separate rail beside the sprite: it never lies over the
    # pet, the white strip, the gear or the menu, is hidden while the menu/book is open,
    # and carries a localized tooltip. Book header and the mini strip keep client-side input.
    rail = page.locator('#rail')
    assert rail.count() == 1
    assert rail.get_attribute('title') == '拖动移动'
    css = (Path(__file__).resolve().parents[1] / 'package/renderer/style.css').read_text(encoding='utf-8')
    assert re.search(r'#petDock #rail \{[^}]*app-region: drag', css), 'rail must be the declared drag region'
    # Chromium exposes the computed alias; tolerate engines that omit the prefixed name.
    assert page.evaluate(
        "getComputedStyle(document.getElementById('rail')).getPropertyValue('-webkit-app-region')"
    ).strip() in ('drag', '')
    boxes = page.evaluate('''() => {
      const r = (id) => document.getElementById(id).getBoundingClientRect();
      const rail = r('rail'), fig = r('figure'), bar = r('bar'), gear = r('miniSettings');
      const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      return {offPet: rail.left >= fig.right - 0.5, overBar: hit(rail, bar), overGear: hit(rail, gear),
              insideWindow: rail.left >= 0 && rail.right <= window.innerWidth};
    }''')
    assert boxes == {'offPet': True, 'overBar': False, 'overGear': False, 'insideWindow': True}, boxes
    expect(page.locator('#miniSettings')).not_to_have_attribute('aria-haspopup', re.compile('.*'))
    assert page.locator('#miniSettings').get_attribute('aria-expanded') is None
    assert page.locator('#miniSettings').get_attribute('aria-controls') is None
    assert page.locator('#miniSettings').get_attribute('title') == '设置'
    assert page.locator('#miniSettings').get_attribute('aria-label') == '设置'
    assert page.locator('#pencil').count() == 0
    # The pet itself is the click target: a real button that declares the dialog it opens, instead
    # of a div with click handlers.
    figure = page.locator('#figure')
    assert figure.evaluate('el => el.tagName') == 'BUTTON'
    assert figure.get_attribute('type') == 'button'
    assert figure.get_attribute('aria-controls') == 'book'
    assert figure.get_attribute('aria-expanded') in (None, 'false'), figure.get_attribute('aria-expanded')
    box = figure.bounding_box()
    cx, cy = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
    # Mouse activation carries detail>=1, keyboard activation detail=0; both must reach one handler.
    page.evaluate("window.__details = []; document.getElementById('figure').addEventListener('click', e => window.__details.push(e.detail), true)")
    # Window focus alone (host refocus, drag start/stop) must never open the book any more.
    page.evaluate("dispatchEvent(new Event('blur')); dispatchEvent(new Event('focus'))")
    page.clock.run_for(500); expect(page.locator('#book')).to_be_hidden()
    # A plain left click on the pet (real pointer down/up, no travel) opens settings and never asks
    # the host to move the window.
    page.mouse.move(cx, cy); page.mouse.down(); page.mouse.up()
    page.clock.run_for(300)
    expect(page.locator('#book')).to_be_visible(); expect(page.locator('#rail')).to_be_hidden()
    assert page.evaluate('window.__details') == [1], page.evaluate('window.__details')
    assert page.evaluate('window.__moves.length') == 0, page.evaluate('window.__moves')
    page.keyboard.press('Escape'); expect(page.locator('#book')).to_be_hidden()
    page.clock.run_for(300); expect(page.locator('#rail')).to_be_visible()
    # A 3px wobble still counts as a click; the drag threshold is 6 CSS px.
    page.mouse.move(cx, cy); page.mouse.down(); page.mouse.move(cx + 3, cy + 2); page.mouse.up()
    page.clock.run_for(300)
    expect(page.locator('#book')).to_be_visible()
    assert page.evaluate('window.__moves.length') == 0, page.evaluate('window.__moves')
    page.keyboard.press('Escape'); expect(page.locator('#book')).to_be_hidden()
    page.clock.run_for(300)
    # Past 6 CSS px it is a window drag: the renderer asks the host for screen coordinates through
    # window.moveTo (simulated and recorded here — a recorded call is not proof the native window
    # moved) and the release must not open settings.
    page.mouse.move(cx, cy); page.mouse.down(); page.mouse.move(cx - 40, cy + 6, steps=8)
    page.clock.run_for(120)
    moves = page.evaluate('window.__moves')
    assert moves, 'drag past the 6 CSS px threshold must call window.moveTo'
    assert page.evaluate('window.__moves.every(m => m.length === 2 && Number.isFinite(m[0]) && Number.isFinite(m[1]))'), moves
    page.mouse.up(); page.clock.run_for(400)
    expect(page.locator('#book')).to_be_hidden(); expect(page.locator('#menu')).to_be_hidden()
    # Dragging out and back to the exact origin is still a drag; the button must stay inert.
    page.evaluate('window.__pos = {x: 60, y: 40}'); page.clock.run_for(600)
    page.mouse.move(cx, cy); page.mouse.down()
    page.mouse.move(cx - 60, cy + 12, steps=6); page.mouse.move(cx, cy, steps=6)
    page.mouse.up(); page.clock.run_for(400)
    expect(page.locator('#book')).to_be_hidden()
    # pointercancel, lost pointer capture and window blur during the press all abort the open.
    page.mouse.move(cx, cy); page.mouse.down()
    page.evaluate("document.getElementById('figure').dispatchEvent(new PointerEvent('pointercancel', {bubbles:true, cancelable:true, pointerId:1, pointerType:'mouse', isPrimary:true}))")
    page.mouse.move(cx - 30, cy + 20); page.mouse.up(); page.clock.run_for(400)
    expect(page.locator('#book')).to_be_hidden()
    page.mouse.move(cx, cy); page.mouse.down()
    page.evaluate("document.getElementById('figure').dispatchEvent(new PointerEvent('lostpointercapture', {bubbles:true, pointerId:1, pointerType:'mouse', isPrimary:true}))")
    page.mouse.move(cx - 30, cy + 20); page.mouse.up(); page.clock.run_for(400)
    expect(page.locator('#book')).to_be_hidden()
    page.mouse.move(cx, cy); page.mouse.down()
    page.evaluate("dispatchEvent(new Event('blur'))")
    page.mouse.up(); page.clock.run_for(400)
    expect(page.locator('#book')).to_be_hidden()
    # Keyboard activation: the click Chromium synthesizes for Enter/Space carries detail=0 and must
    # open the same settings, with no window move requested.
    page.mouse.move(3, 3); page.evaluate('window.__moves.length = 0; window.__details.length = 0')
    page.locator('#figure').focus(); page.keyboard.press('Enter'); page.clock.run_for(300)
    expect(page.locator('#book')).to_be_visible()
    assert page.evaluate('window.__details.length > 0 && window.__details.every(d => d === 0)'), page.evaluate('window.__details')
    assert page.evaluate('window.__moves.length') == 0, page.evaluate('window.__moves')
    page.keyboard.press('Escape'); expect(page.locator('#book')).to_be_hidden(); page.clock.run_for(300)
    page.evaluate('window.__details.length = 0')
    page.locator('#figure').focus(); page.keyboard.press('Space'); page.clock.run_for(300)
    expect(page.locator('#book')).to_be_visible()
    assert page.evaluate('window.__details.length > 0 && window.__details.every(d => d === 0)'), page.evaluate('window.__details')
    page.keyboard.press('Escape'); expect(page.locator('#book')).to_be_hidden(); page.clock.run_for(300)
    page.mouse.move(3, 3)
    page.evaluate('window.__moves.length = 0; window.__pos = {x: 60, y: 40}'); page.clock.run_for(1200)
    # The explicit host entry (openRequest) is what opens it.
    page.evaluate('sample.openRequest++'); page.clock.run_for(500)
    expect(page.locator('#book')).to_be_visible(); expect(page.locator('#heading')).to_have_text('宠物册')
    expect(page.locator('#rail')).to_be_hidden()
    page.keyboard.press('Escape'); expect(page.locator('#book')).to_be_hidden()
    page.clock.run_for(500); expect(page.locator('#book')).to_be_hidden()
    expect(page.locator('#rail')).to_be_visible()
    # book(false) hands focus back to the pet button itself (widget.js book()), never to the gear.
    expect(page.locator('#figure')).to_be_focused()
    # Pi Desktop's preload pops the native Window menu for any contextmenu that reaches window and
    # ignores defaultPrevented, so a window-level sentinel reproduces that host behaviour: the pet
    # and the white strip have to stop propagation or the user would see two stacked menus.
    page.evaluate("window.__ctx = []; window.addEventListener('contextmenu', e => window.__ctx.push((e.target && (e.target.id || e.target.tagName)) || '?'), false)")
    # Right-click on the pet is fully client-side: no native Window menu, only the two approved items.
    prevented = page.evaluate('''() => {
      const ev = new MouseEvent('contextmenu', {bubbles:true, cancelable:true});
      document.getElementById('figure').dispatchEvent(ev);
      return ev.defaultPrevented;
    }''')
    assert prevented, 'pet contextmenu default must be cancelled'
    assert page.evaluate('window.__ctx') == [], page.evaluate('window.__ctx')
    expect(page.locator('#menu')).to_be_visible()
    expect(page.locator('#menu [role=menuitem]')).to_have_count(2)
    expect(page.locator('#menuSettings')).to_have_text('设置')
    expect(page.locator('#menuHide')).to_have_text('隐藏')
    expect(page.locator('#menuSettings')).to_be_focused()
    page.keyboard.press('ArrowDown'); expect(page.locator('#menuHide')).to_be_focused()
    page.keyboard.press('ArrowUp'); expect(page.locator('#menuSettings')).to_be_focused()
    page.keyboard.press('Escape'); expect(page.locator('#menu')).to_be_hidden()
    expect(page.locator('#rail')).to_be_visible()
    expect(page.locator('#miniSettings')).to_be_focused()
    # Shift+F10 on a focused dock control is the keyboard equivalent of the right click.
    page.keyboard.press('Shift+F10'); expect(page.locator('#menu')).to_be_visible()
    expect(page.locator('#rail')).to_be_hidden()
    expect(page.locator('#menuSettings')).to_be_focused()
    # The focus rules the source actually implements: Tab leaves the menu without restoring focus
    # (menuClose(false)), while a blur with no relatedTarget keeps it open for assistive tech.
    page.keyboard.press('Tab'); expect(page.locator('#menu')).to_be_hidden()
    expect(page.locator('#rail')).to_be_visible()
    page.locator('#figure').focus(); page.keyboard.press('Shift+F10')
    expect(page.locator('#menuSettings')).to_be_focused()
    page.evaluate('document.activeElement.blur()'); page.clock.run_for(100)
    expect(page.locator('#menu')).to_be_visible()
    # Escape is the restoring close: the gear in the mini strip is the menu's focus host.
    page.keyboard.press('Escape'); expect(page.locator('#menu')).to_be_hidden()
    expect(page.locator('#rail')).to_be_visible()
    expect(page.locator('#miniSettings')).to_be_focused()
    # The white strip shares the same client menu and also keeps the event away from window.
    page.evaluate('window.__ctx.length = 0')
    strip = page.evaluate('''() => {
      const ev = new MouseEvent('contextmenu', {bubbles:true, cancelable:true});
      document.getElementById('bar').dispatchEvent(ev);
      return window.__ctx.slice();
    }''')
    assert strip == [], strip
    expect(page.locator('#menu [role=menuitem]')).to_have_count(2)
    page.keyboard.press('Escape'); expect(page.locator('#menu')).to_be_hidden()
    # A real right click on the dock opens exactly that one menu, still without reaching window.
    page.evaluate('window.__ctx.length = 0')
    page.locator('#petDock').click(button='right'); expect(page.locator('#menu')).to_be_visible()
    assert page.evaluate('window.__ctx') == [], page.evaluate('window.__ctx')
    expect(page.locator('#menu [role=menuitem]')).to_have_count(2)
    page.locator('#stage').click(position={'x': 4, 'y': 4}); expect(page.locator('#menu')).to_be_hidden()
    # The sentinel is live: the listener really is registered, so the empty observations above mean
    # "stopped at the dock" and not "no listener at all".
    page.evaluate("window.dispatchEvent(new MouseEvent('contextmenu', {bubbles:true, cancelable:true}))")
    assert page.evaluate('window.__ctx.length') == 1, page.evaluate('window.__ctx')
    # Let the travel segment triggered by the moveTo drags finish its three passes first, so the
    # hover gesture below starts from a clean stage.
    page.clock.run_for(3600)
    # Hover is one fixed gesture: a real entrance plays the hop clip exactly three passes (5 jump
    # frames x 3 on the 145ms ticker = 15 ticks) and then hands the pose back to the live state.
    page.locator('#figure').hover(); expect(stage).to_have_class(jump)
    expect(page.locator('#moss')).to_have_css('animation-iteration-count', '3')
    # Re-enter before the first Moss clip completes; the CSS animation must be a new instance.
    page.evaluate("""() => {
      window.firstMossBounce = document.getElementById('moss').getAnimations()
        .find(a => a.animationName === 'bounce');
      window.firstMossBounce.pause();
    }""")
    page.mouse.move(3, 3); page.locator('#figure').hover()
    assert page.evaluate("""() => document.getElementById('moss').getAnimations()
      .some(a => a.animationName === 'bounce' && a !== window.firstMossBounce)""")
    page.clock.run_for(1200); expect(stage).to_have_class(jump)
    page.clock.run_for(1200); expect(stage).not_to_have_class(jump)
    # Leaving mid-clip never truncates it: the three passes still finish with the pointer gone.
    page.mouse.move(3, 3)
    page.locator('#figure').hover(); page.clock.run_for(400); page.mouse.move(3, 3)
    expect(stage).to_have_class(jump)
    page.clock.run_for(2400); expect(stage).not_to_have_class(jump)
    # During a real task the same fixed clip runs; the task state and its bubble are untouched.
    page.evaluate("sample.task={state:'running',kind:'started',text:'导出报表：测试数据',at:Date.now()}")
    page.clock.run_for(500)
    expect(stage).to_have_attribute('data-state', 'running'); expect(page.locator('#bubble')).to_be_visible()
    page.locator('#figure').hover(); expect(stage).to_have_class(jump)
    page.clock.run_for(2400)
    expect(stage).not_to_have_class(jump)
    expect(stage).to_have_attribute('data-state', 'running')
    expect(page.locator('#bubble')).to_be_visible()
    # No idle/task transition replays it: the pointer never left and nothing restarts the hop.
    page.evaluate("sample.task={state:'idle',kind:'aborted',text:'',at:0}")
    page.clock.run_for(600); expect(stage).not_to_have_class(jump)
    # Reduced motion cancels an in-flight clip at once and never replays it once it is restored.
    page.mouse.move(3, 3)
    page.locator('#figure').hover(); page.clock.run_for(300)
    expect(stage).to_have_class(jump)
    page.emulate_media(reduced_motion='reduce')
    expect(stage).not_to_have_class(jump)
    expect(page.locator('#moss')).to_have_css('animation-name', 'none')
    page.emulate_media(reduced_motion='no-preference'); page.clock.run_for(600)
    expect(stage).not_to_have_class(jump)
    page.mouse.move(3, 3); page.clock.run_for(300)
    # Idle atlas keeps its own animation (row 0, six frames): successive ticks advance the column.
    # Reduced motion freezes it on the first column of the idle row instead of animating.
    page.evaluate("() => { sample.pets=[{id:'boba',name:'Boba',revision:'r1',source:'petdex'}]; sample.active='boba'; sample.task={state:'idle',text:'',at:0}; }")
    page.clock.run_for(700); expect(page.locator('#atlas')).to_be_visible()
    # Visibility only proves the element is unhidden: the 1536x1872 sheet is built and decoded
    # asynchronously and the 145ms ticker writes background-position on its own pass, so a bare
    # visibility wait can still read an empty position. Wait for the real data: URL, then advance
    # the fake clock (which is what drives the animation timers) until the first column lands.
    expect(page.locator('#atlas')).to_have_css('background-image', re.compile(r'^url\("data:image/'))
    column = "() => document.getElementById('atlas').style.backgroundPosition.split(' ')[0]"
    for _ in range(20):                              # bounded wait: 20 ticks x 145ms
        if page.evaluate(column).endswith('%'):
            break
        page.clock.run_for(145)
    assert page.evaluate(column).endswith('%'), page.evaluate(column)
    first = page.evaluate(column); page.clock.run_for(300)
    assert page.evaluate(column) != first, (first, page.evaluate(column))
    page.emulate_media(reduced_motion='reduce'); page.clock.run_for(400)
    assert page.evaluate(column) == '0%', page.evaluate(column)
    page.clock.run_for(300); assert page.evaluate(column) == '0%', page.evaluate(column)
    page.emulate_media(reduced_motion='no-preference'); page.clock.run_for(300)
    # Directional travel: every motion segment plays its own run clip three times (8 frames x 3 =
    # 24 ticks of 145ms) on the imported sheet's rows (1 = right, 2 = left). Each trigger starts at
    # frame 0, a same-direction continuation never restarts it, and reduce draws none of it.
    page.evaluate('''() => {
      sample.pets = [{id:'boba', name:'Boba', revision:'r1'}];
      sample.active = 'boba';
      sample.task = {state:'running', kind:'tool', text:'导出报表：测试数据', at:Date.now()};
    }''')
    page.clock.run_for(600); expect(page.locator('#atlas')).to_be_visible()
    row = "() => document.getElementById('atlas').style.backgroundPosition.split(' ')[1]"
    page.clock.pause_at(page.evaluate('new Date(Date.now() + 1000).toISOString()'))

    def cells(n):
        # A 145ms window carries exactly one animation tick, so this gives a deterministic per-frame
        # sample of what the atlas is actually drawing.
        out = []
        for _ in range(n):
            page.clock.run_for(145)
            out.append((page.evaluate(row), page.evaluate(column)))
        return out

    def col_of(value):
        return round(float(value.rstrip('%')) * 7 / 100)

    def frame_idxs(samples, want):
        return [col_of(c) for r, c in samples if r == want]

    # One real hover entrance: the jump row (4 of 9 = 50%) draws frames [0..4] exactly three times,
    # and the very next tick is the running pose again (row 7 = 87.5%).
    figure_box = page.locator('#figure').bounding_box()
    page.mouse.move(figure_box['x'] + figure_box['width'] / 2, figure_box['y'] + figure_box['height'] / 2)
    hover_cells = cells(16)
    assert frame_idxs(hover_cells, '50%') == [i % 5 for i in range(15)], hover_cells
    assert hover_cells[-1][0] == '87.5%', hover_cells
    # Right travel: row 1 for 24 ticks from frame 0, one trigger for the whole continuous segment.
    # The pointer keeps travelling right through every window, so the finished clip must not be
    # restarted by the same-direction continuation: the tail windows show the running pose again.
    page.evaluate('window.__pos.x += 14')            # window dragged right
    run_r = []
    for i in range(27):
        if i:
            page.evaluate('window.__pos.x += 14')    # still moving the same way
        page.clock.run_for(145)
        run_r.append((page.evaluate(row), page.evaluate(column)))
        if i == 7:
            expect(stage).to_have_class(re.compile('walk'))
            assert 'walk-left' not in (stage.get_attribute('class') or '')
    assert frame_idxs(run_r, '12.5%') == [i % 8 for i in range(24)], run_r
    assert [r for r, _ in run_r[-2:]] == ['87.5%', '87.5%'], run_r
    # A reversal inside the same segment is a new trigger: it starts again at frame 0 of the left
    # run (row 2 = 25%) and plays its own three passes.
    page.evaluate('window.__pos.x -= 30')            # window dragged left
    run_l = []
    for i in range(27):
        if i:
            page.evaluate('window.__pos.x -= 14')    # still moving left
        page.clock.run_for(145)
        run_l.append((page.evaluate(row), page.evaluate(column)))
        if i == 7:
            assert 'walk-left' in (stage.get_attribute('class') or '')
    assert frame_idxs(run_l, '25%') == [i % 8 for i in range(24)], run_l
    # Vertical-only travel keeps the last horizontal direction, and after the 360ms quiet gap the
    # left run is a new segment that starts at its own frame 0 again.
    page.clock.run_for(1200)
    page.evaluate('window.__pos.y += 11')
    vertical = cells(9)
    cols = frame_idxs(vertical, '25%')
    assert cols == [i % 8 for i in range(len(cols))] and len(cols) >= 6, vertical
    page.clock.run_for(4000)                         # the clip ends: back to the running pose
    assert page.evaluate(row) == '87.5%', page.evaluate(row)
    assert 'walk' not in (stage.get_attribute('class') or '')
    page.evaluate("sample.task = {state:'running', kind:'tool', text:'导出报表：测试数据', at:Date.now()}")
    page.clock.run_for(500)
    expect(stage).to_have_attribute('data-state', 'running')
    expect(page.locator('#bubble')).to_be_visible()
    # Reduced motion: the window may still travel, but no run clip is drawn or started, and
    # restoring it never replays a cancelled one.
    page.emulate_media(reduced_motion='reduce')
    page.evaluate('window.__pos.x += 21'); page.clock.run_for(400)
    assert page.evaluate(row) == '87.5%', page.evaluate(row)
    assert 'walk' not in (stage.get_attribute('class') or '')
    expect(stage).to_have_attribute('data-state', 'running')
    page.emulate_media(reduced_motion='no-preference'); page.clock.run_for(600)
    assert page.evaluate(row) == '87.5%', page.evaluate(row)
    page.clock.resume()
    # Hover strip: pet + bar is one continuous region that expands into a compact pill.
    page.mouse.move(3,3)  # the atlas exercise above intentionally left the pointer over the pet
    page.evaluate('document.activeElement && document.activeElement.blur()')
    page.wait_for_timeout(350); assert page.evaluate(bar_width) == '24px'
    page.locator('#petDock').hover()
    expect(page.locator('#miniSettings')).to_have_css('opacity', '1')
    expect(page.locator('#hide')).to_have_css('opacity', '1')
    page.wait_for_timeout(350); assert page.evaluate(bar_width) == '60px', page.evaluate(bar_width)
    # Two ~24px round hit targets 4px apart, centred in the pill: the gear and the minus keep a
    # <=30px centre distance and the same margin on both sides (no wide empty gap).
    pair = page.evaluate('''() => {
      const bar = document.getElementById('bar').getBoundingClientRect();
      const a = document.getElementById('miniSettings').getBoundingClientRect();
      const b = document.getElementById('hide').getBoundingClientRect();
      return {h: bar.height, a: [a.width, a.height], b: [b.width, b.height],
              gap: b.left - a.right, centres: (b.left + b.width / 2) - (a.left + a.width / 2),
              left: a.left - bar.left, right: bar.right - b.right,
              icons: [...document.querySelectorAll('#bar svg')].map((s) => [s.getAttribute('width'), s.getAttribute('height'), s.getAttribute('viewBox')])};
    }''')
    assert pair['a'] == [24, 24] and pair['b'] == [24, 24], pair
    assert 3 <= pair['gap'] <= 5 and pair['centres'] <= 30, pair
    assert abs(pair['left'] - pair['right']) <= 1 and pair['left'] <= 5, pair
    assert pair['h'] == 26, pair
    assert pair['icons'] == [['14', '14', '0 0 14 14'], ['14', '14', '0 0 14 14']], pair['icons']
    page.mouse.move(3, 3); page.wait_for_timeout(350); assert page.evaluate(bar_width) == '24px'
    # The gear is a plain settings entry: it opens the book directly and never shows the removed
    # new-chat hint (the host exposes no SDK entry for that), still without any chat call.
    page.locator('#petDock').hover(); page.locator('#miniSettings').click()
    page.clock.run_for(300)
    expect(page.locator('#book')).to_be_hidden()
    assert page.evaluate('window.reveals') == ['pi-pets-settings']
    expect(page.locator('#hint')).to_be_hidden()
    assert page.locator('#hint').text_content() == '', page.locator('#hint').text_content()
    assert [c for c in page.evaluate('window.calls') if 'chat' in c.lower()] == [], page.evaluate('window.calls')
    page.keyboard.press('Escape'); expect(page.locator('#book')).to_be_hidden()
    page.clock.run_for(300)
    # Hide calls the documented bridge channel and reports a failure locally.
    page.locator('#petDock').hover(); page.locator('#hide').click()
    page.clock.run_for(50)
    assert 'ui.closePanel' in page.evaluate('window.calls')
    expect(page.locator('#hint')).to_be_hidden()
    page.evaluate('window.hideFails = true')
    page.locator('#petDock').hover(); page.locator('#hide').click()
    expect(page.locator('#hint')).to_be_visible(); expect(page.locator('#hint')).to_have_text('未能隐藏浮窗。')
    # A failed close keeps the panel and returns focus to the pet button (widget.js hidePanel()).
    expect(page.locator('#figure')).to_be_focused()
    page.evaluate('window.hideFails = false')
    for state, kind, lead in [('running','started','摆尾开工！'),('running','tool','扑腾扑腾，接着干！'),('waiting','tool','停鳍等你。'),('review','completed','冒个泡，来交接啦！'),('failed','failed','哎呀，撞礁了。'),('idle','aborted','收鳍，这轮先停。')]:
        page.evaluate('([state,kind]) => { sample.task={state,kind,text:"导出报表：测试数据",at:Date.now()} }', [state,kind]); page.clock.run_for(500)
        expect(page.locator('#bubble')).to_be_visible(); expect(page.locator('#bubbleLead')).to_have_text(lead)
        expect(page.locator('#bubbleText')).to_have_text('导出报表：测试数据'); expect(page.locator('#stage')).to_have_attribute('data-state',state)
        page.clock.run_for(7000); expect(page.locator('#bubble')).to_be_visible()
        page.clock.run_for(600); expect(page.locator('#bubble')).to_be_hidden()
        page.clock.run_for(500); expect(page.locator('#bubble')).to_be_hidden()
    # ---- Subagent delegation row: one extra line inside the same bubble -------------------------
    # A running delegation has no 8s TTL: once the task row's own window has passed, the shared
    # bubble stays open and only the delegation row remains (the stale task row is hidden).
    page.evaluate("() => { sample.bubbles = true; sample.task = {state:'running',kind:'tool',text:'导出报表：测试数据',at:Date.now()};"
                  " sample.delegation = {running:{text:'子代理：1 个运行中',textEn:'Subagent: 1 running'},notice:null}; }")
    page.clock.run_for(500)
    expect(page.locator('#bubble')).to_be_visible()
    expect(page.locator('#delegation')).to_be_visible()
    expect(page.locator('#delegation')).to_have_text('子代理：1 个运行中')
    expect(page.locator('#delegation')).to_have_attribute('data-notice', 'running')
    expect(page.locator('#bubbleText')).to_be_visible()
    page.clock.run_for(9000)
    expect(page.locator('#bubble')).to_be_visible()
    expect(page.locator('#delegation')).to_be_visible()
    expect(page.locator('#bubbleText')).to_be_hidden()
    expect(page.locator('#bubbleLead')).to_be_hidden()
    # Polling never repaints the row: no child text mutation across ~6 polls, so the polite live
    # region cannot replay the same delegation line on every refresh.
    page.evaluate("window.__mut = 0; new MutationObserver((m) => { window.__mut += m.length; })"
                  ".observe(document.getElementById('bubble'), {childList:true, characterData:true, subtree:true})")
    page.clock.run_for(3000)
    assert page.evaluate('window.__mut') == 0, page.evaluate('window.__mut')
    # Approved contract: a run that is still in flight never hides a teammate's terminal notice. Both
    # rows live in the same span, one line each (running first, CSS white-space: pre-line), the span
    # keeps the running data-notice hook the existing styles read, and only the notice owns an 8s
    # window -- when its own at has passed, that one line is dropped while the running line, the task
    # row above it and the bubble switch stay exactly as they are.
    page.evaluate("() => { sample.delegation = {running:{text:'子代理：1 个运行中',textEn:'Subagent: 1 running'},"
                  " notice:{state:'review',text:'子代理：已完成',textEn:'Subagent: finished',at:Date.now()}}; }")
    page.clock.run_for(500)
    expect(page.locator('#bubble')).to_be_visible()
    expect(page.locator('#delegation')).to_be_visible()
    expect(page.locator('#delegation')).to_have_attribute('data-notice', 'running')
    both = page.locator('#delegation').text_content()
    assert both.split('\n') == ['子代理：1 个运行中', '子代理：已完成'], both
    assert page.evaluate("getComputedStyle(document.getElementById('delegation')).whiteSpace") == 'pre-line'
    page.clock.run_for(7000)
    both = page.locator('#delegation').text_content()
    assert both.split('\n') == ['子代理：1 个运行中', '子代理：已完成'], both
    expect(page.locator('#delegation')).to_have_attribute('data-notice', 'running')
    # notice.at + 8s is over: the notice line is gone, the running line keeps the row open, and a
    # later poll that still reports the same settled record never resurrects it.
    page.clock.run_for(1500)
    expect(page.locator('#delegation')).to_be_visible()
    expect(page.locator('#delegation')).to_have_text('子代理：1 个运行中')
    expect(page.locator('#delegation')).to_have_attribute('data-notice', 'running')
    expect(page.locator('#bubble')).to_be_visible()
    expect(page.locator('#bubbleText')).to_be_hidden()
    page.clock.run_for(1000)
    expect(page.locator('#delegation')).to_have_text('子代理：1 个运行中')
    # A terminal notice lives for the 8s after its own notice.at while a normal task row is up:
    # both rows are visible at once and the ordinary bubble keeps its own lead and text.
    page.evaluate("() => { sample.task = {state:'review',kind:'completed',text:'导出报表：测试数据',at:Date.now()};"
                  " sample.delegation = {running:null,notice:{state:'review',text:'子代理：已完成',textEn:'Subagent: finished',at:Date.now()}}; }")
    page.clock.run_for(500)
    expect(page.locator('#bubble')).to_be_visible()
    expect(page.locator('#bubbleLead')).to_have_text('冒个泡，来交接啦！')
    expect(page.locator('#bubbleText')).to_be_visible()
    expect(page.locator('#delegation')).to_have_text('子代理：已完成')
    expect(page.locator('#delegation')).to_have_attribute('data-notice', 'review')
    page.clock.run_for(7000); expect(page.locator('#delegation')).to_be_visible()
    # Re-arm the task row so the notice alone decides when the delegation row disappears.
    page.evaluate("sample.task = {state:'review',kind:'completed',text:'导出报表：测试数据',at:Date.now()}")
    page.clock.run_for(1500)
    expect(page.locator('#delegation')).to_be_hidden()
    expect(page.locator('#bubble')).to_be_visible()
    expect(page.locator('#bubbleText')).to_be_visible()
    # An unknown notice state is never guessed into the bubble.
    page.evaluate("() => { sample.task = {state:'idle',kind:'aborted',text:'',at:0};"
                  " sample.delegation = {running:null,notice:{state:'mystery',text:'???',textEn:'???',at:Date.now()}}; }")
    page.clock.run_for(500)
    expect(page.locator('#bubble')).to_be_hidden()
    expect(page.locator('#delegation')).to_be_hidden()
    # The existing bubble switch owns the new row too.
    page.evaluate("() => { sample.delegation = {running:{text:'子代理：1 个运行中',textEn:'Subagent: 1 running'},notice:null}; }")
    page.clock.run_for(500); expect(page.locator('#delegation')).to_be_visible()
    page.evaluate('sample.bubbles = false'); page.clock.run_for(500)
    expect(page.locator('#bubble')).to_be_hidden(); expect(page.locator('#delegation')).to_be_hidden()
    page.evaluate('sample.bubbles = true; sample.delegation = {running:null,notice:null}')
    page.clock.run_for(500); expect(page.locator('#bubble')).to_be_hidden()
    # The approved menu path opens the book for the import entries.
    page.locator('#petDock').click(button='right'); page.locator('#menuSettings').click()
    expect(page.locator('#book')).to_be_hidden()
    assert page.evaluate('window.reveals')[-1] == 'pi-pets-settings'
    page.locator('#figure').focus(); page.keyboard.press('Enter')
    expect(page.locator('#book')).to_be_visible()
    # Opening lands on the size slider, the first control of the book (widget.js book()).
    expect(page.locator('#petSize')).to_be_focused()
    # The book lists pets as cards (button[data-pet-id]) instead of the legacy <select id="pets">.
    page.evaluate('() => { sample.pets = petsFixture.slice(); sample.active = "sprout"; sample.size = 100; }')
    page.clock.run_for(700)
    assert page.locator('#pets').count() == 0
    cards = page.locator('#petGrid button[data-pet-id]')
    expect(cards).to_have_count(2)
    expect(page.locator('#petGrid button[data-pet-id="sprout"]')).to_have_attribute('aria-pressed', 'true')
    expect(page.locator('#petGrid button[data-pet-id="boba"]')).to_have_attribute('aria-pressed', 'false')
    own = page.locator('#petGrid button[data-pet-id="sprout"]').text_content()
    assert 'Moss' in own and '圆滚滚的苔藓团子，喜欢晒太阳。' in own, own
    fallback = page.locator('#petGrid button[data-pet-id="boba"]').text_content()
    assert 'Boba' in fallback and '苔藓' not in fallback, fallback
    # No description of its own means the card names the source; the site name is text, not a
    # fetched thumbnail (see the network assertion at the end of this run).
    assert re.search('petdex', fallback, re.I), fallback
    # The page already runs at the product's default 285x380 (see the page fixture at the top), so
    # no temporary viewport swap is needed: two cards must share one row and the book must not
    # scroll sideways, otherwise the dock coordinates measured earlier would drift too.
    grid = page.evaluate('''() => {
      const book = document.getElementById('book');
      const rects = [...document.querySelectorAll('#petGrid button[data-pet-id]')].map((c) => c.getBoundingClientRect());
      const tops = rects.map((r) => Math.round(r.top));
      const pad = parseFloat(getComputedStyle(book).paddingRight) || 0;
      return {n: rects.length, sameRow: new Set(tops).size === 1, tops,
              overflow: book.scrollWidth - book.clientWidth,
              inside: Math.max(...rects.map((r) => r.right)) <= book.getBoundingClientRect().right - pad + 0.5};
    }''')
    assert grid['n'] == 2 and grid['sameRow'] and grid['overflow'] <= 1 and grid['inside'], grid
    # The card thumbnail is a real canvas fed by pet.image: row 0 of the sheet, six frames, one
    # opaque colour per frame. A non-transparent centre proves the idle crop actually painted, and a
    # centre RGBA that differs between ticks proves the 160ms gallery ticker advances instead of
    # freezing on frame 0. The fake clock drives that interval, so no wall-clock sleep is involved.
    thumb = '#petGrid button[data-pet-id="boba"] .thumb canvas'
    expect(page.locator(thumb)).to_have_count(1)
    centre = (
        "() => { const c = document.querySelector('%s');"
        " if (!c || !c.width || !c.height) return null;"
        " const d = c.getContext('2d').getImageData(c.width >> 1, c.height >> 1, 1, 1).data;"
        " return [d[0], d[1], d[2], d[3]]; }" % thumb
    )
    painted = None
    for _ in range(20):
        page.clock.run_for(320)
        painted = page.evaluate(centre)
        if painted and painted[3] == 255:
            break
    assert painted and painted[3] == 255, ('boba card canvas must show an opaque idle frame', painted)
    frames = {tuple(painted)}
    for _ in range(4):
        page.clock.run_for(320)
        sample = page.evaluate(centre)
        assert sample and sample[3] == 255, sample
        frames.add(tuple(sample))
    assert len(frames) > 1, ('the card canvas must step through its idle frames', sorted(frames))
    # Reduced motion stops the ticker, so the same predicate collapses to one RGBA: three later
    # samples are all identical and the card never advances again.
    page.emulate_media(reduced_motion='reduce')
    frozen = set()
    for _ in range(3):
        page.clock.run_for(480)
        sample = page.evaluate(centre)
        assert sample and sample[3] == 255, sample
        frozen.add(tuple(sample))
    assert len(frozen) == 1, ('reduced motion must freeze the card thumbnail', sorted(frozen))
    # Hand the media query back in its default state for the rest of the run.
    page.emulate_media(reduced_motion='no-preference'); page.clock.run_for(320)
    # Choosing a card switches the pet and leaves the panel open.
    page.locator('#petGrid button[data-pet-id="boba"]').click()
    page.clock.run_for(700)
    expect(page.locator('#book')).to_be_visible()
    expect(page.locator('#petGrid button[data-pet-id="boba"]')).to_have_attribute('aria-pressed', 'true')
    expect(page.locator('#petGrid button[data-pet-id="sprout"]')).to_have_attribute('aria-pressed', 'false')
    assert page.evaluate('sample.active') == 'boba' and page.evaluate('window.calls.includes("pet.choose")')
    page.locator('#petGrid button[data-pet-id="sprout"]').click()
    page.clock.run_for(700)
    assert page.evaluate('sample.active') == 'sprout'
    # Size slider: input is live (the dock and the pet in front of it grow), change persists through
    # pet.size, the 60..150 range clamps, and #resetSize returns to the 100% default.
    size = page.locator('#petSize')
    assert size.get_attribute('type') == 'range', size.get_attribute('type')
    assert (size.get_attribute('min'), size.get_attribute('max')) == ('60', '150')
    assert size.input_value() == '100', size.input_value()
    assert re.fullmatch(r'100\s*%', page.locator('#sizeValue').text_content().strip())
    dock = "document.getElementById('petDock').getBoundingClientRect().width"
    front = "document.getElementById('figure').getBoundingClientRect().width"
    # #sizePreview is the in-panel slot beside the slider (the book covers the real dock): it holds
    # the selected pet's idle image and is scaled by the same percentage, so its visible size must
    # grow with the slider too.
    preview = "() => document.querySelector('#sizePreview .petMedia').getBoundingClientRect().width"
    expect(page.locator('#sizePreview .petMedia')).to_have_count(1)
    w100, f100, p100 = page.evaluate(dock), page.evaluate(front), page.evaluate(preview)
    assert w100 > 0 and f100 > 0 and p100 > 0, (w100, f100, p100)
    page.evaluate("() => { const s = document.getElementById('petSize'); s.value = '130'; s.dispatchEvent(new Event('input', {bubbles:true})); }")
    page.clock.run_for(200); page.wait_for_timeout(250)   # fake clock drives polls, real time the CSS transition
    assert re.fullmatch(r'130\s*%', page.locator('#sizeValue').text_content().strip())
    w130, f130, p130 = page.evaluate(dock), page.evaluate(front), page.evaluate(preview)
    assert 1.2 <= w130 / w100 <= 1.4, (w100, w130)
    assert 1.2 <= f130 / f100 <= 1.4, (f100, f130)
    assert 1.2 <= p130 / p100 <= 1.4, (p100, p130)
    assert 'pet.size' not in page.evaluate('window.calls'), 'input alone must not persist'
    page.evaluate("() => document.getElementById('petSize').dispatchEvent(new Event('change', {bubbles:true}))")
    page.clock.run_for(300)
    assert 'pet.size' in page.evaluate('window.calls') and page.evaluate('sample.size') == 130
    page.evaluate("() => { const s = document.getElementById('petSize'); s.value = '400'; s.dispatchEvent(new Event('input', {bubbles:true})); }")
    page.wait_for_timeout(250)
    assert page.locator('#petSize').input_value() == '150', page.locator('#petSize').input_value()
    assert re.fullmatch(r'150\s*%', page.locator('#sizeValue').text_content().strip())
    assert 1.4 <= page.evaluate(dock) / w100 <= 1.6, page.evaluate(dock)
    assert 1.4 <= page.evaluate(preview) / p100 <= 1.6, page.evaluate(preview)
    page.evaluate("() => { const s = document.getElementById('petSize'); s.value = '10'; s.dispatchEvent(new Event('change', {bubbles:true})); }")
    page.clock.run_for(300)
    assert page.locator('#petSize').input_value() == '60' and page.evaluate('sample.size') == 60
    page.click('#resetSize'); page.clock.run_for(900); page.wait_for_timeout(250)
    assert page.locator('#petSize').input_value() == '100' and page.evaluate('sample.size') == 100
    assert page.evaluate(dock) == w100, (w100, page.evaluate(dock))
    assert abs(page.evaluate(preview) - p100) < 0.5, (p100, page.evaluate(preview))
    # Leave a non-default size behind for the reload check at the end.
    page.evaluate("() => { const s = document.getElementById('petSize'); s.value = '130'; s.dispatchEvent(new Event('change', {bubbles:true})); }")
    page.clock.run_for(400)
    assert page.evaluate('sample.size') == 130
    page.locator('#bubbles').uncheck(); page.select_option('#source','codex'); page.fill('#code','boba'); page.click('#add')
    page.clock.run_for(500); expect(page.locator('#message')).to_have_text('Bad archive'); assert page.evaluate('last.source')=='codex'
    page.locator('#zip').set_input_files({'name':'test.zip','mimeType':'application/zip','buffer':b'zip'})
    for _ in range(20):
        if page.evaluate("window.last && last.kind === 'zip'"): break
        page.clock.run_for(100)
    assert page.evaluate('last.base64')=='emlw'
    page.keyboard.press('Escape'); expect(page.locator('#book')).to_be_hidden()
    expect(page.locator('#figure')).to_be_focused(); assert not errors, errors
    # A reload re-renders from pet.state alone: the stored 130% survives without local storage.
    page.goto(url); page.clock.run_for(1200); page.wait_for_timeout(250)
    expect(page.locator('#book')).to_be_hidden()
    for _ in range(40):
        if page.evaluate("document.getElementById('petSize').value") == '130': break
        page.clock.run_for(100)
    assert page.evaluate("document.getElementById('petSize').value") == '130', page.evaluate("document.getElementById('petSize').value")
    assert re.fullmatch(r'130\s*%', page.locator('#sizeValue').text_content().strip())
    assert 1.2 <= page.evaluate(dock) / w100 <= 1.4, (w100, page.evaluate(dock))
    assert 1.2 <= page.evaluate(front) / f100 <= 1.4, (f100, page.evaluate(front))
    # The reloaded book starts closed, so the preview slot beside the slider has no layout box at all
    # (a hidden book reports 0px). Open it with a real click on the pet first, then measure the
    # #sizePreview .petMedia width that the 130% scaling is supposed to grow.
    page.locator('#figure').click(); page.clock.run_for(300)
    expect(page.locator('#book')).to_be_visible()
    expect(page.locator('#sizePreview .petMedia')).to_have_count(1)
    assert 1.2 <= page.evaluate(preview) / p100 <= 1.4, (p100, page.evaluate(preview))
    assert net == [], net
    assert not errors, errors
    browser.close(); print('PASS: pet button click vs 6px drag threshold with recorded window.moveTo args, cancel/lost/blur abort, keyboard detail-0 open, explicit openRequest, side drag rail fallback, host contextmenu sentinel (pet/white strip stopPropagation, one client menu only), three-pass hover hop (jump row 4 frames [0..4] x3 per 145ms tick, animation-iteration-count 3) vs task and reduce with no post-restore replay, three-pass run clips from stubbed screenX/Y (row 1 right / row 2 left, frames [0..7] x3 = 24 ticks, reverse restarts at frame 0, same-direction continuation never restarts, vertical keeps the direction, quiet gap opens a new segment), idle atlas frames vs reduce, card canvas idle frames vs reduce, 285x380 two-card row without horizontal overflow, hover strip 24x5 to 60x26 with a balanced gear/minus pair (24px targets, 4px gap, 28px centres), gear opens the book directly with no new-chat hint, hide bridge with local failure and figure focus, all six bubble kinds expire, delegation row still visible past 8s, terminal notice 8s window over a live task row, unknown notice state ignored, bubbles switch hiding the delegation row, card grid with descriptions/source and press state, size slider live/precision/clamp/reset/reload persistence (preview measured inside the reopened book), no pet thumbnail network, import entries')

# ---- Edge docking: the pet is flush with the work-area edge the window has reached ----------------
# A second page carries its own fake display: a monitor whose origin is negative on both axes, so
# availLeft/availTop are real negative coordinates instead of the "no value" fallback, and window.__pos
# drives screenX/screenY the way a real drag would. Every assertion below reads real layout boxes: the
# #figure box - not the transparent sheet edges - has to land on the screen edge, and the ordinary
# centred/bottom layout has to come back unchanged once the window leaves the edge.
with sync_playwright() as pw2:
    browser2 = pw2.chromium.launch(executable_path=os.getenv('CHROME_PATH') or None)
    edge = browser2.new_page(viewport={'width': 285, 'height': 380}, locale='zh-CN')
    edge_errors = []
    edge.on('pageerror', lambda err: edge_errors.append(str(err)))
    edge.add_init_script('''
      window.__pos = {x: -1820, y: 160};
      try { Object.defineProperty(window, 'screenX', {configurable:true, get: () => window.__pos.x}); } catch (e) {}
      try { Object.defineProperty(window, 'screenY', {configurable:true, get: () => window.__pos.y}); } catch (e) {}
      // The work area of a secondary display that sits left of and above the primary one: both origin
      // fields are negative while 0 is still a legal coordinate once the fake is switched below.
      window.__avail = {availLeft:-1920, availTop:-40, availWidth:1920, availHeight:1040};
      for (const key of ['availLeft','availTop','availWidth','availHeight']) {
        try { Object.defineProperty(window.screen, key, {configurable:true, get: () => window.__avail[key]}); }
        catch (e) { Object.defineProperty(Object.getPrototypeOf(window.screen), key, {configurable:true, get: () => window.__avail[key]}); }
      }
      window.sample = {size:100,active:'sprout',pets:[{id:'sprout',name:'Moss',revision:'builtin',source:'builtin'}],
                       bubbles:true,openRequest:0,task:{state:'idle',text:'',at:0},delegation:{running:null,notice:null}};
      window.moves = []; window.hideFails = false;
      window.moveTo = (x, y) => { window.moves.push([Number(x), Number(y)]); window.__pos = {x:x, y:y}; };
      window.pluginBridge = {invoke: async (c,p) => {
        if(c==='app.getAppearance') return {locale:'zh-CN'};
        if(c==='pet.attach') return {openBook:false,openRequest:0};
        if(c==='pet.state') return sample;
        if(c==='pet.bubbles') {sample.bubbles=p.enabled; return true;}
        if(c==='pet.choose') {sample.active=p.id; return true;}
        if(c==='pet.size') {sample.size=p.percent; return true;}
        if(c==='ui.closePanel') { if(window.hideFails) throw Error('host has no ui.closePanel'); return true; }
        throw Error(c);
      }};
    ''')
    edge.clock.install()
    edge.goto(url)
    edge.clock.run_for(600)
    # The fake display is really in place; otherwise nothing below would mean anything.
    assert edge.evaluate('screen.availLeft') == -1920, edge.evaluate('screen.availLeft')
    assert edge.evaluate('innerWidth') == 285, edge.evaluate('innerWidth')
    MEASURE = '''() => {
      const r = (id) => document.getElementById(id).getBoundingClientRect();
      const stage = document.getElementById('stage'), css = getComputedStyle(stage);
      const fig = r('figure'), rail = r('rail'), bar = r('bar');
      return {edgeX: stage.getAttribute('data-edge-x'), edgeY: stage.getAttribute('data-edge-y'),
              state: stage.getAttribute('data-state'), cls: stage.getAttribute('class') || '',
              shiftX: getComputedStyle(document.getElementById('petDock')).marginLeft,
              left: fig.left, right: fig.right, top: fig.top, bottom: fig.bottom,
              railLeft: rail.left, railRight: rail.right,
              barTop: bar.top, barBottom: bar.bottom, barH: bar.height,
              padLeft: css.paddingLeft, padRight: css.paddingRight, padTop: css.paddingTop,
              w: innerWidth, h: innerHeight};
    }'''

    def look():
        return edge.evaluate(MEASURE)

    # Normal state: unchanged centred pet at the bottom, no edge attribute, no padding change, and the
    # edge layout stays decoupled from the task/gesture state of the stage.
    box = look()
    assert (box['edgeX'], box['edgeY']) == (None, None), box
    assert (box['padLeft'], box['padRight'], box['padTop']) == ('10px', '10px', '12px'), box
    assert abs((box['left'] + box['right']) / 2 - box['w'] / 2) <= 1, box
    assert abs(box['bottom'] - 350) <= 1, box            # 30px bottom padding, dock height 156
    assert box['state'] == 'idle' and 'jump' not in box['cls'] and 'walk' not in box['cls'], box
    # 2 CSS px inside the left edge is not the edge; 1 px inside is (the tolerance is 1 CSS px).
    edge.evaluate('window.__pos = {x: -1918, y: 160}'); edge.clock.run_for(300)
    assert look()['edgeX'] is None, look()
    edge.evaluate('window.__pos = {x: -1919, y: 160}'); edge.clock.run_for(300)
    box = look()
    assert box['edgeX'] == 'left' and box['edgeY'] is None, box
    assert abs(box['left']) <= 0.5, box                  # #figure box on the work-area left
    assert box['padLeft'] == '0px', box
    assert abs(box['bottom'] - 350) <= 1, box            # bottom layout unchanged while docked left
    # A host that lets the window travel past the edge is compensated: a 12px overshoot shows a 12px
    # inset, so the pet stays on the usable canvas instead of being pushed off-screen.
    edge.evaluate('window.__pos = {x: -1932, y: 160}'); edge.clock.run_for(300)
    box = look()
    assert box['edgeX'] == 'left', box
    assert abs(box['left'] - 12) <= 0.5, box
    assert box['shiftX'] == '12px', box
    # Right edge: the pet's box is flush with the right screen edge and the native drag rail mirrors
    # to the inside, so it is neither clipped nor over the pet.
    edge.evaluate('window.__pos = {x: -285, y: 160}'); edge.clock.run_for(300)
    box = look()
    assert box['edgeX'] == 'right', box
    assert abs(box['w'] - box['right']) <= 0.5, box
    assert (box['padRight'], box['padLeft']) == ('0px', '10px'), box
    assert box['railRight'] <= box['left'] + 0.5, box    # rail is fully left of the pet box
    assert 0 <= box['railLeft'] and box['railRight'] <= box['w'], box   # and inside the window
    # The expanded rail must grow away from the pet, not steal a strip of its hit area.
    edge.mouse.move(box['left'] + 40, box['top'] + 40)
    expect(edge.locator('#rail')).to_have_css('width', '10px')
    box = look()
    assert box['railRight'] <= box['left'] + 0.5, box
    # Top edge: the pet moves to the top with no top padding of its own.
    edge.evaluate('window.__pos = {x: -1200, y: -40}'); edge.clock.run_for(300)
    box = look()
    assert box['edgeY'] == 'top' and box['edgeX'] is None, box
    assert abs(box['top']) <= 0.5, box
    assert box['padTop'] == '0px', box
    # The bubble keeps its content and TTL and sits under the pet, clear of the expanded 26px strip.
    edge.evaluate("sample.task = {state:'running', kind:'tool', text:'导出报表：测试数据', at:Date.now()}")
    edge.clock.run_for(600)
    expect(edge.locator('#bubble')).to_be_visible()
    top_box = look()
    edge.mouse.move((top_box['left'] + top_box['right']) / 2, top_box['top'] + 40)
    expect(edge.locator('#petDock:hover')).to_have_count(1)
    expect(edge.locator('#bar')).to_have_css('height', '26px')
    top = edge.evaluate('''() => {
      const r = (id) => document.getElementById(id).getBoundingClientRect();
      const stage = document.getElementById('stage');
      return {figTop: r('figure').top, figBottom: r('figure').bottom,
              barTop: r('bar').top, barBottom: r('bar').bottom, barH: r('bar').height,
              bubbleTop: r('bubble').top, edgeY: stage.getAttribute('data-edge-y'),
              state: stage.getAttribute('data-state'),
              lead: document.getElementById('bubbleLead').textContent,
              text: document.getElementById('bubbleText').textContent};
    }''')
    assert top['barH'] == 26, top                        # the hover strip really unfolded
    assert top['figTop'] <= 0.5 and top['figBottom'] <= top['bubbleTop'], top
    assert top['bubbleTop'] >= top['barBottom'] - 0.5, top
    assert top['lead'] == '扑腾扑腾，接着干！' and top['text'] == '导出报表：测试数据', top
    # The edge attribute does not replace the task state the animations read.
    assert top['edgeY'] == 'top' and top['state'] == 'running', top
    # The hint row is under the strip as well, with the bubble gone (TTL rows still own their text).
    edge.evaluate("sample.task = {state:'idle', text:'', at:0}; window.hideFails = true")
    edge.clock.run_for(600)
    expect(edge.locator('#bubble')).to_be_hidden()
    edge.locator('#petDock').hover(); edge.locator('#hide').click()
    edge.clock.run_for(100); edge.wait_for_timeout(300)
    hint = edge.evaluate('''() => {
      const hint = document.getElementById('hint'), bar = document.getElementById('bar');
      return {top: hint.getBoundingClientRect().top, hidden: hint.hidden, text: hint.textContent,
              barBottom: bar.getBoundingClientRect().bottom, barH: bar.getBoundingClientRect().height};
    }''')
    assert hint['hidden'] is False and hint['text'] == '未能隐藏浮窗。', hint
    assert hint['barH'] == 26 and hint['top'] >= hint['barBottom'] - 0.5, hint
    edge.evaluate('window.hideFails = false')
    # Leaving the edge restores the normal layout exactly.
    edge.evaluate('window.__pos = {x: -1200, y: 200}'); edge.clock.run_for(300)
    box = look()
    assert (box['edgeX'], box['edgeY']) == (None, None), box
    assert (box['padLeft'], box['padRight'], box['padTop']) == ('10px', '10px', '12px'), box
    assert abs((box['left'] + box['right']) / 2 - box['w'] / 2) <= 1, box
    assert abs(box['bottom'] - 350) <= 1, box
    # The window is never confined to the reported work area: far outside it nothing snaps, and the
    # pet drag still asks the host for real screen coordinates, cross-display included.
    edge.evaluate('window.__pos = {x: -4000, y: 300}'); edge.clock.run_for(300)
    assert (look()['edgeX'], look()['edgeY']) == (None, None), look()
    edge.evaluate('window.__pos = {x: -1820, y: 160}; window.moves.length = 0')
    edge.clock.run_for(200)
    box = look()
    # The press starts on the right half of the pet and travels left, so the pointer never leaves the
    # viewport while the window itself is dragged outside the work area.
    edge.mouse.move(box['left'] + 130, box['top'] + 20); edge.mouse.down()
    edge.mouse.move(box['left'] + 130 - 140, box['top'] + 20, steps=6)
    edge.mouse.up(); edge.clock.run_for(400)
    moves = edge.evaluate('window.moves')
    assert moves and moves[-1][0] < -1920, moves          # dragged outside the work area: not clamped
    box = look()
    assert box['edgeX'] == 'left' and abs(box['left'] - 40) <= 1, box
    # 0 is a legal work-area coordinate and still docks; an unusable (zero-sized) work area never
    # activates anything, even with the window sitting exactly at 0,0.
    edge.evaluate('window.__avail = {availLeft:0, availTop:0, availWidth:1920, availHeight:1040};'
                  ' window.__pos = {x: 0, y: 400}')
    edge.clock.run_for(300)
    box = look()
    assert box['edgeX'] == 'left' and abs(box['left']) <= 0.5, box
    edge.evaluate('window.__avail = {availLeft:0, availTop:0, availWidth:0, availHeight:0};'
                  ' window.__pos = {x: 0, y: 0}')
    edge.clock.run_for(300)
    assert (look()['edgeX'], look()['edgeY']) == (None, None), look()
    assert not edge_errors, edge_errors
    browser2.close()
    print('PASS: edge docking against a faked screen.availLeft/availTop/availWidth (negative origin, 0 legal, zero size inert): 2px-inside is not the edge and 1px-inside is, left/right/top set the independent stage data-edge-x/data-edge-y and put the real #figure box on the screen edge with the matching padding dropped, a 12px overshoot is compensated by a shift, the right edge mirrors the native drag rail inside the window and off the pet, the top edge orders the pet above a bubble that keeps its lead/text/TTL and stays clear of the expanded 26px strip (hint row too), leaving restores the centred bottom layout with 12/10/30 padding, a window far outside the reported work area snaps nothing, and a cross-display window.moveTo target is never clamped')
