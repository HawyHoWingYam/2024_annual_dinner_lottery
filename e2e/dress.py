"""A18. Run one continuous show against the disposable rehearsal server only."""

import json
import os
import sys
from pathlib import Path
import tempfile
import time
from urllib.parse import urlsplit

from demo import AUDIO, VERSION, load_demo, select_role

PROBE = Path(__file__).with_name("soak_metrics.js").read_text(encoding="utf-8")


def configure_utf8_streams(streams=None):
    if streams is None:
        streams = (sys.stdout, sys.stderr)
    for stream in streams:
        try:
            reconfigure = getattr(stream, "reconfigure", None)
            if callable(reconfigure):
                reconfigure(encoding="utf-8", errors="backslashreplace")
        except (AttributeError, OSError, ValueError):
            pass


def write_json_atomic(target, payload, *, exclusive=False, indent=2):
    target = Path(target)
    data = json.dumps(payload, indent=indent, ensure_ascii=False, allow_nan=False) + "\n"
    if exclusive and (target.exists() or target.is_symlink()):
        raise FileExistsError(str(target))
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", newline="\n", dir=target.parent,
            prefix=f".{target.name}.", suffix=".tmp", delete=False,
        ) as draft:
            tmp_path = Path(draft.name)
            draft.write(data)
            draft.flush()
            os.fsync(draft.fileno())
        if exclusive:
            try:
                os.link(tmp_path, target)
                return
            except FileExistsError:
                raise
            except OSError:
                # Filesystems without hard links only allow a best-effort existence check.
                if target.exists() or target.is_symlink():
                    raise FileExistsError(str(target))
        os.replace(tmp_path, target)
        tmp_path = None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def check_fixture(show):
    root = Path(show.temp).resolve(strict=True)
    if (not __debug__ or show.args.suite != "dress" or show.args.seconds <= 0
            or root.parent != Path(tempfile.gettempdir()).resolve() or not root.name.startswith("mc-e2e-")
            or urlsplit(show.url).hostname != "127.0.0.1"
            or (root / "synthetic.only").read_text(encoding="utf-8") != "isolated"
            or (root / "demo-voices").read_text(encoding="utf-8") != VERSION):
        raise RuntimeError("Use only the isolated dress rehearsal with assertions enabled.")
    state = show.api()
    d = state["director"]
    assert d["rehearsal"] == {"demoVoices": True, "enableDevices": True}
    assert d["pack"]["activeVersion"] == VERSION and d["pack"]["edgeVersion"] == "synthetic-1"
    assert state["datasetSummary"]["participants"] == 32 and state["datasetSummary"]["prizes"] == 3
    assert state["awards"]["totalWinners"] == 20 and not state["records"] and not state["round"]
    assert set(show.pages) == {"stage", "admin"} and d["mode"] == "auto"
    return load_demo(root)


def check_records(records, valid, void):
    winners = [r for r in records if r["status"] == "VALID"]
    voided = [r for r in records if r["status"] == "VOIDED"]
    assert len(winners) == valid and len(voided) == void
    assert len({r["recordId"] for r in records}) == len(records) == valid + void
    assert len({r["participantId"] for r in records}) == len(records)
    assert len({(r["prizeId"], r["slotIndex"]) for r in winners}) == valid


def check_output(events, levels, expected, voice):
    """Require serial play/start/end (or deliberate mute) and measured post-gain signal."""
    active = None
    seen = []
    seen_ids = set()
    started = None
    for event in events:
        action = event.get("event")
        kind = event.get("type")
        cue = event.get("cueId")
        assert action not in ("failed", "live-error", "mute-failed"), event
        if kind in ("play", "live-start"):
            assert not active and cue and cue not in seen_ids, (active, event)
            assert event["voiceId"] == voice
            active = "live" if kind == "live-start" else ("name" if event["name"] else "clip")
            current = cue
            seen_ids.add(cue)
        elif action in ("started", "live-started"):
            assert active and cue == current and (active == "live") == (action == "live-started"), event
            if started is not None:
                assert event.get("retry") is True
            else:
                started = event["ms"]
        elif action in ("ended", "live-ended", "muted"):
            assert active and started is not None, event
            if action == "muted":
                assert active == "clip"
                active = "panic"
            else:
                assert cue == current and (active == "live") == (action == "live-ended"), event
            assert any(p["audible"] and started - 120 <= p["ms"] <= event["ms"] for p in levels), event
            seen.append(active)
            active = started = None
    assert not active and seen == expected, (active, seen, expected)


def read_audio(stage, expected):
    """Only the test waits for trailing counters. The output is already muted."""
    return stage.evaluate("""async n => {
      const until = performance.now() + 300;
      while (window.closedAudioSessions() < n && performance.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 12));
      }
      return window.soak('read');
    }""", expected.count("live"))


def route_fallback(start, end):
    # Hardware playout stats are optional. Never compare counters from
    # different contexts or invent a zero fallback count.
    a, b = start.get("playout"), end.get("playout")
    if not a or not b:
        return {"status":"unsupported"}
    fields = ("totalMs", "fallbackEvents", "fallbackMs")
    if a.get("context") != b.get("context") or a.get("context") is None:
        return {"status":"changed context"}
    if not all(isinstance(x.get(k), (float, int)) for x in (a,b) for k in fields):
        return {"status":"unsupported"}
    delta = {k: round(b[k] - a[k], 4) for k in fields}
    if min(delta.values()) < 0:
        return {"status":"counter reset"}
    return {"status":"ok", **delta}


def check_routes(sample, expected):
    """Cross-check the actual limiter inputs, including edges between acknowledgements."""
    output = sample["output"]
    assert output["primary"] and output["state"] == "running"
    assert output["mic"] == output["routes"] == 0
    routes = sample["routes"]
    assert len(routes) == 2 * len(expected), routes
    for i, kind in enumerate(expected):
        start, end = routes[2 * i:2 * i + 2]
        assert start["kind"] == end["kind"] == ("live" if kind == "live" else "clip")
        assert start["action"] == "connect" and start["count"] == 1, start
        assert end["action"] == "disconnect" and end["count"] == 0, end
    worker, worklet = sample["worker"], sample.get("worklet", [])
    def maximum(field, sources=None):
        return max((w[field] for w in (worker + worklet if sources is None else sources)
                    if w.get(field) is not None), default=None)
    result = dict(inputs=len(expected), peak=max((r["count"] for r in routes), default=0),
                  workerSamples=len(worker), maxReportedGlitches=maximum("glitches"),
                  maxGapMs=maximum("maxGapMs"), queueDrops=maximum("queueDrops"),
                  peakMs=maximum("peakMs"), playout=[route_fallback(a,b)
                      for a,b in zip(routes[0::2],routes[1::2])])
    issues = []
    if any(r["status"] not in ("unsupported", "ok") or r.get("fallbackEvents") or r.get("fallbackMs")
           for r in result["playout"]):
        issues.append("瀏覽器輸出補幀或計數中斷")
    if "live" in expected:
        result.update(telemetry=worker, worklet=worklet, maxTripMs=maximum("maxTripMs",worklet),
                      startupLateMs=maximum("startupLateMs",worklet), totalGapMs=maximum("totalGapMs",worklet),
                      cameraEvents=[e for e in sample.get("changes", []) if "camera" in e],
                      firstTrackingMs=next((x["ms"] for x in sample.get("tracking", [])
                                            if x.get("frameAgeMs") is not None), None))
        fields = ("glitches", "queueDrops", "maxGapMs")
        if not worker or any(any(w.get(f) is None for f in fields) for w in worker):
            issues.append("缺少變聲緩衝回報")
        # Compare one complete pair of worklet messages per actual stream.
        ids = [w.get("sessionId") for w in worklet if w.get("reason") == "started"]
        ends = [w for w in worklet if w.get("final")]
        required = (*fields,"startupLateMs","totalGapMs","gapCount","maxTripMs","clockFrame","sampleRate")
        if (None in ids or len(ids) != expected.count("live") or len(set(ids)) != len(ids)
                or set(w.get("sessionId") for w in worker) != set(ids)
                or ids != [w.get("sessionId") for w in ends]
                or any(any(w.get(f) is None for f in required) for w in ends)):
            issues.append("變聲首尾回報不完整")
        if result["maxReportedGlitches"] or result["queueDrops"] or result["maxGapMs"] or result["totalGapMs"]:
            issues.append("變聲緩衝中斷或丟失輸出")
        if result["startupLateMs"]:
            issues.append("首段變聲超出緩衝時限")
    if issues:
        result["review"] = "、".join(issues)
    return result


class Dress:
    def __init__(self, show):
        self.show = show
        self.start = time.monotonic()
        self.current = "fixture"
        self.summary = show.measurements["dress"] = dict(
            status="running", requestedSeconds=show.args.seconds, full30Minutes=False,
            normalMotion=show.args.normal, input="synthetic WAV" if show.args.mic_wav else "browser tone",
            milestones=[], modes=[], rounds=[], errors=[], review=[], loops=0,
            pending=["physical microphone and speakers", "venue projection", "human tracking", "operator sign-off"])
        self.origins = {}
        self.audio = []
        self.frozen = None
        self.offset = 0
        self.role = ("female_lively", "lively", "neutral")

    def elapsed(self):
        return time.monotonic() - self.start

    def save(self):
        self.summary.update(elapsedSeconds=round(self.elapsed(), 2), current=self.current)
        write_json_atomic(self.show.out / "dress.json", self.summary)

    def begin(self, scene):
        self.current = scene
        self.show.note("A18 " + scene)
        self.save()

    def response(self, response):
        path = urlsplit(response.url).path
        if path.startswith(AUDIO):
            self.audio.append((path, response.status))

    def mark(self, expected, **details):
        show = self.show
        state = show.api()
        d = state["director"]
        assert not show.errors, show.errors[:4]
        assert d["stage"]["connected"] and d["stage"]["audioReady"] and not d["failed"]
        assert not d["active"] and d["live"] == "off" and not d["pendingMode"] and not d["pendingLive"]
        assert not state["videos"]["active"]["active"] and state["health"]["ok"]
        if self.frozen is not None:
            assert (state["records"], state["round"], state["nextRoundId"]) == self.frozen
        for name, page in show.pages.items():
            origin = page.evaluate("performance.timeOrigin")
            assert origin == self.origins[name], name + " navigated"
            if name != "stage":
                assert page.evaluate("""!measurements.media.length && !measurements.levels.length &&
                    !measurements.events.some(e=>e.event)"""), name + " took output"
        assert show.stage.evaluate("""document.documentElement.dataset.stagePrimary==='true' &&
            !measurements.media.includes('DRY BYPASS')""")
        events = show.stage.evaluate("n=>measurements.events.slice(n)", self.offset)
        self.offset += len(events)
        levels = show.stage.evaluate("ms=>measurements.levels.filter(e=>e.ms>=ms)",
                                     (events[0]["ms"] - 120) if events else time.time() * 1000)
        check_output(events, levels, expected, self.role[0])
        graph = check_routes(read_audio(show.stage, expected), expected)
        files = [path for path, code in self.audio if code == 200]
        assert len(files) == len(self.audio) == len(expected) - expected.count("live"), self.audio
        for kind, path in zip((k for k in expected if k != "live"), files):
            if d["mode"] == "audio":
                assert path.startswith(AUDIO + "packs/edge-synthetic-1/audio/") and path.endswith(".mp3"), path
            else:
                entries = self.names[self.role[0]] if kind == "name" else self.roles[self.role]
                assert path in {AUDIO + "packs/roles-" + VERSION + "/audio/" + row["sha256"] + ".wav"
                                for row in entries.values()}, (self.role, path)
        self.audio.clear()
        entry = dict(scene=self.current, elapsed=round(self.elapsed(), 2), mode=d["mode"],
                     role=list(self.role), consoles=1 + int("second" in show.pages), records=len(state["records"]),
                     output=expected, graph=graph, rig=d["stage"]["rigReady"], **details)
        if "review" in graph:
            self.summary["review"].append(f"{self.current} ({entry['elapsed']}s) · {graph['review']}")
            show.note("A18 audio review", scene=self.current, elapsed=entry["elapsed"],
                      gaps=graph["maxReportedGlitches"], gapMs=graph["maxGapMs"], drops=graph["queueDrops"])
        self.summary["milestones"].append(entry)
        self.save()
        return events

    def select(self, voice, personality, emotion):
        self.role = (voice, personality, emotion)
        select_role(self.show, self.role)

    def mode(self, mode, source="admin"):
        self.summary["modes"].append(self.show.change_mode(mode, source))
        if mode in ("manual", "auto"):
            self.show.wait_mc(lambda d: d["stage"]["rigReady"], 25, "rendered character")

    def draw(self, prize, count, redraw=False):
        show = self.show
        dual = "second" in show.pages
        operator = show.assistant if dual else show.admin
        self.begin(("dual " if dual else "solo ") + ("redraw " if redraw else "draw ") + prize)
        previous = show.api()
        if previous["selectedPrizeId"] != prize:
            operator.locator(f'[data-action="select-prize"][data-prize-id="{prize}"]').first.click()
            show.until(lambda s: s["selectedPrizeId"] == prize)
        title = show.api("/state")["nextPrize"]["itemName"]
        operator.wait_for_function("s=>document.querySelector('#mc-round-text').textContent.includes(s)", arg=title)
        operator.locator("#mc-draw").click()
        opened = show.until(lambda s: s["round"] and s["round"]["status"] == "started", 12, "started")
        rid = opened["round"]["roundId"]
        assert rid not in self.summary["rounds"]
        self.summary["rounds"].append(rid)
        result = show.api("/rounds/" + rid)
        assert result["prize"]["prizeId"] == prize and result["prize"]["isRedraw"] == redraw
        records = opened["records"]
        before = {r["recordId"]: r for r in previous["records"]}
        after = {r["recordId"]: r for r in records}
        assert all(after.get(key) == row for key, row in before.items())
        new_ids = after.keys() - before.keys()
        assert len(records) == len(previous["records"]) + count and len(result["winners"]) == count
        assert {w["recordId"] for w in result["winners"]} == new_ids
        check_records(records, 11 if dual else 10, int(dual or redraw))
        show.wait_playing("opening", 12)
        show.wait_playing("congrats", 25)
        show.wait_idle(18)
        show.until(lambda s: s["round"]["revealedAt"] and s["director"]["stage"]["phase"] == "holding", 14)
        show.geometry(count, "#winnerGrid", label=self.current)
        show.shot("dress-" + ("redraw" if redraw else prize))
        show.admin.locator("#mc-dismiss").click()
        end = show.until(lambda s: s["round"]["status"] == "completed", 10, "dismiss")
        assert end["records"] == records and end["round"]["roundId"] == rid
        if dual:
            self.frozen = (records, end["round"], end["nextRoundId"])
        events = self.mark(["clip", "clip"], prize=prize, winners=count, redraw=redraw)
        reveal = next(e["ms"] for e in events if e.get("status") == "revealed")
        start = [e["ms"] for e in events if e.get("event") == "started"]
        assert start[-1] >= reveal
        for play in (e for e in events if e.get("type") == "play"):
            assert all(after[key]["name"] not in play["text"] for key in new_ids)

    def void(self):
        show = self.show
        self.begin("solo void")
        record = show.api()["records"][2]["recordId"]
        show.admin.locator(f'[data-action="open-void"][data-record-id="{record}"]').click()
        show.admin.locator("#void-select-redraw").check()
        show.admin.locator("#void-modal-confirm").click()
        show.admin.locator("#void-modal").wait_for(state="hidden")
        show.wait_playing("void", 10)
        show.wait_idle(20)
        state = show.api()
        check_records(state["records"], 9, 1)
        assert state["selectedPrizeId"] == "P3"
        assert next(r for r in state["records"] if r["status"] == "VOIDED")["recordId"] == record
        self.mark(["clip"])

    def handoff(self):
        show = self.show
        show.spin("Shift+M", show.assistant)
        pending = show.wait_mc(lambda d: d["pendingLive"], 2, "requested during third name")
        assert pending["progress"]["next"] == 2
        d = show.wait_mc(lambda d: d["live"] == "on", 13, "third name finished before handoff")
        assert d["progress"]["next"] == 3 and not d["active"]
        assert show.api()["avatar"]["activeAwardHighlightIndex"] == -1
        show.stage.wait_for_function("!document.querySelector('#awardGrid .is-speaking-highlight')")
        show.stage.wait_for_function("measurements.levels.at(-1)?.audible===true")
        show.stage.wait_for_timeout(2900)
        d = show.api()["director"]
        assert d["live"] == "on" and d["progress"]["next"] == 3 and not d["active"]
        show.spin("Shift+B", show.admin)

    def award(self, section, handoff=False, edge=False):
        show = self.show
        pages = (10, 2) if section == "A1" else (int(section[1:]),)
        self.begin(("audio-only " if edge else "") + "award " + section)
        if edge:
            show.present(section)
        else:
            show.admin.locator(f'[data-action=award-present][data-section-id={section}]'
                               '[data-skip-cover=true]:not([data-display-only])').click()
        for page, count in enumerate(pages):
            if page:
                show.assistant.locator('[data-action=award-nav][data-nav-action=next]').first.click()
                show.until(lambda s: s["awards"]["active"]["page"] == page)
            for i in range(count):
                d = show.wait_playing("name", 15, i)
                progress = d["progress"]
                assert progress["page"] == page and progress["total"] == count and progress["sectionId"] == section
                show.stage.wait_for_function("document.querySelectorAll('#awardGrid .is-speaking-highlight').length===1")
                assert show.api()["avatar"]["activeAwardHighlightIndex"] == i
                if edge:
                    show.stage.wait_for_function("document.querySelector('#avatarStageSlot').classList.contains('is-hidden')")
                if handoff and not page and i == 2:
                    self.handoff()
            show.wait_mc(lambda d: d["progress"]["next"] == count and not d["active"], 16, "page read in full")
            show.stage.wait_for_function("!document.querySelector('#awardGrid .is-speaking-highlight')")
            show.layout("#awardGrid", count)
            if handoff or edge:
                show.shot(f"dress-{section}-{page}")
            expected = ["name"] * count
            if handoff and not page:
                expected.insert(3, "live")
            self.mark(expected, page=page + 1, names=count)
        show.clean_exit()
        show.until(lambda s: s["stageMode"] == "lottery")

    def insert(self, preset, panic=False):
        show = self.show
        self.begin("panic" if panic else "manual " + preset)
        self.mode("manual", "second")
        show.admin.locator(f'[data-action="avatar-speak-preset"][data-preset-id="{preset}"]').click()
        show.wait_playing("insert", 10)
        if panic:
            show.stage.wait_for_function("measurements.levels.at(-1)?.audible===true")
            show.spin("Shift+X", show.assistant)
            state = show.until(lambda s: not s["avatar"]["enabled"] and s["director"]["mute"] == "confirmed", 5)
            assert state["director"]["paused"] and not state["director"]["active"]
            show.stage.wait_for_function("measurements.levels.at(-1)?.audible===false && !!measurements.muted.at(-1)?.zero")
            show.admin.locator("#mc-restore").click()
            show.until(lambda s: s["avatar"]["enabled"] and s["director"]["paused"])
            show.stage.wait_for_timeout(900)
            assert not show.get_log("levels")[-1]["audible"]
            self.mark(["panic"], restoredPaused=True)
        else:
            show.wait_idle(22)
            self.mark(["clip"], preset=preset)
        self.mode("auto")

    def interact(self, camera):
        show = self.show
        self.begin("live plus camera" if camera else "live without camera")
        self.mode("live")
        show.stage.wait_for_function("measurements.levels.at(-1)?.audible===true")
        show.stage.wait_for_timeout(3200)
        assert show.api()["director"]["live"] == "on"
        if camera:
            opens = show.rig().evaluate("captureLog.length")
            for mode in ("face", "upper", "full"):
                self.mode(mode, "second")
                show.stage.wait_for_timeout(1800)
                d = show.api()["director"]
                assert d["mode"] == mode and d["live"] == "on" and d["stage"]["cameraActive"]
                assert show.rig().evaluate("cameraTracks.filter(t=>t.readyState==='live').length") == 1
            assert show.rig().evaluate("captureLog.length") == opens + 1
        self.mode("manual")
        show.stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
        show.rig().wait_for_function("cameraTracks.every(t=>t.readyState==='ended')")
        self.mark(["live"], camera=camera)
        self.mode("auto")

    def interlude(self):
        show = self.show
        self.begin("video interlude")
        show.prepare_video()
        self.mode("video", "second")
        show.video("config", loop=True, muted=False, volume=.18)
        show.video("load-play", filename="demo.webm", mode="fullscreen", loop=True)
        show.wait_video()
        show.preview.wait_for_function("document.querySelector('#stageVideo').muted")
        show.stage.wait_for_timeout(2400)
        show.wait_video()
        d = show.api()["director"]
        assert d["mode"] == "video" and not d["active"] and d["live"] == "off"
        show.video("stop")
        show.until(lambda s: not s["videos"]["active"]["active"])
        self.mark([])
        self.mode("auto")

    def fallback(self):
        show = self.show
        self.begin("no character")
        self.mode("audio")
        self.award("B2", edge=True)
        self.begin("human presenter")
        self.mode("human", "second")
        show.awards_still("B1", 1)
        show.api("/admin/avatar/control", {"action": "takeover"}, 400)
        assert not show.get_log("levels")[-1]["audible"]
        show.clean_exit()
        self.mark([])
        self.mode("auto")

    def run(self):
        show = self.show
        self.roles, self.names = check_fixture(show)
        show.stage.evaluate(PROBE)
        show.stage.evaluate("window.soak('arm')")
        show.stage.on("response", self.response)
        self.origins = {k: page.evaluate("performance.timeOrigin") for k, page in show.pages.items()}
        self.start = time.monotonic()
        self.draw("P3", 10)
        self.void()
        self.draw("P3", 1, redraw=True)
        self.award("B1")
        self.begin("add assistant and silent preview")
        show.extra_pages()
        for key in ("second", "preview"):
            self.origins[key] = show.pages[key].evaluate("performance.timeOrigin")
        self.mark([])
        self.select("male_host", "formal", "happy")
        self.draw("P2", 1)
        self.summary["preloadMs"] = show.preload_tracking()
        show.fake_mic()
        self.award("A1", handoff=True)
        self.insert("claim_remind")
        self.interact(camera=True)
        self.interlude()
        self.fallback()
        self.insert("welcome", panic=True)
        self.select("female_lively", "playful", "excited")
        self.insert("countdown")
        self.summary["coreSeconds"] = round(self.elapsed(), 2)
        while self.elapsed() < show.args.seconds:
            i = self.summary["loops"]
            # The camera segment runs every fourth loop. Reverse the order
            # every four loops to exercise both voices with the same camera.
            self.select(("male_host", "female_lively")[(i + 1 + i // 4) % 2],
                        ("warm", "calm", "lively", "playful", "formal")[i % 5],
                        ("touched", "happy", "excited", "surprised", "playful", "neutral", "tense")[i % 7])
            show.fake_mic()
            self.award(("B5", "B2", "A1")[i % 3], handoff=i % 3 == 2)
            if self.elapsed() < show.args.seconds:
                self.insert(("congrats", "bonus_hype", "claim_remind")[i % 3])
            if self.elapsed() < show.args.seconds:
                self.interact(camera=i % 4 == 0)
            if self.elapsed() < show.args.seconds and i % 2 == 1:
                self.interlude()
            self.summary["loops"] += 1
        self.begin("final checks")
        assert len(self.summary["rounds"]) == 3 and set(self.origins) == set(show.pages)
        show.stage.wait_for_function("measurements.levels.at(-1)?.audible===false")
        d = show.api()["director"]
        assert d["mode"] == "auto" and d["stage"]["rigReady"] and not d["stage"]["cameraActive"]
        self.mark([])
        self.summary.update(status="review" if self.summary["review"] else "passed", full30Minutes=self.elapsed() >= 1800)
        self.save()
        show.note("A18 complete", elapsed=self.summary["elapsedSeconds"], loops=self.summary["loops"],
                  full30Minutes=self.summary["full30Minutes"])


def run_dress(show):
    configure_utf8_streams()
    dress = Dress(show)
    try:
        dress.run()
    except Exception as error:
        dress.summary.update(status="failed", errors=[{"scene": dress.current, "message": repr(error)[:1200]}],
                             pageErrors=show.errors[:10])
        dress.save()
        raise
