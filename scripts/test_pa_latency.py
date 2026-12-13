"""Synthetic stereo files only. No sound device, model or venue data."""
from contextlib import redirect_stderr
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
import wave

import numpy as np

if __package__:
    from . import pa_latency as pa
else:
    import pa_latency as pa


def synthetic(delays, rate=8000):
    # Each input starts one second after the last. Use unrelated pitches and
    # phases, including at the first sample, to rule out waveform matching.
    audio = np.zeros(((len(delays) + 2) * rate, 2), dtype="<i2")
    t = np.arange(rate // 5) / rate
    source = np.rint(12000 * np.sin(2 * np.pi * 400 * t))
    converted = np.rint(6000 * np.cos(2 * np.pi * 1000 * t))
    for i, delay in enumerate(delays):
        start = (i + 1) * rate
        audio[start:start + len(t), 0] = source
        if delay is not None:
            out = start + rate * delay // 1000
            audio[out:out + len(t), 1] = converted
    return audio


class LatencyTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)

    def save(self, audio, name="test.wav", rate=8000):
        path = self.folder / name
        with wave.open(str(path), "wb") as stream:
            stream.setnchannels(audio.shape[1])
            stream.setsampwidth(audio.dtype.itemsize)
            stream.setframerate(rate)
            stream.writeframes(audio.tobytes())
        return path

    def test_keep_warmups_and_outlier_but_only_score_steady_pairs(self):
        delays = [400, 300] + [110] * 23 + [365]
        result = pa.analyze(self.save(synthetic(delays)))
        self.assertEqual(result["status"], "within_limit")
        self.assertEqual(result["validPairsAfterWarmup"], 24)
        self.assertEqual([row["delayMs"] for row in result["attempts"]], delays)
        self.assertEqual([row["warmup"] for row in result["attempts"]], [True] * 2 + [False] * 24)
        self.assertEqual(result["steadyMs"]["p95"], 110)
        self.assertEqual(result["steadyMs"]["maximum"], 365)
        self.assertEqual(result["steadyMs"]["aboveLimit"], 1)
        self.assertGreaterEqual(result["attempts"][0]["uncertaintyMs"], 5)

    def test_distinct_voices_nearest_rank_and_no_overwrite(self):
        female = self.save(synthetic([95] * 26), "a.wav")
        male = self.save(synthetic([120] * 24 + [185, 420]), "b.wav")
        output = self.folder / "report.json"
        args = ["--female", str(female), "--male", str(male), "--out", str(output)]
        self.assertEqual(pa.main(args), 1)
        report = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(report["status"], "over_limit")
        self.assertEqual(report["female"]["steadyMs"]["p50"], 95)
        self.assertEqual(report["male"]["steadyMs"]["p95"], 185)
        before = output.read_bytes()
        with redirect_stderr(StringIO()), self.assertRaises(SystemExit):
            pa.main(args)
        self.assertEqual(output.read_bytes(), before)
        repeated = pa.compare(female, female)
        self.assertEqual(repeated["status"], "invalid")
        self.assertIn("same_recording_for_both_voices", repeated["faults"])

    def test_near_limit_44100_hz_and_custom_count(self):
        count = 25
        audio = synthetic([150] * (count + 2), 44100)
        path = self.save(audio, rate=44100)
        report = pa.analyze(path, count)
        self.assertEqual(report["status"], "review")
        self.assertEqual(report["steadyMs"]["p95"], 150)
        self.assertLess(report["steadyMs"]["p95Low"], 150)
        self.assertGreater(report["steadyMs"]["p95High"], 150)
        self.assertIn("left_count_mismatch", pa.analyze(path)["faults"])
        with self.assertRaises(ValueError):
            pa.analyze(path, 23)

    def test_missing_output_does_not_shift_next_pair(self):
        for lost in (0, 11, 25):
            with self.subTest(index=lost):
                delays = [100] * 26
                delays[lost] = None
                report = pa.analyze(self.save(synthetic(delays)))
                self.assertEqual(report["status"], "invalid")
                self.assertIsNone(report["steadyMs"])
                self.assertIn("right_count_mismatch", report["faults"])
                self.assertIn("missing_output", report["attempts"][lost]["faults"])
                self.assertEqual([row["delayMs"] for row in report["attempts"]], delays)

    def test_overlap_missing_middle_and_slow_attack(self):
        audio = synthetic([100] * 25 + [100])
        audio[1520 * 8:1560 * 8, 1] = audio[1100 * 8:1140 * 8, 1]
        audio[2190 * 8:2220 * 8, 1] = 0
        audio[3100 * 8:3155 * 8, 1] = np.tile([130, 0, -130, 0], 110)
        result = pa.analyze(self.save(audio))
        self.assertIn("multiple_outputs", result["attempts"][0]["faults"])
        self.assertIn("multiple_outputs", result["attempts"][1]["faults"])
        self.assertIn("right_unclear_attack", result["attempts"][2]["faults"])
        self.assertIsNone(result["steadyMs"])
        result = pa.analyze(self.save(synthetic([750] + [100] * 25)))
        self.assertIn("overlap_next_input", result["attempts"][0]["faults"])
        self.assertEqual(result["status"], "invalid")

    def test_clipped_noisy_edges_and_incomplete_tail(self):
        audio = synthetic([100] * 26)
        audio[10000, 0] = -32768
        audio[:, 1] += np.tile([500, -500], len(audio) // 2).astype(np.int16)
        report = pa.analyze(self.save(audio))
        self.assertIn("left_possible_clipping", report["faults"])
        self.assertIn("right_high_noise", report["faults"])
        self.assertIsNone(report["steadyMs"])
        trimmed = synthetic([100] * 26)[800 * 8:26500 * 8]
        report = pa.analyze(self.save(trimmed))
        self.assertIn("left_edge_not_quiet", report["faults"])
        self.assertIn("right_edge_not_quiet", report["faults"])

    def test_swapped_duplicate_bleeding_or_silent_tracks(self):
        audio = synthetic([100] * 26)
        examples = [
            (audio[:, ::-1], "early_output_or_swapped_tracks"),
            (audio[:, [0, 0]], "duplicate_tracks"),
            (synthetic([0] * 26), "invalid_pairs"),
            (np.zeros_like(audio), "left_no_onsets"),
        ]
        for pcm, code in examples:
            with self.subTest(reason=code):
                report = pa.analyze(self.save(pcm))
                self.assertIn(code, report["faults"])
                self.assertEqual(report["status"], "invalid")
                self.assertIsNone(report["steadyMs"])

    def test_reject_mono_wrong_sample_width_and_truncation(self):
        audio = synthetic([120] * 26)
        for bad in (audio[:, :1], audio.astype("<i4")):
            with self.assertRaisesRegex(ValueError, "expected_stereo_pcm16"):
                pa.analyze(self.save(bad))
        path = self.save(audio)
        path.write_bytes(path.read_bytes()[:-100])
        with self.assertRaisesRegex(ValueError, "truncated_pcm"):
            pa.analyze(path)
        absent = pa.compare(path, self.folder / "missing.wav")
        self.assertEqual(absent["status"], "invalid")
        self.assertIn("unreadable_pcm16_wave", absent["male"]["faults"])


if __name__ == "__main__":
    unittest.main()
