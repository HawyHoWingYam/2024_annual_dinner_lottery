"""A16 browser acceptance with disposable TEST-ONLY tones, no show data or devices.

Run from the repository with python -B -X utf8 e2e/review_browser.py.
Only the offline prepare, review and coverage operations are used. No voice
pack is built, installed or fully approved. The browser profile is ephemeral.
"""

import hashlib
import io
import json
import math
from pathlib import Path
import struct
import subprocess
import tempfile
import wave


ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "server" / "scripts" / "voice_pack.js"
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")


def cli(directory, operation, *args):
    assert operation in {"prepare", "review", "coverage"}
    result = subprocess.run(["node", str(CLI), operation, "--data", str(directory), *args],
                            cwd=directory, check=True, stdout=subprocess.PIPE, encoding="utf-8", timeout=20)
    return json.loads(result.stdout)


def tone(index):
    """1.4 seconds of PCM. Repeat sample periods instead of touching an audio device."""
    period = b"".join(struct.pack("<h", int(2400 * math.sin(2 * math.pi * (21+index)*i/800)))
                      for i in range(800))
    out = io.BytesIO()
    with wave.open(out, "wb") as audio:
        audio.setparams((1, 2, 16000, 0, "NONE", "PCM"))
        audio.writeframes(period * 28)
    return out.getvalue()


def make_review(root, version, prize):
    # Keep IDs, delivery and audio fixed while changing one shared display script.
    directory = root / version
    directory.mkdir()
    (directory / "prizes.csv").write_text(
        "prize_id,label,item_name,tier,count,draw_count\n"
        "A,測試,虛構甲獎品,Small,1,1\n"
        f"B,測試,{prize},Small,1,1\n", encoding="utf8")
    work = directory / "work"
    prepared = cli(directory, "prepare", "--edge-beats", "--version", version, "--out", work,
                   "--voices", "female_lively,male_host", "--personalities", "lively,warm",
                   "--emotions", "happy")
    assert prepared["copied"] == 0 and prepared["takes"] > 2
    jobs = json.loads((work / "jobs.json").read_bytes())
    assert jobs["version"].startswith("TEST-ONLY-")
    rows = {row["takeId"]: row for row in jobs["entries"]}
    assert all(row["category"] != "award-winner" for row in rows.values())
    sources = []
    for index, (take, row) in enumerate(sorted(rows.items())):
        body = tone(index)
        (work / "takes" / (take + ".wav")).write_bytes(body)
        sources.append(dict(takeId=take, voiceId=row["voiceId"], sha256=hashlib.sha256(body).hexdigest()))
    (work / "metrics.json").write_text(json.dumps(sources), encoding="utf8")
    review = cli(directory, "review", "--work", work)
    assert review["cards"] == len(rows)
    return work


def open_review(page, work):
    from playwright.sync_api import expect

    page.goto((work / "review.html").as_uri())
    expect(page.locator("#version")).to_contain_text(work.parent.name)
    page.set_input_files("#loadFiles", work / "takes")
    count = len(list((work / "takes").glob("*.wav")))
    expect(page.locator("#loaded")).to_contain_text(f"{count} / {count}")


def export_progress(page, target):
    with page.expect_download() as download:
        page.click("#save")
    filename = download.value.suggested_filename
    assert filename.startswith("TEST-ONLY-") and filename.endswith("-progress.json")
    download.value.save_as(target)
    record = json.loads(target.read_bytes())
    assert record["schema"] == 2 and record["version"].startswith("TEST-ONLY-")
    return record


def exercise(page, root, original, revised):
    from playwright.sync_api import expect

    open_review(page, original)

    def ui(key):
        return page.locator("#" + key)

    for key, value in (("inspectVoice", "male_host"), ("inspectTrait", "warm"), ("inspectMood", "happy")):
        ui(key).select_option(value)
    ui("onlyRole").click()
    ui("category").select_option("soundboard")
    ui("decision").select_option("pending")
    ui("search").fill("親切")
    order = ui("choices").locator("option").evaluate_all("opts => opts.map(o => o.value)")
    assert len(order) >= 2 and ui("choices").input_value() == order[0]
    expect(ui("approve")).to_be_disabled()
    expect(ui("approveNext")).to_be_disabled()
    ui("play").click()
    expect(ui("stop")).to_be_enabled()
    ui("stop").click(timeout=2500)
    expect(ui("approve")).to_be_disabled()
    ui("play").click()
    expect(ui("approveNext")).to_be_enabled()
    expect(ui("state")).to_have_text("待核")
    ui("approveNext").click()
    expect(ui("choices")).to_have_value(order[1])
    expect(ui("scopeLabel")).to_contain_text("男聲 · 親切 · 開心")
    for key, value in (("category", "soundboard"), ("decision", "pending"),
                       ("search", "親切"), ("voice", "male_host")):
        expect(ui(key)).to_have_value(value)
    # No second Play click. The real browser must decode and finish the next tone.
    expect(ui("msg")).to_contain_text("已播畢")
    expect(ui("state")).to_have_text("待核")
    expect(ui("count")).to_contain_text("已核准 1 /")
    ui("reject").click()
    expect(ui("state")).to_have_text("拒絕")
    expect(ui("approve")).to_be_disabled()
    ui("undo").click()
    expect(ui("state")).to_have_text("待核")
    expect(ui("approve")).to_be_disabled()
    ui("correct").click()
    expect(ui("msg")).to_contain_text("請先填寫")
    ui("comment").fill("TEST ONLY · 重聽尾音")
    ui("correct").click()
    expect(ui("state")).to_have_text("待更正")

    ui("decision").select_option("")
    ui("category").select_option("lottery-open")
    expect(ui("usages")).to_contain_text("虛構甲獎品")
    expect(ui("usages")).to_contain_text("虛構乙獎品")
    ui("play").click()
    expect(ui("msg")).to_contain_text("已播畢")
    expect(ui("approve")).to_be_disabled()
    ui("confirmUse").check()
    ui("approve").click()
    expect(ui("state")).to_have_text("已核准")
    ui("stash").click()
    expect(ui("msg")).to_contain_text("已暫存")
    page.reload()
    ui("restore").click()
    expect(ui("state")).to_have_text("已核准")
    expect(ui("category")).to_have_value("lottery-open")
    expect(ui("search")).to_have_value("")
    expect(ui("scopeLabel")).to_contain_text("男聲 · 親切 · 開心")

    progress = root / "TEST-ONLY-progress.json"
    record = export_progress(page, progress)
    assert len(record["approved"]) == 2 and set(record["scopes"]) == set(record["approved"])
    assert [f["decision"] for f in record["flags"]] == ["correction"]
    assert [e["action"] for e in record["history"]] == [
        "stopped", "heard", "approved", "heard", "rejected", "pending", "correction", "heard", "approved"]
    old = cli(original.parent, "coverage", "--work", original, "--review", progress)
    assert old["totals"]["approved"] == 2 and old["totals"]["rework"] == 1

    open_review(page, revised)
    ui("resume").set_input_files(progress)
    expect(ui("msg")).to_contain_text("1 段缺少目前用途確認")
    expect(ui("category")).to_have_value("lottery-open")
    expect(ui("usages")).to_contain_text("虛構丙獎品")
    expect(ui("confirmText")).to_contain_text("上次未核對目前用途")
    expect(ui("state")).to_have_text("待核")
    expect(ui("approve")).to_be_disabled()
    renewed = export_progress(page, root / "TEST-ONLY-renewed.json")
    assert renewed["renew"] == [record["cursor"]]
    assert set(renewed["approved"]) == set(record["approved"]) - {record["cursor"]}
    assert renewed["flags"] == record["flags"] and renewed["history"] == record["history"]
    report = cli(revised.parent, "coverage", "--work", revised, "--review", progress)
    stale = [i for i in report["issues"] if i["reason"] == "scope-changed"]
    assert len(stale) == 1 and len(stale[0]["positions"]) == 2
    assert report["totals"]["approved"] == 1 and report["totals"]["flagged"] == 1


def run(browser, root, original, revised):
    ctx = browser.new_context(accept_downloads=True, service_workers="block", offline=True)
    errors = []
    ctx.route("**/*", lambda route: route.continue_() if route.request.url.startswith(("file:", "blob:"))
              else route.abort())
    ctx.on("request", lambda req: errors.append("unexpected external request")
           if not req.url.startswith(("file:", "blob:", "data:")) else None)
    # Real Web Audio decoding, timing and events with a silent output sink.
    # Block media requests even if future review code starts asking for them.
    ctx.add_init_script("""
        window.AudioContext = class extends AudioContext {
            constructor(opts) { super({...opts, sinkId:{type:"none"}}); }
        };
        if (navigator.mediaDevices) {
            for (const method of ["getUserMedia","getDisplayMedia","enumerateDevices"]) {
                navigator.mediaDevices[method] = () => {
                    console.error("TEST ONLY media request blocked");
                    throw new Error("Review must not access hardware");
                };
            }
        }
    """)
    page = ctx.new_page()
    page.set_default_timeout(8000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda msg: errors.append(msg.text) if msg.text == "TEST ONLY media request blocked" else None)
    try:
        exercise(page, root, original, revised)
        assert not errors, errors
    finally:
        ctx.close()


def main():
    if not __debug__:
        raise SystemExit("Run without -O")
    from playwright.sync_api import sync_playwright

    with tempfile.TemporaryDirectory(prefix="review-TEST-ONLY-") as tmp:
        root = Path(tmp).resolve()
        first = make_review(root, "TEST-ONLY-v1", "虛構乙獎品")
        second = make_review(root, "TEST-ONLY-v2", "虛構丙獎品")
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.exists() else None,
                                         args=["--mute-audio", "--disable-background-networking",
                                               "--use-fake-device-for-media-stream"])
            try:
                run(browser, root, first, second)
                print("TEST ONLY · A16 playback, filters, review history and changed-use rejection passed")
            finally:
                browser.close()


if __name__ == "__main__":
    main()
