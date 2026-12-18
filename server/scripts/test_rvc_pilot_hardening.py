"""Offline regression coverage for RVC and pilot publication."""
import hashlib
import io
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

try:
    import numpy as np
    if __package__:
        from . import rvc_engine as rvc
    else:
        import rvc_engine as rvc
except ModuleNotFoundError as exc:
    if exc.name != "numpy":
        raise
    rvc = None

try:
    import onnxruntime as ort
except ModuleNotFoundError:
    ort = None

try:
    if __package__:
        from . import pilot_mix as pilot
    else:
        import pilot_mix as pilot
except ModuleNotFoundError as exc:
    if exc.name not in ("numpy", "soundfile", "pyloudnorm", "scipy", "_cffi_backend"):
        raise
    pilot = None


def spec():
    return dict(file=Path("test.onnx"), sha256="abc", indexRate=0, blockSize=640,
                extraContextMs=160, crossfadeMs=20, modelSampleRate=16000,
                profile_revision="test", pitchShift=0, f0Method="rmvpe")


def graph(convert):
    return SimpleNamespace(get_inputs=lambda: [SimpleNamespace(name="pcm", shape=[1, 640])],
                           get_outputs=lambda: [SimpleNamespace(name="audio")],
                           run=lambda _, feeds: [convert(feeds["pcm"])])


@unittest.skipUnless(rvc and ort, "Requires ONNX Runtime")
class ProviderTests(unittest.TestCase):
    def test_options_and_errors(self):
        with (patch.object(rvc.meanvc, "_ensure_cuda_dlls"),
              patch.object(rvc, "_verified_bytes", return_value=b"graph"),
              patch.object(ort, "get_available_providers", return_value=[rvc.CUDA]),
              patch.object(ort, "InferenceSession") as create):
            session = create.return_value
            session.get_providers.return_value = [rvc.CUDA, "CPUExecutionProvider"]
            self.assertIs(rvc.cuda_session(spec()), session)
            opts = create.call_args.kwargs["sess_options"]
            self.assertEqual(opts.get_session_config_entry("session.disable_cpu_ep_fallback"), "1")
            self.assertEqual((opts.intra_op_num_threads, opts.inter_op_num_threads, opts.log_severity_level),
                             (1, 1, 3))
            create.assert_called_once_with(b"graph", sess_options=opts, providers=[rvc.CUDA])
            session.disable_fallback.assert_called_once_with()
            session.get_providers.return_value.reverse()
            with self.assertRaisesRegex(RuntimeError, "initialization failed"):
                rvc.cuda_session(spec())
            for message in ("assigned to the default CPU EP", "fallback to CPU EP"):
                create.side_effect = RuntimeError(message)
                with self.assertRaisesRegex(RuntimeError, "CPUExecutionProvider.*CUDA-only") as raised:
                    rvc.cuda_session(spec())
                self.assertIs(raised.exception.__cause__, create.side_effect)

    def test_cuda_graph(self):
        if rvc.CUDA not in ort.get_available_providers():
            self.skipTest("CUDA unavailable")
        if __package__:
            from .test_gpu_live_voice import onnx_fixture
        else:
            from test_gpu_live_voice import onnx_fixture
        data = onnx_fixture([("pcm", [1, 640])], "audio", [1, 640], "Sigmoid")
        with TemporaryDirectory() as root:
            path = Path(root) / "test.onnx"
            path.write_bytes(data)
            model = rvc.RvcOnnxModel(dict(spec(), file=path, sha256=hashlib.sha256(data).hexdigest()))
            self.assertEqual(model.session_providers["synth"]["primaryProvider"], rvc.CUDA)
            rvc.warmup(model.open_stream, blocks=1)


@unittest.skipUnless(rvc, "Requires NumPy")
class RvcTests(unittest.TestCase):
    def test_profile_revision_rejects_nonfinite_floats(self):
        config = dict(spec(), format="rvc-onnx-v1", formantShift=0.4, speakerId=0)
        self.assertRegex(rvc.profile_revision(config), r"^[0-9a-f]{64}$")
        for field in ("pitchShift", "formantShift", "indexRate"):
            for value in (float("nan"), float("inf"), float("-inf")):
                with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                    rvc.profile_revision({**config, field: value})

    def test_diagnostics_and_policy_isolation(self):
        config = dict(spec(), hubert=dict(spec(), file=Path("h")), rmvpe=dict(spec(), file=Path("r")))
        session = graph(lambda x: -x)
        self.assertIsNone(rvc.session_provider_info(session)["primaryProvider"])
        session.get_providers = lambda: [rvc.CUDA, "CPUExecutionProvider"]
        cache = {}
        with patch.object(rvc, "cuda_session", return_value=session) as create:
            for strict in (False, True):
                model = rvc.RvcOnnxModel(config, cache, disable_cpu_ep_fallback=strict)
                create.assert_called_with(config, **({} if strict else {"disable_cpu_ep_fallback": False}))
                self.assertIs(model.cpu_ep_fallback_disabled, strict)
                info = json.loads(json.dumps(model.provider_diagnostics()))
                self.assertEqual(info["cpuEpFallbackDisabled"], strict)
                self.assertEqual(set(info["sessions"]), {"synth", "hubert", "rmvpe"})
                for role in info["sessions"].values():
                    self.assertEqual(role, dict(providers=session.get_providers(), primaryProvider=rvc.CUDA,
                                                cpuEpListed=True, cpuEpFallbackDisabled=strict))
            self.assertEqual(create.call_count, 6)

    def streams(self, convert):
        with patch.object(rvc, "cuda_session", return_value=graph(convert)):
            model = rvc.RvcOnnxModel(spec())
        return model.open_stream, lambda: rvc._PthStream(SimpleNamespace(convert=convert), spec())

    def test_scaled_and_converted(self):
        pcm = np.random.default_rng(4).normal(0, .05, 640).astype(np.float32)
        for gain in (.8, .25, 1.4):
            with self.subTest(gain=gain):
                self.assertTrue(rvc.matches_scaled_dry_window(gain * pcm, pcm))
                with self.assertRaisesRegex(ValueError, "bypass"):
                    rvc._reject_dry(gain * pcm, pcm, pcm)
                for factory in self.streams(lambda x: gain * x):
                    with self.assertRaisesRegex(ValueError, "bypass"):
                        factory().convert(pcm)
                    with self.assertRaisesRegex(ValueError, "bypass"):
                        rvc.warmup(factory)
        t = np.arange(640) / 16000
        for source, converted in ((pcm, -.4 * pcm), (pcm, 1 / (1 + np.exp(-pcm))),
                                  (np.full(640, .1), np.full(640, .2)),
                                  (.1 * np.sin(440 * np.pi * t), .1 * np.sin(660 * np.pi * t))):
            self.assertFalse(rvc.matches_scaled_dry_window(converted, source))
            for factory in self.streams(lambda x: converted):
                np.testing.assert_allclose(factory().convert(source), converted, atol=1e-6)

    def test_inverted_full_context_warmup(self):
        synth = graph(lambda pcm: -.4 * pcm)
        synth.get_inputs = lambda: [SimpleNamespace(name="pcm", shape=[1, None])]
        with patch.object(rvc, "cuda_session", return_value=synth):
            model = rvc.RvcOnnxModel(dict(spec(), blockSize=1600))
        rvc.warmup(model.open_stream)
        stream = model.open_stream()
        for _ in range(3):
            stream.convert(np.linspace(-.2, .2, stream.n, dtype=np.float32))

    def test_delayed_copy(self):
        history = np.random.default_rng(1).normal(0, .05, 1280).astype(np.float32)
        for lag in (0, 173, 640):
            block = .7 * history[lag:lag+640]
            self.assertTrue(rvc.matches_scaled_dry_window(block, history))
            with self.assertRaisesRegex(ValueError, "bypass"):
                rvc._reject_dry(block, history, history[-640:])
            for factory in self.streams(lambda x: block):
                stream = factory()
                stream.history[-640:] = history[:640]
                with self.assertRaisesRegex(ValueError, "bypass"):
                    stream.convert(history[-640:])

    def test_invalid_and_quiet_windows(self):
        for block, window in (([], []), ([1, 2], [1]), ([np.nan, 1], [1, 2]),
                              ([1, 2], [np.inf, 2]), ([-1e-5, 1e-5], [-1, 1]),
                              ([-1, 1], [-1e-5, 1e-5])):
            self.assertFalse(rvc.matches_scaled_dry_window(block, window))

    def test_modular_pitch_bounds(self):
        synth = graph(None)
        synth.run = Mock(return_value=[np.full(640, .2)])
        model = SimpleNamespace(spec=spec(), formant_applied=False, synth=synth,
                                hubert=graph(lambda x: np.ones((1, 10, 2))),
                                rmvpe=graph(lambda x: np.array([0., 2200.])))
        rvc.RvcOnnxStream(model).convert(np.full(640, .1))
        pitch = synth.run.call_args.args[1]["pitch"]
        self.assertEqual(pitch.dtype, np.int64)
        np.testing.assert_array_equal(pitch, [[1] * 10 + [255] * 10])


class AsciiOutput(io.StringIO):
    encoding = "ascii"

    def write(self, value):
        value.encode(self.encoding)
        return super().write(value)


@unittest.skipUnless(pilot, "Requires pilot DSP packages")
class PilotTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.audio = .1 * np.sin(2 * np.pi * 440 * np.arange(12000) / pilot.SR)
        self.lines = [dict(takeId=f"{i:064x}", voiceId="嘉賓", cue="多謝晒🎤", key="多謝晒🎤", parts=[])
                      for i in range(6)]
        self.enterContext(patch.object(pilot, "mix", return_value=self.audio))
        self.enterContext(patch.object(sys, "stdout", io.StringIO()))
        self.enterContext(patch.object(sys, "stderr", io.StringIO()))

    def work(self, generated=True):
        base = self.root / str(len(list(self.root.iterdir())))
        (base / "takes").mkdir(parents=True)
        (base / "baseline").mkdir()
        if generated:
            (base / "phrases.json").write_text(json.dumps(self.lines), encoding="utf-8")
        else:
            (base / "jobs.json").write_text(json.dumps(dict(pilot=True, entries=self.lines)), encoding="utf-8")
        for line in self.lines:
            take = line["takeId"]
            pilot.sf.write(base / "baseline" / (take + ".mp3"), self.audio, pilot.SR, format="WAV")
            if not generated:
                pilot.sf.write(base / "takes" / (take + ".wav"), self.audio, pilot.SR)
        return base

    def inventory(self, base):
        return {p.relative_to(base): p.read_bytes() if p.is_file() else None for p in base.rglob("*")}

    def fail_publish(self, name, error):
        replace = os.replace

        def publish(src, dest):
            if Path(dest).name == name and ".stage-" not in Path(dest).parent.name:
                raise error
            replace(src, dest)

        return patch.object(pilot.os, "replace", side_effect=publish)

    def test_invalid_measurements(self):
        for y in ([], np.zeros(12000), [np.nan], [np.inf], [[1, 2]]):
            for measure in (pilot.true_peak, pilot.normalize):
                with self.assertRaises(ValueError):
                    measure(y)
        for target, method in ((pilot.METER, "integrated_loudness"), (pilot, "true_peak")):
            with patch.object(target, method, return_value=np.inf), self.assertRaises(ValueError):
                pilot.save(self.root / "bad.wav", self.audio)
            self.assertEqual(list(self.root.iterdir()), [])

    def test_prepared_trial(self):
        folder = self.root / "takes"
        folder.mkdir()
        path = folder / "test.wav"
        for y in (np.zeros(100), np.array([]), np.array([np.nan]), np.array([np.inf]),
                  np.column_stack((self.audio, -self.audio))):
            pilot.sf.write(path, y, 16000, subtype="FLOAT")
            with self.assertRaises(ValueError):
                pilot.prepared_trial(self.root, "test")
        with patch.object(pilot.sf, "read", return_value=(self.audio, 0)), self.assertRaises(ValueError):
            pilot.prepared_trial(self.root, "test")

    def test_save_cleanup_retry_and_no_overwrite(self):
        for i, failure in enumerate((patch.object(pilot.sf, "write", side_effect=OSError()),
                                     self.fail_publish("1.wav", KeyboardInterrupt()))):
            dest = self.root / f"{i}.wav"
            before = self.inventory(self.root)
            with failure, self.assertRaises((OSError, KeyboardInterrupt)):
                pilot.save(dest, self.audio)
            self.assertEqual(self.inventory(self.root), before)
            meta = pilot.save(dest, self.audio)
            self.assertEqual(meta["sha256"], hashlib.sha256(dest.read_bytes()).hexdigest())
            with self.assertRaises(FileExistsError):
                pilot.save(dest, self.audio)

    def test_transient_retries(self):
        with (patch.object(pilot.time, "sleep"), patch.object(pilot.os, "replace") as replace):
            replace.side_effect = [PermissionError(), PermissionError(), PermissionError(), None]
            pilot._replace_with_retry("src", "dest")
            self.assertEqual(replace.call_count, 4)
            replace.reset_mock()
            replace.side_effect = PermissionError()
            with self.assertRaises(PermissionError):
                pilot._replace_with_retry("src", "dest")
            self.assertEqual(replace.call_count, 4)

    def test_unicode_publication(self):
        for action in (pilot.pack, pilot.run):
            for configurable in (True, False):
                base = self.work()
                with (io.TextIOWrapper(io.BytesIO(), encoding="ascii") if configurable else AsciiOutput()) as out:
                    with patch.object(sys, "stdout", out):
                        action(base)
                    if configurable:
                        out.flush()
                        self.assertEqual(out.encoding, "utf-8")
                        if action == pilot.run:
                            self.assertIn("多謝晒", out.buffer.getvalue().decode())
                    elif action == pilot.run:
                        self.assertIn(r"\u591a", out.getvalue())
                self.assertIn("嘉賓", (base / "metrics.json").read_text(encoding="utf-8"))

    def test_pack_rollback_and_reuse(self):
        for name in (self.lines[2]["takeId"] + ".segments.json", "metrics.json"):
            base = self.work()
            before = self.inventory(base)
            with self.fail_publish(name, OSError()), self.assertRaises(OSError):
                pilot.pack(base)
            self.assertEqual(self.inventory(base), before)
            pilot.pack(base)
            self.assertEqual(len(list((base / "takes").iterdir())), 12)
            with self.assertRaises(FileExistsError):
                pilot.pack(base)
            (base / "metrics.json").unlink()
            with patch.object(pilot, "_stage_wav", side_effect=AssertionError):
                pilot.pack(base)

    def test_run_rollback_and_retry(self):
        for generated in (True, False):
            trial = "mix" if generated else "prepared_trial"
            target = self.lines[2]["takeId"] + ".wav" if generated else "matched-trial"
            for failure, error in (
                    (patch.object(pilot, trial, side_effect=[self.audio, self.audio, np.zeros_like(self.audio)]),
                     ValueError),
                    (patch.object(pilot, trial, side_effect=[self.audio, self.audio, OSError()]), OSError),
                    (self.fail_publish(target, OSError()), OSError),
                    (self.fail_publish("metrics.json", KeyboardInterrupt()), KeyboardInterrupt),
                    (self.fail_publish("metrics.json", OSError()), OSError)):
                with self.subTest(generated=generated, error=error):
                    base = self.work(generated)
                    before = self.inventory(base)
                    with failure, self.assertRaises(error):
                        pilot.run(base)
                    self.assertEqual(self.inventory(base), before)
                    pilot.run(base)
                    for folder in ("matched", "takes" if generated else "matched-trial"):
                        self.assertEqual(len(list((base / folder).glob("*.wav"))), 6)
                    self.assertEqual(len(json.loads((base / "metrics.json").read_bytes())), 6)
                    with self.assertRaises(FileExistsError):
                        pilot.run(base)

    def test_existing_outputs_are_preserved(self):
        for action, generated, name in (
                (pilot.pack, True, "takes/" + self.lines[1]["takeId"] + ".segments.json"),
                (pilot.pack, True, "takes/" + self.lines[1]["takeId"] + ".wav"),
                (pilot.run, True, "takes/" + self.lines[-1]["takeId"] + ".wav"),
                (pilot.run, False, "matched-trial"), (pilot.run, True, "metrics.json")):
            base = self.work(generated)
            (base / name).write_bytes(b"keep")
            before = self.inventory(base)
            with self.assertRaises(FileExistsError):
                action(base)
            self.assertEqual(self.inventory(base), before)


if __name__ == "__main__":
    unittest.main()
