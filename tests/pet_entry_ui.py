"""Offline Chromium acceptance for the settings page's desktop-pet entry (``#openPet``).

    CHROME_PATH=<chromium> python tests/pet_entry_ui.py
    PI_PET_PACKAGE=<package dir> python tests/pet_entry_ui.py

Page: ``renderer/settings.html`` runs in Chromium behind a synthetic bridge whose state lives in this
file, so ``pet.open`` is answered on demand: once with a held reply (the button must not send a
second request while the first is in flight), once for a window that is already running, once with a
host error, and once after a retry. Also reads the file only -- no network, no window move. Exits
non-zero on any failure.
"""

import json
import os
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = Path(os.getenv("PI_PET_PACKAGE") or ROOT / "package").resolve()
ENTRY = "renderer/settings.html"
PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1l8AAAAASUVORK5CYII="
PETS = [
    {"id": "builtin-pi", "name": "Pi 宠物", "source": "builtin"},
    {"id": "codex-cat", "name": "Codex 猫", "source": "codex"},
]
HOST = {"active": "builtin-pi", "size": 100, "bubbles": True, "pets": PETS}
STATE = {"open": "gate", "locale": "zh-CN"}
CALLS, WINDOW_CALLS, BAD = [], [], []


def check(ok, msg):
    if not ok:
        print(f"FAIL: {msg}")
        raise SystemExit(1)


def host(request):
    """The synthetic host. ``pet.open`` replies depend on STATE['open']."""
    data = json.loads(request)
    channel, payload = data.get("channel"), data.get("payload") or {}
    CALLS.append(channel)
    if channel == "app.getAppearance":
        return json.dumps({"value": {"locale": STATE["locale"], "theme": "light"}})
    if channel == "pet.settings":
        return json.dumps({"value": dict(HOST)})
    if channel == "pet.image":
        return json.dumps({"value": PNG})
    if channel in ("pet.choose", "pet.size", "pet.bubbles"):
        return json.dumps({"value": None})
    if channel.startswith("window."):
        WINDOW_CALLS.append(channel)
        return json.dumps({"value": None})
    if channel == "pet.open":
        # Only the channel the entry owns; no focus switch, no window control.
        if payload:
            BAD.append(f"pet.open payload {payload!r}")
        if STATE["open"] == "error":
            return json.dumps({"error": "host busy"})
        value = {"opened": STATE["open"] != "already"}
        if STATE["open"] == "gate":
            return json.dumps({"gate": True, "value": value})
        return json.dumps({"value": value})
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
      // A gated reply keeps the request in flight until the test releases it.
      if (reply.gate) await new Promise((resolve) => { window.__release = resolve; });
      if (reply.error) throw new Error(reply.error);
      return reply.value === undefined ? null : reply.value;
    },
  };
})();
"""

STATUS = "() => { const out = document.getElementById('petEntryStatus');\n  return {text: out.textContent, state: out.dataset.state};\n}"


def main():
    global CALLS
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
            page.evaluate(STATUS)

        def status():
            return page.evaluate(STATUS)

        def open_calls():
            return [c for c in CALLS if c == "pet.open"]

        # The entry is the first block of the page, above the section navigation.
        load()
        button = page.locator("#openPet")
        check(button.count() == 1, "the page has no single #openPet button")
        check(button.inner_text() == "打开桌宠", f"button label is {button.inner_text()!r}")
        check(button.bounding_box()["y"] < page.locator("#sections").bounding_box()["y"],
              "the pet entry is not above the section navigation")
        check(status()["text"] == "", "the entry says something before it was used")

        # 1. A held request: the button reports work in flight and a repeat click sends nothing.
        button.click()
        wait_for(lambda: open_calls() == ["pet.open"], "pet.open to reach the host")
        busy = status()
        check(busy["text"] == "正在请求打开桌宠…" and busy["state"] == "busy", f"busy status is {busy!r}")
        check(button.is_disabled(), "the button is still live while its request runs")
        page.evaluate("document.getElementById('openPet').click()")  # a real second press
        page.wait_for_timeout(120)
        check(len(open_calls()) == 1, f"the repeat click sent {len(open_calls())} requests")
        page.evaluate("window.__release()")
        wait_for(lambda: status()["state"] == "saved", "the opened status")
        check(status()["text"] == "已请求打开桌宠。", f"opened status is {status()!r}")
        check(not button.is_disabled(), "the button stayed disabled after the reply")

        # 2. A window that is already running answers opened:false and is reported as such.
        STATE["open"] = "already"
        button.click()
        wait_for(lambda: status()["state"] == "idle", "the already-running status")
        check(status()["text"] == "桌宠窗口已在运行。", f"already status is {status()!r}")

        # 3. A host error is shown, the button stays usable and the next press retries.
        STATE["open"] = "error"
        button.click()
        wait_for(lambda: status()["state"] == "error", "the failure status")
        failed = status()["text"]
        check(failed.startswith("未能打开桌宠。"), f"failure status is {failed!r}")
        check("host busy" in failed, f"failure status drops the reason: {failed!r}")
        check(not button.is_disabled(), "a failed request left the button disabled")
        STATE["open"] = "ok"
        button.click()
        wait_for(lambda: status()["state"] == "saved", "the retry status")
        check(status()["text"] == "已请求打开桌宠。", f"retry status is {status()!r}")
        check(len(open_calls()) == 4, f"the entry sent {len(open_calls())} requests in total")

        # 4. Another locale relabels the entry through <html lang>, which settings.js rewrites.
        STATE["locale"] = "en-US"
        load()
        wait_for(lambda: page.inner_text("#openPet") == "Open desktop pet", "the English label")
        STATE["open"] = "ok"
        button.click()
        wait_for(lambda: status()["text"] == "Desktop pet requested.", "the English status")

        asked = set(CALLS)
        check(asked <= {"app.getAppearance", "pet.settings", "pet.image", "pet.choose", "pet.size",
                        "pet.bubbles", "pet.open"}, f"unexpected channels: {sorted(asked)}")
        check(WINDOW_CALLS == [], f"the view moved or resized the window: {WINDOW_CALLS}")
        check(not BAD, f"page trouble: {BAD}")
        context.close()
        browser.close()
    print("OK: the settings page opens the desktop pet through one pet.open request, drops repeats "
          "while that request runs, reports already-open/error, retries, and never moves its window")


if __name__ == "__main__":
    main()
