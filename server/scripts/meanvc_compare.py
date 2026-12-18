"""Compare two local conversion engines with the SAME six synthetic Cantonese performances.

No event files, downloaded models, recordings, network or service configuration.
The small worker runs in the existing ONNX environment. It never writes speaker vectors.
"""
import argparse
import base64
import inspect
import io
import json
import math
import os
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace

if __package__:
    from . import whole_handoff as h
else:
    import whole_handoff as h

FORMAT = "onigiri-match-v1"
# The original *unconditioned* VoxCPM2 take for each timbre. Its matched WAV,
# independently pinned in whole_handoff.PINS, is what the audience hears.
ANCHORS = {
    "female_lively": ("congrats", "a246c771b8c07bb74e3b263d39fd5ba8536c11c50c70c94730d218c660f85eb4"),
    "male_host": ("countdown", "16ab8b937ee021be549d41711e3132de9403f54923437a98ae16b449475c5741")
}
ENGINES = ("llvc", "meanvc")


COMPARE_TIMEOUT = 600
DRIVE_REMOTE = 4


def _drive_type(root):
    if sys.platform != "win32":
        return None
    import ctypes
    from ctypes import wintypes
    get_drive_type = ctypes.WinDLL("kernel32", winmode=0x800).GetDriveTypeW
    get_drive_type.argtypes = [wintypes.LPCWSTR]
    get_drive_type.restype = wintypes.UINT
    return int(get_drive_type(root))


def local_physical(path):
    path = Path(path)
    h.check(not path.drive.startswith("\\\\") and not str(path).startswith(("//", "\\\\")),
            "UNC paths are not allowed")
    if path.drive:
        root = path.drive if path.drive.endswith(("\\", "/")) else path.drive + "\\"
        h.check(_drive_type(root) != DRIVE_REMOTE, "Network drive (DRIVE_REMOTE) is not allowed")
    for part in (*reversed(path.parents), path):
        h.check(not part.is_symlink() and not getattr(part, "is_junction", lambda: False)(),
                "Symlinks and junctions are not allowed")
    return h.physical(path)


def _validate_timeout(timeout):
    h.check(isinstance(timeout, int) and not isinstance(timeout, bool) and 1 <= timeout <= 86400,
            "Timeout must be an integer from 1 to 86400 seconds")


def destination(path):
    path = local_physical(path.absolute())
    h.check(path.parent == h.ART and re.fullmatch(r"voice-match-[a-zA-Z0-9_-]+", path.name)
            and not path.exists(), "請在 artifacts 內使用新的 voice-match-編號目錄。")
    return path


def anchors(rows):
    source = h.references(rows)
    h.check(source["distinct"], "兩把聲必須來自不同的原始演繹。")
    for voice, (scene, pinned) in ANCHORS.items():
        role = source["roles"][voice]
        h.check(role["shared"] and role["anchorScene"] == scene and role["roots"][scene] == pinned and
                rows[voice, scene]["sha256"] == h.PINS[voice, scene], "請核對六句全句演繹的參考聲線。")
    return {v: h.key_for(v, scene) for v, (scene, _) in ANCHORS.items()}


def order():
    for voice, scene in h.PINS:
        for source in h.ROLES:
            for engine in ENGINES:
                yield engine + "-" + h.key_for(voice, scene, source), engine, voice, scene, source


def meanvc_config(threads, provider="cpu", encoder_provider=None, encoder_threads=None):
    providers = {"cpu": "CPUExecutionProvider", "cuda": "CUDAExecutionProvider"}
    if encoder_provider is None:
        encoder_provider = "cpu"
    for value in (provider, encoder_provider):
        h.check(value in ("cpu", "cuda"), "Choose cpu or cuda provider")
    if encoder_threads is None:
        encoder_threads = (min(4, max(1, os.cpu_count() or 4))
                           if provider == "cuda" and encoder_provider == "cpu" else threads)
    for count in (threads, encoder_threads):
        h.check(isinstance(count, int) and not isinstance(count, bool) and 1 <= count <= 8,
                "Choose 1 to 8 threads")
    return dict(provider=provider, encoderProvider=encoder_provider, threads=threads,
                encoderThreads=encoder_threads, hybrid=encoder_provider != provider,
                expectedProviders=dict(encoder=providers[encoder_provider],
                                       flow=providers[provider], synth=providers[provider]))


def _validate_steps(steps):
    h.check(isinstance(steps, int) and not isinstance(steps, bool) and steps in (1, 2, 3),
            "Choose 1, 2 or 3 steps")


def _verify_providers(active, cfg):
    for role, expected in cfg["expectedProviders"].items():
        actual = active.get(role) if isinstance(active, dict) else None
        h.check(isinstance(actual, list) and actual[:1] == [expected],
                f"Unexpected {role} provider, expected {expected}")


def _load_meanvc_models(vc, folder, cfg):
    params = inspect.signature(vc.Models.__init__).parameters
    base = dict(threads=cfg["threads"], provider=cfg["provider"])
    enc = dict(encoder_provider=cfg["encoderProvider"], encoder_threads=cfg["encoderThreads"])
    if enc.keys() <= params.keys():
        models = vc.Models(folder, **base, **enc)
    elif not cfg["hybrid"] and cfg["encoderThreads"] == cfg["threads"]:
        models = vc.Models(folder, **base)
    else:
        sessions = dict(encoder=vc.session(folder, vc.ENCODER, cfg["encoderThreads"],
                                           provider=cfg["encoderProvider"]),
                        flow=vc.session(folder, vc.FLOW, **base),
                        synth=vc.session(folder, vc.SYNTH, **base))
        active = {role: list(session.get_providers()) for role, session in sessions.items()}
        models = SimpleNamespace(**base, **enc, **sessions, active_providers=active)
    _verify_providers(getattr(models, "active_providers", None), cfg)
    return models


def _stage_summary(values):
    return dict(meanMs=round(statistics.fmean(values), 3),
                p95Ms=round(sorted(values)[math.ceil(.95*len(values))-1], 3),
                maxMs=round(max(values), 3))


def budget(times, frame_ms):
    """Replay a serial converter with one new block per input period. No device time."""
    h.check(times and not isinstance(frame_ms, bool) and math.isfinite(frame_ms) and frame_ms > 0
            and all(not isinstance(v, bool) and math.isfinite(v) and v >= 0 for v in times),
            "缺少有效的逐段運算紀錄。")
    lag = maximum = 0.
    for ms in times:
        lag = max(0., lag + ms - frame_ms)
        maximum = max(maximum, lag)
    n = len(times)
    return dict(blockMs=frame_ms, frames=n, misses=sum(x > frame_ms for x in times),
                p50Ms=round(statistics.median(times), 3), **_stage_summary(times),
                finalLagMs=round(lag, 3), maxLagMs=round(maximum, 3),
                rtf=round(sum(times)/(frame_ms*n), 5))


def render(stream, signal, np, clock=time.perf_counter):
    # A new state for every phrase. Tail padding flushes the last syllable,
    # and never improves the real-time ratio of the measured speech blocks.
    n = stream.n
    frames = math.ceil(len(signal)/n)
    padded = np.pad(signal, (0, (frames + math.ceil(.32*h.RATE/n))*n-len(signal)))
    audio, costs = [], []
    stages = {"_features": "encoder", "_mel": "flow", "_wave": "vocoder"}
    durations = {}
    saved = {}
    missing = object()

    def timed(method, values):
        def measure(*args, **kwargs):
            start = clock()
            result = method(*args, **kwargs)
            if i < frames:
                values[i] += (clock() - start) * 1000
            return result
        return measure

    try:
        if all(callable(getattr(stream, key, None)) for key in stages):
            for key, role in stages.items():
                saved[key] = vars(stream).get(key, missing)
                durations[role] = [0.] * frames
                setattr(stream, key, timed(getattr(stream, key), durations[role]))
        for i, chunk in enumerate(padded.reshape(-1, n)):
            start = clock()
            wet = stream.convert(chunk)
            used = (clock()-start)*1000
            h.check(wet.shape == chunk.shape and np.isfinite(wet).all() and
                    (not np.any(chunk) or not np.allclose(wet, chunk, rtol=1e-5, atol=1e-9)),
                    "轉換結果無效或與輸入完全相同。")
            audio.append(wet.copy())
            if i < frames:
                costs.append(used)
    finally:
        for key, original in saved.items():
            if original is missing:
                delattr(stream, key)
            else:
                setattr(stream, key, original)
    timing = budget(costs, 1000*n/h.RATE)
    if durations:
        timing["stageMs"] = {role: _stage_summary(values) for role, values in durations.items()}
    return np.concatenate(audio), timing


def worker(threads, steps, provider="cpu", encoder_provider=None, encoder_threads=None):
    cfg = meanvc_config(threads, provider, encoder_provider, encoder_threads)
    _validate_steps(steps)
    import numpy as np
    if __package__:
        from . import live_voice as live, llvc_state, meanvc_engine as vc
    else:
        import meanvc_engine as vc
        import live_voice as live
        import llvc_state
    h.check(h.ROLES == vc.ROLES and vc.RATE == live.RATE == h.RATE and live.REFERENCE_BLOCK == h.BLOCK,
            "聲線或音訊設定不符。")
    # Private pipe from build(). Re-check the rehearsal manifest and the
    # dimensions of the samples after resampling in the parent process.
    local_physical(h.SOURCE)
    local_physical(h.SOURCE / "audio")
    rows, raw, manifest = h.sources()
    roots = anchors(rows)
    with np.load(io.BytesIO(sys.stdin.buffer.read()), allow_pickle=False) as data:
        signals = {name: data[name] for name in h.inputs_names()}
    for k, b in raw.items():
        v = signals[h.key_for(*k)]
        h.check(h.digest(b) == h.PINS[k] and v.dtype == np.float32 and
                v.shape == (rows[k]["durationMs"]*16,) and np.isfinite(v).all(), "來源未能核對。")

    folder = local_physical(vc.DEFAULT)
    speaker = vc.session(folder, vc.SPEAKER, 1, provider="cpu")
    targets = {v: vc.encode_reference(speaker, signals[key]) for v, key in roots.items()}
    converted, timing, vectors = {}, {}, {}

    def vector(samples):
        raw_vec = vc.encode_reference(speaker, samples).ravel().astype(np.float64)
        return raw_vec / np.linalg.norm(raw_vec)

    for name, signal in signals.items():
        vectors[name] = vector(signal)
    llvc = live.load_session(local_physical(live.REFERENCE_MODEL), live.REFERENCE_SHA, merge_state=True)
    uses_cuda = "cuda" in (provider, cfg["encoderProvider"])
    gpu_used = getattr(vc, "query_gpu_used_mb", None) if uses_cuda else None
    vram = getattr(vc, "query_vram_mb", None) if uses_cuda else None
    before = gpu_used() if gpu_used else None
    models = _load_meanvc_models(vc, folder, cfg)
    for engine in ENGINES:
        # Preheat on disposable states as the stage does. Never carry the last
        # speaker, timing or converted tail into another measured utterance.
        def create(role):
            return (live.Stream(llvc, live.PITCH[role], role) if engine == "llvc"
                    else vc.Voice(models, targets[role], steps))
        warm = create(h.ROLES[0])
        for _ in range(6):
            warm.convert(np.zeros(warm.n, np.float32))
        for name, kind, voice, scene, source in order():
            if kind != engine:
                continue
            signal = signals[h.key_for(source, scene)]
            converted[name], timing[name] = render(create(voice), signal, np)
            vectors[name] = vector(converted[name])
            print(name, timing[name]["rtf"], file=sys.stderr, flush=True)

    cosines = {name: {key: round(float(value @ vectors[key]), 5) for key in signals}
               for name, value in vectors.items()}
    measured = [timing[name] for name, engine, *_ in order() if engine == "meanvc"]
    h.check(bool(measured), "Missing MeanVC timings")
    settings = {key: value for key, value in cfg.items() if key != "expectedProviders"}
    settings.update(steps=steps, activeProviders=models.active_providers)
    summary = dict(**settings, clips=len(measured), gpuUsedBeforeMb=before,
                   gpuUsedAfterMb=gpu_used() if gpu_used else None,
                   vramMb=vram(baseline_used_mb=before) if vram else None,
                   maxRtf=max(t["rtf"] for t in measured),
                   maxP95Ms=max(t["p95Ms"] for t in measured),
                   totalMisses=sum(t["misses"] for t in measured),
                   maxLagMs=max(t["maxLagMs"] for t in measured))
    # Give each phrase equal weight, regardless of duration.
    if all("stageMs" in t for t in measured):
        summary["stageMeanMs"] = {
            role: round(statistics.fmean(t["stageMs"][role]["meanMs"] for t in measured), 3)
            for role in ("encoder", "flow", "vocoder")
        }
    meta = dict(manifest=manifest, **settings, meanvc=summary, anchors=roots,
                revision=vc.REVISION, llvcSha256=live.REFERENCE_SHA, mergedSha256=llvc_state.STATE_SHA,
                speakerSha256=vc.PINS[vc.SPEAKER][1], timings=timing, cosines=cosines)
    out = io.BytesIO()
    np.savez(out, metadata=json.dumps(meta, allow_nan=False), **converted)
    sys.stdout.buffer.write(out.getvalue())


def compare(signals, threads, steps, *, provider="cpu", encoder_provider=None,
            encoder_threads=None, timeout=COMPARE_TIMEOUT):
    _validate_timeout(timeout)
    _validate_steps(steps)
    cfg = meanvc_config(threads, provider, encoder_provider, encoder_threads)
    args = dict(threads=threads, steps=steps, provider=provider,
                encoder_provider=cfg["encoderProvider"], encoder_threads=cfg["encoderThreads"])
    buf = io.BytesIO()
    h.np.savez(buf, **signals)
    command = [str(local_physical(h.PYTHON)), "-B", "-X", "utf8", "-c",
               "import json, sys, meanvc_compare as c; c.worker(**json.loads(sys.argv[1]))",
               json.dumps(args)]
    data = subprocess.run(command, cwd=Path(__file__).parent, input=buf.getvalue(),
                          stdout=subprocess.PIPE, timeout=timeout, check=True)
    h.check(bool(data.stdout), "Empty comparison worker response")
    with h.np.load(io.BytesIO(data.stdout), allow_pickle=False) as store:
        meta = json.loads(str(store["metadata"]))
        waves = {name: store[name] for name, *_ in order()}
    h.check(set(meta["timings"]) == set(waves), "轉換量度不完整。")
    for key in ("provider", "encoderProvider", "encoderThreads", "hybrid"):
        h.check(type(meta.get(key)) is type(cfg[key]) and meta[key] == cfg[key],
                f"Worker configuration mismatch for {key}")
    _verify_providers(meta.get("activeProviders"), cfg)
    return meta, waves


def matched(signals, wet, meta):
    np = h.np
    meter = h.mix.pyln.Meter(h.RATE)
    audio, clips = {}, {}
    labels = [(h.key_for(*k), "direct", *k, None) for k in h.PINS] + list(order())
    waves = {**signals, **wet}
    h.check(len(labels) == len(waves) == 30, "必須齊備六句直出及兩組各十二句轉換。")
    for name, engine, voice, scene, source in labels:
        signal = waves[name]
        h.check(signal.ndim == 1 and np.isfinite(signal).all() and 0 < np.max(np.abs(signal)) <= 1,
                "無聲或輸出不在有效範圍。")
        lufs = float(meter.integrated_loudness(signal.astype(float)))
        h.check(math.isfinite(lufs), "無法量度響度。")
        _, onset = h.pitch_and_onset(signal)
        delta = None
        if source:
            ref = clips[h.key_for(source, scene)]["onsetMs"]
            delta = None if ref is None or onset is None else onset-ref
        clips[name] = dict(engine=engine, target=voice, scene=scene, source=source,
                           similarity=h.cosine_stats(name, voice, scene, meta["cosines"]),
                           seconds=round(len(signal)/h.RATE, 5), onsetMs=onset, onsetDeltaMs=delta,
                           lufs=round(lufs, 4), estimatedTruePeakDb=round(float(h.mix.true_peak(signal)), 4))
    target = round(h.level_target(clips.values()), 4)
    for name, clip in clips.items():
        signal = waves[name].astype(float) * 10**((target-clip["lufs"])/20)
        buffer = io.BytesIO()
        h.mix.sf.write(buffer, signal, h.RATE, format="WAV", subtype="PCM_16")
        blob = buffer.getvalue()
        samples, rate = h.mix.sf.read(io.BytesIO(blob))
        level = meter.integrated_loudness(samples)
        peak = h.mix.true_peak(samples)
        h.check(rate == h.RATE and abs(level-target) < .1 and peak <= -1.4, "配平後響度或峰值不符。")
        # Fixed envelope for a legible waveform even on a narrow screen.
        peaks = [float(np.max(np.abs(p))) for p in np.array_split(samples, 84)]
        peak_max = max(peaks)
        h.check(peak_max > 0, "Silent waveform")
        clip.update(sha256=h.digest(blob), matchedLufs=round(level, 3), peakDb=round(float(peak), 3),
                    waveform=[max(2, round(98*math.sqrt(v/peak_max))) for v in peaks])
        audio[name] = blob
    return clips, audio, target


def page(report, audio):
    markup = local_physical(Path(__file__).absolute().with_suffix(".html")).read_text(encoding="utf-8")
    h.check(markup.count("__MATCH_DATA__") == 1, "試音模板中的資料標記有誤。")
    data = dict(report=report, audio={name:base64.b64encode(b).decode() for name,b in audio.items()})
    return markup.replace("__MATCH_DATA__", json.dumps(data, ensure_ascii=False, allow_nan=False).replace("<", "\\u003c"))


def _write_synced(path, data):
    with path.open("xb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def build(out, threads, steps, *, provider="cpu", encoder_provider=None,
            encoder_threads=None, timeout=COMPARE_TIMEOUT):
    _validate_timeout(timeout)
    _validate_steps(steps)
    meanvc_config(threads, provider, encoder_provider, encoder_threads)
    out = destination(out)
    h.check(out.parent.is_dir(), "Missing output directory")
    local_physical(h.SOURCE)
    local_physical(h.SOURCE / "audio")
    rows, raw, manifest = h.sources()
    anchor_names = anchors(rows)
    h.audio_tools()
    signals = {k:h.worklet_input(x) for k,x in h.prepare(raw, rows).items()}
    meta, wet = compare(signals, threads, steps, provider=provider, encoder_provider=encoder_provider,
                        encoder_threads=encoder_threads, timeout=timeout)
    h.check(meta["manifest"] == manifest and meta["anchors"] == anchor_names, "試音途中參考聲線已更改。")
    clips, audio, target = matched(signals, wet, meta)
    report = dict(format=FORMAT, source=h.VERSION, synthetic=True, lines=h.LINES, rate=h.RATE,
                  targetLufs=target, clips=clips, **{k:v for k,v in meta.items() if k != "cosines"})
    html = page(report, audio)
    staging = Path(tempfile.mkdtemp(prefix=f".{out.name}.tmp-", dir=out.parent))
    try:
        (staging/"audio").mkdir()
        for name, blob in audio.items():
            _write_synced(staging/"audio"/(name+".wav"), blob)
        metrics = json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2)
        _write_synced(staging/"metrics.json", (metrics + "\n").encode("utf-8"))
        _write_synced(staging/"index.html", html.encode("utf-8"))
        if out.exists():
            raise FileExistsError(out)
        os.rename(staging, out)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    print(f"已配平 {len(clips)} 段至 {target:.2f} LUFS · {out/'index.html'}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--steps", type=int, choices=(1, 2, 3), default=1)
    parser.add_argument("--threads", type=int, choices=range(1, 9), default=3)
    parser.add_argument("--provider", choices=("cpu", "cuda"), default="cpu")
    parser.add_argument("--encoder-provider", choices=("cpu", "cuda"))
    parser.add_argument("--encoder-threads", type=int, choices=range(1, 9))
    parser.add_argument("--timeout", type=int, default=COMPARE_TIMEOUT)
    args = parser.parse_args()
    try:
        build(**vars(args))
    except (ValueError, TypeError, OSError, KeyError, ImportError, RuntimeError,
            subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
        parser.exit(1, f"{parser.prog}: {exc}\n")
