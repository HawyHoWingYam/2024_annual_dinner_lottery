"""Six continuous projection runs. Reuse Show's isolated fixture and fake devices."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import time

from soak_metrics import Load, playback, summarize
from dress import check_routes, read_audio

MODES = ("face","upper","full","live","manual","auto")
PROBE = Path(__file__).with_name("soak_metrics.js").read_text(encoding="utf-8")
HEALTH = """connected audioReady rigReady liveReady cameraActive cameraState cameraWarning
    stageFps stageP95 stageP99 stageMax stageStalls fps p95 p99 maxFrame stalls
    warning silent phase audioLatencyMs vcMs glitches engine""".split()
READ = """action=>{
  if(typeof window.soak!=="function")throw Error(window===parent
    ? "projection document replaced during measurement" : "character frame replaced during measurement");
  return window.soak(action);
}"""
LOG = """since => ({
    events:measurements.events.filter(e=>e.ms>=since && (e.sse || e.event)),
    levels:measurements.levels.filter(e=>e.ms>=since),
    media:measurements.media
})"""


def check(row, mode, camera_opens, errors):
    live = mode in MODES[:4]
    camera = mode in MODES[:3]
    health, output, rig = row["health"], row["stage"]["output"], row["rig"]
    if row["mode"] != mode or row["pendingMode"] or any(
            e.get("mode",mode) != mode for e in rig["changes"]):
        errors.add("unexpected mode change")
    if not all(health.get(k) for k in ("connected","audioReady","rigReady")) or not output["primary"]:
        errors.add("lost primary, audio or Studio")
    if not row["ok"] or row["failed"] or row["video"] or row["stageMode"] != "award":
        errors.add("stage or playback failure")
    if row["live"] != ("on" if live else "off") or output["mic"] != int(live):
        errors.add("unexpected live state or open microphone")
    if output.get("state") != "running" or output["routes"] > 1 or (live and output["routes"] != 1):
        errors.add("invalid MC audio graph")
    if output["highlights"] > 1 or (mode != "auto" and output["highlights"]):
        errors.add("unexpected simultaneous names")
    if row["active"] and (live or row["active"] != ("name" if mode == "auto" else "insert")):
        errors.add("unexpected clip")
    if rig["cameraTracks"] != int(camera) or health.get("cameraActive") != camera:
        errors.add("unexpected camera state")
    if rig["cameraOpens"] != camera_opens:
        errors.add("unexpected camera restart")
    for event in row["stage"]["changes"]:
        if event.get("fault"):
            errors.add("Studio "+event["fault"])
    if row["page"] not in (0,1) or output["cards"] != (2 if row["page"] else 10):
        errors.add("unexpected award grid")


def read_counters(page, pool, load, now):
    # The sync Playwright driver routes every local request on this thread,
    # including output leases. Slow system counters must not hold those requests.
    work = pool.submit(load.sample, now)
    while not work.done():
        page.wait_for_timeout(35)
    values = work.result()
    return {**values, "counterReadMs": round(1000 * (time.perf_counter() - now), 2)}


def sample(show, rig, action, start, load, pool):
    state = show.api()
    d = state["director"]
    health = {k:d["stage"].get(k) for k in HEALTH}
    stage = show.stage.evaluate(READ, action)
    image = rig.evaluate(READ, action)
    if d["stage"].get("lastSeen"):
        health["heartbeatAgeMs"] = stage["ms"]-d["stage"]["lastSeen"]
    now = time.perf_counter()
    return dict(t=round(now-start,3), stage=stage, rig=image, health=health,
                load=read_counters(show.stage, pool, load, now),
                gpuError=load.gpu.error, loadError=load.error,
                mode=d["mode"], pendingMode=d["pendingMode"], live=d["live"], failed=bool(d["failed"]),
                active=(d["active"] or {}).get("kind"), stageMode=state["stageMode"], ok=state["health"]["ok"],
                video=state["videos"]["active"]["active"], message=d["message"],
                **{k:(d["progress"] or {}).get(k) for k in ("page","next","total","revision")}), now


def command(show, row, mode, schedule):
    now = row["t"]
    changes = {}
    if mode == "auto":
        flip = not row["active"] and row["next"] == row["total"]
    else:
        flip = not row["active"] and now >= schedule["flip"]
    if flip:
        action = "prev" if row["page"] else "next"
        result = show.api("/admin/awards/navigate", {"action":action, "expectedAwardRevision":row["revision"]})
        assert result["changed"], ("page did not turn", action)
        changes["page"] = action
        schedule["flip"] = now + (9 if action == "next" else 45)
    if mode == "manual" and not row["active"] and now >= schedule["clip"]:
        show.api("/admin/avatar/speak", {"presetId":"countdown"})
        schedule["clip"] = now+5
        changes["clip"] = "countdown"
    if mode != "auto" and now >= schedule["emotion"]:
        mood = "neutral" if schedule["happy"] else "happy"
        show.control("set-emotion", emotion=mood)
        schedule.update(happy=mood=="happy", emotion=now+15)
        changes["emotion"] = mood
    return changes


def finish(show):
    state = show.api()
    d = state["director"]
    if d["live"] == "off" and d["active"]:
        # Let an in-flight clip finish normally before leaving the page.
        show.wait_idle(7)
    if state["stageMode"] == "award":
        show.clean_exit()
    if show.api()["director"]["live"] != "off":
        # The explicit return from live selects auto. It is outside the window.
        show.control("return")
    show.wait_idle()
    show.stage.wait_for_function("!measurements.levels.at(-1)?.audible")


def run_mode(show, mode, seconds, load):
    live = mode in MODES[:4]
    errors, review = set(), set()
    rows, actions = [], []
    result = {"mode":mode, "seconds":seconds, "raw":"soak-"+mode+".jsonl"}
    with ThreadPoolExecutor(max_workers=1, thread_name_prefix="soak-counters") as pool, \
            (show.out / result["raw"]).open("w", encoding="utf-8", newline="\n") as out:
        def save(data):
            out.write(json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n")
            out.flush()

        save(dict(run=mode, seconds=seconds, browser=show.browser.version, cpuCount=os.cpu_count(),
                  gpuOption=show.args.gpu, inference=show.args.inference,
                  normalMotion=show.args.normal, viewport=show.stage.viewport_size))
        rig = None
        try:
            show.note("soak preparing", mode=mode, seconds=seconds)
            rig = show.rig()
            for frame in (show.stage, rig):
                frame.evaluate(PROBE)
            since = show.stage.evaluate(READ, "arm")
            rig.evaluate(READ, "arm")
            result["switch"] = show.change_mode(mode)
            show.control("set-emotion", emotion="neutral")
            if live and mode != "live":
                show.control("takeover")
                show.wait_mc(lambda d:d["live"]=="on", 11, "converted stream")
            show.present(displayOnly=mode!="auto")
            show.stage.wait_for_function("document.querySelectorAll('#awardGrid .winner-card').length===10")
            if mode == "manual":
                show.api("/admin/avatar/speak", {"presetId":"countdown"})
            if not live:
                show.wait_playing("name" if mode=="auto" else "insert")
            show.stage.bring_to_front()
            schedule = dict(flip=min(45,seconds/3), emotion=2, happy=False, clip=5)
            started = time.perf_counter()
            next_note = 60
            while True:
                elapsed = time.perf_counter()-started
                action = "begin" if not rows else ("end" if elapsed >= seconds else "sample")
                row, sampled = sample(show, rig, action, started, load, pool)
                if action == "begin":
                    # Start after both rAF meters are armed, including when a
                    # busy renderer delays the Playwright call into the iframe.
                    # The counter read also takes place during playback.
                    started = sampled
                    row["t"] = 0
                rows.append(row)
                check(row, mode, rows[0]["rig"]["cameraOpens"], errors)
                save(row)
                if action == "end":
                    break
                if not errors:
                    changes = command(show, row, mode, schedule)
                    if changes:
                        actions.append({"t":row["t"], **changes})
                        save({"command":actions[-1]})
                if row["t"] >= next_note:
                    show.note("soak sampling", mode=mode, seconds=row["t"], health=row["health"]["stageFps"],
                              worker=row["stage"]["worker"][-1:], errors=sorted(errors))
                    next_note += 60
                delay = min(2, seconds-(time.perf_counter()-started))
                if delay > 0:
                    show.stage.wait_for_timeout(delay*1000)
            finish(show)
            closed = read_audio(show.stage, ["live"]) if live else show.stage.evaluate(READ, "close")
            log = show.stage.evaluate(LOG, since)
            save({"close":closed, "audio":log})
            routes = [route for chunk in [*(r["stage"] for r in rows), closed] for route in chunk["routes"]]
            result["audio"] = playback(log, routes, mode, errors)
            if live:
                samples = [r["stage"] for r in rows] + [closed]
                snapshot = {key: [item for chunk in samples for item in chunk[key]]
                            for key in ("routes", "worker", "worklet", "changes", "tracking")}
                graph = check_routes(dict(output=closed["output"], **snapshot), ["live"])
                graph.pop("telemetry", None)  # Full reports stay in the original JSONL.
                result["stream"] = graph
                if "review" in graph:
                    review.add(graph["review"])
            if closed["output"]["mic"] or closed["output"]["routes"]:
                errors.add("audio not released")
            if show.get_log("media",show.preview) or show.get_log("levels",show.preview) or any(
                    e.get("event") for e in show.get_log(page=show.preview)):
                errors.add("preview used media or acknowledged playback")
            if mode == "auto" and seconds >= 60 and not any(r["page"]==0 and r["next"]==10 for r in rows):
                errors.add("automatic ten-name sequence did not complete")
            if seconds >= 60 and not {0,1} <= {r["page"] for r in rows}:
                errors.add("page turn not observed")
            if not any(e.get("mode")==mode for r in rows for e in r["rig"]["changes"]):
                errors.add("Studio mode not observed")
        except Exception as exc:
            if isinstance(exc, StopIteration) and rig is None:
                errors.add("Studio frame unavailable at start of mode")
            else:
                errors.add(type(exc).__name__+": "+str(exc)[:500])
            save({"failure":sorted(errors)})
            # Do not resume a failed stream. Explicitly release it before the
            # next independent exercise and retain any evidence already read.
            try:
                gap = show.stage.evaluate(READ, "end")
                save({"interrupted": {k: gap[k] for k in ("ms", "changes", "output", "presence")}})
            except Exception as cleanup:
                errors.add("projection cleanup: "+str(cleanup)[:300])
            try:
                if rig is not None:
                    rig.evaluate(READ, "end")
            except Exception as cleanup:
                errors.add("character cleanup: "+str(cleanup)[:300])
            try:
                # A lost character document must not skip returning the live route.
                finish(show)
            except Exception as cleanup:
                errors.add("show cleanup: "+str(cleanup)[:300])
        result.update(summarize(rows, mode, errors, review))
        if "stream" in result:
            for key, field in (("glitches","maxReportedGlitches"), ("queueDrops","queueDrops"),
                               ("maxGapMs","maxGapMs")):
                result[key] = result["stream"][field]
        result["pageTurns"] = sum("page" in a for a in actions)
        result["operations"] = len(actions)
        result["loadError"] = load.error
        result["gpuErrors"] = sorted({r["gpuError"] for r in rows if r["gpuError"]})
        result["errors"] = sorted(errors)
        result["review"] = sorted(review)
        result["status"] = "failed" if errors else "review" if review else "ok"
        save({"summary":result})
        return result


def run_soak(self):
    if self.args.seconds <= 0:
        raise ValueError("--seconds must be positive")
    self.note("A09 continuous rehearsal, synthetic camera and microphone")
    self.fake_mic()
    results = self.measurements["soak"] = {}
    for mode in MODES:
        load = Load(self)
        try:
            result = results[mode] = run_mode(self, mode, self.args.seconds, load)
        finally:
            load.gpu.close()
        (self.out / "soak.json").write_text(
            json.dumps(results, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
        self.note("soak measured", mode=mode, status=result["status"], stage=result.get("stage"),
                  rig=result.get("rig"), glitches=result.get("glitches"),
                  review=result["review"], errors=result["errors"])
    failed = {k:r["errors"] for k,r in results.items() if r["errors"]}
    if failed:
        raise AssertionError(failed)
