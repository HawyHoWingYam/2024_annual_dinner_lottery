"""Synthetic fixtures and an optional hybrid CUDA benchmark."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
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


MODELS_DIR = Path(os.environ.get("MEANVC_MODELS_DIR") or vc.DEFAULT)
try:
    import onnxruntime as ort
    CUDA = "CUDAExecutionProvider" in ort.get_available_providers()
except ImportError:
    CUDA = False


class StabilityTests(unittest.TestCase):
    def check_frame(self, frame):
        self.assertEqual(frame.shape, (640,))
        self.assertEqual(frame.dtype, np.dtype("<f4"))
        self.assertTrue(frame.flags.c_contiguous)
        self.assertTrue(np.isfinite(frame).all())
        self.assertLessEqual(np.abs(frame).max(), np.float32(.97))

    def test_dc_blocker_and_limiter(self):
        voice = vc.Voice(ModelFixture(), np.ones((1, 256)))
        for _ in range(6):
            dc = voice._dc_block(np.full(vc.BLOCK, .4))
        self.assertLess(np.max(np.abs(dc)), .02)
        tone = np.sin(2 * np.pi * 440 * np.arange(vc.BLOCK) / vc.RATE)
        self.assertGreater(np.linalg.norm(voice._dc_block(tone)), .98 * np.linalg.norm(tone))
        voice.close()
        self.assertEqual((voice._dc_x1, voice._dc_y1), (0., 0.))
        linear = np.linspace(-.8, .8, 101)
        np.testing.assert_array_equal(vc.soft_limit(linear), linear)
        with np.errstate(over="raise"):
            limited = vc.soft_limit([1., 2.5, 1e300, -1e300])
        self.assertTrue(.8 < limited[0] < limited[1] < .97)
        np.testing.assert_array_equal(limited[2:], [.97, -.97])

    def test_scaled_delayed_dry(self):
        window = np.random.default_rng(42).normal(0, .1, 2000).astype(np.float32)
        pcm = window[-vc.BLOCK:]
        self.assertTrue(vc.matches_scaled_dry_window(.8 * pcm, window))
        self.assertTrue(vc.matches_scaled_dry_window(.3 * window[37:37+vc.BLOCK], window))
        for block in (-pcm, 1 / (1 + np.exp(-pcm)), np.zeros_like(pcm), pcm[:0]):
            self.assertFalse(vc.matches_scaled_dry_window(block, window))
        voice = vc.Voice(ModelFixture(), np.ones((1, 256)))
        with patch.object(voice, "_wave", return_value=.8 * pcm), self.assertRaises(RuntimeError):
            voice.convert(pcm)
        self.assertEqual((voice._dc_x1, voice._dc_y1), (0., 0.))

    def test_content_rejects_nonfinite_before_commit(self):
        lane = vc._Content()
        att, conv = lane.att, lane.conv
        for i in range(3):
            outputs = [np.zeros((1, 2, 256)), att.copy(), conv.copy()]
            outputs[i].flat[0] = np.nan
            model = Mock()
            model.run.return_value = outputs
            with self.subTest(index=i), self.assertRaisesRegex(ValueError, "Incorrect content features"):
                lane.encode(model, np.zeros(2000, np.float32))
            self.assertIs(lane.att, att)
            self.assertIs(lane.conv, conv)
            self.assertEqual(lane.pos, 4)

    def test_clamp_finite_frame(self):
        for bad in ([np.nan], [np.inf], [-np.inf], ["1"], [[1]], [], 1):
            with self.assertRaisesRegex(RuntimeError, "Invalid or non-finite audio frame"):
                vc.clamp_finite_frame(bad, 1)
        with np.errstate(over="raise"):
            out = vc.clamp_finite_frame(np.array([2.5, -2.5, 1e300, -1e300])[::-1], 4)
        self.assertTrue(out.flags.c_contiguous)
        self.assertEqual(out.dtype, np.dtype("<f4"))
        np.testing.assert_array_equal(out, np.array([-.97, .97] * 2, "<f4"))

    def test_invalid_vocoder_and_muted_gate(self):
        voice = vc.Voice(ModelFixture(), np.ones((1, 256)))
        for bad in (np.nan, np.inf, -np.inf):
            with patch.object(vc, "istft", return_value=np.full(800, bad)), self.assertRaises(RuntimeError):
                voice._wave(np.zeros((1, 80, 4)))
            self.assertIsNone(voice.previous_mel)
            np.testing.assert_array_equal(voice.tail, 0)
            for frame in (np.full(640, bad), np.zeros((640, 1))):
                with self.assertRaises(RuntimeError):
                    voice._gate(frame, 0)

    def test_invalid_flow_preserves_history(self):
        voice = vc.Voice(Mock(), np.ones((1, 256)))
        voice.offset = 4000
        voice.keys = voice.values = np.ones((4, 1, 2, 4, 64))
        old, noise = voice.keys, voice.noise
        for i, bad in enumerate((np.nan, np.inf, -np.inf)):
            outputs = [np.zeros((1, 8, 80)), old.copy(), old.copy()]
            outputs[i].flat[0] = bad
            voice.models.flow.run.return_value = outputs
            with self.assertRaisesRegex(RuntimeError, "Non-finite flow output"):
                voice._mel(None)
            self.assertIs(voice.keys, old)
            self.assertIs(voice.values, old)
            self.assertIs(voice.noise, noise)
            self.assertEqual(voice.offset, 4000)

    def test_vocoder_clamp_and_stream_close(self):
        models = ModelFixture()
        models.close = Mock()
        voice = vc.Voice(models, np.ones((1, 256)))
        with patch.object(vc, "istft", return_value=np.tile([3., -3.], 400)):
            out = voice.convert(np.full(640, .1))
        self.check_frame(out)
        np.testing.assert_array_equal(out[-2:], np.array([.97, -.97], "<f4"))
        voice.close()
        voice.close()
        self.assertIsNone(voice.models)
        self.assertIsNone(voice.keys)
        models.close.assert_not_called()

    def test_model_teardown_and_partial_init(self):
        sessions = [Mock() for _ in range(3)]
        for session in sessions:
            session.get_providers.return_value = ["CPUExecutionProvider"]
        with patch.object(vc, "session", side_effect=sessions), vc.Models() as models:
            self.assertIs(models.encoder, sessions[0])
        models.close()
        self.assertEqual((models.encoder, models.flow, models.synth), (None,) * 3)
        for session in sessions:
            session.close.assert_called_once_with()
        encoder = Mock()
        with patch.object(vc, "session", side_effect=[encoder, KeyboardInterrupt]), self.assertRaises(KeyboardInterrupt):
            vc.Models()
        encoder.close.assert_called_once_with()

    def test_hybrid_report_and_bounds(self):
        fixture = ModelFixture()
        providers = {}
        names = {vc.ENCODER: "encoder", vc.FLOW: "flow", vc.SYNTH: "synth"}

        def session(folder, name, threads, provider):
            ep = [vc.PROVIDERS[provider]]
            providers[names[name]] = ep
            return SimpleNamespace(run=fixture.run, get_providers=lambda: ep)

        convert = vc.Voice.convert

        def checked(stream, pcm):
            frame = convert(stream, pcm)
            self.check_frame(frame)
            return frame

        with (patch.object(vc, "session", session), patch.object(vc.Voice, "convert", checked),
              patch.object(sys, "argv", ["bench", "--provider", "cuda", "--encoder-threads", "3",
                                         "--warmup", "1", "--blocks", "2"]),
              patch.object(vc, "query_gpu_used_mb", return_value=None),
              patch.object(vc, "query_vram_mb", return_value=None),
              patch.object(vc.time, "perf_counter", side_effect=[0, .02, 0, .05, 1, 1.01]),
              patch("builtins.print") as output):
            vc._main()
        report = json.loads(output.call_args.args[0])
        self.assertEqual(report["encoderProvider"], "cpu")
        self.assertEqual(report["encoderThreads"], 3)
        self.assertEqual(report["activeProviders"], providers)
        self.assertEqual(providers, dict(encoder=["CPUExecutionProvider"], flow=["CUDAExecutionProvider"],
                                         synth=["CUDAExecutionProvider"]))
        self.assertEqual(report["rtf"], .75)
        self.assertEqual(report["slowerThanFrame"], 1)
        self.assertEqual(report["maxLagMs"], 10)

    def test_benchmark_rejects_nonfinite_metrics_before_printing(self):
        def session(folder, name, threads, provider):
            return SimpleNamespace(run=ModelFixture().run, get_providers=lambda: [vc.PROVIDERS[provider]])

        for metric in (float("nan"), float("inf"), float("-inf")):
            with (self.subTest(metric=metric), patch.object(vc, "session", session),
                  patch.object(sys, "argv", ["bench", "--provider", "cuda", "--warmup", "1", "--blocks", "1"]),
                  patch.object(vc, "query_gpu_used_mb", return_value=None),
                  patch.object(vc, "query_vram_mb", return_value=metric),
                  patch("builtins.print") as output):
                with self.assertRaisesRegex(ValueError, "Out of range float"):
                    vc._main()
                output.assert_not_called()

    @unittest.skipUnless(CUDA and MODELS_DIR.is_dir(), "Local hybrid CUDA models required")
    def test_real_hybrid_latency_and_gate(self):
        with vc.Models(MODELS_DIR, threads=1, provider="cuda") as models:
            self.assertEqual(models.encoder_provider, "cpu")
            self.assertEqual(models.active_providers["encoder"], ["CPUExecutionProvider"])
            for key in ("flow", "synth"):
                self.assertEqual(models.active_providers[key][0], "CUDAExecutionProvider")
            speaker = np.ones((1, 256), np.float32) / 16
            vc.warmup(models, speaker, blocks=6)
            stream = vc.Voice(models, speaker)
            silence = np.zeros(640, "<f4")
            cold = stream.convert(silence)
            self.check_frame(cold)
            np.testing.assert_array_equal(cold, 0)
            tone = (.1 * np.sin(2 * np.pi * 220 * np.arange(640) / vc.RATE)).astype("<f4")
            costs = []
            for _ in range(24):
                start = time.perf_counter()
                frame = stream.convert(tone)
                costs.append((time.perf_counter() - start) * 1000)
                self.check_frame(frame)
            limit = 40.0 if os.environ.get("MEANVC_STRICT_LATENCY") == "1" else 250.0
            self.assertLess(np.mean(costs), limit)
            for gain in [1.] * 8 + [.5, 0., 0.]:
                frame = stream.convert(silence)
                self.check_frame(frame)
                self.assertEqual(stream._gate_gain, gain)
            np.testing.assert_array_equal(frame, 0)
            stream.close()
        self.assertEqual((models.encoder, models.flow, models.synth), (None,) * 3)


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
        carrier = np.where(np.arange(vc.BLOCK) % 2 == 0, .5, -.5).astype(np.float32)
        # Start in steady state so the assertions isolate the gate envelope.
        voice._dc_x1 = voice._dc_y1 = float(carrier[-1])
        voice._wave = Mock(return_value=carrier)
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
        gain = np.abs(voice.convert(self.active)) * 2
        np.testing.assert_allclose(gain[:160], np.arange(1, 161)/160)
        np.testing.assert_array_equal(gain[160:], 1)
        for x in [self.silence]*7 + [self.band]*10 + [self.silence]*8:
            np.testing.assert_array_equal(np.abs(voice.convert(x)), .5)
        release = np.concatenate([voice.convert(self.silence) for _ in range(2)])
        np.testing.assert_allclose(np.abs(release) * 2, np.arange(1279, -1, -1)/1280)
        self.assertEqual(voice._gate_gain, 0)
        np.testing.assert_array_equal(voice.convert(self.band), 0)

    def test_retrigger_mid_release(self):
        voice = self.stream(gate_hold_ms=0)
        voice.convert(self.active)
        self.assertEqual(voice.convert(self.silence)[-1], -.25)
        gain = np.abs(voice.convert(self.active))*2
        np.testing.assert_allclose(gain[:80], .5 + np.arange(1, 81)/160)
        np.testing.assert_array_equal(gain[80:], 1)

    def test_disabled_and_instant_gate(self):
        voice = self.stream(gate_open_rms=0, gate_close_rms=0)
        np.testing.assert_array_equal(np.abs(voice.convert(self.silence)), .5)
        voice = self.stream(gate_hold_ms=0, gate_attack_ms=0, gate_release_ms=0)
        np.testing.assert_array_equal(np.abs(voice.convert(self.active)), .5)
        np.testing.assert_array_equal(voice.convert(self.silence), 0)

    def test_invalid_settings(self):
        for key in ("gate_open_rms", "gate_close_rms", "gate_hold_ms", "gate_attack_ms", "gate_release_ms"):
            for value in (True, False, -1, np.inf, np.nan, None, "1"):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    self.stream(**{key: value})
        with self.assertRaises(ValueError):
            self.stream(gate_close_rms=.005)
        with self.assertRaisesRegex(ValueError, "Invalid silence gate settings"):
            self.stream(gate_open_rms=.004, gate_close_rms=0)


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

    def test_cuda_strict_ep_opt_in(self):
        for options in ({}, {"strict_ep": True}):
            ort = Mock()
            ort.get_available_providers.return_value = [vc.PROVIDERS["cuda"]]
            session = ort.InferenceSession.return_value
            session.get_providers.return_value = [vc.PROVIDERS["cuda"]]
            with (patch.dict(sys.modules, onnxruntime=ort), patch.object(vc, "_ensure_cuda_dlls"),
                  patch.object(vc, "local_file"), patch.object(vc, "check_file", return_value=b"model")):
                vc.session(".", vc.FLOW, 1, provider="cuda", **options)
            entries = ort.SessionOptions.return_value.add_session_config_entry.call_args_list
            self.assertEqual(call("session.disable_cpu_ep_fallback", "1") in entries, bool(options))
            session.disable_fallback.assert_called_once_with()

    def test_warmup_placement_and_stats(self):
        active = {key: [vc.PROVIDERS["cuda"]] for key in ("flow", "synth")}
        models = SimpleNamespace(provider="cuda", active_providers=active)
        self.assertIsNone(vc.warmup(models, blocks=0))
        for key in active:
            with patch.dict(active, {key: [vc.PROVIDERS["cpu"]]}), self.assertRaisesRegex(RuntimeError, "CUDAExecutionProvider"):
                vc.warmup(models)
        with patch.object(vc, "Voice") as voice, patch.object(vc.time, "perf_counter", side_effect=[0, .01, .01, .04]):
            stats = vc.warmup(models, blocks=2)
            voice.return_value.close.assert_called_once_with()
        self.assertEqual(stats["blocks"], 2)
        self.assertEqual(stats["frameMs"], 40)
        np.testing.assert_allclose([stats[k] for k in ("meanMs", "p95Ms", "maxMs")], [20, 29, 30])

    def test_gpu_probe_bytes(self):
        with patch.object(subprocess, "run") as run:
            run.return_value.returncode = 0
            run.return_value.stdout = b"282\r\n\xff\xfe"
            self.assertEqual(vc.query_gpu_used_mb(), 282)
            run.return_value.stdout = b"123, 282\r\n\xff\xfe"
            self.assertEqual(vc.query_vram_mb(pid=123), 282)
            for invocation in run.call_args_list:
                self.assertNotIn("text", invocation.kwargs)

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
