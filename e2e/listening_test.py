"""Optional browser smoke test. Temporary TEST ONLY tones and records, never a real panel."""

import base64
import hashlib
import io
import json
import math
from pathlib import Path
import struct
import subprocess
import tempfile
import wave

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")


def make_test_panel(folder):
    # All audio in this test is synthetic. The production builder is never run.
    clips = []
    for i in range(24):
        out = io.BytesIO()
        with wave.open(out, "wb") as f:
            f.setparams((1, 2, 16000, 0, "NONE", "PCM"))
            f.writeframes(b"".join(struct.pack("<h", int(3200 * math.sin(2*math.pi*(550+i*5)*j/16000)))
                                   for j in range(2400)))
        body = out.getvalue()
        clips.append(dict(sha=hashlib.sha256(body).hexdigest(), lufs=-23, peak=-20,
                          audio=base64.b64encode(body).decode("ascii")))
    pairs = [dict(voice=v, kind=k, cue=c, clips=[clips.pop(), clips.pop()])
             for v in ("female_lively", "male_host") for k in ("delivery", "character")
             for c in ("soundboard_countdown", "soundboard_congrats", "soundboard_bonus_hype")]
    builder = """
    const {createPanel,writePages}=require('./server/scripts/listening.cjs');
    const source=createPanel(JSON.parse(require('fs').readFileSync(0,'utf8')),true);
    if(!source.panel.testOnly) throw Error('TEST ONLY');
    writePages(process.argv[1],source);
    """
    subprocess.run(["node", "-e", builder, str(folder)], cwd=ROOT, check=True, input=json.dumps(pairs).encode())
    panel = json.loads((folder / "panel.json").read_bytes())
    assert panel["testOnly"] is True
    return panel


def run(browser, folder, panel):
    assert panel["testOnly"] is True
    ctx = browser.new_context(accept_downloads=True, service_workers="block")
    ctx.route("**/*", lambda r: r.continue_() if r.request.url.startswith("file:") else r.abort())
    page = ctx.new_page()
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("dialog", lambda d: d.accept())
    page.goto((folder / "listen-1.html").as_uri())
    assert "TEST ONLY" in page.inner_text(".test")
    assert page.is_disabled("#next")
    assert page.is_disabled("#moodA")
    for i in range(12):
        for slot in "AB":
            page.click("#play" + slot)
            page.wait_for_function("slot=>document.querySelector('#heard'+slot).textContent.includes('已聽完')", arg=slot)
            if i < 6:
                page.evaluate("""slot=>{
                  const box=document.querySelector('#fields'+slot)
                  for(const key of ['natural','feeling','clarity']) {
                    box.querySelector('input[name='+key+slot+'][value="3"]').click()
                  }
                  for(const select of box.querySelectorAll("select")) {
                    select.selectedIndex=1
                    select.dispatchEvent(new Event('change'))
                  }
                }""", slot)
        page.locator('#pref input').first.check()
        page.click("#next")
    assert page.is_disabled("#export")
    page.check("#attest")
    with page.expect_download() as download:
        page.click("#export")
    assert download.value.suggested_filename.startswith("TEST-")
    first = json.loads(download.value.path().read_bytes())
    assert first["testOnly"] is True and len(first["answers"]) == 12
    # Test the operator UI with explicitly synthetic seats. Never load, score
    # or export any real ticket, recording, or user data.
    files = []
    for i, seat in enumerate(panel["seats"]):
        path = folder / ("TEST-" + str(i) + ".json")
        path.write_text(json.dumps(dict(first, seat=seat, session=f"{i:032x}")), encoding="utf8")
        files.append(path)
    page.goto((folder / "index.html").as_uri())
    assert "TEST ONLY" in page.inner_text(".test")
    page.set_input_files("#upload", files[:4])
    page.wait_for_function("document.querySelector('#done').textContent==='4 / 5'")
    assert page.is_disabled("#export") and page.is_hidden("#results")
    page.set_input_files("#upload", [files[0], files[4]])
    page.locator("#results").wait_for()
    assert "重複" in page.inner_text("#msg")
    assert page.locator("#delivery tr").count() == page.locator("#voice tr").count() == 6
    with page.expect_download() as download:
        page.click("#export")
    summary = json.loads(download.value.path().read_bytes())
    assert summary["testOnly"] is True and summary["accepted"] == 5 and summary["duplicates"] == 1
    assert len(summary["evidence"]) == 5 and summary["allMet"] is False
    assert not errors, errors
    ctx.close()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="listening-TEST-") as tmp, sync_playwright() as pw:
        directory = Path(tmp) / "test-only"
        study = make_test_panel(directory)
        browser = pw.chromium.launch(executable_path=str(EDGE) if EDGE.exists() else None,
                                     headless=True, args=["--mute-audio"])
        try:
            run(browser, directory, study)
            print("TEST ONLY · 24 synthetic tones, review and 5-seat import passed")
        finally:
            browser.close()
