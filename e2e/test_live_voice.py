"""Local-only LLVC checks. No microphone or audio output, one CPU inference thread.

    python -B -m unittest discover -s e2e -p test_live_voice.py
    python -B e2e/test_live_voice.py --audition artifacts/voice-pilot-v1 --out artifacts/vc-demo
    Add --compare artifacts/vc-audition-01 to score old vs new against the same public reference.

The audition is opt-in, uses the six public pilot trials and does not approve any pack.
"""
import argparse
import asyncio
import base64
from contextlib import asynccontextmanager, suppress
from functools import lru_cache
import hashlib
import io
import json
import logging
import os
from pathlib import Path
import re
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
THREAD_ENV = ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "BLIS_NUM_THREADS",
              "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS")
_saved_threads = {}


def setUpModule():
    for name in THREAD_ENV:
        _saved_threads[name] = os.environ.get(name)
        os.environ[name] = "1"


def tearDownModule():
    for name, value in _saved_threads.items():
        if value is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = value
    _saved_threads.clear()


setUpModule()
added_path = str(ROOT) not in sys.path
if added_path:
    sys.path.insert(0, str(ROOT))
try:
    import numpy as np
    import soundfile as sf
    from websockets.asyncio.client import connect
    from websockets.exceptions import ConnectionClosed, InvalidHandshake
    from server.scripts import live_voice as voice
except ModuleNotFoundError as missing:
    if (missing.name or "").split(".")[0] not in {"numpy", "onnxruntime", "soundfile", "websockets"}:
        raise
    raise unittest.SkipTest("Use the local requirements-voice.txt environment") from missing
finally:
    if added_path:
        sys.path.remove(str(ROOT))
    tearDownModule()


class MultimediaScheduling(unittest.TestCase):
    def test_default_on_other_platforms(self):
        with patch.object(voice.sys, "platform", "linux"), voice.live_audio_task() as enabled:
            self.assertFalse(enabled)

    @unittest.skipUnless(sys.platform == "win32", "Windows-only audio registration")
    def test_audio_registration_reverted_even_on_stream_failure(self):
        with patch("ctypes.WinDLL") as load:
            avrt = load.return_value
            avrt.AvSetMmThreadCharacteristicsW.return_value = 101
            with self.assertRaisesRegex(ValueError,"cancelled"):
                with voice.live_audio_task() as enabled:
                    self.assertTrue(enabled)
                    raise ValueError("cancelled")
            avrt.AvRevertMmThreadCharacteristics.assert_called_once_with(101)
            avrt.AvSetMmThreadCharacteristicsW.return_value = 0
            with voice.live_audio_task() as enabled:
                self.assertFalse(enabled)
            avrt.AvRevertMmThreadCharacteristics.assert_called_once()


ROLE = "female_lively"
MALE = "male_host"
SAMPLE_RATE = 16000


@lru_cache(maxsize=1)
def reference():
    return voice.load_profiles(None)


def tone(n, amplitude=0.12, hz=211):
    return (amplitude * np.sin(2 * np.pi * np.arange(n) * hz / SAMPLE_RATE)).astype("<f4")


def packet(pcm, seq=1):
    return struct.pack("<I", seq) + pcm.astype("<f4").tobytes()


class SyntheticGraph:
    """Test both the original 832-sample contract and shorter graphs."""

    def __init__(self, mode="working", n=832):
        self.mode = mode
        self.n = n
        self.calls = 0

    def get_outputs(self):
        return [SimpleNamespace(shape=[1, 1, self.n])]

    def get_inputs(self):
        return [SimpleNamespace(name="pcm", shape=[1, 1, self.n+32]),
                SimpleNamespace(name="state", shape=[1])]

    def run(self, outputs, inputs):
        self.calls += 1
        pcm = inputs["pcm"][..., 32:]
        state = inputs["state"]
        if self.mode == "exception":
            raise RuntimeError("Synthetic inference outage")
        if self.mode == "raw":
            result = pcm
        elif self.mode == "context":
            result = inputs["pcm"][..., 16:-16]
        elif self.mode == "non-finite":
            result = np.full_like(pcm, np.nan)
        elif self.mode == "short":
            result = pcm[..., 1:]
        elif self.mode == "empty":
            result = np.zeros_like(pcm)
        else:
            result = -pcm * 0.4 + state * 0.002
        return [result, state + 1]


class StreamTests(unittest.TestCase):
    def test_reject_incomplete_or_nonfinite_input_before_inference(self):
        graph = SyntheticGraph()
        stream = voice.Stream(graph, 1.0)
        x = tone(stream.n)
        for invalid in (x[1:], x[None, :], np.full_like(x, np.inf), np.full_like(x, np.nan)):
            with self.assertRaises(ValueError):
                stream.convert(invalid)
        self.assertEqual(graph.calls, 0)

    def test_never_substitute_input_on_exception_invalid_output_or_direct_bypass(self):
        for mode in ["exception", "short", "non-finite", "raw"]:
            with self.subTest(mode=mode):
                stream = voice.Stream(SyntheticGraph(mode), 1.0)
                with self.assertRaises((ValueError, RuntimeError)):
                    stream.convert(tone(stream.n))

    def test_quiet_or_context_aligned_bypass_is_also_blocked(self):
        for mode, volume in [("raw", 0.005), ("context", 0.2)]:
            with self.subTest(mode=mode, volume=volume):
                stream = voice.Stream(SyntheticGraph(mode), 1.0)
                x = tone(stream.n, volume)
                try:
                    out = stream.convert(x)
                except (ValueError, RuntimeError):
                    continue
                self.assertFalse(np.any(out), "A non-silent raw or context-aligned echo must be muted")

    def test_preflight_rejects_invalid_model_checksum_profiles_and_empty_graph(self):
        with tempfile.TemporaryDirectory() as folder:
            invalid = Path(folder) / "wrong.onnx"
            invalid.write_bytes(b"wrong")
            with self.assertRaises(ValueError):
                voice.load_session(invalid, "0"*64)
            profiles = Path(folder) / "profiles.json"
            profiles.write_text('{"unknown":{}}', encoding="utf-8")
            with self.assertRaises(ValueError):
                voice.load_profiles(profiles)
        with patch.object(voice, "prepare_reference", return_value=voice.REFERENCE_MODEL), \
             patch.object(voice, "load_session", return_value=SyntheticGraph("empty",416)):
            with self.assertRaisesRegex(ValueError,"No neural output"):
                voice.load_profiles(None)

    def test_pitch_summary_on_known_signals(self):
        for hz in [125, 220, 260]:
            self.assertLess(abs(describe(tone(4000, hz=hz))["median_f0_hz"] - hz), 3)
        self.assertIsNone(describe(np.zeros(4000))["median_f0_hz"])

    def test_wet_timbre_has_bounded_history_and_restarts_in_silence(self):
        for role, ratio in voice.PITCH.items():
            graph = SyntheticGraph()
            stream = voice.Stream(graph, ratio, role)
            self.assertLessEqual(stream.pitch.delay + stream.timbre.hop, 288)
            x = tone(stream.n)
            first = stream.convert(x)
            self.assertEqual(first.shape, x.shape)
            self.assertTrue(np.isfinite(first).all())
            self.assertLessEqual(float(np.max(np.abs(first))), 0.97)
            self.assertGreater(float(np.max(np.abs(first))), 0.001)
            self.assertFalse(np.allclose(first, x))
            self.assertTrue(np.all(voice.Stream(graph, ratio, role).convert(np.zeros_like(x)) == 0))
            np.testing.assert_array_equal(first, voice.Stream(graph, ratio, role).convert(x))
            with self.assertRaises(ValueError):
                voice.Stream(SyntheticGraph("raw"), ratio, role).convert(x)

    def test_custom_models_do_not_inherit_reference_colour(self):
        with tempfile.TemporaryDirectory() as folder:
            presets = Path(folder) / "references.json"
            presets.write_text(json.dumps({ROLE: {"file": "example.onnx", "sha256":"0"*64, "ratio":1.0}}),
                               encoding="utf-8")
            with patch.object(voice, "load_session", return_value=SyntheticGraph()), \
                 patch.object(voice, "prepare_reference", side_effect=AssertionError("custom model changed")):
                spec = voice.load_profiles(presets)[ROLE]
            stream = voice.Stream(*spec)
            self.assertEqual(stream.n,832)
            x = tone(stream.n)
            np.testing.assert_allclose(stream.convert(x), -x*0.4)
            self.assertIsNone(stream.timbre)

    def test_fresh_stream_resets_pitch_and_state(self):
        graph = SyntheticGraph()
        for ratio in [1., 0.713]:
            a = voice.Stream(graph, ratio)
            x = tone(a.n)
            first = a.convert(x)
            self.assertFalse(np.array_equal(a.convert(x), first))
            np.testing.assert_array_equal(first, voice.Stream(graph, ratio).convert(x))

    @unittest.skipUnless(voice.MODEL.is_file(), "No local LLVC model installed")
    def test_actual_reference_silence_and_stream_boundaries(self):
        profiles = reference()
        health = voice.health_status(profiles,True)
        self.assertTrue(health["reference"])
        self.assertEqual(health["referenceGraphSha256"], voice.llvc_state.STATE_SHA)
        self.assertEqual(health["blockSize"],416)
        self.assertEqual(health["blockMs"],26)
        self.assertEqual(health["blockSizes"],dict.fromkeys(voice.PITCH,416))
        for role in [ROLE, MALE]:
            session = profiles[role][0]
            self.assertEqual(session.get_session_options().intra_op_num_threads, 1)
            self.assertEqual(session.get_session_options().inter_op_num_threads, 1)
            stream = voice.Stream(*profiles[role])
            silence = np.zeros(stream.n, np.float32)
            baseline = np.concatenate([stream.convert(silence) for _ in range(6)])
            self.assertLess(float(np.sqrt(np.mean(baseline**2))), 0.0005)
            x = tone(stream.n)
            y = np.concatenate([stream.convert(x) for _ in range(5)])
            self.assertTrue(np.isfinite(y).all())
            self.assertGreater(float(np.max(np.abs(y))), 1e-4)
            self.assertLessEqual(float(np.max(np.abs(y))), 0.97001)
            self.assertFalse(np.allclose(y, np.tile(x, 5)))
            next_call = voice.Stream(*profiles[role]).convert(silence)
            np.testing.assert_allclose(next_call, baseline[:stream.n], atol=1e-6)

    def test_custom_health_preserves_individual_sizes(self):
        profiles = {ROLE:(SyntheticGraph(),1), MALE:(SyntheticGraph(n=416),1)}
        health = voice.health_status(profiles,False)
        self.assertFalse(health["reference"])
        self.assertIsNone(health["blockSize"])
        self.assertIsNone(health["blockMs"])
        self.assertEqual(health["blockSizes"], {ROLE:832, MALE:416})

    @unittest.skipUnless(voice.MODEL.is_file(), "No local LLVC model installed")
    def test_install_and_normal_startup_require_verified_source_and_derivative(self):
        original = voice.MODEL.read_bytes()
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp)/voice.MODEL.name
            copy = Path(temp)/voice.REFERENCE_MODEL.name
            with patch.object(voice, "MODEL", source), \
                 patch.object(voice, "urlopen", side_effect=AssertionError("network access")):
                with self.assertRaises(ValueError):
                    voice.prepare_reference()
                source.write_bytes(original)
                with patch.object(sys,"argv",["live_voice.py","--install"]), patch("builtins.print"):
                    voice.main()
                self.assertEqual(hashlib.sha256(copy.read_bytes()).hexdigest(),voice.REFERENCE_SHA)
                self.assertEqual(source.read_bytes(),original)
                copy.unlink()
                self.assertEqual(voice.prepare_reference(),copy)
                source.write_bytes(b"bad source")
                with self.assertRaises(ValueError):
                    voice.load_profiles(None)
                source.write_bytes(original)
                copy.write_bytes(b"bad derivative")
                with self.assertRaises(FileExistsError):
                    voice.load_profiles(None)
                self.assertEqual(copy.read_bytes(),b"bad derivative")

    @unittest.skipUnless(voice.MODEL.is_file(), "No local LLVC model installed")
    def test_merged_reference_matches_original_voice_and_each_state_after_dsp(self):
        profiles = reference()
        base = voice.load_session(voice.REFERENCE_MODEL, voice.REFERENCE_SHA)
        for role in [ROLE, MALE]:
            actual = voice.Stream(*profiles[role])
            original = voice.Stream(base, profiles[role][1], role)
            for i in range(18):
                pcm = tone(actual.n, hz=90+i*14) if i % 5 else np.zeros(actual.n, np.float32)
                self.assertEqual(actual.convert(pcm).tobytes(), original.convert(pcm).tobytes())
                for name in actual.state:
                    self.assertEqual(actual.state[name].tobytes(), original.state[name].tobytes(), name)
        with patch.object(voice.llvc_state, "STATE_SHA", "0"*64):
            with self.assertRaisesRegex(ValueError, "checksum"):
                voice.load_profiles(None)

    def test_offline_reference_keeps_old_audition_tail(self):
        with tempfile.TemporaryDirectory() as temp:
            src,dst = Path(temp)/"input.wav",Path(temp)/"output.wav"
            sf.write(src,tone(832+32),SAMPLE_RATE)
            data = voice.render((SyntheticGraph(n=416),voice.PITCH[ROLE],ROLE),src,dst)
            self.assertEqual(data["frame_ms"],26)
            self.assertEqual(sf.info(dst).frames,832*3)


class LoopbackTests(unittest.IsolatedAsyncioTestCase):
    """Run the actual connection handler bound to an OS-assigned loopback port."""

    @classmethod
    def setUpClass(cls):
        # Graph initialization is deliberately outside the event loop.
        if voice.MODEL.is_file():
            reference()

    async def asyncSetUp(self):
        self.graph = SyntheticGraph()
        self.profiles = {ROLE: (self.graph, 1.0), MALE: (self.graph, 0.713)}
        bound = asyncio.get_running_loop().create_future()
        real_serve = voice.serve

        @asynccontextmanager
        async def capture(service, address, port, **kwargs):
            self.assertEqual(address, "127.0.0.1")
            # These tests deliberately submit invalid local test inputs.
            kwargs["logger"] = logging.Logger("fixture-loopback", level=logging.CRITICAL)
            async with real_serve(service, address, port, **kwargs) as server:
                if not bound.done():
                    bound.set_result(server.sockets[0].getsockname()[1])
                yield server

        with patch.object(voice, "serve", capture), patch("builtins.print"):
            self.runner = asyncio.create_task(voice.run_service(self.profiles, 0, 18888, True))
            self.addAsyncCleanup(self.stop_runner)
            self.port = await asyncio.wait_for(bound, timeout=10)

    async def asyncTearDown(self):
        await self.stop_runner()

    async def stop_runner(self):
        if self.runner is None:
            return
        runner, self.runner = self.runner, None
        runner.cancel()
        with suppress(asyncio.CancelledError):
            await runner

    def open_socket(self, path="/convert", origin="http://127.0.0.1:18888", protocol=None):
        return connect("ws://127.0.0.1:" + str(self.port) + path,
                       origin=origin, subprotocols=[protocol or voice.PROTOCOL],
                       compression=None, proxy=None, open_timeout=2, close_timeout=1)

    async def hello(self, ws, voice_id=ROLE, check=False):
        await ws.send(json.dumps({"voiceId": voice_id, "checkOnly": check}))
        return json.loads(await asyncio.wait_for(ws.recv(), 2))

    async def assert_stopped(self, ws):
        with self.assertRaises(ConnectionClosed):
            await asyncio.wait_for(ws.recv(), 2)

    @unittest.skipUnless(voice.MODEL.is_file(), "No local LLVC model installed")
    async def test_real_converter_roundtrip_matches_fresh_model_not_microphone_data(self):
        # Use the same graph for a direct reference and an independent socket state.
        self.profiles[MALE] = reference()[MALE]
        expected = voice.Stream(*self.profiles[MALE])
        async with self.open_socket() as ws:
            ready = await self.hello(ws, MALE)
            self.assertEqual(ready["blockSize"], expected.n)
            for seq in range(1, 4):
                pcm = tone(expected.n, hz=170 + seq)
                await ws.send(packet(pcm, seq))
                reply = await asyncio.wait_for(ws.recv(), 2)
                self.assertEqual(struct.unpack_from("<I", reply)[0], seq)
                converted = np.frombuffer(reply, dtype="<f4", offset=4)
                self.assertFalse(np.array_equal(pcm, converted))
                np.testing.assert_allclose(converted, expected.convert(pcm), atol=1e-6)

    async def get_health(self, host="127.0.0.1", origin=""):
        reader, writer = await asyncio.open_connection("127.0.0.1", self.port)
        try:
            body = f"GET /health HTTP/1.1\r\nHost: {host}:{self.port}\r\nConnection: close\r\n"
            if origin:
                body += f"Origin: {origin}\r\n"
            writer.write((body + "\r\n").encode("ascii"))
            await writer.drain()
            response = await asyncio.wait_for(reader.read(), 2)
            headers, content = response.split(b"\r\n\r\n", 1)
            return headers.decode("ascii").lower(), content
        finally:
            writer.close()
            await writer.wait_closed()

    async def test_health_plain_loopback_get_does_not_take_session_or_process_sound(self):
        for hostname in ["127.0.0.1", "localhost"]:
            headers, data = await self.get_health(hostname)
            self.assertIn("200 ok", headers)
            self.assertIn("application/json", headers)
            self.assertNotIn("access-control-allow-origin", headers)
            reply = json.loads(data)
            self.assertEqual(reply["id"], "onigiri-llvc")
            self.assertTrue(reply["ready"])
            self.assertEqual(reply["profiles"], [ROLE, MALE])
            self.assertEqual(reply["sampleRate"], SAMPLE_RATE)
            self.assertEqual(reply["blockSize"], 832)
            self.assertEqual(reply["blockMs"], 52)
            self.assertTrue(reply["reference"])
        async with self.open_socket() as ws:
            self.assertTrue((await self.hello(ws))["ready"])
            self.assertIn("200 ok", (await self.get_health())[0])
        self.assertEqual(self.graph.calls, 0)
        self.assertIn("403", (await self.get_health("example.invalid"))[0])
        self.assertIn("403", (await self.get_health(origin="https://example.invalid"))[0])
        with self.assertRaises(ValueError):
            await voice.run_service({}, 0, 18888, True)

    async def test_origin_protocol_route_and_hello_validation(self):
        for kwargs in [{"origin": None}, {"origin": "http://localhost:18887"},
                       {"origin": "https://example.invalid"}, {"protocol": "wrong"}]:
            with self.subTest(kwargs=kwargs), self.assertRaises(InvalidHandshake):
                async with self.open_socket(**kwargs):
                    pass
        async with self.open_socket(path="/wrong") as ws:
            await self.assert_stopped(ws)
        async with self.open_socket() as ws:
            await ws.send("not-json")
            await self.assert_stopped(ws)
        async with self.open_socket() as ws:
            self.assertFalse((await self.hello(ws, "unknown"))["ready"])
        self.assertEqual(self.graph.calls, 0)

    async def test_check_does_not_consume_pcm_or_hold_conversion_lock(self):
        async with self.open_socket(origin="http://localhost:18888") as check:
            self.assertTrue((await self.hello(check, check=True))["ready"])
            await check.send(packet(tone(832)))
            await asyncio.wait_for(await check.ping(), 2)
            async with self.open_socket(origin="http://[::1]:18888") as live:
                self.assertTrue((await self.hello(live))["ready"])
                async with self.open_socket() as duplicate:
                    self.assertFalse((await self.hello(duplicate, MALE))["ready"])
            with self.assertRaises(asyncio.TimeoutError):
                await asyncio.wait_for(check.recv(), 0.2)
            self.assertEqual(self.graph.calls, 0)

    async def test_invalid_packets_never_reach_output_and_release_the_session(self):
        for bad in [packet(tone(832), 2), b"short", "text", packet(np.full(832, np.nan))]:
            async with self.open_socket() as ws:
                self.assertTrue((await self.hello(ws))["ready"])
                await ws.send(bad)
                await self.assert_stopped(ws)
        self.assertEqual(self.graph.calls, 0)

    async def test_no_audio_on_inference_error_then_a_clean_restart(self):
        for mode in ("raw", "context", "exception", "non-finite"):
            self.graph.mode = mode
            async with self.open_socket() as ws:
                self.assertTrue((await self.hello(ws))["ready"])
                await ws.send(packet(tone(832)))
                await self.assert_stopped(ws)
        self.graph.mode = "working"
        first = None
        for _ in range(2):
            async with self.open_socket() as ws:
                ready = await self.hello(ws)
                self.assertEqual((ready["sampleRate"], ready["blockSize"]), (16000,832))
                raw = packet(tone(832))
                await ws.send(raw)
                data = await asyncio.wait_for(ws.recv(), 2)
                self.assertEqual(len(data), len(raw))
                self.assertEqual(data[:4], raw[:4])
                self.assertNotEqual(data, raw)
                if first is None:
                    first = data
                self.assertEqual(first, data)
                await ws.send(raw)  # same sequence again must fail closed
                await self.assert_stopped(ws)


def read_mono(path):
    signal, sr = sf.read(path, dtype="float32", always_2d=True)
    signal = signal.mean(axis=1)
    if sr != SAMPLE_RATE:
        # Match the project's offline rendering path for apples-to-apples measurements.
        signal = np.interp(np.arange(0, signal.size, sr / SAMPLE_RATE),
                           np.arange(signal.size), signal).astype(np.float32)
    return signal


def describe(signal):
    """Indicative statistics, not gender or perceived-identity classifiers."""
    signal = signal.astype(np.float64)
    rms = float(np.sqrt(np.mean(signal**2)))
    window = np.hanning(800)
    pitches, centroids = [], []
    frequencies = np.fft.rfftfreq(800, 1/SAMPLE_RATE)
    for start in range(0, len(signal)-800, 240):
        frame = signal[start:start+800]
        frame = frame - frame.mean()
        if np.sqrt(np.mean(frame**2)) < max(0.0025, rms/6):
            continue
        spectrum = np.abs(np.fft.rfft(frame * window))
        centroids.append(float(np.dot(spectrum, frequencies) / max(1e-10, spectrum.sum())))
        # Estimate F0 by the first strong local autocorrelation peak (75–420 Hz).
        ac = np.correlate(frame, frame, "full")[799:]
        energies = np.concatenate(([0.], np.cumsum(frame**2)))
        lags = np.arange(37,216)
        norm = np.sqrt(energies[800-lags] * (energies[-1]-energies[lags]))
        score = ac[lags] / np.maximum(1e-12, norm)
        peaks = np.flatnonzero((score[1:-1] > score[:-2]) & (score[1:-1] >= score[2:])) + 1
        if len(peaks):
            matches = peaks[score[peaks] >= max(.55, .88 * score[peaks].max())]
            if len(matches):
                pitches.append(SAMPLE_RATE / lags[matches[0]])
    return {
        "rms_dBFS": round(20 * np.log10(max(rms, 1e-12)), 2),
        "peak_dBFS": round(float(20*np.log10(max(np.max(np.abs(signal)), 1e-12))), 2),
        "median_f0_hz": round(float(np.median(pitches)), 1) if pitches else None,
        "median_spectral_centroid_hz": round(float(np.median(centroids)), 1) if centroids else None,
        "voiced_windows": len(pitches)
    }


def encode_audio(signal, gain_db):
    data = io.BytesIO()
    sf.write(data, signal * 10**(gain_db/20), SAMPLE_RATE, format="WAV", subtype="PCM_16")
    return "data:audio/wav;base64," + base64.b64encode(data.getvalue()).decode("ascii")


def embed(signal, gain_db):
    return '<audio controls preload="none" src="' + encode_audio(signal, gain_db) + '"></audio>'


def blind_page(cards):
    data = json.dumps(cards, ensure_ascii=False).replace("<", "\\u003c")
    html = """<!doctype html><html lang="zh-HK"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; media-src data:">
<title>飯糰 · 粵語變聲盲聽</title>
<style>
*{box-sizing:border-box}body{background:#f7f3eb;color:#173c36;margin:0;font:16px/1.6 "Microsoft JhengHei",sans-serif}
main{max-width:840px;padding:25px;margin:auto}h1{font-size:29px}h2{margin:0;font-size:20px}
label,nav,header{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
article,section{background:#fff;padding:20px;border-radius:18px;margin-bottom:14px}section{flex:1 1 270px}
audio{display:block;width:100%;margin:12px 0}#pair{display:flex;gap:14px;flex-wrap:wrap}button,select{font:inherit;
color:#fff;background:#155f57;padding:9px 14px;border-radius:12px;cursor:pointer;border:0}label{margin:12px 0}
select{background:#f5eee0;color:#143937}button:disabled,select:disabled{opacity:.5;cursor:default}
progress{width:100%;accent-color:#b94631}#save{background:#ab422b}small{color:#575748}#results{white-space:pre-line}
</style><main><header><h1>飯糰 · 粵語變聲盲聽</h1><strong id="count"></strong></header>
<p>先聽預製角色聲線，再聽同一句經兩套設定變聲嘅 A 同 B。每組次序隨機，聽完三段後逐項評 1 至 5 分，5 分最好。完成所有組別後揭曉。</p>
<small>全部用公開合成稿。本頁按 RMS 校準每組試聽音量。真人、咪高峰同場地效果仍需另測。</small>
<progress max="6" value="0"></progress><article id="reference"></article><div id="pair"></div>
<nav><button id="prev">上一組</button><button id="next">下一組</button>
<button id="save" disabled>揭曉並下載評分</button></nav><p id="results"></p></main>
<script>
const cards=DATA_PLACEHOLDER
const $=id=>document.getElementById(id)
const factors=["粵語咬字清晰","自然流暢","接近預製聲線"]
let current=0
for(let i=cards.length-1;i>0;i--){
 const j=Math.floor(Math.random()*(i+1))
 const prev=cards[i]
 cards[i]=cards[j]
 cards[j]=prev
}
for(const card of cards){
 if(Math.random()<0.5)card.variants.reverse()
 for(const variant of card.variants)variant.ratings={}
}
function heard(card){return card.reference.seen&&card.variants.every(v=>v.seen)}
function update(){
 const n=cards.filter(c=>heard(c)&&c.variants.every(v=>factors.every(f=>v.ratings[f]))).length
 document.querySelector('progress').value=n
 $('count').textContent='第 '+(current+1)+' 組　完成 '+n+' / 6'
 for(const s of document.querySelectorAll('select'))s.disabled=!heard(cards[current])
 $('save').disabled=n!==cards.length
}
function track(parent,record,label){
 const title=document.createElement("h2")
 const played=()=>{title.textContent=label+(record.seen?'　✓':'')}
 played()
 const el=document.createElement("audio")
 el.controls=true
 el.preload="metadata"
 el.src=record.audio
 el.onplay=()=>{for(const a of document.querySelectorAll('audio'))if(a!==el)a.pause()}
 el.onended=()=>{record.seen=true;played();update()}
 parent.append(title,el)
}
function draw(){
 for(const a of document.querySelectorAll('audio'))a.pause()
 const card=cards[current]
 $('reference').replaceChildren()
 $('pair').replaceChildren()
 $('prev').disabled=!current
 $('next').disabled=current===cards.length-1
 track($('reference'),card.reference,card.label+' · 預製參考')
 card.variants.forEach((v,i)=>{
  const box=document.createElement('section')
  track(box,v,'變聲 '+('AB'[i]))
  for(const factor of factors){
   const label=document.createElement('label')
   label.textContent=factor
   const select=document.createElement('select')
   select.append(new Option("評分",""))
   for(let j=1;j<=5;j++)select.append(new Option(j+" 分",j))
   select.value=v.ratings[factor]||""
   select.onchange=()=>{v.ratings[factor]=Number(select.value);update()}
   label.append(select)
   box.append(label)
  }
  $('pair').append(box)
 })
 update()
}
$('prev').onclick=()=>{current--;draw()}
$('next').onclick=()=>{current++;draw()}
$('save').onclick=()=>{
 const scores=cards.map(c=>({label:c.label,versions:c.variants.map((v,i)=>({
  slot:'AB'[i],version:v.version,sha256:v.sha256,ratings:v.ratings
 }))}))
 $('results').textContent=scores.map(c=>c.label+'　'+c.versions.map(v=>v.slot+' '+v.version+
 '（'+factors.map(f=>v.ratings[f]).join(' / ')+'）').join('　')).join('\\n')
 const link=document.createElement('a')
 link.download='vc-ratings.json'
 link.href=URL.createObjectURL(new Blob([JSON.stringify(scores,null,2)],{type:'application/json'}))
 link.click()
 setTimeout(()=>URL.revokeObjectURL(link.href),3000)
}
draw()
</script></html>"""
    return html.replace("DATA_PLACEHOLDER", data)


def audition(base, out, previous=None):
    voices = {ROLE:"女聲", MALE:"男聲"}
    cues = {"soundboard_countdown":"倒數", "soundboard_congrats":"祝賀", "soundboard_bonus_hype":"加碼"}
    reports = json.loads((base / "metrics.json").read_text(encoding="utf-8"))
    sources = {(m["voiceId"], m["cue"]): m["trial"]["sha256"] for m in reports}
    if len(sources) != 6 or set(sources) != {(v,k) for v in voices for k in cues}:
        raise ValueError("Expected only the six public pilot pairs")
    profiles = voice.load_profiles(None)
    out.mkdir(parents=True, exist_ok=False)
    cards, rows = [], []
    prior = {(r["voiceId"], r["cue"]): r for r in json.loads((previous / "metrics.json").read_text(encoding="utf-8"))} if previous else {}
    for (role, key), sha in sources.items():
        if not re.fullmatch("[0-9a-f]{64}", sha):
            raise ValueError("Expected SHA-256 content hash")
        resolved = [p for p in (base / "takes").glob("*.wav")
                    if not p.is_symlink() and hashlib.sha256(p.read_bytes()).hexdigest() == sha]
        if len(resolved) != 1:
            raise ValueError("Pilot trial changed or missing")
        source = resolved[0]
        destination = out / (role + "-" + key + ".wav")
        timing = voice.render(profiles[role], source, destination)
        x, y = read_mono(source), read_mono(destination)
        if not np.all(np.isfinite(y)) or len(y) < len(x) or np.array_equal(x, y[:len(x)]):
            raise ValueError("Invalid conversion")
        dry, wet = describe(x), describe(y)
        row = {"voiceId":role, "cue":key, "input":dry, "converted":wet,
               "timings":timing, "inputSha256":sha, "pitch_ratio":profiles[role][1]}
        row["outputSha256"] = hashlib.sha256(destination.read_bytes()).hexdigest()
        post = voice.Stream(*profiles[role])
        row["postFilterHistoryMs"] = 1000*(post.pitch.delay + post.timbre.hop)/SAMPLE_RATE
        rows.append(row)
        print(role, key, dry["median_f0_hz"], wet["median_f0_hz"],
              dry["rms_dBFS"], wet["rms_dBFS"], timing, flush=True)
        # Keep rendered WAVs untouched. Only attenuate the louder HTML preview.
        level = min(dry["rms_dBFS"], wet["rms_dBFS"])
        if previous:
            before = previous / destination.name
            match = prior[(role,key)]
            if match["inputSha256"] != sha or before.is_symlink():
                raise ValueError("Prior trial source differs")
            old = read_mono(before)
            if len(old) != len(y):
                raise ValueError("Converted durations differ")
            prior_stats = describe(old)
            row["before"] = prior_stats
            row["priorSha256"] = hashlib.sha256(before.read_bytes()).hexdigest()
            if match.get("outputSha256", row["priorSha256"]) != row["priorSha256"]:
                raise ValueError("Previous recording changed")
            level = min(level, prior_stats["rms_dBFS"])

            def media(signal, stats):
                gain = level - stats["rms_dBFS"]
                return {"audio": encode_audio(signal, gain)}

            cards.append({
                "label": voices[role] + "・" + cues[key], "reference": media(x,dry),
                "variants": [
                    {**media(old,prior_stats), "version":"舊版", "sha256": row["priorSha256"]},
                    {**media(y,wet), "version":"調校版", "sha256": row["outputSha256"]}
                ]})
            continue
        cards.append('<article><h2>' + voices[role] + "　" + cues[key] + '</h2><div><section>預製語音' +
                     embed(x, level-dry["rms_dBFS"]) + '</section><section>經 LLVC 轉換' +
                     embed(y, level-wet["rms_dBFS"]) + '</section></div></article>')
    (out / "metrics.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    if previous:
        (out / "review.html").write_text(blind_page(cards), encoding="utf-8")
        return
    html = """<!doctype html><html lang="zh-HK"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>飯糰變聲對照</title>
<style>body{font:17px/1.6 "Microsoft JhengHei",sans-serif;background:#f6f3e9;color:#173f38}
main{max-width:760px;padding:20px;margin:auto}article{padding:18px 24px;margin:18px 0;border-radius:20px;
background:white}h2{margin:0 0 12px;font-size:20px}div{display:flex;gap:20px;flex-wrap:wrap}
section{flex:1 1 270px}audio{display:block;width:100%;margin-top:8px}</style><main>
<h1>飯糰變聲對照</h1><p>用六段公開預製語音作輸入，經同一個 LLVC 參考模型及不同音高設定轉換。
每對試聽按 RMS 校準音量。請留意咬字、氣聲、尾音及聲線一致性。現場咪高峰效果仍需另行驗收。</p>"""
    html += "".join(cards)
    html += """</main><script>document.addEventListener('play',e=>{for(const a of document.querySelectorAll('audio'))
if(a!==e.target)a.pause()},true)</script></html>"""
    (out / "review.html").write_text(html, encoding="utf-8")


if __name__ == "__main__":
    if "--audition" in sys.argv:
        parser = argparse.ArgumentParser()
        parser.add_argument("--audition", type=Path, required=True)
        parser.add_argument("--out", type=Path, required=True)
        parser.add_argument("--compare", type=Path)
        args = parser.parse_args()
        audition(args.audition, args.out, args.compare)
    else:
        unittest.main()
