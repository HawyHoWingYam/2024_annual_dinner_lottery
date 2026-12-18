"""Tests use generated sine waves and never require a voice model or a microphone."""
import copy
import io
import json
from pathlib import Path
import subprocess
import sys
from contextlib import ExitStack, nullcontext
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import Mock, patch

try:
    import numpy as np
except ImportError:
    np = None

if __package__:
    from . import meanvc_compare as mc
else:
    import meanvc_compare as mc


def rows():
    result = {}
    for key, sha in mc.h.PINS.items():
        voice, scene = key
        base, origin = mc.ANCHORS[voice]
        result[key] = dict(sourceSha256=origin if base == scene else "d"*64,
                           anchorSha256=None if scene == base else origin, sha256=sha)
    return result


class Compare(unittest.TestCase):
    def test_local_paths(self):
        with self.assertRaisesRegex(ValueError, "UNC"):
            mc.local_physical(Path(r"\\host\share\test"))
        path = mc.h.ART / "voice-match-test"
        with patch.object(type(path), "drive", "Z:"), patch.object(mc, "_drive_type", return_value=4) as drive:
            with self.assertRaisesRegex(ValueError, "DRIVE_REMOTE"):
                mc.local_physical(path)
            drive.assert_called_once_with("Z:\\")
        for attr in ("is_junction", "is_symlink"):
            with patch.object(Path, attr, lambda part: part == path.parent, create=True):
                with self.assertRaisesRegex(ValueError, "junctions"):
                    mc.destination(path)

    def test_config_and_limits(self):
        cpu = mc.meanvc_config(8)
        self.assertEqual((cpu["encoderProvider"], cpu["encoderThreads"], cpu["hybrid"]), ("cpu", 8, False))
        for count, expected in ((None, 4), (2, 2), (16, 4)):
            with patch.object(mc.os, "cpu_count", return_value=count):
                cfg = mc.meanvc_config(3, "cuda")
                self.assertTrue(cfg["hybrid"])
                self.assertEqual(cfg["encoderProvider"], "cpu")
                self.assertEqual(cfg["encoderThreads"], expected)
        gpu = mc.meanvc_config(3, "cuda", "cuda", 6)
        self.assertFalse(gpu["hybrid"])
        self.assertEqual(gpu["encoderThreads"], 6)
        for invalid in (True, 0, 9, 1.5, "2"):
            with self.assertRaises(ValueError):
                mc.meanvc_config(invalid)
            with self.assertRaises(ValueError):
                mc.meanvc_config(1, encoder_threads=invalid)
        for field in ("provider", "encoder_provider"):
            with self.assertRaises(ValueError):
                mc.meanvc_config(1, **{field: "gpu"})
        for steps in (True, 0, 4, 1.0):
            with self.assertRaises(ValueError):
                mc.worker(2, steps)

    def test_model_signatures_and_provider_verification(self):
        cfg = mc.meanvc_config(3, "cuda", "cpu", 4)
        active = {key: [ep] for key, ep in cfg["expectedProviders"].items()}

        class New:
            def __init__(self, folder, threads, provider, encoder_provider, encoder_threads):
                self.args = (folder, threads, provider, encoder_provider, encoder_threads)
                self.active_providers = active

        class Old:
            def __init__(self, folder, threads, provider):
                self.active_providers = dict.fromkeys(active, ["CPUExecutionProvider"])

        vc = SimpleNamespace(Models=New, ENCODER="enc", FLOW="flow", SYNTH="synth")
        models = mc._load_meanvc_models(vc, "dir", cfg)
        self.assertEqual(models.args, ("dir", 3, "cuda", "cpu", 4))
        vc.Models = Old
        self.assertIsInstance(mc._load_meanvc_models(vc, "dir", mc.meanvc_config(3)), Old)
        calls = []

        def session(folder, name, threads, provider):
            calls.append((name, threads, provider))
            return SimpleNamespace(get_providers=lambda: [provider.upper()+"ExecutionProvider"])

        vc.session = session
        models = mc._load_meanvc_models(vc, "dir", cfg)
        self.assertEqual(models.active_providers, active)
        self.assertEqual(calls, [("enc", 4, "cpu"), ("flow", 3, "cuda"), ("synth", 3, "cuda")])
        vc.Models = New
        active["flow"].insert(0, "CPUExecutionProvider")
        with self.assertRaisesRegex(ValueError, "flow"):
            mc._load_meanvc_models(vc, "dir", cfg)

    def test_timeout_and_json_command(self):
        for invalid in (True, 0, -1, "1", 86401, 2.0):
            with self.assertRaisesRegex(ValueError, "Timeout"):
                mc.compare({}, 3, 1, timeout=invalid)
            with self.assertRaisesRegex(ValueError, "Timeout"):
                mc.build(None, 3, 1, timeout=invalid)
        with patch.object(mc.h, "np", Mock(), create=True), \
                patch.object(mc.subprocess, "run", side_effect=subprocess.TimeoutExpired("worker", 9)) as run:
            with self.assertRaises(subprocess.TimeoutExpired):
                mc.compare({}, 3, 2, provider="cuda", encoder_threads=4, timeout=9)
            self.assertEqual(run.call_args.kwargs["timeout"], 9)
            cmd = run.call_args.args[0]
            self.assertIn("sys.argv[1]", cmd[-2])
            self.assertEqual(json.loads(cmd[-1]), dict(threads=3, steps=2, provider="cuda",
                                                       encoder_provider="cpu", encoder_threads=4))
            run.side_effect = None
            run.return_value.stdout = b""
            with self.assertRaisesRegex(ValueError, "Empty"):
                mc.compare({}, 3, 2)
            self.assertEqual(run.call_args.kwargs["timeout"], 600)

    def test_staging_success_failure_and_race(self):
        meta = dict(manifest="pin", anchors={}, timings={})
        with tempfile.TemporaryDirectory() as folder, \
                patch.multiple(mc.h, ART=Path(folder).resolve(), sources=Mock(return_value=({}, {}, "pin")),
                               audio_tools=Mock(), prepare=Mock(return_value={})), \
                patch.object(mc, "anchors", return_value={}), \
                patch.object(mc, "compare", return_value=(meta, {})), \
                patch.object(mc, "matched", return_value=({}, {"sample": b"WAV"}, -23)):
            root = mc.h.ART
            out = root / "voice-match-test"
            with patch.object(mc.os, "fsync", side_effect=[None, OSError]), self.assertRaises(OSError):
                mc.build(out, 3, 1)
            self.assertEqual(list(root.iterdir()), [])
            mc.build(out, 3, 1)
            self.assertEqual((out/"audio/sample.wav").read_bytes(), b"WAV")
            self.assertEqual(json.loads((out/"metrics.json").read_bytes())["targetLufs"], -23)
            self.assertTrue((out/"metrics.json").read_bytes().endswith(b"\n"))
            self.assertIn("V0FW", (out/"index.html").read_text(encoding="utf-8"))
            self.assertEqual(list(root.iterdir()), [out])
            race = root / "voice-match-race"
            write = mc._write_synced

            def concurrent(path, data):
                write(path, data)
                if path.name == "index.html":
                    race.mkdir()
                    (race/"original").write_bytes(b"keep")

            with patch.object(mc, "_write_synced", concurrent), self.assertRaises(FileExistsError):
                mc.build(race, 3, 1)
            self.assertEqual((race/"original").read_bytes(), b"keep")
            self.assertCountEqual(root.iterdir(), [out, race])

    def test_compare_checks_worker_metadata(self):
        cfg = mc.meanvc_config(3, "cuda", "cpu", 4)
        active = {role: [ep] for role, ep in cfg.pop("expectedProviders").items()}
        waves = {key: b"audio" for key, *_ in mc.order()}
        meta = dict(**cfg, activeProviders=active, timings=dict.fromkeys(waves))
        numpy = Mock()
        store = dict(waves, metadata=json.dumps(meta))
        numpy.load.side_effect = lambda *a, **kw: nullcontext(store)
        with patch.object(mc.h, "np", numpy, create=True), \
                patch.object(mc.subprocess, "run", return_value=SimpleNamespace(stdout=b"npz")):
            def compare():
                return mc.compare({}, 3, 1, provider="cuda", encoder_threads=4)
            self.assertEqual(compare(), (meta, waves))
            for key, value in dict(provider="cpu", encoderProvider="cuda", hybrid=False, encoderThreads=3).items():
                store["metadata"] = json.dumps({**meta, key: value})
                with self.assertRaisesRegex(ValueError, key):
                    compare()
            active["synth"] = ["CPUExecutionProvider", "CUDAExecutionProvider"]
            store["metadata"] = json.dumps(meta)
            with self.assertRaisesRegex(ValueError, "synth"):
                compare()

    @unittest.skipIf(np is None, "requires numpy")
    def test_stage_timers_exclude_tail_and_restore_methods(self):
        class Voice:
            n = 640
            elapsed = 0

            def _features(self, x):
                self.elapsed += 1 if x.any() else 100
                return x

            def _mel(self, x):
                self.elapsed += 2
                return x

            def _wave(self, x):
                self.elapsed += 3
                return 2*x

            def convert(self, x):
                return self._wave(self._mel(self._features(x)))

        voice = Voice()
        clock = lambda: voice.elapsed / 1000
        _, timing = mc.render(voice, np.ones(700), np, clock)
        self.assertEqual(timing["frames"], 2)
        self.assertEqual(timing["stageMs"], {
            name: dict(meanMs=ms, p95Ms=ms, maxMs=ms)
            for name, ms in (("encoder", 1), ("flow", 2), ("vocoder", 3))})
        self.assertEqual(set(vars(voice)), {"elapsed"})
        broken = Mock(side_effect=RuntimeError)
        voice._wave = broken
        with self.assertRaises(RuntimeError):
            mc.render(voice, np.ones(640), np, clock)
        self.assertIs(voice._wave, broken)
        self.assertNotIn("_mel", vars(voice))

    @unittest.skipIf(np is None, "requires numpy")
    def test_hybrid_worker_round_trip(self):
        cfg = mc.meanvc_config(3, "cuda", "cpu", 4)
        active = {role: [ep] for role, ep in cfg["expectedProviders"].items()}

        class Models:
            def __init__(self, folder, threads, provider, encoder_provider, encoder_threads):
                self.active_providers = active

        class Stream:
            n = 640
            def __init__(self, *args):
                pass
            def convert(self, x):
                return x * 2

        class Voice(Stream):
            pass

        vc = SimpleNamespace(Models=Models, Voice=Voice, ROLES=mc.h.ROLES, RATE=mc.h.RATE,
                             DEFAULT=mc.h.ART/"mock-model", REVISION="rev", SPEAKER="s",
                             PINS={"s": (1, "sha")}, session=Mock(),
                             encode_reference=lambda *args: np.ones(2),
                             query_gpu_used_mb=Mock(side_effect=[100, 220]),
                             query_vram_mb=Mock(return_value=120))
        live = SimpleNamespace(Stream=Stream, RATE=mc.h.RATE, REFERENCE_BLOCK=mc.h.BLOCK,
                               REFERENCE_MODEL=mc.h.ART/"mock-llvc", REFERENCE_SHA="sha",
                               PITCH=dict.fromkeys(mc.h.ROLES, 1), load_session=Mock())
        modules = dict(live_voice=live, meanvc_engine=vc, llvc_state=SimpleNamespace(STATE_SHA="state"))
        signals = {key: np.ones(640, np.float32) for key in mc.h.inputs_names()}
        packet, result = io.BytesIO(), io.BytesIO()
        np.savez(packet, **signals)
        packet.seek(0)
        source = {key: dict(row, durationMs=40) for key, row in rows().items()}

        def render(stream, signal, numpy):
            timing = mc.budget([50 if isinstance(stream, Voice) else 90], 40)
            if isinstance(stream, Voice):
                timing["stageMs"] = {role: dict(meanMs=ms) for role, ms in
                                     (("encoder", 10), ("flow", 25), ("vocoder", 15))}
            return stream.convert(signal), timing

        with ExitStack() as stack:
            if mc.__package__:
                stack.enter_context(patch.multiple(sys.modules[mc.__package__], create=True, **modules))
            else:
                stack.enter_context(patch.dict(sys.modules, modules))
            stack.enter_context(patch.multiple(sys, stdin=SimpleNamespace(buffer=packet),
                                               stdout=SimpleNamespace(buffer=result), stderr=io.StringIO()))
            stack.enter_context(patch.multiple(mc.h, sources=Mock(return_value=(source, mc.h.PINS, "pin")),
                                               digest=lambda body: body))
            stack.enter_context(patch.object(mc, "render", render))
            mc.worker(3, 2, provider="cuda", encoder_provider="cpu", encoder_threads=4)
        vc.session.assert_called_once_with(vc.DEFAULT, "s", 1, provider="cpu")
        vc.query_vram_mb.assert_called_once_with(baseline_used_mb=100)
        with patch.object(mc.h, "np", np, create=True), \
                patch.object(mc.subprocess, "run", return_value=SimpleNamespace(stdout=result.getvalue())):
            meta, waves = mc.compare(signals, 3, 2, provider="cuda", encoder_threads=4)
            with self.assertRaisesRegex(ValueError, "provider"):
                mc.compare(signals, 3, 2)
        self.assertEqual(len(waves), 24)
        self.assertIs(meta["hybrid"], True)
        self.assertEqual(meta["activeProviders"], active)
        summary = meta["meanvc"]
        for key, expected in dict(clips=12, maxRtf=1.25, totalMisses=12, maxLagMs=10,
                                  maxP95Ms=50, gpuUsedBeforeMb=100, gpuUsedAfterMb=220,
                                  vramMb=120, activeProviders=active,
                                  stageMeanMs=dict(encoder=10, flow=25, vocoder=15)).items():
            self.assertEqual(summary[key], expected)

    def test_budget_stats(self):
        result = mc.budget([9, 1, 2], 10)
        self.assertEqual((result["meanMs"], result["p50Ms"]), (4, 2))
        for times, block in (([True], 1), ([1], True)):
            with self.assertRaises(ValueError):
                mc.budget(times, block)

    def test_exact_anchors_and_six_performances(self):
        r = rows()
        self.assertEqual(mc.anchors(r), {"female_lively": "female_lively-congrats-whole",
                                         "male_host": "male_host-countdown-whole"})
        for k in r:
            changed = copy.deepcopy(r)
            changed[k]["anchorSha256"] = "a"*64
            with self.assertRaises(ValueError):
                mc.anchors(changed)
        r["female_lively", "congrats"]["sha256"] = "b"*64
        with self.assertRaises(ValueError):
            mc.anchors(r)

    def test_compare_multiple_sources_on_every_line(self):
        runs = list(mc.order())
        self.assertEqual(len(runs), 24)
        self.assertEqual(len({r[0] for r in runs}), 24)
        self.assertEqual({r[1:] for r in runs}, {
            (engine, target, scene, source) for target, scene in mc.h.PINS
            for source in mc.h.ROLES for engine in ("llvc", "meanvc")})

    def test_budget_keeps_a_transient_stall_when_average_passes(self):
        timing = mc.budget([15, 65, 35, 10, 20], 40)
        self.assertEqual(timing["p95Ms"], 65)
        self.assertEqual(timing["misses"], 1)
        self.assertLess(timing["rtf"], 1)
        self.assertEqual((timing["maxLagMs"],timing["finalLagMs"]), (25,0))
        self.assertEqual(mc.budget([70, 60, 50], 40)["finalLagMs"], 60)
        for times in [[], [float("nan")], [float("inf")], [-1.]]:
            with self.assertRaises(ValueError):
                mc.budget(times, 40)

    @unittest.skipIf(np is None, "requires numpy")
    def test_uses_fresh_chunks_flushes_tail_and_counts_speech_only(self):
        data = np.full(1601, .1, dtype=np.float32)
        class Converter:
            n = 640
            def convert(self, x):
                return x * 2
        signal, timing = mc.render(Converter(), data, np, iter(np.arange(80)*.02).__next__)
        self.assertEqual(timing["frames"], 3)
        self.assertEqual(timing["rtf"], .5)
        self.assertEqual(timing["p95Ms"], 20)
        self.assertTrue(np.array_equal(signal[:1601], data*2))
        self.assertEqual(len(signal), 11*640)
        self.assertFalse(signal[1601:].any())
        for bad in [lambda chunk: chunk.copy(), lambda chunk: chunk[1:], lambda chunk: chunk * np.nan]:
            with self.assertRaises(ValueError):
                mc.render(type("Broken", (), dict(n=640, convert=staticmethod(bad)))(), data, np)

    def test_local_page_has_no_external_audio_and_no_html_injected(self):
        text = mc.page(dict(text="</script><b>"), {"clip":b"test"})
        for forbidden in ("</script><b>", "__MATCH_DATA__", "http:", "https:", "fetch(", "getUserMedia", "localStorage"):
            self.assertNotIn(forbidden, text)
        self.assertIn("media-src data:", text)
        self.assertIn("dGVzdA==",text)
        with tempfile.TemporaryDirectory() as directory, patch.object(mc.h,"ART",Path(directory).resolve()):
            p = mc.h.ART/"voice-match-new"
            self.assertEqual(mc.destination(p),p)
            p.mkdir()
            for bad in [p, mc.h.ART/"other",mc.h.ART.parent/"voice-match-new", p/"voice-match-2"]:
                with self.assertRaises(ValueError):
                    mc.destination(bad)

    @unittest.skipIf(np is None, "requires numpy")
    def test_matched_files_use_one_target_and_validate_actual_written_bytes(self):
        mc.h.audio_tools()
        ref = mc.h.inputs_names()
        def tone(i):
            x = np.arange(16000)/16000
            return np.asarray((.15+i*.005)*np.sin(2*np.pi*(190+i)*x), dtype=np.float32)
        dry = {k:tone(i) for i,k in enumerate(ref)}
        wet = {row[0]:tone(i+6) for i,row in enumerate(mc.order())}
        cosines = {k:dict.fromkeys(ref, .5) for k in {**dry, **wet}}
        clips, audio, target = mc.matched(dry, wet, dict(cosines=cosines))
        self.assertEqual(len(clips), 30)
        self.assertLessEqual(target, -23)
        for name, clip in clips.items():
            self.assertEqual(clip["sha256"], mc.h.digest(audio[name]))
            self.assertAlmostEqual(clip["matchedLufs"], target, delta=.1)
            self.assertLessEqual(clip["peakDb"], -1.4)
            self.assertEqual(len(clip["waveform"]), 84)
            self.assertTrue(all(2 <= x <= 98 for x in clip["waveform"]))
            with mc.h.mix.sf.SoundFile(io.BytesIO(audio[name])) as f:
                self.assertEqual((f.channels, f.samplerate, f.subtype), (1, 16000, "PCM_16"))
        with self.assertRaises(ValueError):
            mc.matched(dry, {}, dict(cosines=cosines))


if __name__ == "__main__":
    unittest.main()
