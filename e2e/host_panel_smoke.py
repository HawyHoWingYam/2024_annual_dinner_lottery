"""Offline TEST ONLY UI smoke. No arguments, source files, existing panels or user votes."""

import base64
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tempfile
import wave

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
TEST = "TEST ONLY"


def pulse(index):
    """One second of a meaningless repeating rectangular pulse at 16 kHz."""
    period = b"\x00\x04" * 8 + b"\x00\xfc" * 8 + b"\0\0" * (31 + index)
    stream = io.BytesIO()
    with wave.open(stream, "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", "PCM"))
        wav.writeframes((period * (32000 // len(period) + 1))[:32000])
    return stream.getvalue()


def create_pages(folder):
    media, pairs = {}, []

    def clip():
        raw = pulse(len(media))
        key = hashlib.sha256(raw).hexdigest()
        media[key] = base64.b64encode(raw).decode("ascii")
        return key

    for voice in ("female_lively", "male_host"):
        refs = {}
        for scene in ("countdown", "congrats", "bonus_hype", "improv"):
            reply = clip()
            for route in ("direct", "converted"):
                if scene != "improv":
                    refs[scene, route] = clip()
                ref = refs["congrats" if scene == "improv" else scene, route]
                pairs.append(dict(voiceId=voice, scene=scene, route=route, ref=ref, reply=reply))

    payload = dict(format="onigiri-host-pairs-1", testOnly=True, media=media, pairs=pairs)
    # Use only pure panel construction and the two local templates. Neither
    # the CLI nor the production recording / reference loader is called.
    builder = """
    const fs=require('node:fs'), path=require('node:path');
    const {createPanel,renderPage}=require('./server/scripts/host_jury.cjs');
    const {panel,seats}=createPanel(JSON.parse(fs.readFileSync(0,'utf8')));
    for(const [name,doc,host] of [['listen-1.html',seats[0],false],['index.html',panel,true]]) {
      if(doc.testOnly!==true || doc.marker!=='TEST ONLY') throw Error('TEST ONLY');
      fs.writeFileSync(path.join(process.argv[1],name),renderPage(doc,host),{flag:'wx',mode:0o600});
    }
    process.stdout.write(JSON.stringify(panel));
    """
    result = subprocess.run(["node", "-e", builder, str(folder)], cwd=ROOT, check=True,
                            input=json.dumps(payload).encode(), stdout=subprocess.PIPE, timeout=20)
    panel = json.loads(result.stdout)
    if panel.get("testOnly") is not True or panel.get("marker") != TEST:
        raise RuntimeError("TEST ONLY panel required")
    return panel, media


def open_test_page(page, path, panel, media=None):
    # Check the input and the rendered marker before any listen/response
    # action. The operator must have exactly this panel and no media.
    html = path.read_text(encoding="utf-8")
    sheet = json.loads(html.split('<script id="data" type="application/json">', 1)[1].split("</script>", 1)[0])
    if (sheet.get("testOnly") is not True or sheet.get("marker") != TEST or
            sheet.get("panel") != panel["panel"] or '<span id="marker">TEST ONLY</span>' not in html):
        raise RuntimeError("Unexpected panel or marker")
    if media is None:
        if sheet != panel or "media" in sheet:
            raise RuntimeError("Unexpected operator sheet")
    else:
        expected = panel["seats"][0]
        clips = sheet["media"]
        if (any(sheet[k] != expected[k] for k in ("seat", "number", "pairs")) or len(clips) != 20 or
                {v["sha256"]: v["audio"] for v in clips.values()} != media):
            raise RuntimeError("Only this run's temporary pulses can be played")
    page.goto(path.as_uri())
    if page.url != path.as_uri() or page.inner_text("#marker") != TEST or not page.is_visible("#practice"):
        raise RuntimeError("No visible TEST ONLY marker")


def listener(page, folder, panel, media):
    open_test_page(page, folder / "listen-1.html", panel, media)
    seat = panel["seats"][0]
    answers = []

    def play(side, count=1):
        page.click("#play" + side)
        page.locator(f'#heard{side}[data-count="{count}"]').wait_for()

    assert page.is_disabled("#prev")
    assert page.inner_text("#done") == "0 / 16"
    page.click("#playA")
    page.keyboard.press("Escape")
    assert page.is_disabled("#stop")
    assert page.get_attribute("#heardA", "data-count") == "0"
    for i, pair in enumerate(seat["pairs"]):
        assert page.is_disabled("#export") and page.is_disabled("#next")
        assert page.locator("#pref input").first.is_disabled()
        play("B")
        assert page.get_attribute("#heardA", "data-count") == "0"
        assert page.locator("#pref input").first.is_disabled()
        play("A")
        assert page.is_disabled("#next")
        choice = ("same", "different", "unsure")[i % 3]
        radio = page.locator(f'#pref input[value="{choice}"]')
        radio.check()
        assert page.inner_text("#done") == f"{i+1} / 16"
        answers.append(dict(pair, played=[2 if i == 0 else 1, 1], choice=choice))
        if i != 15:
            page.click("#next")
        if i == 0:
            page.click("#prev")
            assert radio.is_checked()
            play("A", 2)
            assert radio.is_checked() and page.inner_text("#done") == "1 / 16"
            page.click("#next")

    assert page.is_disabled("#next") and page.is_enabled("#export")
    with page.expect_download() as event:
        page.click("#export")
    download = event.value
    assert download.suggested_filename == "TEST-host-jury-" + panel["panel"][:8] + "-1.json"
    path = download.path()
    if not path or not path.resolve().is_relative_to(folder):
        raise RuntimeError("Temporary download directory required")
    vote = json.loads(path.read_bytes())
    assert vote == dict(format="onigiri-host-vote-1", panel=panel["panel"], seat=seat["seat"], number=1,
                        testOnly=True, marker=TEST, answers=answers)
    return vote


def operator(page, folder, panel, first):
    open_test_page(page, folder / "index.html", panel)
    if first.get("testOnly") is not True or first.get("marker") != TEST or first["panel"] != panel["panel"]:
        raise RuntimeError("TEST ONLY answers required")
    # These four synthetic records exercise import only. Never copy another
    # seat's pair order. Never export them or write them to disk.
    votes = [first]
    for slot in panel["seats"][1:]:
        choice = "unsure" if slot["number"] == 5 else "same"
        answers = [dict(pair, played=[1, 1], choice=choice) for pair in slot["pairs"]]
        votes.append(dict(first, number=slot["number"], seat=slot["seat"], answers=answers))

    rows = page.locator("#results tbody tr")

    def select(records):
        files = [dict(name=f"TEST-pulse-{i}.json", mimeType="application/json",
                      buffer=json.dumps(record).encode()) for i, record in enumerate(records)]
        page.set_input_files("#files", files)

    def empty():
        assert page.is_hidden("#report") and rows.count() == 0
        assert "0 / 5" in page.inner_text("#summary")

    def reject(records):
        select(records)
        page.locator("#error").wait_for()
        assert page.inner_text("#error")
        empty()

    def accept():
        select(votes[::-1])
        page.locator("#report").wait_for()
        assert page.is_hidden("#error") and "5 / 5" in page.inner_text("#summary")
        assert rows.count() == len(panel["pairs"]) == 16
        choices = {a["id"]: a["choice"] for a in first["answers"]}
        seen = set()
        for pair in panel["pairs"]:
            key = pair["voiceId"], pair["scene"], pair["route"]
            seen.add(key)
            choice = choices[pair["id"]]
            same = 3 + (choice == "same")
            row = page.locator(f'#results tr[data-voice="{key[0]}"][data-scene="{key[1]}"][data-route="{key[2]}"]')
            assert row.get_attribute("data-same") == str(same)
            assert row.get_attribute("data-pass") == ("true" if same >= 4 else "false")
            assert row.locator("td").all_inner_texts()[3:6] == [
                f"{same} / 5", str(int(choice == "different")), str(1 + (choice == "unsure"))]
        assert len(seen) == 16 and "6 / 16" in page.inner_text("#summary")

    empty()
    reject(votes[:4])
    accept()
    # A subsequent invalid selection must clear any previous result.
    reject([*votes[:4], votes[0]])
    wrong_panel = f"{int(panel['panel'], 16) ^ 1:032x}"
    reject([dict(first, panel=wrong_panel), *votes[1:]])
    reject([dict(first, answers=first["answers"][:-1]), *votes[1:]])
    reject([dict(first, answers=first["answers"][::-1]), *votes[1:]])
    accept()
    page.click("#clear")
    empty()
    assert page.is_hidden("#error")


def run():
    with tempfile.TemporaryDirectory(prefix="host-panel-TEST-") as tmp:
        folder = Path(tmp).resolve()
        if folder.is_relative_to(ROOT) or str(folder).startswith(("//", "\\\\")):
            raise RuntimeError("Use a local temporary directory outside the workspace")
        panel, media = create_pages(folder)
        allowed = {(folder / name).as_uri() for name in ("listen-1.html", "index.html")}
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=str(EDGE) if EDGE.exists() else None, headless=True,
                                         downloads_path=str(folder), args=["--mute-audio", "--disable-background-networking"])
            try:
                context = browser.new_context(accept_downloads=True, offline=True, service_workers="block")
                context.route("**/*", lambda r: r.continue_() if r.request.url in allowed else r.abort())
                page = context.new_page()
                page.set_default_timeout(8000)
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                first = listener(page, folder, panel, media)
                operator(page, folder, panel, first)
                assert not errors, errors
                context.close()
            finally:
                browser.close()
    print("TEST ONLY · 1 pulse listener, 4 import fixtures, 16 comparisons and invalid-panel checks passed")


if __name__ == "__main__":
    run()
