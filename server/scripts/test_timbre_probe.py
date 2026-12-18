"""Probe checks on numbers and synthetic sine tones. No inference, WAV files or devices."""

import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

if __package__:
    from . import timbre_probe as p
else:
    import timbre_probe as p

try:
    import numpy as np
except ModuleNotFoundError as exc:
    if (exc.name or "").split(".", 1)[0] != "numpy":
        raise
    np = None


def _import_live_voice(importer=None):
    try:
        if importer is not None:
            return importer()
        if __package__:
            from . import live_voice as live
        else:
            import live_voice as live
        return live
    except ModuleNotFoundError as exc:
        root = (exc.name or "").split(".", 1)[0]
        if root not in {"numpy", "soundfile", "websockets"}:
            raise
        raise unittest.SkipTest(
            f"Use the local mc-onnx Python for postprocessor imports (missing {root})"
        ) from exc


class Limits(unittest.TestCase):
    def test_local_paths(self):
        with self.assertRaisesRegex(ValueError, "UNC"):
            p.local_physical(Path(r"\\host\share\test"))
        path = p.h.ART / "timbre-probe-test.json"
        with patch.object(type(path), "drive", "Z:"), patch.object(p, "_drive_type", return_value=4) as drive:
            with self.assertRaisesRegex(ValueError, "DRIVE_REMOTE"):
                p.local_physical(path)
            drive.assert_called_once_with("Z:\\")
        for attr in ("is_junction", "is_symlink"):
            with patch.object(Path, attr, lambda part: part == path.parent, create=True):
                with self.assertRaisesRegex(ValueError, "junctions"):
                    p.output_path(path)

    def test_live_voice_skips_only_missing_optional_dependencies(self):
        for name in ("numpy", "soundfile", "websockets.client"):
            with self.subTest(name=name), self.assertRaisesRegex(unittest.SkipTest, name.split(".")[0]):
                _import_live_voice(Mock(side_effect=ModuleNotFoundError(name=name)))
        for error in (ModuleNotFoundError(name="live_voice"), ImportError("broken import")):
            with self.subTest(error=error), self.assertRaises(type(error)) as caught:
                _import_live_voice(Mock(side_effect=error))
            self.assertIs(caught.exception, error)

    def test_fixed_input_sets_and_wrong_holdout(self):
        self.assertEqual(p.inputs(False), list(p.h.PINS))
        self.assertEqual(len(set(p.inputs(True))), 10)
        self.assertTrue(all(len(sha) == 64 and 2000 <= ms <= 10000 for sha, ms in p.EXTRA.values()))
        with patch.object(p.h, "sources", return_value=({}, {}, "digest")), \
                patch.object(p.h, "bounded", return_value=b"wrong take") as load:
            p.sources(False)
            load.assert_not_called()
            with self.assertRaisesRegex(ValueError, "保留組"):
                p.sources(True)
            self.assertEqual(load.call_count, 1)

    def test_timeout_and_empty_records(self):
        with self.assertRaises(ValueError):
            p.join(np, [])
        for bad in (0, -1, True, "1", 1.5, 86401):
            with self.assertRaisesRegex(ValueError, "Timeout"):
                p.build(None, timeout=bad)
        with tempfile.TemporaryDirectory() as folder, \
                patch.multiple(p.h, ART=Path(folder).resolve(), stage_settings=Mock(return_value={}),
                               prepare=Mock(return_value={}), audio_tools=Mock()), \
                patch.object(p.h, "np", Mock(), create=True), \
                patch.object(p, "sources", return_value=({}, {}, "manifest")), \
                patch.object(p.subprocess, "run", side_effect=subprocess.TimeoutExpired("probe", 7)) as run:
            out = p.h.ART / "timbre-probe-new.json"
            with self.assertRaises(subprocess.TimeoutExpired):
                p.build(out, timeout=7)
            self.assertEqual(run.call_args.kwargs["timeout"], 7)
            self.assertFalse(out.exists())
            run.side_effect = None
            run.return_value.stdout = json.dumps(dict(clips=[], groups=[{}]*4))
            p.build(out)
            self.assertEqual(run.call_args.kwargs["timeout"], 180)
            self.assertTrue(json.loads(out.read_bytes())["synthetic"])
            self.assertTrue(out.read_bytes().endswith(b"\n"))
            self.assertEqual(list(out.parent.iterdir()), [out])

    def test_atomic_failure_and_destination_race(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)/"report.json"
            with patch.object(p.os, "fsync", side_effect=OSError), self.assertRaises(OSError):
                p._atomic_write_new(out, b"data")
            self.assertEqual(list(out.parent.iterdir()), [])
            out.write_bytes(b"original")
            with self.assertRaises(FileExistsError):
                p._atomic_write_new(out, b"replacement")
            with patch.object(p.os, "link", side_effect=OSError):
                with self.assertRaises(FileExistsError):
                    p._atomic_write_new(out, b"replacement")
                self.assertEqual(out.read_bytes(), b"original")
                out.unlink()
                p._atomic_write_new(out, b"fallback")
            self.assertEqual(out.read_bytes(), b"fallback")
            self.assertEqual(list(out.parent.iterdir()), [out])

    def test_json_only_and_no_overwrite(self):
        for path in (Path("probe.json"), p.h.ART/"timbre-probe-01.wav", p.h.ART/"nested/timbre-probe-a.json"):
            with self.assertRaises(ValueError):
                p.output_path(path)
        with patch.object(p.h, "physical"), patch.object(Path, "exists", return_value=True):
            with self.assertRaisesRegex(ValueError, "已存在"):
                p.output_path(p.h.ART/"timbre-probe-01.json")

    def test_no_measurements_not_treated_as_zero(self):
        self.assertIsNone(p.pct(0, 0))
        self.assertEqual(p.pct(0, 23), 0.)


@unittest.skipIf(np is None, "Use the local mc-onnx Python with NumPy")
class Analysis(unittest.TestCase):
    @staticmethod
    def sample(actual, fixed=None, neural=None, power=None, levels=None):
        n = len(actual)
        power = np.asarray(power) if power is not None else np.full(n, .5)
        weight = np.clip((np.sqrt(power) - .25)/.35, 0, 1)
        return p.measures(np, power, weight,
                          np.asarray(levels) if levels is not None else np.full(n, .05),
                          np.asarray(neural) if neural is not None else np.full(n, 170.),
                          np.asarray(actual), np.asarray(fixed) if fixed is not None else np.full(n, 100.))

    def test_voiced_unvoiced_quiet_and_exact_power_threshold(self):
        record = self.sample([100]*6, neural=[160,160,160,0,0,150],
                             power=[.0625,.08,.36,.12,.6,.72], levels=[.1]*5+[.001])
        stats = p.describe(np, *record)["energy"]
        for kind, counts in (("voiced", (3,2,1)), ("activeUnvoiced", (2,2,1)), ("quiet", (1,1,1))):
            self.assertEqual(tuple(stats[kind][key] for key in ("frames","triggered","full")), counts)
        self.assertEqual(stats["voiced"]["fullPct"], 33.333)
        self.assertEqual(stats["voiced"]["highPowerPct"]["max"], 36.)

    def test_jumps_separate_neural_movement_control_and_missing_estimates(self):
        actual = [100,100,200,200,200]
        fixed = [100]*5
        def near(*args, **kwargs):
            return p.describe(np, *self.sample(*args, **kwargs))["jumps"]["nearTrigger"]
        case = near(actual)
        self.assertEqual(case["actualJumps"], 1)
        self.assertEqual(case["actualOctaves"], 1)
        self.assertEqual(case["actualExcess"], 1)
        self.assertEqual(case["controlExcess"], 0)
        self.assertEqual(near(fixed, actual)["controlExcess"], 1)
        self.assertEqual(near(actual, actual)["actualExcess"], 0)
        self.assertEqual(near(actual, neural=actual)["actualExcess"], 0)
        stats = p.describe(np, *self.sample([100,100,0,200,200]))
        self.assertEqual(stats["triggeredVoiced"]["actualF0Missing"], 1)
        self.assertEqual(stats["jumps"]["nearTrigger"]["bothMeasured"], 2)
        self.assertEqual(stats["jumps"]["nearTrigger"]["actualJumps"], 0)
        self.assertEqual(stats["triggeredVoiced"]["differenceAtLeast1St"], 2)

    def test_near_gate_excludes_quiet_and_grouping_never_crosses_clips(self):
        a = self.sample([100]*6+[200]*8, power=[0]*2+[.5]+[0]*11)
        b = self.sample([100]*6+[200]*8, power=[0]*2+[.5]+[0]*11, levels=[.05]*2+[0]+[.05]*11)
        merged = p.describe(np, *p.join(np, [a,b]))["jumps"]
        self.assertEqual(merged["nearTrigger"]["actualJumps"], 1)
        self.assertEqual(merged["away"]["actualJumps"], 1)
        self.assertEqual(sum(row["voicedPairs"] for row in merged.values()), 24)

    def test_pitch_on_tones_and_silence(self):
        t = np.arange(16000) / 16000
        for hz in (93, 153, 300, 403):
            signal = .08 * np.sin(2*np.pi*hz*t)
            estimates = p.pitch(np, signal, 150)[5:-5]
            self.assertLess(float(np.max(np.abs(estimates - hz))), 2)
        self.assertFalse(np.any(p.pitch(np, np.zeros_like(t), 150)))

    def test_replay_matches_real_postprocessing_and_detects_drift(self):
        # Use the actual NumPy postprocessor without loading any graph.
        live = _import_live_voice()
        t = np.arange(416*12) / 16000
        synthetic = (.012*np.sin(2*np.pi*200*t) + .025*np.sin(2*np.pi*4050*t)*(t>.1)).astype(np.float32)
        for role in p.h.ROLES:
            pitch = live.Pitch(live.PITCH[role], 416, longer=role == "male_host")
            watch = p.Observe(live.ReferenceTimbre(role, pitch))
            parts = [watch.process(chunk, pitch.process(chunk)) for chunk in synthetic.reshape(-1,416)]
            wet = np.clip(np.concatenate(parts), -.97, .97).astype("<f4")
            old, control, _, weight, _, error = p.compare_mix(np, watch, wet)
            self.assertLessEqual(error, 5e-6)
            self.assertTrue(np.any(weight == 1))
            np.testing.assert_array_equal(old[pitch.delay:], synthetic[:-pitch.delay])
            self.assertEqual(len(control), len(wet)-p.HOP)
            self.assertGreater(np.max(np.abs(control-wet[p.HOP:])), 1e-5)
            with self.assertRaisesRegex(ValueError, "混音重建"):
                p.compare_mix(np, watch, wet+.01)


if __name__ == "__main__":
    unittest.main()
