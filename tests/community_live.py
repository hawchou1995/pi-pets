"""Opt-in: live community APIs + real plugin child + Chromium decoder; no real profile."""
import json
import os
from pathlib import Path
import re
import hashlib
import subprocess
import tempfile
import time
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
# One verifiable sample per source; q=<slug> may not answer the whole catalog, so the sample is
# checked against the real search response before it is imported.
CANDIDATES = {"petdex": ("boba",), "codex": ("guga", "si-gemini-v2-origin")}

def start(directory):
    child = subprocess.Popen(["node", str(ROOT / "tests/runtime_ipc.cjs"), directory],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf8")
    assert json.loads(child.stdout.readline())["ready"]
    return child

def call(child, channel, **payload):
    child.stdin.write(json.dumps(dict(channel=channel, payload=payload)) + "\n")
    child.stdin.flush()
    result = json.loads(child.stdout.readline())
    assert result["ok"], (channel, result)
    return result.get("result")

def finish(child):
    try:
        call(child, "shutdown")
        child.stdin.close()
        child.wait(20)
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()

def wait_job(child, token, status="decode"):
    deadline = time.monotonic() + 65
    job = call(child, "pet.job", token=token)
    while job["status"] == "working" and time.monotonic() < deadline:
        time.sleep(.2)
        job = call(child, "pet.job", token=token)
    assert job["status"] == status, job
    return job

def sample(listing, candidates):
    """Return a card the live catalog published and the live search still answers."""
    for slug in candidates:
        for item in listing(slug, 0)["items"]:
            if item["slug"] == slug:
                return item
    # Nothing named here came back, so take rows the browse page really returned and keep the first
    # one the search can still find. The import below is never skipped.
    for item in listing("", 0)["items"][:3]:
        if any(p["slug"] == item["slug"] for p in listing(item["slug"], 0)["items"]):
            print("INFO search missed", candidates, "using", item["slug"], flush=True)
            return item
    raise AssertionError("no searchable sample in the live catalog")

def run():
    with tempfile.TemporaryDirectory(dir=os.environ["PI_SCRATCH_DIR"]) as data, sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ["CHROME_PATH"])
        page = browser.new_page()
        child = start(data)
        try:
            call(child, "pet.choose", id="sprout")
            imported, samples = [], {}
            for source in ("petdex", "codex"):
                def listing(q, n, source=source):
                    return call(child, "pet.catalog", source=source, query=q, page=n)
                first, second = listing("", 0), listing("", 1)
                assert first["hasMore"] and second["items"]
                assert {p["slug"] for p in first["items"]}.isdisjoint(p["slug"] for p in second["items"])
                item = sample(listing, CANDIDATES[source])
                slug = samples[source] = item["slug"]
                token = call(child, "pet.import", kind="code", source=source, code=slug,
                             sidebar=True, community=True)["token"]
                job = wait_job(child, token)
                assert (call(child, "pet.state").get("job") or {}).get("token") != token
                url = call(child, "pet.preview", token=token)
                dimensions = page.evaluate("""async src => {const i=new Image(); i.src=src;
                    await i.decode(); return [i.naturalWidth,i.naturalHeight]}""", url)
                assert dimensions in ([1536,1872], [1536,2288]), dimensions
                call(child, "pet.finish", token=token, valid=True)
                job = call(child, "pet.job", token=token)
                assert job["status"] == "done", job
                snap = call(child, "pet.settings")
                assert snap["active"] == "sprout" and any(p["id"] == job["id"] for p in snap["pets"])
                # The library id is the site identity's sha256, so a pet imported from the retired
                # codex:<id> collection can never be mistaken for this one. Recomputed here from the
                # documented identity string: two ids that merely agree with each other can both be
                # wrong, so both are compared to the hash this test derives itself.
                assert re.fullmatch(r"[0-9a-f]{64}", item["libraryId"]), item
                prefix = "petdex" if source == "petdex" else "codex-pets.net"
                expected_id = hashlib.sha256(f"{prefix}:{slug.strip().lower()}".encode("utf-8")).hexdigest()
                assert item["libraryId"] == expected_id, (prefix, slug, item["libraryId"], expected_id)
                assert job["id"] == expected_id, (prefix, slug, job["id"], expected_id)
                print("PASS", source, slug, "two pages/search/import/no switch", dimensions, flush=True)
                imported.append(job["id"])
            chosen = job["id"]
            # A pasted share link is a manual pick, unlike "join": it switches the desktop pet even
            # though the same codex-pets.net pet is already in the library.
            share = f"https://codex-pets.net/share/{samples['codex']}"
            token = call(child, "pet.import", kind="code", source="codex", code=share)["token"]
            wait_job(child, token)
            call(child, "pet.finish", token=token, valid=True)
            job = call(child, "pet.job", token=token)
            assert job["status"] == "done", job
            assert job["id"] == chosen, "a share link must resolve to the catalog's identity"
            assert call(child, "pet.settings")["active"] == chosen, "a manual share import must switch"
            print("PASS share link import switches", share, chosen, flush=True)
            call(child, "pet.choose", id=chosen)
        finally:
            finish(child)
            browser.close()
        child = start(data)
        try:
            assert call(child, "pet.settings")["active"] == chosen
            print("PASS explicit selection survives plugin restart")
            call(child, "pet.remove", id=imported[0])
            snapshot = call(child, "pet.settings")
            assert snapshot["active"] == chosen and imported[0] not in {p["id"] for p in snapshot["pets"]}
            call(child, "pet.remove", id=chosen)
            assert call(child, "pet.settings")["active"] == "sprout"
        finally:
            finish(child)
        child = start(data)
        try:
            snapshot = call(child, "pet.settings")
            assert snapshot["active"] == "sprout"
            assert set(imported).isdisjoint(p["id"] for p in snapshot["pets"])
            print("PASS non-active and active removal, Moss fallback survives restart")
        finally:
            finish(child)

if __name__ == "__main__":
    run()
