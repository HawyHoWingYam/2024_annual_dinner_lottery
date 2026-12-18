"""Loopback only. CUDA tests use local MeanVC2 and tiny generated ONNX fixtures."""
import ast
import asyncio
from contextlib import asynccontextmanager, chdir, nullcontext, suppress
import errno
import hashlib
import json
import os
import queue
import signal
import subprocess
import threading
import time
from pathlib import Path
import struct
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.request import urlopen

try:
    import numpy as np
    import onnxruntime as ort
    from websockets.asyncio.client import connect
    if __package__:
        from . import live_voice as live, meanvc_engine as mean, rvc_engine as rvc
    else:
        import live_voice as live, meanvc_engine as mean, rvc_engine as rvc
except ModuleNotFoundError as exc:
    if exc.name not in {"numpy", "onnxruntime", "soundfile", "websockets"}:
        raise
    raise unittest.SkipTest("Local voice runtime required") from exc

ROLE = "female_lively"
CUDA = rvc.CUDA in ort.get_available_providers()
MODELS_DIR = Path(os.environ.get("MEANVC_MODELS_DIR") or mean.DEFAULT)
VECTOR = np.ones(256, "<f4").tobytes()


def node(name, shape):
    return SimpleNamespace(name=name, shape=shape, type="tensor(float)")


def graph(inputs, run, outputs=("audio",)):
    return SimpleNamespace(get_inputs=lambda: inputs, run=run,
                           get_outputs=lambda: [node(key, []) for key in outputs])


def single_graph():
    return graph([node("pcm", [1, None]), node("pitch_shift", [1]), node("formant_shift", [])],
                 lambda _, feeds: [-.4 * feeds["pcm"]])


def onnx_fixture(inputs, output, shape, op, reshape=None):
    """IR8/opset13 wire fixture using the project's protobuf encoder. No onnx dependency."""
    e = live.llvc_state._entry

    def value(name, dims, dtype=1):
        dimensions = b"".join(e(1, e(1, d)) for d in dims)
        tensor = e(1, dtype) + e(2, dimensions)
        return e(1, name.encode("utf-8")) + e(2, e(1, tensor))

    data = e(2, b"fixture")
    source = inputs[0][0].encode("utf-8")
    if reshape:
        dims = np.array(reshape, "<i8")
        data += e(5, e(1, len(dims)) + e(2, 7) + e(8, b"dims") + e(9, dims.tobytes()))
        data += e(1, e(1, source) + e(1, b"dims") + e(2, b"reshaped") + e(4, b"Reshape"))
        source = b"reshaped"
    data += e(1, e(1, source) + e(2, output.encode("utf-8")) + e(4, op.encode("utf-8")))
    data += b"".join(e(11, value(*args)) for args in inputs) + e(12, value(output, shape))
    return e(1, 8) + e(7, data) + e(8, e(2, 13))


class GPUVoiceTests(unittest.TestCase):
    NONFINITE = (float("nan"), float("inf"), float("-inf"))

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "voices.json"

    def test_resample_audio_antialiasing_without_scipy(self):
        def rms(x):
            return np.sqrt(np.mean(x**2))

        with patch.dict(sys.modules, {"scipy": None, "scipy.signal": None}):
            for rate, hz in [(48000, 1000), (48000, 4000), (48000, 12000),
                             (48000, 18000), (44100, 4000), (24000, 1000)]:
                with self.subTest(rate=rate, hz=hz):
                    x = np.sin(2 * np.pi * hz * np.arange(rate) / rate)
                    y = live.resample_audio(x, rate)
                    self.assertEqual(y.shape, (16000,))
                    self.assertEqual(y.dtype, np.float32)
                    # Measure steady-state gain over whole cycles outside FIR transients.
                    gain = rms(y[160:-160]) / rms(x)
                    if hz > 8000:
                        self.assertLess(gain, 1e-3)
                    else:
                        self.assertLessEqual(abs(20 * np.log10(gain)), .5)
            x = np.linspace(-1, 1, 123, dtype=np.float32)
            np.testing.assert_array_equal(live.resample_audio(x, 16000), x)
            self.assertEqual(live.resample_audio([], 48000).size, 0)
            for rate in (44101, 24000.5):
                dc = live.resample_audio(np.ones(4000), rate)
                self.assertEqual(len(dc), round(4000 * 16000 / rate))
                np.testing.assert_allclose(dc, 1)
            for bad in (0, -1, np.inf, np.nan, "16000"):
                with self.assertRaises(ValueError):
                    live.resample_audio(x, bad)
                with self.assertRaises(ValueError):
                    live.resample_audio(x, 16000, bad)
            for bad in ([np.nan], [np.inf], [[0]], ["a"], 1):
                with self.assertRaises(ValueError):
                    live.resample_audio(bad, 16000)

    def test_render_pads_rvc_sola_lookahead_and_preserves_tail(self):
        src, dst = self.root / "in.wav", self.root / "out.wav"
        samples = np.zeros(1600, dtype=np.float32)
        samples[1440:] = np.linspace(-.5, .5, 160)
        live.sf.write(src, samples, 16000, subtype="FLOAT")
        delay = np.zeros(1280, dtype=np.float32)

        def convert(frame):
            out = delay[:160].copy()
            delay[:-160] = delay[160:]
            delay[-160:] = frame
            return out

        stream = SimpleNamespace(n=160, fade=1280, convert=convert, close=Mock())
        profile = live.VoiceProfile("RVC", rvc.CUDA, 160, ROLE, "rev", lambda: stream)
        live.render(profile, src, dst)
        stream.close.assert_called_once_with()
        audio, rate = live.sf.read(dst)
        self.assertEqual(rate, 16000)
        self.assertEqual(len(audio), 2880)
        np.testing.assert_allclose(audio[1280:], samples, atol=1 / 32768)

        for n in (160, 640, 1600):
            pad = live._render_tail_pad(profile, SimpleNamespace(n=n), 1600)
            self.assertGreaterEqual(pad, 1280)
            self.assertEqual((1600 + pad) % n, 0)
            if n == 1600:
                self.assertEqual(pad, 1600)
        llvc = SimpleNamespace(engine="LLVC")
        reference = SimpleNamespace(n=416, timbre=.93)
        self.assertEqual(864 + live._render_tail_pad(llvc, reference, 864), 832 * 3)
        self.assertEqual(live._render_tail_pad(llvc, SimpleNamespace(n=160), 161), 319)
        self.assertEqual(live._render_tail_pad(llvc, SimpleNamespace(n=160, fade=1920), 160), 1920)

    def test_render_48k_downsampling_and_atomic_write(self):
        src, dst = self.root / "in.wav", self.root / "out.wav"
        t = np.arange(48000) / 48000
        samples = .4 * (np.sin(2 * np.pi * 1000 * t) + np.sin(2 * np.pi * 18000 * t))
        live.sf.write(src, samples, 48000, subtype="FLOAT")
        frames = []

        def convert(frame):
            frames.append(frame.copy())
            return frame

        stream = SimpleNamespace(n=160, convert=convert, close=Mock())
        profile = live.VoiceProfile("RVC", rvc.CUDA, 160, ROLE, "rev", lambda: stream)
        with patch.dict(sys.modules, {"scipy": None, "scipy.signal": None}):
            live.render(profile, src, dst)
        audio = np.concatenate(frames)[:16000]
        spectrum = 2 * np.abs(np.fft.rfft(audio)) / len(audio)
        self.assertAlmostEqual(spectrum[1000], .4, delta=.005)
        self.assertLess(spectrum[2000], .4e-3)  # 18 kHz folds to 2 kHz
        original = dst.read_bytes()
        with self.assertRaises(FileExistsError):
            live.render(profile, src, dst)
        self.assertEqual(dst.read_bytes(), original)

        retry = self.root / "retry.wav"
        before = set(self.root.iterdir())
        live.sf.write(src, audio, 16000)
        stream.close.reset_mock()
        stream.convert = Mock(side_effect=[audio[:160], RuntimeError("conversion failed")])
        with self.assertRaisesRegex(RuntimeError, "conversion failed"):
            live.render(profile, src, retry)
        stream.close.assert_called_once_with()
        self.assertEqual(set(self.root.iterdir()), before)
        stream.convert = convert
        with patch.object(live.sf, "write", side_effect=OSError("write failed")):
            with self.assertRaisesRegex(OSError, "write failed"):
                live.render(profile, src, retry)
        self.assertEqual(set(self.root.iterdir()), before)
        for invalid in (np.empty(0), np.array([np.nan])):
            live.sf.write(src, invalid, 16000, subtype="FLOAT")
            with self.assertRaises(ValueError):
                live.render(profile, src, retry)
        self.assertEqual(set(self.root.iterdir()), before)

    def artifact(self, name, data=b"fixture"):
        (self.root / name).write_bytes(data)
        return dict(file=name, sha256=hashlib.sha256(data).hexdigest())

    def manifest(self, row, **others):
        self.path.write_text(json.dumps({ROLE: row, **others}), encoding="utf-8")
        return self.path

    def spec(self, row):
        return rvc.validate_profiles_manifest(self.manifest(row), live.PITCH)[ROLE]

    def test_verified_embeddings_and_steps(self):
        row = self.artifact("voice.f32", VECTOR)
        spec = mean.load_custom_profiles(self.manifest(dict(row, steps=1)), live.PITCH)[ROLE]
        self.assertEqual(spec["steps"], 1)
        self.assertEqual(spec["embedding"].shape, (1, 256))
        self.assertEqual(spec["sha256"], row["sha256"])
        for change in (dict(steps=True), dict(steps=3), dict(sha256="0"*64),
                       dict(file="https://invalid/a.f32"), dict(file="//server/a.f32")):
            with self.assertRaises(ValueError):
                mean.load_custom_profiles(self.manifest({**row, **change}), live.PITCH)
        with self.assertRaises(ValueError):
            mean.load_custom_profiles(self.manifest(row, male_host=row), live.PITCH)
        for data in (VECTOR[:-1], np.full(256, np.nan, "<f4").tobytes()):
            with self.assertRaises(ValueError):
                mean.load_custom_profiles(self.manifest(self.artifact("voice.f32", data)), live.PITCH)

    def test_linked_profiles_rejected(self):
        for name, validate in (("x.f32", mean.load_custom_profiles), ("x.onnx", rvc.validate_profiles_manifest)):
            row = self.artifact(name, VECTOR)
            link = self.root / ("link-" + name)
            try:
                link.symlink_to(self.root / name)
                simulate = nullcontext()
            except OSError as exc:
                if (exc.errno not in {errno.EPERM, errno.EACCES, getattr(errno, "ENOTSUP", -1)}
                        and getattr(exc, "winerror", None) != 1314):
                    raise
                # Windows hosts without developer mode lack symlink creation rights.
                link.write_bytes(VECTOR)
                simulate = patch.object(Path, "is_symlink", lambda p: p == link)
            with simulate, self.assertRaises(ValueError):
                validate(self.manifest(dict(row, file=link.name)), live.PITCH)

    def test_missing_local_file_only_names_basename(self):
        with self.assertRaisesRegex(ValueError, "linked") as caught:
            mean.local_file(self.root / "anchors.json")
        message = str(caught.exception)
        self.assertEqual(message, "Missing or linked local file: anchors.json")
        self.assertNotIn(str(self.root), message)
        self.assertNotIn(self.root.name, message)

    def write_anchors(self):
        voices = {}
        for i, role in enumerate(mean.ROLES, 1):
            row = self.artifact(role + ".f32", np.full(256, i, "<f4").tobytes())
            voices[role] = dict(origin="expressive-pilot-v1", scene="countdown",
                                sourceSha256=str(i)*64, vectorSha256=row["sha256"])
        self.artifact("anchors.json", json.dumps(dict(format=mean.VOICE_FORMAT, revision=mean.REVISION,
                                                       synthetic=True, voices=voices)).encode("utf-8"))

    def test_relative_ancestors_and_string_anchor_folder(self):
        self.write_anchors()
        self.artifact(mean.FLOW)
        with chdir(self.root):
            self.assertEqual(tuple(mean.load_anchors(".")), mean.ROLES)
            self.assertEqual(mean.local_file(mean.FLOW), Path.cwd() / mean.FLOW)
            ancestor = Path.cwd().parent
            for method in ("is_symlink", "is_junction"):
                with self.subTest(method=method), patch.object(Path, method, lambda p: p == ancestor, create=True):
                    with self.assertRaisesRegex(ValueError, "linked"):
                        mean.load_anchors(".")
                    with self.assertRaisesRegex(ValueError, "linked"):
                        mean.session(".", mean.FLOW, 1)
            with patch.object(Path, "is_symlink", lambda p: p.name == mean.ROLES[0] + ".f32"), \
                    self.assertRaisesRegex(ValueError, "linked"):
                mean.load_anchors(".")

    def test_meanvc_invalid_audio_and_bypass(self):
        stream = mean.Voice(Mock(), np.ones((1, 256), np.float32))
        pcm = np.linspace(-.2, .2, stream.n, dtype=np.float32)
        for bad in (pcm, pcm[:-1], pcm * np.nan):
            with patch.object(stream, "_features"), patch.object(stream, "_mel"), \
                    patch.object(stream, "_wave", return_value=bad), self.assertRaises(RuntimeError):
                stream.convert(pcm)

    def test_meanvc_rejects_clipped_and_delayed_window_bypass(self):
        pcm = np.linspace(-1.4, 1.4, mean.BLOCK, dtype=np.float32)
        previous = np.linspace(.1, .6, mean.BLOCK, dtype=np.float32)
        history = np.r_[previous, pcm.clip(-1, 1)]
        for lag in (0, 37, mean.BLOCK):
            stream = mean.Voice(Mock(), np.ones((1, 256), np.float32))
            dry = history[mean.BLOCK-lag:2*mean.BLOCK-lag]
            with self.subTest(lag=lag), patch.object(stream, "_features"), patch.object(stream, "_mel"), \
                    patch.object(stream, "_wave", side_effect=[np.zeros_like(previous), dry]):
                stream.convert(previous)
                with self.assertRaisesRegex(RuntimeError, "Invalid converted samples"):
                    stream.convert(pcm)

    def test_meanvc_cli_rejects_explicit_anchors_with_profiles(self):
        argv = ["live_voice.py", "--engine", "meanvc2-cuda", "--profiles", "voices.json", "--meanvc-anchors", "."]
        with patch.object(sys, "argv", argv), patch("sys.stderr"), self.assertRaises(SystemExit) as error:
            live.main()
        self.assertEqual(error.exception.code, 2)

    def test_pinned_formats_companions_and_ranges(self):
        row = self.artifact("model.onnx")
        spec = self.spec(row)
        self.assertEqual((spec["format"], spec["pitchShift"], spec["formantShift"], spec["modelSampleRate"]),
                         ("rvc-onnx-v1", 7., .4, 16000))
        companion = self.artifact("feature.onnx")
        pth = self.spec(dict(self.artifact("model.pth"), hubert=companion, index=companion, rmvpe=companion))
        self.assertEqual((pth["format"], pth["modelSampleRate"]), ("rvc-pth-v2", 40000))
        for key, value in dict(format="rvc-pth-v2", pitchShift=13, formantShift=-2.1, blockSize=1601,
                               crossfadeMs=9, extraContextMs=401, speakerId=True, modelSampleRate=44100,
                               indexRate=1.1, f0Method="bad", sha256="0"*64, file="//host/a.onnx",
                               hubert=dict(companion, sha256="a"*64)).items():
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.spec({**row, key: value})
        with self.assertRaises(ValueError):
            self.spec(dict(row, pitchShift=float("nan")))
        with patch.object(sys, "argv", ["live_voice.py", "--engine", "rvc-cuda"]), \
                patch("sys.stderr"), self.assertRaises(SystemExit):
            live.main()

    def test_onnx_topology_rejected_at_manifest_and_model_boundaries(self):
        row = self.artifact("synth.onnx")
        hubert, rmvpe = self.artifact("hubert.onnx"), self.artifact("rmvpe.onnx")
        valid = self.spec(row)
        modular_error = "Modular ONNX requires a pinned RMVPE graph and rmvpe method"
        for change, message in (
                (dict(hubert=hubert), modular_error),
                (dict(hubert=hubert, rmvpe=rmvpe, f0Method="fcpe"), modular_error),
                (dict(rmvpe=rmvpe), "RMVPE companion requires a pinned HuBERT graph"),
                (dict(indexRate=.5), "External retrieval requires the RVC PyTorch runner")):
            with self.subTest(change=change), patch.object(rvc, "cuda_session") as create:
                with self.assertRaisesRegex(ValueError, message):
                    self.spec({**row, **change})
                with self.assertRaisesRegex(ValueError, message):
                    rvc.RvcOnnxModel({**valid, **change})
                create.assert_not_called()

    def test_cuda_required_and_fallback_disabled(self):
        self.artifact(mean.FLOW)
        row = self.spec(self.artifact("model.onnx"))
        with patch.object(mean, "_ensure_cuda_dlls"), patch.object(ort, "get_available_providers",
                                                                  return_value=["CPUExecutionProvider"]):
            with self.assertRaises(RuntimeError):
                rvc.cuda_session(row)
        with patch.object(mean, "_ensure_cuda_dlls"), patch.object(mean, "check_file"), \
                patch.object(ort, "get_available_providers", return_value=[rvc.CUDA]), \
                patch.object(ort, "InferenceSession") as create:
            session = create.return_value
            session.get_providers.return_value = ["CPUExecutionProvider"]
            for load in (lambda: mean.session(self.root, mean.FLOW, 1, "cuda"), lambda: rvc.cuda_session(row)):
                with self.assertRaises(RuntimeError):
                    load()
            session.get_providers.return_value = [rvc.CUDA]
            mean.session(self.root, mean.FLOW, 1, "cuda")
            rvc.cuda_session(row)
            self.assertEqual(session.disable_fallback.call_count, 2)

    def test_pth_runner_requires_cuda_and_rechecks_bytes(self):
        spec = self.spec(self.artifact("model.pth"))
        torch = Mock()
        with patch.dict(sys.modules, torch=torch):
            torch.cuda.is_available.return_value = False
            with self.assertRaises(RuntimeError):
                rvc.load_pth_profile(spec)
            torch.cuda.is_available.return_value = True
            torch.load.return_value = {}
            with self.assertRaises(ValueError):
                rvc.load_pth_profile(spec)
            torch.load.return_value = dict(config=[1], weight={"a": 1})
            with patch.dict(sys.modules, rvc=None), self.assertRaisesRegex(RuntimeError, "rvc.load_cuda_synthesizer"):
                rvc.load_pth_profile(spec)
            factory = Mock()
            factory.return_value.open_stream.return_value.convert.side_effect = lambda pcm: -pcm
            self.assertFalse(hasattr(rvc.load_pth_profile(spec, factory), "formant_applied"))
            factory.return_value.formant_applied = False
            open_stream = rvc.load_pth_profile(spec, factory)
            self.assertIs(open_stream.formant_applied, False)
            stream = open_stream()
            self.assertEqual(factory.call_args.kwargs["device"], "cuda")
            pcm = np.full(stream.n, .1, np.float32)
            np.testing.assert_array_equal(stream.convert(pcm), -pcm)
            spec["file"].write_bytes(b"tamper")
            torch.load.reset_mock()
            with self.assertRaises(ValueError):
                rvc.load_pth_profile(spec, factory)
            torch.load.assert_not_called()

    def test_sola_phase_alignment_and_seam(self):
        wave = np.sin(np.arange(500) * .043).astype(np.float32)
        chunk = np.r_[np.zeros(27, np.float32), wave]
        out = rvc.sola_crossfade(wave[:320], chunk, 320)
        np.testing.assert_allclose(out, wave, atol=1e-6)
        self.assertLess(np.max(np.abs(np.diff(out))), .044)
        self.assertEqual(len(rvc.sola_crossfade(np.zeros(320), chunk, 320)), len(chunk))

    def test_sola_first_tail_centers_second_block_search(self):
        spec = self.spec(dict(self.artifact("model.onnx"), modelSampleRate=16000))
        session = single_graph()
        with patch.object(rvc, "cuda_session", return_value=session):
            model = rvc.RvcOnnxModel(spec)
        n = spec["blockSize"]
        pcm = np.zeros(n, np.float32)
        t = np.arange(3*n + 128)
        wave = (.3*np.sin(.071*t) + .2*np.sin(.173*t) + .1*np.cos(.311*t)).astype(np.float32)
        for search, shifts in ((64, (32, 20, 0, -20, -32)), (31, (0,)), (0, (0,))):
            for shift in shifts:
                with self.subTest(search=search, shift=shift):
                    stream = model.open_stream()
                    length = n + stream.fade + search
                    session.run = Mock(side_effect=[[wave[:length]], [wave[n+shift:n+shift+length]]])
                    start = search // 2
                    np.testing.assert_allclose(stream.convert(pcm), wave[start:start+n], atol=1e-5)
                    np.testing.assert_array_equal(stream.tail, wave[start+n:start+n+stream.fade])
                    np.testing.assert_allclose(stream.convert(pcm), wave[start+n:start+2*n], atol=1e-5)

    def test_single_graph_dry_delay_and_nonfinite(self):
        spec = self.spec(self.artifact("model.onnx"))
        session = single_graph()
        with patch.object(rvc, "cuda_session", return_value=session):
            model = rvc.RvcOnnxModel(spec)
        pcm = np.linspace(.01, .1, 640, dtype=np.float32)
        for audio in (pcm, np.r_[np.zeros(12), pcm, np.zeros(8)], np.full(640, np.nan),
                      np.full(640, np.inf), pcm[:-1]):
            session.run = Mock(return_value=[audio])
            with self.assertRaises(ValueError):
                model.open_stream().convert(pcm)
        session.run = Mock(return_value=[np.r_[np.zeros(17), pcm[:-17]]])
        for bad in (pcm[:-1], pcm * np.nan, pcm * np.inf):
            with self.assertRaises(ValueError):
                model.open_stream().convert(bad)
        session.run.assert_not_called()
        with self.assertRaises(ValueError):
            model.open_stream().convert(pcm)

    def test_recurrent_state_rejects_invalid_dtype_or_shape(self):
        spec = self.spec(self.artifact("stream.onnx"))
        for dtype, shape in (("tensor(double)", [1]), ("tensor(float)", [1, "time"]),
                             ("tensor(int64)", [None]), ("tensor(float)", [-1]), ("tensor(float)", None)):
            cache = SimpleNamespace(name="cache", shape=shape, type=dtype)
            session = graph([node("pcm", [1, 640]), cache], Mock(), ("audio", "next_cache"))
            with self.subTest(dtype=dtype, shape=shape), patch.object(rvc, "cuda_session", return_value=session), \
                    self.assertRaisesRegex(ValueError, "Unsupported RVC recurrent state"):
                rvc.RvcOnnxModel(spec).open_stream()
            session.run.assert_not_called()

    def test_recurrent_handover_resets_state(self):
        session = graph([node("pcm", [1, 1, 640]), node("cache", [1])],
                        lambda _, f: [-f["pcm"] + f["cache"], f["cache"] + .1], ("audio", "next_cache"))
        with patch.object(rvc, "cuda_session", return_value=session):
            model = rvc.RvcOnnxModel(self.spec(self.artifact("x.onnx")))
        a = model.open_stream()
        x = np.full(640, .2, np.float32)
        np.testing.assert_array_equal(a.convert(x), -x)
        self.assertFalse(np.array_equal(a.convert(x), -x))
        np.testing.assert_array_equal(model.open_stream().convert(x), -x)

    def test_modular_sessions_shared_but_streams_isolated(self):
        shared = dict(hubert=self.artifact("hubert.onnx"), rmvpe=self.artifact("rmvpe.onnx"))
        path = self.manifest(dict(self.artifact("a.onnx"), **shared),
                             male_host=dict(self.artifact("b.onnx"), **shared, pitchShift=2))
        encoder = graph([node("wave", [1, None])], lambda *_: [np.ones((1, 10, 8), np.float32)])
        pitch = graph([node("pcm", [1, None])], lambda *_: [np.full(20, 220, np.float32)])
        synths = [graph(inputs, lambda *_: [np.full(8000, .2, np.float32)])
                  for inputs in ([node("formant_scale", [1])], [])]
        with patch.object(rvc, "cuda_session", side_effect=[encoder, pitch, *synths]) as create:
            profiles = live.load_rvc_profiles(path)
        self.assertCountEqual([call.args[0]["file"].name for call in create.call_args_list],
                              ["hubert.onnx", "rmvpe.onnx", "a.onnx", "b.onnx"])
        a, b = profiles[ROLE].open_stream(), profiles["male_host"].open_stream()
        self.assertIs(a.formant_applied, True)
        self.assertIs(b.formant_applied, False)
        asyncio.run(self.roundtrip(profiles, "RVC", 640, {ROLE: True, "male_host": False}))
        self.assertIs(a.model.hubert, b.model.hubert)
        self.assertIs(a.model.rmvpe, b.model.rmvpe)
        self.assertIsNot(a.model.synth, b.model.synth)
        self.assertNotEqual(a.profile_revision, b.profile_revision)
        a.convert(np.full(a.n, .1, np.float32))
        self.assertIsNotNone(a.tail)
        for other in (b, profiles[ROLE].open_stream()):
            self.assertFalse(np.any(other.history))
            self.assertIsNone(other.tail)
            self.assertIsNot(a.rng, other.rng)
            self.assertIsNot(a.state, other.state)

    def test_modular_features_pitch_and_resampling(self):
        row = self.artifact("x.onnx")
        spec = self.spec(dict(row, hubert=self.artifact("hubert.onnx"), rmvpe=self.artifact("rmvpe.onnx")))
        encoder = graph([node("wave", [1, None])], lambda *_: [np.ones((1, 10, 8), np.float32)])
        pitch = graph([node("pcm", [1, None])], lambda *_: [np.full(20, 220, np.float32)])
        synth = graph([node("rnd", [1, 192, None]), node("sid", [1]), node("formant_shift", [1])],
                      Mock(return_value=[np.full(8000, .2, np.float32)]))
        with patch.object(rvc, "cuda_session", side_effect=[encoder, pitch, synth]):
            stream = rvc.RvcOnnxModel(spec).open_stream()
        self.assertIs(stream.formant_applied, True)
        for _ in range(3):
            np.testing.assert_allclose(stream.convert(np.zeros(640, np.float32)), .2, atol=1e-6)
        feeds = synth.run.call_args.args[1]
        self.assertEqual(feeds["phone"].shape, (1, 20, 8))
        self.assertEqual(feeds["pitch"].dtype, np.int64)
        np.testing.assert_allclose(feeds["pitchf"], 220 * 2**(7/12), rtol=1e-6)
        np.testing.assert_allclose(feeds["formant_shift"], [.4])

    def test_strict_json_dumps(self):
        tree = ast.parse(Path(live.__file__).read_text(encoding="utf-8"))
        calls = [node for node in ast.walk(tree) if isinstance(node, ast.Call)
                 and isinstance(node.func, ast.Attribute) and node.func.attr == "dumps"
                 and isinstance(node.func.value, ast.Name) and node.func.value.id == "json"]
        self.assertGreaterEqual(len(calls), 5)
        for call in calls:
            with self.subTest(line=call.lineno):
                self.assertTrue(any(kw.arg == "allow_nan" and isinstance(kw.value, ast.Constant)
                                    and kw.value.value is False for kw in call.keywords))

    def test_profile_revision_rejects_nonfinite_ratio(self):
        for bad in self.NONFINITE:
            with self.subTest(ratio=bad), self.assertRaises(ValueError):
                live.profile_revision("a" * 64, bad, None)

    def test_health_rejects_nonfinite_tuning(self):
        for bad in self.NONFINITE:
            with self.subTest(pitch=bad), patch.object(live, "serve") as serve:
                profile = live.VoiceProfile("RVC", rvc.CUDA, 640, ROLE, "rev", Mock(),
                                            tuning={"pitchShift": bad})
                with self.assertRaises(ValueError):
                    asyncio.run(live.run_service({ROLE: profile}, 0, 18888, False))
                serve.assert_not_called()

    def test_handshake_rejects_nonfinite_block_size(self):
        async def check(bad):
            stream = SimpleNamespace(n=bad, close=Mock())
            factory = Mock(side_effect=[stream, SimpleNamespace(n=640, close=Mock())])
            profile = live.VoiceProfile("RVC", rvc.CUDA, 640, ROLE, "rev", factory)
            async with self.service({ROLE: profile}) as port:
                url = f"ws://127.0.0.1:{port}/convert"
                options = dict(proxy=None, origin="http://127.0.0.1:18888", subprotocols=[live.PROTOCOL])
                hello = json.dumps({"voiceId": ROLE})
                async with connect(url, **options) as ws:
                    await ws.send(hello)
                    with self.assertRaises(live.ConnectionClosed):
                        await ws.recv()
                    self.assertEqual(ws.close_code, 1008)
                async with connect(url, **options) as ws:
                    await ws.send(hello)
                    self.assertIs(json.loads(await ws.recv())["ready"], True)
            stream.close.assert_called_once_with()

        for bad in self.NONFINITE:
            with self.subTest(size=bad):
                asyncio.run(check(bad))

    def test_startup_rejects_nonfinite_port(self):
        profile = live.VoiceProfile("RVC", rvc.CUDA, 640, ROLE, "rev", Mock())
        for bad in self.NONFINITE:
            with self.subTest(port=bad), patch.object(live, "serve", return_value=nullcontext()), \
                    patch("builtins.print") as output:
                stop = asyncio.Event()
                stop.set()
                with self.assertRaises(ValueError):
                    asyncio.run(live.run_service({ROLE: profile}, bad, 18888, False, stop_event=stop))
                output.assert_not_called()

    def test_cli_rejects_nonfinite_metrics(self):
        src, dst = self.root / "in.wav", self.root / "out.wav"
        for action, metric, args in (
            ("benchmark", "p50_ms", ["--benchmark"]),
            ("render", "p95_ms", ["--input", str(src), "--output", str(dst), "--voice", ROLE]),
        ):
            for bad in self.NONFINITE:
                with self.subTest(action=action, value=bad):
                    profile = live.VoiceProfile("RVC", rvc.CUDA, 640, ROLE, "rev", Mock(), cleanup=Mock())
                    with patch.object(sys, "argv", ["live_voice.py", *args]), \
                            patch.object(live, "load_profiles", return_value={ROLE: profile}), \
                            patch.object(live, action, return_value={metric: bad}), \
                            patch("builtins.print") as output, self.assertRaises(ValueError):
                        live.main()
                    output.assert_not_called()
                    profile.cleanup.assert_called_once_with()

    @asynccontextmanager
    async def service(self, profiles, **options):
        bound = asyncio.get_running_loop().create_future()
        serve = live.serve

        @asynccontextmanager
        async def capture(handler, address, port, **kwargs):
            self.assertGreaterEqual(kwargs["max_size"], 12804)
            async with serve(handler, address, port, **kwargs) as server:
                if not bound.done():
                    bound.set_result(server.sockets[0].getsockname()[1])
                yield server

        with patch.object(live, "serve", capture), patch("builtins.print"):
            task = asyncio.create_task(live.run_service(profiles, 0, 18888, False, **options))
            try:
                yield await asyncio.wait_for(bound, 15)
                if "stop_event" in options or options.get("watch_stdin"):
                    await asyncio.wait_for(task, 15)
            finally:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task

    async def roundtrip(self, profiles, engine, size, formants=None, timed=False):
        strict = os.environ.get("MEANVC_STRICT_LATENCY") == "1"
        options = {}
        if timed:
            options = dict(frame_deadline_ms=None if strict else 0,
                           max_consecutive_overruns=6 if strict else 0)
        async with self.service(profiles, **options) as port:
            def health():
                with urlopen(f"http://127.0.0.1:{port}/health", timeout=10) as response:
                    return json.load(response)
            status = await asyncio.to_thread(health)
            self.assertEqual(status["engine"], engine)
            self.assertEqual(status["provider"], rvc.CUDA)
            self.assertEqual(status["blockSize"], size)
            if engine == "MeanVC2":
                self.assertTrue(status["backstageLatencyWarning"])
                self.assertEqual(status["estimatedPaLatencyMs"], 230)
                if timed:
                    models = profiles[ROLE].cleanup.__self__
                    self.assert_hybrid(status, models.encoder_threads, models.active_providers)
                else:
                    self.assertNotIn("encoderProvider", status)
            else:
                self.assertEqual(status["tuning"][ROLE]["pitchShift"], 7)
                for key, expected in formants.items():
                    self.assertIs(status["tuning"][key]["formantApplied"], expected)
                self.assertIs(status["formantApplied"], all(formants.values()))
            async with connect(f"ws://127.0.0.1:{port}/convert", proxy=None,
                               open_timeout=10, close_timeout=5,
                               origin="http://127.0.0.1:18888", subprotocols=[live.PROTOCOL]) as ws:
                await ws.send(json.dumps(dict(voiceId=ROLE)))
                hello = json.loads(await asyncio.wait_for(ws.recv(), 10))
                self.assertEqual(hello["engine"], engine)
                self.assertEqual(hello["profileRevision"], status["profileRevisions"][ROLE])
                self.assertEqual(hello["blockSize"], size)
                self.assertLessEqual(len(hello["profile"]), 48)
                pcm = np.linspace(-.2, .2, size, dtype="<f4")
                costs = []
                if timed:
                    pcm = (.12 * np.sin(2 * np.pi * 220 * np.arange(size) / live.RATE)).astype("<f4")
                for seq in range(1, 30 if timed else 4):
                    header = struct.pack("<I", seq)
                    payload = bytes(size * 4) if timed and seq == 1 else pcm.tobytes()
                    start = time.perf_counter()
                    await ws.send(header + payload)
                    reply = await asyncio.wait_for(ws.recv(), 15)
                    if timed and seq > 5:
                        costs.append((time.perf_counter() - start) * 1000)
                    self.assertEqual(reply[:4], header)
                    audio = np.frombuffer(reply[4:], "<f4")
                    self.assertEqual(audio.shape, pcm.shape)
                    self.assertTrue(np.isfinite(audio).all())
                    self.assertLessEqual(np.max(np.abs(audio)), np.float32(.97))
                    if timed and seq == 1:
                        self.assertEqual(reply[4:], payload)
                    else:
                        self.assertFalse(np.array_equal(audio, pcm))
                if timed:
                    self.assertTrue(np.any(audio))
                    self.assertLess(np.mean(costs), 40.0 if strict else 250.0)

    @asynccontextmanager
    async def client(self, stream, **options):
        profile = live.VoiceProfile("MeanVC2", rvc.CUDA, stream.n, "test", "rev", lambda: stream)
        async with self.service({ROLE: profile}, **options) as port:
            async with connect(f"ws://127.0.0.1:{port}/convert", proxy=None,
                               origin="http://127.0.0.1:18888", subprotocols=[live.PROTOCOL]) as ws:
                await ws.send(json.dumps(dict(voiceId=ROLE)))
                self.assertTrue(json.loads(await ws.recv())["ready"])
                yield ws

    def assert_hybrid(self, status, threads, active):
        self.assertEqual(status["encoderProvider"], "cpu")
        self.assertEqual(status["encoderEp"], "CPUExecutionProvider")
        self.assertEqual(status["encoderThreads"], threads)
        self.assertIs(status["hybrid"], True)
        self.assertEqual(status["activeProviders"], active)

    def test_meanvc_specs_hybrid_revision(self):
        self.write_anchors()
        custom = self.manifest(dict(self.artifact("voice.f32", VECTOR), steps=1))
        models = SimpleNamespace(encoder_provider="cpu", close=Mock())
        with (patch.object(mean, "verify_runtime_models", return_value="a"*64),
              patch.object(mean, "Models", return_value=models), patch.object(mean, "warmup"),
              patch.object(live, "_probe")):
            for path in (custom, None):
                with self.subTest(profiles_path=path):
                    args = (self.root, self.root, path, 2)
                    spec = live.meanvc_specs(*args)[ROLE]
                    profiles = live.load_meanvc2_profiles(*args)
                    self.addCleanup(live.close_profiles, profiles)
                    self.assertEqual(spec["profile_revision"], profiles[ROLE].profile_revision)
                    cuda = live.meanvc_specs(*args, encoder_provider="cuda")[ROLE]["profile_revision"]
                    self.assertNotEqual(cuda, spec["profile_revision"])
                    self.assertEqual(cuda, live.meanvc_revision(
                        spec["steps"], "a"*64, spec["sha256"], encoder_provider="cuda"))

    def test_meanvc_specs_rejects_invalid_encoder_provider(self):
        with self.assertRaisesRegex(ValueError, "Choose cpu or cuda encoder provider"):
            live.meanvc_specs(self.root, self.root, None, 2, encoder_provider="invalid")

    def test_hybrid_health_and_revision(self):
        active = dict(encoder=["CPUExecutionProvider"], flow=[rvc.CUDA], synth=[rvc.CUDA])
        models = SimpleNamespace(encoder_provider="cpu", encoder_threads=3,
                                 active_providers=active, close=Mock())
        row = self.artifact("voice.f32", VECTOR)
        with (patch.object(mean, "verify_runtime_models", return_value="a"*64),
              patch.object(mean, "Models", return_value=models), patch.object(mean, "warmup"),
              patch.object(live, "_probe")):
            profiles = live.load_meanvc2_profiles(profiles_path=self.manifest(row))
        self.addCleanup(live.close_profiles, profiles)
        self.assert_hybrid(live.health_status(profiles, False), 3, active)
        args = (2, "a"*64, row["sha256"])
        revision = profiles[ROLE].profile_revision
        self.assertEqual(revision, live.meanvc_revision(*args, encoder_provider="cpu"))
        self.assertNotEqual(revision, live.meanvc_revision(*args))

    def test_probe_scaled_bypass_and_latency(self):
        for gain in (.8, -1., -.4):
            stream = Mock(n=640)
            stream.convert.side_effect = lambda pcm: gain * pcm
            profile = live.VoiceProfile("MeanVC2", rvc.CUDA, 640, "", "", lambda: stream)
            with self.subTest(gain=gain):
                if gain > 0:
                    with self.assertRaisesRegex(ValueError, "Scaled model bypass"):
                        live._probe(profile)
                else:
                    live._probe(profile)
                    self.assertEqual(stream.convert.call_count, 5)
                stream.close.assert_called_once_with()
        with patch.object(live, "time") as clock:
            clock.perf_counter.side_effect = [0, .1, .1, .101, .2, .21, .3, .31]
            live._probe(profile, blocks=2, max_p95_ms=5)
            with self.assertRaisesRegex(RuntimeError, "readiness latency"):
                live._probe(profile, blocks=2, max_p95_ms=5)
        self.assertEqual(stream.close.call_count, 3)

    def test_websocket_frame_deadlines(self):
        async def check(count, **options):
            stream = Mock(n=640)
            stream.convert.return_value = np.zeros(640)
            async with self.client(stream, **options) as ws:
                with patch.object(live, "time") as clock:
                    clock.perf_counter.side_effect = [0, .06] * count
                    for seq in range(1, count + 1):
                        await ws.send(struct.pack("<I", seq) + bytes(640 * 4))
                        if seq < count:
                            self.assertEqual((await ws.recv())[:4], struct.pack("<I", seq))
                    with self.assertRaises(live.ConnectionClosed):
                        await asyncio.wait_for(ws.recv(), 3)
                    self.assertEqual(ws.close_code, 1011)
            stream.close.assert_called_once_with()

        asyncio.run(check(1, frame_deadline_ms=50))
        asyncio.run(check(3, max_consecutive_overruns=2, max_sustained_lag_ms=50))

    def test_websocket_rejects_invalid_frames(self):
        async def check(frame):
            stream = Mock(n=640)
            stream.convert.return_value = frame
            async with self.client(stream) as ws:
                await ws.send(struct.pack("<I", 1) + bytes(640 * 4))
                with self.assertRaises(live.ConnectionClosed):
                    await asyncio.wait_for(ws.recv(), 3)
                self.assertEqual(ws.close_code, 1011)
            stream.close.assert_called_once_with()

        for frame in [np.full(640, x) for x in (np.nan, np.inf, -np.inf)] + [np.zeros(639), np.zeros((1, 640))]:
            asyncio.run(check(frame))

    def test_websocket_clamps_float64(self):
        async def check():
            stream = Mock(n=640)
            stream.convert.return_value = np.tile([2.5, -2.5], 320)[::-1]
            header = struct.pack("<I", 1)
            async with self.client(stream) as ws:
                await ws.send(header + bytes(640 * 4))
                reply = await asyncio.wait_for(ws.recv(), 3)
                self.assertEqual(len(reply), 4 + 4 * stream.n)
                self.assertEqual(reply, header + np.tile(np.array([-.97, .97], "<f4"), 320).tobytes())

        asyncio.run(check())

    def test_llvc_invalid_result_preserves_state(self):
        session = Mock()
        session.get_outputs.return_value = [node("audio", [1, 1, 640])]
        session.get_inputs.return_value = [node("pcm", [672]), node("cache", [2])]
        stream = live.Stream(session, 1.)
        for audio, cache in ((np.nan, 1.), (.2, np.inf)):
            session.run.return_value = [np.full(640, audio), np.full(2, cache)]
            with self.assertRaises(ValueError):
                stream.convert(np.ones(640))
            np.testing.assert_array_equal(stream.state["cache"], 0)
        stream.close()
        stream.close()
        self.assertEqual(stream.state, {})
        self.assertIsNone(stream.session)

    def test_close_profiles_deduplicates_and_continues(self):
        legacy, broken, torch = Mock(), Mock(side_effect=ValueError()), Mock()
        with patch.object(mean, "session", side_effect=[Mock(get_providers=lambda: []) for _ in range(3)]):
            models = mean.Models()
        with patch.object(models, "close", wraps=models.close) as close, patch.dict(sys.modules, torch=torch):
            profiles = {i: live.VoiceProfile("RVC", rvc.CUDA, 640, "", "", Mock(), cleanup=callback)
                        for i, callback in enumerate([broken, close, close])}
            profiles.update(a=(legacy, 1), b=(legacy, 1))
            live.close_profiles(profiles)
            close.assert_called_once_with()
            broken.assert_called_once_with()
            legacy.close.assert_called_once_with()
            torch.cuda.empty_cache.assert_called_once_with()
        self.assertFalse(profiles)
        self.assertIsNone(models.flow)

    def test_rvc_profile_cleanup_on_failure_and_shutdown(self):
        shared = Mock()
        row = dict(self.artifact("synth.onnx"), hubert=self.artifact("hubert.onnx"),
                   rmvpe=self.artifact("rmvpe.onnx"))
        with (patch.object(rvc, "cuda_session", side_effect=[shared, shared, RuntimeError]),
              self.assertRaises(RuntimeError)):
            live.load_rvc_profiles(self.manifest(row))
        shared.close.assert_called_once_with()

        graph = single_graph()
        graph.close = Mock()
        path = self.manifest(self.artifact("single.onnx"))
        with patch.object(rvc, "cuda_session", return_value=graph):
            with patch.object(live, "_probe", side_effect=RuntimeError), self.assertRaises(RuntimeError):
                live.load_rvc_profiles(path)
            graph.close.assert_called_once_with()
            graph.close.reset_mock()
            profiles = live.load_rvc_profiles(path)
            live.close_profiles(profiles)
            graph.close.assert_called_once_with()
            self.assertFalse(profiles)

    def test_meanvc_warmup_failure_closes_models(self):
        path = self.manifest(self.artifact("voice.f32", VECTOR))
        with (patch.object(mean, "verify_runtime_models", return_value="a"*64),
              patch.object(mean, "Models") as models,
              patch.object(mean, "warmup", side_effect=KeyboardInterrupt),
              self.assertRaises(KeyboardInterrupt)):
            live.load_meanvc2_profiles(profiles_path=path)
        models.return_value.close.assert_called_once_with()

    def test_connected_shutdown_on_eof_or_stop(self):
        async def check(eof):
            stream = Mock(n=640)
            stop = asyncio.Event()
            done = threading.Event()
            reader = Mock()
            reader.read.side_effect = lambda size: b"" if done.wait(8) else b"x"
            options = dict(watch_stdin=True, stdin_stream=reader) if eof else dict(stop_event=stop)
            try:
                async with self.client(stream, **options) as ws:
                    (done if eof else stop).set()
                    await asyncio.wait_for(ws.wait_closed(), 3)
                    self.assertEqual(ws.close_code, 1001)
                    self.assertEqual(ws.close_reason, "Server shutting down")
            finally:
                done.set()
            stream.close.assert_called_once_with()

        for eof in (True, False):
            asyncio.run(check(eof))

    def test_shutdown_signals_restored(self):
        loop, stop = Mock(), asyncio.Event()
        signals = [signal.SIGINT, signal.SIGTERM]
        if hasattr(signal, "SIGBREAK"):
            signals.append(signal.SIGBREAK)
        original = [signal.getsignal(sig) for sig in signals]
        with live._shutdown_signals(loop, stop):
            for sig in signals:
                signal.getsignal(sig)(sig, None)
                loop.call_soon_threadsafe.assert_called_with(stop.set)
        self.assertEqual([signal.getsignal(sig) for sig in signals], original)

    def test_subprocess_pipe_eof(self):
        script = """
import asyncio
import live_voice as live
profile = live.VoiceProfile("LLVC", "CPUExecutionProvider", 640, "test", "rev", lambda: None)
asyncio.run(live.run_service({"test": profile}, 0, 18888, False, watch_stdin=True, install_signals=True))
"""
        with subprocess.Popen([sys.executable, "-B", "-X", "utf8", "-c", script],
                              cwd=Path(__file__).resolve().parent, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True, encoding="utf8") as proc:
            lines = queue.Queue()
            try:
                threading.Thread(target=lambda: lines.put(proc.stdout.readline()), daemon=True).start()
                self.assertTrue(json.loads(lines.get(timeout=10))["ready"])
                proc.stdin.close()
                self.assertEqual(proc.wait(timeout=5), 0)
            finally:
                if proc.poll() is None:
                    proc.kill()

    def test_check_only_does_not_open_or_reserve_stream(self):
        factory = Mock(side_effect=lambda: SimpleNamespace(n=640, convert=lambda pcm: -pcm))
        profile = live.VoiceProfile("RVC", rvc.CUDA, 640, "CUDA", "a"*64, factory)

        async def exercise():
            async with self.service({ROLE: profile}) as port:
                def client():
                    return connect(f"ws://127.0.0.1:{port}/convert", proxy=None,
                                   open_timeout=10, close_timeout=5,
                                   origin="http://127.0.0.1:18888", subprotocols=[live.PROTOCOL])

                probe = json.dumps(dict(voiceId=ROLE, checkOnly=True))
                async with client() as check:
                    await check.send(probe)
                    self.assertEqual(json.loads(await asyncio.wait_for(check.recv(), 10)), dict(
                        ready=True, engine="RVC", voiceId=ROLE, sampleRate=live.RATE,
                        profileRevision=profile.profile_revision, blockSize=profile.block_size,
                        profile=profile.profile_label))
                    factory.assert_not_called()
                    async with client() as ws:
                        await ws.send(json.dumps(dict(voiceId=ROLE)))
                        self.assertTrue(json.loads(await asyncio.wait_for(ws.recv(), 10))["ready"])
                        factory.assert_called_once_with()
                        async with client() as busy:
                            await busy.send(probe)
                            self.assertEqual(json.loads(await asyncio.wait_for(busy.recv(), 10)), {"ready": False})
                        header = struct.pack("<I", 1)
                        pcm = np.full(640, .1, "<f4")
                        await ws.send(header + pcm.tobytes())
                        self.assertEqual(await asyncio.wait_for(ws.recv(), 10), header + (-pcm).tobytes())
                        factory.assert_called_once_with()

        asyncio.run(exercise())

    def test_mocked_meanvc_roundtrip(self):
        row = self.artifact("voice.f32", VECTOR)
        with patch.object(mean, "verify_runtime_models", return_value="a"*64), patch.object(mean, "Models"), \
                patch.object(mean, "warmup") as warm, patch.object(mean, "Voice", side_effect=lambda *_a, **_k:
                    SimpleNamespace(n=640, convert=lambda pcm: -pcm)):
            profiles = live.load_meanvc2_profiles(profiles_path=self.manifest(dict(row, steps=1)))
            warm.assert_called_once_with(unittest.mock.ANY, steps=1, dual=True, blocks=6)
            asyncio.run(self.roundtrip(profiles, "MeanVC2", 640))

    @unittest.skipUnless(CUDA and MODELS_DIR.is_dir(), "Local MeanVC2 CUDA artifacts required")
    def test_real_meanvc_cuda_roundtrip(self):
        path = self.manifest(self.artifact("synthetic.f32", VECTOR))
        strict = os.environ.get("MEANVC_STRICT_LATENCY") == "1"
        profiles = live.load_meanvc2_profiles(MODELS_DIR, profiles_path=path,
                                              probe_budget_ms=None if strict else 0)
        try:
            models = profiles[ROLE].cleanup.__self__
            self.assertEqual(models.active_providers["encoder"], ["CPUExecutionProvider"])
            for key in ("flow", "synth"):
                self.assertEqual(models.active_providers[key][0], rvc.CUDA)
            asyncio.run(self.roundtrip(profiles, "MeanVC2", 640, timed=True))
        finally:
            live.close_profiles(profiles)
        self.assertFalse(profiles)
        self.assertEqual((models.encoder, models.flow, models.synth), (None,) * 3)

    def test_mocked_rvc_roundtrip_1600(self):
        row = dict(self.artifact("model.onnx"), blockSize=1600)
        with patch.object(rvc, "cuda_session", return_value=single_graph()):
            profiles = live.load_rvc_profiles(self.manifest(row))
            self.assertIs(profiles[ROLE].open_stream().formant_applied, True)
            asyncio.run(self.roundtrip(profiles, "RVC", 1600, {ROLE: True}))

    @unittest.skipUnless(CUDA, "CUDAExecutionProvider required")
    def test_real_rvc_cuda_roundtrip_1600(self):
        raw = onnx_fixture([("pcm", [1, 4160])], "audio", [1, 4160], "Sigmoid")
        row = dict(self.artifact("stream.onnx", raw), blockSize=1600)
        asyncio.run(self.roundtrip(live.load_rvc_profiles(self.manifest(row)), "RVC", 1600, {ROLE: False}))

    @unittest.skipUnless(CUDA, "CUDAExecutionProvider required")
    def test_real_modular_rvc_cuda(self):
        wave = [1, 3200]
        features = [1, 20, 160]
        hubert = onnx_fixture([("pcm", wave)], "features", features, "Abs", features)
        pitch = onnx_fixture([("pcm", wave)], "hz", wave, "Abs")
        synth = onnx_fixture([("phone", features), ("phone_lengths", [1], 7), ("pitch", [1, 20], 7),
                              ("pitchf", [1, 20]), ("ds", [1], 7), ("rnd", [1, 192, 20])],
                             "audio", wave, "Sigmoid", wave)
        row = dict(self.artifact("synth.onnx", synth), modelSampleRate=16000,
                   hubert=self.artifact("encoder.onnx", hubert), rmvpe=self.artifact("pitch.onnx", pitch))
        asyncio.run(self.roundtrip(live.load_rvc_profiles(self.manifest(row)), "RVC", 640, {ROLE: False}))
