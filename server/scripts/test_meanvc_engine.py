"""Synthetic fixture tests only. No model files, event data, or hardware needed."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch

import numpy as np

if __package__:
    from . import meanvc_engine as vc, meanvc_trial as trial
else:
    import meanvc_engine as vc
    import meanvc_trial as trial


class ModelFixture:
    def __init__(self):
        self.steps = []
        self.positions = []
        self.windows = []
        self.synth = self.encoder = self.flow = self

    def run(self, outputs, feeds):
        if "wave" in feeds:
            return [np.ones((1, 256), np.float32)]
        if "fbank" in feeds:
            assert feeds["fbank"].shape == (1,11,80)
            self.positions.append(int(feeds["offset"]))
            begin = len(self.positions)
            bn = np.repeat(np.array([[[begin],[begin+1]]], np.float32), 256, axis=2)
            return bn, feeds["att_cache"], feeds["cnn_cache"]
        if "cond" in feeds:
            k,v = feeds["k_cache"], feeds["v_cache"]
            assert feeds["x"].shape == (1,8,80)
            assert feeds["cond"].shape == (1,8,256)
            assert k.shape == v.shape
            self.steps.append((int(feeds["offset"]), k.shape[-2], feeds["t"].item()))
            self.windows.append(feeds["x"].copy())
            more = np.zeros((4,1,2,4,64), np.float32)
            return np.zeros_like(feeds["x"]), np.concatenate((k,more), 3), np.concatenate((v,more),3)
        assert feeds["mel"].shape == (1,80,6)
        a = np.zeros((1,321,6), np.float32)
        a[:,4,:] = 22
        return a, np.zeros_like(a)


class VoiceCases(unittest.TestCase):
    def test_dual_lane_clock_and_cache(self):
        graphs=ModelFixture()
        stream=vc.Voice(graphs,np.ones((1,256),np.float32),history=32)
        t = np.arange(12 * vc.BLOCK) / vc.RATE
        tone = (.1 * np.sin(2*np.pi*220*t)).astype(np.float32)
        for n, frame in enumerate(tone.reshape(12, vc.BLOCK)):
            out=stream.convert(frame)
            self.assertEqual(out.shape,(640,))
            self.assertTrue(0 < np.abs(out).max() <= .971)
            self.assertEqual(out.dtype,np.float32)
            self.assertEqual(graphs.steps[-2:], [(4*n,min(n*4,32),t) for t in (1., .5)])
        self.assertEqual(graphs.positions,[4,4,6,6,8,8,10,10,12,12,14,14])
        for n in range(0,20,2):
            # Future frames are carried forward without resampling the noise.
            np.testing.assert_array_equal(graphs.windows[n][:,4:],graphs.windows[n+2][:,:4])

    def test_one_lane_and_bounded_history(self):
        graphs=ModelFixture()
        stream=vc.Voice(graphs,np.ones((1,256),np.float32),steps=1,dual=False)
        stream.lanes[0].pos=3998
        stream.offset=3996
        for _ in range(4):
            stream.convert(np.zeros(640,np.float32))
        self.assertEqual(graphs.positions,[3998,4])
        self.assertEqual(graphs.steps,[(3996,0,1.),(0,0,1.),(4,4,1.),(8,8,1.)])

    def test_failures_do_not_pass_original_input(self):
        stream=vc.Voice(ModelFixture(),np.ones((1,256),np.float32))
        for bad in (np.zeros(500),np.full(640,np.nan)):
            with self.assertRaises(ValueError):
                stream.convert(bad)
        x=np.linspace(-.3,.3,640,dtype=np.float32)
        for y in (x, np.full(640,np.nan)):
            with patch.object(stream,"_wave",return_value=y), self.assertRaises(RuntimeError):
                stream.convert(x)
        with patch.object(stream,"_mel",side_effect=ValueError), self.assertRaises(RuntimeError):
            stream.convert(x)

    def test_fixed_synthetic_timbre_records(self):
        with tempfile.TemporaryDirectory() as t:
            root=Path(t)
            voices={}
            for i,role in enumerate(vc.ROLES):
                data = np.full(256,i+1,dtype="<f4").tobytes()
                (root/(role+".f32")).write_bytes(data)
                voices[role]=dict(origin="expressive-pilot-v1", scene="countdown",
                                  sourceSha256=str(i)*64,vectorSha256=hashlib.sha256(data).hexdigest())
            record=root/"anchors.json"
            spec=dict(format=vc.VOICE_FORMAT,synthetic=True,voices=voices,revision=vc.REVISION)
            record.write_text(json.dumps(spec))
            found=vc.load_anchors(root)
            self.assertEqual(tuple(found),vc.ROLES)
            self.assertEqual(found[vc.ROLES[1]].shape,(1,256))
            for flag in (False,1,"true"):
                record.write_text(json.dumps(dict(spec,synthetic=flag)))
                with self.assertRaises(ValueError):
                    vc.load_anchors(root)
            record.write_text(json.dumps(spec))
            (root/(vc.ROLES[0]+".f32")).write_bytes(b"x"*1024)
            with self.assertRaises(ValueError):
                vc.load_anchors(root)

    def test_resample_and_reference(self):
        for rate in (16000,24000,32000,44100,48000):
            original=.2*np.sin(2*np.pi*440*np.arange(rate//3)/rate)
            y=trial.resample(original,rate)
            self.assertAlmostEqual(y.size,16000/3,delta=1)
            self.assertLess(np.max(np.abs(y[64:-64]-.2*np.sin(2*np.pi*440*np.arange(64,len(y)-64)/16000))), .001)
        with self.assertRaises(ValueError):
            vc.encode_reference(ModelFixture(),np.zeros(32000,np.float32))
        with self.assertRaises(ValueError):
            vc.encode_reference(ModelFixture(),np.ones(1600,np.float32))
        self.assertEqual(vc.encode_reference(ModelFixture(),np.tile(y,7)).shape,(1,256))
        self.assertIsNone(trial.envelope_ms(np.zeros(640)))
        self.assertEqual(trial.envelope_ms(np.r_[np.zeros(160),np.ones(320)]),10)

    def test_invalid_or_truncated_model_stays_local(self):
        with tempfile.TemporaryDirectory() as t:
            f=Path(t)/vc.ENCODER
            with self.assertRaises(ValueError):
                vc.check_file(f)
            f.write_bytes(b"small")
            with self.assertRaises(ValueError):
                vc.check_file(f)


class GateTests(unittest.TestCase):
    silence = np.zeros(vc.BLOCK, np.float32)
    active = np.full(vc.BLOCK, .1, np.float32)
    band = np.full(vc.BLOCK, .003, np.float32)

    def stream(self, **settings):
        voice = vc.Voice(ModelFixture(), np.ones((1, 256)), **settings)
        voice._wave = Mock(return_value=np.full(vc.BLOCK, .5, np.float32))
        return voice

    def test_cold_silence_and_noise_keep_pipeline_running(self):
        voice = self.stream()
        rng = np.random.default_rng(42)
        for _ in range(12):
            noise = rng.uniform(-.003, .003, vc.BLOCK).astype(np.float32)
            for x in (self.silence, noise):
                self.assertEqual(voice.convert(x).tobytes(), self.silence.tobytes())
        self.assertEqual(voice._wave.call_count, 24)
        self.assertEqual(voice.offset, 96)
        voice._wave.return_value = noise
        with self.assertRaises(RuntimeError):
            voice.convert(self.silence)

    def test_attack_hysteresis_hold_and_release(self):
        voice = self.stream()
        np.testing.assert_array_equal(voice.convert(self.band), self.silence)
        gain = voice.convert(self.active) * 2
        np.testing.assert_allclose(gain[:160], np.arange(1, 161)/160)
        np.testing.assert_array_equal(gain[160:], 1)
        for x in [self.silence]*7 + [self.band]*10 + [self.silence]*8:
            np.testing.assert_array_equal(voice.convert(x), .5)
        release = np.concatenate([voice.convert(self.silence) for _ in range(2)])
        np.testing.assert_allclose(release * 2, np.arange(1279, -1, -1)/1280)
        self.assertEqual(voice._gate_gain, 0)
        np.testing.assert_array_equal(voice.convert(self.band), 0)

    def test_retrigger_mid_release(self):
        voice = self.stream(gate_hold_ms=0)
        voice.convert(self.active)
        self.assertEqual(voice.convert(self.silence)[-1], .25)
        gain = voice.convert(self.active)*2
        np.testing.assert_allclose(gain[:80], .5 + np.arange(1, 81)/160)
        np.testing.assert_array_equal(gain[80:], 1)

    def test_disabled_and_instant_gate(self):
        voice = self.stream(gate_open_rms=0, gate_close_rms=0)
        np.testing.assert_array_equal(voice.convert(self.silence), .5)
        voice = self.stream(gate_hold_ms=0, gate_attack_ms=0, gate_release_ms=0)
        np.testing.assert_array_equal(voice.convert(self.active), .5)
        np.testing.assert_array_equal(voice.convert(self.silence), 0)

    def test_invalid_settings(self):
        for key in ("gate_open_rms", "gate_close_rms", "gate_hold_ms", "gate_attack_ms", "gate_release_ms"):
            for value in (True, False, -1, np.inf, np.nan, None, "1"):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    self.stream(**{key: value})
        with self.assertRaises(ValueError):
            self.stream(gate_close_rms=.005)


class RuntimeTests(unittest.TestCase):
    def _assert_sessions(self, provider, threads, expected_encoder, expected_threads, **options):
        root = Path("models")

        def fake_session(folder, name, threads, provider):
            return SimpleNamespace(get_providers=lambda: [vc.PROVIDERS[provider]])

        with patch.object(vc, "session", side_effect=fake_session) as create:
            models = vc.Models(root, threads=threads, provider=provider, **options)
        self.assertEqual(create.call_args_list, [
            call(root, vc.ENCODER, expected_threads, provider=expected_encoder),
            call(root, vc.FLOW, threads, provider=provider),
            call(root, vc.SYNTH, threads, provider=provider),
        ])
        self.assertEqual(models.provider, provider)
        self.assertEqual(models.encoder_provider, expected_encoder)
        self.assertEqual(models.encoder_threads, expected_threads)
        self.assertEqual(models.active_providers, {
            "encoder": [vc.PROVIDERS[expected_encoder]],
            "flow": [vc.PROVIDERS[provider]],
            "synth": [vc.PROVIDERS[provider]],
        })

    def test_cuda_defaults_to_cpu_encoder(self):
        for count, expected in ((16, 4), (2, 2), (None, 4)):
            with self.subTest(count=count), patch.object(os, "cpu_count", return_value=count):
                self._assert_sessions("cuda", 1, "cpu", expected)

    def test_encoder_overrides(self):
        self._assert_sessions("cuda", 1, "cuda", 1, encoder_provider="cuda")
        self._assert_sessions("cuda", 1, "cpu", 2, encoder_provider="cpu", encoder_threads=2)
        self._assert_sessions("cpu", 3, "cuda", 3, encoder_provider="cuda")

    def test_cpu_encoder_inherits_threads(self):
        self._assert_sessions("cpu", 3, "cpu", 3)

    def test_invalid_options_before_session_creation(self):
        for key, values in (("provider", ("rocm",)), ("encoder_provider", ("rocm",)),
                            ("threads", (0, 9, True, 1.5)), ("encoder_threads", (0, 9, True, 1.5))):
            for value in values:
                with self.subTest(key=key, value=value), patch.object(vc, "session") as create:
                    with self.assertRaises(ValueError):
                        vc.Models(**{key: value})
                    create.assert_not_called()

    def test_session_rejects_boolean_threads(self):
        with self.assertRaisesRegex(ValueError, "Choose 1 to 8 CPU threads"):
            vc.session(Path("models"), vc.ENCODER, True)

    def test_session_uses_verified_bytes_after_replacement(self):
        data = b"model"
        pin = len(data), hashlib.sha256(data).hexdigest()
        ort = Mock()
        ort.InferenceSession.return_value.get_providers.return_value = [vc.PROVIDERS["cpu"]]
        with (tempfile.TemporaryDirectory() as root, patch.dict(vc.PINS, {vc.FLOW: pin}),
              patch.dict(sys.modules, onnxruntime=ort)):
            path = Path(root) / vc.FLOW
            path.write_bytes(data)
            verify = vc.check_file
            verified = []

            def replace_after_check(p):
                verified.append(verify(p))
                p.write_bytes(b"other")
                return verified[-1]

            with patch.object(vc, "check_file", replace_after_check):
                vc.session(root, vc.FLOW, 1)
            self.assertIsInstance(verified[0], bytes)
            self.assertEqual(verified[0], data)
            self.assertIs(ort.InferenceSession.call_args.args[0], verified[0])
            ort.InferenceSession.reset_mock()
            with self.assertRaises(ValueError):
                vc.session(root, vc.FLOW, 1)
            for bad in (b"x", data + b"x"):
                path.write_bytes(bad)
                with patch.object(Path, "read_bytes") as read, self.assertRaises(ValueError):
                    vc.session(root, vc.FLOW, 1)
                read.assert_not_called()
            ort.InferenceSession.assert_not_called()

    def test_cuda_paths_and_preload_signatures(self):
        calls = []

        def modern(cuda, cudnn, directory=None):
            calls.append((cuda, cudnn, directory))

        def legacy(cuda, cudnn):
            calls.append((cuda, cudnn))

        with (tempfile.TemporaryDirectory() as root, patch.dict(os.environ),
              patch.object(vc, "_DLL_DIR_HANDLES", []), patch.object(os, "add_dll_directory", create=True)):
            folder = Path(root).resolve() / "nvidia/cuda/bin"
            folder.mkdir(parents=True)
            ort = SimpleNamespace(__file__=str(Path(root)/"ort/__init__.py"))
            old = str(folder) + "_old"
            present = f' "{os.path.normcase(str(folder))}/" '
            kwargs = Mock()
            for preload, entry, expected in ((modern, old, str(folder)+os.pathsep+old),
                                             (legacy, present, present), (kwargs, present, present)):
                os.environ["PATH"] = entry
                ort.preload_dlls = preload
                with patch.object(vc, "_PRELOADED", False):
                    vc._ensure_cuda_dlls(ort)
                self.assertEqual(os.environ["PATH"], expected)
            self.assertEqual(calls, [(True, True, ""), (True, True)])
            kwargs.assert_called_once_with(cuda=True, cudnn=True, directory="")

    def test_timbre_norm_limits(self):
        value = np.zeros((1, 256), np.float32)
        for magnitude in (1e-7, 10001, 1e20, 1e38):
            value[0, 0] = magnitude
            with self.assertRaises(ValueError):
                vc.timbre(value)
        for magnitude in (np.nextafter(np.float32(1e-6), np.float32(1)), 1, 10000):
            value[0, 0] = magnitude
            np.testing.assert_array_equal(vc.timbre(value), value)

    def test_gpu_probe_timeouts(self):
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("nvidia-smi", 5)):
            self.assertIsNone(vc.query_gpu_used_mb())
            self.assertIsNone(vc.query_vram_mb())
            with self.assertRaises(ValueError):
                vc.query_vram_mb("invalid")


if __name__ == "__main__":
    unittest.main()
