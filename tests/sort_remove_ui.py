"""Offline browser integration for community order and explicit local removal."""
import os
from playwright.sync_api import sync_playwright, expect
from studio_ui import HOST, URL

MOCK = """
const base = pluginBridge.invoke;
pluginBridge.invoke = async (c,p) => {
  if(c === 'pet.remove') {
    fixture.calls.push([c,p]);
    if(fixture.failRemove) throw Error('disk full');
    fixture.settings.pets = fixture.settings.pets.filter(x=>x.id!==p.id);
    if(fixture.settings.active===p.id) fixture.settings.active='sprout';
    return structuredClone(fixture.settings);
  }
  const result = await base(c,p);
  if(c === 'pet.catalog' && p.sort) {
    if(p.sort === 'popular') await new Promise(r=>fixture.releaseSort=r);
    for(const i of result.items) i.name += ' '+p.sort;
  }
  return result;
};
"""

def run(page):
    page.goto(URL)
    # Install once before exercising the feature; setup above uses the real studio.
    page.evaluate("() => {"+MOCK+"}")
    el=page.locator
    def calls(channel):
        return page.evaluate("c=>fixture.calls.filter(x=>x[0]===c).map(x=>x[1])",channel)
    expect(el('#fields')).to_be_enabled()
    rid='af'*32  # real library identities are full SHA-256 hex strings, not display text
    page.evaluate("id=>{fixture.settings.pets[1].id=id; dispatchEvent(new Event('focus'))}",rid)
    cross=el('button[data-remove="'+rid+'"]')
    expect(cross).to_be_visible()
    assert not calls('pet.catalog')
    assert cross.evaluate("b=>!b.parentElement.closest('button') && b.parentElement.querySelector('button[data-id]')!==null")
    assert not el('[data-remove="sprout"]').count()
    cross.click()
    modal=page.get_by_role('dialog')
    expect(modal).to_contain_text('Raven')
    cancel=modal.get_by_role('button',name='Cancel',exact=True)
    expect(cancel).to_be_focused()
    page.keyboard.press('Escape')
    expect(modal).to_be_hidden()
    cross.focus()
    page.keyboard.press('Enter')
    expect(cancel).to_be_focused()
    page.keyboard.press('Enter')
    expect(modal).to_be_hidden()
    assert not calls('pet.remove') and not calls('pet.choose')
    page.evaluate("fixture.failRemove=true")
    cross.click()
    modal.get_by_role('button',name='Confirm',exact=True).click()
    expect(cross).to_be_visible()
    expect(el('#fields')).to_be_enabled()
    if modal.is_visible(): page.keyboard.press('Escape')
    page.evaluate("fixture.failRemove=false")
    cross.click()
    confirm=modal.get_by_role('button',name='Confirm',exact=True)
    confirm.focus()
    page.keyboard.press('Enter')
    expect(cross).to_have_count(0)
    assert calls('pet.remove')==[{'id':rid}]*2 and not calls('pet.choose')
    expect(el('[data-id=sprout]')).to_have_attribute('aria-pressed','true')
    el('[data-view=community]').click()
    expect(el('.entry h3')).to_have_text('petdex / demo / 0')
    el('#next').click()
    expect(el('.entry h3')).to_have_text('petdex / demo / 1')
    order=el('#sortBar')
    order.select_option('popular')
    page.wait_for_function("typeof fixture.releaseSort==='function'")
    order.select_option('installed')
    expect(el('.entry h3')).to_have_text('petdex / demo / 0 installed')
    page.evaluate("fixture.releaseSort()")
    expect(el('#prev')).to_be_disabled()
    expect(order).to_have_value('installed')
    el('[data-source=codex]').click()
    expect(el('.entry h3')).to_have_text('codex / demo / 0')
    assert 'sort' not in calls('pet.catalog')[-1]
    el('#query').fill('cat')
    el('#query').press('Enter')
    for key in ['created_at','likes','views']:
        order.select_option(key)
        expect(el('.entry h3')).to_have_text('codex / cat / 0 '+key)
        assert calls('pet.catalog')[-1]==dict(source='codex',query='cat',page=0,sort=key)
    assert not order.locator('option[value=installed]').count()
    # codex-pets.net publishes no download counter, so the page offers no download rank at all.
    assert not order.locator('option[value=downloads]').count()
    search=el('#query')
    search.fill('dog')
    el('[data-source=petdex]').click()
    expect(el('.entry h3')).to_have_text('petdex / cat / 0 installed')
    expect(search).to_have_value('dog')
    search.fill('')
    order.select_option('recent')
    expect(el('.entry h3')).to_have_text('petdex / cat / 0 recent')
    el('[data-source=codex]').click()
    expect(el('.entry h3')).to_have_text('codex / cat / 0 views')
    expect(search).to_have_value('')
    search.press('Enter')
    expect(el('.entry h3')).to_have_text('codex / demo / 0 views')
    assert calls('pet.catalog')[-1]==dict(source='codex',query='',page=0,sort='views')

if __name__=='__main__':
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.environ['CHROME_PATH'])
        page=browser.new_page(locale='en',viewport={'width':280,'height':720},reduced_motion='reduce')
        page.add_init_script(HOST)
        run(page)
        browser.close()
    print('PASS separate keyboard-accessible removal, safe focus, failure/retry, global-sort controls and stale response')
