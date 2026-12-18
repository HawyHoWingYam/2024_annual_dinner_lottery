"""A13. Three camera-free draws per isolated show, with offline demo speech and real CPU LLVC."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

from console_status import header, verify_idle, verify_round
from continuity import CONTROL, SPEAK, posted
from demo import AUDIO, VERSION, check_signal, load_demo, select_role
from dress import PROBE, check_output, check_records, check_routes, read_audio
from programme import PILOT_SHA, mic_sample
from rehearsal import ROOT, Show


ROLES = (("female_lively", "lively", "neutral"), ("male_host", "warm", "neutral"))
ROUNDS = (("live", "P3", 10), ("manual", "P2", 1), ("auto", "P1", 1))

# The regular probe records transitions to and from silence. A handback can
# go straight into a name without an 8 ms silence. Also sample the existing
# post-gain analyser during each cue, retaining only timestamps of activity.
MONITOR = """() => {
  const bins = new Float32Array(masterMonitor.fftSize);
  window.plan2Levels = [];
  window.plan2Timer = setInterval(() => {
    masterMonitor.getFloatTimeDomainData(bins);
    if (bins.some(x=>Math.abs(x)>.002)) plan2Levels.push({ms:Date.now(),audible:true});
  }, 25);
}"""


def fixture(show):
    root = show.temp.resolve(strict=True)
    if (not __debug__ or show.args.suite != "dress" or urlsplit(show.url).hostname != "127.0.0.1"
            or root.parent != Path(tempfile.gettempdir()).resolve() or not root.name.startswith("mc-e2e-")
            or (root / "synthetic.only").read_text() != "isolated" or (root / "demo-voices").read_text() != VERSION):
        raise RuntimeError("Use the temporary demo-speech-v1 fixture only")
    state = show.api()
    d = state["director"]
    assert d["offline"] and d["rehearsal"] == {"demoVoices": True, "enableDevices": True}
    assert d["pack"]["activeVersion"] == VERSION and d["stage"]["rigReady"] and d["stage"]["audioReady"]
    assert state["datasetSummary"]["participants"] == 32 and state["datasetSummary"]["prizes"] == 3
    assert not state["records"] and not state["round"] and state["health"]["ok"]
    assert set(show.pages) == {"stage", "admin"}
    return load_demo(root)


def assert_role(state, current, waiting=None):
    d = state["director"]
    assert (state["avatar"]["voiceId"], d["personality"], d["emotion"]) == current
    pending = d["pendingRole"]
    if waiting:
        assert pending and (pending["voiceId"], pending["personality"]) == waiting[:2]
    else:
        assert not pending


def queue_role(show, current, target):
    for selector, value in (("#aimc-voice-select", target[0]), ("#mc-personality", target[1])):
        posted(show.admin, CONTROL, lambda: show.admin.select_option(selector, value))
        show.admin.locator(selector).blur()
    assert_role(show.api(), current, target)
    show.admin.locator("#mc-cancel-role").wait_for(state="visible")


def cue_rows(roles, names, mode, prize, host, reader):
    keys = {"live": [], "manual": ["soundboard_countdown", "soundboard_congrats"],
            "auto": ["lottery_open_" + prize, "lottery_congrats_single_" + prize]}[mode]
    rows = [roles[host][key] for key in keys]
    for name in ("小青", "天天"):
        # B2 has the two fictional names below. Other sections can reuse
        # their takes, so compare the intended text and recording together.
        matches = [r for r in names[reader[0]].values() if r["text"] == "活動策劃部，" + name + "！"]
        assert matches and len({r["sha256"] for r in matches}) == 1
        rows.append(matches[0])
    return rows


def verify_output(show, mark, files, mode, host, reader, rows, rid):
    events = show.get_log()[mark:]
    levels = show.stage.evaluate("plan2Levels.splice(0)")
    first_name = next(i for i, e in enumerate(events) if e.get("type") == "play" and e.get("name"))
    draw = ["live"] if mode == "live" else ["clip", "clip"]
    expected = draw + ["name", "name"]
    check_output(events[:first_name], levels, draw, host[0])
    check_output(events[first_name:], levels, expected[len(draw):], reader[0])
    sample = read_audio(show.stage, expected)
    assert not sample["tracking"] and not any("camera" in e or "fault" in e for e in sample["changes"])
    graph = check_routes(sample, expected)
    commands = [e for e in events if e.get("type") in ("play", "live-start")]
    ids = [e["cueId"] for e in commands]
    assert len(set(ids)) == len(ids) == len(expected)
    visuals = [e["id"] for e in show.get_log("visuals") if e.get("status") == "started" and e.get("id") in ids]
    assert visuals == ids, (mode, visuals, ids)
    ack = [e for e in events if e.get("url") == "/api/rounds/" + rid + "/ack"]
    assert [e["status"] for e in ack] == ["started", "revealed", "completed"], ack
    assert all(e["attempt"] == 1 for e in ack) and ack[-1]["ms"] <= events[first_name]["ms"]
    intervals = []
    for cue in ids:
        start, end = [e for e in events if e.get("event") and not e.get("retry") and e.get("cueId") == cue]
        assert any(start["ms"] <= level["ms"] <= end["ms"] for level in levels), (mode, "no output")
        intervals.append((start["ms"], end["ms"]))
    if mode == "live":
        assert intervals[0][0] <= ack[0]["ms"] < ack[-1]["ms"] <= intervals[0][1]
        assert graph["workerSamples"]
        assert any(ack[0]["ms"] < s["ms"] < ack[-1]["ms"] for s in levels), "No LLVC signal during reveal"
    else:
        assert not graph["workerSamples"]
        if mode == "manual":
            assert intervals[0][1] <= ack[0]["ms"]
        else:
            assert ack[0]["ms"] <= intervals[0][0] < ack[1]["ms"]
        assert max(intervals[0][1], ack[1]["ms"]) <= intervals[1][0] < intervals[1][1] <= ack[2]["ms"]
    plays = [e for e in commands if e["type"] == "play"]
    assert len(files) == len(plays) == len(rows), mode
    evidence = []
    drawn_names = [r["name"] for r in show.api()["records"]]
    for row, response, play in zip(rows, files, plays):
        digest = row["sha256"]
        path = AUDIO + "packs/roles-" + VERSION + "/audio/" + digest + ".wav"
        assert response.status == 200 and urlsplit(response.url).path == path
        body = response.body()
        assert sha256(body).hexdigest() == digest and play["voiceId"] == row["voiceId"]
        if play["name"]:
            assert play["text"] == row["text"]
        else:
            assert all(name not in play["text"] for name in drawn_names)
        begin, end = intervals[ids.index(play["cueId"])]
        assert row["durationMs"] - 75 <= end - begin <= row["durationMs"] + 3500
        evidence.append(dict(voice=row["voiceId"], category=row["category"], sha256=digest,
                             durationMs=row["durationMs"], elapsedMs=end-begin, toneFraction=check_signal(body)))
    return dict(audio=graph, files=evidence, acks=[e["status"] for e in ack])


def read_awards(show, mode, current, target):
    stage, console = show.stage, show.admin
    # A second operator may have dismissed the cards. Wait for the host
    # console to receive the completed round and its new show sequence.
    console.locator("#mc-dismiss").wait_for(state="hidden")
    if mode != "live":
        console.locator("#mc-cancel-role").wait_for(state="hidden")
    button = '[data-action="award-present"][data-section-id="B2"][data-skip-cover=true]:not([data-display-only])'
    _, opened = posted(console, "/api/admin/awards/present", lambda: console.locator(button).click())
    d = opened["state"]["director"]
    assert d["progress"]["total"] == 2 and d["progress"]["next"] == 0
    if mode == "live":
        # The draw has left the screen, but the voice still belongs to the
        # converted stream. Keep it throughout the newly opened section.
        assert d["live"] == "on" and not d["active"]
        assert_role(opened["state"], current, target)
        stage.wait_for_function("document.querySelectorAll('#awardGrid .winner-card').length===2")
        assert not stage.locator("#awardGrid .is-speaking-highlight").count()
        posted(console, CONTROL, lambda: show.spin("Shift+B", console))
    for index, name in enumerate(("小青", "天天")):
        if mode == "manual":
            console.wait_for_function("n=>document.querySelector('#mc-step').textContent.includes('位置 '+n)",
                                      arg=index+1)
            console.locator('[data-direct="resume"]:enabled').first.wait_for(state="visible")
            posted(console, CONTROL, lambda: show.spin("Shift+R", console))
        active = show.wait_playing("name", timeout=14, next_index=index)
        assert active["mode"] == ("manual" if mode == "manual" else "auto") and active["live"] == "off"
        assert active["progress"]["completedIndexes"] == list(range(index))
        if mode == "live":
            assert_role(show.api(), current, target)
        else:
            assert_role(show.api(), target)
        stage.wait_for_function("""name=>{
          const selected=document.querySelectorAll('#awardGrid .is-speaking-highlight .winner-name');
          return selected.length===1 && selected[0].textContent.trim()===name;
        }""", arg=name)
        if mode == "manual" or index == 1:
            idle = show.wait_idle(15)
            assert not idle["failed"] and idle["progress"]["completedIndexes"] == list(range(index + 1))
            if mode == "manual" and not index:
                # Span the 420 ms automatic inter-name gap without a second key.
                stage.wait_for_timeout(700)
                hold = show.api()["director"]
                assert hold["progress"]["next"] == 1 and not hold["active"]
    stage.wait_for_function("!document.querySelector('#awardGrid .is-speaking-highlight')")
    assert show.api()["director"]["progress"]["next"] == 2
    posted(console, "/api/admin/awards/exit",
           lambda: console.locator('[data-action="award-exit"]:visible').first.click())
    final = show.until(lambda s: s["stageMode"] == "lottery" and not s["director"]["segment"])
    assert_role(final, target)
    return final


def exercise(show, dual, source_hash):
    roles, names = fixture(show)
    if dual:
        show.extra_pages()
    stage, host = show.stage, show.admin
    draw = show.assistant if dual else host
    header(host, "rehearsal")
    if dual:
        header(draw, "rehearsal")
    stats = show.measurements["plan2Draws"] = dict(
        consoles=2 if dual else 1, microphoneSha256=source_hash, pack=VERSION, offline=True, rounds=[], review=[])
    actor, other = ROLES[::-1] if dual else ROLES
    select_role(show, actor)
    show.fake_mic()
    assert_role(show.api(), actor)
    stage.evaluate(PROBE)
    stage.evaluate(MONITOR)
    files, saved, external = [], {}, []

    def observe(response):
        url = urlsplit(response.url)
        if url.scheme in ("http", "https") and url.hostname not in ("localhost", "127.0.0.1"):
            external.append(response.status)

    show.ctx.on("response", observe)
    stage.on("response", lambda r: files.append(r) if urlsplit(r.url).path.startswith(AUDIO) else None)

    def card(key, preset):
        cmd, reply = posted(host, SPEAK, lambda: show.spin("Shift+" + key, host))
        assert cmd["presetId"] == preset and not reply.get("waiting")
        assert show.wait_playing("insert")["active"]["id"] == reply["cueId"]
        assert not show.wait_idle(20)["failed"]

    for mode, prize, count in ROUNDS:
        show.note("Plan 2 draw", mode=mode, operators=stats["consoles"], voice=actor[0], prize=prize)
        if show.api()["selectedPrizeId"] != prize:
            draw.locator(f'[data-action="select-prize"][data-prize-id="{prize}"]').first.click()
            show.until(lambda s: s["selectedPrizeId"] == prize)
        title = show.api("/state")["nextPrize"]["itemName"]
        draw.wait_for_function("s=>document.querySelector('#mc-round-text').textContent.includes(s)", arg=title)
        assert not files
        mark = len(show.get_log())
        stage.evaluate("window.soak('arm'); plan2Levels.length=0")
        show.change_mode(mode, "admin")
        stage.bring_to_front()
        if mode == "live":
            stage.wait_for_function("plan2Levels.length >= 5 && testTracks.filter(t=>t.readyState==='live').length===1")
            live = show.wait_mc(lambda d: d["live"] == "on" and "LLVC" in d["stage"].get("engine", ""))
            live_id = live["playbackRevision"]
        elif mode == "manual":
            card("C", "countdown")
        before = show.api()
        assert_role(before, actor)
        assert before["director"]["mode"] == mode and not before["drawBlocked"]
        cmd, receipt = posted(draw, "/api/draw", lambda: draw.locator("#mc-draw").click())
        rid = receipt["roundId"]
        assert rid == before["nextRoundId"] == cmd["roundId"] and rid not in saved
        assert not receipt["replayed"] and not receipt["auditPending"] and receipt["prize"]["prizeId"] == prize
        assert receipt["round"]["status"] == "pending" and len(receipt["winners"]) == count
        opened = show.until(lambda s: s["round"] and s["round"]["roundId"] == rid and
                           s["round"]["status"] == "started", 14, "reveal started")
        records = opened["records"]
        check_records(records, len(before["records"]) + count, 0)
        prev = {r["recordId"]: r for r in before["records"]}
        now = {r["recordId"]: r for r in records}
        assert all(now.get(key) == value for key, value in prev.items())
        assert now.keys() - prev.keys() == {w["recordId"] for w in receipt["winners"]}
        for winner in receipt["winners"]:
            record = now[winner["recordId"]]
            assert record["prizeId"] == prize and record["name"] == winner["name"]
        if mode == "auto":
            show.wait_playing("opening", timeout=12)
        queue_role(show, actor, other)
        if mode == "auto":
            show.wait_playing("congrats", timeout=30)
            assert not show.wait_idle(20)["failed"]
        holding = show.until(lambda s: s["round"]["revealedAt"] and s["director"]["stage"]["phase"] == "holding",
                             25, "visible winners")
        assert holding["records"] == records and holding["director"]["mode"] == mode
        assert_role(holding, actor, other)
        verify_round(show, holding, prize, "已揭曉")
        show.geometry(count, "#winnerGrid", label="Plan 2 " + mode)
        actual = stage.locator("#winnerGrid .winner-name").all_text_contents()
        assert [s.strip() for s in actual] == [w["name"] for w in receipt["winners"]]
        if mode == "manual":
            card("H", "congrats")
        show.shot("plan2-" + mode)
        draw.locator("#mc-dismiss").click()
        end = show.until(lambda s: s["round"]["status"] == "completed", 12, "results dismissed")
        assert end["round"]["roundId"] == rid and end["records"] == records
        verify_idle(show, end)
        assert end["director"]["mode"] == mode and not end["director"]["active"]
        if mode == "live":
            assert end["director"]["live"] == "on" and end["director"]["playbackRevision"] == live_id
            assert_role(end, actor, other)
        else:
            assert_role(end, other)
        saved[rid] = show.api("/rounds/" + rid)
        assert saved[rid]["winners"] == receipt["winners"] and saved[rid]["round"] == end["round"]
        retry = show.api("/draw", cmd)
        assert retry["replayed"] and retry["winners"] == receipt["winners"] and retry["round"] == end["round"]
        reader = actor if mode == "live" else other
        after = read_awards(show, mode, actor, other)
        for field in ("version", "records", "round", "nextRoundId"):
            assert after[field] == end[field], field
        assert after["health"]["ok"] and not after["director"]["failed"] and not after["director"]["queued"]
        evidence = verify_output(show, mark, files, mode, actor, reader,
                                 cue_rows(roles, names, mode, prize, actor, reader), rid)
        files.clear()
        if "review" in evidence["audio"]:
            stats["review"].append(dict(mode=mode, reason=evidence["audio"]["review"]))
        stats["rounds"].append(dict(mode=mode, prize=prize, count=count, roundId=rid, host=actor[0],
                                    nextVoice=other[0], nameVoice=reader[0], reads=2, **evidence))
        assert not show.rig().evaluate("captureLog.length") and not after["director"]["stage"]["cameraActive"]
        assert not external and not show.errors, (external, show.errors[:3])
        actor, other = other, actor

    stage.evaluate("clearInterval(plan2Timer)")
    assert all(show.api("/rounds/" + rid) == result for rid, result in saved.items())
    check_records(show.api()["records"], 12, 0)
    assert show.api("/state?view=stage")["allCompleted"]
    assert all(item == "audio" for item in show.get_log("media"))
    assert stage.evaluate("testTracks.every(t=>t.readyState==='ended')")
    for page in show.pages.values():
        if page != stage:
            assert not show.get_log("levels", page) and not show.get_log("media", page)
            assert not any(e.get("event") for e in show.get_log(page=page))
    show.note("Three complete draws, six names, no camera", operators=stats["consoles"], review=stats["review"])
    return stats


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--dist", type=Path, default=ROOT / "artifacts/e2e-static")
    parser.add_argument("--studio", type=Path, default=ROOT.parent / "langcore-live2d-studio")
    parser.add_argument("--voice-python", type=Path, default=ROOT / "artifacts/mc-onnx/Scripts/python.exe")
    parser.add_argument("--operators", choices=("solo", "dual", "both"), default="both")
    parser.add_argument("--demo-voices", action="store_true", help="Use demo-speech-v1 (always enabled, no tone fallback)")
    args = parser.parse_args()
    if (not __debug__ or any(p.drive.startswith("\\\\") for p in vars(args).values() if isinstance(p, Path))
            or ROOT / "artifacts" not in args.out.absolute().parents or args.out.absolute() != args.out.resolve()
            or args.out.exists()):
        parser.error("Use local paths, normal Python checks and a new folder under artifacts")
    mic = mic_sample(ROOT, None)
    if not mic or not (ROOT / "artifacts" / VERSION / "manifest.json").is_file():
        parser.error("Prepare demo-speech-v1 and the verified public WAV in artifacts/voice-pilot-v1/matched")
    digest = sha256(mic.read_bytes()).hexdigest()
    assert digest in PILOT_SHA
    args.out.mkdir(exist_ok=False)
    results = {}
    with sync_playwright() as pw:
        for crew in ("solo", "dual") if args.operators == "both" else (args.operators,):
            options = SimpleNamespace(**{**vars(args), "out": args.out / crew}, suite="dress", mic_wav=mic,
                                      gpu="default", inference="cpu", normal=True, default_camera=True)
            with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp:
                show, ok = Show(options, temp), False
                try:
                    show.launch(pw, with_rig=True, voice=True)
                    results[crew] = exercise(show, crew == "dual", digest)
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
    review = any(result["review"] for result in results.values())
    with (args.out / "plan2.json").open("x", encoding="utf-8") as stream:
        json.dump(dict(status="review" if review else "ok", runs=results), stream, ensure_ascii=False, indent=2)
    return 3 if review else 0


if __name__ == "__main__":
    raise SystemExit(main())
