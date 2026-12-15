"""Unified offline GPU TTS and human-spoken RVC batch pack renderer.

Enforces the strict H3 6-step provenance order:
  1. Validate local prepared workspace (`jobs.json`, `render.json`, `render-origin.json`).
  2. Synthesize or ingest per-take audio via pluggable offline backend
     (`cosyvoice2-yue`, `qwen3-tts`, `voxcpm2-cuda`, `human-rvc`, `human-ingest`).
  3. Convert every take to mono 24 kHz float32 and loudness-normalize to -16 LUFS
     (with -1.0 dBFS peak ceiling) BEFORE writing final PCM16 WAV bytes or hashing.
  4. Write mono 24 kHz PCM16 WAV (`takes/<takeId>.wav`) and compute final SHA-256.
  5. Claim/verify `render-origin.json` (`voice-render-1`) with `batch.configSha256`
     and distinct per-voice `anchors/<voiceId>.wav` SHAs.
  6. Write per-take `render-receipts/<takeId>.json` (`voice-take-1`).

Strict offline guarantee: never downloads models, never phones home, never sends PII online.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
from types import SimpleNamespace
import wave

import numpy as np


TARGET_RATE = 24000
TARGET_CHANNELS = 1
TARGET_LUFS = -16.0
PEAK_CEILING_DBFS = -1.0
PEAK_CEILING_LINEAR = 10.0 ** (PEAK_CEILING_DBFS / 20.0)
MAX_AUDIO_BYTES = 16 * 1024 * 1024

BACKENDS = ("cosyvoice2-yue", "qwen3-tts", "voxcpm2-cuda", "human-rvc", "human-ingest")
ANCHORS = {
    "female_lively": "香港粵語，成年女聲，清澈明亮，親切有笑意，口齒清晰",
    "female_warm": "香港粵語，成年女聲，溫潤中音，大方親切，口齒清晰",
    "male_host": "香港粵語，成年男聲，清楚爽朗，中低音，親切自然",
}
ANCHOR_LINE = "大家好呀！今晚一齊食餐好嘅，仲有禮物等緊大家。準備好未？"
ID_RE = re.compile(r"[a-f0-9]{64}")
RENDER_ID_RE = re.compile(r"[0-9a-f]{32}")


def checked(ok: bool, message: str) -> None:
    if not ok:
        raise ValueError(message)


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


def write_json_exclusive(path: Path, record: dict) -> None:
    with path.open("x", encoding="utf-8", newline="\n") as out:
        json.dump(record, out, ensure_ascii=False, allow_nan=False)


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
    with wave.open(io.BytesIO(raw), "rb") as w:
        channels = w.getnchannels()
        sampwidth = w.getsampwidth()
        rate = w.getframerate()
        frames = w.getnframes()
        comptype = w.getcomptype()
    checked(
        comptype == "NONE" and channels == TARGET_CHANNELS and sampwidth == 2
        and rate == TARGET_RATE and frames > 0,
        f"WAV must be mono {TARGET_RATE} Hz PCM16: {path.name}",
    )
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
        offsets = np.arange(-half, half + 1, dtype=np.float64)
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
    if math.isfinite(lufs_before):
        gain_db = target_lufs - lufs_before
        gain = 10.0 ** (gain_db / 20.0)
    else:
        gain = 1.0
    y = x.astype(np.float64) * gain
    peak_after = float(np.max(np.abs(y)))
    if peak_after > peak_ceiling:
        y = y * (peak_ceiling / peak_after)
        peak_after = float(np.max(np.abs(y)))
    y32 = np.clip(y, -1.0, 1.0).astype(np.float32)
    lufs_after = measure_lufs(y32, rate)
    return y32, {
        "lufsBefore": round(lufs_before, 3) if math.isfinite(lufs_before) else None,
        "lufsAfter": round(lufs_after, 3) if math.isfinite(lufs_after) else None,
        "peakDbfs": round(20.0 * math.log10(max(peak_after, 1e-9)), 3),
    }


def write_wav_mono_24k_pcm16(path: Path, signal: np.ndarray) -> dict:
    """Write strictly mono 24 kHz 16-bit PCM WAV exclusively and return metadata."""
    x = np.asarray(signal, dtype=np.float32).reshape(-1)
    checked(len(x) > 0 and bool(np.all(np.isfinite(x))), "Cannot write empty or non-finite WAV")
    pcm = np.clip(np.round(x * 32767.0), -32768, 32767).astype("<i2")
    checked(bool(np.any(pcm != 0)), "Normalized PCM16 WAV would be silent")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(TARGET_CHANNELS)
        w.setsampwidth(2)
        w.setframerate(TARGET_RATE)
        w.writeframes(pcm.tobytes())
    raw = buf.getvalue()
    with path.open("xb") as out:
        out.write(raw)
    return {
        "rate": TARGET_RATE,
        "channels": TARGET_CHANNELS,
        "frames": len(pcm),
        "durationMs": round(len(pcm) * 1000 / TARGET_RATE),
        "sha256": sha256_bytes(raw),
    }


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


def anchors_for(work: Path, voices: list[str]) -> dict[str, str]:
    values = {}
    for v in voices:
        anchor_path = work / "anchors" / f"{v}.wav"
        info = verify_wav_mono_24k_pcm16(anchor_path)
        values[v] = info["sha256"]
    checked(len(set(values.values())) == len(values), "Voices require distinct reference recordings")
    return values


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
    checked(receipts.is_dir() if batch else not receipts.exists(), "Incomplete rendering batch")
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
            valid = bool(batch) and json.loads(read_bounded(proof_path, 4096)) == build_receipt(
                batch_sha, row, batch["anchors"][row["voiceId"]], info["sha256"]
            )
        except (ValueError, OSError, KeyError):
            valid = False
        checked(valid, "Unverified or changed WAV. Check the original take and its receipt: " + row["takeId"])
    return pending


def compute_config_sha(args: argparse.Namespace) -> str:
    """Compute deterministic provenance configSha256 for the selected backend and parameters."""
    payload: dict = {
        "backend": args.backend,
        "targetRate": TARGET_RATE,
        "targetChannels": TARGET_CHANNELS,
        "targetLufs": float(args.target_lufs),
        "peakCeilingDbfs": PEAK_CEILING_DBFS,
    }
    if args.backend in ("cosyvoice2-yue", "qwen3-tts", "voxcpm2-cuda"):
        checked(args.model_dir is not None, f"Supply --model-dir with local offline {args.backend} assets")
        model_dir = args.model_dir.resolve()
        checked(model_dir.is_dir(), f"Model directory does not exist: {model_dir}")
        for candidate in ("config.json", "cosyvoice2.yaml", "cosyvoice.yaml", "generation_config.json"):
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
        model_dir = args.model_dir.resolve()
        checked(model_dir.is_dir(), f"RVC model directory does not exist: {model_dir}")
        rvc_cfg = model_dir / "config.json"
        if rvc_cfg.is_file():
            payload["rvcConfigSha256"] = sha256_bytes(read_bounded(rvc_cfg.resolve(), 4 * 1024 * 1024))
        else:
            weights = sorted(p for p in model_dir.iterdir() if p.is_file() and p.suffix.lower() in (".pth", ".onnx"))
            checked(bool(weights), f"Missing RVC .pth/.onnx weight or config.json in {model_dir}")
            payload["rvcWeightsSha256"] = sha256_bytes(read_bounded(weights[0].resolve(), 512 * 1024 * 1024))
        payload["rvcPitch"] = float(args.rvc_pitch)
        payload["rvcFormant"] = float(args.rvc_formant)
        payload["rvcF0Method"] = args.rvc_f0_method
        payload["rvcIndexRate"] = float(args.rvc_index_rate)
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


def _load_cosyvoice2_backend(args: argparse.Namespace) -> SimpleNamespace:
    """Apache-2.0 CosyVoice2-Yue offline backend (ASLP-lab/Cosyvoice2-Yue-ZoengJyutGaai)."""
    _enforce_offline_env()
    from cosyvoice.cli.cosyvoice import CosyVoice2
    import torch

    model = CosyVoice2(str(args.model_dir.resolve()), load_jit=False, load_trt=False, fp16=(args.device == "cuda"))
    rate = int(getattr(model, "sample_rate", TARGET_RATE))

    def synthesize(text: str, instruction: str, key: str, ref: Path | None = None, row: dict | None = None) -> tuple[np.ndarray, int]:
        seed = int(hashlib.sha256(key.encode("utf-8")).hexdigest()[:7], 16)
        torch.manual_seed(seed)
        if args.device == "cuda" and torch.cuda.is_available():
            torch.cuda.manual_seed_all(seed)
        checked(ref is not None and ref.is_file(), "CosyVoice2-Yue requires a per-voice reference anchor WAV")
        chunks = []
        stream = model.inference_instruct2(text, instruction, str(ref), stream=False)
        for out in stream:
            tensor = out["tts_speech"] if isinstance(out, dict) else out
            chunks.append(tensor.detach().cpu().numpy().reshape(-1).astype(np.float32))
        checked(bool(chunks), "CosyVoice2-Yue produced no audio")
        return np.concatenate(chunks), rate

    return SimpleNamespace(rate=rate, synthesize=synthesize, needs_anchor_synth=False)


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
        if ref is not None and ref.is_file() and hasattr(model, "generate_voice_clone"):
            wavs, sr = model.generate_voice_clone(
                text=text, language="Cantonese", ref_audio=str(ref), ref_text=ANCHOR_LINE, instruct=instruction
            )
        else:
            wavs, sr = model.generate_voice_design(text=text, language="Cantonese", instruct=instruction)
        signal = np.asarray(wavs[0] if isinstance(wavs, (list, tuple)) else wavs, dtype=np.float32).reshape(-1)
        return signal, int(sr)

    return SimpleNamespace(rate=TARGET_RATE, synthesize=synthesize, needs_anchor_synth=True)


def _load_voxcpm2_backend(args: argparse.Namespace) -> SimpleNamespace:
    """Local offline VoxCPM2 CUDA/CPU backend."""
    _enforce_offline_env()
    from voxcpm import VoxCPM

    model = VoxCPM.from_pretrained(
        str(args.model_dir.resolve()),
        device=args.device,
        optimize=False,
        local_files_only=True,
        load_denoiser=False,
    )
    rate = int(model.tts_model.sample_rate)

    def synthesize(text: str, instruction: str, key: str, ref: Path | None = None, row: dict | None = None) -> tuple[np.ndarray, int]:
        seed = int(hashlib.sha256(key.encode("utf-8")).hexdigest()[:7], 16)
        audio = model.generate(
            text=f"({instruction}){text}",
            reference_wav_path=str(ref) if ref else None,
            cfg_value=2.0,
            inference_timesteps=10,
            normalize=False,
            denoise=False,
            seed=seed,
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


def _load_human_rvc_backend(args: argparse.Namespace) -> SimpleNamespace:
    """Ingest native HK Cantonese human recordings + offline RVC v2 batch conversion (Pitch +6~+9, Formant +0.3~+0.6, RMVPE)."""
    _enforce_offline_env()
    input_dir = args.input_dir.resolve()
    model_dir = args.model_dir.resolve()
    source_map = json.loads(read_bounded(args.source_map.resolve(), 16 * 1024 * 1024)) if args.source_map else None

    # Lazy import RVC inference wrapper (supports rvc_python / applio / local rvc_infer module).
    converter = None
    try:
        from rvc_python.infer import RVCInference
        rvc = RVCInference(device=args.device)
        weights = sorted(p for p in model_dir.iterdir() if p.is_file() and p.suffix.lower() == ".pth")
        checked(bool(weights), f"Missing .pth checkpoint in {model_dir}")
        rvc.load_model(str(weights[0]))
        rvc.set_params(
            f0method=args.rvc_f0_method,
            f0up_key=int(round(args.rvc_pitch)),
            index_rate=float(args.rvc_index_rate),
            formant_shift=float(args.rvc_formant),
        )

        def converter(src_wav: Path, voice_id: str) -> tuple[np.ndarray, int]:
            out_tmp = src_wav.parent / f".rvc-tmp-{os.getpid()}.wav"
            try:
                rvc.infer_file(str(src_wav), str(out_tmp))
                return read_wav_float32(out_tmp)
            finally:
                out_tmp.unlink(missing_ok=True)
    except ImportError as exc:
        raise ImportError(
            "RVC v2 offline backend requires `rvc_python` (or inject custom backend in tests). "
            f"Configured pitch={args.rvc_pitch:+.1f}, formant={args.rvc_formant:+.2f}, f0={args.rvc_f0_method}."
        ) from exc

    def synthesize(text: str, instruction: str, key: str, ref: Path | None = None, row: dict | None = None) -> tuple[np.ndarray, int]:
        checked(row is not None, "human-rvc requires take metadata row")
        src = _resolve_human_source(input_dir, row, source_map)
        return converter(src, row["voiceId"])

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
) -> None:
    """Install or synthesize a normalized mono 24 kHz PCM16 anchor for one voice."""
    if dest.exists():
        verify_wav_mono_24k_pcm16(dest)
        return
    if args.anchor_dir is not None:
        src = (args.anchor_dir.resolve() / f"{voice}.wav").resolve()
        checked(args.anchor_dir.resolve() in src.parents and src.is_file() and not src.is_symlink(),
                f"Missing reference anchor for {voice} in {args.anchor_dir}")
        raw_sig, raw_rate = read_wav_float32(src)
        sig24 = resample_to_24k(raw_sig, raw_rate)
        norm_sig, _ = normalize_lufs(sig24, TARGET_RATE, target_lufs)
        write_wav_mono_24k_pcm16(dest, norm_sig)
        return
    checked(
        getattr(backend, "needs_anchor_synth", False),
        f"Backend {args.backend} requires pre-existing work/anchors/<voiceId>.wav or --anchor-dir",
    )
    raw_sig, raw_rate = backend.synthesize(ANCHOR_LINE, ANCHORS[voice], f"{voice}:{args.seed}", None, None)
    sig24 = resample_to_24k(raw_sig, raw_rate)
    norm_sig, _ = normalize_lufs(sig24, TARGET_RATE, target_lufs)
    write_wav_mono_24k_pcm16(dest, norm_sig)


def audit_workspace(work: Path) -> dict:
    """Read-only provenance and 24 kHz mono PCM16 verification of a rendered workspace."""
    rows = load_plan(work)
    doc = load_origin(work)
    batch = doc["batch"]
    checked(batch is not None, "Workspace has not been rendered yet (batch is null)")
    voices = sorted({row["voiceId"] for row in rows})
    checked(batch["anchors"] == anchors_for(work, voices), "Voice anchor SHAs do not match render-origin.json")
    pending = pending_rows(work, rows, batch)
    lufs_values = []
    for row in rows:
        wav_path = work / "takes" / f"{row['takeId']}.wav"
        if wav_path.exists():
            sig, rate = read_wav_float32(wav_path)
            checked(rate == TARGET_RATE, f"Take {row['takeId']} is not 24 kHz")
            lufs_values.append(round(measure_lufs(sig, rate), 2))
    return {
        "total": len(rows),
        "completed": len(rows) - len(pending),
        "pending": len(pending),
        "voices": voices,
        "backend": batch.get("backend"),
        "sampleRate": batch.get("sampleRate"),
        "targetLufs": batch.get("targetLufs"),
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

    if args.audit:
        summary = audit_workspace(work)
        print(json.dumps(summary, ensure_ascii=False))
        return summary

    rows = load_plan(work)
    voices = sorted({row["voiceId"] for row in rows})
    if not (work / "render-origin.json").is_file():
        checked(not receipts.exists(), "Rendering batch is missing its origin record")
        checked(args.dry_run, "Legacy workspace. Keep it for review and prepare a new version before rendering.")
        print(f"{len(rows)} legacy takes, no rendering receipts.")
        return {"total": len(rows), "pending": len(rows), "completed": 0, "legacy": True}

    doc = load_origin(work)
    batch = doc["batch"]
    if batch is not None:
        checked(batch and batch["anchors"] == anchors_for(work, voices),
                "Voice references changed. Prepare a new workspace.")
    pending = pending_rows(work, rows, batch)
    print(f"{len(rows)} takes, {len(pending)} pending, {len(voices)} voices [{args.backend}]")
    if args.dry_run and not args.model_dir and args.backend in ("cosyvoice2-yue", "qwen3-tts", "voxcpm2-cuda"):
        return {"total": len(rows), "pending": len(pending), "completed": len(rows) - len(pending), "dryRun": True}

    config_sha = compute_config_sha(args)
    settings = {
        "seed": int(args.seed),
        "splitLanguages": bool(args.split_languages),
        "configSha256": config_sha,
        "backend": args.backend,
        "sampleRate": TARGET_RATE,
        "channels": TARGET_CHANNELS,
        "targetLufs": float(args.target_lufs),
    }
    if batch is not None:
        for k, v in settings.items():
            checked(batch.get(k) == v, f"Batch setting changed ({k}). Prepare a new workspace.")
        if args.anchors_only or not pending:
            return {"total": len(rows), "pending": len(pending), "completed": len(rows) - len(pending)}
    if args.dry_run:
        return {"total": len(rows), "pending": len(pending), "completed": len(rows) - len(pending), "dryRun": True}

    backend = load_backend(args)
    anchors.mkdir(exist_ok=True)
    for voice in voices:
        prepare_anchor(voice, anchors / f"{voice}.wav", args, backend, float(args.target_lufs))

    if batch is None:
        receipts.mkdir()
        batch = doc["batch"] = {**settings, "anchors": anchors_for(work, voices)}
        tmp = receipts / "origin.tmp"
        write_json_exclusive(tmp, doc)
        tmp.replace(work / "render-origin.json")

    if args.anchors_only:
        return {"total": len(rows), "pending": len(pending), "completed": len(rows) - len(pending), "anchorsOnly": True}

    batch_sha = sha256_bytes(read_bounded(work / "render-origin.json", 32768))
    completed_now = 0
    for row in pending[:args.limit]:
        ref = anchors / f"{row['voiceId']}.wav"
        anchor_sha = batch["anchors"][row["voiceId"]]
        checked(audio_sha(ref) == anchor_sha, "Voice reference changed during rendering")
        wav_path = takes / f"{row['takeId']}.wav"
        chunks = row.get("chunks") or []
        measured = (
            args.split_languages
            and args.backend not in ("human-ingest", "human-rvc")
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
                sig24 = resample_to_24k(raw_sig, raw_rate)
                start_ms = round(1000 * total_samples / TARGET_RATE)
                total_samples += len(sig24)
                end_ms = max(start_ms + 1, round(1000 * total_samples / TARGET_RATE))
                segments.append({"lang": chunk["lang"], "text": chunk["text"], "startMs": start_ms, "endMs": end_ms})
                signals.append(sig24)
            combined = np.concatenate(signals)
            # H3: Normalize final PCM bytes to -16 LUFS BEFORE writing WAV and hashing receipt/sidecar!
            norm_sig, _ = normalize_lufs(combined, TARGET_RATE, float(args.target_lufs))
            info = write_wav_mono_24k_pcm16(wav_path, norm_sig)
            segments[-1]["endMs"] = info["durationMs"]
            write_json_exclusive(
                wav_path.with_suffix(".segments.json"),
                {"sha256": info["sha256"], "timingSource": "measured", "segments": segments},
            )
        else:
            raw_sig, raw_rate = backend.synthesize(
                row["text"], row["instruction"], f"{row['takeId']}:{args.seed}", ref, row
            )
            sig24 = resample_to_24k(raw_sig, raw_rate)
            # H3: Normalize final PCM bytes to -16 LUFS BEFORE writing WAV and computing receipt SHA-256!
            norm_sig, _ = normalize_lufs(sig24, TARGET_RATE, float(args.target_lufs))
            info = write_wav_mono_24k_pcm16(wav_path, norm_sig)
        checked(audio_sha(ref) == anchor_sha, "Voice reference changed during rendering")
        write_json_exclusive(
            receipts / f"{row['takeId']}.json",
            build_receipt(batch_sha, row, anchor_sha, info["sha256"]),
        )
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
    parser.add_argument("--anchor-dir", type=Path, help="Optional directory containing clean per-voice <voiceId>.wav anchors")
    parser.add_argument("--device", default="cuda", choices=["cuda", "cpu", "mps"])
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--target-lufs", type=float, default=TARGET_LUFS)
    parser.add_argument("--split-languages", action="store_true")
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
    run(build_parser().parse_args())
