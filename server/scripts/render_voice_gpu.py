"""Unified offline GPU TTS and human-spoken RVC batch pack renderer.

Enforces the strict H3 6-step provenance order:
  1. Validate local prepared workspace (`jobs.json`, `render.json`, `render-origin.json`).
  2. Synthesize, transform or ingest per-take audio via a local backend.
  3. Convert every take to mono 24 kHz float32 and loudness-normalize to -16 LUFS
     (with -1.0 dBTP ceiling) BEFORE writing final PCM16 WAV bytes or hashing.
  4. Write mono 24 kHz PCM16 WAV (`takes/<takeId>.wav`) and compute final SHA-256.
  5. Claim/verify `render-origin.json` (`voice-render-1`) with `batch.configSha256`
     and distinct per-voice or per-mood reference hashes.
  6. Write per-take `render-receipts/<takeId>.json` (`voice-take-1`).

Strict offline guarantee: never downloads models, never phones home, never sends PII online.
"""

from __future__ import annotations

import argparse
from contextlib import ExitStack, contextmanager
from functools import cache
import hashlib
import io
import inspect
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from types import SimpleNamespace
import warnings
import wave

import numpy as np


TARGET_RATE = 24000
TARGET_CHANNELS = 1
TARGET_LUFS = -16.0
PEAK_CEILING_DBFS = -1.0
PEAK_CEILING_LINEAR = 10.0 ** (PEAK_CEILING_DBFS / 20.0)
MAX_AUDIO_BYTES = 16 * 1024 * 1024
FFMPEG_PROBE_TIMEOUT_SEC = 15
FFMPEG_SHIFT_TIMEOUT_SEC = 120

TTS_BACKENDS = ("cosyvoice2-yue", "cosyvoice3-yue", "qwen3-tts", "hk-qwen3-tts", "voxcpm2-cuda")
BACKENDS = TTS_BACKENDS + ("human-rvc", "human-ingest", "mascot-dsp")
HK_CHUNK_CHARS = 45
HK_SPEAKER = "hk_voice_343"
COSY3_INSTRUCT = "You are a helpful assistant. 请用广东话表达。<|endofprompt|>"
ANCHORS = {
    "female_lively": "香港粵語，成年女聲，清澈明亮，親切有笑意，口齒清晰",
    "female_warm": "香港粵語，成年女聲，溫潤中音，大方親切，口齒清晰",
    "male_host": "香港粵語，成年男聲，清楚爽朗，中低音，親切自然",
}
ANCHOR_LINE = "大家好呀！今晚一齊食餐好嘅，仲有禮物等緊大家。準備好未？"
ID_RE = re.compile(r"[a-f0-9]{64}")
RENDER_ID_RE = re.compile(r"[0-9a-f]{32}")
REMOTE_PATH_RE = re.compile(r"^(?:[\\/]{2}|[a-zA-Z][\w+.-]+:)")


def checked(ok: bool, message: str) -> None:
    if not ok:
        raise ValueError(message)


def chunk_cantonese_text(text: str, max_chars: int = HK_CHUNK_CHARS) -> list[str]:
    """Pack whole clauses, retaining their punctuation and internal spaces."""
    checked(max_chars > 0, "max_chars must be positive")
    text = text.strip()
    if not any(ch.isalnum() for ch in text):
        return []

    def ascii_token(ch):
        return ch.isascii() and not ch.isspace()

    chunks = []
    for clause in re.split(r"(?<=[。！？!?；;，,、])", text):
        if chunks and len(chunks[-1]) + len(clause) <= max_chars:
            chunks[-1] += clause
            continue
        remaining = clause.strip()
        while remaining:
            cut = min(max_chars, len(remaining))
            if cut < len(remaining) and ascii_token(remaining[cut]):
                while cut and ascii_token(remaining[cut - 1]):
                    cut -= 1
                cut = cut or max_chars
            part = remaining[:cut].rstrip()
            remaining = remaining[cut:].lstrip()
            if any(ch.isalnum() for ch in part):
                chunks.append(part)
            elif chunks and len(chunks[-1]) + len(part) <= max_chars:
                chunks[-1] += part
    return chunks


def max_allowed_duration_sec(text: str, override: float | None = None) -> float | None:
    if override is not None:
        checked(math.isfinite(override) and override >= 0, "Invalid --max-duration-sec")
        return float(override) if override else None
    non_space = len(re.sub(r"\s+", "", text or ""))
    return max(18.0, min(60.0, non_space * 1.1 + 8.0))


def _check_tts_duration(args, text, signal, rate):
    if args.backend in TTS_BACKENDS:
        limit = max_allowed_duration_sec(text, getattr(args, "max_duration_sec", None))
        duration = len(signal) / rate
        if limit is not None and duration > limit:
            raise ValueError(f"Runaway TTS duration {duration:.3f}s exceeds maximum {limit:.3f}s (EOS)")


def read_bounded(path: Path, limit: int) -> bytes:
    checked(
        not path.is_symlink() and path.is_file() and 0 < path.stat().st_size <= limit,
        f"Missing, linked or oversized production file: {path.name}",
    )
    return path.read_bytes()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def audio_sha(path: Path) -> str:
    return sha256_bytes(read_bounded(path, MAX_AUDIO_BYTES))


@contextmanager
def _staged_file(path: Path, raw: bytes):
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", dir=path.parent, prefix=f".{path.name}.", suffix=".tmp", delete=False
        ) as tmp:
            tmp_path = Path(tmp.name)
            tmp.write(raw)
            tmp.flush()
            os.fsync(tmp.fileno())

        def publish(*, exclusive=True):
            nonlocal tmp_path
            if exclusive:
                try:
                    os.link(tmp_path, path)
                    return
                except FileExistsError:
                    raise
                except OSError:
                    # Recheck before falling back on filesystems without hard links.
                    _require_absent(path)
            tmp_path.replace(path)
            tmp_path = None

        yield publish
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def _atomic_write_replace(path: Path, raw: bytes) -> None:
    with _staged_file(path, raw) as publish:
        publish(exclusive=False)


def _require_absent(path: Path) -> None:
    if path.exists() or path.is_symlink():
        raise FileExistsError(path)


def _publish_staged_files(items: list[tuple[Path, bytes]], before_publish=None) -> None:
    for dst, _ in items:
        _require_absent(dst)
    published: list[Path] = []
    try:
        with ExitStack() as stack:
            staged = [(stack.enter_context(_staged_file(dst, raw)), dst) for dst, raw in items]
            if before_publish is not None:
                before_publish()
            for publish, dst in staged:
                publish()
                published.append(dst)
    except BaseException:
        with ExitStack() as rollback:
            for dst in published:
                rollback.callback(dst.unlink, missing_ok=True)
        raise


def _atomic_write_exclusive(path: Path, raw: bytes) -> None:
    _publish_staged_files([(path, raw)])


def _json_bytes(record: dict) -> bytes:
    return json.dumps(record, ensure_ascii=False, allow_nan=False).encode("utf-8")


def write_json_exclusive(path: Path, record: dict) -> None:
    _atomic_write_exclusive(path, _json_bytes(record))


def read_wav_float32(path: Path) -> tuple[np.ndarray, int]:
    """Read a local WAV file into mono float32 [-1, 1] plus sample rate."""
    raw = read_bounded(path, MAX_AUDIO_BYTES)
    try:
        with wave.open(io.BytesIO(raw), "rb") as w:
            channels = w.getnchannels()
            sampwidth = w.getsampwidth()
            rate = w.getframerate()
            frames = w.getnframes()
            comptype = w.getcomptype()
            checked(comptype == "NONE" and channels in (1, 2) and rate >= 8000 and frames > 0,
                    f"Unsupported WAV parameters in {path.name}")
            pcm = w.readframes(frames)
            checked(len(pcm) == frames * channels * sampwidth, f"Truncated WAV: {path.name}")
        if sampwidth == 2:
            data = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        elif sampwidth == 3:
            b = np.frombuffer(pcm, dtype=np.uint8).reshape(-1, 3)
            vals = (b[:, 0].astype(np.int32)
                    | (b[:, 1].astype(np.int32) << 8)
                    | (b[:, 2].astype(np.int32) << 16))
            vals = np.where(vals >= 0x800000, vals - 0x1000000, vals)
            data = vals.astype(np.float32) / 8388608.0
        elif sampwidth == 4:
            data = np.frombuffer(pcm, dtype="<i4").astype(np.float32) / 2147483648.0
        else:
            raise ValueError(f"Unsupported WAV sample width: {sampwidth}")
        if channels == 2:
            data = data.reshape(-1, 2).mean(axis=1, dtype=np.float32)
        return data, rate
    except wave.Error:
        import soundfile as sf
        data, rate = sf.read(io.BytesIO(raw), dtype="float32", always_2d=False)
        data = np.asarray(data, dtype=np.float32)
        if data.ndim == 2:
            data = data.mean(axis=1, dtype=np.float32)
        return data, int(rate)


def verify_wav_mono_24k_pcm16(path: Path) -> dict:
    """Validate that a WAV file on disk is strictly mono 24 kHz 16-bit PCM."""
    raw = read_bounded(path, MAX_AUDIO_BYTES)
    try:
        with wave.open(io.BytesIO(raw), "rb") as w:
            channels = w.getnchannels()
            sampwidth = w.getsampwidth()
            rate = w.getframerate()
            frames = w.getnframes()
            checked(
                w.getcomptype() == "NONE" and channels == TARGET_CHANNELS and sampwidth == 2
                and rate == TARGET_RATE and frames > 0,
                f"WAV must be mono {TARGET_RATE} Hz PCM16: {path.name}",
            )
            pcm = w.readframes(frames)
            checked(len(pcm) == frames * channels * sampwidth, f"Truncated WAV: {path.name}")
    except (wave.Error, EOFError) as exc:
        raise ValueError(f"Invalid or truncated WAV: {path.name}") from exc
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    checked(len(samples) == frames and bool(np.all(np.isfinite(samples))), f"Invalid WAV samples: {path.name}")
    return {
        "rate": rate,
        "channels": channels,
        "sampwidth": sampwidth,
        "frames": frames,
        "durationMs": round(frames * 1000 / rate),
        "sha256": sha256_bytes(raw),
    }


def resample_to_24k(signal: np.ndarray, src_rate: int) -> np.ndarray:
    """Convert mono float32 signal from src_rate to TARGET_RATE (24 kHz)."""
    x = np.asarray(signal, dtype=np.float32)
    if x.ndim == 2:
        x = x.mean(axis=1, dtype=np.float32)
    else:
        x = x.reshape(-1)
    checked(len(x) > 0 and np.all(np.isfinite(x)), "Invalid non-finite or empty audio signal")
    if src_rate == TARGET_RATE:
        return x.astype(np.float32, copy=True)
    g = math.gcd(TARGET_RATE, int(src_rate))
    up = TARGET_RATE // g
    down = int(src_rate) // g
    try:
        from scipy.signal import resample_poly
        return resample_poly(x, up, down).astype(np.float32)
    except ImportError:
        # Pure-numpy windowed-sinc rational resampler fallback (zero external deps).
        n_out = max(1, round(len(x) * TARGET_RATE / src_rate))
        positions = np.arange(n_out, dtype=np.float64) * (src_rate / TARGET_RATE)
        cutoff = min(1.0, TARGET_RATE / src_rate) * 0.92
        half = 12
        offsets = np.arange(-half, half + 1, dtype=np.int64)
        base = np.floor(positions).astype(np.int64)
        frac = positions - base
        idx = base[:, None] + offsets[None, :]
        valid = (idx >= 0) & (idx < len(x))
        clipped = np.clip(idx, 0, len(x) - 1)
        dist = offsets[None, :] - frac[:, None]
        # Blackman-windowed sinc kernel
        win = 0.42 + 0.5 * np.cos(math.pi * dist / (half + 1)) + 0.08 * np.cos(2 * math.pi * dist / (half + 1))
        win = np.where(np.abs(dist) <= half + 1, win, 0.0)
        kernel = np.sinc(cutoff * dist) * cutoff * win * valid
        denom = np.sum(kernel, axis=1)
        denom = np.where(np.abs(denom) > 1e-12, denom, 1.0)
        out = np.sum(x[clipped].astype(np.float64) * kernel, axis=1) / denom
        return out.astype(np.float32)


def _biquad_filter(x: np.ndarray, b: tuple[float, float, float], a: tuple[float, float, float]) -> np.ndarray:
    """Direct Form II Transposed biquad filter in pure numpy/Python for K-weighting fallback."""
    b0, b1, b2 = b
    _, a1, a2 = a
    y = np.empty_like(x, dtype=np.float64)
    z1 = 0.0
    z2 = 0.0
    for i in range(len(x)):
        xi = float(x[i])
        yi = b0 * xi + z1
        z1 = b1 * xi - a1 * yi + z2
        z2 = b2 * xi - a2 * yi
        y[i] = yi
    return y


def _k_weight_fallback(x: np.ndarray, rate: int) -> np.ndarray:
    """ITU-R BS.1770-4 two-stage K-weighting filter (bilinear transform for arbitrary rate)."""
    # Stage 1: +4 dB high-shelf pre-filter (~1681.97 Hz)
    db = 3.999843853973347
    f0 = 1681.974450955533
    q = 0.7071752369554196
    k = math.tan(math.pi * f0 / rate)
    vh = 10.0 ** (db / 20.0)
    vb = vh ** 0.4996667741545416
    a0 = 1.0 + k / q + k * k
    b_shelf = ((vh + vb * k / q + k * k) / a0, 2.0 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0)
    a_shelf = (1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0)

    # Stage 2: RLB high-pass filter (~38.135 Hz)
    f_hp = 38.13547087602444
    q_hp = 0.5003270373238773
    k2 = math.tan(math.pi * f_hp / rate)
    a0_hp = 1.0 + k2 / q_hp + k2 * k2
    b_hp = (1.0 / a0_hp, -2.0 / a0_hp, 1.0 / a0_hp)
    a_hp = (1.0, 2.0 * (k2 * k2 - 1.0) / a0_hp, (1.0 - k2 / q_hp + k2 * k2) / a0_hp)

    try:
        from scipy.signal import lfilter
        y = lfilter(b_shelf, a_shelf, x.astype(np.float64))
        return lfilter(b_hp, a_hp, y)
    except ImportError:
        y = _biquad_filter(x.astype(np.float64), b_shelf, a_shelf)
        return _biquad_filter(y, b_hp, a_hp)


def measure_lufs(signal: np.ndarray, rate: int = TARGET_RATE) -> float:
    """Measure integrated ITU-R BS.1770-4 loudness (LUFS)."""
    x = np.asarray(signal, dtype=np.float64).reshape(-1)
    if len(x) == 0 or float(np.max(np.abs(x))) < 1e-7:
        return -float("inf")
    try:
        import pyloudnorm as pyln
        if len(x) >= int(0.4 * rate):
            meter = pyln.Meter(rate)
            val = float(meter.integrated_loudness(x))
            if math.isfinite(val):
                return val
    except ImportError:
        pass
    kw = _k_weight_fallback(x, rate)
    block = max(1, int(round(0.4 * rate)))
    hop = max(1, int(round(0.1 * rate)))
    if len(kw) < block:
        ms = float(np.mean(kw * kw))
        return -0.691 + 10.0 * math.log10(max(ms, 1e-12))
    energies = []
    for start in range(0, len(kw) - block + 1, hop):
        seg = kw[start:start + block]
        energies.append(float(np.mean(seg * seg)))
    energies_arr = np.asarray(energies, dtype=np.float64)
    l_blocks = -0.691 + 10.0 * np.log10(np.maximum(energies_arr, 1e-12))
    abs_mask = l_blocks > -70.0
    if not np.any(abs_mask):
        return -0.691 + 10.0 * math.log10(max(float(np.mean(kw * kw)), 1e-12))
    ungated = -0.691 + 10.0 * math.log10(float(np.mean(energies_arr[abs_mask])))
    rel_mask = abs_mask & (l_blocks > ungated - 10.0)
    gated = energies_arr[rel_mask] if np.any(rel_mask) else energies_arr[abs_mask]
    return -0.691 + 10.0 * math.log10(max(float(np.mean(gated)), 1e-12))


def true_peak_envelope(x: np.ndarray) -> np.ndarray:
    """Maximum absolute 4x reconstructed level in each sample interval."""
    try:
        from scipy.signal import resample_poly
        return np.max(np.abs(resample_poly(x, 4, 1)).reshape(-1, 4), axis=1)
    except ImportError:
        # Polyphase windowed sinc for NumPy-only installations.
        t = np.arange(-40, 41) / 4
        kernel = np.sinc(t) * np.kaiser(len(t), 5)
        kernel *= 4 / kernel.sum()
        return np.maximum.reduce([
            np.abs(np.convolve(x, kernel[i::4], "full")[10:10 + len(x)])
            for i in range(4)
        ])


def limit_true_peak(x: np.ndarray, rate: int, ceiling: float) -> np.ndarray:
    # Look ahead 4 ms. Smooth the gain over 4 ms inside the peak hold,
    # so the full reduction is in effect before each transient arrives.
    radius = max(1, round(rate * 0.004))
    for _ in range(2):
        peaks = true_peak_envelope(x)
        if peaks.max() <= ceiling * 0.998:
            break
        padded = np.pad(peaks, radius, mode="edge")
        held = np.lib.stride_tricks.sliding_window_view(padded, 2 * radius + 1).max(axis=1)
        gain = (ceiling * 0.995) / np.maximum(held, ceiling * 0.995)
        half = radius // 2
        smooth = np.convolve(np.pad(gain, half, mode="edge"), np.ones(2 * half + 1) / (2 * half + 1), "valid")
        x = x * smooth
    return x


def pcm16(signal: np.ndarray) -> np.ndarray:
    return np.clip(np.round(signal.astype(np.float32) * 32768.0), -32768, 32767).astype("<i2")


def audio_levels(x: np.ndarray, rate: int) -> dict:
    loudness = measure_lufs(x, rate)
    peak = float(true_peak_envelope(x).max())
    return {"lufsAfter": loudness if math.isfinite(loudness) else None,
            "truePeakDbtp": 20 * math.log10(max(peak, 1e-9))}


def normalize_lufs(
    signal: np.ndarray,
    rate: int = TARGET_RATE,
    target_lufs: float = TARGET_LUFS,
    peak_ceiling: float = PEAK_CEILING_LINEAR,
) -> tuple[np.ndarray, dict]:
    """Loudness-normalize mono signal to target_lufs with peak limiting ceiling."""
    x = np.asarray(signal, dtype=np.float32).reshape(-1)
    checked(len(x) >= int(0.08 * rate) and len(x) <= 120 * rate and bool(np.all(np.isfinite(x))),
            "Check generated duration or samples (must be 0.08s..120s finite audio)")
    peak_before = float(np.max(np.abs(x)))
    checked(peak_before >= 1e-4, "Empty or silent recording")
    lufs_before = measure_lufs(x, rate)
    checked(math.isfinite(lufs_before), "Cannot measure generated audio")
    y = x.astype(np.float64)
    correction = target_lufs - lufs_before
    for _ in range(3):
        limited = limit_true_peak(y * 10 ** (correction / 20), rate, peak_ceiling)
        y = pcm16(limited).astype(np.float32) / 32768.0
        levels = audio_levels(y, rate)
        checked(levels["lufsAfter"] is not None, "Silent PCM16 output")
        correction = target_lufs - levels["lufsAfter"]
        if abs(correction) < 0.1:
            break
    checked(levels["truePeakDbtp"] <= 20 * math.log10(peak_ceiling), "True peak exceeds ceiling")
    return y, {
        "lufsBefore": round(lufs_before, 3),
        "peakDbfs": round(20 * math.log10(float(np.max(np.abs(y)))), 3),
        **levels,
    }


def _encode_wav_mono_24k_pcm16(signal: np.ndarray) -> tuple[bytes, dict]:
    x = np.asarray(signal, dtype=np.float32).reshape(-1)
    checked(len(x) > 0 and bool(np.all(np.isfinite(x))), "Cannot write empty or non-finite WAV")
    pcm = pcm16(x)
    checked(bool(np.any(pcm != 0)), "Normalized PCM16 WAV would be silent")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(TARGET_CHANNELS)
        w.setsampwidth(2)
        w.setframerate(TARGET_RATE)
        w.writeframes(pcm.tobytes())
    raw = buf.getvalue()
    return raw, {
        "rate": TARGET_RATE,
        "channels": TARGET_CHANNELS,
        "frames": len(pcm),
        "durationMs": round(len(pcm) * 1000 / TARGET_RATE),
        "sha256": sha256_bytes(raw),
    }


def write_wav_mono_24k_pcm16(path: Path, signal: np.ndarray) -> dict:
    raw, info = _encode_wav_mono_24k_pcm16(signal)
    _atomic_write_exclusive(path, raw)
    return info


def load_plan(work: Path) -> list[dict]:
    rows = json.loads(read_bounded(work / "render.json", 64 * 1024 * 1024))
    checked(isinstance(rows, list) and len(rows) > 0, "Missing rendering jobs")
    seen = set()
    for row in rows:
        checked(
            isinstance(row, dict)
            and bool(ID_RE.fullmatch(str(row.get("takeId", ""))))
            and row["takeId"] not in seen
            and row.get("voiceId") in ANCHORS
            and bool(str(row.get("text", "")).strip()),
            "Invalid rendering job",
        )
        seen.add(row["takeId"])
    return rows


def load_origin(work: Path) -> dict:
    doc = json.loads(read_bounded(work / "render-origin.json", 32768))
    checked(
        doc.get("format") == "voice-render-1"
        and bool(RENDER_ID_RE.fullmatch(str(doc.get("renderId", ""))))
        and doc.get("jobsSha256") == sha256_bytes(read_bounded(work / "jobs.json", 64 * 1024 * 1024))
        and doc.get("renderSha256") == sha256_bytes(read_bounded(work / "render.json", 64 * 1024 * 1024)),
        "Work or rendering plan changed. Prepare a new workspace.",
    )
    return doc


def anchor_name(key: str) -> str:
    checked(bool(re.fullmatch(r"[a-z_]+(?::[a-z0-9_-]+)?", key)), "Invalid anchor ID")
    return key.replace(":", ".") + ".wav"


def anchor_key(row: dict, available: dict) -> str:
    mood = f"{row['voiceId']}:{row['emotion']}"
    return mood if mood in available else row["voiceId"]


def anchor_inputs(args, rows):
    def assignments(option):
        values = {}
        for item in getattr(args, option, []) or []:
            key, sep, value = item.partition("=")
            checked(sep and value.strip() and key not in values, f"Invalid or duplicate --{option.replace('_', '-')}")
            values[key] = value.strip()
        return values

    sources = {k: Path(v) for k, v in assignments("anchor").items()}
    texts = assignments("anchor_text")
    files = assignments("anchor_text_file")
    voices = {row["voiceId"] for row in rows}
    roles = {f"{row['voiceId']}:{row['emotion']}" for row in rows}
    checked(sources.keys() <= voices | roles, "Anchor does not match a planned voice or mood")
    keys = voices | sources.keys()
    checked((texts.keys() | files.keys()) <= keys and not texts.keys() & files.keys(),
            "Unexpected or duplicate anchor transcript")
    for key in sorted(keys):
        name = anchor_name(key)
        if key not in sources and args.anchor_dir is not None:
            sources[key] = args.anchor_dir / name
        ref = sources.get(key, args.work / "anchors" / name)
        required = args.backend in ("qwen3-tts", "cosyvoice2-yue")
        if required or args.backend == "cosyvoice3-yue" or key in sources:
            checked(ref.is_file() and not ref.is_symlink(), f"Missing reference WAV for {key}")
        if key not in texts:
            path = Path(files[key]) if key in files else ref.with_suffix(".txt")
            if key in files or (required and path.is_file()):
                texts[key] = read_bounded(path, 65536).decode("utf-8-sig").strip()
        if required or key in texts:
            checked(bool(texts.get(key)), f"Supply --anchor-text or --anchor-text-file for {key}")
    return sources, texts


def anchors_for(work: Path, voices: list[str]) -> dict[str, str]:
    values = {}
    for v in voices:
        anchor_path = work / "anchors" / anchor_name(v)
        info = verify_wav_mono_24k_pcm16(anchor_path)
        values[v] = info["sha256"]
    checked(len(set(values.values())) == len(values), "Voices require distinct reference recordings")
    return values


def verify_anchors(work: Path, rows: list[dict], batch: dict) -> None:
    voices = {row["voiceId"] for row in rows}
    roles = {f"{row['voiceId']}:{row['emotion']}" for row in rows}
    keys = set(batch["anchors"])
    checked(voices <= keys <= voices | roles and batch["anchors"] == anchors_for(work, sorted(keys)),
            "Voice references changed. Prepare a new workspace.")


def build_receipt(batch_sha: str, row: dict, anchor_sha: str, wav_sha: str) -> dict:
    return {
        "format": "voice-take-1",
        "batchSha256": batch_sha,
        "takeId": row["takeId"],
        "voiceId": row["voiceId"],
        "personality": row["personality"],
        "emotion": row["emotion"],
        "textSha256": sha256_bytes(row["text"].encode("utf-8")),
        "instructionSha256": sha256_bytes(row["instruction"].encode("utf-8")),
        "anchorSha256": anchor_sha,
        "sha256": wav_sha,
    }


def pending_rows(work: Path, rows: list[dict], batch: dict | None) -> list[dict]:
    receipts = work / "render-receipts"
    if batch is None:
        checked(not receipts.exists(), "Incomplete rendering batch")
    else:
        checked(not receipts.exists() or (receipts.is_dir() and not receipts.is_symlink()),
                "Incomplete rendering batch")
    batch_sha = sha256_bytes(read_bounded(work / "render-origin.json", 32768))
    pending = []
    for row in rows:
        wav_path = work / "takes" / f"{row['takeId']}.wav"
        proof_path = receipts / f"{row['takeId']}.json"
        checked(
            not wav_path.with_suffix(".mp3").exists()
            and not wav_path.is_symlink()
            and not proof_path.is_symlink(),
            "Use an independent workspace for external audio",
        )
        if not wav_path.exists() and not proof_path.exists() and not wav_path.with_suffix(".segments.json").exists():
            pending.append(row)
            continue
        try:
            info = verify_wav_mono_24k_pcm16(wav_path)
            proof = json.loads(read_bounded(proof_path, 4096))
            if batch and batch.get("truePeakLimitDbtp") is not None:
                for field in ("lufsAfter", "truePeakDbtp"):
                    checked(math.isfinite(proof.pop(field)), "Invalid audio measurement")
            valid = bool(batch) and proof == build_receipt(
                batch_sha, row, batch["anchors"][anchor_key(row, batch["anchors"])], info["sha256"]
            )
        except (ValueError, OSError, KeyError, TypeError):
            valid = False
        checked(valid, "Unverified or changed WAV. Check the original take and its receipt: " + row["takeId"])
    return pending


def gguf_assets(args):
    if args.backend != "voxcpm2-cuda":
        return None
    files = list(args.model_dir.resolve().glob("*.gguf"))
    binary = getattr(args, "llama_bin", None)
    if not files and not binary:
        return None
    models = [p for p in files if not p.name.lower().startswith("mmproj")]
    projectors = [p for p in files if p.name.lower().startswith("mmproj")]
    checked(len(models) == len(projectors) == 1, "Expected one GGUF model and one mmproj*.gguf")
    binary = binary or Path(__file__).resolve().parents[2] / "artifacts/tts-models/llama-cuda/llama-tts.exe"
    checked(args.device in ("cpu", "cuda"), "llama-tts supports CPU or CUDA")
    assets = (binary.resolve(), models[0], projectors[0])
    checked(all(p.is_file() and p.stat().st_size for p in assets), "Missing llama-tts executable or GGUF")
    return assets


def file_digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _local_model_dir(path: Path) -> Path:
    checked(path is not None and not REMOTE_PATH_RE.match(str(path)),
            "Supply a local offline --model-dir")
    checked(path.is_dir(), f"Model directory does not exist: {path}")
    return path.resolve()


def _resolve_rvc_checkpoint(model_dir: Path, explicit_checkpoint: Path | None = None) -> Path:
    model_dir = _local_model_dir(model_dir)

    def valid(path):
        return path.suffix.lower() in (".pth", ".onnx") and not path.is_symlink() and path.is_file()

    if explicit_checkpoint is not None:
        path = Path(explicit_checkpoint)
        checked(not REMOTE_PATH_RE.match(str(explicit_checkpoint))
                and valid(path), "Expected a local non-symlink .pth/.onnx --rvc-checkpoint")
    else:
        weights = [p for p in model_dir.iterdir() if valid(p)]
        checked(weights, f"Missing RVC .pth/.onnx checkpoint in {model_dir}")
        checked(len(weights) == 1, "Ambiguous RVC checkpoints, pass --rvc-checkpoint")
        path = weights[0]
    checked(path.stat().st_size > 0, "Empty RVC checkpoint")
    return path.resolve()


def _resolve_hk_speakers(args, rows) -> dict[str, str]:
    voices = {row["voiceId"] for row in rows}
    speaker = str(getattr(args, "hk_speaker", HK_SPEAKER) or "").strip()
    overrides = {}
    for entry in getattr(args, "hk_voice_speaker", None) or []:
        voice, sep, value = entry.partition("=")
        voice, value = voice.strip(), value.strip()
        checked(sep and voice and value, "Expected --hk-voice-speaker VOICE=SPEAKER")
        checked(voice in voices, f"Unknown HK voice: {voice}")
        checked(voice not in overrides, f"Duplicate HK voice: {voice}")
        overrides[voice] = value
    resolved = {voice: overrides.get(voice, speaker) for voice in sorted(voices)}
    checked(all(resolved.values()), "Supply a non-empty --hk-speaker")
    if len(set(resolved.values())) < len(resolved):
        checked(getattr(args, "allow_shared_hk_speaker", False),
                f"Distinct voices share the same HK speaker: {resolved}. Supply distinct "
                "--hk-voice-speaker VOICE=SPEAKER mappings or pass --allow-shared-hk-speaker")
        warnings.warn(f"Multiple voices intentionally share one HK speaker: {resolved}", UserWarning, stacklevel=2)
    return resolved


def _safetensors_fingerprint(path: Path, full_hash_limit: int = 8 * 1024 * 1024) -> dict:
    """Hash small weights fully and sample large checkpoints without relying on mtime."""
    checked(not path.is_symlink() and path.is_file(), f"Missing or linked weights: {path.name}")
    size = path.stat().st_size
    checked(size > 0, f"Empty weights: {path.name}")
    if size <= full_hash_limit:
        return {"size": size, "mode": "full", "sha256": file_digest(path)}

    mib = 1024 * 1024
    digest = hashlib.sha256(size.to_bytes(8, "little"))
    with path.open("rb") as stream:
        prefix = stream.read(8)
        header_len = int.from_bytes(prefix, "little")
        if 0 < header_len <= min(64 * mib, size - 8):
            digest.update(prefix)
            digest.update(stream.read(header_len))
            digest.update(stream.read(mib))
        else:
            stream.seek(0)
            digest.update(stream.read(2 * mib))
        for offset in (size // 2, max(0, size - mib)):
            stream.seek(offset)
            digest.update(stream.read(mib))
    return {"size": size, "mode": "header+sample", "sha256": digest.hexdigest()}


def compute_config_sha(args: argparse.Namespace, text_hashes=None) -> str:
    """Compute deterministic provenance configSha256 for the selected backend and parameters."""
    payload: dict = {
        "backend": args.backend,
        "targetRate": TARGET_RATE,
        "targetChannels": TARGET_CHANNELS,
        "targetLufs": float(args.target_lufs),
        "truePeakLimitDbtp": PEAK_CEILING_DBFS,
        "limiter": "lookahead-4x-v1",
    }
    if args.backend in TTS_BACKENDS:
        model_dir = _local_model_dir(args.model_dir)
        if text_hashes is None and args.backend not in ("cosyvoice3-yue", "hk-qwen3-tts"):
            _, texts = anchor_inputs(args, load_plan(args.work))
            text_hashes = {k: sha256_bytes(v.encode()) for k, v in texts.items()}
        payload["anchorTextSha256"] = text_hashes or {}
        candidates = ("config.json", "cosyvoice2.yaml", "cosyvoice.yaml", "generation_config.json")
        if args.backend == "cosyvoice3-yue":
            candidates = ("cosyvoice3.yaml",) + candidates
            payload["cosyNoFrontend"] = getattr(args, "cosy_no_frontend", False)
            payload["instruct"] = COSY3_INSTRUCT
        elif args.backend == "hk-qwen3-tts":
            candidates = ("config.json",)
            payload["hkSpeaker"] = str(getattr(args, "hk_speaker", HK_SPEAKER) or "").strip()
            payload["hkSpeakers"] = _resolve_hk_speakers(args, load_plan(args.work))
            if getattr(args, "allow_shared_hk_speaker", False):
                payload["allowSharedHkSpeaker"] = True
            payload["maxChunkChars"] = HK_CHUNK_CHARS
            adapter = model_dir / "adapter_config.json"
            if adapter.is_file():
                payload["adapterConfigSha256"] = file_digest(adapter)
            weights = model_dir / "model.safetensors"
            index = model_dir / "model.safetensors.index.json"
            if weights.exists() or weights.is_symlink():
                payload["modelWeights"] = _safetensors_fingerprint(weights)
            elif index.exists() or index.is_symlink():
                payload["modelWeights"] = {
                    "indexSha256": sha256_bytes(read_bounded(index, 16 * 1024 * 1024)),
                    "shards": {p.name: _safetensors_fingerprint(p)
                               for p in sorted(model_dir.glob("model-*.safetensors"))},
                }
            adapter_weights = model_dir / "adapter_model.safetensors"
            if adapter_weights.exists() or adapter_weights.is_symlink():
                payload["adapterWeights"] = _safetensors_fingerprint(adapter_weights)
        assets = gguf_assets(args)
        if assets:
            payload["llamaTtsSha256"], payload["modelSha256"], payload["mmprojSha256"] = map(file_digest, assets)
            payload["device"] = args.device
        else:
            for candidate in candidates:
                cfg = model_dir / candidate
                if cfg.is_file():
                    payload["modelConfigFile"] = candidate
                    payload["modelConfigSha256"] = sha256_bytes(read_bounded(cfg.resolve(), 4 * 1024 * 1024))
                    break
            checked("modelConfigSha256" in payload, f"Missing model config file in {model_dir}")
    elif args.backend == "human-rvc":
        checked(args.input_dir is not None, "Supply --input-dir with native HK Cantonese human WAV recordings")
        checked(args.model_dir is not None, "Supply --model-dir with local offline RVC v2 checkpoint")
        checked(-12.0 <= float(args.rvc_pitch) <= 12.0, "RVC pitch shift must be in [-12, +12] semitones")
        checked(-2.0 <= float(args.rvc_formant) <= 2.0, "RVC formant shift must be in [-2.0, +2.0]")
        checked(args.rvc_f0_method in ("rmvpe", "fcpe", "crepe", "harvest"), "Unsupported RVC f0 method")
        checkpoint = _resolve_rvc_checkpoint(args.model_dir, getattr(args, "rvc_checkpoint", None))
        payload["rvcCheckpointName"] = checkpoint.name
        payload["rvcCheckpointSha256"] = file_digest(checkpoint)
        rvc_cfg = args.model_dir / "config.json"
        if rvc_cfg.is_file():
            payload["rvcConfigSha256"] = sha256_bytes(read_bounded(rvc_cfg.resolve(), 4 * 1024 * 1024))
        payload["rvcPitch"] = float(args.rvc_pitch)
        payload["rvcFormant"] = float(args.rvc_formant)
        payload["rvcFormantEngine"] = _dsp_engine_provenance() if float(args.rvc_formant) != 0.0 else "none"
        payload["rvcF0Method"] = args.rvc_f0_method
        payload["rvcIndexRate"] = float(args.rvc_index_rate)
    elif args.backend == "mascot-dsp":
        checked(args.input_dir is not None, "Supply --input-dir with human WAV recordings")
        pitch, formant = _mascot_params(args)
        payload.update(mascotPitch=pitch, mascotFormant=formant, mascotEngine=_dsp_engine())
        if payload["mascotEngine"] == "ffmpeg":
            payload["mascotFilter"] = "rubberband" if _has_rubberband(_ffmpeg_path()) else "asetrate+atempo"
    elif args.backend == "human-ingest":
        checked(args.input_dir is not None, "Supply --input-dir with native HK Cantonese human WAV recordings")
        payload["humanIngestVersion"] = "1"
    if args.source_map is not None:
        payload["sourceMapSha256"] = sha256_bytes(read_bounded(args.source_map.resolve(), 16 * 1024 * 1024))
    return sha256_bytes(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8"))


def _resolve_human_source(input_dir: Path, row: dict, source_map: dict[str, str] | None) -> Path:
    base = input_dir.resolve()
    checked(base.is_dir() and not base.is_symlink(), "Invalid --input-dir")
    if source_map is not None:
        rel = source_map.get(row["takeId"])
        checked(isinstance(rel, str) and bool(rel.strip()) and ".." not in Path(rel).parts,
                f"Missing or invalid source-map entry for take {row['takeId']}")
        candidate = (base / rel).resolve()
    else:
        candidate = (base / f"{row['takeId']}.wav").resolve()
    checked(base in candidate.parents and candidate.is_file() and not candidate.is_symlink(),
            f"Missing human recording for take {row['takeId']}: {candidate.name}")
    return candidate


def _enforce_offline_env() -> None:
    os.environ.update(
        HF_HUB_OFFLINE="1",
        TRANSFORMERS_OFFLINE="1",
        HF_HUB_DISABLE_TELEMETRY="1",
        MODELSCOPE_CACHE=os.environ.get("MODELSCOPE_CACHE", ""),
    )


def _check_torch_device_available(torch_mod, device: str, backend_name: str) -> None:
    if device == "cuda":
        checked(bool(torch_mod.cuda.is_available()), f"{backend_name} requested --device cuda but CUDA is unavailable")
    elif device == "mps":
        mps = getattr(getattr(torch_mod, "backends", None), "mps", None)
        checked(mps is not None and bool(mps.is_available()),
                f"{backend_name} requested --device mps but MPS is unavailable")


def _extract_concrete_device(obj) -> str | None:
    def device_type(value):
        dev = getattr(value, "device", None)
        name = dev if isinstance(dev, str) else getattr(dev, "type", None)
        return name.split(":", 1)[0] if isinstance(name, str) else None

    actual = device_type(obj)
    params_fn = getattr(obj, "parameters", None)
    if actual is not None or not callable(params_fn):
        return actual
    try:
        first = next(iter(params_fn()), None)
    except TypeError:
        return None
    return device_type(first)


def _verify_cosyvoice_device(model, requested_device: str, backend_name: str) -> None:
    for obj in (model, getattr(model, "model", None)):
        actual = _extract_concrete_device(obj)
        if actual is not None and actual.lower() != requested_device.lower():
            raise RuntimeError(
                f"{backend_name} loaded on '{actual}' instead of requested --device '{requested_device}'"
            )


def _construct_cosyvoice(cls, torch_mod, device, backend_name, *args, **kwargs):
    _check_torch_device_available(torch_mod, device, backend_name)
    try:
        param = inspect.signature(cls).parameters.get("device")
    except (TypeError, ValueError):
        param = None
    if param is not None and param.kind in (inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY):
        kwargs["device"] = device
    model = cls(*args, **kwargs)
    _verify_cosyvoice_device(model, device, backend_name)
    return model


def _load_cosyvoice2_backend(args: argparse.Namespace) -> SimpleNamespace:
    """Apache-2.0 CosyVoice2-Yue offline backend (ASLP-lab/Cosyvoice2-Yue-ZoengJyutGaai)."""
    _enforce_offline_env()
    from cosyvoice.cli.cosyvoice import CosyVoice2
    import torch

    model = _construct_cosyvoice(
        CosyVoice2, torch, args.device, "CosyVoice2-Yue", str(args.model_dir.resolve()),
        load_jit=False, load_trt=False, fp16=False,
    )
    rate = int(getattr(model, "sample_rate", TARGET_RATE))

    def synthesize(text: str, instruction: str, key: str, ref: Path | None = None, row: dict | None = None) -> tuple[np.ndarray, int]:
        seed = int(hashlib.sha256(key.encode("utf-8")).hexdigest()[:7], 16)
        torch.manual_seed(seed)
        if args.device == "cuda" and torch.cuda.is_available():
            torch.cuda.manual_seed_all(seed)
        checked(ref is not None and ref.is_file(), "CosyVoice2-Yue requires a per-voice reference anchor WAV")
        chunks = []
        stream = model.inference_zero_shot(text, row["anchorText"], str(ref), stream=False, text_frontend=False)
        for out in stream:
            tensor = out["tts_speech"] if isinstance(out, dict) else out
            chunks.append(tensor.detach().cpu().numpy().reshape(-1).astype(np.float32))
        checked(bool(chunks), "CosyVoice2-Yue produced no audio")
        return np.concatenate(chunks), rate

    return SimpleNamespace(rate=rate, synthesize=synthesize, needs_anchor_synth=False)


def _load_cosyvoice3_backend(args: argparse.Namespace) -> SimpleNamespace:
    _enforce_offline_env()
    # AutoModel selects older YAML files first in a mixed model directory.
    try:
        from cosyvoice.cli.cosyvoice import CosyVoice3 as Model
    except ImportError:
        from cosyvoice.cli.cosyvoice import AutoModel as Model
    import torch

    model = _construct_cosyvoice(
        Model, torch, args.device, "CosyVoice3", model_dir=str(_local_model_dir(args.model_dir))
    )
    rate = int(getattr(model, "sample_rate", TARGET_RATE))
    frontend = not getattr(args, "cosy_no_frontend", False)

    def synthesize(text, instruction, key, ref=None, row=None):
        checked(ref is not None and ref.is_file(), "CosyVoice3 requires a reference WAV")
        seed = int(hashlib.sha256(key.encode()).hexdigest()[:7], 16)
        torch.manual_seed(seed)
        if args.device == "cuda" and torch.cuda.is_available():
            torch.cuda.manual_seed_all(seed)
        stream = model.inference_instruct2(text, COSY3_INSTRUCT, str(ref), stream=False, text_frontend=frontend)
        chunks = []
        for item in stream:
            audio = item["tts_speech"] if isinstance(item, dict) else item
            if hasattr(audio, "detach"):
                audio = audio.detach().cpu().numpy()
            chunks.append(np.asarray(audio, dtype=np.float32).reshape(-1))
        checked(chunks, "CosyVoice3 produced no audio")
        return np.concatenate(chunks), rate

    return SimpleNamespace(rate=rate, synthesize=synthesize, needs_anchor_synth=False)


def _trim_hk_chunk(signal, rate):
    x = np.asarray(signal, dtype=np.float32).reshape(-1)
    checked(x.size and np.isfinite(x).all(), "Invalid HK Qwen audio")
    active = np.flatnonzero(np.abs(x) > max(1e-5, np.abs(x).max() * 0.001))
    checked(active.size, "Silent HK Qwen chunk")
    margin = math.ceil(rate * 0.040)
    x = x[max(0, active[0] - margin):active[-1] + 1 + margin].copy()
    fade = min(round(rate * 0.005), len(x) // 2)
    if fade:
        ramp = np.linspace(0, 1, fade, dtype=np.float32)
        x[:fade] *= ramp
        x[-fade:] *= ramp[::-1]
    return x


def _load_hk_qwen3_tts_backend(args: argparse.Namespace) -> SimpleNamespace:
    _enforce_offline_env()
    import torch
    from qwen_tts import Qwen3TTSModel

    speaker = str(getattr(args, "hk_speaker", HK_SPEAKER) or "").strip()
    work = getattr(args, "work", None)
    speakers = _resolve_hk_speakers(args, load_plan(work)) if work and (work / "render.json").is_file() else {}
    checked(speakers or speaker, "Supply a non-empty --hk-speaker")
    model = Qwen3TTSModel.from_pretrained(
        str(_local_model_dir(args.model_dir)), dtype=torch.bfloat16 if args.device == "cuda" else torch.float32,
        device_map=args.device, attn_implementation="sdpa", local_files_only=True,
    )

    def synthesize(text, instruction, key, ref=None, row=None):
        torch.manual_seed(int(hashlib.sha256(key.encode()).hexdigest()[:7], 16))
        parts = []
        rate = None
        chunks = chunk_cantonese_text(text)
        checked(bool(chunks), "No speakable text chunks for HK Qwen")
        voice = row["voiceId"] if isinstance(row, dict) else key.split(":", 1)[0]
        active = speakers.get(voice, speaker)
        checked(active, "Supply a non-empty --hk-speaker")
        for chunk in chunks:
            wavs, sr = model.generate_custom_voice(text=[chunk], speaker=[active], language=["chinese"])
            checked(sr > 0 and rate in (None, sr), "Inconsistent HK Qwen sample rate")
            rate = int(sr)
            audio = np.asarray(wavs[0], dtype=np.float32).reshape(-1)
            _check_tts_duration(args, chunk, audio, rate)
            if parts:
                parts.append(np.zeros(round(rate * 0.090), dtype=np.float32))
            parts.append(_trim_hk_chunk(audio, rate))
        return np.concatenate(parts), rate

    return SimpleNamespace(rate=TARGET_RATE, synthesize=synthesize, needs_anchor_synth=False)


def _load_qwen3_tts_backend(args: argparse.Namespace) -> SimpleNamespace:
    """Apache-2.0 Qwen3-TTS offline backend."""
    _enforce_offline_env()
    import torch
    from qwen_tts import Qwen3TTSModel

    dtype = torch.bfloat16 if args.device == "cuda" else torch.float32
    model = Qwen3TTSModel.from_pretrained(
        str(args.model_dir.resolve()), device_map=args.device, dtype=dtype, local_files_only=True
    )

    def synthesize(text: str, instruction: str, key: str, ref: Path | None = None, row: dict | None = None) -> tuple[np.ndarray, int]:
        seed = int(hashlib.sha256(key.encode("utf-8")).hexdigest()[:7], 16)
        torch.manual_seed(seed)
        checked(ref is not None and ref.is_file(), "Qwen Base cloning requires a reference WAV")
        wavs, sr = clone(text, ref, row["anchorText"])
        signal = np.asarray(wavs[0] if isinstance(wavs, (list, tuple)) else wavs, dtype=np.float32).reshape(-1)
        return signal, int(sr)

    clone = qwen_clone(model)
    return SimpleNamespace(rate=TARGET_RATE, synthesize=synthesize, needs_anchor_synth=False)


def qwen_clone(model):
    """Bind the Base clone interface once. **kwargs is not instruction support."""
    generate = model.generate_voice_clone
    params = inspect.signature(generate).parameters
    create = getattr(model, "create_voice_clone_prompt", None)
    reuse = (callable(create) and "voice_clone_prompt" in params
             and {"ref_audio", "ref_text"} <= inspect.signature(create).parameters.keys())
    languages = getattr(model, "get_supported_languages", lambda: None)() or []
    language = "Cantonese" if "cantonese" in {s.lower() for s in languages} else "Auto"
    prompts = {}

    def clone(text, ref, transcript):
        checked(bool(transcript.strip()), "Empty Qwen reference transcript")
        kwargs = {"text": text}
        if "language" in params:
            kwargs["language"] = language
        if reuse:
            key = (ref, transcript)
            if key not in prompts:
                prompts[key] = create(ref_audio=str(ref), ref_text=transcript)
            kwargs["voice_clone_prompt"] = prompts[key]
        else:
            checked({"ref_audio", "ref_text"} <= params.keys(), "Unsupported Qwen clone signature")
            kwargs.update(ref_audio=str(ref), ref_text=transcript)
        return generate(**kwargs)

    return clone


def _load_llama_tts(args, binary, model, projector):
    def synthesize(text, instruction, key, ref=None, row=None):
        seed = int(hashlib.sha256(key.encode()).hexdigest()[:7], 16)
        with tempfile.TemporaryDirectory(prefix="voxcpm2-") as tmp:
            output = Path(tmp) / "speech.wav"
            command = [str(binary), "-m", str(model), "-mm", str(projector),
                       "-ngl", "99" if args.device == "cuda" else "0"]
            if args.device == "cpu":
                command.append("--no-mmproj-offload")
            if ref is not None:
                command.extend(["--tts-speaker-file", str(ref.resolve())])
            command.extend(["--seed", str(seed), "-p", f"({instruction}){text}", "-o", str(output)])
            try:
                subprocess.run(command, cwd=tmp, check=True, capture_output=True, timeout=600)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
                # Do not dump the full command (which can include names) to logs.
                raise RuntimeError(f"llama-tts failed: {type(exc).__name__}") from None
            signal, rate = read_wav_float32(output)
            checked(rate >= 8000 and 0 < len(signal) <= 120 * rate and np.isfinite(signal).all(),
                    "Invalid llama-tts output")
            return signal, rate

    return SimpleNamespace(rate=TARGET_RATE, synthesize=synthesize, needs_anchor_synth=True)


def _load_voxcpm2_backend(args: argparse.Namespace) -> SimpleNamespace:
    """Local offline VoxCPM2 CUDA/CPU backend."""
    _enforce_offline_env()
    assets = gguf_assets(args)
    if assets:
        return _load_llama_tts(args, *assets)
    from voxcpm import VoxCPM
    import torch

    options = {"device": args.device, "optimize": False, "local_files_only": True, "load_denoiser": False}
    params = inspect.signature(VoxCPM.from_pretrained).parameters
    model = VoxCPM.from_pretrained(str(args.model_dir.resolve()), **{k: v for k, v in options.items() if k in params})
    rate = int(model.tts_model.sample_rate)

    def synthesize(text: str, instruction: str, key: str, ref: Path | None = None, row: dict | None = None) -> tuple[np.ndarray, int]:
        seed = int(hashlib.sha256(key.encode("utf-8")).hexdigest()[:7], 16)
        torch.manual_seed(seed)
        audio = model.generate(
            text=f"({instruction}){text}",
            reference_wav_path=str(ref) if ref else None,
            cfg_value=2.0,
            inference_timesteps=10,
            normalize=False,
            denoise=False,
        )
        return np.asarray(audio, dtype=np.float32).reshape(-1), rate

    return SimpleNamespace(rate=rate, synthesize=synthesize, needs_anchor_synth=True)


def _load_human_ingest_backend(args: argparse.Namespace) -> SimpleNamespace:
    """Ingest native HK Cantonese human WAV recordings directly into verified pack format."""
    input_dir = args.input_dir.resolve()
    source_map = json.loads(read_bounded(args.source_map.resolve(), 16 * 1024 * 1024)) if args.source_map else None

    def synthesize(text: str, instruction: str, key: str, ref: Path | None = None, row: dict | None = None) -> tuple[np.ndarray, int]:
        checked(row is not None, "human-ingest requires take metadata row")
        src = _resolve_human_source(input_dir, row, source_map)
        return read_wav_float32(src)

    return SimpleNamespace(rate=TARGET_RATE, synthesize=synthesize, needs_anchor_synth=False)


def _mascot_params(args):
    return _validate_mascot(getattr(args, "mascot_pitch", 6.5), getattr(args, "mascot_formant", 0.35))


def _validate_mascot(pitch, formant):
    checked(-12 <= pitch <= 12, "Mascot pitch must be in [-12, 12] semitones")
    checked(-2 <= formant <= 2, "Mascot formant must be in [-2, 2]")
    checked(abs(pitch) >= 0.5 or abs(formant) >= 0.05, "Mascot requires a non-zero voice transformation")
    return float(pitch), float(formant)


def _ffmpeg_path():
    binary = shutil.which("ffmpeg")
    if not binary:
        folder = Path(__file__).resolve().parents[2] / "artifacts/capture-deps/imageio_ffmpeg/binaries"
        binary = next(folder.glob("ffmpeg-win-*.exe"), None)
    checked(binary is not None, "Voice transformation requires praat-parselmouth or local ffmpeg")
    return str(binary)


def _has_scipy_envelope() -> bool:
    try:
        from scipy.ndimage import gaussian_filter1d
        from scipy.signal import istft, stft
    except ImportError:
        return False
    return True


def _dsp_engine():
    try:
        from parselmouth import Sound, praat
    except ImportError:
        binary = _ffmpeg_path()
        if not _has_rubberband(binary):
            checked(_has_scipy_envelope(),
                    "FFmpeg build lacks rubberband filter; formant DSP requires scipy or praat-parselmouth")
        return "ffmpeg"
    return "parselmouth"


def _dsp_engine_provenance() -> str:
    engine = _dsp_engine()
    if engine == "parselmouth":
        return engine
    return "ffmpeg+rubberband" if _has_rubberband(_ffmpeg_path()) else "ffmpeg+scipy"


def _shift_envelope(x, rate, ratio):
    """Correct the spectral envelope on FFmpeg builds without Rubber Band."""
    from scipy.ndimage import gaussian_filter1d
    from scipy.signal import istft, stft

    size = round(rate * 0.04)
    _, _, spectrum = stft(x, fs=rate, nperseg=size, noverlap=size * 3 // 4)
    envelope = gaussian_filter1d(np.log(np.maximum(abs(spectrum), 1e-7)), 5, axis=0)
    bins = np.arange(len(envelope))
    for i, column in enumerate(envelope.T):
        gain = np.interp(bins / ratio, bins, column) - column
        spectrum[:, i] *= np.exp(np.clip(gain, -2, 2))
    _, y = istft(spectrum, fs=rate, nperseg=size, noverlap=size * 3 // 4)
    return y[:len(x)]


@cache
def _has_rubberband(binary):
    try:
        filters = subprocess.run([binary, "-hide_banner", "-filters"], capture_output=True,
                                 check=True, timeout=FFMPEG_PROBE_TIMEOUT_SEC)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"ffmpeg filter probe timed out after {FFMPEG_PROBE_TIMEOUT_SEC}s") from exc
    return b" rubberband " in filters.stdout


def _ffmpeg_shift(x, rate, pitch, formant):
    binary = _ffmpeg_path()
    rubberband = _has_rubberband(binary)
    # Retagging the rate moves both F0 and formants. Restore duration and
    # adjust F0 independently while preserving the shifted envelope.
    new_rate = round(rate * (formant if rubberband else pitch))
    checked(not rubberband or formant == 1 or new_rate != rate, "Formant shift below sample rate resolution")
    ratio = new_rate / rate
    effect = (f"rubberband=tempo={1/ratio}:pitch={pitch/ratio}:formant=preserved:pitchq=quality"
              if rubberband else f"atempo={1/ratio}")
    with tempfile.TemporaryDirectory(prefix="voice-dsp-") as tmp:
        source, dest = Path(tmp) / "source.wav", Path(tmp) / "shifted.wav"
        with wave.open(str(source), "wb") as wav:
            wav.setparams((1, 2, rate, 0, "NONE", ""))
            wav.writeframes(pcm16(x).tobytes())
        try:
            subprocess.run([
                binary, "-nostdin", "-v", "error", "-i", str(source),
                "-af", f"asetrate={new_rate},aresample={rate},{effect}",
                "-ac", "1", "-ar", str(rate), "-c:a", "pcm_s16le", str(dest),
            ], check=True, timeout=FFMPEG_SHIFT_TIMEOUT_SEC)
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(f"ffmpeg DSP shift timed out after {FFMPEG_SHIFT_TIMEOUT_SEC}s") from exc
        y, _ = read_wav_float32(dest)
    if not rubberband and formant != ratio:
        y = _shift_envelope(y, rate, formant / ratio)
    return y


def _shift_voice(signal, rate, pitch_semitones, formant_shift):
    x = np.asarray(signal, dtype=np.float32).reshape(-1)
    checked(x.size and np.isfinite(x).all(), "Invalid DSP input")
    pitch = 2 ** (pitch_semitones / 12)
    formant = 2 ** (formant_shift * 0.5)
    if _dsp_engine() == "parselmouth":
        from parselmouth import Sound, praat
        sound = Sound(x, sampling_frequency=rate)
        new_median = 0
        if pitch != 1.0:
            # Praat's Change gender multiplicatively scales all F0 when given a
            # non-zero new pitch median, so a single pass shifts median and
            # preserves relative Cantonese tone contour without pitch^2 scaling.
            track = sound.to_pitch(pitch_floor=75, pitch_ceiling=600)
            median = praat.call(track, "Get quantile", 0, 0, 0.5, "Hertz")
            checked(math.isfinite(median) and median > 0, "Cannot determine voice pitch")
            new_median = median * pitch
        shifted = praat.call(sound, "Change gender", 75, 600, formant, new_median, 1.0, 1.0)
        y = shifted.values[0]
    else:
        y = _ffmpeg_shift(x, rate, pitch, formant)
    y = np.asarray(y, dtype=np.float32).reshape(-1)
    checked(y.size and np.isfinite(y).all() and np.abs(y).max() > 0, "Invalid DSP output")
    y = y / max(1.0, float(np.abs(y).max()))
    checked(not np.array_equal(pcm16(x), pcm16(y)), "Voice transformation left audio unchanged")
    return y


def _apply_formant_shift(signal, rate, formant_shift):
    return _shift_voice(signal, rate, 0.0, formant_shift)


def _apply_mascot_dsp(signal, rate, pitch_semitones, formant_shift):
    _validate_mascot(pitch_semitones, formant_shift)
    return _shift_voice(signal, rate, pitch_semitones, formant_shift)


def _load_mascot_dsp_backend(args: argparse.Namespace) -> SimpleNamespace:
    _enforce_offline_env()
    pitch, formant = _mascot_params(args)
    source = _load_human_ingest_backend(args)

    def synthesize(text, instruction, key, ref=None, row=None):
        x, rate = source.synthesize(text, instruction, key, ref, row)
        return _apply_mascot_dsp(x, rate, pitch, formant), rate

    return SimpleNamespace(rate=TARGET_RATE, synthesize=synthesize, needs_anchor_synth=False)


def _load_human_rvc_backend(args: argparse.Namespace) -> SimpleNamespace:
    """Ingest native HK Cantonese human recordings + offline RVC v2 batch conversion (Pitch +6~+9, Formant +0.3~+0.6, RMVPE)."""
    _enforce_offline_env()
    input_dir = args.input_dir.resolve()
    checkpoint = _resolve_rvc_checkpoint(args.model_dir, getattr(args, "rvc_checkpoint", None))
    source_map = json.loads(read_bounded(args.source_map.resolve(), 16 * 1024 * 1024)) if args.source_map else None

    try:
        from rvc_python.infer import RVCInference
    except ImportError as exc:
        raise ImportError(
            "RVC v2 offline backend requires `rvc_python` (or inject custom backend in tests). "
            f"Configured pitch={args.rvc_pitch:+.1f}, formant={args.rvc_formant:+.2f}, f0={args.rvc_f0_method}."
        ) from exc

    rvc = RVCInference(device=args.device)
    rvc.load_model(str(checkpoint))
    params = dict(f0method=args.rvc_f0_method, f0up_key=int(round(args.rvc_pitch)),
                  index_rate=float(args.rvc_index_rate))
    # rvc_python silently ignores unknown **kwargs. Require explicit support.
    parameter = inspect.signature(rvc.set_params).parameters.get("formant_shift")
    native = parameter is not None and parameter.kind in (
        inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY)
    if native:
        params["formant_shift"] = float(args.rvc_formant)
    rvc.set_params(**params)

    def synthesize(text, instruction, key, ref=None, row=None):
        checked(row is not None, "human-rvc requires take metadata row")
        src = _resolve_human_source(input_dir, row, source_map)
        with tempfile.TemporaryDirectory(prefix="voice-rvc-") as tmp:
            converted = Path(tmp) / "converted.wav"
            rvc.infer_file(str(src), str(converted))
            signal, rate = read_wav_float32(converted)
        if not native and args.rvc_formant != 0:
            signal = _apply_formant_shift(signal, rate, args.rvc_formant)
        return signal, rate

    return SimpleNamespace(
        rate=TARGET_RATE,
        synthesize=synthesize,
        needs_anchor_synth=False,
        rvc_params={
            "pitch": float(args.rvc_pitch),
            "formant": float(args.rvc_formant),
            "f0_method": args.rvc_f0_method,
            "index_rate": float(args.rvc_index_rate),
        },
    )


def load_backend(args: argparse.Namespace) -> SimpleNamespace:
    if args.backend == "cosyvoice2-yue":
        return _load_cosyvoice2_backend(args)
    if args.backend == "cosyvoice3-yue":
        return _load_cosyvoice3_backend(args)
    if args.backend == "hk-qwen3-tts":
        return _load_hk_qwen3_tts_backend(args)
    if args.backend == "mascot-dsp":
        return _load_mascot_dsp_backend(args)
    if args.backend == "qwen3-tts":
        return _load_qwen3_tts_backend(args)
    if args.backend == "voxcpm2-cuda":
        return _load_voxcpm2_backend(args)
    if args.backend == "human-ingest":
        return _load_human_ingest_backend(args)
    if args.backend == "human-rvc":
        return _load_human_rvc_backend(args)
    raise ValueError(f"Unsupported backend: {args.backend}")


def prepare_anchor(
    voice: str,
    dest: Path,
    args: argparse.Namespace,
    backend: SimpleNamespace,
    target_lufs: float,
    source: Path | None,
) -> None:
    """Install or synthesize a normalized mono 24 kHz PCM16 anchor for one voice."""
    if source is not None:
        raw_sig, raw_rate = read_wav_float32(source)
        sig24 = resample_to_24k(raw_sig, raw_rate)
        norm_sig, _ = normalize_lufs(sig24, TARGET_RATE, target_lufs)
        if dest.exists():
            verify_wav_mono_24k_pcm16(dest)
            checked(np.array_equal(read_wav_float32(dest)[0], norm_sig),
                    f"Changed reference audio for {voice}. Prepare a new workspace.")
        else:
            write_wav_mono_24k_pcm16(dest, norm_sig)
        return
    if dest.exists():
        verify_wav_mono_24k_pcm16(dest)
        return
    line = ANCHOR_LINE
    if args.backend == "hk-qwen3-tts":
        # The pack verifier needs distinct audio proofs even for a built-in speaker.
        line = {"female_lively": "大家好呀！準備好未？", "female_warm": "今晚一齊食餐好嘅。",
                "male_host": "今晚仲有禮物等緊大家。"}[voice]
    else:
        checked(
            getattr(backend, "needs_anchor_synth", False),
            f"Backend {args.backend} requires pre-existing work/anchors/<voiceId>.wav or --anchor-dir",
        )
    raw_sig, raw_rate = backend.synthesize(line, ANCHORS[voice], f"{voice}:{args.seed}", None, None)
    _check_tts_duration(args, line, raw_sig, raw_rate)
    sig24 = resample_to_24k(raw_sig, raw_rate)
    norm_sig, _ = normalize_lufs(sig24, TARGET_RATE, target_lufs)
    write_wav_mono_24k_pcm16(dest, norm_sig)


def audit_workspace(work: Path, tolerance: float = 1.5) -> dict:
    """Read-only provenance and 24 kHz mono PCM16 verification of a rendered workspace."""
    rows = load_plan(work)
    doc = load_origin(work)
    batch = doc["batch"]
    checked(batch is not None, "Workspace has not been rendered yet (batch is null)")
    voices = sorted({row["voiceId"] for row in rows})
    checked(math.isfinite(tolerance) and tolerance >= 0, "Invalid --lufs-tolerance")
    verify_anchors(work, rows, batch)
    pending = pending_rows(work, rows, batch)
    lufs_values = []
    target = float(batch.get("targetLufs", TARGET_LUFS))
    measurements = []
    failures = []
    for row in rows:
        wav_path = work / "takes" / f"{row['takeId']}.wav"
        if wav_path.exists():
            sig, rate = read_wav_float32(wav_path)
            checked(rate == TARGET_RATE, f"Take {row['takeId']} is not 24 kHz")
            levels = audio_levels(sig, rate)
            measurements.append({"takeId": row["takeId"], **levels})
            loudness = levels["lufsAfter"]
            if loudness is not None:
                lufs_values.append(loudness)
            if loudness is None or abs(loudness - target) > tolerance or levels["truePeakDbtp"] > PEAK_CEILING_DBFS:
                failures.append(row["takeId"])
    return {
        "total": len(rows),
        "completed": len(rows) - len(pending),
        "pending": len(pending),
        "voices": voices,
        "backend": batch.get("backend"),
        "sampleRate": batch.get("sampleRate"),
        "targetLufs": target,
        "lufsTolerance": tolerance,
        "takes": measurements,
        "outOfTolerance": failures,
        "minLufs": min(lufs_values) if lufs_values else None,
        "maxLufs": max(lufs_values) if lufs_values else None,
    }


def run(args: argparse.Namespace) -> dict:
    work = args.work.absolute()
    takes, anchors, receipts = work / "takes", work / "anchors", work / "render-receipts"
    checked(
        not work.drive.startswith("\\\\")
        and work.resolve() == work
        and takes.is_dir()
        and all(not p.is_symlink() and p.resolve() == p for p in (takes, anchors, receipts)),
        "Use a local, newly prepared work directory",
    )
    checked(0 <= args.seed <= 2147483647 and (args.limit is None or args.limit >= 0), "Invalid seed or limit")
    checked(-30.0 <= float(args.target_lufs) <= -6.0, "Target LUFS must be in [-30, -6]")
    if args.backend in TTS_BACKENDS:
        max_allowed_duration_sec("", getattr(args, "max_duration_sec", None))

    if args.audit:
        summary = audit_workspace(work, getattr(args, "lufs_tolerance", 1.5))
        print(json.dumps(summary, ensure_ascii=False, allow_nan=False))
        issues = []
        if summary["pending"] > 0:
            issues.append(f"Incomplete workspace: {summary['pending']} of {summary['total']} takes pending")
        if summary["outOfTolerance"]:
            issues.append(f"Audio out of tolerance: {summary['outOfTolerance']}")
        checked(not issues, "; ".join(issues))
        return summary

    rows = load_plan(work)
    voices = sorted({row["voiceId"] for row in rows})
    legacy = not (work / "render-origin.json").is_file()
    if args.backend == "hk-qwen3-tts" and args.dry_run and (legacy or not args.model_dir):
        _resolve_hk_speakers(args, rows)
    if legacy:
        checked(not receipts.exists(), "Rendering batch is missing its origin record")
        checked(args.dry_run, "Legacy workspace. Keep it for review and prepare a new version before rendering.")
        print(f"{len(rows)} legacy takes, no rendering receipts.")
        return {"total": len(rows), "pending": len(rows), "completed": 0, "legacy": True}

    doc = load_origin(work)
    batch = doc["batch"]
    if batch is not None:
        verify_anchors(work, rows, batch)
    pending = pending_rows(work, rows, batch)
    print(f"{len(rows)} takes, {len(pending)} pending, {len(voices)} voices [{args.backend}]")
    if args.dry_run and not args.model_dir and args.backend in TTS_BACKENDS:
        return {"total": len(rows), "pending": len(pending), "completed": len(rows) - len(pending), "dryRun": True}

    sources, texts = anchor_inputs(args, rows)
    if args.backend == "human-rvc":
        # Pin the same selection for hashing and model loading.
        args = argparse.Namespace(**vars(args))
        args.rvc_checkpoint = _resolve_rvc_checkpoint(args.model_dir, getattr(args, "rvc_checkpoint", None))
    keys = sorted(set(voices) | sources.keys())
    text_hashes = {k: sha256_bytes(v.encode()) for k, v in texts.items()}
    config_sha = compute_config_sha(args, text_hashes)
    settings = {
        "seed": int(args.seed),
        "splitLanguages": bool(args.split_languages),
        "configSha256": config_sha,
        "anchorTextSha256": text_hashes,
        "truePeakLimitDbtp": PEAK_CEILING_DBFS,
        "backend": args.backend,
        "sampleRate": TARGET_RATE,
        "channels": TARGET_CHANNELS,
        "targetLufs": float(args.target_lufs),
    }
    if batch is not None:
        checked(keys == sorted(batch["anchors"]), "Anchor selection changed. Prepare a new workspace.")
        for k, v in settings.items():
            checked(batch.get(k) == v, f"Batch setting changed ({k}). Prepare a new workspace.")
        if args.anchors_only or not pending:
            return {"total": len(rows), "pending": len(pending), "completed": len(rows) - len(pending)}
    if args.dry_run:
        return {"total": len(rows), "pending": len(pending), "completed": len(rows) - len(pending), "dryRun": True}

    backend = load_backend(args)
    anchors.mkdir(exist_ok=True)
    for key in keys:
        prepare_anchor(key, anchors / anchor_name(key), args, backend, float(args.target_lufs), sources.get(key))

    if batch is None:
        batch = doc["batch"] = {**settings, "anchors": anchors_for(work, keys)}
        _atomic_write_replace(work / "render-origin.json", _json_bytes(doc))
        receipts.mkdir(exist_ok=True)

    if args.anchors_only:
        return {"total": len(rows), "pending": len(pending), "completed": len(rows) - len(pending), "anchorsOnly": True}

    batch_sha = sha256_bytes(read_bounded(work / "render-origin.json", 32768))
    completed_now = 0
    selected = pending[:args.limit]
    if selected:
        receipts.mkdir(exist_ok=True)
    for row in selected:
        key = anchor_key(row, batch["anchors"])
        ref = anchors / anchor_name(key)
        anchor_sha = batch["anchors"][key]
        row = {**row, "anchorText": texts.get(key)}
        checked(audio_sha(ref) == anchor_sha, "Voice reference changed during rendering")
        wav_path = takes / f"{row['takeId']}.wav"
        chunks = row.get("chunks") or []
        measured = (
            args.split_languages
            and args.backend in TTS_BACKENDS
            and len(chunks) > 1
            and all(any(c.isalnum() for c in block["text"]) for block in chunks)
        )
        if measured:
            signals, segments, total_samples = [], [], 0
            for index, chunk in enumerate(chunks):
                language = {"yue": "香港粵語", "en": "English", "ja": "日本語"}[chunk["lang"]]
                instruction = row["instruction"].replace("香港粵語", language, 1)
                raw_sig, raw_rate = backend.synthesize(
                    chunk["text"], instruction, f"{row['takeId']}:{index}:{args.seed}", ref, row
                )
                _check_tts_duration(args, chunk["text"], raw_sig, raw_rate)
                sig24 = resample_to_24k(raw_sig, raw_rate)
                start_ms = round(1000 * total_samples / TARGET_RATE)
                total_samples += len(sig24)
                end_ms = max(start_ms + 1, round(1000 * total_samples / TARGET_RATE))
                segments.append({"lang": chunk["lang"], "text": chunk["text"], "startMs": start_ms, "endMs": end_ms})
                signals.append(sig24)
            sig24 = np.concatenate(signals)
            _check_tts_duration(args, row["text"], sig24, TARGET_RATE)
        else:
            raw_sig, raw_rate = backend.synthesize(
                row["text"], row["instruction"], f"{row['takeId']}:{args.seed}", ref, row
            )
            _check_tts_duration(args, row["text"], raw_sig, raw_rate)
            sig24 = resample_to_24k(raw_sig, raw_rate)
        norm_sig, levels = normalize_lufs(sig24, TARGET_RATE, float(args.target_lufs))
        wav_raw, info = _encode_wav_mono_24k_pcm16(norm_sig)
        items = [(wav_path, wav_raw)]
        if measured:
            segments[-1]["endMs"] = info["durationMs"]
            timing = {"sha256": info["sha256"], "timingSource": "measured", "segments": segments}
            items.append((wav_path.with_suffix(".segments.json"), _json_bytes(timing)))
        receipt = {
            **build_receipt(batch_sha, row, anchor_sha, info["sha256"]),
            "lufsAfter": levels["lufsAfter"], "truePeakDbtp": levels["truePeakDbtp"],
        }
        items.append((receipts / f"{row['takeId']}.json", _json_bytes(receipt)))
        _publish_staged_files(items, before_publish=lambda: checked(
            audio_sha(ref) == anchor_sha, "Voice reference changed during rendering"
        ))
        completed_now += 1
        print(f"Completed {row['takeId'][:12]} ({info['durationMs']} ms, 24kHz mono PCM16)")

    return {
        "total": len(rows),
        "completedNow": completed_now,
        "pending": len(pending) - completed_now,
        "backend": args.backend,
        "sampleRate": TARGET_RATE,
        "targetLufs": float(args.target_lufs),
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Offline GPU TTS & human-RVC voice pack renderer (24 kHz mono -16 LUFS)")
    parser.add_argument("--work", type=Path, required=True, help="Prepared voice_pack workspace directory")
    parser.add_argument("--backend", default="cosyvoice2-yue", choices=BACKENDS)
    parser.add_argument("--model-dir", type=Path, help="Local offline model checkpoint directory")
    parser.add_argument("--input-dir", type=Path, help="Directory of native HK Cantonese human WAV recordings")
    parser.add_argument("--source-map", type=Path, help="Optional JSON mapping takeId -> relative WAV path inside --input-dir")
    parser.add_argument("--llama-bin", type=Path, help="Local llama-tts executable for VoxCPM2 GGUF")
    parser.add_argument("--anchor", action="append", metavar="VOICE[:MOOD]=WAV")
    parser.add_argument("--anchor-text", action="append", metavar="VOICE[:MOOD]=TEXT")
    parser.add_argument("--anchor-text-file", action="append", metavar="VOICE[:MOOD]=PATH")
    parser.add_argument("--lufs-tolerance", type=float, default=1.5, help="Maximum audit deviation in LU")
    parser.add_argument("--anchor-dir", type=Path, help="Optional directory containing clean per-voice <voiceId>.wav anchors")
    parser.add_argument("--device", default="cuda", choices=["cuda", "cpu", "mps"])
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--target-lufs", type=float, default=TARGET_LUFS)
    parser.add_argument("--split-languages", action="store_true")
    parser.add_argument("--max-duration-sec", type=float, help="TTS duration ceiling (default auto, 0 disables)")
    parser.add_argument("--hk-speaker", default=HK_SPEAKER)
    parser.add_argument("--hk-voice-speaker", action="append", metavar="VOICE=SPEAKER",
                        help="Per-voice HK Qwen3-TTS built-in speaker mapping")
    parser.add_argument("--allow-shared-hk-speaker", action="store_true",
                        help="Explicitly allow distinct voices to share one HK Qwen speaker (emits warning)")
    parser.add_argument("--cosy-no-frontend", action="store_true")
    parser.add_argument("--mascot-pitch", type=float, default=6.5, help="Mascot pitch in semitones")
    parser.add_argument("--mascot-formant", type=float, default=0.35, help="Mascot formant shift [-2, 2]")
    parser.add_argument("--rvc-checkpoint", type=Path, help="Explicit local RVC .pth or .onnx file")
    parser.add_argument("--rvc-pitch", type=float, default=7.0, help="RVC v2 pitch shift semitones (recommended +6..+9)")
    parser.add_argument("--rvc-formant", type=float, default=0.45, help="RVC v2 formant shift (recommended +0.3..+0.6)")
    parser.add_argument("--rvc-f0-method", default="rmvpe", choices=["rmvpe", "fcpe", "crepe", "harvest"])
    parser.add_argument("--rvc-index-rate", type=float, default=0.5)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--anchors-only", action="store_true")
    parser.add_argument("--audit", action="store_true", help="Read-only provenance and loudness audit")
    parser.add_argument("--limit", type=int)
    return parser


if __name__ == "__main__":
    parser = build_parser()
    try:
        run(parser.parse_args())
    except (ValueError, RuntimeError) as exc:
        parser.exit(1, f"{exc}\n")
