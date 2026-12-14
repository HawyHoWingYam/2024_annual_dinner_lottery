"""Check a cold tracker start and repeated camera mode changes during real CPU conversion."""
import argparse
from contextlib import suppress
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace

from playwright.sync_api import sync_playwright
from dress import PROBE, check_routes, read_audio
from programme import mic_sample
from rehearsal import ROOT, Show


def run(show, count, start_index):
    assert not show.api()["records"]
    show.extra_pages()
    stage = show.stage
    stage.evaluate(PROBE)
    stage.bring_to_front()
    reports = show.measurements["switchAudio"] = []
    preload = show.preload_tracking() if show.args.preload else None
    if show.args.first_frame:
        # Operator-controlled camera check with the browser's synthetic source only.
        show.change_mode("face", "second")
        show.wait_mc(lambda d: d["stage"].get("faceFps") is not None and d["stage"]["faceFps"] > 0, 20, "first face detector samples")
        show.change_mode("manual", "second")
        show.rig().wait_for_function("cameraTracks.every(t=>t.readyState==='ended')")
        assert not show.get_log("media")
    for repeat in range(count):
        role = ("male_host", "female_lively")[(start_index + repeat) % 2]
        show.control("set-role", voiceId=role, personality="formal")
        assert show.api()["avatar"]["voiceId"] == role
        show.fake_mic()
        stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
        stage.evaluate("window.soak('arm')")
        initial = show.rig().evaluate("captureLog.length")
        timeline = []
        for mode in ("live", "face", "upper", "full", "manual"):
            start = stage.evaluate("Date.now()")
            result = show.change_mode(mode, "second")
            ready = stage.evaluate("Date.now()")
            if mode == "live":
                stage.wait_for_function("measurements.levels.at(-1)?.audible===true")
            if mode != "manual":
                stage.wait_for_timeout(3200 if mode == "live" else 1800)
                director = show.api()["director"]
                assert director["live"] == "on" and director["mode"] == mode, (
                    mode, director["mode"], director["live"], director.get("message"), director["stage"].get("warning"))
                assert stage.evaluate("testTracks.filter(t=>t.readyState==='live').length===1")
                if mode != "live":
                    assert director["stage"]["cameraActive"]
                    assert show.rig().evaluate("cameraTracks.filter(t=>t.readyState==='live').length===1")
            timeline.append(dict(start=start, readyMs=ready-start, **result))
        stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
        rig = show.rig()
        rig.wait_for_function("cameraTracks.every(t=>t.readyState==='ended')")
        assert rig.evaluate("captureLog.length") == initial+1
        sample = read_audio(stage, ["live"])
        assert not sample["hidden"] and "DRY BYPASS" not in show.get_log("media")
        assert len(sample["worker"]) >= 7
        result = check_routes(sample, ["live"])
        result.update(voice=role, restart=start_index+1, stream=repeat+1, first=repeat == 0, preloadMs=preload,
                      firstFrame=show.args.first_frame, timeline=timeline)
        reports.append(result)
        show.note("live switching", voice=role, first=repeat == 0, preload=preload, gaps=result["maxReportedGlitches"],
                  gapMs=result["maxGapMs"], dropped=result["queueDrops"], worstRoundTripMs=result["peakMs"])
        assert not show.api()["records"] and not show.errors, show.errors[:3]
        for other in (show.preview, show.admin, show.assistant):
            assert not show.get_log("levels", other) and not show.get_log("media", other)
    return reports


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--dist", type=Path, default=ROOT/"artifacts/e2e-static")
    parser.add_argument("--studio", type=Path, default=ROOT.parent/"langcore-live2d-studio")
    parser.add_argument("--voice-python", type=Path, default=ROOT/"artifacts/mc-onnx/Scripts/python.exe")
    parser.add_argument("--starts", type=int, choices=range(1,11), default=3)
    parser.add_argument("--rounds", type=int, choices=range(1,11), default=2)
    parser.add_argument("--preload", action="store_true", help="Manually load the tracker before the mic check")
    parser.add_argument("--first-frame", action="store_true", help="Check synthetic camera frames before the mic")
    parser.add_argument("--trace-converter", action="store_true", help="Time the real conversion loop in vc.log")
    args = parser.parse_args()
    mic = mic_sample(ROOT, None)
    if (not __debug__ or not mic or args.out.absolute()!=args.out.resolve()
            or (ROOT/"artifacts").resolve() not in args.out.resolve().parents):
        parser.error("Needs a verified public pilot WAV, checks enabled and a new folder under artifacts")
    args.out.mkdir(exist_ok=False)
    rows = []
    with sync_playwright() as pw:
        for n in range(args.starts):
            options = SimpleNamespace(**{**vars(args), "out":args.out / f"start-{n+1}"}, suite="modes", gpu="default",
                                      normal=True, mic_wav=mic, inference="cpu", default_camera=False)
            with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp:
                show, ok = Show(options, temp), False
                try:
                    show.launch(pw, with_rig=True, voice=True)
                    rows.extend(run(show, args.rounds, n))
                    ok = True
                finally:
                    try:
                        if not ok and hasattr(show, "stage"):
                            with suppress(Exception):
                                show.measurements["unfinished"] = show.stage.evaluate("window.soak('read')")
                        show.report(ok)
                        if hasattr(show, "browser"):
                            show.browser.close()
                    finally:
                        show.close()
    review = sum("review" in row for row in rows)
    if args.trace_converter:
        for row in rows:
            src = args.out / ("start-" + str(row["restart"])) / "vc.log"
            costs = []
            for line in src.read_text(encoding="utf8").splitlines():
                if not line.startswith('{"convertMs":'):
                    continue
                event = json.loads(line)
                if event["stream"] == row["stream"]:
                    costs.append(event)
            assert costs, "missing converter traces"
            row["converter"] = dict(maxMs=max(r["peakMs"] for r in costs),
                                    overBlock=[r for r in costs if r["convertMs"] >= 26])
    summary = dict(starts=args.starts, preload=args.preload, firstFrame=args.first_frame,
                   traced=args.trace_converter, attempts=len(rows), review=review, runs=rows)
    (args.out/"result.json").write_text(json.dumps(summary,ensure_ascii=False,indent=2)+"\n", encoding="utf-8")
    print("CPU mic + camera switches",args.starts,"starts, preload =",args.preload,len(rows),"sessions,",review,"to review")
    return 3 if review else 0


if __name__ == "__main__":
    raise SystemExit(main())
