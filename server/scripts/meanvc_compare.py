"""Compare two local conversion engines with the SAME six synthetic Cantonese performances.

No event files, downloaded models, recordings, network or service configuration.
The small worker runs in the existing ONNX environment. It never writes speaker vectors.
"""
import argparse
import base64
import io
import json
import math
from pathlib import Path
import re
import subprocess
import sys
import time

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


def destination(path):
    path = h.physical(path.absolute())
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


def budget(times, frame_ms):
    """Replay a serial converter with one new block per input period. No device time."""
    h.check(times and math.isfinite(frame_ms) and frame_ms > 0 and all(math.isfinite(v) and v >= 0 for v in times),
            "缺少有效的逐段運算紀錄。")
    lag = maximum = 0.
    for ms in times:
        lag = max(0., lag + ms - frame_ms)
        maximum = max(maximum, lag)
    n = len(times)
    return dict(blockMs=frame_ms, frames=n, misses=sum(x > frame_ms for x in times),
                p95Ms=round(sorted(times)[math.ceil(.95*n)-1], 3), maxMs=round(max(times), 3),
                finalLagMs=round(lag, 3), maxLagMs=round(maximum, 3),
                rtf=round(sum(times)/(frame_ms*n), 5))


def render(stream, signal, np, clock=time.perf_counter):
    # A new state for every phrase. Tail padding flushes the last syllable,
    # and never improves the real-time ratio of the measured speech blocks.
    n = stream.n
    frames = math.ceil(len(signal)/n)
    padded = np.pad(signal, (0, (frames + math.ceil(.32*h.RATE/n))*n-len(signal)))
    audio, costs = [], []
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
    return np.concatenate(audio), budget(costs, 1000*n/h.RATE)


def worker(threads, steps):
    import numpy as np
    import meanvc_engine as vc
    import live_voice as live
    import llvc_state
    h.check(threads in range(1, 5) and steps in (1, 2, 3) and
            h.ROLES == vc.ROLES and vc.RATE == live.RATE == h.RATE and live.REFERENCE_BLOCK == h.BLOCK,
            "聲線或音訊設定不符。")
    # Private pipe from build(). Re-check the rehearsal manifest and the
    # dimensions of the samples after resampling in the parent process.
    rows, raw, manifest = h.sources()
    roots = anchors(rows)
    with np.load(io.BytesIO(sys.stdin.buffer.read()), allow_pickle=False) as data:
        signals = {name: data[name] for name in h.inputs_names()}
    for k, b in raw.items():
        v = signals[h.key_for(*k)]
        h.check(h.digest(b) == h.PINS[k] and v.dtype == np.float32 and
                v.shape == (rows[k]["durationMs"]*16,) and np.isfinite(v).all(), "來源未能核對。")

    speaker = vc.session(h.physical(vc.DEFAULT), vc.SPEAKER, 1)
    targets = {v: vc.encode_reference(speaker, signals[key]) for v, key in roots.items()}
    converted, timing, vectors = {}, {}, {}

    def vector(samples):
        raw_vec = vc.encode_reference(speaker, samples).ravel().astype(np.float64)
        return raw_vec / np.linalg.norm(raw_vec)

    for name, signal in signals.items():
        vectors[name] = vector(signal)
    llvc = live.load_session(h.physical(live.REFERENCE_MODEL), live.REFERENCE_SHA, merge_state=True)
    models = vc.Models(h.physical(vc.DEFAULT), threads)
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
    meta = dict(manifest=manifest, threads=threads, steps=steps, anchors=roots,
                revision=vc.REVISION, llvcSha256=live.REFERENCE_SHA, mergedSha256=llvc_state.STATE_SHA,
                speakerSha256=vc.PINS[vc.SPEAKER][1], timings=timing, cosines=cosines)
    out = io.BytesIO()
    np.savez(out, metadata=json.dumps(meta, allow_nan=False), **converted)
    sys.stdout.buffer.write(out.getvalue())


def compare(signals, threads, steps):
    buf = io.BytesIO()
    h.np.savez(buf, **signals)
    command = [str(h.physical(h.PYTHON)), "-B", "-X", "utf8", "-c",
               f"import meanvc_compare as c; c.worker({int(threads)}, {int(steps)})"]
    data = subprocess.run(command, cwd=Path(__file__).parent, input=buf.getvalue(),
                          stdout=subprocess.PIPE, check=True)
    with h.np.load(io.BytesIO(data.stdout), allow_pickle=False) as store:
        meta = json.loads(str(store["metadata"]))
        waves = {name: store[name] for name, *_ in order()}
    h.check(set(meta["timings"]) == set(waves), "轉換量度不完整。")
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
        clip.update(sha256=h.digest(blob), matchedLufs=round(level, 3), peakDb=round(float(peak), 3),
                    waveform=[max(2, round(98*math.sqrt(v/max(peaks)))) for v in peaks])
        audio[name] = blob
    return clips, audio, target


def page(report, audio):
    markup = Path(__file__).with_suffix(".html").read_text(encoding="utf-8")
    h.check(markup.count("__MATCH_DATA__") == 1, "試音模板中的資料標記有誤。")
    data = dict(report=report, audio={name:base64.b64encode(b).decode() for name,b in audio.items()})
    return markup.replace("__MATCH_DATA__", json.dumps(data, ensure_ascii=False, allow_nan=False).replace("<", "\\u003c"))


def build(out, threads, steps):
    out = destination(out)
    rows, raw, manifest = h.sources()
    anchor_names = anchors(rows)
    h.audio_tools()
    signals = {k:h.worklet_input(x) for k,x in h.prepare(raw, rows).items()}
    meta, wet = compare(signals, threads, steps)
    h.check(meta["manifest"] == manifest and meta["anchors"] == anchor_names, "試音途中參考聲線已更改。")
    clips, audio, target = matched(signals, wet, meta)
    report = dict(format=FORMAT, source=h.VERSION, synthetic=True, lines=h.LINES, rate=h.RATE,
                  targetLufs=target, clips=clips, **{k:v for k,v in meta.items() if k != "cosines"})
    html = page(report, audio)
    out.mkdir()
    (out/"audio").mkdir()
    for name, blob in audio.items():
        with (out/"audio"/(name+".wav")).open("xb") as f:
            f.write(blob)
    with (out/"metrics.json").open("x", encoding="utf8") as f:
        json.dump(report, f, ensure_ascii=False, allow_nan=False, indent=2)
    with (out/"index.html").open("x", encoding="utf8") as f:
        f.write(html)
    print(f"已配平 {len(clips)} 段至 {target:.2f} LUFS · {out/'index.html'}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--steps", type=int, choices=(1, 2, 3), default=1)
    parser.add_argument("--threads", type=int, choices=range(1,5), default=3)
    args = parser.parse_args()
    build(args.out, args.threads, args.steps)
