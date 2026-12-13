"""Local-only LLVC checks. No microphone or audio output, one CPU inference thread.

    python -B -m unittest discover -s e2e -p test_live_voice.py
    python -B e2e/test_live_voice.py --audition artifacts/voice-pilot-v1 --out artifacts/vc-demo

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

for name in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "BLIS_NUM_THREADS",
             "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
    os.environ[name] = "1"

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
try:
    import numpy as np
    import soundfile as sf
    from websockets.asyncio.client import connect
    from websockets.exceptions import ConnectionClosed, InvalidHandshake
    from server.scripts import live_voice as voice
except ModuleNotFoundError as missing:
    raise unittest.SkipTest("Use the local requirements-voice.txt environment") from missing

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
    """Small test double on the same block boundary as the reference graph."""

    def __init__(self, mode="working"):
        self.mode = mode
        self.calls = 0

    def get_outputs(self):
        return [SimpleNamespace(shape=[1, 1, 832])]

    def get_inputs(self):
        return [SimpleNamespace(name="pcm", shape=[1, 1, 864]),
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
        with patch.object(voice, "load_session", return_value=SyntheticGraph("empty")):
            with self.assertRaises(ValueError):
                voice.load_profiles(None)

    def test_pitch_summary_on_known_signals(self):
        for hz in [125, 220, 260]:
            self.assertLess(abs(describe(tone(4000, hz=hz))["median_f0_hz"] - hz), 3)
        self.assertIsNone(describe(np.zeros(4000))["median_f0_hz"])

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
        for role in [ROLE, MALE]:
            session, ratio = profiles[role]
            self.assertEqual(session.get_session_options().intra_op_num_threads, 1)
            self.assertEqual(session.get_session_options().inter_op_num_threads, 1)
            stream = voice.Stream(session, ratio)
            silence = np.zeros(stream.n, np.float32)
            baseline = np.concatenate([stream.convert(silence) for _ in range(6)])
            self.assertLess(float(np.sqrt(np.mean(baseline**2))), 0.0005)
            x = tone(stream.n)
            y = np.concatenate([stream.convert(x) for _ in range(5)])
            self.assertTrue(np.isfinite(y).all())
            self.assertGreater(float(np.max(np.abs(y))), 1e-4)
            self.assertLessEqual(float(np.max(np.abs(y))), 0.97001)
            self.assertFalse(np.allclose(y, np.tile(x, 5)))
            next_call = voice.Stream(session, ratio).convert(silence)
            np.testing.assert_allclose(next_call, baseline[:stream.n], atol=1e-6)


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
                bound.set_result(server.sockets[0].getsockname()[1])
                yield server

        with patch.object(voice, "serve", capture), patch("builtins.print"):
            self.runner = asyncio.create_task(voice.run_service(self.profiles, 0, 18888, True))
            self.port = await asyncio.wait_for(bound, timeout=4)

    async def asyncTearDown(self):
        self.runner.cancel()
        with suppress(asyncio.CancelledError):
            await self.runner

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
            with self.assertRaises(asyncio.TimeoutError):
                await asyncio.wait_for(check.recv(), 0.04)
            self.assertEqual(self.graph.calls, 0)
            async with self.open_socket(origin="http://[::1]:18888") as live:
                self.assertTrue((await self.hello(live))["ready"])
                async with self.open_socket() as duplicate:
                    self.assertFalse((await self.hello(duplicate, MALE))["ready"])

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


def embed(signal, gain_db):
    data = io.BytesIO()
    sf.write(data, signal * 10**(gain_db/20), SAMPLE_RATE, format="WAV", subtype="PCM_16")
    return '<audio controls preload="none" src="data:audio/wav;base64,' + (
        base64.b64encode(data.getvalue()).decode("ascii")) + '"></audio>'


def audition(base, out):
    voices = {ROLE:"女聲", MALE:"男聲"}
    cues = {"soundboard_countdown":"倒數", "soundboard_congrats":"祝賀", "soundboard_bonus_hype":"加碼"}
    reports = json.loads((base / "metrics.json").read_text(encoding="utf-8"))
    sources = {(m["voiceId"], m["cue"]): m["trial"]["sha256"] for m in reports}
    if len(sources) != 6 or set(sources) != {(v,k) for v in voices for k in cues}:
        raise ValueError("Expected only the six public pilot pairs")
    profiles = voice.load_profiles(None)
    out.mkdir(parents=True, exist_ok=False)
    cards, rows = [], []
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
        rows.append(row)
        print(role, key, dry["median_f0_hz"], wet["median_f0_hz"],
              dry["rms_dBFS"], wet["rms_dBFS"], timing, flush=True)
        # Keep rendered WAVs untouched. Only attenuate the louder HTML preview.
        level = min(dry["rms_dBFS"], wet["rms_dBFS"])
        cards.append('<article><h2>' + voices[role] + "　" + cues[key] + '</h2><div><section>預製語音' +
                     embed(x, level-dry["rms_dBFS"]) + '</section><section>經 LLVC 轉換' +
                     embed(y, level-wet["rms_dBFS"]) + '</section></div></article>')
    (out / "metrics.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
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
        args = parser.parse_args()
        audition(args.audition, args.out)
    else:
        unittest.main()
