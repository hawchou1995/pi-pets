"""Renderer acceptance against a deterministic bridge. pip install playwright; playwright install chromium."""
from pathlib import Path
import os
from playwright.sync_api import sync_playwright, expect

url = (Path(__file__).resolve().parents[1] / 'package/renderer/index.html').as_uri()
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv('CHROME_PATH') or None)
    page = browser.new_page(viewport={'width': 285, 'height': 380}, locale='zh-CN')
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.add_init_script('''
      const sample = {active:'sprout', pets:[{id:'sprout',name:'Moss',revision:'builtin'}], bubbles:true,task:{state:'running',text:'导出报表：正在检查',at:Date.now()}};
      window.pluginBridge = {invoke: async (c,p) => {
        if(c==='app.getAppearance') return {locale:'zh-CN'};
        if(c==='pet.state') return sample;
        if(c==='pet.bubbles') {sample.bubbles=p.enabled; return true;}
        if(c==='pet.import') {window.last=p;sample.job={token:'a',status:'error',message:'Bad archive'};return {token:'a'};}
        throw Error(c);
      }};''')
    page.goto(url)
    expect(page.locator('#bubble')).to_have_text('导出报表：正在检查')
    expect(page.locator('#stage')).to_have_attribute('data-state','running')
    page.locator('#open').click(); expect(page.locator('#heading')).to_have_text('宠物册')
    page.locator('#bubbles').uncheck(); page.keyboard.press('Escape'); expect(page.locator('#bubble')).to_be_hidden()
    page.locator('#open').click(); page.select_option('#source','codex'); page.fill('#code','boba'); page.click('#add')
    expect(page.locator('#message')).to_have_text('Bad archive'); assert page.evaluate('last.source')=='codex'
    page.locator('#zip').set_input_files({'name':'test.zip','mimeType':'application/zip','buffer':b'zip'})
    page.wait_for_function("last.kind==='zip'"); assert page.evaluate('last.base64')=='emlw'
    page.keyboard.press('Escape'); expect(page.locator('#open')).to_be_focused(); assert not errors,errors
    browser.close(); print('PASS: renderer, locale, state bubble, keyboard, both import paths, failure feedback')
