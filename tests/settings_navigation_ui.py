"""Real widget gestures for settings / new-task navigation.

Covers both #miniSettings and #menuSettings against a synthetic bridge: hosts with the
dedicated pet.newTask / pet.openSettings actions, and hosts where only the legacy
ui.revealView entry exists. Everything is local and no real host is required.
"""
import json
from session_cards_ui import INIT, URL, chrome_path, sync_playwright, wait_cards
from playwright.sync_api import expect

HINT_ZH = '未能打开，请点 PID 左侧「宠物设置」'
CREATE_FAILED_ZH = '未能打开新建任务'
HINT_EN = "Couldn't open. Use Pet Settings in the PID sidebar."
CREATE_FAILED_EN = "Couldn't open New task."

NAV_SETTINGS = {'newTask': False, 'settings': True}
NAV_BOTH = {'newTask': True, 'settings': True}
NAV_NONE = {'newTask': False, 'settings': False}


def open_page(browser, scenario):
    page = browser.new_page(viewport={'width': 420, 'height': 440}, locale=scenario.get('locale', 'zh-CN'))
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    script = INIT + '''
    (() => {
      const scenario = __SCENARIO__;
      window.__scenario = scenario;
      window.__opened = [];
      window.open = (...args) => { window.__opened.push(args); return null; };
      const original = window.pluginBridge.invoke;
      function outcome(name, fallback) {
        const mode = window.__scenario[name];
        if (mode === 'throw') throw new Error('host refused');
        if (mode === 'notfound') {
          const error = new Error('plugin does not declare a work panel view');
          error.code = 'NOT_FOUND';
          throw error;
        }
        if (mode === 'deferred') return new Promise((resolve) => { window.__navResolve = () => resolve({ok: true}); });
        if (mode === 'explicitFalse') return false;
        if (mode === 'okFalse') return {ok: false};
        if (mode === 'okTrue') return {ok: true};
        if (mode === 'true') return true;
        if (mode === 'void') return undefined;
        return fallback;
      }
      window.pluginBridge.invoke = async (c, p) => {
        const reply = await original(c, p);
        if (c === 'app.getAppearance' && window.__scenario.locale) return {locale: window.__scenario.locale};
        if (c === 'pet.state' && 'navigation' in window.__scenario) {
          if (window.__scenario.navigation === null) delete reply.navigation;
          else reply.navigation = window.__scenario.navigation;
        }
        if (c === 'pet.openSettings') return outcome('openSettings', {ok: true});
        if (c === 'pet.newTask') return outcome('newTask', {ok: true});
        if (c === 'ui.revealView') return outcome('reveal', true);
        return reply;
      };
    })();
    '''.replace('__SCENARIO__', json.dumps(scenario, ensure_ascii=False))
    page.add_init_script(script)
    page.goto(URL)
    wait_cards(page)
    return page, errors


def count(page, channel):
    return page.evaluate("(c) => window.__calls.filter(x => x.c === c).length", channel)


def payloads(page, channel):
    return page.evaluate("(c) => window.__calls.filter(x => x.c === c).map(x => x.p)", channel)


def channels(page):
    return page.evaluate("window.__calls.map(x => x.c)")


def wait_channel(page, channel, at_least):
    page.wait_for_function(
        "([c, n]) => window.__calls.filter(x => x.c === c).length >= n",
        arg=[channel, at_least],
        timeout=3000,
    )


def sync_state(page):
    page.evaluate("async () => { await render(await window.pluginBridge.invoke('pet.state')); }")


def settle(page):
    page.wait_for_timeout(90)


def gesture(page, entry, create=False):
    dock = page.locator('#petDock')
    dock.hover()
    page.wait_for_timeout(60)
    pos = dock.bounding_box()
    if entry == 'miniSettings':
        labels = ('New task', 'Settings') if page.evaluate("document.documentElement.lang") == 'en' else ('新建任务', '设置')
        page.wait_for_function(
            "([label]) => document.getElementById('miniSettings').getAttribute('aria-label') === label",
            arg=[labels[0] if create else labels[1]],
            timeout=2000,
        )
        page.locator('#miniSettings').click()
    else:
        page.locator('#bar').click(button='right', position={'x': 3, 'y': 13})
        expect(page.locator('#menu')).to_be_visible()
        page.locator('#menuSettings').click()
        expect(page.locator('#menu')).to_be_hidden()
    return pos


def check_page(page, marker, pos, label):
    dock = page.locator('#petDock')
    page.wait_for_timeout(80)
    assert page.url == URL, (label, page.url)
    assert page.evaluate('window.__stay') == marker, (label, 'navigated away')
    assert page.evaluate('window.__opened.length') == 0, (label, 'opened another page')
    assert 'session/create' not in channels(page), (label, channels(page))
    assert 'session/open' not in channels(page), (label, channels(page))
    assert dock.bounding_box() == pos, (label, pos, dock.bounding_box())
    expect(page.locator('#book')).to_be_hidden()
    expect(page.locator('#menu')).to_be_hidden()


def no_hint(page, label):
    expect(page.locator('#hint')).to_be_hidden()
    assert page.locator('#hint').text_content() == '', (label, page.locator('#hint').text_content())


def hint_text(page, label, expected):
    hint = page.locator('#hint')
    expect(hint).to_be_visible()
    assert hint.text_content() == expected, (label, hint.text_content(), expected)


def run():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=chrome_path(), headless=True)
        cases = []

        # Unadapted host with the legacy entry supported: both real gestures attempt
        # ui.revealView with the fixed view id, stay on the widget and hide the hint. This runs
        # first so the pre-fix renderer (which skipped revealView without the dedicated capability)
        # fails on the real gesture rather than on a later stale-hint check.
        page, errors = open_page(browser, {
            'navigation': NAV_NONE, 'newTask': 'throw', 'openSettings': 'okTrue', 'reveal': 'true',
        })
        marker = page.evaluate("() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }")
        for index, entry in enumerate(('miniSettings', 'menuSettings'), start=1):
            pos = gesture(page, entry)
            wait_channel(page, 'ui.revealView', index)
            settle(page)
            assert count(page, 'ui.revealView') == index, channels(page)
            assert payloads(page, 'ui.revealView')[-1] == {'viewId': 'pi-pets-settings'}, payloads(page, 'ui.revealView')
            no_hint(page, 'legacy success ' + entry)
            check_page(page, marker, pos, 'legacy success ' + entry)
        assert not errors, errors
        page.close()
        cases.append('unadapted host, legacy bridge accepted: both gestures call revealView once with fixed view id, no hint')

        # Adapted host: both fixed actions available. Pencil success stays on the widget and never
        # falls through to the settings entry; the dedicated settings action succeeds without a
        # repeated legacy revealView.
        page, errors = open_page(browser, {
            'navigation': NAV_BOTH, 'newTask': 'okTrue', 'openSettings': 'okTrue', 'reveal': 'notfound',
        })
        marker = page.evaluate("() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }")
        pos = gesture(page, 'miniSettings', create=True)
        wait_channel(page, 'pet.newTask', 1)
        settle(page)
        assert count(page, 'pet.newTask') == 1 and count(page, 'pet.openSettings') == 0, channels(page)
        assert count(page, 'ui.revealView') == 0, channels(page)
        no_hint(page, 'adapted pencil')
        check_page(page, marker, pos, 'adapted pencil')
        pos = gesture(page, 'menuSettings')
        wait_channel(page, 'pet.openSettings', 1)
        settle(page)
        assert count(page, 'pet.openSettings') == 1 and count(page, 'ui.revealView') == 0, channels(page)
        assert count(page, 'pet.newTask') == 1, channels(page)
        no_hint(page, 'adapted menu')
        check_page(page, marker, pos, 'adapted menu')
        assert not errors, errors
        page.close()
        cases.append('adapted both actions: pencil -> newTask only, menu -> openSettings once, no legacy call, no hint')

        # Dedicated settings-only host: the gear uses pet.openSettings once; no legacy call.
        page, errors = open_page(browser, {
            'navigation': NAV_SETTINGS, 'newTask': 'throw', 'openSettings': 'okTrue', 'reveal': 'throw',
        })
        marker = page.evaluate("() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }")
        for entry, expected in (('miniSettings', 1), ('menuSettings', 2)):
            pos = gesture(page, entry)
            wait_channel(page, 'pet.openSettings', expected)
            settle(page)
            assert count(page, 'pet.openSettings') == expected, channels(page)
            assert count(page, 'ui.revealView') == 0 and count(page, 'pet.newTask') == 0, channels(page)
            no_hint(page, 'dedicated ' + entry)
            check_page(page, marker, pos, 'dedicated ' + entry)
        assert not errors, errors
        page.close()
        cases.append('adapted settings-only: gear and menu call openSettings once, no legacy call, no hint')

        # Pencil failures (ok:false, explicit false, throw) never fall back to settings.
        for mode in ('okFalse', 'explicitFalse', 'throw'):
            page, errors = open_page(browser, {
                'navigation': NAV_BOTH, 'newTask': mode, 'openSettings': 'okTrue', 'reveal': 'true',
            })
            marker = page.evaluate("() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }")
            pos = gesture(page, 'miniSettings', create=True)
            wait_channel(page, 'pet.newTask', 1)
            settle(page)
            assert count(page, 'pet.newTask') == 1, channels(page)
            assert count(page, 'pet.openSettings') == 0 and count(page, 'ui.revealView') == 0, (mode, channels(page))
            hint_text(page, 'pencil ' + mode, CREATE_FAILED_ZH)
            check_page(page, marker, pos, 'pencil ' + mode)
            # A later settings success clears the old failure hint instead of leaving it to mislead.
            if mode == 'throw':
                pos = gesture(page, 'menuSettings')
                wait_channel(page, 'pet.openSettings', 1)
                settle(page)
                no_hint(page, 'stale hint cleared')
                check_page(page, marker, pos, 'stale hint cleared')
            assert not errors, errors
            page.close()
        cases.append('pencil ok:false / explicit false / throw: createFailed hint, no settings fallback')

        # Dedicated settings failure retries the legacy entry once for settings: ok:false, explicit
        # false and a rejected promise. A successful legacy retry clears the failure condition.
        for mode in ('okFalse', 'explicitFalse', 'throw'):
            page, errors = open_page(browser, {
                'navigation': NAV_SETTINGS, 'newTask': 'throw', 'openSettings': mode, 'reveal': 'true',
            })
            marker = page.evaluate("() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }")
            for index, entry in enumerate(('miniSettings', 'menuSettings'), start=1):
                pos = gesture(page, entry)
                wait_channel(page, 'ui.revealView', index)
                settle(page)
                assert count(page, 'pet.openSettings') == index, channels(page)
                assert count(page, 'ui.revealView') == index, channels(page)
                assert payloads(page, 'ui.revealView')[-1] == {'viewId': 'pi-pets-settings'}, payloads(page, 'ui.revealView')
                no_hint(page, 'fallback success ' + mode + ' ' + entry)
                check_page(page, marker, pos, 'fallback success ' + mode + ' ' + entry)
            assert not errors, errors
            page.close()
        cases.append('dedicated failure (ok:false / explicit false / throw): legacy revealView retried once, no hint on success')

        # Dedicated failure plus legacy failure: both attempted once, hint shown, nothing moves.
        for dedicated, legacy in (('okFalse', 'notfound'), ('throw', 'notfound'), ('explicitFalse', 'okFalse')):
            page, errors = open_page(browser, {
                'navigation': NAV_SETTINGS, 'newTask': 'throw', 'openSettings': dedicated, 'reveal': legacy,
            })
            marker = page.evaluate("() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }")
            for index, entry in enumerate(('miniSettings', 'menuSettings'), start=1):
                pos = gesture(page, entry)
                wait_channel(page, 'ui.revealView', index)
                settle(page)
                assert count(page, 'pet.openSettings') == index, channels(page)
                assert count(page, 'ui.revealView') == index, channels(page)
                hint_text(page, 'both failed ' + dedicated + '/' + legacy + ' ' + entry, HINT_ZH)
                check_page(page, marker, pos, 'both failed ' + entry)
            assert not errors, errors
            page.close()
        cases.append('dedicated + legacy both fail: hint shown, both entries used once each, page/position unchanged')

        # Unadapted host with the legacy entry supported: both real gestures call ui.revealView with
        # the fixed view id, stay on the widget, hide the hint and never touch the dedicated entry.
        for nav, label in ((NAV_NONE, 'settings:false'), (None, 'no navigation')):
            for reveal_mode in ('true', 'void', 'okTrue'):
                page, errors = open_page(browser, {
                    'navigation': nav, 'newTask': 'throw', 'openSettings': 'okTrue', 'reveal': reveal_mode,
                })
                marker = page.evaluate("() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }")
                for index, entry in enumerate(('miniSettings', 'menuSettings'), start=1):
                    pos = gesture(page, entry)
                    wait_channel(page, 'ui.revealView', index)
                    settle(page)
                    assert count(page, 'ui.revealView') == index, channels(page)
                    assert payloads(page, 'ui.revealView')[-1] == {'viewId': 'pi-pets-settings'}, payloads(page, 'ui.revealView')
                    assert count(page, 'pet.openSettings') == 0 and count(page, 'pet.newTask') == 0, channels(page)
                    no_hint(page, 'legacy success ' + label + ' ' + entry)
                    check_page(page, marker, pos, 'legacy success ' + label + ' ' + entry)
                assert not errors, errors
                page.close()
        cases.append('unadapted host, legacy bridge accepted (true/undefined/ok:true): revealView called once per gesture, no hint')

        # PID 0.25.1 without the companion filters sidebar views, so legacy revealView rejects with
        # NOT_FOUND. Every non-success shape (throw, explicit false, ok:false) shows the hint.
        for reveal_mode in ('notfound', 'throw', 'explicitFalse', 'okFalse'):
            page, errors = open_page(browser, {
                'navigation': NAV_NONE, 'newTask': 'throw', 'openSettings': 'okTrue', 'reveal': reveal_mode,
            })
            marker = page.evaluate("() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }")
            for index, entry in enumerate(('miniSettings', 'menuSettings'), start=1):
                pos = gesture(page, entry)
                wait_channel(page, 'ui.revealView', index)
                settle(page)
                assert count(page, 'ui.revealView') == index, channels(page)
                assert payloads(page, 'ui.revealView')[-1] == {'viewId': 'pi-pets-settings'}, payloads(page, 'ui.revealView')
                assert count(page, 'pet.openSettings') == 0 and count(page, 'pet.newTask') == 0, channels(page)
                hint_text(page, 'legacy failed ' + reveal_mode + ' ' + entry, HINT_ZH)
                check_page(page, marker, pos, 'legacy failed ' + reveal_mode + ' ' + entry)
            assert not errors, errors
            page.close()
        cases.append('unadapted PID 0.25.1 NOT_FOUND / throw / explicit false / ok:false: revealView attempted once, hint shown, page/position unchanged')

        # A visible failure hint is replaced when a later attempt succeeds, so it cannot be misread
        # as the new attempt failing.
        page, errors = open_page(browser, {
            'navigation': NAV_NONE, 'newTask': 'throw', 'openSettings': 'okTrue', 'reveal': 'notfound',
        })
        marker = page.evaluate("() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }")
        pos = gesture(page, 'miniSettings')
        wait_channel(page, 'ui.revealView', 1)
        settle(page)
        hint_text(page, 'stale before', HINT_ZH)
        page.evaluate("() => { window.__scenario.navigation = {newTask: false, settings: true}; window.__scenario.openSettings = 'okTrue'; }")
        sync_state(page)
        pos = gesture(page, 'menuSettings')
        wait_channel(page, 'pet.openSettings', 1)
        settle(page)
        no_hint(page, 'stale hint after success')
        check_page(page, marker, pos, 'stale hint after success')
        assert not errors, errors
        page.close()
        cases.append('previous failure hint cleared by a later successful navigation')

        # English copy stays short and explicit only on failure.
        page, errors = open_page(browser, {
            'navigation': NAV_NONE, 'newTask': 'throw', 'openSettings': 'okTrue', 'reveal': 'notfound',
            'locale': 'en-US',
        })
        page.wait_for_function("() => document.documentElement.lang === 'en'", timeout=2000)
        marker = page.evaluate("() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }")
        pos = gesture(page, 'miniSettings')
        wait_channel(page, 'ui.revealView', 1)
        settle(page)
        assert page.locator('#hint').text_content() == HINT_EN, page.locator('#hint').text_content()
        check_page(page, marker, pos, 'english legacy failure')
        assert not errors, errors
        page.close()
        cases.append('English failure hint')

        # New host shape: the renderer only consumes the boolean navigation.newTask. Hover before
        # the first state arrives keeps the gear; once the state announces newTask the first button
        # becomes the same small pencil with the Chinese hover/accessible name, a double click sends
        # one newTask call, and the right-click pet settings still never creates a task.
        page, errors = open_page(browser, {
            'newTask': 'deferred', 'openSettings': 'okTrue', 'reveal': 'notfound',
        })
        marker = page.evaluate("() => { window.__stay = (window.__stay || 0) + 1; return window.__stay; }")
        page.locator('#petDock').hover()
        page.wait_for_timeout(60)
        expect(page.locator('#gearIcon')).to_be_visible()
        expect(page.locator('#pencilIcon')).to_be_hidden()
        page.evaluate("() => { window.__scenario.navigation = {newTask: true, settings: true}; }")
        sync_state(page)
        expect(page.locator('#pencilIcon')).to_be_visible()
        expect(page.locator('#gearIcon')).to_be_hidden()
        assert page.locator('#miniSettings').get_attribute('aria-label') == '新建任务'
        assert page.locator('#miniSettings').get_attribute('title') == '新建任务'
        pos = page.locator('#petDock').bounding_box()
        page.evaluate("() => { const el = document.getElementById('miniSettings'); el.click(); el.click(); }")
        wait_channel(page, 'pet.newTask', 1)
        settle(page)
        assert count(page, 'pet.newTask') == 1, channels(page)
        assert count(page, 'pet.openSettings') == 0 and count(page, 'ui.revealView') == 0, channels(page)
        page.evaluate("() => window.__navResolve()")
        settle(page)
        assert count(page, 'pet.newTask') == 1, channels(page)
        no_hint(page, 'late pencil double click')
        check_page(page, marker, pos, 'late pencil double click')
        pos = gesture(page, 'menuSettings')
        wait_channel(page, 'pet.openSettings', 1)
        settle(page)
        assert count(page, 'pet.openSettings') == 1 and count(page, 'pet.newTask') == 1, channels(page)
        assert count(page, 'ui.revealView') == 0, channels(page)
        no_hint(page, 'menu after pencil')
        check_page(page, marker, pos, 'menu after pencil')
        assert not errors, errors
        page.close()
        cases.append('late navigation: gear before state, pencil after state with Chinese label, double click sends one newTask, menu never creates a task')

        browser.close()
        for line in cases:
            print('PASS', line)


if __name__ == '__main__':
    run()
