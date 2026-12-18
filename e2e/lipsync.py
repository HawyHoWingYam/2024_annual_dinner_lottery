"""A11. Post-gain signal, delivered envelope and actual Studio WebGL submissions."""
from bisect import bisect_left
import json
import math
from pathlib import Path
import statistics

PROBE = Path(__file__).with_name("lipsync_probe.js").read_text(encoding="utf-8")
LEVEL = .025  # stageSpeech.ts rest threshold, after RMS gain
LIMIT_MS = 80


def delta(a, b):
    return None if a is None or b is None else round(a-b, 2)


def timing(values):
    signed = [v for v in values if v is not None]
    absolute = sorted(abs(v) for v in signed)
    if not signed:
        return {"n":0}
    return dict(n=len(signed), p50=round(statistics.median(signed), 2),
                absP95=absolute[math.ceil(len(signed)*.95)-1], absMax=absolute[-1],
                min=min(signed), max=max(signed))


def correlate(samples, draws):
    """Estimate the delay of jaw movement relative to the audio envelope.

    Use a common window for every lag. The jaw target scales with sqrt(level).
    No smoothing or per-voice offset is applied to the reference signal.
    """
    if len(draws) < 20 or len(samples) < 20:
        return None, None
    times = [p[0] for p in samples]
    levels = [math.sqrt(v) if v >= LEVEL else 0 for _,v in samples]
    points = [(ms,jaw) for ms,jaw,_ in draws if times[0]+120 <= ms <= times[-1]-120]
    if len(points) < 12:
        return None, None
    avg = statistics.mean(jaw for _,jaw in points)
    points = [(ms,jaw-avg) for ms,jaw in points]
    power = sum(y*y for _,y in points)
    if power < 1e-7:
        return None, None
    best, lag = -2, None
    for shift in range(-120,121,2):
        xx = xy = total = 0
        for t,y in points:
            target = t-shift
            i = bisect_left(times, target)
            if i and target-times[i-1] <= times[i]-target:
                i -= 1
            x = levels[i]
            total += x
            xx += x*x
            xy += x*y
        energy = xx-total*total/len(points)
        if energy > 1e-7:
            score = xy/math.sqrt(energy*power)
            if score > best:
                best, lag = score, shift
    return (lag, round(best,3)) if lag is not None else (None,None)


def pulses(samples):
    # Short dips inside one syllable should not require a separate close.
    groups = []
    for t,level in samples:
        if level < LEVEL:
            continue
        if not groups or t-groups[-1][-1][0] >= 35:
            groups.append([])
        groups[-1].append((t,level))
    return groups


def measure(cue, voice, start, end, levels, draws):
    # Stop at the first quiet post-cut sample. A new cue may already have
    # been accepted when the previous mouth is still closing naturally.
    samples = [(t,v) for t,v in levels if start <= t < end]
    for t,v in levels:
        if end <= t < end+40:
            samples.append((t,v))
            if v < LEVEL:
                break
    stop = samples[-1][0] if samples else end
    until = next((t for t,v in levels if stop < t < end+250 and v >= LEVEL), end+250)
    frames = [d for d in draws if start <= d[0] < until]
    before = next((d[2] for d in reversed(draws) if d[0] < start), 0)
    # The neckless renderer blends the open sprite from jaw .06 to .17.
    # Observe an actual half-opacity crossing (.115), not a start message.
    rises = []
    previous = before
    for t,_,alpha in frames:
        if alpha >= .5 and previous < .5:
            rises.append(t)
        previous = alpha
    received = next((t for t,v in cue["frames"] if v >= LEVEL), None)
    groups = pulses(samples)
    result = dict(id=cue["id"], kind="name", voice=voice,
                  samples=len(samples), draws=len(frames), received=len(cue["frames"]),
                  carryIn=before>=.5, pulses=[])
    if not groups:
        return result
    first = groups[0][0][0]
    last = groups[-1][-1][0]
    silent = next((t for t,v in samples if t > last and v < LEVEL), None)
    opened = rises[0] if rises else None
    last_visible = max((t for t,_,alpha in frames if alpha > 0), default=None)
    closed = next((t for t,_,alpha in frames if last_visible is not None and
                   t > last_visible and alpha == 0), None)
    lag, score = correlate(samples, frames)
    result.update(firstSignalMs=delta(first,start), firstFrameVsSignalMs=delta(received,first),
                  openVsSignalMs=delta(opened,first), openVsFrameMs=delta(opened,received),
                  closeVsSilenceMs=delta(closed,silent), nextSoundLimited=until<end+250,
                  correlationLagMs=lag, correlation=score)
    for i, group in enumerate(groups):
        onset, tail = group[0][0], group[-1][0]
        # Disjoint matching windows ensure one jaw opening can't be counted
        # twice. Keep short, merged and unmatched pulses in the denominator.
        left = start if not i else (groups[i-1][-1][0]+onset)/2
        right = until if i+1 == len(groups) else (tail+groups[i+1][0][0])/2
        rise = next((t for t in rises if left <= t < right), None)
        audio_peak = max(group, key=lambda p:p[1])[0]
        jaw_peak = max((f for f in frames if left <= f[0] < right and f[2] >= .5),
                       key=lambda f:f[1], default=None)
        result["pulses"].append(dict(atMs=delta(onset,start), widthMs=delta(tail,onset),
                    openMs=delta(rise,onset), visible=jaw_peak is not None,
                    peakMs=delta(jaw_peak[0],audio_peak) if jaw_peak else None))
    return result


def group_stats(rows):
    bursts = [p for r in rows for p in r["pulses"]]
    measures = {k:timing(r.get(k) for r in rows) for k in
        ("firstSignalMs","firstFrameVsSignalMs","openVsSignalMs","openVsFrameMs",
         "closeVsSilenceMs","correlationLagMs")}
    return dict(cues=len(rows), noSignal=sum(not r["pulses"] for r in rows),
        noOpening=sum(r.get("openVsSignalMs") is None for r in rows),
        noClose=sum(r.get("closeVsSilenceMs") is None for r in rows),
        carryIn=sum(r["carryIn"] for r in rows),
        weakCorrelation=sum((r.get("correlation") or 0)<.3 or abs(r.get("correlationLagMs") or 0)==120
                            for r in rows),
        pulses=len(bursts), missingPulseOpen=sum(p["openMs"] is None for p in bursts),
        noVisiblePulse=sum(not p["visible"] for p in bursts),
        pulseOpenMs=timing(p["openMs"] for p in bursts), pulsePeakMs=timing(p["peakMs"] for p in bursts),
        **measures)


def quiet_openings(levels, draws):
    """Inspect sustained silence, allowing 150 ms for normal jaw release."""
    index, quiet, unexpected = 0, 0, []
    last_sound = None
    for t,_,alpha in draws:
        while index < len(levels) and levels[index][0] <= t:
            if levels[index][1] >= LEVEL:
                last_sound = levels[index][0]
            index += 1
        if not index or t-levels[index-1][0] > 30:
            continue
        if last_sound is None or t-last_sound >= 150:
            quiet += 1
            if alpha >= .5:
                unexpected.append(t)
    return {"sampledDraws":quiet, "openDraws":len(unexpected), "firstMs":unexpected[:5]}


def analyze(audio, rig, voices):
    levels, draws = audio["levels"], rig["draws"]
    rows, errors, review = [], [], []
    for cue in rig["cues"]:
        marks = [e for e in audio["markers"] if e.get("id") == cue["id"]]
        expected = ["started", "ended"]
        if [m["event"] for m in marks] != expected or cue.get("status") != "ended":
            errors.append("incomplete cue "+cue["id"])
            continue
        rows.append(measure(cue, voices.get(cue["id"]), marks[0]["ms"], marks[1]["ms"], levels, draws))
    stats = {"quiet":quiet_openings(levels,draws), "byVoice":{}, "errors":errors, "review":review,
             "openAbsP95LimitMs":LIMIT_MS, "clock":"Web Audio post-gain vs WebGL submission",
             "baseLatencyMs":audio["baseLatencyMs"], "outputLatencyMs":audio["outputLatencyMs"]}
    for name, samples in (("analyserIntervalMs",levels),("renderIntervalMs",draws)):
        stats[name] = timing(delta(b[0],a[0]) for a,b in zip(samples,samples[1:]))
    if not stats["quiet"]["sampledDraws"] or stats["quiet"]["openDraws"]:
        review.append("check sustained silence")
    kind, group = "name", rows
    data = stats[kind] = group_stats(group)
    for voice in ("female_lively","male_host"):
        subset = [r for r in group if r["voice"]==voice]
        result = stats["byVoice"].setdefault(voice,{})[kind] = group_stats(subset)
        if result["cues"] != 10:
            errors.append(kind+" incomplete "+voice+" coverage")
    if len(group) != 20 or any(not r["samples"] or not r["draws"] or not r["received"] for r in group):
        errors.append(kind+" missing trace data")
    if data["noOpening"] or data["noClose"]:
        review.append(kind+" missing opening or closing")
    if data["openVsSignalMs"].get("absP95",0) > LIMIT_MS:
        review.append(kind+" first opening p95 above 80 ms")
    if data["pulseOpenMs"].get("absP95",0) > LIMIT_MS:
        review.append(kind+" pulse opening p95 above 80 ms")
    stats["status"] = "failed" if errors else "review" if review else "ok"
    return rows, stats


def exercise_names(show):
    for voice in ("female_lively", "male_host"):
        show.control("set-voice", voiceId=voice)
        show.present("A1")
        show.wait_playing("name", next_index=0)
        done = show.wait_mc(lambda d: not d["active"] and d["progress"]["completed"] == 10,
                            90, "ten complete names")
        assert not done["failed"] and done["progress"]["completedIndexes"] == list(range(10))
        show.clean_exit()


def run_lipsync(show):
    show.note("A11 comparing analyser, received frame and WebGL mouth opacity")
    rig = show.rig()
    rig.evaluate(PROBE)
    rig.wait_for_function("window.lipDrawCount()>=3")
    show.stage.evaluate(PROBE)
    try:
        show.stage.wait_for_timeout(500)
        exercise_names(show)
        show.stage.wait_for_timeout(350)
    finally:
        audio = show.stage.evaluate("window.endLipProbe()")
        image = rig.evaluate("window.endLipProbe()")
        voices = {e["cueId"]:e["voiceId"] for e in show.get_log()
                  if e.get("sse") and e.get("type") == "play"}
        trace = {"audio":audio, "studio":image, "voices":voices,
                 "columns":{"audio.levels":["epochMs","level"], "studio.cues.frames":["epochMs","level"],
                            "studio.draws":["epochMs","ParamMouthOpenY","openAlpha"]}}
        (show.out / "lipsync-trace.json").write_text(
            json.dumps(trace, separators=(",", ":"), allow_nan=False), encoding="utf-8")
        rows, stats = analyze(audio, image, voices)
        show.measurements["lipsync"] = stats
        (show.out / "lipsync.json").write_text(
            json.dumps({"summary": stats, "cues": rows}, indent=2, allow_nan=False), encoding="utf-8")
        kind = "name"
        data = stats[kind]
        show.note("A11 WebGL timing", kind=kind, first=data["openVsSignalMs"], pulse=data["pulseOpenMs"],
                  tail=data["closeVsSilenceMs"], corr=data["correlationLagMs"], missing=data["noOpening"])
        show.note("A11 software timing", status=stats["status"], quiet=stats["quiet"],
                  review=stats["review"], errors=stats["errors"])
    assert not stats["errors"], stats["errors"]
