"""Offline, synthetic-only LLVC fricative diagnostic. No input path or audio export.

    python -B -X utf8 server/scripts/timbre_probe.py --out artifacts/timbre-probe-01.json

Add --holdout for the four pinned demo-whole-v2 photo and redraw takes.
Use the same two local environments as whole_handoff.py. The on-stage stream
runs with its actual defaults. A fixed-crossover comparison is computed only
in memory from the same two *neural* branches. It is not a proposed preset.
"""

import argparse
import io
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

if __package__:
    from . import whole_handoff as h
else:
    import whole_handoff as h


HOP = 104
WINDOW = 640
ACTIVE_DB = -42
# The analysis window has 20 ms on either side. An STFT frame reaches
# another 6.5 ms each way, so include centres up to 4 hops away.
RADIUS = (WINDOW // 2 + HOP - 1) // HOP
EXTRA = {
    ("female_lively", "claim_remind"): ("8e57f9c28a4479fd78a13ac0c562062c7efbdba1a7d63279f34fad8107cd0d22", 5440),
    ("male_host", "claim_remind"): ("833379f8744660ef469dd95dd8a0eec9e8bb114de72571c359ea0c244a1676cd", 4640),
    ("female_lively", "void_redraw"): ("c1fbc690ffe3f9b004882313e5b8da200da3bdec26b7a4d1b43e1bcdd234238e", 6400),
    ("male_host", "void_redraw"): ("157ec3d2031eca1b23fe6dbd7453ca8759143fc5aba208bdb14fcafe242182fe", 6880),
}


WORKER_TIMEOUT = 180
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


def inputs(holdout):
    return [*h.PINS, *(EXTRA if holdout else ())]


def sources(holdout):
    local_physical(h.SOURCE)
    local_physical(h.SOURCE / "audio")
    rows, raw, manifest = h.sources()
    if holdout:
        for key, (sha, ms) in EXTRA.items():
            body = h.bounded(local_physical(h.ART/"demo-whole-v2/audio"/(sha+".wav")), 1024*1024)
            h.check(h.digest(body) == sha, "保留組合成 WAV 內容不符。")
            rows[key] = dict(sha256=sha, durationMs=ms)
            raw[key] = body
    return rows, raw, manifest


def output_path(path):
    path = path.absolute()
    h.check(path.parent == h.ART and re.fullmatch(r"timbre-probe-[A-Za-z0-9_-]{1,64}\.json", path.name),
            "請用 artifacts/timbre-probe-新編號.json。")
    local_physical(path)
    h.check(not path.exists(), "報告已存在，請改用新編號。")
    return path


class Observe:
    """Pass through the real processor. Only its two neural inputs are retained."""

    def __init__(self, processor):
        self.processor = processor
        self.frames = []

    def process(self, neural, shifted):
        self.frames.append((neural.copy(), shifted.copy()))
        return self.processor.process(neural, shifted)


def compare_mix(np, observed, actual):
    """Replay the blockwise overlap as a single track and verify against Stream.convert.

    The control removes just the broadening of the crossover toward the
    low band. High-band consonants, formant correction, EQ, gate, overlap,
    state history and clipping otherwise stay the same.
    """
    t = observed.processor
    h.check(t.hop == HOP and t.sibilants == 29, "分頻或視窗已變，請重新核對診斷。")
    neural, shifted = (np.concatenate(v) for v in zip(*observed.frames))
    delayed = np.pad(neural, (len(t.delay), 0))[:len(neural)]
    branch = np.pad(np.stack((delayed, shifted)), ((0, 0), (HOP, 0)))
    windows = np.lib.stride_tricks.sliding_window_view(branch, 2*HOP, axis=1)[:, ::HOP] * t.window
    spectra = np.fft.rfft(windows)
    amp = np.abs(spectra)
    ceps = np.fft.irfft(np.log(np.maximum(amp, 1e-5)))
    original, lowered = np.fft.rfft(ceps * t.lifter).real
    desired = original[:, t.lo] * (1 - t.blend) + original[:, t.hi] * t.blend
    correction = np.exp(np.clip(desired - lowered, -1.7, 1.7) * t.strength)
    power = np.square(amp[0])
    fraction = power[:, t.sibilants:].sum(1) / (power.sum(1) + 1e-10)
    weight = np.clip((np.sqrt(fraction) - .25) / .35, 0, 1)
    rms = np.sqrt(2 * np.mean(np.square(windows[0]), axis=1))
    gate = np.clip((rms - .00012) / .0005, 0, 1)

    def render(control):
        angle = (t.crossover if control else np.maximum(t.crossover, weight[:, None])) * (np.pi * .5)
        spectrum = spectra[1] * correction * np.cos(angle) + spectra[0] * np.sin(angle)
        frames = np.fft.irfft(spectrum * t.eq) * t.window * gate[:, None]
        ready = frames[:, :HOP].copy()
        ready[1:] += frames[:-1, HOP:]
        return np.clip(ready.ravel(), -.97, .97).astype("<f4")

    error = float(np.max(np.abs(render(False) - actual)))
    h.check(error <= 5e-6, "混音重建與實際輸出有差異，停止分析。")
    # STFT frame k is centred at k*HOP in the delayed neural stream.
    # Its centre appears one hop later in each overlap-add output.
    return delayed, render(True)[HOP:], fraction, weight, rms, error


def pitch(np, samples, count):
    """Centred, normalised difference pitch estimate. Zero means unreliable.

    Use the first local minimum below .2 in 70–500 Hz. The overlapping
    sample pairs for every lag have the same temporal centre, including
    at low pitches. Normalise for the smaller overlap at larger lags.
    """
    lag = np.arange(1, 231)
    padded = np.pad(samples, (WINDOW//2, WINDOW//2))
    windows = np.lib.stride_tricks.sliding_window_view(padded, WINDOW)[::HOP][:count]
    h.check(len(windows) == count, "基頻視窗不足。")
    result = np.zeros(count)
    for start in range(0, count, 128):
        x = windows[start:start+128].astype(np.float64)
        x -= x.mean(axis=1, keepdims=True)
        # 1024 >= 640 + 230. No wraparound at any of the measured lags.
        ac = np.fft.irfft(np.abs(np.fft.rfft(x, 1024))**2)[:, lag]
        energy = np.pad(np.cumsum(x*x, axis=1), ((0, 0), (1, 0)))
        diff = np.maximum(0, energy[:, WINDOW-lag] + energy[:, -1:] - energy[:, lag] - 2*ac)
        diff /= WINDOW - lag
        cmnd = diff * lag / np.maximum(np.cumsum(diff, axis=1), 1e-15)
        mid = cmnd[:, 1:-1]
        valid = (mid < .2) & (mid <= cmnd[:, :-2]) & (mid < cmnd[:, 2:]) & (lag[1:-1] >= 32)
        valid &= np.mean(x*x, axis=1, keepdims=True) > 10**(ACTIVE_DB/10)
        rows = np.flatnonzero(valid.any(axis=1))
        if not len(rows):
            continue
        j = np.argmax(valid[rows], axis=1) + 1
        left, centre, right = (cmnd[rows, j+k] for k in (-1, 0, 1))
        fine = .5 * (left-right) / np.maximum(left+right-2*centre, 1e-12)
        result[start+rows] = h.RATE / (j + 1 + fine)
    return result


def pct(n, total):
    return round(100*int(n)/int(total), 3) if total else None


def describe(np, frame, pair):
    """Aggregate masks by counts. Never form transitions between utterances."""
    def frequencies(mask):
        n = int(mask.sum())
        start = int((mask & frame["trigger"]).sum())
        full = int((mask & frame["full"]).sum())
        values = frame["high"][mask]
        levels = [round(float(x)*100, 3) for x in np.percentile(values, [50, 95, 100])] if n else [None]*3
        return dict(frames=n, highPowerPct=dict(zip(("p50", "p95", "max"), levels)),
                    triggered=start, triggeredPct=pct(start, n), full=full, fullPct=pct(full, n))

    def transitions(mask):
        valid = mask & pair["both"]
        total = int(valid.sum())
        def count(key):
            return int((valid & pair[key]).sum())
        return dict(voicedPairs=int(mask.sum()), bothMeasured=total,
                    actualJumps=count("actual"), controlJumps=count("control"),
                    actualOctaves=count("actualOctave"), controlOctaves=count("controlOctave"),
                    actualExcess=count("excess"), controlExcess=count("reverse"),
                    excessPct=pct(count("excess"), total))

    voiced = frame["voiced"]
    measurable = voiced & frame["trigger"] & frame["both"]
    affected = int((measurable & (np.abs(frame["difference"]) >= 1)).sum())
    return dict(energy={
        "voiced": frequencies(voiced),
        "activeUnvoiced": frequencies(frame["active"] & ~voiced),
        "quiet": frequencies(~frame["active"]),
    }, triggeredVoiced=dict(
        bothMeasured=int(measurable.sum()), differenceAtLeast1St=affected,
        differencePct=pct(affected, measurable.sum()),
        actualF0Missing=int((voiced & frame["trigger"] & ~frame["actualOk"]).sum()),
        controlF0Missing=int((voiced & frame["trigger"] & ~frame["controlOk"]).sum()),
    ), jumps={
        "nearTrigger": transitions(pair["voiced"] & pair["near"]),
        "away": transitions(pair["voiced"] & ~pair["near"]),
    })


def measures(np, fraction, weight, rms, neural, actual, control):
    active = rms > 10**(ACTIVE_DB/20)
    voiced = active & (neural > 0)
    trigger = weight > 0
    # Do not label nearby vowels as exposed solely due to inaudible noise.
    near = np.convolve(np.pad((active & trigger).astype(int), RADIUS),
                       np.ones(2*RADIUS+1, int), "valid") > 0
    actual_ok, control_ok = actual > 0, control > 0
    # Missing pitches are masked out below. They never count as zero Hz.
    def st(x):
        return 12 * np.log2(np.maximum(x, 1))
    a, b = st(actual), st(control)
    frame = dict(high=fraction, active=active, voiced=voiced, trigger=trigger, full=weight >= 1,
                 actualOk=actual_ok, controlOk=control_ok, both=actual_ok & control_ok, difference=a-b)
    da, db, dn = (np.abs(np.diff(v)) for v in (a, b, st(neural)))
    pair = dict(voiced=voiced[:-1] & voiced[1:], near=near[:-1] | near[1:],
                both=frame["both"][:-1] & frame["both"][1:],
                actual=da >= 6, control=db >= 6,
                actualOctave=(da >= 10) & (da <= 14), controlOctave=(db >= 10) & (db <= 14),
                excess=(da >= 6) & (db <= 2) & (dn <= 2),
                reverse=(db >= 6) & (da <= 2) & (dn <= 2))
    return frame, pair


def join(np, records):
    h.check(bool(records), "No records to join")
    return tuple({k: np.concatenate([r[index][k] for r in records]) for k in records[0][index]}
                 for index in (0, 1))


def analyse(np, stream, signal):
    h.check(stream.n == h.BLOCK, "必須用預設 416 點區塊。")
    watch = Observe(stream.timbre)
    stream.timbre = watch
    padded = np.pad(signal, (0, (-len(signal)) % 832 + 832))
    actual = np.concatenate([stream.convert(block) for block in padded.reshape(-1, h.BLOCK)])
    neural, fixed, high, weight, rms, error = compare_mix(np, watch, actual)
    # Exclude tail padding from denominators. Retain it for centred F0 windows.
    n = math.ceil(len(signal)/HOP)
    record = measures(np, high[:n], weight[:n], rms[:n],
                      *(pitch(np, track, n) for track in (neural, actual[HOP:], fixed)))
    return record, error


def worker(holdout):
    """Private pipe with only the resampled, pinned inputs, no file arguments."""
    import numpy as np
    if __package__:
        from . import live_voice as live, llvc_state
    else:
        import live_voice as live
        import llvc_state

    h.check(live.RATE == h.RATE and live.REFERENCE_BLOCK == h.BLOCK, "LLVC 設定已改動。")
    session = live.load_session(local_physical(live.REFERENCE_MODEL), live.REFERENCE_SHA, merge_state=True)
    reports, groups = [], {}
    with np.load(io.BytesIO(sys.stdin.buffer.read()), allow_pickle=False) as signals:
        h.check(set(signals.files) == {h.key_for(*key) for key in inputs(holdout)}, "指定試音未齊。")
        for source, scene in inputs(holdout):
            subset = "holdout" if (source, scene) in EXTRA else "core"
            signal = signals[h.key_for(source, scene)]
            h.check(signal.ndim == 1 and signal.dtype == np.float32 and np.isfinite(signal).all()
                    and 2*h.RATE <= len(signal) <= 10*h.RATE, "合成訊號不符。")
            for target in h.ROLES:
                stream = live.Stream(session, live.PITCH[target], target)
                record, error = analyse(np, stream, signal)
                groups.setdefault((subset, source, target), []).append(record)
                pair = record[1]
                events = np.flatnonzero(pair["voiced"] & pair["both"] & pair["near"] & pair["excess"])
                reports.append(dict(subset=subset, source=source, target=target, scene=scene,
                                    durationMs=round(len(signal)*1000/h.RATE),
                                    replayMaxAbs=error, **describe(np, *record),
                                    firstExcessMs=[round((i+1)*HOP*1000/h.RATE, 2) for i in events[:5].tolist()]))
    groups = [dict(subset=subset, source=a, target=b, **describe(np, *join(np, records)))
              for (subset,a,b), records in groups.items()]
    result = dict(graphSha256=live.REFERENCE_SHA, mergedGraphSha256=llvc_state.STATE_SHA,
                  pitchRatio={key:live.PITCH[key] for key in h.ROLES}, clips=reports, groups=groups)
    print(json.dumps(result, allow_nan=False))


def _atomic_write_new(path, data):
    h.check(path.parent.is_dir(), "Missing output directory")
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.tmp-", delete=False) as stream:
            tmp = Path(stream.name)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        try:
            os.link(tmp, path)
        except FileExistsError:
            raise
        except OSError:
            if path.exists():
                raise FileExistsError(path)
            os.replace(tmp, path)
            tmp = None
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def build(out, holdout=False, *, timeout=WORKER_TIMEOUT):
    _validate_timeout(timeout)
    path = output_path(out)
    for script in ("mcAudio.js", "voiceWorklet.js"):
        local_physical(h.ROOT / "product/src/lottery" / script)
    settings = h.stage_settings()
    rows, raw, manifest = sources(holdout)
    h.audio_tools()
    dry = h.prepare(raw, rows)
    packet = io.BytesIO()
    h.np.savez(packet, **{name:h.worklet_input(audio) for name,audio in dry.items()})
    process = subprocess.run([str(local_physical(h.PYTHON)), "-B", "-X", "utf8", "-c",
                              f"import timbre_probe as p; p.worker({bool(holdout)})"],
                             cwd=Path(__file__).parent, input=packet.getvalue(), stdout=subprocess.PIPE,
                             timeout=timeout, check=True)
    report = json.loads(process.stdout)
    h.check(len(report["clips"]) == 2*len(rows) and len(report["groups"]) == (8 if holdout else 4), "配對不完整。")
    report.update(format="onigiri-timbre-probe-1", synthetic=True, source=h.VERSION,
                  holdoutSource="demo-whole-v2" if holdout else None,
                  inputSha256={h.key_for(*key):value["sha256"] for key,value in rows.items()},
                  manifestSha256=manifest, stage=settings, analysisRate=h.RATE, block=h.BLOCK,
                  hopMs=1000*HOP/h.RATE, pitchWindowMs=1000*WINDOW/h.RATE, activeDbfs=ACTIVE_DB,
                  highBandFirstHz=round(29*h.RATE/(2*HOP), 3), triggerAbovePowerPct=6.25,
                  fullFromPowerPct=36, nearRadiusHops=RADIUS,
                  notes=[
                      "16 kHz converted signal before trim, speaker and stage compressor. No PA or microphone.",
                      "Actual mix vs identical converted branches with fixed crossover only. No rendered audio stored.",
                      "Voiced = active delayed neural signal with a periodic 40 ms window. Unvoiced includes uncertain F0.",
                      "Each jump compares adjacent voiced centres measured in both outputs. Octave = 10 to 14 semitones.",
                      "Excess = jump >=6 semitones, comparator and neural movement <=2. Reverse is symmetric.",
                      "Frame centres and firstExcessMs refer to the delayed neural branch. Padded tail is not counted.",
                      "An F0 estimator can change harmonics. Neither a pitch flag nor an overlap proves an audible glitch.",
                  ])
    text = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False)
    _atomic_write_new(path, (text + "\n").encode("utf-8"))
    print(json.dumps(dict(synthetic=True, file=path.name, clips=len(report["clips"]), groups=len(report["groups"]))))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--holdout", action="store_true", help="Also run the pinned photo and redraw set")
    parser.add_argument("--timeout", type=int, default=WORKER_TIMEOUT)
    args = parser.parse_args()
    try:
        build(**vars(args))
    except (ValueError, TypeError, OSError, KeyError, ImportError, RuntimeError,
            subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
        parser.exit(1, f"{parser.prog}: {exc}\n")
