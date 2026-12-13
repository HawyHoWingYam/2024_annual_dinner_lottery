"""Offline input for listening.cjs. Only the six fixed public pilot pairs are read."""
import base64
import hashlib
import io
import json
from pathlib import Path
import re

import numpy as np
import pyloudnorm as loudness
import soundfile as sf
from scipy.signal import resample_poly

ROOT = Path(__file__).resolve().parents[1] / "artifacts"
PILOT = ROOT / "voice-pilot-v1"
VOICE = ROOT / "vc-audition-02"
VOICES = ("female_lively", "male_host")
CUES = ("soundboard_countdown", "soundboard_congrats", "soundboard_bonus_hype")


def read(path):
    if path.resolve(strict=True) != path or not path.is_file():
        raise ValueError("Use original local pilot files")
    return path.read_bytes()


def source(path, expected_hash, rate):
    data = read(path)
    if hashlib.sha256(data).hexdigest() != expected_hash:
        raise ValueError("Public pilot recording changed")
    x, sr = sf.read(io.BytesIO(data))
    if sr != rate or x.ndim != 1 or not sr <= len(x) < 20 * sr:
        raise ValueError("Unexpected pilot recording format")
    return data, x


def encode(data, rate):
    x, sr = sf.read(io.BytesIO(data))
    level = loudness.Meter(sr).integrated_loudness(x)
    peak = float(20 * np.log10(np.max(np.abs(resample_poly(x, 4, 1)))))
    if sr != rate or not -23.1 <= level <= -22.9 or not peak < -1:
        raise ValueError("Unmatched or clipped pilot output")
    return dict(sha=hashlib.sha256(data).hexdigest(), lufs=round(float(level), 3),
                peak=round(peak, 2), audio=base64.b64encode(data).decode("ascii"))


def matched(y):
    # Apply only a constant gain to the two 16 kHz conversion samples.
    y *= 10 ** ((-23 - loudness.Meter(16000).integrated_loudness(y)) / 20)
    out = io.BytesIO()
    sf.write(out, y, 16000, format="WAV", subtype="PCM_16")
    return encode(out.getvalue(), 16000)


def build():
    expected = {(v, c) for v in VOICES for c in CUES}
    pilot = json.loads(read(PILOT / "metrics.json"))
    conversions = json.loads(read(VOICE / "metrics.json"))
    jobs = json.loads(read(PILOT / "jobs.json"))["entries"]
    for group, key in ((pilot, "cue"), (conversions, "cue"), (jobs, "key")):
        if len(group) != 6 or {(r["voiceId"], r[key]) for r in group} != expected:
            raise ValueError("Expected the six public pilot items only")
    pairs = []
    for row in pilot:
        voice, cue = row["voiceId"], row["cue"]
        take = next(j["takeId"] for j in jobs if j["key"] == cue and j["voiceId"] == voice)
        if not re.fullmatch("[a-f0-9]{64}", take):
            raise ValueError("Bad pilot identifier")
        old, _ = source(PILOT / "matched" / (take + ".wav"), row["baseline"]["sha256"], 24000)
        new, dry = source(PILOT / "takes" / (take + ".wav"), row["trial"]["sha256"], 24000)
        pairs.append(dict(voice=voice, cue=cue, kind="delivery", clips=[encode(old, 24000), encode(new, 24000)]))
        vc = next(r for r in conversions if r["cue"] == cue and r["voiceId"] == voice)
        if vc["inputSha256"] != row["trial"]["sha256"]:
            raise ValueError("Conversion source mismatch")
        _, wet = source(VOICE / (voice + "-" + cue + ".wav"), vc["outputSha256"], 16000)
        # Match the exact interpolation used by test_live_voice.read_mono.
        dry = np.interp(np.arange(0, dry.size, 1.5), np.arange(dry.size), dry)
        pairs.append(dict(voice=voice, cue=cue, kind="character", clips=[matched(dry), matched(wet)]))
    return pairs


if __name__ == "__main__":
    print(json.dumps(build(), allow_nan=False))
