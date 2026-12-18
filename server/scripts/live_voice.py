"""Offline voice conversion for the projection. Never records microphone audio."""
import argparse
import asyncio
from contextlib import contextmanager, nullcontext, suppress
from collections.abc import Callable
from dataclasses import dataclass
from functools import partial
import gc
import hashlib
import json
import math
import os
from pathlib import Path
import signal
import stat
import struct
import tempfile
import threading
import sys
import time
from urllib.request import urlopen

import numpy as np
import soundfile as sf
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

if __package__:
    from . import llvc_blocks, llvc_state, meanvc_engine, rvc_engine
else:
    import llvc_blocks, llvc_state, meanvc_engine, rvc_engine

ROOT = Path(__file__).resolve().parents[2]
MODEL = llvc_blocks.SOURCE
MODEL_URL = ("https://media.githubusercontent.com/media/Kukumba-777/ai_pretrained_models_for_avcrt/"
             "cf367f6dc96e1d62ce1d7526a9f8b43212717875/llvc_models/KoeAI-LLVC.llvc.onnx")
MODEL_SHA = llvc_blocks.SOURCE_SHA
REFERENCE_BLOCK = 416
REFERENCE_MODEL = llvc_blocks.candidate_path(REFERENCE_BLOCK, MODEL.parent)
REFERENCE_SHA = llvc_blocks.BLOCK_SHA[REFERENCE_BLOCK]
PROTOCOL = "onigiri.llvc.1"
RATE = 16000
RVC_SOLA_LOOKAHEAD = 1280  # 80 ms at 16 kHz
# These are audition profiles over one neural reference timbre. A separate
# licensed model can be assigned to each voice without changing the UI.
PITCH = {"female_lively": 0.93, "female_warm": 0.89, "male_host": 0.61}


def fetch_reference():
    if MODEL.exists():
        if hashlib.sha256(MODEL.read_bytes()).hexdigest() != MODEL_SHA:
            raise ValueError("Existing reference file differs. Move it before installing.")
        return
    MODEL.parent.mkdir(parents=True, exist_ok=True)
    with urlopen(MODEL_URL, timeout=60) as response:
        blob = response.read(14_000_000)
    if hashlib.sha256(blob).hexdigest() != MODEL_SHA:
        raise ValueError("Reference model hash does not match.")
    llvc_blocks.write_verified(MODEL, blob, MODEL_SHA)


def prepare_reference():
    # Normal startup is strictly offline. Verify the source even with a
    # cached derivative. A mismatch must never silently select another graph.
    return llvc_blocks.build(REFERENCE_BLOCK, MODEL.parent, source=MODEL)


def load_session(model, expected_sha, *, merge_state=False):
    raw = model.read_bytes() if model.is_file() else None
    if not raw or hashlib.sha256(raw).hexdigest() != expected_sha:
        raise ValueError("Missing voice model or invalid SHA-256. Use --install for the reference.")
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    # Only the bundled, verified 416 graph has disjoint encoder updates.
    # Keep the disk and custom profiles unchanged. The derived in-memory
    # graph is pinned too, and failure to verify aborts before mic access.
    graph = llvc_state.derive(raw) if merge_state else raw
    session = ort.InferenceSession(graph, options, providers=["CPUExecutionProvider"])
    meta = session.get_modelmeta().custom_metadata_map
    if meta.get("avcrt_format") != "llvc-stream-v1" or meta.get("sample_rate") != str(RATE):
        raise ValueError("Expected a 16 kHz LLVC streaming graph.")
    if meta.get("left_samples") != "16" or meta.get("right_samples") != "16":
        raise ValueError("Unexpected model context.")
    ins = session.get_inputs()
    outs = session.get_outputs()
    if [i.name for i in ins] != ["pcm", "encoder", "decoder", "synthesis", "prenet"]:
        raise ValueError("Unsupported streaming state.")
    if [i.name for i in outs] != ["audio"] + ["next_" + i.name for i in ins[1:]]:
        raise ValueError("Unexpected streaming outputs.")
    n = outs[0].shape[-1]
    if not isinstance(n, int) or not 160 <= n <= 1600 or ins[0].shape != [1, 1, n + 32]:
        raise ValueError("Unexpected LLVC frame size.")
    for i, o in zip(ins[1:], outs[1:]):
        if i.shape != o.shape or i.type != "tensor(float)":
            raise ValueError("Unusable neural state.")
    return session


class Pitch:
    """Pitch only the converted stream with correlation-aligned overlap-add."""

    def __init__(self, ratio, n, longer=False):
        self.hop = 208 if longer and n % 208 == 0 else next((h for h in range(120, 63, -1) if n % h == 0), 0)
        if not self.hop or not 0.6 <= ratio <= 1.3:
            raise ValueError("Invalid pitch ratio or incompatible block length.")
        self.ratio = ratio
        h = self.hop
        self.tail = np.zeros(h, np.float32)
        self.wave = np.zeros(512, np.float32)
        self.window = np.sin((np.arange(h) + 0.5) * (np.pi / (2 * h))).astype(np.float32) ** 2
        self.pos = np.arange(2 * h) * ratio
        self.index = self.pos.astype(np.int32)
        self.frac = (self.pos - self.index).astype(np.float32)
        self.delay = 0 if ratio == 1 else 82 + int(self.index[-1]) - h
        self.look = np.arange(0, 161, 2)[:, None] + self.index[None, :h]
        self.bias = np.abs(np.arange(-80, 81, 2)) * 0.00065

    def process(self, neural):
        if self.ratio == 1:
            return neural
        h = self.hop
        buf = np.concatenate((self.wave, neural))
        out = np.empty_like(neural)
        for start in range(0, len(neural), h):
            base = start + 512 + h - 162 - self.index[-1]
            # Match on the same interpolated waveform used for synthesis.
            left = base + self.look
            candidates = buf[left] * (1 - self.frac[:h]) + buf[left+1] * self.frac[:h]
            energy = np.einsum("ij,ij->i", candidates, candidates)
            score = np.einsum("ij,j->i", candidates, self.tail) / np.sqrt(
                np.maximum(energy * np.dot(self.tail, self.tail), 1e-10))
            best = 2 * np.argmax(score - self.bias)
            pos = base + best + self.index
            shifted = buf[pos] * (1 - self.frac) + buf[pos + 1] * self.frac
            out[start:start + h] = self.tail * (1 - self.window) + shifted[:h] * self.window
            self.tail = shifted[h:]
        self.wave[:] = buf[-512:]
        return out


class ReferenceTimbre:
    """Post-process only LLVC output. Preserve consonants when lowering voiced pitch.

    The built-in graph has a soft top end. Pitching the whole spectrum down moves
    already faint fricatives lower still. Use the unshifted *neural* high band,
    and restore part of the vocal tract envelope on the shifted low band. Both
    inputs here have been through the same neural model, never a microphone tap.
    """

    def __init__(self, role, pitch):
        if role not in PITCH:
            raise ValueError("Unknown reference voicing.")
        h = 104  # 6.5 ms hop, sine-windowed 50% overlap
        self.hop = h
        self.delay = np.zeros(pitch.delay, np.float32)
        self.history = np.zeros((2, h), np.float32)
        self.tail = np.zeros(h, np.float32)
        self.window = np.sin(np.pi * (np.arange(h * 2) + 0.5) / (2*h)).astype(np.float32)
        f = np.fft.rfftfreq(h * 2, 1 / RATE)
        male = role == "male_host"
        warm = role == "female_warm"
        # The formant shift is gentler than the fundamental-frequency shift.
        formant = 0.87 if male else 0.97 if warm else 1.
        bands = np.minimum(np.arange(h + 1) / formant, h)
        self.lo = np.floor(bands).astype(np.int32)
        self.hi = np.minimum(self.lo + 1, h)
        self.blend = (bands - self.lo).astype(np.float32)
        self.strength = (np.minimum(1., f / 220) * (0.88 if male else 0.5)).astype(np.float32)
        distance = np.minimum(np.arange(h*2), h*2 - np.arange(h*2))
        self.lifter = np.exp(-0.5 * (distance / 19)**2).astype(np.float32)
        # Apply the same equalization to every frame of a given role. There is
        # no per-word automatic gain pumping or normalization of ambient noise.
        hz = [0,70,160,380,580,860,1200,1600,2500,3500,5500,6800,8000]
        gains = ([-12,-6,-1,-1,0,1,2,4,7,8,11,12,8] if male else
                 [-12,-5,-1,-1,-1,0,3,6,7,8,10,10,6])
        amount = 1.05 if male else 1.15 if warm else 1.40
        trim = 3.3 if male else 1.15 if warm else 0.9
        self.eq = np.power(10., (np.interp(f, hz, gains) * amount + trim) / 20).astype(np.float32)
        self.crossover = np.clip((f - 2100) / 1500, 0, 1).astype(np.float32)
        self.sibilants = int(np.searchsorted(f, 2200))

    def process(self, neural, shifted):
        h = self.hop
        delayed = np.concatenate((self.delay, neural))
        self.delay[:] = delayed[len(neural):]
        pair = np.stack((delayed[:len(neural)], shifted))
        samples = np.concatenate((self.history, pair), axis=1)
        self.history[:] = pair[:, -h:]
        frames = np.lib.stride_tricks.sliding_window_view(samples, h*2, axis=1)[:, ::h] * self.window
        spectrum = np.fft.rfft(frames)
        magnitude = np.abs(spectrum)
        # Smooth log spectra in the cepstral domain to avoid transferring
        # individual harmonics or flattening Cantonese lexical pitch contours.
        cepstrum = np.fft.irfft(np.log(np.maximum(magnitude, 1e-5)))
        source, current = np.fft.rfft(cepstrum * self.lifter).real
        target = source[:, self.lo] * (1-self.blend) + source[:, self.hi] * self.blend
        correction = np.exp(np.clip(target-current, -1.7, 1.7) * self.strength)
        power = np.square(magnitude[0])
        high_ratio = np.sqrt(power[:, self.sibilants:].sum(1) / (power.sum(1) + 1e-10))
        fricative = np.clip((high_ratio - 0.25) / 0.35, 0, 1)
        angle = np.maximum(self.crossover, fricative[:, None]) * (np.pi * 0.5)
        mixed = spectrum[1] * correction * np.cos(angle) + spectrum[0] * np.sin(angle)
        # Suppress the graph's own very low-level idle residual, with the same
        # overlap window as the voice so that silence transitions do not click.
        level = np.sqrt(2 * np.mean(np.square(frames[0]), axis=1))
        gate = np.clip((level - 0.00012) / 0.0005, 0, 1)
        output = np.fft.irfft(mixed * self.eq) * self.window * gate[:, None]
        ready = output[:, :h].copy()
        ready[0] += self.tail
        ready[1:] += output[:-1, h:]
        self.tail[:] = output[-1, h:]
        return ready.reshape(-1)


@contextmanager
def live_audio_task():
    """Register only the active converter thread as Windows multimedia audio.

    No process priority, registry or machine setting is changed. Other OSes,
    unavailable MMCSS, and offline renders keep their normal scheduling.
    """
    registration = None
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes
        try:
            avrt = ctypes.WinDLL("avrt.dll", winmode=0x800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
            register = avrt.AvSetMmThreadCharacteristicsW
            register.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(wintypes.DWORD)]
            register.restype = wintypes.HANDLE
            release = avrt.AvRevertMmThreadCharacteristics
            release.argtypes = [wintypes.HANDLE]
            release.restype = wintypes.BOOL
            index = wintypes.DWORD()
            registration = register("Audio", ctypes.byref(index))
        except (OSError, AttributeError):
            pass
    try:
        yield bool(registration)
    finally:
        if registration:
            release(registration)


class Stream:
    """One fresh recurrent state per handover. Only the model output leaves the worker."""

    def __init__(self, session, ratio, reference_role=None, profile_revision=""):
        self.profile_revision = profile_revision
        self.session = session
        self.n = session.get_outputs()[0].shape[-1]
        self.pitch = Pitch(ratio, self.n, longer=reference_role == "male_host")
        self.timbre = ReferenceTimbre(reference_role, self.pitch) if reference_role else None
        self.state = {i.name: np.zeros(i.shape, np.float32) for i in session.get_inputs()[1:]}
        self.context = np.zeros(32, np.float32)

    def close(self):
        self.state.clear()
        self.session = None

    def convert(self, pcm):
        if pcm.shape != (self.n,) or not np.isfinite(pcm).all():
            raise ValueError("Invalid microphone frame.")
        # One millisecond of left context plus one millisecond of lookahead.
        block = np.concatenate((self.context, np.clip(pcm, -1, 1)))
        try:
            result = self.session.run(None, {"pcm": block[None, None, :], **self.state})
        except Exception as exc:
            raise RuntimeError("Neural conversion unavailable.") from exc
        if len(result) != len(self.state) + 1 or not all(np.isfinite(v).all() for v in result):
            raise ValueError("Neural conversion failed.")
        neural = result[0].reshape(-1)
        if neural.shape != pcm.shape:
            raise ValueError("Neural conversion failed.")
        for dry in (pcm, block[32:], block[16:-16], block[:-32]):
            if np.any(dry) and np.allclose(dry, neural, rtol=1e-5, atol=1e-9):
                raise ValueError("Model bypass detected.")
        converted = self.pitch.process(neural)
        if self.timbre is not None:
            converted = self.timbre.process(neural, converted)
        if not np.isfinite(converted).all():
            raise ValueError("Invalid converted audio.")
        self.context[:] = block[-32:]
        self.state.update(zip(self.state, result[1:]))
        return np.ascontiguousarray(np.clip(converted, -0.97, 0.97), dtype="<f4")


def profile_revision(model_sha, ratio, reference_role):
    # load_session verifies the source bytes and the derived reference graph.
    params = ["LLVC", PROTOCOL, RATE, model_sha, float(ratio), reference_role,
              llvc_state.STATE_SHA if reference_role else None]
    return hashlib.sha256(json.dumps(params, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def load_profiles(path):
    sessions = {}
    if path:
        specs = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(specs, dict) or not specs or set(specs) - PITCH.keys():
            raise ValueError("Invalid voice profile IDs.")
        directory = path.parent
    else:
        reference = prepare_reference()
        specs = {k: {"file": str(reference), "sha256": REFERENCE_SHA, "ratio": v}
                 for k, v in PITCH.items()}
        directory = ROOT
    profiles = {}
    for voice_id, spec in specs.items():
        model = (directory / spec["file"]).resolve()
        key = (model, spec["sha256"])
        if key not in sessions:
            sessions[key] = load_session(*key, merge_state=not path)
            if not path and sessions[key].get_outputs()[0].shape != [1,1,REFERENCE_BLOCK]:
                raise ValueError("Unexpected reference frame size")
        # Custom licensed graphs keep their existing per-model ratio and EQ.
        ratio = float(spec.get("ratio", 1))
        role = None if path else voice_id
        revision = profile_revision(spec["sha256"], ratio, role)
        profiles[voice_id] = (sessions[key], ratio, role, revision)
        # Fail before any microphone can be requested.
        probe = Stream(*profiles[voice_id])
        tone = (0.12 * np.sin(2 * np.pi * np.arange(probe.n) * 181 / RATE)).astype(np.float32)
        results = [probe.convert(tone) for _ in range(3)]
        if not any(np.max(np.abs(x)) > 1e-7 for x in results):
            raise ValueError("No neural output.")
    return profiles


@dataclass(frozen=True)
class VoiceProfile:
    engine: str
    provider: str
    block_size: int
    profile_label: str
    profile_revision: str
    factory: Callable
    steps: int | None = None
    tuning: dict | None = None
    cleanup: Callable | None = None
    encoder_provider: str | None = None
    encoder_threads: int | None = None
    active_providers: dict | None = None

    def open_stream(self):
        stream = self.factory()
        stream.profile_revision = self.profile_revision
        return stream


def _cleanup_all(callbacks):
    seen = set()
    for callback in callbacks:
        if callable(callback):
            key = (id(getattr(callback, "__self__", None)), id(getattr(callback, "__func__", callback)))
            if key not in seen:
                seen.add(key)
                with suppress(Exception):
                    callback()


def close_profiles(profiles):
    _cleanup_all(getattr(entry[0], "close", None) if isinstance(entry, tuple) else entry.cleanup
                 for entry in profiles.values())
    if isinstance(profiles, dict):
        profiles.clear()
    gc.collect()
    torch = sys.modules.get("torch")
    with suppress(Exception):
        if torch is not None and torch.cuda.is_available():
            torch.cuda.empty_cache()


def _normalize_profile(entry, reference=False):
    if isinstance(entry, VoiceProfile):
        return entry
    return VoiceProfile("LLVC", "CPUExecutionProvider", entry[0].get_outputs()[0].shape[-1],
                        "CPU 試聲" if reference else "CPU 獨立模型",
                        entry[3] if len(entry) > 3 else "", partial(Stream, *entry))


def _probe(profile, *, max_p95_ms=None, blocks=5):
    stream = profile.open_stream()
    try:
        t = 2 * np.pi * np.arange(blocks * stream.n) / RATE
        dry = (.06 * np.sin(181*t) + .04 * np.sin(419*t) + .03 * np.sin(962*t)).astype(np.float32)
        results, costs = [], []
        for end in range(stream.n, len(dry) + 1, stream.n):
            pcm = dry[end-stream.n:end].copy()
            start = time.perf_counter()
            out = stream.convert(pcm)
            costs.append((time.perf_counter() - start) * 1000)
            results.append(meanvc_engine.clamp_finite_frame(out, stream.n, limit=0.97))
            if meanvc_engine.matches_scaled_dry_window(out, dry[:end]):
                raise ValueError("Scaled model bypass detected.")
        if not any(np.max(np.abs(x)) > 1e-7 for x in results):
            raise ValueError("No neural output.")
        p95 = np.percentile(costs[1:] or costs, 95)
        frame_ms = 1000.0 * stream.n / RATE
        budget_ms = frame_ms if max_p95_ms is None else max_p95_ms
        if budget_ms > 0 and p95 > budget_ms:
            raise RuntimeError(f"{profile.engine} readiness latency exceeded frame budget "
                               f"({p95:.1f} ms > {budget_ms:.1f} ms)")
    finally:
        close = getattr(stream, "close", None)
        if callable(close):
            close()


def meanvc_revision(steps, models_sha, embedding_sha, *, encoder_provider=None):
    params = ["MeanVC2", PROTOCOL, RATE, rvc_engine.CUDA, steps, models_sha, embedding_sha]
    if isinstance(encoder_provider, str):
        params.append(encoder_provider)
    return hashlib.sha256(json.dumps(params, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def meanvc_specs(models_dir, anchors_dir, profiles_path, steps, *, encoder_provider="cpu"):
    if type(steps) is not int or steps not in (1, 2):
        raise ValueError("Expected 1 or 2 MeanVC2 steps")
    if encoder_provider is not None and encoder_provider not in meanvc_engine.PROVIDERS:
        raise ValueError("Choose cpu or cuda encoder provider")
    models_sha = meanvc_engine.verify_runtime_models(models_dir)
    if profiles_path:
        specs = meanvc_engine.load_custom_profiles(profiles_path, PITCH.keys())
    else:
        specs = {key: dict(embedding=value, sha256=hashlib.sha256(value.astype("<f4").tobytes()).hexdigest())
                 for key, value in meanvc_engine.load_anchors(anchors_dir).items()}
    for spec in specs.values():
        spec["steps"] = spec.get("steps") or steps
        spec["models_sha"] = models_sha
        spec["profile_revision"] = meanvc_revision(spec["steps"], models_sha, spec["sha256"],
                                                  encoder_provider=encoder_provider)
    return specs


def load_meanvc2_profiles(models_dir=meanvc_engine.DEFAULT, anchors_dir=ROOT / "artifacts/mc-two-01",
                          profiles_path=None, steps=2, *, probe_budget_ms=None):
    specs = meanvc_specs(models_dir, anchors_dir, profiles_path, steps)
    models = meanvc_engine.Models(models_dir, threads=1, provider="cuda")
    try:
        enc_provider = getattr(models, "encoder_provider", None)
        enc_threads = getattr(models, "encoder_threads", None)
        active_eps = getattr(models, "active_providers", None)
        if not isinstance(enc_provider, str):
            enc_provider = None
        if not isinstance(enc_threads, int) or isinstance(enc_threads, bool):
            enc_threads = None
        if not isinstance(active_eps, dict):
            active_eps = None
        for count in sorted({row["steps"] for row in specs.values()}):
            meanvc_engine.warmup(models, steps=count, dual=True, blocks=6)
        profiles = {}
        for key, spec in specs.items():
            revision = spec["profile_revision"]
            if enc_provider is not None:
                revision = meanvc_revision(spec["steps"], spec["models_sha"], spec["sha256"],
                                           encoder_provider=enc_provider)
            factory = partial(meanvc_engine.Voice, models, spec["embedding"], steps=spec["steps"], dual=True)
            profiles[key] = VoiceProfile("MeanVC2", rvc_engine.CUDA, meanvc_engine.BLOCK,
                                         "CUDA · 限後台無返聽 (~230 ms)", revision,
                                         factory, steps=spec["steps"], cleanup=models.close,
                                         encoder_provider=enc_provider, encoder_threads=enc_threads,
                                         active_providers=active_eps)
            _probe(profiles[key], max_p95_ms=probe_budget_ms)
        return profiles
    except BaseException:
        models.close()
        raise


def rvc_tuning(spec, formant_applied=None):
    tuning = {k: spec[k] for k in ("pitchShift", "formantShift", "f0Method", "format")}
    if formant_applied is not None:
        tuning["formantApplied"] = bool(formant_applied)
    return tuning


def load_rvc_profiles(profiles_path, *, probe_budget_ms=None):
    if not profiles_path:
        raise ValueError("RVC CUDA requires --profiles")
    profiles = {}
    sessions = {}  # One load only. Each open_stream still creates fresh audio state.
    callbacks = []

    def cleanup():
        callbacks.extend(getattr(session, "close", None) for session in sessions.values())
        _cleanup_all(callbacks)
        callbacks.clear()
        sessions.clear()

    try:
        for key, spec in rvc_engine.validate_profiles_manifest(profiles_path, PITCH.keys()).items():
            if spec["format"] == "rvc-onnx-v1":
                model = rvc_engine.RvcOnnxModel(spec, sessions=sessions)
                factory = model.open_stream
                applied = model.formant_applied
            else:
                factory = rvc_engine.load_pth_profile(spec)
                applied = getattr(factory, "formant_applied", None)
            callbacks.append(getattr(factory, "close", None))
            tuning = rvc_tuning(spec, formant_applied=applied if isinstance(applied, bool) else None)
            label = f"CUDA · {spec['f0Method'].upper()} ({spec['pitchShift']:+.1f}st)"
            profile = VoiceProfile("RVC", rvc_engine.CUDA, spec["blockSize"], label,
                                   spec["profile_revision"], factory, tuning=tuning, cleanup=cleanup)
            rvc_engine.warmup(profile.open_stream)
            _probe(profile, max_p95_ms=probe_budget_ms)
            profiles[key] = profile
        return profiles
    except BaseException:
        cleanup()
        raise


def health_status(profiles, reference):
    if not profiles:
        raise ValueError("Load at least one verified voice before binding.")
    rows = {key: _normalize_profile(value, reference) for key, value in profiles.items()}
    first = next(iter(rows.values()))
    if any(p.engine != first.engine or p.provider != first.provider for p in rows.values()):
        raise ValueError("Inconsistent voice engines")
    reference = reference and first.engine == "LLVC"
    extra = {}
    if first.engine == "MeanVC2":
        steps = {k: p.steps for k, p in rows.items()}
        extra = dict(backstageLatencyWarning=True, estimatedPaLatencyMs=230,
                     steps=first.steps if len(set(steps.values())) == 1 else steps)
        if isinstance(first.encoder_provider, str):
            extra["encoderProvider"] = first.encoder_provider
            extra["hybrid"] = first.encoder_provider == "cpu" and first.provider == rvc_engine.CUDA
            if first.encoder_provider in meanvc_engine.PROVIDERS:
                extra["encoderEp"] = meanvc_engine.PROVIDERS[first.encoder_provider]
        if isinstance(first.encoder_threads, int) and not isinstance(first.encoder_threads, bool):
            extra["encoderThreads"] = first.encoder_threads
        if isinstance(first.active_providers, dict):
            extra["activeProviders"] = first.active_providers
    elif first.engine == "RVC":
        tuning = {k: p.tuning for k, p in rows.items()}
        extra = dict(tuning=tuning)
        applied = [t["formantApplied"] for t in tuning.values()
                   if isinstance(t, dict) and isinstance(t.get("formantApplied"), bool)]
        if len(applied) == len(rows):
            extra["formantApplied"] = all(applied)
    lengths = {key: p.block_size for key, p in rows.items()}
    revisions = {key: p.profile_revision for key, p in rows.items()}
    common = next(iter(lengths.values())) if len(set(lengths.values())) == 1 else None
    return {
        **extra, "id": "onigiri-" + first.engine.lower(), "ready": True, "profiles": list(profiles),
        "engine": first.engine, "provider": first.provider, "sampleRate": RATE, "protocol": PROTOCOL,
        "profileRevisions": revisions,
        "profileRevision": hashlib.sha256(json.dumps(revisions, sort_keys=True, allow_nan=False).encode()).hexdigest()
        if all(revisions.values()) else "",
        "blockSize": common, "blockSizes": lengths, "reference": reference,
        "referenceGraphSha256": llvc_state.STATE_SHA if reference and common == REFERENCE_BLOCK else None,
        "blockMs": 1000*common/RATE if common else None,
    }


def _is_stdin_pipe(stream):
    try:
        return stream is not None and not stream.closed and stat.S_ISFIFO(os.fstat(stream.fileno()).st_mode)
    except (AttributeError, OSError, ValueError):
        return False


def _request_stop(loop, stop_event):
    with suppress(RuntimeError):
        loop.call_soon_threadsafe(stop_event.set)


def _start_stdin_eof_watcher(loop, stop_event, stdin_stream=None):
    if stdin_stream is None:
        if not _is_stdin_pipe(sys.stdin):
            return None
        # Avoid holding the buffered stdin lock during interpreter shutdown.
        read = partial(os.read, sys.stdin.fileno())
    else:
        read = stdin_stream.read

    def watch():
        with suppress(OSError, ValueError):
            while read(64):
                pass
        _request_stop(loop, stop_event)

    watcher = threading.Thread(target=watch, daemon=True)
    watcher.start()
    return watcher


@contextmanager
def _shutdown_signals(loop, stop_event):
    previous = {}

    def shutdown(*_):
        _request_stop(loop, stop_event)

    try:
        if threading.current_thread() is threading.main_thread():
            for name in ("SIGINT", "SIGTERM", "SIGBREAK"):
                sig = getattr(signal, name, None)
                if sig is not None:
                    previous[sig] = signal.signal(sig, shutdown)
        yield
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


async def run_service(profiles, port, stage_port, reference, *, stop_event=None,
                      watch_stdin=False, stdin_stream=None, install_signals=False,
                      frame_deadline_ms=None, max_sustained_lag_ms=None, max_consecutive_overruns=6):
    origins = [f"http://{name}:{stage_port}" for name in ("127.0.0.1", "localhost", "[::1]")]
    status = health_status(profiles, reference)
    ready = json.dumps(status, allow_nan=False)
    active = None

    def health(socket, request):
        # websockets 15 only parses GET requests. Leave the existing conversion
        # protocol, its origin check and its one-at-a-time lock unchanged.
        if request.path != "/health":
            return None
        port_number = socket.local_address[1]
        hosts = {f"{host}:{port_number}" for host in ("127.0.0.1", "localhost")}
        requested_hosts = request.headers.get_all("Host")
        if (socket.remote_address[0] != "127.0.0.1" or len(requested_hosts) != 1
                or requested_hosts[0].lower() not in hosts or "Upgrade" in request.headers
                or any(o not in origins for o in request.headers.get_all("Origin"))):
            return socket.respond(403, "Local health check only.")
        response = socket.respond(200, ready)
        del response.headers["Content-Type"]
        response.headers["Content-Type"] = "application/json; charset=utf-8"
        response.headers["Cache-Control"] = "no-store"
        return response

    async def connection(socket):
        nonlocal active
        stream = None
        if socket.request.path != "/convert" or socket.subprotocol != PROTOCOL:
            return await socket.close(1008)
        try:
            hello = json.loads(await asyncio.wait_for(socket.recv(), timeout=3))
            voice_id = hello.get("voiceId")
            if voice_id not in profiles or active is not None:
                await socket.send(json.dumps({"ready": False}, allow_nan=False))
                return
            check = hello.get("checkOnly") is True
            profile = _normalize_profile(profiles[voice_id], reference)
            if check:
                revision, size = profile.profile_revision, profile.block_size
            else:
                stream = profile.open_stream()
                active = socket
                revision, size = stream.profile_revision, stream.n
            await socket.send(json.dumps({
                "ready": True, "engine": profile.engine, "voiceId": voice_id, "sampleRate": RATE,
                "profileRevision": revision,
                "blockSize": size, "profile": profile.profile_label
            }, allow_nan=False))
            # A check may hold the socket while the OS grants access. No mic
            # frame is required, recorded, echoed or written to a log.
            if check:
                await asyncio.wait_for(socket.wait_closed(), timeout=20)
                return
            with live_audio_task():
                expected = 1
                frame_ms = 1000.0 * stream.n / RATE
                single_limit = max(frame_ms * 8.0, 250.0) if frame_deadline_ms is None else frame_deadline_ms
                lag_limit = max(frame_ms * 4.0, 160.0) if max_sustained_lag_ms is None else max_sustained_lag_ms
                lag_ms = 0.0
                overruns = 0
                while True:
                    data = await asyncio.wait_for(socket.recv(), timeout=9)
                    if not isinstance(data, bytes) or len(data) != 4 + 4 * stream.n:
                        return await socket.close(1003)
                    if struct.unpack_from("<I", data)[0] != expected:
                        return await socket.close(1008)
                    pcm = np.frombuffer(data, dtype="<f4", offset=4)
                    t0 = time.perf_counter()
                    processed = stream.convert(pcm)
                    elapsed_ms = (time.perf_counter() - t0) * 1000.0
                    lag_ms = max(0.0, lag_ms + elapsed_ms - frame_ms)
                    overruns = overruns + 1 if elapsed_ms > frame_ms else 0
                    if ((single_limit > 0 and elapsed_ms > single_limit)
                            or (max_consecutive_overruns > 0 and overruns >= max_consecutive_overruns
                                and lag_ms > lag_limit)):
                        raise RuntimeError("Conversion frame deadline exceeded")
                    processed = meanvc_engine.clamp_finite_frame(processed, stream.n, limit=0.97)
                    await socket.send(struct.pack("<I", expected) + processed.tobytes())
                    expected += 1
        except (ConnectionClosed, TimeoutError):
            pass
        except RuntimeError:
            await socket.close(1011)
        except (ValueError, KeyError, TypeError, AttributeError):
            await socket.close(1008)
        finally:
            if stream is not None:
                _cleanup_all([getattr(stream, "close", None)])
            if active is socket:
                active = None

    loop = asyncio.get_running_loop()
    stop = stop_event if stop_event is not None else asyncio.Event()
    with _shutdown_signals(loop, stop) if install_signals else nullcontext():
        if watch_stdin:
            _start_stdin_eof_watcher(loop, stop, stdin_stream)
        async with serve(connection, "127.0.0.1", port, origins=origins, subprotocols=[PROTOCOL],
                         process_request=health, compression=None, max_size=16384, max_queue=4, close_timeout=1):
            print(json.dumps({"ready": True, "port": port, "engine": status["engine"],
                              "provider": status["provider"], "voices": list(profiles)}, allow_nan=False), flush=True)
            await stop.wait()
            if active is not None:
                with suppress(ConnectionClosed, OSError, TimeoutError):
                    await asyncio.wait_for(active.close(1001, "Server shutting down"), timeout=1)


def resample_audio(samples, src_rate, dst_rate=RATE):
    """Resample mono audio, including on installations without SciPy."""
    for rate in (src_rate, dst_rate):
        if (not isinstance(rate, (int, float, np.integer, np.floating))
                or isinstance(rate, bool) or not math.isfinite(rate) or rate <= 0):
            raise ValueError("Sample rates must be positive and finite.")
    x = np.asarray(samples)
    if x.ndim != 1 or x.dtype.kind not in "iuf" or not np.isfinite(x).all():
        raise ValueError("Expected finite mono audio.")
    if not x.size:
        return np.empty(0, dtype=np.float32)
    if src_rate == dst_rate:
        return np.asarray(x, dtype=np.float32)

    up = down = None
    if int(src_rate) == src_rate and int(dst_rate) == dst_rate:
        g = math.gcd(int(src_rate), int(dst_rate))
        up, down = int(dst_rate) // g, int(src_rate) // g
        if max(up, down) <= 1000:
            try:
                from scipy.signal import resample_poly
            except ImportError:
                pass
            else:
                return resample_poly(x.astype(np.float64), up, down).astype(np.float32)

    step = float(src_rate) / float(dst_rate)
    cutoff = 0.90 * min(1.0, 1.0 / step)
    radius = max(32, min(256, math.ceil(16 * max(1.0, step))))
    offsets = np.arange(-radius, radius + 1)
    beta = 7.5
    scale = np.i0(beta)

    def kernels(phases):
        distance = offsets - phases[:, None]
        window = np.i0(beta * np.sqrt(np.maximum(0, 1 - (distance / radius)**2))) / scale
        window[np.abs(distance) > radius] = 0
        weights = cutoff * np.sinc(cutoff * distance) * window
        return weights / weights.sum(axis=1, keepdims=True)

    # Integer phase indices avoid drift and reuse the FIR across chunks.
    bank = kernels(np.arange(up) / up) if up is not None and up <= 256 else None
    padded = np.pad(x.astype(np.float64, copy=False), radius, mode="edge")
    out = np.empty(max(1, round(x.size * float(dst_rate) / float(src_rate))), dtype=np.float32)
    for start in range(0, out.size, 2048):
        indices = np.arange(start, min(start + 2048, out.size), dtype=np.int64)
        if bank is not None:
            centers, phases = np.divmod(indices * down, up)
            weights = bank[phases]
        else:
            positions = indices * step
            centers = positions.astype(np.int64)
            weights = kernels(positions - centers)
        frames = padded[centers[:, None] + radius + offsets]
        out[start:start + 2048] = np.einsum("ij,ij->i", frames, weights)
    return out


def _render_tail_pad(profile_obj, stream, input_len):
    n = stream.n
    if getattr(stream, "timbre", None) is not None and n == REFERENCE_BLOCK:
        # Keep reference auditions comparable sample for sample.
        return (-input_len) % 832 + 832
    fade = getattr(stream, "fade", 0)
    if profile_obj.engine == "RVC" or (isinstance(fade, int) and fade > 0):
        lookahead = max(RVC_SOLA_LOOKAHEAD, int(fade or 0))
        total = ((input_len + max(n, lookahead) + n - 1) // n) * n
        return total - input_len
    return (-input_len) % n + n


def render(profile, src, dst):
    if dst.exists():
        raise FileExistsError("Choose a new output file.")
    x, rate = sf.read(src, dtype="float32", always_2d=True)
    if not x.size or not np.isfinite(x).all():
        raise ValueError("Input audio must be non-empty and finite.")
    x = resample_audio(x.mean(axis=1), rate, RATE)
    profile_obj = _normalize_profile(profile)
    stream = profile_obj.open_stream()
    try:
        n = stream.n
        padded = np.pad(x, (0, _render_tail_pad(profile_obj, stream, len(x))))
        blocks, costs = [], []
        for i in range(0, len(padded), n):
            start = time.perf_counter()
            processed = stream.convert(padded[i:i + n])
            blocks.append(meanvc_engine.clamp_finite_frame(processed, n, limit=0.97))
            costs.append((time.perf_counter() - start) * 1000)
    finally:
        close = getattr(stream, "close", None)
        if callable(close):
            close()
    result = timings(costs, n)
    dst.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=dst.parent, suffix=".wav", delete=False) as temp:
        tmp = Path(temp.name)
    try:
        sf.write(tmp, np.concatenate(blocks), RATE, subtype="PCM_16")
        if dst.exists():
            raise FileExistsError("Choose a new output file.")
        os.replace(tmp, dst)
    finally:
        tmp.unlink(missing_ok=True)
    return result


def timings(costs, n):
    return dict(frames=len(costs), frame_ms=1000 * n / RATE,
                **{f"p{q}_ms": round(float(np.percentile(costs, q)), 3) for q in [50, 95, 100]})


def benchmark(profile):
    stream = _normalize_profile(profile).open_stream()
    n = stream.n
    signal = (0.13 * np.sin(2 * np.pi * np.arange(n) * 223 / RATE)).astype(np.float32)
    costs = []
    for i in range(110):
        start = time.perf_counter()
        processed = stream.convert(signal)
        audio = meanvc_engine.clamp_finite_frame(processed, stream.n, limit=0.97)
        elapsed = (time.perf_counter() - start) * 1000
        if not np.isfinite(audio).all() or np.array_equal(audio, signal):
            raise ValueError("Failed conversion self-test")
        if i >= 10:
            costs.append(elapsed)
    return timings(costs, n)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", choices=("llvc", "meanvc2-cuda", "rvc-cuda"), default="llvc")
    parser.add_argument("--meanvc-models", type=Path)
    parser.add_argument("--meanvc-anchors", type=Path, default=None)
    parser.add_argument("--meanvc-steps", type=int, choices=(1, 2))
    parser.add_argument("--profiles", type=Path, help="local JSON with licensed per-voice graphs")
    parser.add_argument("--install", action="store_true", help="verify or download the source and prepare the reference graph")
    parser.add_argument("--benchmark", action="store_true")
    parser.add_argument("--port", type=int, default=int(os.getenv("MC_VOICE_PORT", "19982")))
    parser.add_argument("--stage-port", type=int, default=18888)
    parser.add_argument("--input", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--voice", choices=PITCH, default="female_lively")
    args = parser.parse_args()
    if args.engine != "meanvc2-cuda" and any((args.meanvc_models, args.meanvc_anchors, args.meanvc_steps)):
        parser.error("MeanVC options require --engine meanvc2-cuda")
    if args.meanvc_anchors and args.profiles:
        parser.error("--meanvc-anchors cannot be combined with --profiles")
    if args.engine == "rvc-cuda" and not args.profiles:
        parser.error("RVC CUDA requires --profiles")
    if args.install and args.engine != "llvc":
        parser.error("--install requires --engine llvc")
    if args.install:
        fetch_reference()
        reference = prepare_reference()
        print(f"Reference model verified: {reference.name} ({REFERENCE_BLOCK} samples)")
        return
    profiles = None
    try:
        if args.engine == "meanvc2-cuda":
            if not args.profiles and not args.meanvc_anchors:
                args.meanvc_anchors = ROOT / "artifacts/mc-two-01"
            profiles = load_meanvc2_profiles(args.meanvc_models or meanvc_engine.DEFAULT,
                                             args.meanvc_anchors, args.profiles, args.meanvc_steps or 2)
        elif args.engine == "rvc-cuda":
            profiles = load_rvc_profiles(args.profiles)
        else:
            profiles = load_profiles(args.profiles)
        if args.benchmark:
            print(json.dumps({k: benchmark(v) for k, v in profiles.items()}, allow_nan=False))
        elif args.input or args.output:
            if not args.input or not args.output or args.voice not in profiles:
                parser.error("Specify --input, --output and an available voice.")
            print(json.dumps(render(profiles[args.voice], args.input, args.output), allow_nan=False))
        else:
            asyncio.run(run_service(profiles, args.port, args.stage_port,
                                    args.engine == "llvc" and not args.profiles,
                                    watch_stdin=True, install_signals=True))
    finally:
        if profiles is not None:
            close_profiles(profiles)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
