"""Synthetic stereo files only. No sound device, model or venue data."""
from contextlib import redirect_stderr
from io import StringIO
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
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
            out = start + int(rate * delay // 1000)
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

    def test_mixed_rates_and_half_bin_delays(self):
        for delay in (102.5, 108):
            paths = [self.save(synthetic([delay] * 26, hz), f"{hz}.wav", hz) for hz in (48000, 44100)]
            report = pa.compare(*paths)
            json.dumps(report, allow_nan=False)
            self.assertEqual(report["status"], "within_limit")
            for voice, hz in (("female", 48000), ("male", 44100)):
                self.assertEqual(report[voice]["rateHz"], hz)
                stats = report[voice]["steadyMs"]
                for value in (delay, stats["p50"], stats["p95"]):
                    self.assertLessEqual(stats["p95Low"], value)
                    self.assertLessEqual(value, stats["p95High"])

    def test_last_sample_in_partial_bins(self):
        for hz in (44100, 48000):
            for tail in (1, 220, 221, 239, 240, 241):
                with self.subTest(hz=hz, tail=tail), np.errstate(all="raise"):
                    audio = np.zeros((hz + tail, 2), dtype="<i2")
                    audio[-1, 0] = -32768
                    path = self.save(audio, rate=hz)
                    levels = pa._read_envelope(path)[0]
                    width = hz * pa.STEP // 1000
                    self.assertEqual(len(levels), 201 + int(tail > width))
                    self.assertAlmostEqual(levels[-1, 0], 1 / np.sqrt(tail if tail <= width else tail-width))
                    self.assertTrue(np.isfinite(levels).all())
                    json.dumps(pa.analyze(path), allow_nan=False)

    def test_invalid_durations_counts_and_empty_percentile(self):
        for count in (True, 24.0, 23, None):
            with self.assertRaisesRegex(ValueError, "too_few_planned"):
                pa.analyze(self.folder / "unused", count)
        with self.assertRaisesRegex(ValueError, "empty_values"):
            pa._p95([])
        for left, right in ((0, 100), (-1, 100), (100, 0), (100, -1), (-1, -1)):
            ref = dict(onsetMs=0, endMs=left, faults=[], thresholdShiftMs=0)
            out = dict(ref, onsetMs=100, endMs=100+right)
            rows, _ = pa._match([ref], [out], 48000)
            self.assertIn("duration_mismatch", rows[0]["faults"])

    def test_silence_dc_and_negative_full_scale(self):
        audio = synthetic([100] * 26)
        for pcm, fault in ((audio * np.array([0, 1], dtype="<i2"), "left_no_onsets"),
                           (audio * np.array([1, 0], dtype="<i2"), "right_no_onsets"),
                           (np.zeros_like(audio), "right_no_onsets"),
                           (np.full_like(audio, 1000), "left_high_noise"),
                           (np.full_like(audio, -32768), "right_possible_clipping")):
            report = pa.analyze(self.save(pcm))
            json.dumps(report, allow_nan=False)
            self.assertIn(fault, report["faults"])
            self.assertEqual(report["status"], "invalid")
            self.assertIsNone(report["steadyMs"])
        self.assertEqual(report["right"]["clipSamples"], len(audio))

    def test_empty_zero_rate_and_malformed_header(self):
        path = self.save(np.empty((0, 2), dtype="<i2"))
        with self.assertRaisesRegex(ValueError, "too_short"):
            pa.analyze(path)
        raw = bytearray(path.read_bytes())
        struct.pack_into("<I", raw, 24, 0)
        path.write_bytes(raw)
        with self.assertRaisesRegex(ValueError, "unsupported_rate"):
            pa.analyze(path)
        path.write_bytes(raw[:23])
        self.assertEqual(pa.compare(path, path)["female"]["faults"], ["unreadable_pcm16_wave"])
        with patch.object(pa.wave, "open", side_effect=struct.error):
            self.assertEqual(pa.compare(path, path)["male"]["faults"], ["unreadable_pcm16_wave"])

    def test_unicode_cli_and_exclusive_lf_output(self):
        female = self.save(synthetic([95]*26, 48000), "女聲_48k.wav", 48000)
        male = self.save(synthetic([120]*26, 44100), "男聲_44k1.wav", 44100)
        out = self.folder / "延遲報告.json"
        args = ["--female", str(female), "--male", str(male)]
        target = ["--out", str(out)]
        with patch.object(Path, "is_symlink", return_value=True), redirect_stderr(StringIO()) as err:
            with self.assertRaises(SystemExit) as caught:
                pa.main(args + target)
            self.assertEqual(caught.exception.code, 2)
            self.assertIn("symlink", err.getvalue())
        self.assertEqual(pa.main(args + target), 0)
        raw = out.read_bytes()
        self.assertNotIn(b"\r", raw)
        self.assertTrue(raw.endswith(b"\n"))
        report = json.loads(raw.decode("utf-8"))
        self.assertEqual(report["status"], "within_limit")
        env = dict(os.environ, PYTHONIOENCODING="cp1252")
        env.pop("PYTHONUTF8", None)
        cmd = [sys.executable, "-B", pa.__file__, *args]
        ok = subprocess.run(cmd, env=env, capture_output=True)
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertEqual(json.loads(ok.stdout.decode("utf-8")), report)
        failed = subprocess.run(cmd + target, env=env, capture_output=True)
        self.assertEqual(failed.returncode, 2)
        self.assertIn(out.name, failed.stderr.decode("utf-8"))
        self.assertEqual(out.read_bytes(), raw)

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
