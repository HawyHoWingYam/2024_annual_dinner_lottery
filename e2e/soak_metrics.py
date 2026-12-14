"""Summarise real samples from soak.py. No browser or device access here."""
import math
import os
from pathlib import Path
import statistics
import sys

from soak_gpu import Gpu


def dist(numbers):
    values = sorted(x for x in numbers if x is not None and math.isfinite(x))
    if not values:
        return {"n": 0}
    return {"n": len(values), "p50": round(statistics.median(values), 2),
            "p95": round(values[math.ceil(len(values)*.95)-1], 2),
            "p99": round(values[math.ceil(len(values)*.99)-1], 2),
            "max": round(values[-1], 2)}


def frames(chunks):
    intervals = [dt for data in chunks for dt in data["frames"]]
    total = sum(intervals)
    return {**dist(intervals), "fps": round(1000*len(intervals)/total, 2) if total else None,
            "over33ms": sum(t > 33.4 for t in intervals), "over50ms": sum(t > 50 for t in intervals),
            "over100ms": sum(t > 100 for t in intervals)}


def measures(samples, fields):
    return {field: dist(s.get(field) for s in samples) for field in fields}


def process_group(pid, parents, services, root):
    # A Windows venv may run a tiny launcher and then a separate interpreter.
    # Attribute the entire subtree to its owner, independent of walk order.
    if pid == root:
        return "runner"
    visited = set()
    while pid in parents and pid not in visited and pid != root:
        if pid in services:
            return services[pid]
        visited.add(pid)
        pid = parents[pid]
    return "browserAndTools"


class Load:
    """Our process tree, plus system-wide memory totals without process names."""
    def __init__(self, show):
        self.error = None
        self.previous = {}
        self.gpu = Gpu()
        self.services = {getattr(show, name).pid: name for name in ("vc", "show", "studio")}
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "artifacts/e2e-deps"))
        try:
            import psutil
            self.ps = psutil
            self.root = psutil.Process()
        except (ImportError, OSError) as e:
            self.error = str(e)
            self.gpu.error = "Process IDs unavailable without psutil"
        finally:
            sys.path.pop(0)

    def sample(self, now):
        if self.error:
            return {}
        current, cpu, rss = {}, {}, {}
        try:
            processes = [self.root, *self.root.children(recursive=True)]
            parents = {}
            for p in processes:
                try:
                    parents[p.pid] = p.ppid()
                except (self.ps.Error, OSError):
                    continue
            for p in processes:
                try:
                    with p.oneshot():
                        group = process_group(p.pid, parents, self.services, self.root.pid)
                        key = (p.pid, p.create_time())
                        times = p.cpu_times()
                        used = times.user + times.system
                        memory = p.memory_info().rss
                    current[key] = (now, used)
                    rss[group] = rss.get(group, 0) + memory
                    if key in self.previous:
                        then, base = self.previous[key]
                        if now > then:
                            cpu[group] = cpu.get(group, 0) + max(0, used-base)*100/(now-then)
                except self.ps.Error:
                    # Short-lived renderer helpers can exit between queries.
                    continue
        except (OSError, self.ps.Error) as exc:
            self.error = str(exc)
            return {}
        self.previous = current
        result = {"processes": len(current), "rssMiB": round(sum(rss.values())/2**20, 2)}
        # RSS of the rehearsal tree can fall when the host starts paging.
        # Keep the independent system value, not a sum of other apps' RSS.
        try:
            memory = self.ps.virtual_memory()
            result["hostAvailableMiB"] = round(memory.available/2**20, 2)
            result["hostTotalMiB"] = round(memory.total/2**20, 2)
        except (OSError, self.ps.Error, NotImplementedError):
            pass
        result.update(self.gpu.sample({pid for pid,_ in current}))
        result.update({k+"MiB": round(v/2**20, 2) for k, v in rss.items()})
        if cpu:
            result.update({k+"Cpu": round(v, 2) for k, v in cpu.items()})
            result["corePercent"] = round(sum(cpu.values()), 2)
            result["cpuPercent"] = round(sum(cpu.values())/(os.cpu_count() or 1), 2)
        return result


def playback(log, routes, mode, errors):
    """Match starts, ends, post-gain level and actual limiter inputs by stream."""
    live = mode in ("face", "upper", "full", "live")
    starts, ends, levels, drift = [], [], [], []
    commands = {}
    opened = None
    for event in log["events"]:
        cue = event.get("cueId")
        if event.get("sse") and event.get("type") in ("play", "live-start"):
            if (event["type"] == "live-start") != live or cue in commands:
                errors.add("unexpected or duplicate audio command")
            commands[cue] = event["ms"]
        kind = event.get("event")
        if kind in ("failed", "live-error"):
            errors.add("audio failure")
        if kind in ("started", "live-started"):
            if opened or cue not in commands:
                errors.add("overlapping or unknown audio start")
            opened = event
            starts.append(event["ms"]-commands.get(cue, event["ms"]))
        if kind in ("ended", "live-ended"):
            if not opened or opened["cueId"] != cue:
                errors.add("unmatched audio end")
                continue
            ends.append(event["ms"])
            sent = commands.get(cue, opened["ms"])
            first = next((v["ms"] for v in log["levels"] if v["audible"] and sent <= v["ms"] <= event["ms"]), None)
            if first is None:
                errors.add("no observed post-gain signal for a cue")
            else:
                levels.append(first-sent)
            if opened.get("durationMs"):
                drift.append(event["ms"]-opened["ms"]-opened["durationMs"])
            opened = None
    count = sum(r["action"] == "connect" for r in routes)
    if not commands or len(commands) != len(starts) or count != len(ends) or count != len(starts) or opened:
        errors.add("audio command, route and acknowledgement counts differ")
    if live and count != 1:
        errors.add("converted input restarted or missing")
    if any(r["count"] != int(r["action"] == "connect") or
           (r["kind"] == "live") != live for r in routes) or (routes and routes[-1]["count"]):
        errors.add("overlapping, wrong or unreleased audio route")
    if "DRY BYPASS" in log["media"]:
        errors.add("raw microphone bypass")
    return {"cues":len(commands), "started":len(starts), "ended":len(ends), "connections":count,
            "maxInputs":max((r["count"] for r in routes), default=0),
            "commandToStartMs":dist(starts), "commandToSignalMs":dist(levels),
            "clipEndDriftMs":dist(drift)}


def window(rows):
    stage = [r["stage"] for r in rows]
    workers = [s for m in stage for s in m["worker"]]
    samples = [s for m in stage for s in m["tracking"]]
    return {"stage":frames(stage), "rig":frames([r["rig"] for r in rows]),
            "load":measures([r["load"] for r in rows], ["rssMiB","cpuPercent","vcCpu","gpuPeakEnginePercent"]),
            "worker":measures(workers, ["vcMs","glitches"]),
            "camera":measures(samples, ["fps","faceFps","poseFps","handFps","frameAgeMs"])}


def summarize(rows, mode, errors, review):
    if len(rows) < 2:
        errors.add("incomplete sampling window")
        return {}
    duration = rows[-1]["t"]
    seconds = min(30, duration/2)
    body = rows[1:]  # The first line is the baseline, before the first rAF.
    start = window([r for r in body if r["t"] <= seconds] or body[:1])
    end = window([r for r in body if r["t"] > duration-seconds])
    result = {"elapsed":duration, "comparisonSeconds":seconds, "first":start, "last":end}
    result["delta"] = {}
    for group, key, field in [("stage","fps",None), ("rig","fps",None),
                              ("load","cpuPercent","p50"), ("load","rssMiB","p50"),
                              ("load","gpuPeakEnginePercent","p50"), ("load","vcCpu","p50"),
                              ("worker","vcMs","p95"), ("camera","fps","p50")]:
        a, b = start[group][key], end[group][key]
        if field:
            a, b = a.get(field), b.get(field)
        result["delta"][group+"_"+key] = round(b-a, 2) if None not in (a,b) else None
    for side in ("stage", "rig"):
        chunks = [r[side] for r in rows]
        stats = result[side] = frames(chunks)
        stats["firstMs"] = chunks[-1].get("firstMs")
        stats["tailMs"] = chunks[-1]["tailMs"]
        stats["elapsedMs"] = chunks[-1]["elapsedMs"]
        if not stats["fps"]:
            errors.add(side+" has no rAF intervals")
        else:
            if stats["fps"] < 59.5:
                review.add(side+" did not sustain 60 fps")
            if stats["p95"] > 20:
                review.add(side+" p95 above 20 ms")
            if stats["over100ms"] or stats["tailMs"] > 100 or (stats["firstMs"] or 0) > 100:
                review.add(side+" stalled over 100 ms")
        if any(c["hidden"] or any(e.get("hidden") for e in c["changes"]) for c in chunks):
            errors.add(side+" hidden during measurement")
    renders = [s for r in body for s in r["stage"]["renders"]]
    result["studioReports"] = measures(renders, ["fps","p95","p99","max","drawP95Ms"])
    if duration >= 3 and not renders:
        errors.add("missing Studio rendering reports")
    if any(r.get("mode") != mode for r in renders):
        errors.add("Studio rendered in a different mode")
    loads = [r["load"] for r in rows]
    result["load"] = measures(loads, sorted(set().union(*(s.keys() for s in loads))))
    available = [(s["hostAvailableMiB"], r["t"]) for s, r in zip(loads, rows) if "hostAvailableMiB" in s]
    if available:
        low, when = min(available)
        result["load"]["hostAvailableMiB"].update(min=low, atSeconds=when)
    if not result["load"].get("cpuPercent", {}).get("n"):
        review.add("CPU sampling unavailable")
    gpu_n = result["load"].get("gpuPeakEnginePercent", {}).get("n", 0)
    result["gpuMissingSamples"] = len(body)-gpu_n
    if not gpu_n:
        review.add("GPU sampling unavailable")
    elif gpu_n < len(body):
        review.add("partial GPU sampling")
    stats = [r["health"] for r in rows]
    result["health"] = measures(stats, ["stageFps","fps","audioLatencyMs","heartbeatAgeMs"])
    beats = sorted((p for row in rows for p in row["stage"].get("presence", [])), key=lambda p:p["ms"])
    result["presence"] = {"requestMs":dist(p["durationMs"] for p in beats),
                          "intervalMs":dist(b["ms"]-a["ms"] for a,b in zip(beats, beats[1:])),
                          "incomplete":sum(p["status"] == 0 for p in beats)}
    result["warnings"] = sorted(set(s["warning"] for s in stats if s.get("warning")))
    if result["warnings"]:
        review.add("stage warning")
    workers = [w for r in rows for w in r["stage"]["worker"]]
    result["vcMs"] = dist(s["vcMs"] for s in workers)
    result["vcPeaksMs"] = dist(s.get("peakMs") for s in workers)
    result["glitches"] = max((s["glitches"] for s in workers), default=None)
    for key in ("maxGapMs", "reserveMs", "queueDrops"):
        result[key] = max((s[key] for s in workers if s.get(key) is not None), default=None)
    if result["glitches"]:
        review.add("converted audio buffer interruption")
    if mode not in ("manual", "auto") and not workers:
        review.add("no conversion metrics")
    playout = [r["stage"]["output"]["playout"] for r in rows if r["stage"]["output"].get("playout")]
    result["playoutDelta"] = {k: round(playout[-1][k]-playout[0][k], 3)
        for k in ("fallbackMs", "fallbackEvents", "totalMs")
        if playout and k in playout[0] and k in playout[-1]}
    if result["playoutDelta"].get("fallbackEvents", 0) > 0:
        review.add("browser playout fallback")
    tracking = [s for r in body for s in r["stage"]["tracking"]]
    if mode in ("face","upper","full"):
        channels = ["frame","face","pose","leftHand","rightHand","leftFoot","rightFoot"]
        camera = result["camera"] = measures(tracking, ["fps","faceFps","handFps","poseFps"])
        camera["reports"] = len(tracking)
        camera["dropped"] = max((s.get("dropped",0) for s in tracking), default=None)
        camera["warnings"] = sorted({s["warning"] for s in tracking if s.get("warning")})
        for key in channels:
            ages = [s.get(key+"AgeMs") for s in tracking]
            camera[key+"AgeMs"] = {**dist(ages), "last":ages[-1] if ages else None,
                                  "missing":ages.count(None), "over250ms":sum(x is not None and x>250 for x in ages)}
        if not camera["frameAgeMs"]["n"]:
            errors.add("no camera frame measurements")
        elif camera["frameAgeMs"]["over250ms"] or camera["fps"].get("p50",0) < 24:
            review.add("camera frames stale or below 24 fps")
    return result
