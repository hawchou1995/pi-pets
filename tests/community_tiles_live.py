"""Opt-in Chromium check: render the two live catalogs through an isolated plugin child."""
import os
import tempfile
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from community_live import start, call, finish

ROOT = Path(__file__).resolve().parents[1]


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
            expect(page.locator("#localGrid button").first).to_be_visible()
            assert not catalogs
            page.locator('[data-view="community"]').click()
            for source in ("petdex", "codex"):
                if source == "codex":
                    page.locator('[data-source="codex"]').click()
                cards = page.locator("#catalogGrid article")
                expect(cards).to_have_count(24, timeout=45000)
                params, result = catalogs[-1]
                assert params == {"source": source, "query": "", "page": 0}, params
                for card, item in zip(cards.all(), result["items"], strict=True):
                    for selector, value in (("h3", item["name"]), ("p", item["description"])):
                        label = card.locator(selector)
                        expect(label).to_be_visible()
                        txt = label.inner_text().strip()
                        assert txt and (not value or txt == value), (source, value, txt)
                for width, expected_cols in ((220, 2), (280, 2), (430, 3), (576, 4), (1280, 6)):
                    page.set_viewport_size({"width": width, "height": 760})
                    rects = cards.evaluate_all("cs=>cs.map(c=>[c.offsetLeft,c.offsetTop])")
                    cols = sum(y == rects[0][1] for x, y in rects)
                    assert cols == expected_cols and rects[1][0] > rects[0][0], (source, width, rects)
                    cards.first.locator("button").click(trial=True)
                    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (source, width)
                    print(source, width, cols, "columns; 24 names and descriptions", flush=True)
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
                page.locator("#next").click()
                expect(page.locator("#pageNumber")).to_contain_text("2")
                expect(cards.first).to_be_visible(timeout=45000)
                params, second = catalogs[-1]
                assert params == {"source": source, "query": "", "page": 1}
                assert 0 < len(second["items"]) <= 24
                expect(cards).to_have_count(len(second["items"]))
                assert first_keys.isdisjoint(cards.evaluate_all("cs=>cs.map(c=>c.dataset.key)"))
                page.set_viewport_size({"width": 280, "height": 760})
            browser.close()
        finally:
            finish(child)


if __name__ == "__main__":
    run()
