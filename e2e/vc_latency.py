"""A07 software timing. Scheduled virtual mic to the post-gain analyser.

Use --suite latency --mic-wav with a locally supplied synthetic mono WAV.
The virtual input feeds the real conversion path. No acoustic device latency
is included in the measured interval. The 150 ms figure is a review prompt.
"""
import base64
import hashlib
import json
from pathlib import Path
import time

from stage_cases import dist

PROBE = Path(__file__).with_name("vc_latency_probe.js").read_text(encoding="utf-8")
WARMUP = 2
COUNT = 24
THRESHOLD = .005
LIMIT = 150
VOICES = ("female_lively","male_host")


def measure(markers, samples, threshold=THRESHOLD):
    """Match each attack to its whole slot, including slow responses.

    Require 100 ms of quiet before a marker and confirm two or more high
    readings over at least 5 ms. Time the first crossing, not confirmation.
    """
    rows = []
    for i, start in enumerate(markers):
        stop = markers[i+1] if i+1<len(markers) else float("inf")
        baseline = [s for s in samples if start-100 <= s[0] < start]
        slot = [s for s in samples if start <= s[0] < stop]
        row = {"index":i+1, "inputMs":start, "peak":max((v for _,v in slot), default=None),
               "prePeak":max((v for _,v in baseline), default=None)}
        rows.append(row)
        if not baseline or start-baseline[0][0] < 70 or start-baseline[-1][0] > 30:
            row["missing"] = "incomplete baseline"
            continue
        if row["prePeak"] >= threshold:
            row["missing"] = "baseline not quiet"
            continue
        previous = baseline[-1][0]
        attack = None
        for t, rms in slot:
            if rms >= threshold:
                if attack is None:
                    attack, gap = t, t-previous
                elif t-attack >= 5:
                    row.update(outputMs=attack, latencyMs=round(attack-start, 3),
                               samplingGapMs=round(gap, 3))
                    break
            else:
                attack = None
            previous = t
        else:
            row["missing"] = "no sustained output"
    return rows


def analyze(trace):
    rows = measure(trace["markers"], trace["samples"])
    steady = rows[WARMUP:]
    times = [r["latencyMs"] for r in steady if "latencyMs" in r]
    all_times = [r["latencyMs"] for r in rows if "latencyMs" in r]
    samples = trace["samples"]
    health = trace["health"]
    routes = trace["routes"]
    errors, review = [], []
    glitches = max((st["glitches"] for st in health if st.get("glitches") is not None), default=None)
    stage_latency = [st["audioLatencyMs"] for st in health if st.get("audioLatencyMs") is not None]
    result = dict(scheduled=len(rows), warmup=WARMUP, steadyExpected=COUNT, missing=COUNT-len(times),
                  missingIncludingWarmup=COUNT+WARMUP-len(all_times), steadyMs=dist(times),
                  includingWarmupMs=dist(all_times), firstMs=rows[0].get("latencyMs") if rows else None,
                  takeoverToPrimeMs=trace["primeMs"], glitches=glitches,
                  baseLatencyMs=trace["baseLatencyMs"], outputLatencyMs=trace["outputLatencyMs"],
                  browserEstimatedOutputMs=dist(stage_latency),
                  sampleIntervalMs=dist([b[0]-a[0] for a,b in zip(samples,samples[1:])]),
                  onsetSamplingGapMs=dist([r["samplingGapMs"] for r in rows if "samplingGapMs" in r]),
                  errors=errors, review=review, observations=rows)
    if len(times)<20 or len(rows)!=COUNT+WARMUP:
        errors.append("fewer than 20 clear steady attacks or incomplete schedule")
    if not trace["ended"] or trace["state"]!="running" or not health or not all(
            h["live"]=="on" and h["connected"] and h["audioReady"] for h in health):
        errors.append("conversion or audio clock stopped")
    if len(routes)!=1 or routes[0]!={"active":False,"workletInputs":1,"limiterInputs":1}:
        errors.append("virtual microphone route not exclusive or not released")
    if result["missingIncludingWarmup"]:
        review.append("missing or ambiguous onset")
    if glitches is None or glitches:
        review.append("converter buffer metrics unavailable or interruptions reported")
    if any(result[k].get("p95",0)>LIMIT for k in ("steadyMs","includingWarmupMs")):
        review.append("software path p95 above 150 ms")
    if result["onsetSamplingGapMs"].get("max",0)>30:
        review.append("sparse analyser readings near an onset")
    result["status"] = "failed" if errors else "review" if review else "ok"
    return result


def trial(show, voice):
    state = show.control("set-voice", voiceId=voice)
    assert state["avatar"]["voiceId"]==voice
    assert show.stage.evaluate("window.virtualMic.installed()")
    before = show.stage.evaluate("window.virtualMic.routes().length")
    since = len(show.get_log())
    health = []
    try:
        show.control("takeover")
        show.wait_mc(lambda d:d["live"]=="on", 12, "converted virtual mic")
        events = show.get_log()[since:]
        opened = next(e for e in events if e.get("type")=="live-start")
        primed = next(e for e in events if e.get("event")=="live-started" and e["cueId"]==opened["cueId"])
        assert opened["voiceId"]==voice
        duration = show.stage.evaluate("window.virtualMic.start()")
        deadline = time.perf_counter()+duration/1000+5
        while True:
            show.stage.wait_for_timeout(800)
            director = show.api()["director"]
            st = director["stage"]
            health.append(dict(live=director["live"], connected=st["connected"], audioReady=st["audioReady"],
                               audioLatencyMs=st.get("audioLatencyMs"), glitches=st.get("glitches"),
                               vcMs=st.get("vcMs"), vcPeakMs=st.get("vcPeakMs"), warning=st.get("warning")))
            if director["live"]!="on" or time.perf_counter()>deadline or show.stage.evaluate("window.virtualMic.ended()"):
                break
    finally:
        trace = show.stage.evaluate("window.virtualMic.finish()")
        if show.api()["director"]["live"]!="off":
            show.control("return")
        show.wait_idle()
    trace.update(voice=voice, primeMs=primed["ms"]-opened["ms"], health=health,
                 routes=show.stage.evaluate("window.virtualMic.routes()")[before:])
    (show.out / ("latency-"+voice+".json")).write_text(
        json.dumps(trace, separators=(",", ":"), allow_nan=False), encoding="utf-8")
    return analyze(trace)


def run_latency(show):
    path = show.args.mic_wav
    if not path or not path.is_file():
        raise ValueError("--mic-wav must be a local synthetic mono test WAV")
    wav = path.read_bytes()
    if wav[:4]!=b"RIFF" or wav[8:12]!=b"WAVE":
        raise ValueError("Expected a test WAV")
    show.note("A07 virtual microphone, one converted route, post-gain RMS")
    assert not show.get_log("media")
    config = show.stage.evaluate(PROBE, dict(wav=base64.b64encode(wav).decode("ascii"),
                                            count=COUNT, warmup=WARMUP, threshold=THRESHOLD))
    assert show.stage.evaluate("window.virtualMic.installed()")
    show.fake_mic()
    voices = {}
    results = show.measurements["latency"] = dict(
        sourceSha256=hashlib.sha256(wav).hexdigest(), config=config, voices=voices,
        softwareOnly=True, reviewP95Ms=LIMIT, clock="48 kHz AudioContext",
        endpoints="scheduled virtual microphone RMS onset to converted post-gain analyser RMS onset",
        traceColumns=["contextTimeMs","rms"])
    for voice in VOICES:
        show.note("A07 scheduling test syllables", voice=voice, steady=COUNT, warmup=WARMUP)
        try:
            result = trial(show,voice)
        except Exception as exc:
            result = {"status":"failed","errors":[type(exc).__name__+": "+str(exc)[:600]]}
        voices[voice] = result
        show.note("A07 virtual mic timing",voice=voice, status=result["status"],
                  steady=result.get("steadyMs"), all=result.get("includingWarmupMs"),
                  missing=result.get("missing"), outputEstimate=result.get("browserEstimatedOutputMs"),
                  review=result.get("review"), errors=result["errors"])
        (show.out / "latency.json").write_text(
            json.dumps(results, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
    assert show.get_log("media")==["virtual-mic"]*3, show.get_log("media")
    assert not show.get_log("media",show.preview) and not show.get_log("levels",show.preview)
    failed = {name:data["errors"] for name,data in voices.items() if data["errors"]}
    if failed:
        raise AssertionError(failed)
