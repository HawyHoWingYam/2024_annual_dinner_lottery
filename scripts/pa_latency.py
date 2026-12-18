"""A07 offline onset timing for two synchronized stereo PCM16 WAV recordings."""
import argparse
import hashlib
import json
import math
from pathlib import Path
from statistics import median
import struct
import sys
import wave

import numpy as np


STEP = 5  # milliseconds per RMS observation
PAD = 500
WARMUP = 2
MIN_COUNT = 24
LIMIT = 150
QUIET_LIMIT = -45
MIN_GAP = 250


def _read_envelope(path):
    """Read one second at a time. Integer boundaries also handle 44.1 kHz."""
    levels = []
    clipped = [0, 0]
    identical = True
    digest = hashlib.sha256()
    with wave.open(str(path), "rb") as audio:
        if audio.getnchannels() != 2 or audio.getsampwidth() != 2 or audio.getcomptype() != "NONE":
            raise ValueError("expected_stereo_pcm16")
        rate, length = audio.getframerate(), audio.getnframes()
        if not 8000 <= rate <= 192000:
            raise ValueError("unsupported_rate")
        if length * 1000 <= 2 * PAD * rate:
            raise ValueError("too_short")
        for offset in range(0, length, rate):
            n = min(rate, length - offset)
            raw = audio.readframes(n)
            if len(raw) != 4 * n:
                raise ValueError("truncated_pcm")
            digest.update(raw)
            pcm = np.frombuffer(raw, dtype="<i2").reshape(-1, 2)
            identical = identical and np.array_equal(pcm[:, 0], pcm[:, 1])
            for side in range(2):
                x = pcm[:, side]
                clipped[side] += int(np.count_nonzero((x == -32768) | (x == 32767)))
            step_samples = rate * STEP
            count = (1000 * n + step_samples - 1) // step_samples
            bounds = np.arange(count + 1, dtype=np.int64) * step_samples // 1000
            bounds[-1] = n
            widths = np.diff(bounds)
            if np.any(widths <= 0):
                raise ValueError("invalid_envelope_bins")
            square = np.square(pcm.astype(np.float64) / 32768)
            power = np.add.reduceat(square, bounds[:-1], axis=0) / widths[:, None]
            levels.append(np.sqrt(power))
    return np.concatenate(levels), rate, length, clipped, identical, digest.hexdigest()


def _db(rms):
    return 20 * math.log10(max(float(rms), 1e-8))


def _attack(level, threshold, start, stop):
    """Confirm three consecutive bins, timestamp the first of the three."""
    high = level[start:stop] >= threshold
    if len(high) < 3:
        return None
    found = np.flatnonzero(high[:-2] & high[1:-1] & high[2:])
    return start + int(found[0]) if found.size else None


def _track(level, clipped, duration):
    pad = PAD // STEP
    noise = max(float(np.percentile(part, 95)) for part in (level[:pad], level[-pad:]))
    noise = max(noise, float(np.percentile(level, 20)))
    threshold_db = max(-50.0, _db(noise) + 12)
    threshold = 10 ** (threshold_db / 20)
    faults, events = [], []
    if clipped:
        faults.append("possible_clipping")
    if _db(noise) > QUIET_LIMIT:
        faults.append("high_noise")
    edge = max(level[:pad].max(), level[-pad:].max())
    if edge >= threshold or _db(edge) > QUIET_LIMIT:
        faults.append("edge_not_quiet")

    # Ignore very brief dips in one otherwise steady syllable. A longer
    # break is a separate candidate, including extra noise or broken audio.
    high = level >= threshold
    bounds = np.flatnonzero(np.diff(np.r_[False, high, False])).reshape(-1, 2)
    regions = []
    for start, stop in bounds.tolist():
        if regions and (start - regions[-1][1]) * STEP < 20:
            regions[-1][1] = stop
        else:
            regions.append([start, stop])
    for start, stop in regions:
        errors = []
        onset = _attack(level, threshold, start, stop)
        if onset is None:
            errors.append("transient")
            onset = start
        end = min(stop * STEP, duration)
        if not 100 <= end - onset * STEP <= 600:
            errors.append("atypical_duration")
        if events and start * STEP - events[-1]["endMs"] < MIN_GAP:
            errors.append("short_gap_or_dropout")
        peak_db = _db(np.percentile(level[start:stop], 95))
        if peak_db < max(-36, _db(noise) + 18):
            errors.append("weak_signal")
        # Sensitivity to a 3 dB shift of the local onset threshold.
        edges = [_attack(level, threshold * 10 ** (shift / 20), max(0, start - 20), stop)
                 for shift in (-3, 3)]
        spread = None if None in edges else max(abs(onset - k) * STEP for k in edges)
        if spread is None or spread > 40:
            errors.append("unclear_attack")
        events.append(dict(onsetMs=onset * STEP, endMs=round(end, 3), peakDbFS=round(peak_db, 2),
                           thresholdShiftMs=spread, faults=errors))
    if not events:
        faults.append("no_onsets")
    if events and (events[0]["onsetMs"] < PAD or duration - events[-1]["endMs"] < PAD):
        if "edge_not_quiet" not in faults:
            faults.append("edge_not_quiet")
    return dict(noiseDbFS=round(_db(noise), 2), thresholdDbFS=round(threshold_db, 2),
                clipSamples=clipped, detected=len(events), faults=faults, events=events)


def _match(left, right, rate):
    """Use the entire interval up to the next reference, never the 150 ms target."""
    rows = []
    j = 0
    while j < len(right) and (not left or right[j]["onsetMs"] < left[0]["onsetMs"]):
        j += 1
    early = j
    for i, ref in enumerate(left):
        start = ref["onsetMs"]
        stop = left[i + 1]["onsetMs"] if i + 1 < len(left) else math.inf
        first = j
        while j < len(right) and right[j]["onsetMs"] < stop:
            j += 1
        errors = ["left_" + code for code in ref["faults"]]
        row = dict(observed=i + 1, warmup=i < WARMUP, inputMs=start, outputMs=None,
                   outputCandidates=list(range(first + 1, j + 1)), delayMs=None,
                   uncertaintyMs=None, faults=errors)
        rows.append(row)
        if j == first:
            errors.append("missing_output")
            continue
        if j != first + 1:
            errors.append("multiple_outputs")
            continue
        out = right[first]
        errors.extend("right_" + code for code in out["faults"])
        delay = out["onsetMs"] - start
        row.update(outputMs=out["onsetMs"], delayMs=delay)
        if out["endMs"] + 100 > stop:
            errors.append("overlap_next_input")
        ref_duration = ref["endMs"] - start
        out_duration = out["endMs"] - out["onsetMs"]
        if ref_duration <= 0 or out_duration <= 0 or not 0.5 <= out_duration / ref_duration <= 2:
            errors.append("duration_mismatch")
        shifts = (ref["thresholdShiftMs"], out["thresholdShiftMs"])
        if None not in shifts:
            uncertainty = STEP + 2000 / rate + sum(shifts)
            row["uncertaintyMs"] = round(uncertainty, 3)
            if delay <= uncertainty:
                errors.append("indistinguishable_onsets")
    return rows, early


def _p95(values):
    if not values:
        raise ValueError("empty_values")
    return sorted(values)[math.ceil(0.95 * len(values)) - 1]


def analyze(path, count=MIN_COUNT):
    """Analyze one voice. Invalid or incomplete runs retain their event evidence."""
    if type(count) is not int or count < MIN_COUNT:
        raise ValueError("too_few_planned")
    levels, rate, length, clips, same, fingerprint = _read_envelope(path)
    duration = length * 1000 / rate
    left, right = [_track(levels[:, side], clips[side], duration) for side in range(2)]
    rows, early = _match(left["events"], right["events"], rate)
    errors = []
    if same:
        errors.append("duplicate_tracks")
    if early:
        errors.append("early_output_or_swapped_tracks")
    for label, track in (("left", left), ("right", right)):
        errors.extend(label + "_" + code for code in track["faults"])
        if track["detected"] != count + WARMUP:
            errors.append(label + "_count_mismatch")
    if any(row["faults"] for row in rows):
        errors.append("invalid_pairs")
    steady = [row for row in rows[WARMUP:] if not row["faults"]]
    report = dict(rateHz=rate, durationMs=round(duration, 3), pcmSha256=fingerprint,
                  countPlanned=count, warmup=WARMUP, validPairsAfterWarmup=len(steady),
                  left=left, right=right, earlyOutputs=early, attempts=rows,
                  faults=errors, status="invalid", steadyMs=None)
    if errors or not steady:
        return report
    delay = [row["delayMs"] for row in steady]
    lower = _p95([row["delayMs"] - row["uncertaintyMs"] for row in steady])
    upper = _p95([row["delayMs"] + row["uncertaintyMs"] for row in steady])
    status = "within_limit" if upper <= LIMIT else "over_limit" if lower > LIMIT else "review"
    report.update(status=status, steadyMs=dict(p50=median(delay), p95=_p95(delay), maximum=max(delay),
                  p95Low=round(lower, 3), p95High=round(upper, 3), aboveLimit=sum(v > LIMIT for v in delay)))
    return report


def compare(female, male, count=MIN_COUNT):
    """Keep the two voice distributions independent even if one input is unusable."""
    result = dict(limitMs=LIMIT, stepMs=STEP, faults=[])
    for voice, path in (("female", female), ("male", male)):
        try:
            result[voice] = analyze(path, count)
        except (OSError, wave.Error, EOFError, ValueError, struct.error) as err:
            code = str(err) if isinstance(err, ValueError) else "unreadable_pcm16_wave"
            result[voice] = dict(status="invalid", faults=[code], steadyMs=None)
    fingerprint = result["female"].get("pcmSha256")
    if fingerprint and result["male"].get("pcmSha256") == fingerprint:
        result["faults"].append("same_recording_for_both_voices")
        for voice in ("female", "male"):
            result[voice].update(status="invalid", steadyMs=None)
        result["status"] = "invalid"
    else:
        states = {result[key]["status"] for key in ("female", "male")}
        result["status"] = next(s for s in ("invalid", "over_limit", "review", "within_limit") if s in states)
    return result


def _configure_utf8_streams():
    for stream in (sys.stdout, sys.stderr):
        try:
            configure = getattr(stream, "reconfigure", None)
            if callable(configure):
                configure(encoding="utf-8", errors="backslashreplace")
        except (AttributeError, OSError, ValueError):
            pass


def main(argv=None):
    _configure_utf8_streams()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--female", type=Path, required=True)
    parser.add_argument("--male", type=Path, required=True)
    parser.add_argument("--count", type=int, default=MIN_COUNT, help="Measured attempts per voice, excluding two warmups")
    parser.add_argument("--out", type=Path, help="Create a new UTF-8 JSON file instead of printing it")
    args = parser.parse_args(argv)
    if args.count < MIN_COUNT:
        parser.error("--count must be at least 24")
    result = compare(args.female, args.male, args.count)
    text = json.dumps(result, ensure_ascii=False, allow_nan=False, indent=2)
    if args.out:
        try:
            if args.out.is_symlink():
                parser.error("--out cannot be a symlink")
            with args.out.open("x", encoding="utf-8", newline="\n") as target:
                target.write(text + "\n")
        except OSError as error:
            parser.error(str(error))
    else:
        print(text)
    return {"within_limit": 0, "over_limit": 1, "review": 2, "invalid": 2}[result["status"]]


if __name__ == "__main__":
    sys.exit(main())
