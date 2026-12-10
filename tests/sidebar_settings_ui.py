"""Offline Chromium acceptance for the global sidebar settings view (manifest id ``pi-pets-settings``).

    CHROME_PATH=<chromium> python tests/sidebar_settings_ui.py
    PI_PET_PACKAGE=<package dir> python tests/sidebar_settings_ui.py

Manifest: a view ``pi-pets-settings`` under ``contributes.views`` with placement sidebar, scope
global, title ``{"zh-CN": "宠物设置"}`` and entry ``renderer/settings.html``; ``permissions`` has
``ui.view``; the floating widget entry (``ui.shape: widget`` -> ``ui.panel: renderer/index.html``)
is untouched. Page: ``renderer/settings.html`` is driven in Chromium behind a synthetic bridge
(``context.add_init_script`` + ``page.expose_function``) whose state lives on the Python side, so a
reload is a real read back through ``pet.settings``. Window move/resize stubs are recorded and the
run fails if the view calls one. Reads the package only; exits non-zero on any failure.
"""

import json
import os
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = Path(os.getenv("PI_PET_PACKAGE") or ROOT / "package").resolve()
TITLE = "宠物设置"
VIEW = "pi-pets-settings"
ENTRY = "renderer/settings.html"
WIDGET = "renderer/index.html"
ALLOWED = {"pet.settings", "pet.choose", "pet.size", "pet.bubbles", "pet.image", "app.getAppearance"}
PETS = [
    {"id": "builtin-pi", "name": "Pi 宠物", "source": "builtin"},
    {"id": "codex-cat", "name": "Codex 猫", "source": "codex"},
]
HOST = {"active": "builtin-pi", "size": 100, "bubbles": True, "pets": PETS}
CALLS, WINDOW_CALLS, BAD = [], [], []


def check(ok, msg):
    if not ok:
        print(f"FAIL: {msg}")
        raise SystemExit(1)


def check_manifest():
    manifest = json.loads((PACKAGE / "manifest.json").read_text(encoding="utf-8"))
    view = next((v for v in (manifest.get("contributes") or {}).get("views") or [] if v.get("id") == VIEW), None)
    check(view, f"contributes.views[] declares no view with id {VIEW}")
    check(view.get("placement") == "sidebar", f"{VIEW}.placement is not sidebar")
    check(view.get("scope") == "global", f"{VIEW}.scope is not global")
    check((view.get("title") or {}).get("zh-CN") == TITLE, f"{VIEW}.title.zh-CN is not {TITLE}")
    check(view.get("entry") == ENTRY, f"{VIEW}.entry is not {ENTRY}")
    check("ui.view" in (manifest.get("permissions") or []), "permissions does not contain ui.view")
    ui = manifest.get("ui") or {}
    check(ui.get("shape") == "widget" and ui.get("panel") == WIDGET, "floating widget entry changed")
    for rel in (ENTRY, WIDGET):
        check((PACKAGE / rel).is_file(), f"declared file missing on disk: {rel}")


def host(request):
    """The synthetic host: it owns the state, so the page can only ever read it back."""
    channel, payload = (lambda r: (r.get("channel"), r.get("payload") or {}))(json.loads(request))
    CALLS.append(channel)
    if channel == "app.getAppearance":
        return json.dumps({"value": {"locale": "zh-CN", "theme": "light"}})
    if channel == "pet.settings":
        return json.dumps({"value": dict(HOST)})
    if channel == "pet.image":
        return json.dumps({"value": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1l8AAAAASUVORK5CYII="})
    if channel == "pet.choose":
        if payload.get("id") in [p["id"] for p in PETS]:
            HOST["active"] = payload["id"]
        else:
            BAD.append(f"pet.choose payload {payload!r}")
    elif channel == "pet.size":
        value = payload.get("percent")
        if isinstance(value, int) and not isinstance(value, bool) and 60 <= value <= 150:
            HOST["size"] = value
        else:
            BAD.append(f"pet.size payload {payload!r}")
    elif channel == "pet.bubbles":
        if isinstance(payload.get("enabled"), bool):
            HOST["bubbles"] = payload["enabled"]
        else:
            BAD.append(f"pet.bubbles payload {payload!r}")
    elif channel.startswith("window."):
        WINDOW_CALLS.append(channel)
    else:
        BAD.append(f"unexpected channel {channel}")
    return json.dumps({"value": None})


BRIDGE = """
(() => {
  const report = (name) => void window.__host(JSON.stringify({channel: "window." + name})).catch(() => {});
  for (const name of ["moveTo", "resizeTo", "moveBy", "resizeBy"]) window[name] = () => report(name);
  window.pluginBridge = {
    on: () => {},
    invoke: async (channel, payload) => {
      const raw = await window.__host(JSON.stringify({channel, payload: payload === undefined ? null : payload}));
      const reply = JSON.parse(raw) || {};
      if (reply.error) throw new Error(reply.error);
      return reply.value === undefined ? null : reply.value;
    },
  };
})();
"""

PAINT = """() => ({
  heading: document.getElementById('heading').textContent,
  doc: document.title,
  active: document.querySelector('#localGrid [aria-pressed="true"]')?.dataset.id,
  options: [...document.querySelectorAll('#localGrid button[data-id]')].map(card => card.dataset.id),
  size: document.getElementById('petSize').value,
  out: document.getElementById('sizeValue').textContent,
  bubbles: document.getElementById('bubbles').checked,
})"""


def main():
    check_manifest()
    url = (PACKAGE / ENTRY).as_uri()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROME_PATH") or None)
        context = browser.new_context(locale="zh-CN")
        page = context.new_page()
        page.on("pageerror", lambda err: BAD.append(f"page error: {err}"))
        page.on("request", lambda r: BAD.append(f"network: {r.url}")
                if r.url.startswith(("http://", "https://")) else None)
        page.expose_function("__host", host)
        context.add_init_script(BRIDGE)

        def wait_for(pred, what, timeout=8.0):
            end = time.time() + timeout
            while time.time() < end:
                if pred():
                    return
                page.wait_for_timeout(50)
            check(False, f"timeout waiting for {what}")

        def load():
            page.goto(url)
            page.wait_for_selector("#fields:not([disabled])", timeout=8000)  # pet.settings answered
            return page.evaluate(PAINT)

        seen = load()
        check(seen["heading"] == TITLE and seen["doc"] == TITLE, f"title is {seen['heading']!r}/{seen['doc']!r}")
        check(seen["options"] == [p["id"] for p in PETS], f"pet options are {seen['options']!r}")
        check(seen["active"] == HOST["active"], f"active pet shows {seen['active']!r}")
        check(seen["size"] == "100" and seen["out"] == "100%", f"size shows {seen['size']!r}/{seen['out']!r}")
        check(seen["bubbles"] is True, "task bubbles not checked for a host that has them on")

        page.locator('#localGrid [data-id="codex-cat"]').click()
        wait_for(lambda: HOST["active"] == "codex-cat", "pet.choose to reach the host")

        page.evaluate("""() => { const el = document.getElementById('petSize'); el.value = '130';
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true})); }""")  # -> pet.size({percent})
        wait_for(lambda: HOST["size"] == 130, "pet.size(130) to reach the host")

        page.click("#resetSize")  # -> pet.size({percent: 100})
        wait_for(lambda: HOST["size"] == 100, "the reset to reach the host")

        page.click("#bubbles")  # -> pet.bubbles({enabled: false})
        wait_for(lambda: HOST["bubbles"] is False, "pet.bubbles(false) to reach the host")

        seen = load()  # a full reload: only pet.settings can paint these values
        check((seen["active"], seen["size"], seen["bubbles"]) == ("codex-cat", "100", False),
              f"after reload the view shows {seen['active']!r}/{seen['size']!r}/{seen['bubbles']!r}")

        HOST.update(active="builtin-pi", size=140, bubbles=True)  # changed behind the page's back
        seen = load()
        check((seen["active"], seen["size"], seen["bubbles"]) == ("builtin-pi", "140", True),
              f"read back shows {seen['active']!r}/{seen['size']!r}/{seen['bubbles']!r}")

        asked = set(CALLS)
        check(asked <= ALLOWED, f"unexpected channels: {sorted(asked - ALLOWED)}")
        for channel in sorted(ALLOWED):
            check(channel in asked, f"{channel} was never asked")
        check(WINDOW_CALLS == [], f"the view moved/resized the window: {WINDOW_CALLS}")
        page.evaluate("() => window.moveTo(3, 4)")  # the stubs are live: the claim is not vacuous
        wait_for(lambda: WINDOW_CALLS == ["window.moveTo"], "the window stub probe to be recorded")
        check(not BAD, f"page trouble: {BAD}")
        context.close()
        browser.close()
    print(f"OK: {VIEW} is a global sidebar view ({TITLE!r}, {ENTRY}) and its page drives "
          "pet.settings/choose/size/bubbles without touching the window")


if __name__ == "__main__":
    main()
