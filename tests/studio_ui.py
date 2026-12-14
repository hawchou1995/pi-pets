"""Offline browser tests for the pet studio. Run: python tests/studio_ui.py
Optional environment: CHROME_PATH, PI_PET_PACKAGE. No host, network or user library needed.
"""
import base64
import os
import re
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


PACKAGE = Path(os.getenv("PI_PET_PACKAGE") or Path(__file__).resolve().parents[1] / "package")
URL = (PACKAGE / "renderer/settings.html").resolve().as_uri()

# The host fixture never decodes or finishes a job on behalf of the page.
HOST = """
(() => {
  const pixel = () => document.createElement("canvas").toDataURL("image/png");
  const s = window.fixture = {
    calls: [], errors: [], locale: "en", job: null, n: 0,
    settings: {active: "sprout", size: 100, bubbles: true, pets: [
      {id: "sprout", name: "Moss", source: "builtin"},
      {id: "raven", name: "Raven", source: "zip"}
    ]}
  };
  const callbacks = new Map();
  s.translate = locale => callbacks.get("appearance:changed")({locale, theme: "dark"});
  if (sessionStorage.getItem("test-library")) s.settings = JSON.parse(sessionStorage.getItem("test-library"));
  window.pluginBridge = {
    on: (event, fn) => callbacks.set(event, fn),
    invoke: async (channel, p) => {
      s.calls.push([channel, p]);
      switch (channel) {
        case "app.getAppearance": return {locale: s.locale, theme: "light"};
        case "pet.settings": return structuredClone(s.settings);
        case "pet.image": return "data:image/png;base64,AAAA"; // gallery paints fallback
        case "pet.choose": s.settings.active = p.id; return true;
        case "pet.catalog":
          if (s.failCatalog) { s.failCatalog = false; throw Error("offline"); }
          if (p.query === "slow") {
            await new Promise(resolve => s.release = resolve);
            throw Error("stale failure");
          }
          // A cover poster is one 192x208 picture, a double poster one 384x416 picture, and an
          // atlas is eight columns of 192x208 frames: only the atlas is a frame grid.
          const size = p.query === "poster" ? [192, 208] : p.query === "double" ? [384, 416]
            : p.query === "atlas" ? [1536, 1872] : null;
          let image = "data:image/png;base64,AAAA"; // broken on purpose: a monogram must appear
          if (size) {
            const canvas = document.createElement("canvas");
            canvas.width = size[0]; canvas.height = size[1];
            image = canvas.toDataURL("image/png");
          }
          const item = {
            name: [p.source, p.query || "demo", p.page].join(" / "),
            slug: "bird-" + p.page, author: "Demo author", image,
            libraryId: p.source + ":bird-" + p.page,
            description: p.query === "nodesc" ? "" : "<b>Demo</b>" + "x".repeat(240),
            // The catalog's own counters. codex-pets.net publishes a download count that is zero
            // for every pet and Petdex publishes no view count at all: both have to disappear.
            stats: p.query === "atlas"
              ? {downloads: 0, likes: 21, views: 9}
              : {downloads: 340, likes: 12, views: p.source === "codex" ? 75 : null},
            preview: null, fallbackImage: null
          };
          const items = p.query === "empty" ? [] : p.query === "dupe" ? [item, {...item}] : [item];
          return {items, hasMore: p.page === 0 && p.query !== "empty"};
        case "pet.import":
          s.job = {token: String(++s.n), payload: p, status: "working", reads: 0};
          return {token: s.job.token};
        case "pet.job": case "pet.preview": case "pet.finish": {
          const j = s.job;
          if (!j || p.token !== j.token) { s.errors.push("wrong token"); throw Error("expired"); }
          if (channel === "pet.job") {
            if (j.status === "working" && ++j.reads >= 2) j.status = "decode";
            return {token: j.token, status: j.status};
          }
          if (j.status !== "decode") { s.errors.push("unexpected phase"); throw Error("wrong phase"); }
          if (channel === "pet.preview") return j.payload.code === "broken" ? "data:image/png;base64,AAAA" : pixel();
          j.status = p.valid ? "done" : "error";
          if (p.valid) {
            const id = j.payload.community ? j.payload.source + ":" + j.payload.code : j.payload.code || "zipped";
            s.settings.pets.push({id, name: id, source: j.payload.source || "zip"});
            if (!j.payload.community) s.settings.active = id;
          }
          return true;
        }
        default: s.errors.push(channel); throw Error("unknown channel");
      }
    }
  };
})();
"""


def run(page):
    el = page.locator
    def calls(channel):
        return page.evaluate("c => fixture.calls.filter(([k]) => k === c).map(([,p]) => p)", channel)

    def wait_js(expr):
        for _ in range(100):
            if page.evaluate(expr):
                return
            page.wait_for_timeout(50)
        raise AssertionError(expr)

    def search(term):
        el("#query").fill(term)
        el("#query").press("Enter")

    def fits():
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "horizontal overflow"

    page.goto(URL)
    expect(el("#fields")).to_be_enabled()
    expect(el("#heading")).to_have_text("Pet Settings")
    assert not calls("pet.catalog"), "local home must not contact community catalogs"
    expect(el("[data-view]")).to_have_count(2)
    expect(el("#fields")).to_be_visible()
    expect(el("summary")).to_be_visible()
    expect(el("#localGrid button[data-id]")).to_have_count(2)
    expect(el("#community")).to_be_hidden()
    assert el("summary").bounding_box()["y"] < el("#libraryTitle").bounding_box()["y"]
    fits()

    page.set_viewport_size({"width": 1280, "height": 760})
    def bounds(section):
        return page.locator(f".mast, #sections, #{section}").evaluate_all(
            "els => els.map(el => {const r=el.getBoundingClientRect(); return [r.left,r.right]})")
    widths = [bounds("library")]
    # The sidebar opens with the desktop-pet entry, then the two views.
    page.keyboard.press("Tab")
    expect(el("#openPet")).to_be_focused()
    page.keyboard.press("Tab")
    expect(el('[data-view="library"]')).to_be_focused()
    page.keyboard.press("Tab")
    page.keyboard.press("Enter")
    expect(el("#fields")).to_be_hidden()
    expect(el("#localGrid")).to_be_hidden()
    expect(el("#community")).to_be_visible()
    expect(el(".entry h3")).to_have_text("petdex / demo / 0")
    widths.append(bounds("community"))
    page.keyboard.press("Shift+Tab")
    page.keyboard.press("Enter")
    expect(el("#fields")).to_be_visible()
    expect(el("#localGrid button[data-id]")).to_have_count(2)
    widths.append(bounds("library"))
    assert widths == [[[240, 1040]] * 3] * 3, widths
    page.set_viewport_size({"width": 280, "height": 760})
    wait_js("fixture.calls.some(([k]) => k === 'pet.image')")
    expect(el('[data-id="raven"] canvas')).to_be_visible()
    el('[data-id="raven"]').click()
    expect(el('[data-id="raven"]')).to_have_attribute("aria-pressed", "true")
    assert calls("pet.choose") == [{"id": "raven"}]

    el('[data-view="community"]').click()
    expect(el(".entry h3")).to_have_text("petdex / demo / 0")
    expect(el(".entry b")).to_have_count(0)  # untrusted description is text, not markup
    expect(el(".entry img")).to_have_count(0)  # broken catalog image gets a monogram
    # The field guide is a wall of cards: two columns at sidebar width, one portrait frame per
    # card, the pet's own name and description, and a quick-add button that names its pet.
    columns = page.evaluate("getComputedStyle(document.getElementById('catalogGrid')).gridTemplateColumns")
    assert len(columns.split()) >= 2, columns
    assert page.evaluate("document.querySelector('.entry').getBoundingClientRect().width < innerWidth / 2")
    expect(el(".entry .portrait")).to_have_count(1)
    expect(el(".entry p")).to_contain_text("<b>Demo</b>")
    assert page.evaluate("document.querySelector('.entry').title") == "<b>Demo</b>" + "x" * 240
    expect(el(".join")).to_have_attribute("aria-label", "Add to library: petdex / demo / 0")
    expect(el("#pageNumber")).to_have_text("Page 1")

    # A single cover poster is one picture and fills the card whole; a double-size 384x416 poster is
    # one picture too (never a two-column sheet); an eight-column atlas of 192x208 frames is cropped
    # to its first frame instead of being squeezed in as the whole sheet.
    search("poster")
    wait_js("(() => {const i = document.querySelector('.entry .portrait img');"
            " return !!i && i.naturalWidth === 192 && i.classList.contains('flat');})()")
    search("atlas")
    wait_js("(() => {const i = document.querySelector('.entry .portrait img');"
            " return !!i && i.naturalWidth === 1536 && !i.classList.contains('flat');})()")
    assert page.evaluate("document.querySelector('.entry .portrait img').getBoundingClientRect().width") > \
        page.evaluate("document.querySelector('.entry .portrait').getBoundingClientRect().width") * 4
    search("double")
    wait_js("(() => {const i = document.querySelector('.entry .portrait img');"
            " const box = document.querySelector('.entry .portrait');"
            " return !!i && i.naturalWidth === 384 && i.naturalHeight === 416"
            " && i.classList.contains('flat') && !i.classList.contains('sheet')"
            " && i.getBoundingClientRect().width <= box.getBoundingClientRect().width + 2;})()")
    search("")

    # A source without a blurb says so in the page's own language; nothing is invented.
    search("nodesc")
    expect(el(".entry p")).to_have_text("No description")
    assert page.evaluate("document.querySelector('.entry').title") == ""
    page.evaluate("fixture.translate('zh-CN')")
    expect(el(".entry p")).to_have_text("暂无简介")
    page.evaluate("fixture.translate('en')")
    expect(el(".entry p")).to_have_text("No description")
    search("")
    expect(el(".entry h3")).to_have_text("petdex / demo / 0")
    fits()
    el("#next").click()
    expect(el(".entry h3")).to_have_text("petdex / demo / 1")
    expect(el("#next")).to_be_disabled()
    el("#prev").click()
    expect(el("#prev")).to_be_disabled()
    search("slow")
    wait_js("typeof fixture.release === 'function'")
    search("swift")
    expect(el(".entry h3")).to_have_text("petdex / swift / 0")
    page.evaluate("fixture.release()")
    el('[data-source="codex"]').click()
    expect(el(".entry h3")).to_have_text("codex / swift / 0")
    expect(el("#retryCatalog")).to_be_hidden()
    search("empty")
    expect(el("#catalogStatus")).to_contain_text("No pets found")
    page.evaluate("fixture.failCatalog = true")
    search("finch")
    expect(el("#retryCatalog")).to_be_visible()
    el("#retryCatalog").click()
    expect(el(".entry h3")).to_have_text("codex / finch / 0")
    assert calls("pet.catalog")[-1] == {"source": "codex", "query": "finch", "page": 0}

    # Duplicate activations cannot create competing jobs. Switching sections during a job
    # must neither cancel its decoder nor cause the newly displayed pet to be selected.
    el(".join").evaluate("btn => { btn.click(); btn.click(); }")
    el('[data-view="library"]').click()
    expect(el('[data-id="codex:bird-0"]')).to_be_visible()
    expect(el('[data-id="raven"]')).to_have_attribute("aria-pressed", "true")
    assert calls("pet.import") == [{"kind": "code", "source": "codex", "code": "bird-0",
                                    "community": True, "sidebar": True}]
    assert calls("pet.choose") == [{"id": "raven"}]
    el("summary").click()
    expect(el("#importCode")).to_be_disabled()
    el("#code").fill("broken")
    el("#importCode").click()
    expect(el("#importStatus")).to_have_attribute("data-state", "error")
    expect(el("#code")).to_have_value("broken")
    assert calls("pet.finish")[-1] == {"token": "2", "valid": False}

    el("#code").fill("   goldfinch   ")
    el("#code").press("Enter")
    expect(el('[data-id="goldfinch"]')).to_have_attribute("aria-pressed", "true")
    assert calls("pet.import")[-1] == {"kind": "code", "source": "petdex", "code": "goldfinch",
                                      "sidebar": True}
    data = b"PK\x03\x04fixture"
    el("#zip").set_input_files({"name": "bird.zip", "mimeType": "application/zip", "buffer": data})
    expect(el('[data-id="zipped"]')).to_have_attribute("aria-pressed", "true")
    assert calls("pet.import")[-1] == {"kind": "zip", "base64": base64.b64encode(data).decode(),
                                      "sidebar": True}
    assert calls("pet.finish") == [{"token": str(i), "valid": i != 2} for i in range(1, 5)]
    assert len(calls("pet.preview")) == 4
    el("#zip").set_input_files({"name": "empty.zip", "mimeType": "application/zip", "buffer": b""})
    expect(el("#importStatus")).to_contain_text("non-empty ZIP")
    assert len(calls("pet.import")) == 4
    fits()

    page.evaluate("fixture.translate('zh-CN')")
    expect(el("#heading")).to_have_text("宠物设置")
    expect(el('[data-view="library"]')).to_have_text("我的宠物")
    expect(el("html")).to_have_attribute("data-theme", "dark")
    el('[data-view="community"]').click()
    expect(el(".entry h3")).to_have_text("codex / finch / 0")
    expect(el(".join")).to_have_text("已加入")
    page.evaluate("sessionStorage.setItem('test-library', JSON.stringify(fixture.settings))")
    page.reload()
    expect(el("#fields")).to_be_enabled()
    el('[data-view="community"]').click()
    expect(el(".join")).to_have_text("Add to library")  # same slug, different community
    el('[data-source="codex"]').click()
    expect(el(".join")).to_have_text("Added")
    expect(el(".join")).to_be_disabled()
    assert not calls("pet.import")
    page.evaluate("fixture.translate('zh-CN')")
    el('[data-view="library"]').click()
    page.evaluate("fixture.settings.pets = []; fixture.settings.active = null; dispatchEvent(new Event('focus'))")
    expect(el("#localEmpty")).to_contain_text("本地库暂无宠物")
    el('[data-view="community"]').click()
    expect(el(".join")).to_have_text("加入本地库")
    search("dupe")
    expect(el(".entry")).to_have_count(1)  # a repeated row is one card, not two

    # Counters come from the catalog's own numbers. A field no card on this page has a positive
    # value for is absent for the whole page (Petdex publishes no view count at all, codex-pets.net
    # publishes download counts that are zero everywhere); the rest carry the whole number in
    # title/aria-label in the page's language, and the description keeps two lines so the counter
    # row costs the line it replaced instead of pushing the button down.
    el('[data-source="petdex"]').click()
    search("")
    expect(el(".entry h3")).to_have_text("petdex / demo / 0")
    expect(el('.entry [data-stat="views"]')).to_have_count(0)
    expect(el(".entry [data-stat]")).to_have_count(2)
    labels = page.evaluate("""() => [...document.querySelectorAll('.entry [data-stat]')].map(n =>
        [n.dataset.stat, n.innerText.trim(), n.getAttribute('title') || '', n.getAttribute('aria-label') || ''])""")
    assert [row[0] for row in labels] == ["downloads", "likes"], labels
    for key, text, title, aria in labels:
        assert re.sub(r"\D", "", title or aria) == text.replace(",", ""), (key, text, title, aria)
        assert ("下载" if key == "downloads" else "赞") in title + aria, (key, title, aria)
    assert page.evaluate("getComputedStyle(document.querySelector('.entry p')).webkitLineClamp") == "2"
    el('[data-source="codex"]').click()
    search("atlas")
    expect(el(".entry h3")).to_have_text("codex / atlas / 0")
    expect(el('.entry [data-stat="downloads"]')).to_have_count(0)  # zero for every pet: no column
    expect(el('.entry [data-stat="likes"]')).to_have_text("21")
    assert not page.evaluate("fixture.errors")


def main():
    problems = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROME_PATH") or None)
        context = browser.new_context(locale="en", viewport={"width": 280, "height": 760},
                                      reduced_motion="reduce")
        context.add_init_script(HOST)
        page = context.new_page()
        page.on("pageerror", lambda error: problems.append(str(error)))
        page.on("request", lambda req: problems.append(req.url) if req.url.startswith(("http:", "https:")) else None)
        run(page)
        assert not problems, problems
        context.close()
        browser.close()
    print("OK: bilingual studio, local gallery, catalog races, sidebar-owned code/ZIP imports")


if __name__ == "__main__":
    main()
