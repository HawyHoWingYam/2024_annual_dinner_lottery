"""Local-only phrase mixing, timing and level matching for pilot or role packs."""

import argparse
from contextlib import ExitStack
import errno
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
from fractions import Fraction
from pathlib import Path

import numpy as np
import pyloudnorm as pyln
import soundfile as sf
from scipy.signal import resample_poly

SR = 24000
METER = pyln.Meter(SR)
TARGET = -23.0
CEILING = -1.5


def read(file):
    y, sr = sf.read(file)
    if sr != SR or y.ndim != 1 or not len(y) or not np.all(np.isfinite(y)):
        raise ValueError("Expected a 24kHz mono recording")
    return y


def trim(y):
    # Trim only silence between whole phrases. Preserve weak consonants.
    voiced = np.flatnonzero(np.abs(y) > 10 ** (-56 / 20))
    if len(voiced) < 100:
        raise ValueError("Silent or incomplete phrase")
    margin = int(0.06 * SR)
    trimmed = y[max(0, voiced[0] - margin):voiced[-1] + margin].copy()
    fade = np.linspace(0, 1, int(0.004 * SR))
    trimmed[:len(fade)] *= fade
    trimmed[-len(fade):] *= fade[::-1]
    return trimmed


def voiced_pitch(samples):
    """Typical voiced F0, used only to approximate a small Hz offset locally."""
    x = resample_poly(samples, 2, 3)
    floor = max(0.0025, np.sqrt(np.mean(x*x)) / 6)
    lags = np.arange(37, 216)
    found = []
    for start in range(0, len(x)-800, 320):
        frame = x[start:start+800]
        frame = frame - frame.mean()
        if np.sqrt(np.mean(frame**2)) < floor:
            continue
        ac = np.correlate(frame, frame, "full")[799:]
        energy = np.concatenate(([0.], np.cumsum(frame**2)))
        denom = np.sqrt(energy[800-lags] * (energy[-1]-energy[lags]))
        score = ac[lags] / np.maximum(1e-12, denom)
        peaks = np.flatnonzero((score[1:-1] > score[:-2]) & (score[1:-1] >= score[2:])) + 1
        if not len(peaks):
            continue
        matches = peaks[score[peaks] >= max(.55, .88 * score[peaks].max())]
        if len(matches):
            idx = matches[0]
            left, middle, right = score[idx-1:idx+2]
            correction = .5 * (left-right) / min(-1e-8, left - 2*middle + right)
            found.append(16000 / (lags[idx] + np.clip(correction, -.5, .5)))
    return float(np.median(found)) if len(found) >= 3 else None


def fit_duration(signal, length):
    """Time scale short public phrases without following tempo with lexical pitch."""
    if length == len(signal):
        return signal
    hop = int(.020 * SR)
    radius = int(.009 * SR)
    if min(length, len(signal)) < hop*3:
        raise ValueError("Too short for local adaptation")
    # Center each 40 ms slice on the target clock. Pick an aligned overlap from
    # the original nearby samples. Keep first/last consonants inside the margins.
    src = np.pad(signal, (hop, 3*hop))
    dest = np.zeros(length + 3*hop)
    fade = np.sin(np.pi * (np.arange(hop)+.5)/(2*hop)) ** 2
    bias = .03 * np.abs(np.linspace(-1, 1, radius*2+1))
    dest[:2*hop] = src[:2*hop]
    for pos in range(hop, length+hop, hop):
        expected = round(pos*len(signal)/length)
        start = expected - radius
        prev = dest[pos:pos+hop]
        buf = src[start:start+hop+2*radius]
        energy = np.concatenate(([0.], np.cumsum(buf**2)))
        power = (energy[hop:]-energy[:-hop]) * np.dot(prev, prev)
        score = np.correlate(buf,prev,"valid") / np.sqrt(np.maximum(power,1e-12))
        offset = start + int(np.argmax(score-bias))
        prev += fade * (src[offset:offset+hop] - prev)
        dest[pos+hop:pos+2*hop] = src[offset+hop:offset+2*hop]
    return dest[hop:hop+length]


def adapt_local(y, item):
    # No synthesizer calls. Keep the same speaker and language, and use only
    # conservative changes so that a cached phrase cannot become a caricature.
    for key in ("sourceRate", "rate", "sourcePitch", "pitch"):
        unit = "Hz" if key.lower().endswith("pitch") else "%"
        if not re.fullmatch(r"[+-]\d{1,2}" + unit, item[key]):
            raise ValueError("Invalid local phrase settings")
    rate0, rate1 = (int(item[k][:-1]) for k in ("sourceRate","rate"))
    pitch0, pitch1 = (int(item[k][:-2]) for k in ("sourcePitch","pitch"))
    tempo, emphasis = item.get("tempoChange", 0), item.get("emphasisDb", 0)
    if not -4 <= tempo <= 4 or not -2 <= emphasis <= 2:
        raise ValueError("Unsupported clause shaping")
    speed = (100 + rate1 + tempo) / (100 + rate0)
    if not .88 <= speed <= 1.12 or abs(pitch1-pitch0) > 9:
        raise ValueError("Use a closer source for this phrase")
    pitch_hz = voiced_pitch(y) if pitch1 != pitch0 else None
    shift = np.clip((pitch1-pitch0)/pitch_hz, -.05, .05) if pitch_hz else 0.
    factor = Fraction(float(1 + shift)).limit_denominator(768)
    shifted = y if factor == 1 else resample_poly(y, factor.denominator, factor.numerator)
    output = fit_duration(shifted, round(len(y) / speed))
    applied = pitch0 + (float(factor)-1) * (pitch_hz or 0)
    effective = (100 + rate0) * len(y)/len(output) - 100
    return output, {
        "sourceRate": rate0, "sourcePitch": pitch0, "targetRate": rate1, "targetPitch": pitch1,
        "effectiveRate": round(effective, 3), "estimatedPitch": round(applied, 3),
        "pitchRatio": round(float(factor), 6),
        "voicedReferenceHz": round(pitch_hz, 2) if pitch_hz else None,
        "tempoChange": tempo, "emphasisDb": emphasis,
        "adjusted": rate0 != rate1 or pitch0 != pitch1 or bool(tempo or emphasis),
    }


def mix(base, parts, segments=None, adaptation=None):
    chunks = [np.zeros(int(0.08 * SR))]
    for item in parts:
        if not re.fullmatch(r"[0-9a-f]{64}\.mp3", item["file"]):
            raise ValueError("Invalid file name")
        src = base / "phrases" / item["file"]
        if hashlib.sha256(src.read_bytes()).hexdigest() != src.stem:
            raise ValueError("Phrase changed")
        y = trim(read(src))
        if "sourceRate" in item:
            y, adjustment = adapt_local(y, item)
            if adaptation is not None:
                adaptation.append(adjustment)
        y = y * 10 ** ((item["gainDb"] + item.get("emphasisDb",0)) / 20)
        if segments is not None:
            start = sum(len(chunk) for chunk in chunks)
            end_ms = round((start + len(y)) * 1000 / SR)
            if segments and segments[-1]["lang"] == item["lang"]:
                segments[-1]["endMs"] = end_ms
                segments[-1]["text"] += item["text"]
            else:
                segments.append({"lang": item["lang"], "text": item["text"],
                                 "startMs": round(start * 1000 / SR), "endMs": end_ms})
        chunks.append(y)
        # Subtract the two retained margins when joining trimmed phrases.
        if item["pauseMs"]:
            chunks.append(np.zeros(int(max(0, item["pauseMs"] - 120) * SR / 1000)))
    chunks.append(np.zeros(int(0.15 * SR)))
    return np.concatenate(chunks)


def _require_finite_1d(y, message):
    y = np.asarray(y, dtype=float)
    if y.ndim != 1 or not y.size or not np.isfinite(y).all():
        raise ValueError(message)
    return y


def true_peak(y):
    message = "Silent or non-finite audio has no measurable true peak"
    y = _require_finite_1d(y, message)
    peak = float(np.max(np.abs(resample_poly(y, 4, 1))))
    if not np.isfinite(peak) or peak <= 0.0:
        raise ValueError(message)
    return float(20.0 * np.log10(peak))


def normalize(y):
    y = _require_finite_1d(y, "Expected finite mono audio")
    loudness = float(METER.integrated_loudness(y))
    if not np.isfinite(loudness):
        raise ValueError("Silent or unmeasurable loudness cannot be normalized")
    try:
        scaled = y * (10.0 ** ((TARGET - loudness) / 20.0))
    except OverflowError as exc:
        raise ValueError("Normalized audio contains non-finite samples") from exc
    if not np.isfinite(scaled).all():
        raise ValueError("Normalized audio contains non-finite samples")
    return scaled


def _configure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8")
            except (OSError, ValueError, TypeError):
                pass


def _safe_print(*args):
    line = " ".join(map(str, args))
    try:
        print(line)
    except UnicodeEncodeError:
        encoding = getattr(sys.stdout, "encoding", None) or "ascii"
        sys.stdout.write(line.encode(encoding, errors="backslashreplace").decode(encoding) + "\n")


def _require_absent(dest):
    if dest.exists() or dest.is_symlink():
        raise FileExistsError(dest)


def _replace_with_retry(src, dest, *, reject_existing=False):
    dest = Path(dest)
    for attempt in range(4):
        if reject_existing:
            _require_absent(dest)
        try:
            os.replace(src, dest)
            return
        except OSError as exc:
            transient = (isinstance(exc, PermissionError) or exc.errno in (errno.EACCES, errno.EPERM, errno.EBUSY)
                         or getattr(exc, "winerror", None) in (5, 32))
            if not transient or attempt == 3:
                raise
            time.sleep(.02 * (attempt + 1))


def _stage_bytes(dest, payload):
    with tempfile.NamedTemporaryFile(dir=dest.parent, prefix=f".{dest.name}.tmp-", delete=False) as f:
        tmp = Path(f.name)
    try:
        with tmp.open("wb") as out:
            out.write(payload)
            out.flush()
            os.fsync(out.fileno())
        return tmp
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def _write_bytes_atomic(dest, payload, *, reject_existing=False):
    tmp = _stage_bytes(dest, payload)
    try:
        _replace_with_retry(tmp, dest, reject_existing=reject_existing)
    finally:
        tmp.unlink(missing_ok=True)


def _measure(file):
    result = read(file)
    lufs = float(METER.integrated_loudness(result))
    peak = true_peak(result)
    if not np.isfinite(lufs) or not np.isfinite(peak):
        raise ValueError("Non-finite WAV measurements")
    return {"durationMs": round(1000 * len(result) / SR), "lufs": round(lufs, 3),
            "estimatedTruePeakDb": round(peak, 2), "sha256": hashlib.sha256(file.read_bytes()).hexdigest()}


def _stage_wav(dest_dir, y, *, prefix):
    y = _require_finite_1d(y, "Expected finite mono audio")
    with tempfile.NamedTemporaryFile(dir=dest_dir, prefix=prefix, suffix=".wav", delete=False) as f:
        tmp = Path(f.name)
    try:
        with tmp.open("w+b") as out:
            sf.write(out, y, SR, format="WAV", subtype="PCM_16")
            out.flush()
            os.fsync(out.fileno())
        return tmp, _measure(tmp)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def save(file, y):
    _require_absent(file)
    tmp, meta = _stage_wav(file.parent, y, prefix=f".{file.stem}.tmp-")
    try:
        _replace_with_retry(tmp, file, reject_existing=True)
        return meta
    finally:
        tmp.unlink(missing_ok=True)


def _json_bytes(value):
    return json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False).encode("utf-8")


def _pack_take(base, folder, line, rollback):
    take = line["takeId"]
    if not re.fullmatch(r"[0-9a-f]{64}", take):
        raise ValueError("Invalid take")
    output = folder / (take + ".wav")
    sidecar = folder / (take + ".segments.json")
    reuse = output.exists() and sidecar.exists()
    if not reuse:
        _require_absent(output)
        _require_absent(sidecar)
    segments, adaptation = [], []
    trial = normalize(mix(base, line["parts"], segments, adaptation))
    attenuation = 10 ** (min(0, CEILING - true_peak(trial)) / 20)
    if reuse:
        existing = json.loads(sidecar.read_text(encoding="utf-8"))
        meta = _measure(output)
        if existing.get("sha256") != meta["sha256"] or existing.get("segments") != segments:
            raise ValueError("Changed take or timing, start a new work folder")
    else:
        with ExitStack() as temps:
            wav, meta = _stage_wav(folder, trial * attenuation, prefix=f".{take}.tmp-")
            temps.callback(wav.unlink, missing_ok=True)
            payload = _json_bytes({"timingSource": "measured", "sha256": meta["sha256"], "segments": segments})
            timing = _stage_bytes(sidecar, payload)
            temps.callback(timing.unlink, missing_ok=True)
            for src, dest in ((wav, output), (timing, sidecar)):
                _replace_with_retry(src, dest, reject_existing=True)
                rollback.callback(dest.unlink, missing_ok=True)
    if adaptation:
        meta["localAdaptation"] = adaptation
    return {"voiceId": line["voiceId"], "takeId": take, **meta}


def pack(base):
    _configure_utf8_stdio()
    metrics_path = base / "metrics.json"
    _require_absent(metrics_path)
    lines = json.loads((base / "phrases.json").read_text(encoding="utf-8"))
    folder = base / "takes"
    if not folder.is_dir() or folder.is_symlink():
        raise ValueError("Use a local takes folder")
    with ExitStack() as rollback:
        report = [_pack_take(base, folder, line, rollback) for line in lines]
        _write_bytes_atomic(metrics_path, _json_bytes(report), reject_existing=True)
        rollback.pop_all()
    _safe_print("Mixed", len(report), "public takes. No approvals issued.")


def prepared_trial(base, take):
    choices = [p for p in (base / "takes").glob(take + ".*") if p.suffix in (".wav", ".mp3")]
    if len(choices) != 1 or choices[0].is_symlink():
        raise ValueError("Expected exactly one local WAV or MP3 per pilot take")
    signal, rate = sf.read(choices[0])
    if (rate <= 0 or signal.ndim not in (1, 2) or not signal.size or not np.isfinite(signal).all()):
        raise ValueError("Silent or non-finite prepared trial audio")
    if signal.ndim == 2:
        signal = np.mean(signal, axis=1)
    if rate != SR:
        signal = resample_poly(signal, SR, rate)
    if not signal.size or not np.isfinite(signal).all() or np.max(np.abs(signal)) <= 0:
        raise ValueError("Silent or non-finite prepared trial audio")
    return signal


def run(base):
    _configure_utf8_stdio()
    folder = base / "matched"
    metrics_path = base / "metrics.json"
    _require_absent(folder)
    _require_absent(metrics_path)
    generated = (base / "phrases.json").exists()
    if generated:
        lines = json.loads((base / "phrases.json").read_text(encoding="utf-8"))
        trial_folder = base / "takes"
    else:
        jobs = json.loads((base / "jobs.json").read_text(encoding="utf-8"))
        if not jobs.get("pilot"):
            raise ValueError("Expected --pilot work directory")
        lines = [{"voiceId": row["voiceId"], "cue": row["key"], "takeId": row["takeId"]}
                 for row in jobs["entries"]]
        trial_folder = base / "matched-trial"
        _require_absent(trial_folder)
    if len(lines) != 6:
        raise ValueError("Expected three public cues in each of two voices")
    names = []
    for line in lines:
        take = line["takeId"]
        if not re.fullmatch(r"[0-9a-f]{64}", take):
            raise ValueError("Invalid take")
        names.append(take + ".wav")
        if generated:
            _require_absent(trial_folder / names[-1])

    with ExitStack() as rollback, ExitStack() as staging:
        def stage(parent, prefix):
            path = Path(tempfile.mkdtemp(prefix=prefix, dir=parent))
            staging.callback(_remove_stage, path)
            return path

        stage_matched = stage(base, ".matched.stage-")
        stage_trial = stage(trial_folder if generated else base, ".matched-trial.stage-")
        report = _match_trials(base, lines, generated, stage_matched, stage_trial)
        metrics_bytes = _json_bytes(report)
        _replace_with_retry(stage_matched, folder, reject_existing=True)
        rollback.callback(shutil.rmtree, folder)
        if generated:
            for name in names:
                dest = trial_folder / name
                _replace_with_retry(stage_trial / name, dest, reject_existing=True)
                rollback.callback(dest.unlink, missing_ok=True)
        else:
            _replace_with_retry(stage_trial, trial_folder, reject_existing=True)
            rollback.callback(shutil.rmtree, trial_folder)
        staging.close()
        _write_bytes_atomic(metrics_path, metrics_bytes, reject_existing=True)
        rollback.pop_all()
    for item in report:
        _safe_print(item["voiceId"], item["cue"], item["baseline"]["durationMs"], item["trial"]["durationMs"],
                    item["baseline"]["lufs"], item["trial"]["lufs"], item["trial"]["estimatedTruePeakDb"])


def _remove_stage(path):
    if path.exists():
        shutil.rmtree(path)


def _match_trials(base, lines, generated, stage_matched, stage_trial):
    report = []
    for line in lines:
        take = line["takeId"]
        original = normalize(read(base / "baseline" / (take + ".mp3")))
        trial = normalize(mix(base, line["parts"]) if generated else prepared_trial(base, take))
        peak = max(true_peak(original), true_peak(trial))
        attenuation = 10 ** (min(0, CEILING - peak) / 20)
        before = save(stage_matched / (take + ".wav"), original * attenuation)
        after = save(stage_trial / (take + ".wav"), trial * attenuation)
        if abs(before["lufs"] - after["lufs"]) > 0.2:
            raise ValueError("Unmatched levels")
        report.append({"voiceId": line["voiceId"], "cue": line["cue"], "baseline": before, "trial": after})
    return report


if __name__ == "__main__":
    _configure_utf8_stdio()
    parser = argparse.ArgumentParser()
    parser.add_argument("--work", required=True, type=Path)
    parser.add_argument("--pack", action="store_true")
    args = parser.parse_args()
    (pack if args.pack else run)(args.work)
