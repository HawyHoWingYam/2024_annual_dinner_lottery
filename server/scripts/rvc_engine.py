"""Offline RVC v2. Model sessions are shared, audio and synthesis state never are."""
from functools import lru_cache
import hashlib
import io
import json
from pathlib import Path

import numpy as np

if __package__:
    from . import meanvc_engine as meanvc
else:
    import meanvc_engine as meanvc

RATE = 16000
FORMATS = ("rvc-onnx-v1", "rvc-pth-v2")
F0_METHODS = ("rmvpe", "fcpe", "harvest", "crepe")
DEFAULT_PITCH_SHIFT = 7.0
DEFAULT_FORMANT_SHIFT = 0.4
DEFAULT_F0_METHOD = "rmvpe"
DEFAULT_BLOCK_SIZE = 640
DEFAULT_CROSSFADE_MS = 20
DEFAULT_CONTEXT_MS = 160
CUDA = "CUDAExecutionProvider"
COMPANIONS = ("hubert", "rmvpe", "index")
TUNING = ("pitchShift", "formantShift", "f0Method", "blockSize", "crossfadeMs",
          "extraContextMs", "indexRate", "speakerId", "modelSampleRate")


def _artifact(row, base):
    if not isinstance(row, dict):
        raise ValueError("Expected pinned RVC artifact")
    path = meanvc.local_file(row.get("file"), base)
    sha = meanvc.digest(path)
    if not path.stat().st_size or sha != row.get("sha256"):
        raise ValueError("RVC artifact SHA-256 mismatch")
    return dict(file=path, sha256=sha)


def profile_revision(spec):
    params = ["RVC", "onigiri.llvc.1", RATE, CUDA, spec["format"], spec["sha256"],
              *(spec.get(key, {}).get("sha256") for key in COMPANIONS),
              *(spec[key] for key in TUNING)]
    return hashlib.sha256(json.dumps(params, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def _validate_onnx_topology(spec):
    if "hubert" in spec and ("rmvpe" not in spec or spec["f0Method"] != "rmvpe"):
        raise ValueError("Modular ONNX requires a pinned RMVPE graph and rmvpe method")
    if "rmvpe" in spec and "hubert" not in spec:
        raise ValueError("RMVPE companion requires a pinned HuBERT graph")
    if spec["indexRate"]:
        raise ValueError("External retrieval requires the RVC PyTorch runner")


def validate_profiles_manifest(path, allowed_voices):
    profiles = {}
    for voice, row in meanvc.read_manifest(path, allowed_voices).items():
        base = Path(path).parent
        spec = _artifact(row, base)
        fmt = {".onnx": FORMATS[0], ".pth": FORMATS[1]}.get(spec["file"].suffix.lower())
        if not fmt or row.get("format", fmt) != fmt:
            raise ValueError("RVC format must match .onnx or .pth")
        spec["format"] = fmt
        for key in COMPANIONS:
            if key in row:
                spec[key] = _artifact(row[key], base)
        spec["f0Method"] = row.get("f0Method", DEFAULT_F0_METHOD)
        if spec["f0Method"] not in F0_METHODS:
            raise ValueError("Invalid RVC f0Method")
        for key, default, low, high in (
                ("pitchShift", DEFAULT_PITCH_SHIFT, -12, 12),
                ("formantShift", DEFAULT_FORMANT_SHIFT, -2, 2),
                ("indexRate", 0.0, 0, 1),
                ("blockSize", DEFAULT_BLOCK_SIZE, 160, 1600),
                ("crossfadeMs", DEFAULT_CROSSFADE_MS, 10, 80),
                ("extraContextMs", DEFAULT_CONTEXT_MS, 40, 400),
                ("speakerId", 0, 0, 2**63 - 1)):
            value = row.get(key, default)
            types = (int,) if type(default) is int else (int, float)
            if type(value) not in types or not low <= value <= high:
                raise ValueError(f"Invalid RVC {key}")
            spec[key] = type(default)(value)
        if fmt == FORMATS[0]:
            _validate_onnx_topology(spec)
        modular = fmt == FORMATS[1] or "hubert" in spec
        rate = row.get("modelSampleRate", 40000 if modular else RATE)
        if type(rate) is not int or rate not in (RATE, 32000, 40000, 48000):
            raise ValueError("Invalid RVC modelSampleRate")
        spec["modelSampleRate"] = rate
        spec["profile_revision"] = profile_revision(spec)
        profiles[voice] = spec
    return profiles


def sola_crossfade(prev_tail, next_chunk, fade_len, max_shift=64):
    """Return the aligned, blended chunk including any unused future samples."""
    chunk = np.asarray(next_chunk, np.float32)
    if fade_len == 0:
        return chunk.copy()
    tail = np.asarray(prev_tail, np.float32)[-fade_len:]
    limit = min(max_shift, len(chunk) - fade_len)
    if len(tail) != fade_len or limit < 0:
        raise ValueError("Insufficient SOLA overlap")
    lag = 0
    energy = tail @ tail
    if energy > 1e-10 and limit:
        frames = np.lib.stride_tricks.sliding_window_view(chunk[:limit + fade_len], fade_len)
        powers = np.einsum("ij,ij->i", frames, frames)
        scores = np.full(len(frames), -np.inf, np.float32)
        np.divide(np.einsum("ij,j->i", frames, tail), np.sqrt(powers * energy),
                  where=powers > 1e-10, out=scores)
        lag = int(scores.argmax())
    out = chunk[lag:].copy()
    fade = np.sin(np.linspace(0, np.pi / 2, fade_len, dtype=np.float32)) ** 2
    out[:fade_len] = tail * (1 - fade) + out[:fade_len] * fade
    return out


def _verified_bytes(spec):
    data = meanvc.local_file(spec["file"]).read_bytes()
    if hashlib.sha256(data).hexdigest() != spec["sha256"]:
        raise ValueError("RVC artifact SHA-256 mismatch")
    return data


def cuda_session(spec, *, disable_cpu_ep_fallback=True):
    import onnxruntime as ort
    meanvc._ensure_cuda_dlls(ort)
    if CUDA not in ort.get_available_providers():
        raise RuntimeError("RVC requires CUDAExecutionProvider")
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = opts.inter_op_num_threads = 1
    opts.log_severity_level = 3
    if disable_cpu_ep_fallback:
        opts.add_session_config_entry("session.disable_cpu_ep_fallback", "1")
    try:
        session = ort.InferenceSession(_verified_bytes(spec), sess_options=opts, providers=[CUDA])
    except Exception as exc:
        if "assigned to the default CPU EP" in str(exc) or "fallback to CPU EP" in str(exc):
            raise RuntimeError("RVC ONNX graph assigned nodes to CPUExecutionProvider while "
                               "CUDA-only execution is enforced (session.disable_cpu_ep_fallback=1)") from exc
        raise
    providers = list(session.get_providers())
    if providers[:1] != [CUDA]:
        raise RuntimeError("RVC CUDAExecutionProvider initialization failed")
    session.disable_fallback()
    return session


def session_provider_info(session, *, cpu_ep_fallback_disabled=True):
    get_providers = getattr(session, "get_providers", None)
    providers = list(get_providers()) if callable(get_providers) else []
    return {"providers": providers, "primaryProvider": providers[0] if providers else None,
            "cpuEpListed": "CPUExecutionProvider" in providers,
            "cpuEpFallbackDisabled": bool(cpu_ep_fallback_disabled)}


class RvcOnnxModel:
    def __init__(self, spec, sessions=None, *, disable_cpu_ep_fallback=True):
        _validate_onnx_topology(spec)
        self.cpu_ep_fallback_disabled = bool(disable_cpu_ep_fallback)
        if sessions is None:
            sessions = {}

        def get_session(artifact):
            key = (artifact["file"].resolve(), artifact["sha256"], self.cpu_ep_fallback_disabled)
            if key not in sessions:
                sessions[key] = (cuda_session(artifact) if self.cpu_ep_fallback_disabled else
                                 cuda_session(artifact, disable_cpu_ep_fallback=False))
            return sessions[key]

        self.spec = spec
        self.hubert = self.rmvpe = None
        if "hubert" in spec:
            self.hubert = get_session(spec["hubert"])
            self.rmvpe = get_session(spec["rmvpe"])
        self.synth = get_session(spec)
        self.session_providers = {
            role: session_provider_info(session, cpu_ep_fallback_disabled=self.cpu_ep_fallback_disabled)
            for role, session in (("synth", self.synth), ("hubert", self.hubert), ("rmvpe", self.rmvpe))
            if session is not None
        }
        input_names = {node.name for node in self.synth.get_inputs()}
        if self.hubert is not None:
            self.formant_applied = bool({"formant_shift", "formant_scale"} & input_names)
        else:
            self.formant_applied = "formant_shift" in input_names

    def provider_diagnostics(self):
        return {"cpuEpFallbackDisabled": self.cpu_ep_fallback_disabled, "sessions": self.session_providers}

    def open_stream(self):
        return RvcOnnxStream(self)


def _mono(audio):
    audio = np.asarray(audio, np.float32)
    if (not 1 <= audio.ndim <= 3 or any(d != 1 for d in audio.shape[:-1])
            or not audio.size or not np.isfinite(audio).all()):
        raise ValueError("Invalid RVC audio")
    return audio.reshape(-1)


@lru_cache(maxsize=4)
def _sinc_table(length, rate):
    # Only the sampling grid and filter coefficients are shared across handovers.
    scale = rate / RATE
    positions = np.arange(round(length / scale)) * scale
    taps = np.arange(-24, 25)
    indices = positions.astype(int)[:, None] + taps
    kernel = np.sinc((indices - positions[:, None]) / scale) * np.hanning(len(taps))
    kernel /= kernel.sum(axis=1, keepdims=True)
    return indices.clip(0, length-1), kernel.astype(np.float32)


def _resample(audio, rate):
    if rate == RATE:
        return audio
    indices, kernel = _sinc_table(len(audio), rate)
    return np.einsum("ij,ij->i", audio[indices], kernel)


def matches_scaled_dry_window(block, window, *, min_corr=0.999, min_ac_rms=1e-4):
    blk = np.asarray(block, np.float64).reshape(-1)
    win = np.asarray(window, np.float64).reshape(-1)
    n = len(blk)
    if not n or len(win) < n or not np.isfinite(blk).all() or not np.isfinite(win).all():
        return False
    blk_energy = float(np.dot(blk, blk))
    if blk_energy <= 1e-12 or np.sqrt(np.mean((blk - blk.mean()) ** 2)) <= min_ac_rms:
        return False

    # Only full overlaps are needed, so circular correlation never wraps at these lags.
    size = 1 << (max(len(win), 2) - 1).bit_length()
    spectrum = np.fft.rfft(win, size) * np.fft.rfft(blk, size).conj()
    dots = np.fft.irfft(spectrum, size)[:len(win) - n + 1]
    cum_sum = np.concatenate(([0.], np.cumsum(win)))
    cum_sq = np.concatenate(([0.], np.cumsum(win * win)))
    energy = cum_sq[n:] - cum_sq[:-n]
    variance = energy / n - ((cum_sum[n:] - cum_sum[:-n]) / n) ** 2
    valid = (variance > min_ac_rms ** 2) & (energy > 1e-12)
    candidates = valid & (dots >= (min_corr - 1e-4) * np.sqrt(energy * blk_energy))
    for i in np.flatnonzero(candidates):
        seg = win[i:i+n]
        if np.sqrt(np.mean((seg - seg.mean()) ** 2)) <= min_ac_rms:
            continue
        # Keep DC in the cosine so offset nonlinear outputs aren't treated as gain.
        dot = float(np.dot(seg, blk))
        if dot > 0 and dot / np.sqrt(float(np.dot(seg, seg)) * blk_energy) >= min_corr:
            return True
    return False


def _reject_match(block, window):
    if meanvc.matches_dry_window(block, window) or matches_scaled_dry_window(block, window):
        raise ValueError("RVC microphone bypass detected")


def _reject_dry(audio, history, pcm):
    n = len(pcm)
    _reject_match(audio[-n:], history)
    if len(audio) > n:
        _reject_match(audio[:n], history)
        _reject_match(pcm, audio)
    elif not np.array_equal(pcm, history[-n:]):
        _reject_match(pcm, audio)


def _wave_input(node, samples):
    if len(node.shape) not in (2, 3):
        raise ValueError("Expected batch mono RVC input")
    return samples.reshape((1,) * (len(node.shape)-1) + (-1,))


def _scalar(node, value, dtype=np.float32):
    return np.full((1,) * len(node.shape), value, dtype=dtype)


class RvcOnnxStream:
    def __init__(self, model):
        self.model = model
        self.formant_applied = model.formant_applied
        self.spec = spec = model.spec
        self.profile_revision = spec["profile_revision"]
        self.n = spec["blockSize"]
        self.history = np.zeros(self.n + spec["extraContextMs"] * 16, np.float32)
        self.fade = spec["crossfadeMs"] * 16
        self.tail = None
        self.rng = np.random.default_rng(77)
        self.inputs = {node.name: node for node in model.synth.get_inputs()}
        self.outputs = [node.name for node in model.synth.get_outputs()]
        self.state = {}
        if model.hubert is None:
            if "pcm" not in self.inputs or "audio" not in self.outputs:
                raise ValueError("Expected rvc-stream-v1 pcm and audio")
            for key, node in self.inputs.items():
                if key in ("pcm", "pitch_shift", "formant_shift"):
                    continue
                if "next_" + key not in self.outputs:
                    raise ValueError("Missing RVC recurrent state")
                if (node.type not in ("tensor(float)", "tensor(int64)")
                        or not isinstance(node.shape, (list, tuple))
                        or not all(isinstance(d, int) and d >= 0 for d in node.shape)):
                    raise ValueError("Unsupported RVC recurrent state")
                dtype = np.float32 if node.type == "tensor(float)" else np.int64
                self.state[key] = np.zeros(node.shape, dtype)

    def _single(self):
        node = self.inputs["pcm"]
        size = node.shape[-1]
        if not isinstance(size, int):
            size = self.n if self.state else len(self.history)
        if not self.n <= size <= len(self.history):
            raise ValueError("RVC graph incompatible with context")
        feeds = dict(self.state, pcm=_wave_input(node, self.history[-size:]))
        for key, param in (("pitch_shift", "pitchShift"), ("formant_shift", "formantShift")):
            if key in self.inputs:
                feeds[key] = _scalar(self.inputs[key], self.spec[param])
        result = dict(zip(self.outputs, self.model.synth.run(None, feeds), strict=True))
        for name, value in self.state.items():
            updated = result["next_" + name]
            if updated.shape != value.shape or not np.isfinite(updated).all():
                raise ValueError("Invalid RVC recurrent state")
            self.state[name] = updated
        return result["audio"]

    def _modular(self):
        def extract(session):
            node, = session.get_inputs()
            return session.run(None, {node.name: _wave_input(node, self.history)})[0]

        features = extract(self.model.hubert)
        if (features.ndim != 3 or features.shape[0] != 1 or not features.size
                or not np.isfinite(features).all()):
            raise ValueError("Invalid HuBERT features")
        hz = _mono(extract(self.model.rmvpe))
        # RVC v2 uses 10 ms synthesis frames, typically two per HuBERT step.
        frames = (len(self.history) + 159) // 160
        phone = features[:, np.arange(frames) * features.shape[1] // frames, :]
        hz = hz[np.arange(frames) * len(hz) // frames]
        hz = np.maximum(hz, 0) * np.float32(2 ** (self.spec["pitchShift"] / 12))
        low, high = np.log1p(np.array([50, 1100]) / 700)
        coarse = 1 + 254 * (np.log1p(hz / 700) - low) / (high - low)
        feeds = dict(phone=phone.astype(np.float32), phone_lengths=np.array([frames], np.int64),
                     pitch=coarse.clip(1, 255).round().astype(np.int64)[None], pitchf=hz[None])
        for key in ("sid", "ds"):
            if key in self.inputs:
                feeds[key] = _scalar(self.inputs[key], self.spec["speakerId"], np.int64)
        if "rnd" in self.inputs:
            channels = self.inputs["rnd"].shape[1]
            shape = (1, channels if isinstance(channels, int) else 192, frames)
            feeds["rnd"] = self.rng.standard_normal(shape, dtype=np.float32) * .66666
        if "formant_shift" in self.inputs:
            feeds["formant_shift"] = _scalar(self.inputs["formant_shift"], self.spec["formantShift"])
        if "formant_scale" in self.inputs:
            feeds["formant_scale"] = _scalar(self.inputs["formant_scale"], 2 ** (self.spec["formantShift"]/12))
        return self.model.synth.run(None, feeds)[0]

    def convert(self, pcm):
        if pcm.shape != (self.n,) or not np.isfinite(pcm).all():
            raise ValueError("Invalid microphone frame")
        self.history[:-self.n] = self.history[self.n:]
        self.history[-self.n:] = np.clip(pcm, -1, 1)
        try:
            raw = self._modular() if self.model.hubert is not None else self._single()
        except Exception as exc:
            raise RuntimeError("RVC CUDA conversion failed") from exc
        audio = _resample(_mono(raw), self.spec["modelSampleRate"])
        n = self.n
        if len(audio) < n or (self.state and len(audio) != n) or len(audio) > len(self.history) + 160:
            raise ValueError("Invalid RVC output length")
        _reject_dry(audio, self.history, pcm)
        # Reserve lookahead for correlation without dropping samples from the next tail.
        fade = min(self.fade, len(audio) - n)
        if fade:
            search = min(64, len(audio) - n - fade)
            chunk = audio[-(n+fade+search):]
            if self.tail is None:
                # Center the first tail so the next block can align in either direction.
                chunk = chunk[search // 2:]
            else:
                chunk = sola_crossfade(self.tail, chunk, fade, search)
            self.tail = chunk[n:n+fade].copy()
            audio = chunk[:n]
        if audio.shape != pcm.shape or not np.isfinite(audio).all():
            raise ValueError("Invalid RVC converted block")
        if fade:
            _reject_dry(audio, self.history, pcm)
        return np.clip(audio, -.97, .97).astype("<f4", copy=False)


class _PthStream:
    def __init__(self, runner, spec):
        self.runner = runner
        self.n = spec["blockSize"]
        self.profile_revision = spec["profile_revision"]
        self.history = np.zeros(self.n + 16 * spec["extraContextMs"], np.float32)

    def convert(self, pcm):
        if pcm.shape != (self.n,) or not np.isfinite(pcm).all():
            raise ValueError("Invalid microphone frame")
        self.history[:-self.n] = self.history[self.n:]
        self.history[-self.n:] = np.clip(pcm, -1, 1)
        audio = _mono(self.runner.convert(self.history[-self.n:].copy()))
        if audio.shape != pcm.shape:
            raise ValueError("Invalid PyTorch RVC output length")
        _reject_dry(audio, self.history, pcm)
        return np.clip(audio, -.97, .97).astype("<f4", copy=False)


def load_pth_profile(spec, runner_factory=None):
    """Factory(checkpoint, spec, device='cuda') returns a model with open_stream().

    Each runner stream must implement convert(mono16k) -> converted mono16k,
    including its own model-specific context, resampling and overlap handling.
    """
    try:
        import torch
    except ImportError as exc:
        raise RuntimeError("Install CUDA-enabled torch for rvc-pth-v2") from exc
    if not torch.cuda.is_available() or not torch.backends.cudnn.is_available():
        raise RuntimeError("rvc-pth-v2 requires torch CUDA and cuDNN")
    for key in COMPANIONS:
        if key in spec:
            _artifact(spec[key], Path())
    checkpoint = torch.load(io.BytesIO(_verified_bytes(spec)), map_location="cuda", weights_only=True)
    if (not isinstance(checkpoint, dict) or checkpoint.get("version", "v2") != "v2"
            or not isinstance(checkpoint.get("config"), (list, tuple)) or not checkpoint["config"]
            or not isinstance(checkpoint.get("weight"), dict) or not checkpoint["weight"]):
        raise ValueError("Expected RVC v2 config and weight checkpoint")
    if runner_factory is None:
        try:
            from rvc import load_cuda_synthesizer as runner_factory
        except ImportError as exc:
            raise RuntimeError("Install the rvc runtime with rvc.load_cuda_synthesizer for rvc-pth-v2") from exc
    model = runner_factory(checkpoint, spec, device="cuda")

    def open_stream():
        return _PthStream(model.open_stream(), spec)

    if isinstance(getattr(model, "formant_applied", None), bool):
        open_stream.formant_applied = model.formant_applied
    return open_stream


def warmup(open_stream, blocks=6):
    stream = open_stream()
    tone = (.05 * np.sin(2 * np.pi * np.arange(stream.n) * 220 / RATE)).astype(np.float32)
    # Distinguish an inverted tone from a positive copy delayed by half a cycle.
    tone += np.random.default_rng(77).normal(0, .004, stream.n).astype(np.float32)
    for _ in range(blocks):
        stream.convert(tone)
