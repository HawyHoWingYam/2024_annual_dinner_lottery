"""Local-only phrase mixing, timing and level matching for pilot or role packs."""

import argparse
import hashlib
import json
import re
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


def mix(base, parts, segments=None):
    chunks = [np.zeros(int(0.08 * SR))]
    for item in parts:
        if not re.fullmatch(r"[0-9a-f]{64}\.mp3", item["file"]):
            raise ValueError("Invalid file name")
        src = base / "phrases" / item["file"]
        if hashlib.sha256(src.read_bytes()).hexdigest() != src.stem:
            raise ValueError("Phrase changed")
        y = trim(read(src)) * 10 ** (item["gainDb"] / 20)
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


def true_peak(y):
    return float(20 * np.log10(np.max(np.abs(resample_poly(y, 4, 1)))))


def normalize(y):
    return y * 10 ** ((TARGET - METER.integrated_loudness(y)) / 20)


def save(file, y):
    if file.exists():
        raise FileExistsError(file)
    sf.write(file, y, SR, subtype="PCM_16")
    result = read(file)
    return {
        "durationMs": round(1000 * len(result) / SR),
        "lufs": round(float(METER.integrated_loudness(result)), 3),
        "estimatedTruePeakDb": round(true_peak(result), 2),
        "sha256": hashlib.sha256(file.read_bytes()).hexdigest(),
    }


def pack(base):
    lines = json.loads((base / "phrases.json").read_text(encoding="utf-8"))
    folder = base / "takes"
    if not folder.is_dir() or folder.is_symlink():
        raise ValueError("Use a local takes folder")
    report = []
    for line in lines:
        take = line["takeId"]
        if not re.fullmatch(r"[0-9a-f]{64}", take):
            raise ValueError("Invalid take")
        output = folder / (take + ".wav")
        sidecar = folder / (take + ".segments.json")
        segments = []
        trial = normalize(mix(base, line["parts"], segments))
        attenuation = 10 ** (min(0, CEILING - true_peak(trial)) / 20)
        if output.exists() and sidecar.exists():
            existing = json.loads(sidecar.read_text(encoding="utf-8"))
            if (existing.get("sha256") != hashlib.sha256(output.read_bytes()).hexdigest()
                    or existing.get("segments") != segments):
                raise ValueError("Changed take or timing, start a new work folder")
            y = read(output)
            meta = {"durationMs": round(1000 * len(y) / SR),
                    "lufs": round(float(METER.integrated_loudness(y)), 3),
                    "estimatedTruePeakDb": round(true_peak(y), 2), "sha256": existing["sha256"]}
        else:
            meta = save(output, trial * attenuation)
            with sidecar.open("x", encoding="utf-8") as out:
                json.dump({"timingSource": "measured", "sha256": meta["sha256"], "segments": segments},
                          out, ensure_ascii=False)
        report.append({"voiceId": line["voiceId"], "takeId": take, **meta})
    with (base / "metrics.json").open("x", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print("Mixed", len(report), "public takes. Local name recordings still require review.")


def prepared_trial(base, take):
    choices = [p for p in (base / "takes").glob(take + ".*") if p.suffix in (".wav", ".mp3")]
    if len(choices) != 1 or choices[0].is_symlink():
        raise ValueError("Expected exactly one local WAV or MP3 per pilot take")
    signal, rate = sf.read(choices[0])
    if signal.ndim > 1:
        signal = np.mean(signal, axis=1)
    if rate != SR:
        signal = resample_poly(signal, SR, rate)
    return signal


def run(base):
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
        trial_folder.mkdir()
    if len(lines) != 6:
        raise ValueError("Expected three public cues in each of two voices")
    folder = base / "matched"
    folder.mkdir()
    report = []
    for line in lines:
        take = line["takeId"]
        if not re.fullmatch(r"[0-9a-f]{64}", take):
            raise ValueError("Invalid take")
        original = normalize(read(base / "baseline" / (take + ".mp3")))
        trial = normalize(mix(base, line["parts"]) if generated else prepared_trial(base, take))
        peak = max(true_peak(original), true_peak(trial))
        attenuation = 10 ** (min(0, CEILING - peak) / 20)
        before = save(folder / (take + ".wav"), original * attenuation)
        after = save(trial_folder / (take + ".wav"), trial * attenuation)
        if abs(before["lufs"] - after["lufs"]) > 0.2:
            raise ValueError("Unmatched levels")
        report.append({"voiceId": line["voiceId"], "cue": line["cue"], "baseline": before, "trial": after})
    with (base / "metrics.json").open("x", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    for item in report:
        print(item["voiceId"], item["cue"], item["baseline"]["durationMs"], item["trial"]["durationMs"],
              item["baseline"]["lufs"], item["trial"]["lufs"], item["trial"]["estimatedTruePeakDb"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--work", required=True, type=Path)
    parser.add_argument("--pack", action="store_true")
    args = parser.parse_args()
    (pack if args.pack else run)(args.work)
