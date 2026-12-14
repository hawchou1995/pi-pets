"""Opt-in Chromium check: render the two live catalogs through an isolated plugin child.

Every card is checked, not one of them: all 24 pictures have to decode and paint, and the counters
each card shows have to be the ones the same live payload published.
"""
import os
import tempfile
import time
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from community_live import start, call, finish

ROOT = Path(__file__).resolve().parents[1]
WIDE = {"width": 1280, "height": 1080}

# Every counter a card can paint, in the page's own language only: the live child reports whatever
# language the machine uses, and the label follows it instead of carrying both at once.
WORDS = {"en": {"downloads": ("download",), "likes": ("like",), "views": ("view",)},
         "zh": {"downloads": ("下载",), "likes": ("点赞", "喜欢", "赞"), "views": ("浏览", "查看")}}
# The only frame grids the two sites publish. Anything else - the 384x416 double poster included -
# is one still picture and has to be shown whole.
SHEETS = {(1152, 208): 6, (1536, 1872): 8, (1536, 2288): 8}

REPORT = """
() => {
  const rect = n => {
    const b = n.getBoundingClientRect();
    return {l: Math.round(b.left), t: Math.round(b.top), w: Math.round(b.width),
            h: Math.round(b.height), r: Math.round(b.right), b: Math.round(b.bottom)};
  };
  const alpha = css => {
    const m = /rgba?\\(([^)]+)\\)/.exec(css || ""); const parts = m ? m[1].split(",").map(Number) : [];
    return parts.length > 3 ? parts[3] : 1;
  };
  const textRects = box => {
    const out = []; const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (!n.nodeValue.trim()) continue;
      const style = getComputedStyle(n.parentElement);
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
    return {
      key: card.dataset.key || "",
      name: card.querySelector("h3") ? card.querySelector("h3").innerText.trim() : "",
      text: card.querySelector("p") ? card.querySelector("p").innerText.trim() : "",
      title: card.getAttribute("title") || "",
      card: rect(card),
      box: box ? rect(box) : null,
      overflow: box ? getComputedStyle(box).overflow : null,
      plain: box ? box.textContent.trim() : "",
      letters: box ? textRects(box) : [],
      img: img ? Object.assign(rect(img), {natural: [img.naturalWidth, img.naturalHeight],
        src: img.currentSrc || img.getAttribute("src") || "", complete: img.complete,
        flat: img.classList.contains("flat")}) : null,
      stats: [...card.querySelectorAll("[data-stat]")].map(n => Object.assign(rect(n), {
        k: n.dataset.stat, text: n.innerText.trim(),
        label: n.getAttribute("aria-label") || "", title: n.getAttribute("title") || ""}))
    };
  });
}
"""


def area(a, b):
    return max(0, min(a["l"] + a["w"], b["l"] + b["w"]) - max(a["l"], b["l"])) * \
        max(0, min(a["t"] + a["h"], b["t"] + b["h"]) - max(a["t"], b["t"]))


def one(text):
    return " ".join(text.split())

def lang_of(page):
    """The live page's own language decides every counter label, never both at once."""
    return "zh" if page.evaluate(
        "(document.documentElement.lang || '').toLowerCase().startsWith('zh')") else "en"


def library_painted(page, timeout=20000):
    """The host opens this panel only once the plugin answers, so a direct load can lose that first
    read; the page itself re-reads the library on window focus, so nudge that instead of measuring
    a page that never painted."""
    deadline = time.monotonic() + timeout / 1000
    while not page.evaluate("document.querySelectorAll('#localGrid button').length > 0"):
        assert time.monotonic() < deadline, "the local library never painted"
        page.evaluate("dispatchEvent(new Event('focus'))")
        page.wait_for_timeout(200)


def settle(page, prefix, count=None, changed=None, timeout=45000):
    """Wait for the grid to hold the requested source's finished page, never a stale one."""
    page.wait_for_function("""arg => {
        const grid = document.getElementById("catalogGrid");
        if (!grid || grid.getAttribute("aria-busy") !== "false") return false;
        const status = document.getElementById("catalogStatus");
        if (!status || status.dataset.state !== "ready") return false;
        const keys = [...grid.querySelectorAll("article")].map(c => c.dataset.key || "");
        if (!keys.length || keys.some(k => !k.startsWith(arg.prefix))) return false;
        if (arg.count !== null && keys.length !== arg.count) return false;
        return arg.changed === null || keys[0] !== arg.changed;
    }""", arg={"prefix": prefix, "count": count, "changed": changed}, timeout=timeout)


def decode_all(page, expected, timeout=60000):
    """Scroll like a reader until every lazy picture in the page has really decoded."""
    for _ in range(30):
        ready = page.evaluate("""() => [...document.querySelectorAll("#catalogGrid article .portrait img")]
            .map(i => i.complete && i.naturalWidth > 0)""")
        if len(ready) == expected and all(ready):
            page.evaluate("window.scrollTo(0, 0)")
            return len(ready)
        page.evaluate("window.scrollBy(0, innerHeight * 0.7)")
        page.wait_for_timeout(120)
    page.wait_for_function("""n => [...document.querySelectorAll("#catalogGrid article .portrait img")]
        .filter(i => i.complete && i.naturalWidth > 0).length === n""", arg=expected, timeout=timeout)
    return expected


def frame(card, where):
    """The painted picture has to be frame 0 of its sheet, filling the portrait box whole."""
    box, img = card["box"], card["img"]
    assert box and img and img["complete"] and img["natural"][0] > 0, f"{where}: no decoded picture"
    assert card["overflow"] in ("hidden", "clip"), f"{where}: the portrait clips nothing ({card['overflow']})"
    span_x = (box["l"] - img["l"]) / img["w"] * img["natural"][0]
    span_y = (box["t"] - img["t"]) / img["h"] * img["natural"][1]
    span_w = box["w"] / img["w"] * img["natural"][0]
    span_h = box["h"] / img["h"] * img["natural"][1]
    cover_w = min(box["r"], img["r"]) - max(box["l"], img["l"])
    cover_h = min(box["b"], img["b"]) - max(box["t"], img["t"])
    assert abs(span_x) <= 2 and abs(span_y) <= 2, f"{where}: the first frame is not at the box origin ({span_x:.1f}, {span_y:.1f})"
    assert abs(cover_w - box["w"]) <= 2 and abs(cover_h - box["h"]) <= 2, \
        f"{where}: the picture covers {cover_w}x{cover_h} of a {box['w']}x{box['h']} box"
    assert area({"l": box["l"] + box["w"] / 2, "t": box["t"] + box["h"] / 2, "w": 2, "h": 2},
                {"l": img["l"], "t": img["t"], "w": img["w"], "h": img["h"]}) == 4, \
        f"{where}: the box centre is outside the picture"
    for letter in card["letters"]:
        assert area(letter, box) <= 2, f"{where}: a monogram paints over the picture"
    shape = tuple(img["natural"])
    if img["flat"]:
        # One picture shown whole - and never one of the real frame grids squeezed down to fit.
        assert shape not in SHEETS, f"{where}: a {shape} frame grid is shown as one whole picture"
        assert span_w >= img["natural"][0] - 4 and span_h >= img["natural"][1] - 4, \
            f"{where}: a single picture is cropped to {span_w:.0f}x{span_h:.0f}"
    else:
        # A sheet is cropped to one frame: never the whole sheet, never two frames.
        assert shape in SHEETS, f"{where}: {shape} is laid out as a frame grid"
        assert span_w <= img["natural"][0] / 2, f"{where}: {span_w:.0f}px of a {img['natural'][0]}px sheet is one frame?"
        assert 0.85 <= span_w / span_h <= 1.02, f"{where}: the visible frame is {span_w:.0f}x{span_h:.0f}, not one 192x208 frame"
    return span_w, span_h


def counters(cards, items, lang, where):
    """Each card paints the counters the same payload published, labelled in the page's language."""
    by_key = {i[0] + ":" + i[1]["slug"]: i[1] for i in items}
    visible = [f for f in ("downloads", "likes", "views")
               if any((i[1]["stats"].get(f) or 0) > 0 for i in items)]
    for card in cards:
        item = by_key[card["key"]]
        stats, shown = item["stats"], f"{where} {card['key']}"
        keys = [s["k"] for s in card["stats"]]
        assert len(keys) == len(set(keys)), f"{shown}: {keys} repeats a counter"
        assert set(keys) <= set(visible), f"{shown}: shows {sorted(set(keys) - set(visible))}, a field no card on this page counts"
        required = [f for f in visible if (stats.get(f) or 0) > 0]
        if not required:
            assert not keys, f"{shown}: shows {keys} although the card has nothing positive to count"
            continue
        assert set(required) <= set(keys), f"{shown}: hides {sorted(set(required) - set(keys))}"
        for stat in card["stats"]:
            value, cell = stats[stat["k"]], f"{shown} {stat['k']}"
            assert stat["text"], f"{cell}: shows nothing"
            for carrier in (stat["label"], stat["title"]):
                assert carrier, f"{cell}: neither aria-label nor title names the count"
                digits = "".join(c for c in carrier if c.isdigit())
                assert digits == str(value), f"{cell}: {carrier!r} loses the value {value}"
                assert any(w in carrier.lower() for w in WORDS[lang][stat["k"]]), \
                    f"{cell}: {carrier!r} has no {lang} label"


def run():
    with tempfile.TemporaryDirectory(dir=os.environ["PI_SCRATCH_DIR"]) as data, sync_playwright() as pw:
        child = start(data)
        try:
            browser = pw.chromium.launch(executable_path=os.environ["CHROME_PATH"])
            page = browser.new_page(locale="zh-CN", viewport={"width": 280, "height": 760}, reduced_motion="reduce")
            catalogs = []

            def invoke(channel, payload=None):
                result = call(child, channel, **(payload or {}))
                if channel == "pet.catalog":
                    catalogs.append((payload, result))
                return result

            page.expose_function("petTestInvoke", invoke)
            page.add_init_script("window.pluginBridge={invoke:(c,p)=>window.petTestInvoke(c,p),on:()=>()=>{}}")
            page.goto((ROOT / "package/renderer/settings.html").as_uri())
            library_painted(page)
            assert not catalogs
            page.locator('[data-view="community"]').click()
            for source in ("petdex", "codex"):
                if source == "codex":
                    page.locator('[data-source="codex"]').click()
                cards = page.locator("#catalogGrid article")
                settle(page, source + ":")
                params, result = catalogs[-1]
                assert params == {"source": source, "query": "", "page": 0}, params
                items = result["items"]
                expect(cards).to_have_count(len(items), timeout=45000)
                for card, item in zip(cards.all(), items, strict=True):
                    for selector, value in (("h3", item["name"]), ("p", item["description"])):
                        label = card.locator(selector)
                        expect(label).to_be_visible()
                        txt = one(label.inner_text())
                        assert txt and (not value or one(value).startswith(txt) or txt.startswith(one(value))), \
                            (source, value, txt)
                    # A clamped blurb stays whole in the card's tooltip.
                    assert one(card.get_attribute("title") or "") == one(item["description"] or ""), \
                        (source, item["slug"], "description")

                # Every card, on one wide page, so all 24 lazy pictures really enter the viewport.
                page.set_viewport_size(WIDE)
                loaded = decode_all(page, len(items))
                assert loaded == len(items) == 24, (source, loaded, "of", len(items), "pictures decoded")
                report = page.evaluate(REPORT)
                assert len(report) == len(items), (source, len(report))
                previews = 0
                for card, item in zip(report, items):
                    frame(card, f"{source} {card['key']}")
                    if source == "petdex" and card["img"]["src"] == item["preview"]:
                        previews += 1
                        assert card["img"]["natural"] == [1152, 208], (source, item["slug"], card["img"]["natural"])
                    if source == "petdex" and item["preview"]:
                        assert card["img"]["src"] in (item["preview"], item["image"]), (source, item["slug"], "picture")
                    if source == "codex":
                        assert item["image"] and card["img"]["src"] in (item["image"], item["fallbackImage"]), \
                            (source, item["slug"], "picture")
                counters(report, [(source, item) for item in items], lang_of(page), source)
                print("PASS", source, loaded, "of", len(items), "pictures decoded and painted",
                      f"({previews} six-frame previews hit)" if source == "petdex" else "", flush=True)
                if source == "petdex":
                    assert previews, "no card ever used the six-frame preview the catalog published"

                page.set_viewport_size({"width": 280, "height": 760})
                for width, expected_cols in ((220, 2), (280, 2), (430, 3), (576, 4), (1280, 6)):
                    page.set_viewport_size({"width": width, "height": 760})
                    rects = cards.evaluate_all("cs=>cs.map(c=>[c.offsetLeft,c.offsetTop])")
                    cols = sum(y == rects[0][1] for x, y in rects)
                    assert cols == expected_cols and rects[1][0] > rects[0][0], (source, width, rects)
                    cards.first.locator("button").click(trial=True)
                    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (source, width)
                    print(source, width, cols, "columns", flush=True)
                first_keys = set(cards.evaluate_all("cs=>cs.map(c=>c.dataset.key)"))
                for width, height, minimum in ((220, 760, 2), (280, 720, 2), (430, 720, 2), (1280, 640, 2), (1280, 1000, 3)):
                    page.set_viewport_size({"width": width, "height": height})
                    page.evaluate("window.scrollTo(0,0)")
                    visible = cards.evaluate_all("""cs=>{
                        const rows = new Map();
                        for (const c of cs) {
                          const r=c.getBoundingClientRect();
                          rows.set(r.top, Math.max(rows.get(r.top) || 0, r.bottom));
                        }
                        return [...rows].filter(([top,bottom])=>top>=0 && bottom<=innerHeight).length;
                    }""")
                    print(source, width, height, visible, "complete rows above fold", flush=True)
                    assert visible >= minimum, (source, width, height, visible)

                # The next page is a new page of the same site: wait for its own cards, not page 1's.
                first_key = cards.first.evaluate("c=>c.dataset.key")
                page.set_viewport_size(WIDE)
                page.locator("#next").click()
                settle(page, source + ":", changed=first_key)
                params, second = catalogs[-1]
                assert params == {"source": source, "query": "", "page": 1}
                assert 0 < len(second["items"]) <= 24
                expect(cards).to_have_count(len(second["items"]))
                second_keys = cards.evaluate_all("cs=>cs.map(c=>c.dataset.key)")
                assert first_keys.isdisjoint(second_keys), (source, "the next page repeated page 1")
                page.set_viewport_size({"width": 280, "height": 760})
            browser.close()
        finally:
            finish(child)


if __name__ == "__main__":
    run()
