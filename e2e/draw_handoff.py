"""Keep a pending live takeover across a second console dismissing winners before the start ACK."""

import argparse
from hashlib import sha256
from pathlib import Path
import tempfile
import time

from playwright.sync_api import sync_playwright

from continuity import CONTROL, posted
from demo import select_role
from dress import PROBE, check_output, check_records, check_routes, read_audio
from plan2_draws import MONITOR, ROLES, assert_role, fixture, queue_role
from programme import PILOT_SHA, mic_sample
from rehearsal import ROOT, Show


def exercise(show):
    fixture(show)
    show.extra_pages()
    show.fake_mic()
    stage, host, draw = show.stage, show.admin, show.assistant
    stage.evaluate(PROBE)
    stage.evaluate(MONITOR)
    results = show.measurements["drawHandoffs"] = []
    select_role(show, ROLES[0])
    for i, (key, prize, count) in enumerate([("Shift+M", "P3", 10), ("Shift+4", "P2", 1)]):
        actor, other = ROLES[i], ROLES[1-i]
        show.note("Two consoles during the unacknowledged congratulations", prize=prize, shortcut=key)
        if show.api()["selectedPrizeId"] != prize:
            draw.locator(f'[data-action="select-prize"][data-prize-id="{prize}"]').first.click()
            show.until(lambda s: s["selectedPrizeId"] == prize)
        label = show.api("/state")["nextPrize"]["itemName"]
        draw.wait_for_function("s=>document.querySelector('#mc-round-text').textContent.includes(s)", arg=label)
        assert_role(show.api(), actor)
        mark = len(show.get_log())
        stage.evaluate("window.soak('arm'); plan2Levels.length=0")
        cmd, receipt = posted(draw, "/api/draw", lambda: show.spin("Shift+D", draw))
        rid = receipt["roundId"]
        assert rid == cmd["roundId"] and receipt["prize"]["prizeId"] == prize
        assert len(receipt["winners"]) == count
        show.wait_playing("opening", 12)
        # The next URL is the real congratulation in the temporary library.
        # Hold the download. Do not fake an acknowledgement or fake a UI state.
        held = []
        stage.route(show.url + "/api/avatar/audio/**", lambda route: held.append(route), times=1)
        queue_role(show, actor, other)
        deadline = time.monotonic()+25
        while not held and time.monotonic() < deadline:
            stage.wait_for_timeout(20)
        assert len(held) == 1
        before = show.until(lambda s: s["round"]["revealedAt"] and s["director"]["stage"]["phase"] == "holding",
                            4, "visible while the audio is loading")
        active = before["director"]["active"]
        assert active["kind"] == "congrats" and active["status"] == "sent"
        posted(host, CONTROL, lambda: show.spin(key, host))
        draw.locator("#mc-dismiss").click()
        closed = show.until(lambda s: s["round"]["status"] == "completed", 6, "dismiss without stealing the mic")
        assert closed["round"]["roundId"] == rid and closed["records"] == before["records"]
        assert_role(closed, actor, other)
        d = closed["director"]
        assert closed["drawBlocked"] and d["live"] == "off" and not stage.evaluate("testTracks.length > 0 && testTracks.some(t=>t.readyState==='live')")
        assert d["active"]["id"] == active["id"] and d["active"]["status"] == "sent"
        assert (d["pendingLive"] if i == 0 else d["pendingMode"] == "live")
        assert not any(e.get("type") == "live-start" for e in show.get_log()[mark:])
        held[0].continue_()
        show.wait_playing("congrats", 6)
        live = show.wait_mc(lambda d: d["live"] == "on" and d["stage"]["liveReady"], 16, "one microphone")
        assert not live["pendingLive"] and not live["pendingMode"] and not live["active"]
        assert_role(show.api(), actor, other)
        stage.wait_for_function("testTracks.filter(t=>t.readyState==='live').length===1")
        stage.wait_for_timeout(1200)
        posted(host, CONTROL, lambda: show.spin("Shift+B", host))
        show.wait_idle(10)
        stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
        after = show.api()
        assert_role(after, other)
        assert not after["drawBlocked"] and after["records"] == before["records"]
        assert after["director"]["mode"] == "auto" and not after["director"]["failed"]
        assert show.api("/rounds/"+rid)["winners"] == receipt["winners"]
        expected = ["clip", "clip", "live"]
        events = show.get_log()[mark:]
        check_output(events, stage.evaluate("plan2Levels.splice(0)"), expected, actor[0])
        graph = check_routes(read_audio(stage, expected), expected)
        assert graph["workerSamples"] and graph["peak"] == 1 and not graph.get("review"), graph
        ack = [e for e in events if e.get("url") == "/api/rounds/"+rid+"/ack"]
        assert [e["status"] for e in ack] == ["started", "revealed", "completed"]
        timings = [e["ms"] for e in events if e.get("cueId") == active["id"] and e.get("event") and not e.get("retry")]
        mic = [e for e in events if e.get("type") == "live-start"]
        assert len(timings) == 2 and len(mic) == 1
        assert ack[-1]["ms"] <= timings[0] < timings[1] <= mic[0]["ms"]
        results.append(dict(shortcut=key, winners=count, host=actor[0], afterReturn=other[0],
                            startAfterDismissMs=timings[0]-ack[-1]["ms"], micAfterCueMs=mic[0]["ms"]-timings[1],
                            audio=graph))
    stage.evaluate("clearInterval(plan2Timer)")
    for page in [draw, host, show.preview]:
        assert not show.get_log("levels", page) and not show.get_log("media", page)
    assert not show.rig().evaluate("captureLog.length") and not show.errors
    check_records(show.api()["records"], 11, 0)
    show.note("Two late starts, two single handoffs, two safe returns", rounds=len(results))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--dist", required=True, type=Path)
    args = parser.parse_args()
    args.out = args.out.absolute()
    if (not __debug__ or args.out.resolve() != args.out or args.out.parent != ROOT/"artifacts"
            or not args.out.name.startswith("draw-handoff-") or args.out.exists()
            or args.dist.resolve().parent != ROOT/"artifacts"):
        parser.error("Use new local output artifacts/draw-handoff-<run> and an isolated front-end build")
    args.mic_wav = mic_sample(ROOT, None)
    if not args.mic_wav or sha256(args.mic_wav.read_bytes()).hexdigest() not in PILOT_SHA:
        parser.error("A verified synthetic Cantonese sample is required")
    args.studio = ROOT.parent / "langcore-live2d-studio"
    args.voice_python = ROOT / "artifacts/mc-onnx/Scripts/python.exe"
    args.suite, args.normal, args.gpu, args.inference = "dress", True, "default", "cpu"
    args.demo_voices, args.default_camera = True, True
    args.out.mkdir()
    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
        show, ok = Show(args, temp), False
        try:
            show.launch(pw, with_rig=True, voice=True)
            exercise(show)
            ok = True
        finally:
            try:
                show.report(ok)
            finally:
                try:
                    if hasattr(show, "browser"):
                        show.browser.close()
                finally:
                    show.close()


if __name__ == "__main__":
    main()
