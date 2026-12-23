"""Offline Chromium regression for the community grid at every page width.
Run after placing beside ``community_cards_ui.py`` (or from this folder):
    python tests/community_grid_ui.py

It reuses the real settings page and the existing browser fixture, wrapping only ``pet.catalog``
so both real sources publish a full 24-item page followed by a real 7-item last page. It pins:

* the grid follows the visible width of its own settings panel (the #page container), not the
  browser window: at the 800px panel a 1646px-wide viewport gets exactly 6 columns, 4 complete
  rows of 24 cards, ~125px cards and a 10px gap;
* at the same 1646px viewport, resizing only the panel width walks 6 -> 4 -> 3 -> 2 -> 1 columns
  at the 700/520/330/170px container boundaries and restoring the panel returns to 6 columns;
* both sources (Petdex and Codex Pets) at 1646, 1280, 880, 800, 760, 640, 576, 560, 430, 375,
  360, 300, 280, 250 and 220px, plus CSS viewports equivalent to 125%, 150% and 200% zoom, keep
  6, 4, 3 or 2 columns - never 5 columns, and never cards larger than ~170px when narrowing;
* every row of a full 24-card page is complete, including the last row;
* no card is duplicated, dropped or pushed outside the grid, and no page scrolls sideways;
* the grid itself never grows past the 800px panel cap;
* long titles and authors stay inside the card, clamped to two title lines and one ellipsised
  author line, with the full text kept in the DOM/card tooltip;
* every card still shows portrait, title, author, description, counters and add button without
  overlap; at 6 columns the add button label is not clipped;
* the 7-item last page renders exactly those seven real cards and no invented filler cards;
* next/previous paging really reloads page 1 and page 2 for both sources, and sorting still
  reloads a complete 6-column first page.
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

# Reuse the existing fixture from the same tests directory.
HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
from community_cards_ui import HOST, URL, check, fresh, layout  # noqa: E402

PAGE_SIZE = 24
TOTAL = 31
# Viewport widths exercised without touching the panel; the wide 1646px viewport is the one
# where the 800px panel must hold 6 columns.
WIDTHS = (1646, 1280, 880, 800, 760, 640, 576, 560, 430, 375, 360, 300, 280, 250, 220)
ZOOMS = (1.25, 1.5, 2.0)
MIN_ZOOM_WIDTH = 220
WIDE = {"width": 1280, "height": 1080}
PANEL_VIEWPORT = {"width": 1646, "height": 1080}

# The panel width (#page container, capped at 800px) decides the column count. 5 columns is never
# a stop: 24 cards would leave one empty cell in the last row.
BREAKPOINTS = ((170, 2), (330, 3), (520, 4), (700, 6))
# Same viewport, panel width only. Each threshold is pinned from both sides plus the restore.
PANEL_WIDTHS = (800, 760, 700, 699, 640, 520, 519, 480, 330, 329, 280, 170, 169, 160)
MAX_CARD_WIDTH = 170.5
SORT_CHOICE = {"petdex": "popular", "codex": "likes"}

# The existing fixture already paints the page, handles appearance/settings and records attempts.
# This layer only replaces the catalog reply: two sources, page 0 with 24 unique items and page 1
# with the remaining 7, so the real pager and real card builder are exercised. A few items carry
# deliberately long titles and author names to pin clamping and ellipsis inside the card.
GRID_FIXTURE = """
(() => {
  const s = window.fixture;
  const paint = (css, index) => {
    const c = document.createElement("canvas"); c.width = 192; c.height = 208;
    const x = c.getContext("2d"); x.fillStyle = css; x.fillRect(0, 0, 192, 208);
    return c.toDataURL("image/png");
  };
  const POSTERS = Array.from({length: 31}, (_, i) => paint("hsl(" + ((i * 37) % 360) + " 85% 45%)"));
  const LONG_NAME = " with an Extraordinarily Long Companion Title That Wraps Across Two Lines Safely";
  const LONG_AUTHOR = " of the Very Long Studio Name That Must Ellipsise Inside One Line";
  const make = (source, i) => {
    const slug = source + "-" + String(i).padStart(2, "0");
    const long = i % 8 === 0 || i === 23 || i === 30;
    return {
      slug,
      name: source.toUpperCase() + " Pet " + i + (long ? LONG_NAME : ""),
      author: "Maker " + i + (long ? LONG_AUTHOR : ""),
      libraryId: "community:" + slug,
      description: (long ? "A deliberately long grid regression companion that naps beside the cursor and wakes for every meeting. " : "A grid regression companion that naps beside the cursor and wakes for every meeting. ").repeat(3),
      image: POSTERS[i], fallbackImage: null, preview: null,
      stats: {downloads: 0, likes: 100 + i, views: null}
    };
  };
  const replyFor = p => {
    const source = p && p.source === "codex" ? "codex" : "petdex";
    const page = p && Number.isSafeInteger(p.page) && p.page >= 0 ? p.page : 0;
    const start = page * 24, end = Math.min(start + 24, 31), items = [];
    for (let i = start; i < end; i++) items.push(make(source, i));
    return {items, hasMore: end < 31};
  };
  const invoke = window.pluginBridge.invoke;
  window.pluginBridge.invoke = async (channel, p) => {
    if (channel !== "pet.catalog") return invoke(channel, p);
    s.calls.push([channel, p]);
    const reply = replyFor(p);
    s.last = reply.items;
    return reply;
  };
})();
"""

MEASURE = """
() => {
  const rect = n => {
    const b = n.getBoundingClientRect();
    return {l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height};
  };
  const detail = n => {
    if (!n) return null;
    const s = getComputedStyle(n);
    return Object.assign(rect(n), {
      scrollW: n.scrollWidth, clientW: n.clientWidth,
      scrollH: n.scrollHeight, clientH: n.clientHeight,
      clamp: s.webkitLineClamp,
      lineHeight: parseFloat(s.lineHeight),
      overflow: s.overflow,
      textOverflow: s.textOverflow,
      whiteSpace: s.whiteSpace,
      text: n.textContent
    });
  };
  const page = document.getElementById("page");
  const grid = document.getElementById("catalogGrid");
  const style = getComputedStyle(grid);
  const cards = [...grid.querySelectorAll("article")];
  return {
    inner: window.innerWidth,
    doc: document.documentElement.scrollWidth,
    grid: rect(grid),
    container: rect(page),
    display: style.display,
    gap: style.columnGap,
    rowGap: style.rowGap,
    gridScroll: grid.scrollWidth,
    gridClient: grid.clientWidth,
    cards: cards.map(card => {
      const portrait = card.querySelector(".portrait");
      const head = card.querySelector("h3");
      const author = card.querySelector("small");
      const desc = card.querySelector("p");
      const row = card.querySelector(".stats");
      const join = card.querySelector(".join");
      return {
        key: card.dataset.key || "",
        name: head ? head.textContent : "",
        button: join && join.dataset ? join.dataset.name || "" : "",
        title: card.getAttribute("title") || "",
        joinText: join ? join.textContent : "",
        joinLabel: join ? join.getAttribute("aria-label") || "" : "",
        card: rect(card),
        portrait: detail(portrait),
        head: detail(head),
        author: detail(author),
        desc: detail(desc),
        row: detail(row),
        join: detail(join)
      };
    })
  };
}
"""


def slugs(source, page):
    start = page * PAGE_SIZE
    end = min(start + PAGE_SIZE, TOTAL)
    return [f"{source}-{i:02d}" for i in range(start, end)]


def expected_columns(width):
    """Columns the settings panel must show for its own content width; 5 columns never exists."""
    cols = 1
    for minimum, value in BREAKPOINTS:
        if width >= minimum:
            cols = value
    return cols


def width_plan():
    """Base widths from the brief plus viewport widths a real browser zoom leaves for layout."""
    plan, seen = [], set()
    for width in WIDTHS:
        if width not in seen:
            seen.add(width)
            plan.append((width, f"{width}px"))
    for width in WIDTHS:
        for zoom in ZOOMS:
            effective = round(width / zoom)
            if effective < MIN_ZOOM_WIDTH or effective in seen:
                continue
            seen.add(effective)
            plan.append((effective, f"{effective}px ({width}px at {int(zoom * 100)}% zoom)"))
    return plan


def wait_page(page, source, page_no):
    keys = [f"{source}:{slug}" for slug in slugs(source, page_no)]
    page.wait_for_function("""arg => {
        const grid = document.getElementById("catalogGrid"), status = document.getElementById("catalogStatus");
        if (!grid || grid.getAttribute("aria-busy") !== "false") return false;
        if (!status || status.dataset.state !== "ready" || status.textContent.trim() !== "") return false;
        const cards = [...grid.querySelectorAll("article")];
        return cards.length === arg.keys.length && cards.every((c, i) => c.dataset.key === arg.keys[i]);
    }""", arg={"keys": keys})


def pager(page, label, page_no, more):
    state = page.evaluate("""() => ({
        hidden: document.getElementById("pager").hidden,
        prev: document.getElementById("prev").disabled,
        next: document.getElementById("next").disabled,
        text: document.getElementById("pageNumber").textContent.trim()
    })""")
    check(not state["hidden"], f"{label}: the pager is hidden")
    check(state["prev"] == (page_no == 0), f"{label}: previous disabled={state['prev']} on page {page_no + 1}")
    check(state["next"] == (not more), f"{label}: next disabled={state['next']} on page {page_no + 1}")
    check(str(page_no + 1) in state["text"], f"{label}: page label {state['text']!r} is not page {page_no + 1}")


def group_rows(cards, label):
    rows = []
    for card in cards:
        top = card["card"]["t"]
        if rows and abs(top - rows[-1][0]) <= 2:
            rows[-1][1].append(card)
        else:
            rows.append([top, [card]])
    ordered = []
    for index, (_, row) in enumerate(rows):
        row = sorted(row, key=lambda c: c["card"]["l"])
        if ordered and abs(row[0]["card"]["l"] - ordered[-1][0]["card"]["l"]) > 2:
            check(False, f"{label}: row {index + 1} does not start on the same column as the row above")
        ordered.append(row)
    return ordered


def overlap(a, b):
    dx = min(a["r"], b["r"]) - max(a["l"], b["l"])
    dy = min(a["b"], b["b"]) - max(a["t"], b["t"])
    return max(0.0, dx) * max(0.0, dy)


def check_px(value, label):
    return float(str(value).replace("px", ""))


def check_card_content(card, item, label, six_col):
    """Every visible part stays inside the card, in order, without overlap or clipping."""
    where, box = f"{label} {card['key']}", card["card"]
    for part_name in ("portrait", "head", "author", "desc", "join"):
        part = card[part_name]
        check(part is not None, f"{where}: {part_name} is missing")
        check(part["w"] > 0 and part["h"] > 0,
              f"{where}: {part_name} has no box ({part['w']:.1f}x{part['h']:.1f})")
        check(part["l"] >= box["l"] - 0.6 and part["r"] <= box["r"] + 0.6,
              f"{where}: {part_name} spills sideways out of the card")
        check(part["t"] >= box["t"] - 0.6 and part["b"] <= box["b"] + 0.6,
              f"{where}: {part_name} spills vertically out of the card")

    portrait = card["portrait"]
    check(abs(portrait["w"] - (box["w"] - 14)) <= 1.2,
          f"{where}: portrait is {portrait['w']:.1f}px inside a {box['w']:.1f}px card")
    check(abs(portrait["h"] / portrait["w"] - 208 / 192) <= 0.02,
          f"{where}: portrait {portrait['w']:.1f}x{portrait['h']:.1f} is not the 192:208 frame")

    head = card["head"]
    check(card["name"] == item["name"], f"{where}: title {card['name']!r} is not {item['name']!r}")
    check(head["clamp"] == "2", f"{where}: title clamps to {head['clamp']} lines, not 2")
    check(head["h"] >= head["lineHeight"] * 0.9, f"{where}: title paints no line")
    check(head["h"] <= head["lineHeight"] * 2 + 3,
          f"{where}: title is {head['h']:.1f}px, more than two lines")
    check(head["scrollW"] <= head["clientW"] + 1,
          f"{where}: title overflows its {head['clientW']}px box ({head['scrollW']}px)")

    author = card["author"]
    check(author["text"] == item["author"], f"{where}: author {author['text']!r} is not {item['author']!r}")
    check(author["whiteSpace"] == "nowrap" and author["textOverflow"] == "ellipsis",
          f"{where}: author is not a single ellipsised line")
    check(author["h"] <= author["lineHeight"] * 1.6 + 2,
          f"{where}: author wraps to {author['h']:.1f}px")

    desc = card["desc"]
    check(desc["text"] == item["description"], f"{where}: description text changed")
    check(card["title"] == item["description"], f"{where}: card tooltip loses the full description")
    check(desc["clamp"] == "2", f"{where}: description clamps to {desc['clamp']} lines, not 2")
    check(desc["h"] >= desc["lineHeight"] * 0.9, f"{where}: description paints no line")
    check(desc["h"] <= desc["lineHeight"] * 2 + 3,
          f"{where}: description is {desc['h']:.1f}px, more than two lines")
    check(desc["scrollW"] <= desc["clientW"] + 1,
          f"{where}: description overflows its {desc['clientW']}px box ({desc['scrollW']}px)")

    join = card["join"]
    check(card["button"] == item["name"], f"{where}: button names {card['button']!r}, not {item['name']!r}")
    check(card["joinText"] == "Add to library", f"{where}: add button says {card['joinText']!r}")
    check(join["w"] >= box["w"] - 14.5 and join["h"] >= 24,
          f"{where}: add button is {join['w']:.1f}x{join['h']:.1f}")
    if six_col:
        check(join["scrollW"] <= join["clientW"] + 1,
              f"{where}: add button label is clipped at 6 columns ({join['scrollW']}px in {join['clientW']}px)")

    parts = [card[name] for name in ("portrait", "head", "author", "desc", "row", "join") if card[name]]
    for first in range(len(parts)):
        for second in range(first + 1, len(parts)):
            check(overlap(parts[first], parts[second]) <= 0.5,
                  f"{where}: card parts overlap ({parts[first]} vs {parts[second]})")
    check(portrait["b"] <= head["t"] + 1, f"{where}: title overlaps the portrait")
    check(head["b"] <= author["t"] + 1, f"{where}: author overlaps the title")
    check(author["b"] <= desc["t"] + 1, f"{where}: description overlaps the author")
    if card["row"]:
        check(desc["b"] <= card["row"]["t"] + 1, f"{where}: counters overlap the description")
        check(card["row"]["b"] <= join["t"] + 1, f"{where}: add button overlaps the counters")
    else:
        check(desc["b"] <= join["t"] + 1, f"{where}: add button overlaps the description")
    check(-0.5 <= box["b"] - join["b"] <= 8,
          f"{where}: the button sits {box['b'] - join['b']:.1f}px off the card bottom")


def check_grid(page, source, page_no, label, panel=None, expect_cols=None):
    items, measured = fresh(page, label)
    wanted = slugs(source, page_no)
    check([i["slug"] for i in items] == wanted,
          f"{label}: the fixture published {[i['slug'] for i in items]}, not {wanted}")
    data = page.evaluate(MEASURE)
    keys = [c["key"] for c in data["cards"]]
    want_keys = [f"{source}:{slug}" for slug in wanted]
    check(keys == want_keys, f"{label}: cards {keys} are not the {len(want_keys)} published pets {want_keys}")
    check(len(set(keys)) == len(keys), f"{label}: duplicate cards on one page")
    check(data["display"] == "grid", f"{label}: #catalogGrid is {data['display']!r}, not a grid")

    container, grid, gap = data["container"], data["grid"], check_px(data["gap"], label)
    check(container["w"] <= 800 + 0.5,
          f"{label}: the settings panel is {container['w']:.1f}px wide, past the 800px cap")
    check(abs(grid["w"] - container["w"]) <= 0.5,
          f"{label}: the grid is {grid['w']:.1f}px inside a {container['w']:.1f}px panel")
    if panel is not None:
        check(abs(data["inner"] - PANEL_VIEWPORT["width"]) <= 0.5,
              f"{label}: the viewport changed to {data['inner']}px; only the panel should resize")
        check(abs(container["w"] - panel) <= 0.5,
              f"{label}: panel asked for {panel}px but measured {container['w']:.1f}px")
    check(grid["l"] >= -1 and grid["r"] <= data["inner"] + 1,
          f"{label}: the grid {grid['l']:.1f}..{grid['r']:.1f} spills outside {data['inner']}px")
    check(data["doc"] <= data["inner"] + 1,
          f"{label}: the page scrolls sideways ({data['doc']}px in {data['inner']}px)")
    check(data["gridScroll"] <= data["gridClient"] + 1,
          f"{label}: the grid clips {data['gridScroll']}px of cards into {data['gridClient']}px")
    check(8 <= gap <= 12, f"{label}: column gap is {data['gap']}, not about 10px")

    rows = group_rows(data["cards"], label)
    cols = len(rows[0])
    check(cols != 5, f"{label}: 5 columns would leave a full 24-card page short on its last row")
    want_cols = expect_cols if expect_cols is not None else expected_columns(container["w"])
    check(cols == want_cols,
          f"{label}: {cols} columns in a {container['w']:.1f}px panel; want {want_cols}")
    check(len(rows) == (len(wanted) + cols - 1) // cols,
          f"{label}: {len(wanted)} cards form {len(rows)} rows in {cols} columns")
    for index, row in enumerate(rows[:-1]):
        check(len(row) == cols, f"{label}: row {index + 1} has {len(row)} of {cols} cards")
    if len(wanted) == PAGE_SIZE:
        check(len(rows[-1]) == cols,
              f"{label}: last row has {len(rows[-1])} of {cols} cards - the final row is missing cells")
    else:
        remainder = len(wanted) - (len(rows) - 1) * cols
        check(0 < remainder <= cols, f"{label}: invalid last-row remainder {remainder}")
        check(len(rows[-1]) == remainder,
              f"{label}: last row has {len(rows[-1])} cards, expected {remainder} real cards")
        check(len(wanted) == 7, f"{label}: partial-page check expects 7 cards, got {len(wanted)}")

    # The 800px panel is the wide design target: 6 columns, 4 rows, ~125px cards, 10px gap.
    if abs(container["w"] - 800) <= 0.5:
        check(cols == 6, f"{label}: the 800px panel has {cols} columns, not 6")
        if len(wanted) == PAGE_SIZE:
            check(len(rows) == 4, f"{label}: 24 cards in 6 columns form {len(rows)} rows, not 4")
        check(abs(gap - 10) <= 0.5, f"{label}: the 800px panel gap is {data['gap']}, not 10px")
        for card in data["cards"]:
            check(abs(card["card"]["w"] - 125) <= 1.0,
                  f"{label} {card['key']}: 800px card is {card['card']['w']:.1f}px, not about 125px")

    width_ref = None
    left_ref = []
    for index, row in enumerate(rows):
        widths = [card["card"]["w"] for card in row]
        check(max(widths) - min(widths) <= 2,
              f"{label}: row {index + 1} cards differ in width ({min(widths):.1f}..{max(widths):.1f})")
        if width_ref is None:
            width_ref = widths[0]
        check(abs(widths[0] - width_ref) <= 2,
              f"{label}: row {index + 1} column width {widths[0]:.1f} differs from {width_ref:.1f}")
        for col, card in enumerate(row):
            if index == 0:
                left_ref.append(card["card"]["l"])
            else:
                check(abs(card["card"]["l"] - left_ref[col]) <= 2,
                      f"{label}: row {index + 1} column {col + 1} is not aligned with row 1")

    for card, item in zip(data["cards"], items):
        where = f"{label} {card['key']}"
        check(card["card"]["w"] > 0 and card["card"]["h"] > 0, f"{where}: card has no box")
        check(card["card"]["w"] <= MAX_CARD_WIDTH,
              f"{where}: card grew to {card['card']['w']:.1f}px when narrowing")
        check(card["card"]["l"] >= grid["l"] - 1 and card["card"]["r"] <= grid["r"] + 1,
              f"{where}: card spills sideways out of the grid")
        check(card["card"]["t"] >= grid["t"] - 1 and card["card"]["b"] <= grid["b"] + 1,
              f"{where}: card spills below the grid")
        check_card_content(card, item, label, cols == 6)

    for card in measured:
        layout(card, f"{label} {card['key']}")
    return cols, data


def sweep(page, source, page_no, label):
    for width, tag in width_plan():
        page.set_viewport_size({"width": width, "height": 1080 if width >= 900 else 760})
        page.evaluate("window.scrollTo(0, 0)")
        page.wait_for_timeout(20)
        check_grid(page, source, page_no, f"{label} {tag}")


def panel_sweep(page, source, page_no, label):
    """Keep the 1646px viewport; resize only the settings panel (#page) and then restore it."""
    page.set_viewport_size(PANEL_VIEWPORT)
    page.evaluate("window.scrollTo(0, 0)")
    for width in PANEL_WIDTHS:
        page.evaluate("w => { document.getElementById('page').style.maxWidth = w + 'px'; }", width)
        page.wait_for_timeout(20)
        cols, _ = check_grid(page, source, page_no, f"{label} panel {width}px", panel=width,
                             expect_cols=expected_columns(width))
        if width == 800:
            check(cols == 6, f"{label}: the 800px panel shows {cols} columns, not 6")
    page.evaluate("() => { document.getElementById('page').style.maxWidth = ''; }")
    page.wait_for_timeout(20)
    check_grid(page, source, page_no, f"{label} panel restored to 800px", panel=800, expect_cols=6)


def check_source(page, source):
    wait_page(page, source, 0)
    pager(page, f"{source} page 1", 0, True)
    sweep(page, source, 0, f"{source} 24-card page")
    panel_sweep(page, source, 0, f"{source} 24-card page")

    page.set_viewport_size(PANEL_VIEWPORT)
    page.locator("#next").click()
    wait_page(page, source, 1)
    pager(page, f"{source} page 2", 1, False)
    sweep(page, source, 1, f"{source} 7-card last page")
    panel_sweep(page, source, 1, f"{source} 7-card last page")

    page.set_viewport_size(PANEL_VIEWPORT)
    page.locator("#prev").click()
    wait_page(page, source, 0)
    pager(page, f"{source} back to page 1", 0, True)
    check_grid(page, source, 0, f"{source} page 1 after previous", panel=800, expect_cols=6)

    # A changed sort order reloads the first page and keeps the same 6-column wall.
    want = SORT_CHOICE[source]
    page.select_option("#sortBar", want)
    wait_page(page, source, 0)
    page.wait_for_function("""arg => fixture.calls.some(c => c[0] === 'pet.catalog'
        && c[1].source === arg.source && c[1].sort === arg.sort)""", arg={"source": source, "sort": want})
    check_grid(page, source, 0, f"{source} sorted first page", panel=800, expect_cols=6)
    page.select_option("#sortBar", "")
    wait_page(page, source, 0)


def run(page):
    page.goto(URL)
    expect(page.locator("#fields")).to_be_enabled()
    page.locator('[data-view="community"]').click()
    check_source(page, "petdex")

    page.set_viewport_size(PANEL_VIEWPORT)
    page.locator('[data-source="codex"]').click()
    wait_page(page, "codex", 0)
    check_source(page, "codex")

    calls = page.evaluate("""() => fixture.calls.filter(c => c[0] === 'pet.catalog')
        .map(c => [c[1].source, c[1].page, c[1].sort || ''])""")
    check(["petdex", 0, ""] in calls and ["petdex", 1, ""] in calls,
          f"petdex pages 1 and 2 were not both requested: {calls}")
    check(["codex", 0, ""] in calls and ["codex", 1, ""] in calls,
          f"codex pages 1 and 2 were not both requested: {calls}")
    check(["petdex", 0, SORT_CHOICE["petdex"]] in calls,
          f"petdex sort was not requested: {calls}")
    check(["codex", 0, SORT_CHOICE["codex"]] in calls,
          f"codex sort was not requested: {calls}")
    check(not page.evaluate("fixture.errors"), f"unknown bridge channels: {page.evaluate('fixture.errors')}")


def main():
    problems = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROME_PATH") or None)
        context = browser.new_context(locale="en", viewport=PANEL_VIEWPORT, reduced_motion="reduce")
        context.add_init_script(HOST + "\n" + GRID_FIXTURE)
        page = context.new_page()
        page.on("pageerror", lambda error: problems.append(str(error)))
        page.on("request", lambda req: problems.append(req.url)
                if req.url.startswith(("http:", "https:")) else None)
        run(page)
        assert not problems, problems
        context.close()
        browser.close()
    print("OK: community grid follows the settings panel container: 800px panel at a 1646px "
          "viewport gives 6 columns, 4 complete rows, ~125px cards and 10px gaps; 6/4/3/2/1 "
          "columns at the 700/520/330/170px panel boundaries; both sources, zoom-equivalent "
          "widths, long titles, real 7-card last page, paging and sorting all hold")


if __name__ == "__main__":
    main()
