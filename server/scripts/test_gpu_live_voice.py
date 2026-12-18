"""Loopback only. CUDA tests use local MeanVC2 and tiny generated ONNX fixtures."""
import asyncio
from contextlib import asynccontextmanager, chdir, nullcontext, suppress
import hashlib
import json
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
        return e(1, name.encode()) + e(2, e(1, tensor))

    data = e(2, b"fixture")
    source = inputs[0][0].encode()
    if reshape:
        dims = np.array(reshape, "<i8")
        data += e(5, e(1, len(dims)) + e(2, 7) + e(8, b"dims") + e(9, dims.tobytes()))
        data += e(1, e(1, source) + e(1, b"dims") + e(2, b"reshaped") + e(4, b"Reshape"))
        source = b"reshaped"
    data += e(1, e(1, source) + e(2, output.encode()) + e(4, op.encode()))
    data += b"".join(e(11, value(*args)) for args in inputs) + e(12, value(output, shape))
    return e(1, 8) + e(7, data) + e(8, e(2, 13))


class GPUVoiceTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "voices.json"

    def artifact(self, name, data=b"fixture"):
        (self.root / name).write_bytes(data)
        return dict(file=name, sha256=hashlib.sha256(data).hexdigest())

    def manifest(self, row, **others):
        self.path.write_text(json.dumps({ROLE: row, **others}))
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
            except OSError:
                # Windows hosts without developer mode lack symlink creation rights.
                link.write_bytes(VECTOR)
                simulate = patch.object(Path, "is_symlink", lambda p: p == link)
            with simulate, self.assertRaises(ValueError):
                validate(self.manifest(dict(row, file=link.name)), live.PITCH)

    def test_relative_ancestors_and_string_anchor_folder(self):
        voices = {}
        for i, role in enumerate(mean.ROLES, 1):
            row = self.artifact(role + ".f32", np.full(256, i, "<f4").tobytes())
            voices[role] = dict(origin="expressive-pilot-v1", scene="countdown",
                                sourceSha256=str(i)*64, vectorSha256=row["sha256"])
        self.artifact("anchors.json", json.dumps(dict(format=mean.VOICE_FORMAT, revision=mean.REVISION,
                                                       synthetic=True, voices=voices)).encode())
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

    @asynccontextmanager
    async def service(self, profiles):
        bound = asyncio.get_running_loop().create_future()
        serve = live.serve

        @asynccontextmanager
        async def capture(handler, address, port, **kwargs):
            self.assertGreaterEqual(kwargs["max_size"], 12804)
            async with serve(handler, address, port, **kwargs) as server:
                bound.set_result(server.sockets[0].getsockname()[1])
                yield server

        with patch.object(live, "serve", capture), patch("builtins.print"):
            task = asyncio.create_task(live.run_service(profiles, 0, 18888, False))
            try:
                yield await asyncio.wait_for(bound, 4)
            finally:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task

    async def roundtrip(self, profiles, engine, size, formants=None):
        async with self.service(profiles) as port:
            def health():
                with urlopen(f"http://127.0.0.1:{port}/health", timeout=3) as response:
                    return json.load(response)
            status = await asyncio.to_thread(health)
            self.assertEqual(status["engine"], engine)
            self.assertEqual(status["provider"], rvc.CUDA)
            self.assertEqual(status["blockSize"], size)
            if engine == "MeanVC2":
                self.assertTrue(status["backstageLatencyWarning"])
                self.assertEqual(status["estimatedPaLatencyMs"], 230)
            else:
                self.assertEqual(status["tuning"][ROLE]["pitchShift"], 7)
                for key, expected in formants.items():
                    self.assertIs(status["tuning"][key]["formantApplied"], expected)
                self.assertIs(status["formantApplied"], all(formants.values()))
            async with connect(f"ws://127.0.0.1:{port}/convert", proxy=None,
                               origin="http://127.0.0.1:18888", subprotocols=[live.PROTOCOL]) as ws:
                await ws.send(json.dumps(dict(voiceId=ROLE)))
                hello = json.loads(await ws.recv())
                self.assertEqual(hello["engine"], engine)
                self.assertEqual(hello["profileRevision"], status["profileRevisions"][ROLE])
                self.assertEqual(hello["blockSize"], size)
                self.assertLessEqual(len(hello["profile"]), 48)
                pcm = np.linspace(-.2, .2, size, dtype="<f4")
                for seq in range(1, 4):
                    header = struct.pack("<I", seq)
                    await ws.send(header + pcm.tobytes())
                    reply = await asyncio.wait_for(ws.recv(), 4)
                    self.assertEqual(reply[:4], header)
                    audio = np.frombuffer(reply[4:], "<f4")
                    self.assertEqual(audio.shape, pcm.shape)
                    self.assertTrue(np.isfinite(audio).all())
                    self.assertFalse(np.array_equal(audio, pcm))

    def test_check_only_does_not_open_or_reserve_stream(self):
        factory = Mock(side_effect=lambda: SimpleNamespace(n=640, convert=lambda pcm: -pcm))
        profile = live.VoiceProfile("RVC", rvc.CUDA, 640, "CUDA", "a"*64, factory)

        async def exercise():
            async with self.service({ROLE: profile}) as port:
                def client():
                    return connect(f"ws://127.0.0.1:{port}/convert", proxy=None,
                                   origin="http://127.0.0.1:18888", subprotocols=[live.PROTOCOL])

                probe = json.dumps(dict(voiceId=ROLE, checkOnly=True))
                async with client() as check:
                    await check.send(probe)
                    self.assertEqual(json.loads(await check.recv()), dict(
                        ready=True, engine="RVC", voiceId=ROLE, sampleRate=live.RATE,
                        profileRevision=profile.profile_revision, blockSize=profile.block_size,
                        profile=profile.profile_label))
                    factory.assert_not_called()
                    async with client() as ws:
                        await ws.send(json.dumps(dict(voiceId=ROLE)))
                        self.assertTrue(json.loads(await ws.recv())["ready"])
                        factory.assert_called_once_with()
                        async with client() as busy:
                            await busy.send(probe)
                            self.assertEqual(json.loads(await busy.recv()), {"ready": False})
                        header = struct.pack("<I", 1)
                        pcm = np.full(640, .1, "<f4")
                        await ws.send(header + pcm.tobytes())
                        self.assertEqual(await ws.recv(), header + (-pcm).tobytes())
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

    @unittest.skipUnless(CUDA and mean.DEFAULT.is_dir() and (live.ROOT / "artifacts/mc-two-01").is_dir(),
                         "Local MeanVC2 CUDA artifacts required")
    def test_real_meanvc_cuda_roundtrip(self):
        asyncio.run(self.roundtrip(live.load_meanvc2_profiles(), "MeanVC2", 640))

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
