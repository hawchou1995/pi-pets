"""Integration: unmodified PI plugin-host child + real Chromium. Upstream session events are fixtures."""
import json, os, subprocess, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
root=Path(__file__).resolve().parents[1]

def launch(data):
    proc=subprocess.Popen(['node',str(root/'tests/runtime_ipc.cjs'),data],stdin=subprocess.PIPE,stdout=subprocess.PIPE,encoding='utf-8')
    assert json.loads(proc.stdout.readline())['ready']; return proc

def invoke(proc,channel,payload=None):
    proc.stdin.write(json.dumps({'channel':channel,'payload':payload or {}})+'\n');proc.stdin.flush()
    r=json.loads(proc.stdout.readline());assert r['ok'],r
    if channel=='shutdown':proc.stdin.close()
    return r.get('result')

with tempfile.TemporaryDirectory(dir=os.getenv('PI_SCRATCH_DIR')) as data, sync_playwright() as pw:
    proc=launch(data);browser=pw.chromium.launch(executable_path=os.getenv('CHROME_PATH') or None)
    try:
        page=browser.new_page(viewport={'width':285,'height':380});page.expose_function('piTest',lambda c,p=None:invoke(proc,c,p))
        page.add_init_script('window.pluginBridge={invoke:(c,p)=>window.piTest(c,p||{})}');page.goto((root/'package/renderer/index.html').as_uri())
        expect(page.locator('#atlas')).to_be_visible(timeout=30000)
        original = invoke(proc,'pet.state')
        assert next(p for p in original['pets'] if p['id']==original['active'])['name']=='大肥鱼'
        # Size is host state: default 100, persisted by pet.size, and re-applied from pet.state.
        dock="document.getElementById('petDock').getBoundingClientRect().width";w100=page.evaluate(dock)
        assert original['size']==100,original.get('size')
        assert all(isinstance(p.get('source'),str) and p['source'] for p in original['pets']),original['pets']
        assert invoke(proc,'pet.size',{'percent':130}) is True
        assert invoke(proc,'pet.state')['size']==130
        page.wait_for_timeout(1400)
        assert page.locator('#sizeValue').text_content().strip()=='130%',page.locator('#sizeValue').text_content()
        w130=page.evaluate(dock);assert 1.2<=w130/w100<=1.4,(w100,w130)
        atlas=page.locator('#atlas')
        page.locator('#figure').hover()
        expect(atlas).to_have_css('background-position-y','50%',timeout=3500)  # jump row 4 of 9
        page.mouse.move(2,2)
        page.wait_for_timeout(300)
        expect(atlas).to_have_css('background-position-y','50%',timeout=300)
        expect(atlas).to_have_css('background-position-y','0%',timeout=3500)  # all three jumps finish
        # Window focus alone no longer opens the book (host refocus must stay inert); the explicit
        # click on the pet button is the only client-side entry.
        page.evaluate("dispatchEvent(new Event('blur'));dispatchEvent(new Event('focus'))");page.wait_for_timeout(600);expect(page.locator('#book')).to_be_hidden()
        page.locator('#figure').click();expect(page.locator('#book')).to_be_visible(timeout=15000)
        for env,name in [('PI_PETS_CODEX_ZIP','HappyDog Sample'),('PI_PETS_PETDEX_ZIP','Boba')]:
            page.locator('#zip').set_input_files(os.environ[env]);expect(page.locator('#message')).to_contain_text('已导入并切换： '+name,timeout=45000)
        page.fill('#code','npx codex-pet-installer add ikkun');page.click('#add');expect(page.locator('#message')).to_contain_text('已导入并切换： ikkun',timeout=60000)
        page.fill('#code','boba');page.click('#add');expect(page.locator('#message')).to_contain_text('已导入并切换： Boba',timeout=60000)
        # The book renders cards (button[data-pet-id]) instead of the legacy <select id="pets">: every
        # pet gets one card with its name, its press state, and either its own blurb or a source line.
        state=invoke(proc,'pet.state');assert page.locator('#pets').count()==0
        cards=page.locator('#petGrid button[data-pet-id]');assert cards.count()==len(state['pets']),cards.count()
        for pet in state['pets']:
            card=page.locator(f'#petGrid button[data-pet-id="{pet["id"]}"]');assert card.count()==1,pet
            text=card.text_content();assert pet['name'] in text,text
            assert card.get_attribute('aria-pressed')==('true' if pet['id']==state['active'] else 'false'),pet
            desc=(pet.get('description') or '').strip()
            if desc:assert desc in text,text
            # Neither official ZIP is guaranteed to carry a blurb, so a missing description only has
            # to leave the source label on the card; no description text is invented here.
            else:assert text.strip()!=pet['name'].strip(),text
        page.keyboard.press('Escape');expect(page.locator('#figure')).to_be_focused();expect(page.locator('#atlas')).to_be_visible()
        def event(name,**kwargs):invoke(proc,'fixture.event',{'event':name,'sessionId':'sample','turnId':'test',**kwargs})
        title=invoke(proc,'fixture.session')['title'];prompt='请把三个渠道的退货明细整理成表，并标注异常项。'
        assert title and title not in prompt,(title,prompt)
        event('session:turnStarted');event('session:userMessagePersisted',messageId='u1',record={'role':'user','id':'u1','content':prompt})
        expect(page.locator('#stage')).to_have_attribute('data-state','running');event('session:turnEnded',reason='completed',record={'id':'a1','role':'assistant','content':'已生成 3 张表'})
        bubble=page.locator('#bubble');expect(bubble).to_contain_text('已生成 3 张表',timeout=8000);expect(bubble).to_contain_text(title)
        bubble_text=bubble.inner_text();assert prompt not in bubble_text and '退货明细' not in bubble_text,bubble_text
        assert prompt not in page.locator('body').inner_text(),'原始 prompt 泄漏到界面'
        count=len(invoke(proc,'pet.state')['pets']);assert count==len(original['pets'])+4,count;page.close();invoke(proc,'shutdown');proc.wait(timeout=5);proc=launch(data);s=invoke(proc,'pet.state');assert len(s['pets'])==count and next(x for x in s['pets'] if x['id']==s['active'])['name']=='Boba' and s['size']==130,s['size']
        # Subagent delegation runs in its own synthetic session on the restarted child, so nothing
        # here is coupled to the imports or images above. Two same-name Task rows are published after
        # the anchored user message while the parent turn is still active, the parent turn then ends
        # with both still running, and the host settles those very delegationIds afterwards; only the
        # plugin's post-turn watcher can rewrite the same record, and it must never regress a
        # still-running row into the other row's terminal state.
        page2=browser.new_page(viewport={'width':285,'height':380});page2.expose_function('piTest',lambda c,p=None:invoke(proc,c,p))
        page2.add_init_script('window.pluginBridge={invoke:(c,p)=>window.piTest(c,p||{})}');page2.goto((root/'package/renderer/index.html').as_uri())
        expect(page2.locator('#atlas')).to_be_visible(timeout=30000)
        sid,tid,agent,synth='deleg','d1','explorer','把两个子代理的产出合并成复核清单。'
        def dstate():return invoke(proc,'pet.state')['delegation']
        def devent(name,**kwargs):invoke(proc,'fixture.event',{'event':name,'sessionId':sid,'turnId':tid,**kwargs})
        def drow(mid,delegationId,status,startedAt,completedAt=None):
            details={'delegationId':delegationId,'agent':agent,'status':status,'startedAt':startedAt}
            if completedAt is not None:details['completedAt']=completedAt
            return {'id':mid,'role':'tool','tool':{'name':'Task','callId':'call-'+mid,'status':'success','result':{'details':details}}}
        def wait_for(check,what,timeout=20.0):
            deadline=time.monotonic()+timeout
            while not check():
                if time.monotonic()>deadline:raise AssertionError(f'{what} not observed in {timeout}s: {dstate()}')
                page2.wait_for_timeout(200)
        def running():return dstate().get('running') or {}
        row=lambda:page2.locator('#delegation')
        assert dstate()=={'running':None,'notice':None},dstate()
        devent('session:turnStarted');devent('session:userMessagePersisted',messageId='du1',record={'role':'user','id':'du1','content':synth})
        # startedAt must be a realistic ms-epoch start: the tracker drops a running row whose host
        # startedAt is older than its 30 minute limit (package/lib/delegations.cjs RUNNING_LIMIT_MS).
        started=int(time.time()*1000)
        invoke(proc,'fixture.rows',{'rows':[drow('dt1','dl-1','running',started),drow('dt2','dl-2','running',started)]})
        # Contract shape first, then the real painted row: the count is per running delegation, so two
        # runs of the same agent name count 2 and neither of them is merged away.
        wait_for(lambda:running().get('text')==f'{title}：2 个子代理运行中','two same-name subagents running')
        assert set(dstate())=={'running','notice'} and set(running())=={'text','textEn'},dstate()
        assert running()['text']==f'{title}：2 个子代理运行中' and '2 subagents running' in running()['textEn'],running()
        expect(row()).to_be_visible(timeout=15000);expect(row()).to_have_attribute('data-notice','running',timeout=15000)
        expect(row()).to_contain_text('2 个子代理运行中',timeout=15000)
        devent('session:turnEnded',reason='completed')
        # The parent turn record is gone now; only the still-running rows keep the bubble row alive.
        expect(row()).to_contain_text('2 个子代理运行中',timeout=15000)
        assert running().get('text','')==f'{title}：2 个子代理运行中',dstate()
        # Same delegationId settled to completed after that turn ended: the record is rewritten, the
        # notice turns terminal, and the sibling row that is still running stays on screen as running.
        invoke(proc,'fixture.rows',{'rows':[drow('dt3','dl-1','completed',started,started+9000)]})
        wait_for(lambda:(dstate().get('notice') or {}).get('state')=='review','first delegation settled')
        notice=dstate()['notice'];assert set(notice)=={'state','text','textEn','at'} and isinstance(notice['at'],int),notice
        assert notice['text']==f'{title}：子代理 {agent} 已完成' and 'subagent explorer completed' in notice['textEn'],notice
        wait_for(lambda:running().get('text')==f'{title}：1 个子代理运行中','sibling still running')
        # Approved contract: the finished teammate is not hidden by the run that is still in flight.
        # The one row span carries both lines (running first), keeps the running style hook, and the
        # sibling count keeps counting the delegation that has not settled yet.
        def lines():return [l for l in row().text_content().split('\n') if l.strip()]
        expect(row()).to_have_attribute('data-notice','running',timeout=15000)
        wait_for(lambda:lines()==[running()['text'],notice['text']],'running row plus terminal notice on two lines')
        # Only the notice owns an 8s window, counted from its own at: when it closes, that one line goes
        # away for good and the still-running line keeps the row (and the bubble) on screen.
        deadline=time.monotonic()+14.0
        while lines()!=[running()['text']]:
            if time.monotonic()>deadline:raise AssertionError(f'notice line did not expire within its own 8s window: {row().text_content()!r}')
            page2.wait_for_timeout(250)
        expect(row()).to_be_visible();expect(row()).to_have_attribute('data-notice','running',timeout=15000)
        assert (dstate().get('running') or {}).get('text')==f'{title}：1 个子代理运行中',dstate()
        assert dstate()['notice']['state']=='review',dstate()
        # The last row settles to failed: running clears and that same row paints the failed notice.
        invoke(proc,'fixture.rows',{'rows':[drow('dt4','dl-2','failed',started,started+12000)]})
        wait_for(lambda:dstate()['running'] is None and (dstate().get('notice') or {}).get('state')=='failed','both delegations settled')
        expect(row()).to_have_attribute('data-notice','failed',timeout=15000)
        expect(row()).to_contain_text(f'{title}：子代理 {agent} 失败',timeout=15000)
        assert dstate()['notice']['text']==f'{title}：子代理 {agent} 失败' and row().text_content().strip()==dstate()['notice']['text']
        assert synth not in page2.locator('body').inner_text(),'子代理会话的原始 prompt 泄漏到界面'
        page2.close()
        print('PASS: official plugin-host IPC, window focus never opens settings while an explicit pet-button click does, two official ZIPs, two real codes, browser decode & select, card grid (names, own description or source label, aria-pressed), pet.size 130% applied live and across a real child restart, correlated fixture task bubble showing the host session title without leaking the raw prompt, restart persistence, subagent delegation in its own synthetic session (two same-name Task rows returned after the anchored user message and counted as 2 while the parent turn was active, both still running after the parent turn ended, the same delegation record settled to completed then failed by the plugin post-turn watcher; the settled teammate stayed visible next to the still-running sibling as two lines of the one row, and only its own notice line vanished 8s after its at while the running line kept the row up)')
    finally:
        browser.close()
        if proc.poll() is None:
            try:invoke(proc,'shutdown');proc.wait(timeout=5)
            finally:proc.kill()
