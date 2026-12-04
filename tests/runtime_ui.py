"""Integration: unmodified PI plugin-host child + real Chromium. Upstream session events are fixtures."""
import json, os, subprocess, tempfile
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
        page.add_init_script('window.pluginBridge={invoke:(c,p)=>window.piTest(c,p||{})}');page.goto((root/'package/renderer/index.html').as_uri());page.click('#open')
        for env,name in [('PI_PETS_CODEX_ZIP','HappyDog Sample'),('PI_PETS_PETDEX_ZIP','Boba')]:
            page.locator('#zip').set_input_files(os.environ[env]);expect(page.locator('#message')).to_contain_text('已导入并切换： '+name,timeout=45000)
        page.fill('#code','npx codex-pet-installer add ikkun');page.click('#add');expect(page.locator('#message')).to_contain_text('已导入并切换： ikkun',timeout=60000)
        page.fill('#code','boba');page.click('#add');expect(page.locator('#message')).to_contain_text('已导入并切换： Boba',timeout=60000);page.keyboard.press('Escape');expect(page.locator('#atlas')).to_be_visible()
        def event(name,**kwargs):invoke(proc,'fixture.event',{'event':name,'sessionId':'sample','turnId':'test',**kwargs})
        event('session:turnStarted');event('session:userMessagePersisted',messageId='u1',record={'role':'user','id':'u1','content':'导出报表。'})
        expect(page.locator('#stage')).to_have_attribute('data-state','running');event('session:turnEnded',reason='completed',record={'id':'a1','role':'assistant','content':'已生成 3 张表'})
        expect(page.locator('#bubble')).to_contain_text('已生成 3 张表',timeout=8000);expect(page.locator('#bubble')).to_contain_text('导出报表')
        count=len(invoke(proc,'pet.state')['pets']);assert count==5,count;page.close();invoke(proc,'shutdown');proc.wait(timeout=5);proc=launch(data);s=invoke(proc,'pet.state');assert len(s['pets'])==count and next(x for x in s['pets'] if x['id']==s['active'])['name']=='Boba'
        print('PASS: official plugin-host IPC, two official ZIPs, two real codes, browser decode & select, correlated fixture task bubble, restart persistence')
    finally:
        browser.close()
        if proc.poll() is None:
            try:invoke(proc,'shutdown');proc.wait(timeout=5)
            finally:proc.kill()
