"""Local MeanVC2 pilot (CPU or CUDA). Precomputed synthetic timbres, one stream per handover.

No downloads or microphone I/O here. ONNX export interface and model sources:
https://huggingface.co/moonbox-dev/MeanVC2-ONNX
https://github.com/ASLP-lab/MeanVC2
"""
import argparse
from contextlib import suppress
import hashlib
import inspect
import json
import math
from numbers import Real
import os
from pathlib import Path
import re
import subprocess
import time

import numpy as np

if __package__:
    from .meanvc_dsp import fbank, istft
else:
    from meanvc_dsp import fbank, istft

ROOT = Path(__file__).resolve().parents[2]
DEFAULT = ROOT / "artifacts/meanvc2-pilot"
REVISION = "efb0d9bcca3c96511e7a120d2f0f10d73d479610"
PINS = {
    "content_80ms.onnx": (75781949, "74466705219e625223b0584b5aced1fd0bdf1188149c4c09b5a9b1a029d9ff3c"),
    "dit_40ms.onnx": (18410812, "ae5ecb1c244f2e667385a139860dfeea4b87c1abc17c3599b5cfd3b8ad8022fe"),
    "speaker.onnx": (352627179, "24764e4095c917db72078cf8490947a0d623a61e078b72dbfb8efbc8d76f2b46"),
    "vocoder.onnx": (8498430, "8f1153cee321abc3e684744390f0f1c41848c9fa0038af34fc9be2ef0f4fc0f2"),
}
RATE = 16000
DC_BLOCK_HZ = 25.0
SOFT_LIMIT_KNEE = 0.80
OUTPUT_CEILING = 0.97
BLOCK = 640
GATE_OPEN_RMS = 0.004
GATE_CLOSE_RMS = 0.002
GATE_HOLD_MS = 320.0
GATE_ATTACK_MS = 10.0
GATE_RELEASE_MS = 80.0
FLOW = "dit_40ms.onnx"
ENCODER = "content_80ms.onnx"
SYNTH = "vocoder.onnx"
SPEAKER = "speaker.onnx"
ROLES = ("female_lively", "male_host")
VOICE_FORMAT = "onigiri-synthetic-timbres-v1"
PROVIDERS = {"cpu": "CPUExecutionProvider", "cuda": "CUDAExecutionProvider"}
_PRELOADED = False


def digest(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def local_file(value, base=Path()):
    """Reject network paths and links, including linked parent directories."""
    if not isinstance(value, (str, Path)) or not str(value) or re.match(
            r"^[\\/]{2}|^(?![a-z]:[\\/])[a-z][\w+.-]*:", str(value), re.I):
        raise ValueError("Expected a local file")
    path = (base / value).absolute()
    if (str(path).startswith(("//", "\\\\")) or
            any(p.is_symlink() or getattr(p, "is_junction", lambda: False)()
                for p in (*reversed(path.parents), path)) or not path.is_file()):
        raise ValueError(f"Missing or linked local file: {path.name}" if path.name else "Missing or linked local file")
    return path


def read_manifest(path, allowed_voices):
    def unique(pairs):
        if len(dict(pairs)) != len(pairs):
            raise ValueError("Duplicate profile key")
        return dict(pairs)

    data = json.loads(local_file(path).read_text(encoding="utf-8-sig"), object_pairs_hook=unique)
    if (not isinstance(data, dict) or not data or set(data) - set(allowed_voices)
            or any(not isinstance(row, dict) for row in data.values())):
        raise ValueError("Invalid voice profile IDs or records")
    return data


def load_custom_profiles(path, allowed_voices):
    result, seen = {}, set()
    for voice, spec in read_manifest(path, allowed_voices).items():
        file = local_file(spec.get("file", spec.get("embedding")), Path(path).parent)
        if file.suffix.lower() != ".f32" or file.stat().st_size != 1024:
            raise ValueError("Expected a 1024-byte .f32 embedding")
        raw = file.read_bytes()
        sha = hashlib.sha256(raw).hexdigest()
        if sha != spec.get("sha256") or sha in seen:
            raise ValueError("Duplicate or invalid embedding SHA-256")
        seen.add(sha)
        if "steps" in spec and (type(spec["steps"]) is not int or spec["steps"] not in (1, 2)):
            raise ValueError("Expected 1 or 2 steps")
        result[voice] = dict(embedding=timbre(np.frombuffer(raw, "<f4").reshape(1, 256)),
                             sha256=sha, steps=spec.get("steps"))
    return result


def verify_runtime_models(folder):
    pins = []
    for name in (ENCODER, FLOW, SYNTH):
        check_file(local_file(Path(folder) / name))
        pins.append(PINS[name][1])
    return hashlib.sha256("".join(pins).encode()).hexdigest()


def check_file(path):
    path = Path(path)
    size, sha = PINS[path.name]
    if path.is_symlink() or not path.is_file() or path.stat().st_size != size:
        raise ValueError(f"Missing or incorrect MeanVC2 model: {path.name}")
    raw = path.read_bytes()
    if len(raw) != size or hashlib.sha256(raw).hexdigest() != sha:
        raise ValueError(f"Missing or incorrect MeanVC2 model: {path.name}")
    return raw


_DLL_DIR_HANDLES = []


def _ensure_cuda_dlls(ort):
    global _PRELOADED
    if _PRELOADED:
        return
    # Windows cuDNN 9 lazily loads engine sub-libraries (e.g. cudnn_engines_*64_9.dll)
    # via LoadLibrary; add nvidia/*/bin directories to both PATH and DLL search dirs.
    site_root = Path(ort.__file__).resolve().parent.parent
    nvidia_root = site_root / "nvidia"
    if nvidia_root.is_dir():
        bin_dirs = [str(p) for p in sorted(nvidia_root.glob("*/bin")) if p.is_dir()]
        if bin_dirs:
            if hasattr(os, "add_dll_directory"):
                for folder in bin_dirs:
                    _DLL_DIR_HANDLES.append(os.add_dll_directory(folder))
            existing = os.environ.get("PATH", "")
            entries = {os.path.normcase(os.path.normpath(entry.strip().strip('"')))
                       for entry in existing.split(os.pathsep) if entry.strip().strip('"')}
            prefix = os.pathsep.join(d for d in bin_dirs
                                     if os.path.normcase(os.path.normpath(d)) not in entries)
            if prefix:
                os.environ["PATH"] = prefix + (os.pathsep + existing if existing else "")
    if hasattr(ort, "preload_dlls"):
        try:
            params = inspect.signature(ort.preload_dlls).parameters
        except (TypeError, ValueError):
            params = {}
        if "directory" in params or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
            ort.preload_dlls(cuda=True, cudnn=True, directory="")
        else:
            ort.preload_dlls(cuda=True, cudnn=True)
    _PRELOADED = True


def query_gpu_used_mb():
    """Return total GPU VRAM currently in use (MiB) via nvidia-smi, or None."""
    try:
        proc = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            capture_output=True, timeout=5, check=False
        )
        if proc.returncode == 0:
            stdout = (proc.stdout.decode("ascii", errors="replace")
                      if isinstance(proc.stdout, (bytes, bytearray)) else str(proc.stdout or ""))
            for line in stdout.splitlines():
                val = line.strip()
                if val:
                    return round(float(val), 2)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None
    return None


def query_vram_mb(pid=None, baseline_used_mb=None):
    """Return process GPU VRAM in MiB via nvidia-smi, falling back to GPU memory delta on WDDM."""
    pid = os.getpid() if pid is None else int(pid)
    try:
        proc = subprocess.run(
            ["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"],
            capture_output=True, timeout=5, check=False
        )
        if proc.returncode == 0:
            total = 0.0
            found = False
            stdout = (proc.stdout.decode("ascii", errors="replace")
                      if isinstance(proc.stdout, (bytes, bytearray)) else str(proc.stdout or ""))
            for line in stdout.splitlines():
                parts = [p.strip() for p in line.split(",")]
                if len(parts) >= 2 and parts[0].isdigit() and int(parts[0]) == pid:
                    try:
                        total += float(parts[1])
                        found = True
                    except ValueError:
                        pass
            if found:
                return round(total, 2)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None
    if baseline_used_mb is not None:
        after = query_gpu_used_mb()
        if after is not None:
            return round(max(0.0, after - baseline_used_mb), 2)
    return None


def _validate_threads(threads):
    if isinstance(threads, bool) or not isinstance(threads, int) or not 1 <= threads <= 8:
        raise ValueError("Choose 1 to 8 CPU threads")


def session(root, name, threads, provider="cpu", *, strict_ep=False):
    if provider not in PROVIDERS:
        raise ValueError("Choose cpu or cuda provider")
    _validate_threads(threads)
    import onnxruntime as ort
    path = local_file(Path(root) / name)
    raw = check_file(path)
    expected = PROVIDERS[provider]
    if provider == "cuda":
        _ensure_cuda_dlls(ort)
        if expected not in ort.get_available_providers():
            raise RuntimeError(f"{expected} is not available in onnxruntime")
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = threads
    opts.inter_op_num_threads = 1
    opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
    # MeanVC2 normally needs CPU shape operators even with CUDA inference.
    if provider == "cuda" and strict_ep:
        opts.add_session_config_entry("session.disable_cpu_ep_fallback", "1")
    opts.log_severity_level = 3
    # Retain only the lightweight graphs at the event. The speaker encoder
    # runs once during offline preparation and can have a much higher peak.
    if name == SPEAKER:
        opts.enable_cpu_mem_arena = False
        opts.enable_mem_pattern = False
    sess = ort.InferenceSession(raw, sess_options=opts, providers=[expected])
    active = list(sess.get_providers())
    if not active or active[0] != expected:
        raise RuntimeError(f"Requested {expected}, got active providers {active}")
    if provider == "cuda":
        # Allow ORT shape nodes, never retry failed inference on CPU.
        sess.disable_fallback()
    return sess


def timbre(value):
    value = np.asarray(value, dtype=np.float32)
    if value.shape != (1, 256) or not np.isfinite(value).all():
        raise ValueError("Unusable reference embedding")
    norm = float(np.linalg.norm(value.astype(np.float64)))
    if not math.isfinite(norm) or not 1e-6 <= norm <= 1e4:
        raise ValueError("Unusable reference embedding")
    return value.copy()


def load_anchors(folder):
    folder = Path(folder)
    record = local_file(folder / "anchors.json")
    if record.stat().st_size > 8192:
        raise ValueError("Missing synthetic timbres")
    data = json.loads(record.read_bytes())
    if (data.get("format") != VOICE_FORMAT or data.get("revision") != REVISION
            or data.get("synthetic") is not True or set(data["voices"]) != set(ROLES)):
        raise ValueError("Unrecognized synthetic timbres")
    result, sources = {}, set()
    for role in ROLES:
        row = data["voices"][role]
        file = local_file(folder / (role + ".f32"))
        if (row["origin"] != "expressive-pilot-v1" or row["scene"] not in ("countdown", "congrats", "bonus_hype")
                or not re.fullmatch("[0-9a-f]{64}", row["sourceSha256"])
                or row["sourceSha256"] in sources or file.stat().st_size != 1024):
            raise ValueError("Invalid synthetic voice record")
        sources.add(row["sourceSha256"])
        raw = file.read_bytes()
        if hashlib.sha256(raw).hexdigest() != row["vectorSha256"]:
            raise ValueError("Reference vector changed")
        result[role] = timbre(np.frombuffer(raw, "<f4").reshape(1, 256))
    if np.array_equal(*result.values()):
        raise ValueError("Duplicate reference embedding")
    return result


def encode_reference(encoder, audio):
    x = np.asarray(audio, dtype=np.float32)
    if (x.ndim != 1 or not 2 * RATE <= x.size <= 12 * RATE or not np.isfinite(x).all()
            or np.max(np.abs(x)) > 1.01 or np.mean(x*x) < 1e-6):
        raise ValueError("Expected 2–12 seconds of nonsilent 16 kHz synthetic mono speech")
    return timbre(encoder.run(None, {"wave": x[None] * np.float32(32768/32767)})[0])


def _default_encoder_threads():
    return min(4, max(1, os.cpu_count() or 4))


def _finite_frame(audio, expected_size):
    try:
        arr = np.asarray(audio)
    except (ValueError, TypeError) as exc:
        raise RuntimeError("Invalid or non-finite audio frame") from exc
    if arr.dtype.kind not in "iuf" or arr.shape != (expected_size,) or not np.isfinite(arr).all():
        raise RuntimeError("Invalid or non-finite audio frame")
    return arr


def clamp_finite_frame(audio, expected_size, limit=0.97):
    """Validate mono samples and clip before narrowing to little-endian float32."""
    arr = _finite_frame(audio, expected_size)
    clamped = np.ascontiguousarray(np.clip(arr, -limit, limit), dtype="<f4")
    if not np.isfinite(clamped).all():
        raise RuntimeError("Invalid or non-finite audio frame")
    return clamped


class Models:
    def __init__(self, folder=DEFAULT, threads=1, provider="cpu",
                 encoder_provider=None, encoder_threads=None):
        if provider not in PROVIDERS:
            raise ValueError("Choose cpu or cuda provider")
        if encoder_provider is None:
            # Keep the int8 content encoder on CPU even when flow and synth use CUDA.
            encoder_provider = "cpu"
        elif encoder_provider not in PROVIDERS:
            raise ValueError("Choose cpu or cuda encoder provider")
        _validate_threads(threads)
        if encoder_threads is None:
            hybrid = provider == "cuda" and encoder_provider == "cpu"
            encoder_threads = _default_encoder_threads() if hybrid else threads
        _validate_threads(encoder_threads)

        self.provider = provider
        self.encoder_provider = encoder_provider
        self.encoder_threads = encoder_threads
        self.encoder = self.flow = self.synth = None
        try:
            self.encoder = session(folder, ENCODER, encoder_threads, provider=encoder_provider)
            self.flow = session(folder, FLOW, threads, provider=provider)
            self.synth = session(folder, SYNTH, threads, provider=provider)
            self.active_providers = {
                "encoder": list(self.encoder.get_providers()),
                "flow": list(self.flow.get_providers()),
                "synth": list(self.synth.get_providers()),
            }
        except BaseException:
            self.close()
            raise

    def close(self):
        for name in ("encoder", "flow", "synth"):
            session = getattr(self, name)
            setattr(self, name, None)
            close = getattr(session, "close", None)
            if callable(close):
                with suppress(Exception):
                    close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def warmup(models, speaker=None, *, steps=2, dual=True, blocks=4, history=128):
    """Run throwaway blocks so ORT/CUDA kernels and arenas settle before timing."""
    if blocks <= 0:
        return
    active = getattr(models, "active_providers", None)
    if getattr(models, "provider", None) == "cuda" and isinstance(active, dict):
        if any(active.get(key, [])[:1] != [PROVIDERS["cuda"]] for key in ("flow", "synth")):
            raise RuntimeError("MeanVC2 CUDA sessions are not active on CUDAExecutionProvider")
    if speaker is None:
        speaker = np.ones((1, 256), dtype=np.float32) / 16.0
    t = np.arange(BLOCK, dtype=np.float32) / RATE
    tone = (0.05 * np.sin(2.0 * np.pi * 220.0 * t)).astype(np.float32)
    costs = []
    stream = Voice(models, speaker, steps=steps, seed=0, dual=dual, history=history)
    try:
        for _ in range(blocks):
            start = time.perf_counter()
            stream.convert(tone)
            costs.append((time.perf_counter() - start) * 1000)
        return dict(blocks=blocks, frameMs=1000 * BLOCK / RATE, meanMs=float(np.mean(costs)),
                    p95Ms=float(np.percentile(costs, 95)), maxMs=max(costs))
    finally:
        stream.close()


class _Content:
    """One encoder lane with 80 ms stride. The model has 45 ms context."""
    def __init__(self):
        self.att = np.zeros((6, 4, 4, 128), np.float32)
        self.conv = np.zeros((6, 1, 256, 8), np.float32)
        self.pos = 4

    def encode(self, model, window):
        features = fbank(window)
        pair, att, conv = model.run(None, {
            "fbank": features[None], "offset": np.array(self.pos, dtype=np.int64),
            "att_cache": self.att, "cnn_cache": self.conv})
        if pair.shape != (1, 2, 256) or not all(np.isfinite(x).all() for x in (pair, att, conv)):
            raise ValueError("Incorrect content features")
        self.att, self.conv = att, conv
        self.pos = (self.pos + 2 if self.pos < 3998 else 4)
        return pair


def _expand(previous, pair):
    # Each bottleneck frame spans 4 mel frames. Between consecutive encoder
    # steps keep the same grid; do not stretch a short block to a new length.
    start = np.concatenate((previous, pair[:, :1]), axis=1)
    alpha = np.arange(1, 5, dtype=np.float32).reshape(1, 1, 4, 1) * .25
    return (start[:, :, None] + (pair-start)[:, :, None] * alpha).reshape(1, 8, 256)


def matches_dry_window(block, window):
    """Find a dry block at any lag. Filter candidate lags by the peak first."""
    if not np.any(block) or not np.any(window):
        return False
    n = len(block)
    peak = int(np.abs(block).argmax())
    starts = np.flatnonzero(np.isclose(window[peak:len(window)-n+peak+1], block[peak],
                                       rtol=1e-5, atol=1e-9))
    for i in starts:
        if np.allclose(window[i:i+n], block, rtol=1e-5, atol=1e-9) and np.any(window[i:i+n]):
            return True
    return False


def matches_scaled_dry_window(block, window, threshold=0.995):
    """Check positive, uncentered cosine similarity at every possible delay."""
    b = np.asarray(block, dtype=np.float64)
    w = np.asarray(window, dtype=np.float64)
    n = len(b)
    if not n or len(w) < n:
        return False
    norm = np.linalg.norm(b)
    if norm <= 1e-7:
        return False
    dots = np.correlate(w, b, mode="valid")
    cs = np.concatenate(([0.0], np.cumsum(w * w)))
    energies = cs[n:] - cs[:-n]
    valid = energies > 1e-14
    cos = dots[valid] / (norm * np.sqrt(energies[valid]))
    return bool(np.any(cos >= threshold))


def soft_limit(audio, knee=SOFT_LIMIT_KNEE, ceiling=OUTPUT_CEILING):
    out = np.array(audio, dtype=np.float64, copy=True)
    mask = np.abs(out) > knee
    x = out[mask]
    width = ceiling - knee
    # tanh rounds to unity by 20. Bound the numerator before division.
    excess = np.minimum(np.abs(x) - knee, 20 * width)
    out[mask] = np.sign(x) * (knee + width * np.tanh(excess / width))
    return out


class Voice:
    """Exactly 40 ms of converted output for 40 ms in. No dry bypass.

    The two encoder histories are out of phase by one 40 ms hop. Each sees
    correctly spaced windows so we can request the next 40+40 ms context
    without buffering a further 80 ms packet. Also supports one lane for
    benchmarking the reduced CPU option, with more startup padding.
    """
    n = BLOCK

    def __init__(self, models, speaker, steps=2, seed=77, dual=True, history=128, *,
                 gate_open_rms=GATE_OPEN_RMS, gate_close_rms=GATE_CLOSE_RMS,
                 gate_hold_ms=GATE_HOLD_MS, gate_attack_ms=GATE_ATTACK_MS,
                 gate_release_ms=GATE_RELEASE_MS):
        if steps not in (1, 2, 3) or history not in (32, 64, 128, 256, 512):
            raise ValueError("Unsupported flow or cache settings")
        settings = (gate_open_rms, gate_close_rms, gate_hold_ms, gate_attack_ms, gate_release_ms)
        if (any(isinstance(v, bool) or not isinstance(v, Real) or not math.isfinite(v) or v < 0
                for v in settings) or gate_close_rms > gate_open_rms
                or gate_open_rms > 0 and gate_close_rms == 0):
            raise ValueError("Invalid silence gate settings")
        r = math.exp(-2.0 * math.pi * DC_BLOCK_HZ / RATE)
        self._dc_alpha = 0.5 * (1.0 + r)
        self._dc_pow = r ** np.arange(1, self.n + 1, dtype=np.float64)
        self._dc_inv = 1.0 / self._dc_pow
        self._dc_x1 = self._dc_y1 = 0.0
        self._open_rms, self._close_rms = gate_open_rms, gate_close_rms
        self._hold_samples, self._attack_samples, self._release_samples = (
            int(round(float(ms) * RATE / 1000.0)) for ms in settings[2:])
        self._gate_open = gate_open_rms == 0
        self._hold_remaining = 0
        self._gate_gain = float(self._gate_open)
        self.models = models
        self.speaker = timbre(speaker)
        self.rng = np.random.default_rng(seed)
        self.window = np.zeros(2000, np.float32)
        self.lanes = [_Content() for _ in range(2 if dual else 1)]
        self.index = 0
        self.prior = self.tail_features = None
        self.noise = self.rng.standard_normal((1, 4, 80), dtype=np.float32)
        self.times = np.linspace(1, 0, steps+1, dtype=np.float32)
        self.previous_mel = None
        self.fade = np.linspace(0, 1, 160, dtype=np.float32)
        self.tail = np.zeros(160, np.float32)
        self.kv = np.empty((4, 1, 2, 0, 64), np.float32)
        self.keys = self.values = self.kv
        self.history = history
        self.offset = 0

    def close(self):
        self.models = self.speaker = self.window = self.noise = None
        self.lanes.clear()
        self.prior = self.tail_features = self.previous_mel = self.tail = None
        self.keys = self.values = self.kv = None
        self.offset = self.index = 0
        self._dc_x1 = self._dc_y1 = 0.0

    def _features(self):
        half = self.index % 2
        self.index += 1
        if len(self.lanes) == 2:
            pair = self.lanes[half].encode(self.models.encoder, self.window)
            inputs = _expand(self.prior if self.prior is not None else pair[:, :1], pair)
            self.prior = pair[:, :1].copy()
            return inputs
        if half == 0:
            pair = self.lanes[0].encode(self.models.encoder, self.window)
            block = _expand(self.prior if self.prior is not None else pair[:, :1], pair)
            self.prior = pair[:, 1:].copy()
            prev = block[:, :4] if self.tail_features is None else self.tail_features
            self.tail_features = block
            return np.concatenate((prev, block[:, :4]), axis=1)
        block = self.tail_features
        self.tail_features = block[:, 4:].copy()
        return block

    def _mel(self, conditioning):
        # A frame reused as future context gets the same noise on the next
        # call. Only the final solver step may advance the history.
        offset = self.offset if self.offset < 4000 else 0
        k, v = (self.keys, self.values) if offset else (self.kv, self.kv)
        fresh = self.rng.standard_normal(self.noise.shape, dtype=np.float32)
        x = np.concatenate((self.noise, fresh), axis=1)
        args = dict(cond=conditioning, spk=self.speaker, offset=np.array(offset, np.int64),
                    k_cache=k, v_cache=v)
        for i in range(len(self.times)-1):
            t, r = self.times[i:i+1], self.times[i+1:i+2]
            velocity, keys, values = self.models.flow.run(None, dict(x=x, t=t, r=r, **args))
            x -= (t-r) * velocity
            if not all(np.isfinite(z).all() for z in (x, keys, values)):
                raise RuntimeError("Non-finite flow output")
        self.noise = fresh
        self.offset = offset + 4
        self.keys, self.values = (np.ascontiguousarray(z[:, :, :, -self.history:]) for z in (keys, values))
        return np.ascontiguousarray(((x[:, :4] + 1) * .5).transpose(0, 2, 1))

    def _wave(self, mel):
        previous = self.previous_mel
        if previous is None:
            previous = np.repeat(mel[:, :, :1], 2, axis=2)
        context = np.concatenate((previous, mel), axis=2)
        y = istft(*self.models.synth.run(None, {"mel": context}))
        if y.ndim != 1 or y.size != self.n + self.tail.size:
            raise RuntimeError("Wrong vocoder window length")
        if not np.isfinite(y).all():
            raise RuntimeError("Non-finite vocoder output")
        y[:160] = self.tail * (1-self.fade) + y[:160] * self.fade
        if not np.isfinite(y).all():
            raise RuntimeError("Non-finite vocoder output")
        self.previous_mel = mel[:, :, -2:].copy()
        self.tail = y[-160:].copy()
        return y[:self.n]

    def _dc_block(self, audio):
        x = np.asarray(audio, dtype=np.float64)
        diff = np.empty(self.n, dtype=np.float64)
        diff[0] = x[0] - self._dc_x1
        diff[1:] = np.diff(x)
        y = self._dc_pow * (self._dc_y1 + np.cumsum((self._dc_alpha * diff) * self._dc_inv))
        if not np.isfinite(y).all():
            raise RuntimeError("Non-finite DC blocker output")
        self._dc_x1 = float(x[-1])
        self._dc_y1 = float(y[-1])
        return y

    def _gate(self, audio, rms):
        if self._gate_open:
            if rms >= self._close_rms:
                self._hold_remaining = self._hold_samples
            elif self._hold_remaining:
                self._hold_remaining = max(0, self._hold_remaining - self.n)
            else:
                self._gate_open = False
        elif rms >= self._open_rms:
            self._gate_open = True
            self._hold_remaining = self._hold_samples

        start, target = self._gate_gain, float(self._gate_open)
        if start == target == 0 or (not target and not self._release_samples):
            _finite_frame(audio, self.n)
            self._gate_gain = 0.0
            return np.zeros(self.n, dtype="<f4")
        if start != target:
            samples = self._attack_samples if self._gate_open else self._release_samples
            if samples:
                step = (1 if self._gate_open else -1) / samples
                env = np.clip(start + step * np.arange(1, self.n + 1), 0, 1)
                env[np.abs(env - target) <= 1e-6] = target
                self._gate_gain = float(env[-1])
                audio = audio * env
            else:
                self._gate_gain = target
        audio = soft_limit(audio, knee=SOFT_LIMIT_KNEE, ceiling=OUTPUT_CEILING)
        return clamp_finite_frame(audio, self.n, limit=OUTPUT_CEILING)

    def convert(self, pcm):
        if pcm.shape != (self.n,) or not np.isfinite(pcm).all():
            raise ValueError("Invalid microphone frame")
        self.window[:-self.n] = self.window[self.n:]
        clipped = np.clip(pcm, -1, 1)
        self.window[-self.n:] = clipped
        try:
            audio = self._wave(self._mel(self._features()))
        except Exception as exc:
            raise RuntimeError("MeanVC2 conversion unavailable") from exc
        if (audio.shape != pcm.shape or not np.isfinite(audio).all()
                or (np.any(pcm) and np.allclose(audio, pcm, rtol=1e-5, atol=1e-9))
                or matches_dry_window(audio, self.window)
                or matches_scaled_dry_window(audio, self.window)):
            raise RuntimeError("Invalid converted samples")
        # Even muted blocks advance all neural state and undergo dry-bypass checks.
        rms = math.sqrt(np.mean(np.square(clipped, dtype=np.float64)))
        return self._gate(self._dc_block(audio), rms)


def _main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--models", type=Path, default=DEFAULT)
    parser.add_argument("--provider", choices=tuple(PROVIDERS), default="cpu")
    parser.add_argument("--threads", type=int, choices=range(1, 9), default=1)
    parser.add_argument("--encoder-provider", choices=tuple(PROVIDERS), default=None)
    parser.add_argument("--encoder-threads", type=int, choices=range(1, 9), default=None)
    parser.add_argument("--steps", type=int, choices=(1, 2, 3), default=2)
    parser.add_argument("--single-lane", action="store_true")
    parser.add_argument("--warmup", type=int, default=6)
    parser.add_argument("--blocks", type=int, default=80)
    args = parser.parse_args()
    uses_cuda = args.provider == "cuda" or args.encoder_provider == "cuda"
    vram_baseline = query_gpu_used_mb() if uses_cuda else None
    with Models(args.models, threads=args.threads, provider=args.provider,
                    encoder_provider=args.encoder_provider, encoder_threads=args.encoder_threads) as models:
        speaker = np.ones((1, 256), dtype=np.float32) / 16.0
        warmup(models, speaker, steps=args.steps, dual=not args.single_lane, blocks=args.warmup)
        stream = Voice(models, speaker, steps=args.steps, dual=not args.single_lane)
        t = np.arange(BLOCK, dtype=np.float32) / RATE
        tone = (0.1 * np.sin(2.0 * np.pi * 220.0 * t)).astype(np.float32)
        times = []
        for _ in range(args.blocks):
            start = time.perf_counter()
            stream.convert(tone)
            times.append((time.perf_counter() - start) * 1000.0)
        cost = np.asarray(times, dtype=np.float64)
        hw = BLOCK * 1000.0 / RATE
        lag = max_lag = 0.0
        for ms in times:
            lag = max(0.0, lag + ms - hw)
            max_lag = max(max_lag, lag)
        vram_after = query_gpu_used_mb() if uses_cuda else None
        report = {
            "provider": args.provider,
            "encoderProvider": models.encoder_provider,
            "encoderThreads": models.encoder_threads,
            "expectedEp": PROVIDERS[args.provider],
            "activeProviders": models.active_providers,
            "threads": args.threads,
            "steps": args.steps,
            "dual": not args.single_lane,
            "warmupBlocks": args.warmup,
            "blocks": args.blocks,
            "frameMs": hw,
            "meanMs": round(float(cost.mean()), 3),
            "p50Ms": round(float(np.percentile(cost, 50)), 3),
            "p95Ms": round(float(np.percentile(cost, 95)), 3),
            "maxMs": round(float(cost.max()), 3),
            "slowerThanFrame": int((cost > hw).sum()),
            "rtf": round(float(cost.mean() / hw), 5),
            "maxLagMs": round(max_lag, 3),
            "finalLagMs": round(lag, 3),
            "vramMb": query_vram_mb(baseline_used_mb=vram_baseline) if uses_cuda else None,
            "gpuUsedBeforeMb": vram_baseline,
            "gpuUsedAfterMb": vram_after,
        }
        print(json.dumps(report, indent=2, allow_nan=False))


if __name__ == "__main__":
    _main()
