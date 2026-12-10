"""Opt-in: live community APIs + real plugin child + Chromium decoder; no real profile."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]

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

def run():
    with tempfile.TemporaryDirectory(dir=os.environ["PI_SCRATCH_DIR"]) as data, sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ["CHROME_PATH"])
        page = browser.new_page()
        child = start(data)
        try:
            call(child, "pet.choose", id="sprout")
            imported = []
            for source, slug in (("petdex", "boba"), ("codex", "ikkun")):
                def listing(q, n):
                    return call(child, "pet.catalog", source=source, query=q, page=n)
                first, second = listing("", 0), listing("", 1)
                assert first["hasMore"] and second["items"]
                assert {p["slug"] for p in first["items"]}.isdisjoint(p["slug"] for p in second["items"])
                results = listing(slug, 0)
                item = next(p for p in results["items"] if p["slug"] == slug)
                token = call(child, "pet.import", kind="code", source=source, code=slug,
                             sidebar=True, community=True)["token"]
                deadline = time.monotonic() + 65
                while time.monotonic() < deadline:
                    job = call(child, "pet.job", token=token)
                    if job["status"] != "working":
                        break
                    time.sleep(.2)
                assert job["status"] == "decode", job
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
                print("PASS", source, slug, "two pages/search/import/no switch", dimensions, flush=True)
                imported.append(job["id"])
                assert item["libraryId"] == job["id"], "catalog identity must match the stored pet"
            chosen = job["id"]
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
