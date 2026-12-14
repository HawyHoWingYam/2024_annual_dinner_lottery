"""Check video playback, response gating and export in an isolated, disposable panel."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import tempfile

from playwright.sync_api import sync_playwright
from local_page import wait_local

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/"scripts"))
import pose_panel

EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")


def verify(page, folder, out):
    issues, external = [], []
    page.on("pageerror", lambda err: issues.append(str(err)))
    page.on("request", lambda r: external.append(r.url) if r.url.startswith(("http:", "https:")) else None)
    page.goto((folder/"seat-1.html").as_uri())
    wait_local(page, "!document.getElementById('play').disabled")
    assert page.locator("#choices button").first.is_disabled()
    assert page.locator("#next").is_disabled()
    assert page.locator("#clip").evaluate("v=>v.src.startsWith('blob:')")
    page.screenshot(path=str(out/"blank.png"), full_page=True)
    page.locator("#fullscreen").click()
    wait_local(page, "!!document.fullscreenElement")
    page.locator("#fullscreen").click()
    wait_local(page, "!document.fullscreenElement")
    for index in range(9):
        page.locator("#play").click()
        if not index:
            wait_local(page, "document.getElementById('clip').currentTime > .82")
            assert page.locator("#choices button").first.is_disabled()
            page.screenshot(path=str(out/"playing.png"), full_page=True)
        wait_local(page, "!document.querySelector('#choices').disabled", timeout=15000)
        assert page.locator("#clip").evaluate("v=>v.ended && v.videoWidth===1440 && v.videoHeight===810")
        page.locator('#choices button[data-choice=unknown]').click()
        if index < 8:
            page.locator("#next").click()
            assert page.locator("#choices button").first.is_disabled()
    page.locator("#prev").click()
    page.locator("#next").click()
    page.locator("#submit").click()
    page.locator("#done").wait_for(state="visible")

    def check_export(name):
        with page.expect_download() as event:
            page.locator("#export").click()
        path = folder/name
        event.value.save_as(path)
        raw = path.read_bytes()
        vote = json.loads(raw)
        assert len(vote["answers"]) == 9 and all(a["choice"]=="unknown" and a["plays"]==1 for a in vote["answers"])
        panel = pose_panel.read_json(folder/"panel.json")
        pose_panel.check_panel(panel)
        pose_panel.check_vote(panel, vote)
        return hashlib.sha256(raw).digest()

    first = check_export("synthetic-1.json")
    page.reload()
    page.locator("#done").wait_for(state="visible")
    assert not page.locator("#choices").is_visible()
    assert check_export("synthetic-2.json") == first
    assert not issues and not external, (issues, external)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clips", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--require-controls", action="store_true")
    args = parser.parse_args()
    if not __debug__ or (ROOT/"artifacts").resolve() not in args.out.resolve().parents or args.out.resolve()!=args.out.absolute():
        raise ValueError("Choose a new child of artifacts, with normal Python checks enabled.")
    args.out.mkdir(exist_ok=False)
    # Never open, seed or modify a real panel. No ballot survives this directory.
    with tempfile.TemporaryDirectory(prefix="mc-poses-") as temp, sync_playwright() as pw:
        panel = Path(temp).resolve()/"panel"
        built = pose_panel.build(args.clips.resolve(), panel, require_controls=args.require_controls)
        browser = pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.is_file() else None)
        try:
            page = browser.new_page(viewport={"width":1440, "height":810}, accept_downloads=True)
            verify(page, panel, args.out)
            result = dict(testOnly=True, decoded=9, version=browser.version, reload=True, sameExport=True,
                          source=built["source"])
            (args.out/"result.json").write_text(json.dumps(result)+"\n", encoding="utf-8")
            print(result)
        finally:
            browser.close()


if __name__=="__main__":
    main()
