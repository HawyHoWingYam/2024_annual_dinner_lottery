"""Read one offline rehearsal directory into a fixed, anonymous numeric report.

No logs, command lines, screenshots or free-form fields leave the directory.
Only build_metrics is public. No browser, model, runtime or device checks run.
"""
from pathlib import Path
import json
import re

if __package__:
    from . import programme
else:
    import programme


__all__ = ("build_metrics",)
MODES = ("face", "upper", "full", "live", "manual", "auto")
ROW = ("seconds", "stageFps", "rigFps", "p95", "p99", "max", "cpu95", "rss95",
       "glitches", "drops", "togetherPct", "maxSpacingMs", "gpu95", "gapMs")
STATES = ("passed", "review", "missing", "blocked", "failed")
INVALID = (OSError, ValueError, KeyError, TypeError, AttributeError, IndexError, ArithmeticError,
           RecursionError, RuntimeError)


def _blank():
    return dict(schema=2, cases=dict.fromkeys(programme.LOCAL_SHOW, "missing"),
                soak={k: dict(status="missing", **dict.fromkeys(ROW)) for k in MODES},
                tracked={k: dict(status="missing", **dict.fromkeys(ROW)) for k in programme.TARGETS},
                latency={k: dict.fromkeys(("p95", "glitches", "missing", "browserOutput"))
                         for k in programme.VOICES},
                motion=dict.fromkeys(("p95", "missed")), lipsync=dict.fromkeys(("name", "live")),
                dress=dict.fromkeys(("seconds", "loops", "gaps")))


def _worst(*states):
    return max(states, key=STATES.index)


def _mapping(value):
    return value if isinstance(value, dict) else {}


def _num(source, *keys):
    for key in keys:
        source = _mapping(source).get(key)
    # Reject booleans, text, NaN, infinities and integers outside exact JSON/JS range.
    if type(source) in (int, float) and 0 <= source < 2**53:
        return source
    return None


def _p95(data, field="p95"):
    if _mapping(data).get("n", 1) == 0:
        return None
    return _num(data, field)


def _guard(path):
    if path.resolve() != path:
        raise ValueError("Unexpected linked report")
    if not path.is_file():
        raise FileNotFoundError
    if not 0 < path.stat().st_size <= 32 * 1024 * 1024:
        raise ValueError("Invalid report size")


def _read(path):
    _guard(path)
    data = json.loads(path.read_bytes())
    if not isinstance(data, dict):
        raise ValueError("Expected report object")
    return data


def _assessment(case, path):
    """Reapply the current programme rules, including historical dress reports.

    Check fixed paths before delegating. Never follow a path from a report.
    """
    if case in programme.STANDALONE:
        # These two runners intentionally leave no summary or ballots.
        return "passed"
    dest = path / "results"
    fixture = programme.STANDING_SHA
    if case in ("tracked_soak", "standing", "landmarks"):
        if case == "tracked_soak":
            # An operator can specify a different synthetic PNG hash at launch.
            # The original programme verdict still applies independently.
            tracked = _read(dest / "tracked.json")
            fixture = tracked["fixture"]
            if not re.fullmatch("[a-f0-9]{64}", fixture) or tracked.get("failures"):
                return "failed"
        for mode in programme.TARGETS:
            _guard(dest / mode / "summary.json")
            if case == "tracked_soak":
                _guard(dest / mode / f"soak-{mode}.jsonl")
            if case == "standing":
                _guard(dest / mode / "channels.json")
    elif case in programme.LOCAL_PAGES + ("offline_preview", "pose_browser", "demo_listening_browser"):
        _guard(dest / "result.json")
    elif case in programme.LOCAL + programme.EXTRA:
        _guard(dest / "summary.json")
        if case == "motion_path":
            _guard(dest / "motion-trace.json")
    else:
        _guard(path / "summary.json")
    return programme.assess(case, path, fixture)[0]


def _mode(row, mode, out, tracked):
    """Keep actual duration and the worse frame time from the two RAF streams."""
    if not row:
        return "missing"
    stage, rig = (_mapping(row.get(k)) for k in ("stage", "rig"))
    load = _mapping(row.get("load"))
    out.update(seconds=_num(row, "elapsed"), stageFps=_num(stage, "fps"), rigFps=_num(rig, "fps"),
               cpu95=_p95(load.get("cpuPercent")), rss95=_p95(load.get("rssMiB")),
               gpu95=_p95(load.get("gpuPeakEnginePercent")))
    for key in ("p95", "p99", "max"):
        pair = [_num(side, key) for side in (stage, rig)]
        out[key] = None if None in pair else max(pair)
    live = mode not in ("manual", "auto")
    if live:
        out.update(glitches=_num(row, "glitches"), drops=_num(row, "queueDrops"), gapMs=_num(row, "maxGapMs"))
    if tracked:
        v = _mapping(row.get("visibility"))
        out.update(togetherPct=_num(v, "togetherPct"), maxSpacingMs=_num(v, "maxSpacingMs"))
    seconds = programme.SECONDS["tracked_soak" if tracked else "soak"]
    if (row.get("mode") != mode or row.get("status") not in ("ok", "review") or row.get("errors")
            or row.get("seconds") != seconds or (out["seconds"] or 0) < seconds
            or not out["stageFps"] or not out["rigFps"] or any(out[k] is None for k in ("p95", "p99", "max"))
            or tracked and (out["togetherPct"] is None or out["togetherPct"] > 100 or out["maxSpacingMs"] is None)):
        return "failed"
    if (row["status"] == "review" or row.get("review") or row.get("warnings")
            or min(out["stageFps"], out["rigFps"]) < 59.5 or out["p95"] > 20 or out["max"] > 100
            or any(side.get("over100ms") or any((_num(side, k) or 0) > 100 for k in ("firstMs", "tailMs"))
                   for side in (stage, rig))
            or out["cpu95"] is None or out["rss95"] is None
            or live and (out["glitches"] != 0 or out["drops"] != 0 or out["gapMs"] != 0
                         or _mapping(row.get("stream")).get("review"))
            or tracked and (v.get("rearm") or out["togetherPct"] < 95 or out["maxSpacingMs"] > 1000)):
        return "review"
    return "passed"


def _modes(path, results, tracked):
    if tracked:
        path = path / "results"
        data = _read(path / "tracked.json")
        if data.get("synthetic") is not True:
            return "failed"
        rows = _mapping(data.get("runs"))
    else:
        rows = _mapping(_read(path / "summary.json")["metrics"]["soak"])
    for mode, out in results.items():
        row = _mapping(rows.get(mode))
        status = _mode(row, mode, out, tracked)
        if tracked and row:
            try:
                sub = _read(path / mode / "summary.json")
                if (not sub.get("success") or sub.get("errors") or sub["metrics"]["tracked"] != row
                        or mode in data.get("failures", {})):
                    status = "failed"
            except FileNotFoundError:
                status = _worst(status, "missing")
            except INVALID:
                status = "failed"
        out["status"] = status
    return _worst(*(row["status"] for row in results.values()))


def _latency(data, out):
    status = "passed"
    for voice, values in out.items():
        row = _mapping(_mapping(data.get("voices")).get(voice))
        values.update(p95=_p95(row.get("steadyMs")), glitches=_num(row, "glitches"),
                      missing=_num(row, "missing"), browserOutput=_p95(row.get("browserEstimatedOutputMs")))
        if (values["p95"] is None or values["missing"] is None
                or (_num(row, "steadyMs", "n") or 0) < 20):
            status = "failed"
        elif (values["p95"] > 150 or values["glitches"] != 0 or values["missing"]
              or row.get("missingIncludingWarmup") or values["browserOutput"] is None
              or (_num(row, "includingWarmupMs", "p95") or 0) > 150
              or (_num(row, "onsetSamplingGapMs", "max") or 0) > 30):
            status = _worst(status, "review")
    return status


def _dress(data, out):
    out.update(seconds=_num(data, "elapsedSeconds"), loops=_num(data, "loops"))
    # Each live milestone covers an independent session. A new counter starts
    # at each handoff. Do not count the clips or sum cumulative worker samples.
    counts = [_num(entry, "graph", "maxReportedGlitches") for entry in data["milestones"]
              if "live" in entry["output"]]
    if counts and None not in counts:
        out["gaps"] = sum(counts)
    if (out["seconds"] or 0) < programme.SECONDS["dress"] or out["loops"] is None or not counts:
        return "failed"
    return "passed" if out["gaps"] == 0 else "review"


def _details(case, path, result):
    if case in ("soak", "tracked_soak"):
        tracked = case == "tracked_soak"
        return _modes(path, result["tracked" if tracked else "soak"], tracked)
    if case == "motion_path":
        motion = _read(path / "results/summary.json")["metrics"]["motion"]
        out = result["motion"]
        out.update(p95=_num(motion, "times", "signalMs", "p95"), missed=_num(motion, "missed"))
        if out["p95"] is None or out["p95"] > 200 or out["missed"] != 0:
            return "failed"
    if case in ("latency", "lipsync", "dress"):
        data = _read(path / "summary.json")["metrics"][case]
        out = result[case]
        if case == "latency":
            return _latency(data, out)
        if case == "dress":
            return _dress(data, out)
        for key in out:
            out[key] = _p95(_mapping(data.get(key)).get("openVsSignalMs"), "absP95")
        if None in out.values():
            return "failed"
        if max(out.values()) > 80 or any((_num(data, k, "pulseOpenMs", "absP95") or 0) > 80 for k in out):
            return "review"
    return "passed"


def build_metrics(folder: Path) -> dict:
    """Project only known cases and non-negative numbers from one local run.

    Unselected cases are missing. An earlier failure or review cannot be erased
    by a successful recheck. A failed run can still have useful numeric evidence.
    """
    result = _blank()
    root = Path(folder).absolute()
    if root.drive.startswith("\\\\") or str(root).startswith("//"):
        return result
    try:
        rows = _read(root / "programme.json")["cases"]
        if not isinstance(rows, list):
            return result
    except INVALID:
        return result
    for case in result["cases"]:
        selected = [r for r in rows if _mapping(r).get("case") == case]
        if not selected:
            continue
        row = selected[0]
        status = row.get("status")
        if status not in STATES or len(selected) != 1:
            status = "failed"
        if status in ("missing", "blocked"):
            if case in ("soak", "tracked_soak"):
                for item in result["soak" if case == "soak" else "tracked"].values():
                    item["status"] = status
        else:
            code = row.get("returnCode")
            if code == 3 and case in programme.LOCAL:
                status = _worst(status, "review")
            elif code not in (None, 0):
                status = "failed"
            try:
                path = root / case
                status = _worst(status, _details(case, path, result))
                status = _worst(status, _assessment(case, path))
            except FileNotFoundError:
                status = _worst(status, "missing")
            except INVALID:
                status = "failed"
        result["cases"][case] = status
    return result
