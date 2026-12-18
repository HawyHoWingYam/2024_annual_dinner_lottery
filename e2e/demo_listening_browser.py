"""A06. Decode all 18 synthetic samples under normal file:// browser policy."""
import argparse
import json
from pathlib import Path
import tempfile

if __package__:
    from .local_page import wait_local
else:
    from local_page import wait_local

ROOT = Path(__file__).resolve().parents[1]
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
DEMO = ROOT / "artifacts/demo-speech-v1"
SCENES = ("award", "prize", "welcome", "greeting", "department", "pronunciation", "english", "claim")


def check(page, source, out, scratch):
    errors, external = [], []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.on("request", lambda req: external.append(req.url) if req.url.startswith(("http:", "https:")) else None)
    page.goto(source.as_uri())
    page.evaluate("""() => {
      window.plays = [];
      document.querySelector('#audio').addEventListener('ended', e => {
        plays.push([e.target.duration,e.target.currentTime]);
      });
    }""")
    def draft(name):
        with page.expect_download() as saved:
            page.locator("#export").click()
        path = scratch / name
        saved.value.save_as(path)
        d = json.loads(path.read_bytes())
        assert d["format"] == "onigiri-demo-listening-1" and d["synthetic"] is True
        assert d["total"] == 18 and len(d["groups"]) == 16
        return d

    def play(slot, tail=False):
        n = page.evaluate("plays.length")
        page.locator(("#tail-" if tail else "#play-")+slot).click()
        wait_local(page, "n=>plays.length===n+1", arg=n, timeout=30000)
        duration, ended = page.evaluate("plays.at(-1)")
        assert duration > 0.2 and abs(duration-ended) <= .06
        assert page.locator("#card-"+slot+" .times").inner_text() == "完整聽過 1 次"

    assert page.locator("#reveal").is_disabled() and page.locator("#export").is_disabled()
    assert page.locator("#answer").is_hidden()
    page.screenshot(path=out/"blank.png", full_page=True)
    page.locator("#play-A").click()
    wait_local(page, "document.querySelector('#audio').currentTime>0.08")
    page.locator("#play-A").click()
    assert page.locator("#tail-A").is_disabled() and page.locator("#reveal").is_disabled()
    count = 0
    for voice in ("female_lively", "male_host"):
        page.locator("#voice").select_option(voice)
        for scene in SCENES:
            page.locator("#scene").select_option(scene)
            assert page.locator("#answer").is_hidden() and page.locator("#reveal").is_disabled()
            pair = scene == "claim"
            assert page.locator("#play-B").count() == int(pair)
            for slot in ("AB" if pair else "A"):
                assert page.locator("#notes-"+slot).is_disabled() and page.locator("#tail-"+slot).is_disabled()
                play(slot)
                if not count:
                    play(slot, True)
                    blind = draft("unrevealed.json")
                    assert blind["marked"] == 0 and all(c["source"] is None for r in blind["groups"] for c in r["clips"])
                    assert sum(c["plays"] for r in blind["groups"] for c in r["clips"]) == 1
                if pair and slot == "A":
                    assert page.locator("#reveal").is_disabled()
                buttons = page.locator(f"#card-{slot}")
                buttons.locator("[data-issue='clear']").click()
                buttons.locator("[data-issue='unsure']").click()
                assert buttons.locator("[data-issue='clear']").get_attribute("aria-pressed") == "false"
                page.locator("#notes-"+slot).fill("自動化測試，不作核音")
                count += 1
            page.locator("#reveal").click()
            assert page.locator("#answer").is_visible() and page.locator("#script").inner_text().strip()
            if pair:
                page.screenshot(path=out/(voice+"-pair.png"), full_page=True)
    page.locator("#next").click()
    assert page.locator("#notes-A").input_value() == "自動化測試，不作核音"
    page.locator("#prev").click()
    for width in (375, 1024, 1440):
        page.set_viewport_size({"width":width,"height":810})
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
    data = draft("complete.json")
    assert data["marked"] == count == 18
    for row in data["groups"]:
        assert row["revealed"]
        assert len(row["clips"]) == (2 if row["scene"] == "claim" else 1)
        for c in row["clips"]:
            assert c["notes"] == "自動化測試，不作核音" and c["issues"] == ["unsure"]
            assert c["plays"] == 1 and c["source"]
        if row["mode"] == "pair":
            assert {c["source"] for c in row["clips"]} == {"demo-speech-v1", "demo-backup-v1"}
            assert len({c["sha256"] for c in row["clips"]}) == 2
    assert not errors and not external and page.evaluate("plays.length") == 19
    return dict(testOnly=True, decoded=count, pairs=2, single=14, tailRepeat=True, hiddenBeforeReveal=True,
                external=len(external), pageErrors=len(errors), id=data["id"])


def main():
    if not __debug__:
        raise SystemExit("Run without -O")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--page", type=Path, default=DEMO/"demo-listening.html")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    source, out = args.page.resolve(strict=True), args.out.resolve()
    if (args.page.absolute()!=source or source.parent != DEMO
            or not source.name.startswith("demo-listening") or source.suffix != ".html"
            or out != args.out.absolute() or ROOT/"artifacts" not in out.parents):
        parser.error("Choose a synthetic demo page and a fresh output folder under artifacts")
    from playwright.sync_api import sync_playwright

    out.mkdir(exist_ok=False)
    with tempfile.TemporaryDirectory(prefix="mc-dictation-") as tmp, sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.is_file() else None)
        try:
            page = browser.new_page(viewport={"width":1440,"height":810}, accept_downloads=True)
            result = check(page, source, out, Path(tmp))
            result["browser"] = browser.version
            (out/"result.json").write_text(json.dumps(result)+"\n", encoding="utf-8")
            print(result)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
