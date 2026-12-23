"""Offline layout, interaction and accessibility regression for the sidebar settings page.

    CHROME_PATH=<system chrome> python tests/settings_layout_ui.py
    PI_PET_PACKAGE=<package dir> python tests/settings_layout_ui.py

The test loads package/renderer/settings.html from disk behind an isolated Python-side fake
bridge. It never opens the real host, touches an installed package or reaches the network.
It exercises 280/320/375/760 px sidebar widths in Chinese and English, light and dark themes,
the desktop-pet entry, preferences, the collapsible import panel, local pet selection,
community search/sort, keyboard focus visibility, avatar containment and horizontal fit.
Representative screenshots are written to $PI_SCRATCH_DIR/settings-qa (or PI_SETTINGS_QA_DIR).
"""

from __future__ import annotations

import base64
import copy
import json
import os
import re
import shutil
import struct
import tempfile
import time
import zlib
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = Path(os.getenv("PI_PET_PACKAGE") or ROOT / "package").resolve()
URL = (PACKAGE / "renderer" / "settings.html").resolve().as_uri()
QA_DIR = Path(
    os.getenv("PI_SETTINGS_QA_DIR")
    or (Path(os.getenv("PI_SCRATCH_DIR") or tempfile.gettempdir()) / "settings-qa")
).resolve()
QA_DIR.mkdir(parents=True, exist_ok=True)

WIDTHS = (280, 320, 375, 760)
HEIGHT = 760
THEMES = ("light", "dark")
LOCALES = ("zh-CN", "en")
SCREENSHOT_LIMIT = 5 * 1024 * 1024

PETS = [
    {"id": "sprout", "name": "小芽", "source": "builtin"},
    {"id": "tuanzi", "name": "团子", "source": "zip"},
    {"id": "lizi", "name": "栗子", "source": "zip"},
]

COPY = {
    "zh-CN": {
        "title": "宠物设置",
        "open": "打开桌宠",
        "my_pets": "我的宠物",
        "community": "社区",
        "preferences": "桌面偏好",
        "import": "导入宠物",
        "import_code": "导入代码",
        "local": "本地库",
        "guide": "社区图鉴",
        "search": "搜索宠物",
        "sort": "排序方式",
        "opened": "已请求打开桌宠",
    },
    "en": {
        "title": "Pet Settings",
        "open": "Open desktop pet",
        "my_pets": "My pets",
        "community": "Community",
        "preferences": "Desktop preferences",
        "import": "Import a pet",
        "import_code": "Import code",
        "local": "Local library",
        "guide": "Community field guide",
        "search": "Search pets",
        "sort": "Sort order",
        "opened": "Desktop pet requested",
    },
}


def _chunk(kind: bytes, payload: bytes) -> bytes:
    return (
        struct.pack(">I", len(payload))
        + kind
        + payload
        + struct.pack(">I", zlib.crc32(kind + payload) & 0xFFFFFFFF)
    )


def _png(width: int, height: int, pixel) -> bytes:
    rows = bytearray()
    for y in range(height):
        rows.append(0)
        for x in range(width):
            rows.extend(pixel(x, y))
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", header)
        + _chunk(b"IDAT", zlib.compress(bytes(rows), 6))
        + _chunk(b"IEND", b"")
    )


def _in_triangle(x: float, y: float, a, b, c) -> bool:
    def sign(p, q, r):
        return (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1])

    d1, d2, d3 = sign((x, y), a, b), sign((x, y), b, c), sign((x, y), c, a)
    neg = d1 < 0 or d2 < 0 or d3 < 0
    pos = d1 > 0 or d2 > 0 or d3 > 0
    return not (neg and pos)


def _portrait_pixel(x: int, y: int):
    # A warm cat portrait on a pale field. Its edges make cropping or squashing obvious in PNGs.
    if (x - 96) ** 2 + (y - 112) ** 2 <= 55 ** 2:
        if (x - 78) ** 2 + (y - 108) ** 2 <= 6 ** 2 or (x - 114) ** 2 + (y - 108) ** 2 <= 6 ** 2:
            return (45, 54, 48)
        if (x - 96) ** 2 + (y - 126) ** 2 <= 4 ** 2:
            return (126, 72, 61)
        if (x - 96) ** 2 + (y - 122) ** 2 <= 28 ** 2 and y > 128:
            return (250, 226, 192)
        return (231, 155, 87)
    if _in_triangle(x, y, (55, 86), (64, 35), (91, 68)) or _in_triangle(
        x, y, (137, 86), (128, 35), (101, 68)
    ):
        return (214, 126, 76)
    if abs(x - 96) < 36 and 160 <= y <= 208:
        return (243, 196, 139)
    if (x % 24 == 0 and y % 24 == 0):
        return (214, 226, 217)
    return (237, 243, 238)


CAT_IMAGE = "data:image/png;base64," + base64.b64encode(
    _png(192, 208, _portrait_pixel)
).decode("ascii")
# gallery.js reads an 8-column sheet: cellW = 768 / 8 = 96, cellH = 96 * 208 / 192 = 104.
# Each 96x104 frame is the whole 192x208 portrait at half scale, including the face and lower body.
PET_SHEET = "data:image/png;base64," + base64.b64encode(
    _png(768, 104, lambda x, y: _portrait_pixel((x % 96) * 2, y * 2))
).decode("ascii")



STATE = {}
CALLS: list[tuple[str, dict]] = []
WINDOW_CALLS: list[str] = []
BAD: list[str] = []
PAGE_PROBLEMS: list[str] = []


def _reply(value=None):
    return json.dumps({"value": value})


def _snapshot():
    return {
        "active": STATE["active"],
        "size": STATE["size"],
        "bubbles": STATE["bubbles"],
        "pets": copy.deepcopy(STATE["pets"]),
    }


def _catalog(payload):
    source = str(payload.get("source") or "petdex")
    query = str(payload.get("query") or "")
    page = int(payload.get("page") or 0)
    sort = payload.get("sort")
    if query == "empty":
        return {"items": [], "hasMore": False}
    suffix = " ".join(part for part in (query, str(sort or "default"), f"p{page + 1}") if part)
    items = []
    for index in range(2):
        slug = f"cat-{source}-{page}-{index}"
        name = f"团子 {suffix} {index + 1}"
        items.append(
            {
                "name": name,
                "slug": slug,
                "author": "社区画师",
                "image": CAT_IMAGE,
                "libraryId": f"{source}:{slug}",
                "description": "一只爱趴在桌角的橘猫，喜欢看代码，也会在任务完成时轻轻叫一声。",
                "stats": {
                    "downloads": 1280 + index,
                    "likes": 42 + index,
                    "views": 910 + index,
                },
                "preview": None,
                "fallbackImage": None,
            }
        )
    return {"items": items, "hasMore": page == 0}


def host(request):
    """Synthetic host with real state on the Python side; no real session is touched."""
    call = json.loads(request)
    channel = call.get("channel")
    payload = call.get("payload") or {}
    CALLS.append((channel, payload))
    if channel == "app.getAppearance":
        return _reply({"locale": STATE["locale"], "theme": STATE["theme"]})
    if channel == "pet.settings":
        return _reply(_snapshot())
    if channel == "pet.image":
        return _reply(PET_SHEET)
    if channel == "pet.open":
        return _reply({"opened": True})
    if channel == "pet.choose":
        if payload.get("id") in [pet["id"] for pet in STATE["pets"]]:
            STATE["active"] = payload["id"]
            return _reply(True)
        BAD.append(f"pet.choose payload {payload!r}")
        return json.dumps({"error": "unknown pet"})
    if channel == "pet.size":
        value = payload.get("percent")
        if isinstance(value, int) and not isinstance(value, bool) and 60 <= value <= 150:
            STATE["size"] = value
            return _reply(None)
        BAD.append(f"pet.size payload {payload!r}")
    elif channel == "pet.bubbles":
        if isinstance(payload.get("enabled"), bool):
            STATE["bubbles"] = payload["enabled"]
            return _reply(None)
        BAD.append(f"pet.bubbles payload {payload!r}")
    elif channel == "pet.catalog":
        return _reply(_catalog(payload))
    elif channel.startswith("window."):
        WINDOW_CALLS.append(channel)
        return _reply(None)
    else:
        BAD.append(f"unexpected channel {channel} {payload!r}")
        return json.dumps({"error": f"unexpected channel {channel}"})
    return _reply(None)


BRIDGE = """
(() => {
  const report = (name) => void window.__host(JSON.stringify({channel: "window." + name})).catch(() => {});
  for (const name of ["moveTo", "resizeTo", "moveBy", "resizeBy"]) window[name] = () => report(name);
  const listeners = new Map();
  window.pluginBridge = {
    on: (event, fn) => { listeners.set(event, fn); },
    invoke: async (channel, payload) => {
      const raw = await window.__host(JSON.stringify({channel, payload: payload === undefined ? null : payload}));
      const reply = JSON.parse(raw) || {};
      if (reply.error) throw new Error(reply.error);
      return reply.value === undefined ? null : reply.value;
    },
  };
  window.__emitAppearance = (appearance) => {
    const fn = listeners.get("appearance:changed");
    if (fn) fn(appearance);
  };
})();
"""


def check(ok, message):
    if not ok:
        raise AssertionError(message)


def reset_state(locale, theme):
    STATE.clear()
    STATE.update(
        locale=locale,
        theme=theme,
        active="sprout",
        size=100,
        bubbles=True,
        pets=copy.deepcopy(PETS),
    )
    CALLS.clear()
    WINDOW_CALLS.clear()
    BAD.clear()


def calls(channel):
    return [payload for name, payload in CALLS if name == channel]


def wait_until(predicate, what, timeout=6.0):
    end = time.time() + timeout
    while time.time() < end:
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError(f"timeout waiting for {what}")


def open_page(page, locale, theme, width, height=HEIGHT):
    reset_state(locale, theme)
    page.set_viewport_size({"width": width, "height": height})
    page.goto(URL, wait_until="load")
    words = COPY[locale]
    lang = "zh-CN" if locale.startswith("zh") else "en"
    page.wait_for_function(
        """([title, lang, count]) => {
          const range = document.querySelector('input[type="range"]');
          return document.title === title
            && document.documentElement.lang === lang
            && document.querySelectorAll('#localGrid button[data-id]').length >= count
            && range && !range.disabled;
        }""",
        arg=[words["title"], lang, len(PETS)],
        timeout=8000,
    )


def _parse_color(value):
    match = re.match(r"rgba?\(([^)]+)\)", value or "")
    check(match, f"could not parse CSS colour {value!r}")
    parts = [part for part in re.split(r"[\s,\/]+", match.group(1).strip()) if part]
    rgba = [float(part) for part in parts[:4]]
    if len(rgba) == 3:
        rgba.append(1.0)
    return rgba


def effective_background(page):
    value = page.evaluate(
        """() => {
          for (const el of [document.body, document.documentElement]) {
            const c = getComputedStyle(el).backgroundColor;
            const m = c.match(/rgba?\\(([^)]+)\\)/);
            if (m && m[1].split(/[\\s,\\/]+/).filter(Boolean).length >= 4) {
              const a = parseFloat(m[1].split(/[\\s,\\/]+/).filter(Boolean)[3]);
              if (a === 0) continue;
            }
            return c;
          }
          return getComputedStyle(document.body).backgroundColor;
        }"""
    )
    return _parse_color(value)


def luminance(rgb):
    def linear(channel):
        c = channel / 255.0
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2])


def contrast(a, b):
    high, low = max(luminance(a), luminance(b)), min(luminance(a), luminance(b))
    return (high + 0.05) / (low + 0.05)


def check_theme(page, theme, label):
    bg = effective_background(page)[:3]
    lum = luminance(bg)
    if theme == "light":
        check(lum > 0.5, f"{label}: light theme background is too dark (luminance {lum:.3f}, {bg})")
    else:
        check(lum < 0.35, f"{label}: dark theme background is still light (luminance {lum:.3f}, {bg})")
    heading_color = _parse_color(
        page.locator("h1").evaluate("el => getComputedStyle(el).color")
    )[:3]
    check(
        contrast(heading_color, bg) >= 3.0,
        f"{label}: heading contrast too low against {theme} background ({heading_color} on {bg})",
    )


def assert_fits(page, label):
    info = page.evaluate(
        """() => {
          const vw = window.innerWidth;
          const visible = (el) => {
            const s = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return s.display !== 'none' && s.visibility !== 'hidden'
              && r.width >= 2 && r.height >= 2 && el.getClientRects().length > 0;
          };
          const offenders = [];
          for (const el of document.querySelectorAll('#page, #page *')) {
            if (!visible(el)) continue;
            const r = el.getBoundingClientRect();
            if (r.left < -1.5 || r.right > vw + 1.5) {
              offenders.push({
                tag: el.tagName, id: el.id,
                cls: String(el.className || '').slice(0, 60),
                left: Math.round(r.left), right: Math.round(r.right),
              });
            }
          }
          return {
            vw,
            doc: document.documentElement.scrollWidth,
            body: document.body.scrollWidth,
            offenders: offenders.slice(0, 12),
          };
        }"""
    )
    check(
        info["doc"] <= info["vw"] + 1,
        f"{label}: document horizontal overflow ({info['doc']} > {info['vw']})",
    )
    check(
        info["body"] <= info["vw"] + 1,
        f"{label}: body horizontal overflow ({info['body']} > {info['vw']})",
    )
    check(
        not info["offenders"],
        f"{label}: visible content outside the viewport: {info['offenders']}",
    )


def check_avatars(page, cards_selector, label, require_media=True):
    rows = page.evaluate(
        """(selector) => {
          const cards = [...document.querySelectorAll(selector)];
          return cards.map((card) => {
            const cr = card.getBoundingClientRect();
            const media = card.querySelector('img, canvas, svg');
            if (!media) return {card: {left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom,
                                      width: cr.width, height: cr.height}, media: null};
            const mr = media.getBoundingClientRect();
            const s = getComputedStyle(media);
            return {
              card: {left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom,
                     width: cr.width, height: cr.height},
              media: {
                tag: media.tagName, left: mr.left, right: mr.right, top: mr.top, bottom: mr.bottom,
                width: mr.width, height: mr.height, visibility: s.visibility, display: s.display,
                naturalWidth: typeof media.naturalWidth === 'number' ? media.naturalWidth : null,
                naturalHeight: typeof media.naturalHeight === 'number' ? media.naturalHeight : null,
              },
            };
          });
        }""",
        cards_selector,
    )
    check(rows, f"{label}: no cards found for {cards_selector}")
    checked = 0
    for index, row in enumerate(rows):
        card, media = row["card"], row["media"]
        check(
            card["width"] > 16 and card["left"] >= -1.5 and card["right"] <= page.viewport_size["width"] + 1.5,
            f"{label}: card {index} is clipped horizontally: {card}",
        )
        if media is None:
            if require_media:
                raise AssertionError(f"{label}: card {index} has no avatar media")
            continue
        checked += 1
        check(
            media["visibility"] != "hidden"
            and media["display"] != "none"
            and media["width"] >= 16
            and media["height"] >= 16,
            f"{label}: card {index} avatar has no usable visible box: {media}",
        )
        if media["tag"] == "IMG":
            check(
                media["naturalWidth"] and media["naturalWidth"] > 0,
                f"{label}: card {index} avatar image did not decode: {media}",
            )
        tolerance = 1.5
        check(
            media["left"] >= card["left"] - tolerance
            and media["right"] <= card["right"] + tolerance
            and media["top"] >= card["top"] - tolerance
            and media["bottom"] <= card["bottom"] + tolerance,
            f"{label}: card {index} avatar is clipped by its card: media={media}, card={card}",
        )
        check(
            media["left"] >= -tolerance
            and media["right"] <= page.viewport_size["width"] + tolerance,
            f"{label}: card {index} avatar is outside the viewport: {media}",
        )
    if require_media:
        check(checked == len(rows), f"{label}: only {checked}/{len(rows)} cards have avatar media")
    return checked


def wait_local_media(page):
    page.wait_for_function(
        """() => {
          const cards = [...document.querySelectorAll('#localGrid button[data-id]')];
          const canvases = cards.flatMap(card => [...card.querySelectorAll('canvas')]);
          return canvases.length >= 2
            && canvases.every(c => c.width > 1 && c.height > 1 && c.getBoundingClientRect().width > 0);
        }""",
        timeout=8000,
    )


def check_local_canvas_contents(page, label):
    """Verify the painted gallery canvas, not only its CSS box, contains the whole cat portrait."""
    rows = page.evaluate(
        """() => {
          const luminance = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const cards = [...document.querySelectorAll('#localGrid button[data-id]')];
          return cards.flatMap(card => {
            const canvas = card.querySelector('canvas');
            if (!canvas) return [];
            const ctx = canvas.getContext('2d');
            const w = canvas.width, h = canvas.height;
            const data = ctx.getImageData(0, 0, w, h).data;
            const region = (x0, y0, x1, y1) => {
              const px0 = Math.max(0, Math.floor(x0 * w));
              const px1 = Math.min(w, Math.ceil(x1 * w));
              const py0 = Math.max(0, Math.floor(y0 * h));
              const py1 = Math.min(h, Math.ceil(y1 * h));
              let count = 0, dark = 0, r = 0, g = 0, b = 0;
              for (let y = py0; y < py1; y++) {
                for (let x = px0; x < px1; x++) {
                  const i = (y * w + x) * 4;
                  if (data[i + 3] < 128) continue;
                  count++;
                  r += data[i]; g += data[i + 1]; b += data[i + 2];
                  if (luminance(data[i], data[i + 1], data[i + 2]) < 115) dark++;
                }
              }
              return {count, dark, avg: count ? [r / count, g / count, b / count] : [0, 0, 0]};
            };
            const leftEye = region(0.34, 0.44, 0.47, 0.60);
            const rightEye = region(0.53, 0.44, 0.66, 0.60);
            const lower = region(0.40, 0.80, 0.60, 0.97);
            return [{id: card.dataset.id, width: w, height: h, leftEye, rightEye, lower}];
          });
        }"""
    )
    check(len(rows) >= 2, f"{label}: expected two painted local-pet canvases, got {len(rows)}")
    for row in rows:
        desc = f"{label}: canvas {row['id']} ({row['width']}x{row['height']})"
        check(row["leftEye"]["dark"] > 0, f"{desc} has no visible left cat eye: {row['leftEye']}")
        check(row["rightEye"]["dark"] > 0, f"{desc} has no visible right cat eye: {row['rightEye']}")
        lower = row["lower"]
        check(lower["count"] > 0, f"{desc} has no lower-body pixels: {lower}")
        r, _g, b = lower["avg"]
        check(r > 180 and r > b + 25, f"{desc} lower content is not the warm cat body: {lower}")


def wait_catalog_images(page):
    page.wait_for_function(
        """() => {
          const cards = [...document.querySelectorAll('#catalogGrid > *')];
          if (cards.length < 1) return false;
          const images = cards.flatMap(card => [...card.querySelectorAll('img')]);
          return images.length === cards.length
            && images.every(img => img.complete && img.naturalWidth > 0
              && img.getBoundingClientRect().width > 0);
        }""",
        timeout=8000,
    )


def check_focus_visible(page, label):
    page.evaluate("() => { window.scrollTo(0, 0); document.activeElement?.blur?.(); }")
    page.evaluate(
        """() => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
          };
          const signature = (el) => {
            const s = getComputedStyle(el);
            return JSON.stringify({
              outlineStyle: s.outlineStyle, outlineWidth: s.outlineWidth,
              outlineColor: s.outlineColor, boxShadow: s.boxShadow,
              borderTopColor: s.borderTopColor, borderRightColor: s.borderRightColor,
              borderBottomColor: s.borderBottomColor, borderLeftColor: s.borderLeftColor,
              backgroundColor: s.backgroundColor, color: s.color,
              textDecorationLine: s.textDecorationLine,
            });
          };
          const selector = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex]:not([tabindex="-1"])';
          const elements = [...document.querySelectorAll(selector)].filter(el => !el.disabled && visible(el));
          window.__focusProbe = {signature, elements};
          window.__focusBase = new Map(elements.map(el => [el, signature(el)]));
        }"""
    )
    stops = []
    for _ in range(9):
        page.keyboard.press("Tab")
        info = page.evaluate(
            """() => {
              const el = document.activeElement;
              if (!el || el === document.body) return null;
              const after = window.__focusProbe.signature(el);
              const before = window.__focusBase.get(el);
              const s = getComputedStyle(el);
              return {
                tag: el.tagName, id: el.id || '',
                name: (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '')
                  .trim().replace(/\\s+/g, ' ').slice(0, 60),
                focusVisible: el.matches(':focus-visible'),
                before: before === undefined ? null : before,
                after,
                outline: `${s.outlineStyle} ${s.outlineWidth}`,
              };
            }"""
        )
        if not info:
            continue
        desc = f"{info['tag']}#{info['id']} {info['name']!r}"
        stops.append(info)
        check(info["focusVisible"], f"{label}: keyboard focus is not :focus-visible on {desc}")
        check(
            info["before"] is not None,
            f"{label}: focused element {desc} was not in the initial visible tab order",
        )
        check(
            info["before"] != info["after"],
            f"{label}: no visible focus change on {desc} (outline {info['outline']})",
        )
    page.evaluate("() => { document.activeElement?.blur?.(); window.scrollTo(0, 0); }")
    check(len(stops) >= 6, f"{label}: only {len(stops)} keyboard stops were observed")
    names = " | ".join(stop["name"] for stop in stops)
    check(
        any(stop["id"] == "openPet" or COPY["zh-CN"]["open"] in stop["name"] or COPY["en"]["open"] in stop["name"] for stop in stops),
        f"{label}: keyboard path missed the desktop-pet entry: {names}",
    )
    check(
        any(stop["name"] in (COPY["zh-CN"]["my_pets"], COPY["zh-CN"]["community"], COPY["en"]["my_pets"], COPY["en"]["community"]) for stop in stops),
        f"{label}: keyboard path missed the view switches: {names}",
    )


def check_static_copy(page, locale, label):
    words = COPY[locale]
    expect(page).to_have_title(words["title"])
    expect(page.locator("h1")).to_have_text(words["title"])
    expect(page.get_by_role("button", name=re.compile(words["open"]))).to_be_visible()
    nav = page.locator("#sections")
    expect(nav.get_by_role("button", name=re.compile(f"^{re.escape(words['my_pets'])}$"))).to_be_visible()
    expect(nav.get_by_role("button", name=re.compile(f"^{re.escape(words['community'])}$"))).to_be_visible()
    expect(page.get_by_role("heading", name=re.compile(words["preferences"]))).to_be_visible()
    expect(page.get_by_role("heading", name=re.compile(words["local"]))).to_be_visible()
    expect(page.get_by_text(re.compile(f"^{re.escape(words['import'])}$"))).to_be_visible()
    check(not BAD, f"{label}: bridge trouble after load: {BAD}")


def exercise_scenario(page, width, theme, locale):
    label = f"{width}px {theme} {locale}"
    open_page(page, locale, theme, width)
    check_static_copy(page, locale, label)
    check_theme(page, theme, label)
    assert_fits(page, f"{label} my pets")
    wait_local_media(page)
    check_local_canvas_contents(page, label)
    check_avatars(page, "#localGrid button[data-id]", f"{label} local avatars", require_media=False)
    # The two imported synthetic pets must expose their avatar canvases inside their cards.
    check_avatars(page, '#localGrid button[data-id="tuanzi"], #localGrid button[data-id="lizi"]',
                  f"{label} imported avatars")
    check_focus_visible(page, label)

    words = COPY[locale]
    # Open desktop pet: one bridge request, visible status, button usable again.
    open_button = page.get_by_role("button", name=re.compile(words["open"]))
    open_button.click()
    wait_until(lambda: len(calls("pet.open")) == 1, f"{label}: pet.open request")
    expect(page.locator("#petEntryStatus")).to_contain_text(re.compile(words["opened"]))
    expect(open_button).to_be_enabled()

    # Preferences: size slider -> pet.size, reset -> 100, bubbles -> pet.bubbles.
    slider = page.get_by_role("slider", name=re.compile("大小|Size"))
    expect(slider).to_be_enabled()
    slider.evaluate(
        """el => {
          el.value = '130';
          el.dispatchEvent(new Event('input', {bubbles: true}));
          el.dispatchEvent(new Event('change', {bubbles: true}));
        }"""
    )
    wait_until(lambda: STATE["size"] == 130, f"{label}: pet.size(130)")
    expect(page.get_by_text("130%", exact=True)).to_be_visible()
    page.get_by_role("button", name=re.compile("重置为 100%|Reset to 100%")).click()
    wait_until(lambda: STATE["size"] == 100, f"{label}: reset size to 100")
    expect(page.get_by_text("100%", exact=True)).to_be_visible()
    bubbles = page.get_by_role("checkbox", name=re.compile("显示任务气泡|Show task bubbles"))
    expect(bubbles).to_be_checked()
    bubbles.uncheck()
    wait_until(lambda: STATE["bubbles"] is False, f"{label}: pet.bubbles(false)")
    expect(bubbles).not_to_be_checked()

    # Expand import: controls hidden first, then visible and fitting at the narrow widths.
    code_input = page.locator("#code")
    zip_input = page.locator("#zip")
    expect(code_input).to_be_hidden()
    expect(zip_input).to_be_hidden()
    page.get_by_text(re.compile(f"^{re.escape(words['import'])}$")).click()
    expect(code_input).to_be_visible()
    expect(zip_input).to_be_visible()
    expect(page.get_by_role("button", name=re.compile(words["import_code"]))).to_be_visible()
    assert_fits(page, f"{label} import expanded")

    # Switch the active pet and verify both host state and card state.
    cards = page.locator("#localGrid button[data-id]")
    expect(cards).to_have_count(len(PETS))
    page.locator('#localGrid button[data-id="tuanzi"]').click()
    wait_until(lambda: STATE["active"] == "tuanzi", f"{label}: pet.choose(tuanzi)")
    expect(page.locator('#localGrid button[data-id="tuanzi"]')).to_have_attribute("aria-pressed", "true")
    expect(page.locator('#localGrid button[data-id="sprout"]')).to_have_attribute("aria-pressed", "false")

    # Switch to community. It is the only time the catalog is contacted.
    nav = page.locator("#sections")
    nav.get_by_role("button", name=re.compile(f"^{re.escape(words['community'])}$")).click()
    expect(page.get_by_role("heading", name=re.compile(words["guide"]))).to_be_visible()
    expect(page.get_by_role("heading", name=re.compile(words["local"]))).to_be_hidden()
    wait_until(lambda: len(calls("pet.catalog")) >= 1, f"{label}: pet.catalog request")
    expect(page.locator("#catalogGrid > *")).to_have_count(2)
    wait_catalog_images(page)
    assert_fits(page, f"{label} community")
    check_avatars(page, "#catalogGrid > *", f"{label} community avatars")

    searchbox = page.get_by_role("searchbox", name=re.compile(words["search"]))
    expect(searchbox).to_have_attribute("placeholder", words["search"])
    searchbox.fill("猫")
    searchbox.press("Enter")
    wait_until(
        lambda: calls("pet.catalog") and calls("pet.catalog")[-1].get("query") == "猫",
        f"{label}: catalog search query",
    )
    expect(page.locator("#catalogGrid")).to_contain_text("猫")
    assert_fits(page, f"{label} community search")

    sorter = page.get_by_role("combobox", name=re.compile(words["sort"]))
    sorter.select_option("recent")
    wait_until(
        lambda: calls("pet.catalog") and calls("pet.catalog")[-1].get("sort") == "recent",
        f"{label}: catalog sort",
    )
    expect(page.locator("#catalogGrid")).to_contain_text("recent")
    assert_fits(page, f"{label} community sort")

    # Back to My pets: the local library is still present and selected.
    nav.get_by_role("button", name=re.compile(f"^{re.escape(words['my_pets'])}$")).click()
    expect(page.get_by_role("heading", name=re.compile(words["local"]))).to_be_visible()
    expect(page.locator("#localGrid button[data-id]")).to_have_count(len(PETS))
    expect(page.locator('#localGrid button[data-id="tuanzi"]')).to_have_attribute("aria-pressed", "true")
    assert_fits(page, f"{label} back to my pets")

    check(not BAD, f"{label}: bridge trouble: {BAD}")
    check(not WINDOW_CALLS, f"{label}: page moved or resized the window: {WINDOW_CALLS}")
    check(not PAGE_PROBLEMS, f"{label}: page trouble: {PAGE_PROBLEMS}")


def capture(page, filename, width, theme, view="my-pets"):
    """Capture a clean representative page into the session QA directory."""
    open_page(page, "zh-CN", theme, width)
    if view == "my-pets":
        wait_local_media(page)
        check_local_canvas_contents(page, f"screenshot {filename}")
    else:
        nav = page.locator("#sections")
        nav.get_by_role("button", name=re.compile(f"^{re.escape(COPY['zh-CN']['community'])}$")).click()
        expect(page.locator("#catalogGrid > *")).to_have_count(2)
        wait_catalog_images(page)
    assert_fits(page, f"screenshot {filename}")
    page.evaluate("() => { document.activeElement?.blur?.(); window.scrollTo(0, 0); }")
    path = QA_DIR / filename
    page.screenshot(path=str(path), full_page=True, animations="disabled")
    size = path.stat().st_size
    check(size < SCREENSHOT_LIMIT, f"{filename} is {size} bytes (limit {SCREENSHOT_LIMIT})")
    return path, size


def find_chrome():
    env = os.getenv("CHROME_PATH")
    if env:
        return env
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"):
        found = shutil.which(name)
        if found:
            return found
    candidates = []
    if os.name == "nt":
        local = os.getenv("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        candidates.append(Path(local) / "Google" / "Chrome" / "Application" / "chrome.exe")
        for base in (os.getenv("PROGRAMFILES"), os.getenv("PROGRAMFILES(X86)")):
            if base:
                candidates.append(Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe")
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return None


def main():
    chrome = find_chrome()
    screenshots = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=chrome)
        context = browser.new_context(
            locale="zh-CN",
            viewport={"width": 375, "height": HEIGHT},
            reduced_motion="reduce",
            color_scheme="light",
        )
        context.set_offline(True)
        context.add_init_script(BRIDGE)
        page = context.new_page()
        page.expose_function("__host", host)
        page.on("pageerror", lambda error: PAGE_PROBLEMS.append(f"pageerror: {error}"))
        page.on(
            "request",
            lambda req: PAGE_PROBLEMS.append(f"external request: {req.url}")
            if req.url.startswith(("http://", "https://"))
            else None,
        )
        page.on(
            "requestfailed",
            lambda req: PAGE_PROBLEMS.append(f"failed request: {req.url}")
            if req.url.startswith(("http://", "https://"))
            else None,
        )

        for width in WIDTHS:
            for theme in THEMES:
                for locale in LOCALES:
                    exercise_scenario(page, width, theme, locale)

        screenshots.append(capture(page, "light-375-my-pets.png", 375, "light", "my-pets"))
        screenshots.append(capture(page, "dark-375-my-pets.png", 375, "dark", "my-pets"))
        screenshots.append(capture(page, "light-760-community.png", 760, "light", "community"))
        screenshots.append(capture(page, "dark-375-community.png", 375, "dark", "community"))
        screenshots.append(capture(page, "light-280-my-pets.png", 280, "light", "my-pets"))

        check(not PAGE_PROBLEMS, f"page trouble: {PAGE_PROBLEMS}")
        context.close()
        browser.close()

    for path, size in screenshots:
        print(f"PNG {path} ({size} bytes)")
    print(
        "PASS settings layout: widths 280/320/375/760, light/dark, zh-CN/en; "
        "title, open pet, preferences, import, pet switch, community search/sort, "
        "focus-visible, avatar containment, no horizontal overflow, offline bridge"
    )


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print(f"FAIL: {exc}")
        raise SystemExit(1)
