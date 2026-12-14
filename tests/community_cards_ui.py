"""Offline Chromium acceptance for community cards. Run: python tests/community_cards_ui.py
Optional environment: CHROME_PATH, PI_PET_PACKAGE. No host, network or user library needed.

What this pins down, against a fixture that paints loud flat colours so a decoded picture can be
traced to the card it belongs to:

* the painted picture is really the first frame of its frame grid - one 192x208 cover, a six-frame
  1152x208 Petdex strip, an eight-column 1536x1872 atlas - and it covers the portrait box; a
  384x416 double poster is one picture shown whole, never a two-column atlas;
* a broken picture falls back to the item's atlas, then to the monogram, without looping;
* counters are a row of ``[data-stat]`` values: a field the whole page has no positive value for is
  absent everywhere, a card with nothing positive shows no row, a real zero may stay beside a
  positive count, and the exact value lives in title/aria-label in the page's own language only;
* three large counts stay on one line at 220/280/380/430/576/1280 px - nothing clipped, nothing
  wrapped, no sideways scroll, the button still on the card floor;
* the counter row costs one description line (clamp 2), so a card's button never moves down;
* every measurement comes from the finished grid of the query under test - never from the pager,
  a scroll position or a card left over from an earlier load.
"""
import os
import re
from itertools import combinations
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

PACKAGE = Path(os.getenv("PI_PET_PACKAGE") or Path(__file__).resolve().parents[1] / "package")
URL = (PACKAGE / "renderer/settings.html").resolve().as_uri()
WIDE = {"width": 1280, "height": 1080}
WIDTHS = (220, 280, 380, 430, 576, 1280)

HOST = """
(() => {
  const s = window.fixture = {calls: [], errors: [], locale: "en", last: [], attempts: [], palette: []};
  const callbacks = new Map();
  const BROKEN = "data:image/png;base64,AAAA"; // decodes to nothing on purpose
  const paint = (w, h, fn) => {
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    fn(c.getContext("2d")); return c.toDataURL("image/png");
  };
  const solid = (w, h, css) => paint(w, h, x => { x.fillStyle = css; x.fillRect(0, 0, w, h); });
  const rgb = css => {
    const c = document.createElement("canvas"); c.width = 1; c.height = 1;
    const x = c.getContext("2d"); x.fillStyle = css; x.fillRect(0, 0, 1, 1);
    return [...x.getImageData(0, 0, 1, 1).data].slice(0, 3);
  };
  // Twenty-four loud covers, one per wall card, so the centre pixel names the pet it belongs to.
  const POSTERS = Array.from({length: 24}, (_, i) => {
    const css = "hsl(" + (i * 15) + " 92% 42%)";
    s.palette.push(rgb(css));
    return solid(192, 208, css);
  });
  // A six-frame Petdex preview strip: frame 0 is red, the other five are blue.
  const STRIP = paint(1152, 208, x => {
    for (let f = 0; f < 6; f++) { x.fillStyle = f ? "#1e40ff" : "#ff0000"; x.fillRect(f * 192, 0, 192, 208); }
  });
  // An eight-column atlas: frame 0 is magenta, every other frame is green.
  const ATLAS = paint(1536, 1872, x => {
    for (let r = 0; r < 9; r++) for (let c = 0; c < 8; c++) {
      x.fillStyle = r || c ? "#12a150" : "#ff00ff";
      x.fillRect(c * 192, r * 208, 192, 208);
    }
  });
  // A double-size static poster: four loud quadrants, so a two-column crop cannot pass as whole.
  const DOUBLE = paint(384, 416, x => ["#ff0000", "#00cc00", "#0000ff", "#ffff00"].forEach((css, i) => {
    x.fillStyle = css; x.fillRect((i % 2) * 192, Math.floor(i / 2) * 208, 192, 208);
  }));
  const DESC = "A quiet companion that naps beside the cursor and wakes for every meeting. ".repeat(4);
  const item = (i, extra) => Object.assign({
    slug: "pet-" + i, name: "Pet " + i, author: "Author " + i, libraryId: "community:pet-" + i,
    description: DESC, image: null, fallbackImage: null, preview: null,
    stats: {downloads: 0, likes: 0, views: null}
  }, extra);
  // codex-pets.net publishes a download counter that is zero for every pet on this page.
  const wall = () => Array.from({length: 24}, (_, i) => item(i, {
    name: "Wall pet " + i, image: POSTERS[i],
    stats: {
      downloads: 0,
      // Card 0 has nothing at all, card 1 is all zero (no row), card 8 has a real zero beside a
      // positive view count, card 5 and 7 carry counters big enough to need compacting.
      likes: i === 0 ? null : i === 1 || i === 8 ? 0 : i === 5 ? 1234567 : 17 * i * 37,
      views: i === 0 ? null : i === 1 ? 0 : i === 7 ? 987654321 : 13 * i * 101
    }
  }));
  const CATALOG = {
    "": () => [item(9, {image: ATLAS, stats: {downloads: 25, likes: null, views: null}})],
    wall,
    double: () => [item(10, {image: DOUBLE, stats: {downloads: 12, likes: null, views: null}})],
    big: () => [item(11, {name: "Huge pet", image: POSTERS[11],
      stats: {downloads: 12345678, likes: 34567890, views: 2346789}})],
    zeros: () => [item(12, {image: POSTERS[12], stats: {downloads: 0, likes: 0, views: 0}}),
                  item(13, {image: POSTERS[13], stats: {downloads: null, likes: null, views: null}})],
    pair: () => [item(2, {image: POSTERS[2], stats: {downloads: 0, likes: 5000, views: 300}})],
    pair0: () => [item(2, {image: POSTERS[2], stats: {downloads: null, likes: null, views: null}})],
    strip: () => [item(3, {preview: STRIP, image: ATLAS, stats: {downloads: 25, likes: 7, views: null}})],
    atlas: () => [item(4, {image: ATLAS, stats: {downloads: 25, likes: null, views: null}})],
    previewdead: () => [item(5, {preview: BROKEN, image: ATLAS, stats: {downloads: 3, likes: 9, views: null}})],
    posterdead: () => [item(6, {image: BROKEN, fallbackImage: ATLAS, stats: {downloads: 0, likes: 4, views: 8}})],
    posterdead2: () => [item(7, {image: BROKEN, fallbackImage: BROKEN, stats: {downloads: 0, likes: 0, views: 0}})]
  };
  // Every src a card asks for is recorded once, through the native property and the attribute path
  // the page could use instead, so a fallback loop shows up as extra attempts. Patching the real
  // setter keeps native behaviour and needs no document: an init script may run before
  // document.documentElement exists.
  const nativeSrc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  Object.defineProperty(HTMLImageElement.prototype, "src", {
    configurable: true, enumerable: nativeSrc.enumerable, get: nativeSrc.get,
    set(value) { s.attempts.push(["set", String(value)]); return nativeSrc.set.call(this, value); }
  });
  const nativeAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if (this.tagName === "IMG" && String(name).toLowerCase() === "src") s.attempts.push(["attr", String(value)]);
    return nativeAttribute.call(this, name, value);
  };
  s.translate = locale => callbacks.get("appearance:changed")({locale, theme: "light"});
  window.pluginBridge = {
    on: (event, fn) => callbacks.set(event, fn),
    invoke: async (channel, p) => {
      s.calls.push([channel, p]);
      switch (channel) {
        case "app.getAppearance": return {locale: s.locale, theme: "light"};
        case "pet.settings": return {active: "sprout", size: 100, bubbles: true,
          pets: [{id: "sprout", name: "Moss", source: "builtin"}]};
        case "pet.image": return solid(66, 72, "#87ab68");
        case "pet.choose": return true;
        case "pet.catalog": {
          const items = JSON.parse(JSON.stringify((CATALOG[p.query] || CATALOG[""])()));
          s.last = items;
          return {items, hasMore: false};
        }
        default: s.errors.push(channel); throw Error("unknown channel");
      }
    }
  };
})();
"""

# One card's whole measurable state: the box, what the picture paints inside it, any text that
# could paint over it, the counter row, the description and the button.
REPORT = """
() => {
  const rect = n => {
    const b = n.getBoundingClientRect();
    return {l: Math.round(b.left), t: Math.round(b.top), w: Math.round(b.width),
            h: Math.round(b.height), r: Math.round(b.right), b: Math.round(b.bottom)};
  };
  const alpha = css => {
    const m = /rgba?\\(([^)]+)\\)/.exec(css || "");
    const parts = m ? m[1].split(",").map(Number) : [];
    return parts.length > 3 ? parts[3] : 1;
  };
  // Text that can still be seen. A letter parked at font-size 0 or painted transparent is not a
  // monogram on top of the picture, so it does not count as one.
  const textRects = box => {
    const out = [];
    const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (!n.nodeValue.trim()) continue;
      const parent = n.parentElement, style = getComputedStyle(parent);
      if (style.visibility === "hidden" || parseFloat(style.opacity) < 0.05) continue;
      if (parseFloat(style.fontSize) < 2 || alpha(style.color) < 0.05) continue;
      const range = document.createRange(); range.selectNodeContents(n);
      for (const b of range.getClientRects())
        if (b.width > 1 && b.height > 1)
          out.push({l: Math.round(b.left), t: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height)});
    }
    return out;
  };
  return [...document.querySelectorAll("#catalogGrid article")].map(card => {
    const box = card.querySelector(".portrait"), img = box && box.querySelector("img");
    const p = card.querySelector("p"), row = card.querySelector(".stats"), head = card.querySelector("h3");
    const join = card.querySelector(".join");
    return {
      key: card.dataset.key || "",
      card: rect(card),
      box: box ? rect(box) : null,
      overflow: box ? getComputedStyle(box).overflow : null,
      plain: box ? box.textContent.trim() : "",
      text: box ? textRects(box) : [],
      img: img ? Object.assign(rect(img), {
        natural: [img.naturalWidth, img.naturalHeight], src: img.currentSrc || img.getAttribute("src") || "",
        complete: img.complete, flat: img.classList.contains("flat"), sheet: img.classList.contains("sheet")}) : null,
      head: head ? rect(head) : null,
      desc: p ? Object.assign(rect(p), {clamp: getComputedStyle(p).webkitLineClamp,
        lineHeight: parseFloat(getComputedStyle(p).lineHeight), text: p.innerText}) : null,
      row: row ? rect(row) : null,
      join: join ? rect(join) : null,
      title: card.getAttribute("title") || "",
      stats: [...card.querySelectorAll("[data-stat]")].map(n => {
        const value = n.querySelector(".statValue");
        return Object.assign(rect(n), {
          k: n.dataset.stat, text: n.innerText.trim(),
          label: n.getAttribute("aria-label") || "", title: n.getAttribute("title") || "",
          scroll: n.scrollWidth, client: n.clientWidth, value: value ? rect(value) : null});
      })
    };
  });
}
"""

FIELDS = ("downloads", "likes", "views")
# One language per label: the page decides, so a title is never asked to carry both.
WORDS = {
    "en": {"downloads": ("download",), "likes": ("like",), "views": ("view",)},
    "zh": {"downloads": ("下载",), "likes": ("点赞", "喜欢", "赞"), "views": ("浏览", "查看")},
}
# A picture is one frame grid or one still picture: only these shapes are a sheet, so the 384x416
# double poster is never cropped as if it were two 192x208 columns.
PICTURES = {"cover": ((192, 208), 1), "double": ((384, 416), 1), "strip": ((1152, 208), 6),
            "atlas": ((1536, 1872), 8)}


def check(ok, message):
    assert ok, message


def area(a, b):
    return max(0, min(a["l"] + a["w"], b["l"] + b["w"]) - max(a["l"], b["l"])) * \
        max(0, min(a["t"] + a["h"], b["t"] + b["h"]) - max(a["t"], b["t"]))


def search(page, term):
    page.locator("#query").fill(term)
    page.locator("#query").press("Enter")


def settle(page, keys=None, count=None, natural=None, stats=None):
    """Wait for the finished grid of this query - not a pager label, a scroll offset or a stale card."""
    page.wait_for_function("""arg => {
        const grid = document.getElementById("catalogGrid"), status = document.getElementById("catalogStatus");
        if (!grid || grid.getAttribute("aria-busy") !== "false") return false;
        if (!status || status.dataset.state !== "ready") return false;
        const cards = [...grid.querySelectorAll("article")];
        if (!cards.length) return false;
        if (arg.count !== null && cards.length !== arg.count) return false;
        if (arg.keys && !cards.every(c => arg.keys.some(k => (c.dataset.key || "").endsWith(":" + k)))) return false;
        const img = cards[0].querySelector(".portrait img");
        if (arg.natural !== null && (!img || !img.complete || img.naturalWidth !== arg.natural)) return false;
        return arg.stats === null || cards[0].querySelectorAll("[data-stat]").length === arg.stats;
    }""", arg={"keys": keys, "count": count, "natural": natural, "stats": stats})


def fresh(page, label):
    """The finished page really holds the pets its own payload published, in that order."""
    grid = page.evaluate("""() => {
        const grid = document.getElementById("catalogGrid"), status = document.getElementById("catalogStatus");
        return {busy: grid ? grid.getAttribute("aria-busy") : null,
                state: status ? status.dataset.state || "" : "",
                text: status ? status.textContent.trim() : "",
                keys: [...(grid ? grid.querySelectorAll("article") : [])].map(c => c.dataset.key || "")};
    }""")
    items = page.evaluate("() => fixture.last")
    check(grid["busy"] == "false", f"{label}: the grid is still loading (aria-busy={grid['busy']})")
    check(grid["state"] == "ready" and not grid["text"],
          f"{label}: the grid is not a ready page ({grid['state']!r} {grid['text']!r})")
    check([key.split(":", 1)[1] for key in grid["keys"]] == [i["slug"] for i in items],
          f"{label}: the cards {grid['keys']} are not the pets this page published")
    return items, page.evaluate(REPORT)


def decode(page, count):
    """Scroll like a reader so every lazy picture really enters the viewport and decodes."""
    ready = []
    for _ in range(20):
        ready = page.evaluate("""() => [...document.querySelectorAll("#catalogGrid article .portrait img")]
            .map(i => i.complete && i.naturalWidth > 0)""")
        if len(ready) == count and all(ready):
            page.evaluate("window.scrollTo(0, 0)")
            return
        page.evaluate("window.scrollBy(0, innerHeight * 0.7)")
        page.wait_for_timeout(80)
    raise AssertionError(f"only {sum(ready)} of {count} card pictures decoded")


def only(page, query, slug, shape=None, source="image", stats=None):
    """Search, wait for that query's own page, and hand back the measured card and its item."""
    search(page, query)
    settle(page, keys=[slug], count=1, natural=PICTURES[shape][0][0] if shape else None, stats=stats)
    items, cards = fresh(page, query)
    card = cards[0]
    if shape:
        picture(card, shape, f"{query} {slug}")
        check(card["img"]["src"] == items[0][source],
              f"{query}: the picture is not the published {source}")
    return items[0], card


def picture(card, shape, label):
    """The visible part of a decoded picture must be its own first frame, filling the portrait box."""
    natural, frames = PICTURES[shape]
    box, img = card["box"], card["img"]
    check(box is not None, f"{label}: no portrait box")
    check(card["overflow"] in ("hidden", "clip"), f"{label}: portrait clips nothing ({card['overflow']})")
    check(img is not None, f"{label}: the picture was replaced by a monogram")
    check(img["complete"] and img["natural"] == list(natural),
          f"{label}: decoded {img['natural']} instead of {list(natural)}")
    check(img["sheet"] == (frames > 1),
          f"{label}: a {frames}-frame picture is laid out as {'a sheet' if img['sheet'] else 'one picture'}")
    check(img["flat"] == (frames == 1),
          f"{label}: {'a frame grid' if frames > 1 else 'one still picture'} carries the wrong layout class")
    # What part of the decoded picture actually lands inside the box.
    span_x = (box["l"] - img["l"]) / img["w"] * natural[0]
    span_y = (box["t"] - img["t"]) / img["h"] * natural[1]
    span_w = box["w"] / img["w"] * natural[0]
    span_h = box["h"] / img["h"] * natural[1]
    check(abs(span_x) <= 2 and abs(span_y) <= 2,
          f"{label}: frame 0 is not at the box origin ({span_x:.1f}, {span_y:.1f})")
    frame_w, frame_h = natural[0] // frames, natural[1] // (natural[1] // 208 if frames > 1 else 1)
    check(abs(span_w - frame_w) <= 3,
          f"{label}: {span_w:.1f}px of the picture is visible where one frame is {frame_w}")
    check(abs(span_h - frame_h) <= 3,
          f"{label}: {span_h:.1f}px tall of the picture is visible where one frame is {frame_h}")
    cover = {"l": max(box["l"], img["l"]), "t": max(box["t"], img["t"]),
             "r": min(box["r"], img["r"]), "b": min(box["b"], img["b"])}
    check(abs(cover["r"] - cover["l"] - box["w"]) <= 2 and abs(cover["b"] - cover["t"] - box["h"]) <= 2,
          f"{label}: the picture covers {cover['r'] - cover['l']}x{cover['b'] - cover['t']} of a "
          f"{box['w']}x{box['h']} box")
    for text in card["text"]:
        check(area(text, box) <= 2, f"{label}: a monogram paints over the picture ({text})")
    check(img["l"] <= box["l"] + box["w"] / 2 <= img["r"] and img["t"] <= box["t"] + box["h"] / 2 <= img["b"],
          f"{label}: the box centre is outside the picture")


def positives(stats):
    return [f for f in FIELDS if (stats.get(f) or 0) > 0]


def counters(cards, items, lang, label):
    """Rows follow the page: only fields some card counts positively; zero alone never makes a row."""
    shown = [f for f in FIELDS if any((i["stats"].get(f) or 0) > 0 for i in items)]
    for card, item in zip(cards, items):
        stats, where = item["stats"], f"{label} {item['slug']}"
        keys = [s["k"] for s in card["stats"]]
        check(len(keys) == len(set(keys)), f"{where}: {keys} repeats a counter")
        check(set(keys) <= set(FIELDS), f"{where}: {keys} is not a counted field")
        check(keys == sorted(keys, key=FIELDS.index), f"{where}: {keys} is out of order")
        check(set(keys) <= set(shown),
              f"{where}: shows {sorted(set(keys) - set(shown))}, which no card on this page counts positively")
        needed = positives(stats)
        if not needed:
            check(not keys and card["row"] is None,
                  f"{where}: shows {keys} although the card has nothing positive to count")
            continue
        check(set(needed) <= set(keys), f"{where}: hides {sorted(set(needed) - set(keys))}")
        check(card["row"] is not None, f"{where}: a counted card shows no counter row")
        for stat in card["stats"]:
            value, cell = stats[stat["k"]], f"{where} {stat['k']}={stats[stat['k']]}"
            check(isinstance(value, int) and value >= 0, f"{cell}: counts a field the card never published")
            check(stat["text"] not in ("", "-", "—", "null", "undefined", "NaN"), f"{cell}: shows {stat['text']!r}")
            digits = re.sub(r"\D", "", stat["text"])
            check(digits == str(value) or re.fullmatch(r"\d+(\.\d+)?\s*[kKMG万亿]", stat["text"]),
                  f"{cell}: shows {stat['text']!r}")
            for carrier, text in (("title", stat["title"]), ("aria-label", stat["label"])):
                check(text, f"{cell}: no {carrier}")
                check(re.sub(r"\D", "", text) == str(value), f"{cell}: {carrier} {text!r} loses the exact value")
                check(any(w in text.lower() for w in WORDS[lang][stat["k"]]),
                      f"{cell}: {carrier} {text!r} has no {lang} label")


def layout(card, label):
    """One counter line inside the card: no wrap, no clipped digit, button on the card floor."""
    where, outline = label, card["card"]
    for stat in card["stats"]:
        check(stat["l"] >= outline["l"] - 1 and stat["r"] <= outline["r"] + 1,
              f"{where}: {stat['k']} spills out of the card")
        check(stat["scroll"] <= stat["client"] + 1,
              f"{where}: {stat['k']} is clipped ({stat['scroll']}px of text in {stat['client']}px)")
        check(stat["text"] != "", f"{where}: {stat['k']} paints no number")
        if stat["value"]:
            check(stat["value"]["w"] > 0 and stat["value"]["r"] <= outline["r"] + 1,
                  f"{where}: the {stat['k']} number paints outside the card")
    for a, b in combinations(card["stats"], 2):
        check(area(a, b) == 0, f"{where}: counters {a['k']} and {b['k']} overlap")
        check(abs(a["t"] - b["t"]) <= 1 and abs(a["b"] - b["b"]) <= 1,
              f"{where}: counters {a['k']} and {b['k']} are on two lines")
    for stat in card["stats"]:
        for other in ("head", "desc", "join"):
            if card[other]:
                check(area(stat, card[other]) == 0, f"{where}: {stat['k']} overlaps the {other}")
    if card["row"] and card["stats"]:
        check(card["row"]["h"] <= max(s["h"] for s in card["stats"]) + 2,
              f"{where}: the counter row is {card['row']['h']}px, taller than its one line")
    if card["desc"]:
        check(card["desc"]["clamp"] == "2",
              f"{where}: the description clamps to {card['desc']['clamp']} lines, not 2")
        check(card["desc"]["h"] <= card["desc"]["lineHeight"] * 2 + 3,
              f"{where}: the description is {card['desc']['h']}px, more than two lines")
    if card["join"]:
        check(0 <= outline["b"] - card["join"]["b"] <= 8,
              f"{where}: the button sits {outline['b'] - card['join']['b']}px off the card bottom")
        check(card["join"]["l"] >= outline["l"] - 1 and card["join"]["r"] <= outline["r"] + 1,
              f"{where}: the button spills out of the card")


def lang_ready(page, lang):
    """Wait for the page and its counter labels to speak one language, the page's own."""
    page.wait_for_function("""want => {
        if (!(document.documentElement.lang || "").toLowerCase().startsWith(want)) return false;
        const node = document.querySelector("#catalogGrid [data-stat]");
        if (!node) return false;
        const text = (node.getAttribute("aria-label") || "") + " " + (node.getAttribute("title") || "");
        return want === "zh" ? /下载|点赞|喜欢|浏览|查看/.test(text) : /download|like|view/i.test(text);
    }""", arg=lang)


def run(page):
    el = page.locator
    page.goto(URL)
    expect(el("#fields")).to_be_enabled()
    el('[data-view="community"]').click()
    settle(page, count=1, natural=1536)
    fresh(page, "first page")

    # 1. Twenty-four loud covers on one wide page: every single one paints its own pet, whole.
    page.set_viewport_size(WIDE)
    search(page, "wall")
    settle(page, count=24, natural=192)
    decode(page, 24)
    items, cards = fresh(page, "wall")
    palette = page.evaluate("() => fixture.palette")
    check(len(cards) == 24, f"{len(cards)} cards for 24 pets")
    for card, item in zip(cards, items):
        picture(card, "cover", f"wall {item['slug']}")
        check(card["img"]["src"] == item["image"],
              f"wall {item['slug']}: the cover is not the one the catalog published")
    # The decoded pixels themselves must be this pet's cover, not a neighbour's and not a monogram.
    pixels = page.evaluate("""() => [...document.querySelectorAll("#catalogGrid article .portrait img")].map(img => {
        const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
        const x = c.getContext("2d"); x.drawImage(img, 0, 0);
        const d = x.getImageData(img.naturalWidth >> 1, img.naturalHeight >> 1, 1, 1).data;
        return [d[0], d[1], d[2]];
    })""")
    check(len(pixels) == 24, f"{len(pixels)} covers could be sampled")
    for index, pixel in enumerate(pixels):
        want = palette[index]
        check(max(abs(a - b) for a, b in zip(pixel, want)) <= 16,
              f"wall pet-{index}: the painted pixel {pixel} is not that pet's cover {want}")
    counters(cards, items, "en", "wall")
    errors = page.evaluate("fixture.errors")
    check(not errors, errors)

    # 2. The counter row and the description survive the narrowest sidebar and the widest page.
    for width in WIDTHS:
        page.set_viewport_size({"width": width, "height": 1080 if width == 1280 else 760})
        page.evaluate("window.scrollTo(0, 0)")
        check(page.evaluate("document.documentElement.scrollWidth <= innerWidth"),
              f"{width}px: the page scrolls sideways once counters are shown")
        for card in page.evaluate(REPORT):
            layout(card, f"wall {width} {card['key']}")

    # 3. The page's own language labels every counter, and the whole number stays in title/aria.
    page.set_viewport_size(WIDE)
    page.evaluate("fixture.translate('zh-CN')")
    lang_ready(page, "zh")
    items, cards = fresh(page, "wall zh")
    counters(cards, items, "zh", "wall zh")
    page.evaluate("fixture.translate('en')")
    lang_ready(page, "en")
    items, cards = fresh(page, "wall en")
    counters(cards, items, "en", "wall en")

    # 4. A 384x416 double poster is one picture shown whole, never a two-column atlas.
    item, card = only(page, "double", "pet-10", "double")
    counters([card], [item], "en", "double")
    layout(card, "double 1280")

    # 5. Three large counts stay on one line at every width, the exact values in title/aria.
    page.set_viewport_size(WIDE)
    item, card = only(page, "big", "pet-11", "cover", stats=3)
    counters([card], [item], "en", "big")
    for width in WIDTHS:
        page.set_viewport_size({"width": width, "height": 900})
        page.evaluate("window.scrollTo(0, 0)")
        check(page.evaluate("document.documentElement.scrollWidth <= innerWidth"),
              f"big {width}px: the page scrolls sideways")
        card = page.evaluate(REPORT)[0]
        check(len(card["stats"]) == 3, f"big {width}px: {len(card['stats'])} of 3 counts are shown")
        layout(card, f"big {width}")
    page.set_viewport_size(WIDE)

    # 6. A six-frame Petdex strip shows its first frame only, not six squeezed ones.
    item, card = only(page, "strip", "pet-3", "strip", source="preview")
    counters([card], [item], "en", "strip")

    # 7. An eight-column atlas is cropped to its first frame instead of being squeezed in whole.
    item, card = only(page, "atlas", "pet-4", "atlas")

    # 8. A preview that does not decode falls back to the atlas - once, not in a loop.
    page.evaluate("fixture.attempts = []")
    item, card = only(page, "previewdead", "pet-5", "atlas")
    tries = {src for _, src in page.evaluate("() => fixture.attempts")}
    check(tries <= {item["preview"], item["image"]},
          f"previewdead: {len(tries)} pictures were requested, not just the preview and its fallback")
    check(item["image"] in tries, "previewdead: the atlas fallback was never requested")

    # 9. A cover that does not decode falls back to the published spritesheet.
    page.evaluate("fixture.attempts = []")
    item, card = only(page, "posterdead", "pet-6", "atlas", source="fallbackImage")
    tries = [src for _, src in page.evaluate("() => fixture.attempts")]
    check(set(tries) == {item["image"], item["fallbackImage"]},
          f"posterdead: {len(set(tries))} pictures were requested instead of cover then sheet")

    # 10. Two broken pictures end on the monogram, after two attempts and no more.
    page.evaluate("fixture.attempts = []")
    search(page, "posterdead2")
    page.wait_for_function("""() => {
        const grid = document.getElementById("catalogGrid");
        const card = grid && grid.querySelector("article");
        if (!card || grid.getAttribute("aria-busy") !== "false") return false;
        if (!(card.dataset.key || "").endsWith(":pet-7")) return false;
        const box = card.querySelector(".portrait");
        return !!box && !box.querySelector("img") && box.textContent.trim() === "P";
    }""")
    items, cards = fresh(page, "posterdead2")
    card = cards[0]
    check(card["img"] is None, "posterdead2: a picture that never decodes still occupies the box")
    check(card["plain"] == "P", f"posterdead2: the monogram shows {card['plain']!r}, not the first letter")
    counters([card], items, "en", "posterdead2")
    tries = page.evaluate("() => fixture.attempts")
    check(len(tries) <= 3, f"posterdead2: {len(tries)} attempts - the fallback chain loops")
    page.wait_for_timeout(400)
    check(not page.evaluate("""() => document.querySelectorAll("#catalogGrid article .portrait img").length"""),
          "posterdead2: the broken picture came back")

    # 11. A page with no positive count at all shows no row anywhere: zeros and missing fields stay
    #     silent, and a real zero never invents a row of its own.
    search(page, "zeros")
    settle(page, keys=["pet-12", "pet-13"], count=2, stats=0)
    items, cards = fresh(page, "zeros")
    check(len(cards) == 2, f"zeros: {len(cards)} cards")
    counters(cards, items, "en", "zeros")
    check(not page.evaluate("""() => document.querySelectorAll("#catalogGrid [data-stat]").length"""),
          "zeros: a page with nothing positive still paints counters")

    # 12. The counter row costs the description line it replaced: clamp 2, button on the card bottom.
    for width in (280, 380, 430):
        page.set_viewport_size({"width": width, "height": 760})
        _, with_stats = only(page, "pair", "pet-2", stats=2)
        page.set_viewport_size({"width": width, "height": 760})
        _, without = only(page, "pair0", "pet-2", stats=0)
        check(without["stats"] == [] and without["row"] is None,
              f"{width}: a card with nothing to count still shows a counter row")
        check(with_stats["stats"], f"{width}: a card with counters shows none")
        grew = with_stats["card"]["h"] - without["card"]["h"]
        line = without["desc"]["lineHeight"]
        check(0 < grew <= line + 8,
              f"{width}: counters added {grew}px to a card where one description line is {line:.0f}px")
        layout(with_stats, f"pair {width}")


def main():
    problems = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROME_PATH") or None)
        context = browser.new_context(locale="en", viewport={"width": 280, "height": 760},
                                      reduced_motion="reduce")
        context.add_init_script(HOST)
        page = context.new_page()
        page.on("pageerror", lambda error: problems.append(str(error)))
        page.on("request", lambda req: problems.append(req.url)
                if req.url.startswith(("http:", "https:")) else None)
        run(page)
        assert not problems, problems
        context.close()
        browser.close()
    print("OK: 24/24 covers really painted, double poster whole, preview and atlas fallbacks, "
          "first frame only, page-derived counter rows in one language, large counts on one line, "
          "two-line descriptions")


if __name__ == "__main__":
    main()
