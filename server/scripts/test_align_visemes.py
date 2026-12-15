"""Unit tests for align_visemes.py (H1+H5 Cantonese alignment confidence gate & zero-PII sidecars)."""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import tempfile
import unittest
import wave

import numpy as np

if __package__:
    from . import align_visemes as av
    from . import render_voice_gpu as rgpu
else:
    import align_visemes as av
    import render_voice_gpu as rgpu


def write_test_wav(path: Path, dur_s: float = 0.8, rate: int = 24000) -> str:
    t = np.arange(int(rate * dur_s), dtype=np.float64) / rate
    sig = (0.2 * np.sin(2.0 * math.pi * 440.0 * t)).astype(np.float32)
    pcm = np.clip(np.round(sig * 32767.0), -32768, 32767).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm.tobytes())
    return av.sha256_bytes(path.read_bytes())


class AlignVisemesTest(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory(prefix="TEST-align-visemes-"))
        self.root = Path(tmp).resolve()
        self.work = self.root / "work"
        (self.work / "takes").mkdir(parents=True)
        (self.work / "render-receipts").mkdir(parents=True)
        self.take_id = av.sha256_bytes(b"take-cantonese-1")
        self.wav_path = self.work / "takes" / f"{self.take_id}.wav"
        self.wav_sha = write_test_wav(self.wav_path, dur_s=0.8)
        self.rows = [{
            "takeId": self.take_id,
            "voiceId": "female_lively",
            "personality": "lively",
            "emotion": "neutral",
            "instruction": "香港粵語",
            "text": "恭喜晒 Demo",
            "chunks": [
                {"lang": "yue", "text": "恭喜晒"},
                {"lang": "en", "text": "Demo"},
            ],
        }]
        (self.work / "render.json").write_text(json.dumps(self.rows, ensure_ascii=False), encoding="utf-8")
        (self.work / "render-receipts" / f"{self.take_id}.json").write_text(
            json.dumps({"format": "voice-take-1", "takeId": self.take_id, "sha256": self.wav_sha}),
            encoding="utf-8",
        )

    def make_args(self, **overrides):
        defaults = dict(
            work=self.work,
            backend="ctc",
            model_dir=None,
            device="cpu",
            min_confidence=0.65,
            dry_run=False,
            limit=None,
        )
        return argparse.Namespace(**{**defaults, **overrides})

    def test_cantonese_english_japanese_viseme_mapping(self):
        self.assertEqual(av.jyutping_to_viseme("gung1"), "U")
        self.assertEqual(av.jyutping_to_viseme("hei2"), "E")
        self.assertEqual(av.jyutping_to_viseme("saai3"), "A")
        self.assertEqual(av.jyutping_to_viseme("jyu4"), "U")
        self.assertEqual(av.jyutping_to_viseme("heoi3"), "O")
        self.assertEqual(av.jyutping_to_viseme("m4"), "REST")
        self.assertEqual(av.jyutping_to_viseme("si1"), "I")
        self.assertEqual(av.english_to_visemes("Demo!"), ["E", "O", "REST"])
        self.assertEqual(av.kana_to_viseme("あ"), "A")
        self.assertEqual(av.kana_to_viseme("ン"), None)
        self.assertEqual(av.kana_to_viseme("コ"), "O")

        def fake_pycantonese(_text):
            return [("恭喜", "gung1hei2"), ("晒", "saai3"), ("！", None)]

        units = av.cantonese_to_visemes("恭喜晒！", jyutping_fn=fake_pycantonese)
        self.assertEqual([v for _, v in units], ["U", "E", "A", "REST"])

    def test_viterbi_ctc_align_computes_monotonic_spans_and_confidence(self):
        # 20 frames, vocab size 4 (0=blank, 1=A, 2=I, 3=O)
        logits = np.full((20, 4), -8.0, dtype=np.float64)
        logits[0:2, 0] = -0.05
        logits[2:7, 1] = -0.05
        logits[7:10, 0] = -0.05
        logits[10:14, 2] = -0.05
        logits[14:16, 0] = -0.05
        logits[16:19, 3] = -0.05
        logits[19:, 0] = -0.05
        # Normalize to valid log-probabilities
        log_probs = logits - np.log(np.sum(np.exp(logits), axis=1, keepdims=True))
        spans, conf = av.viterbi_ctc_align(log_probs, [1, 2, 3], blank_id=0)
        self.assertEqual(len(spans), 3)
        self.assertGreater(conf, 0.9)
        self.assertEqual((spans[0][0], spans[0][1]), (2, 7))
        self.assertEqual((spans[1][0], spans[1][1]), (10, 14))
        self.assertEqual((spans[2][0], spans[2][1]), (16, 19))

    def test_high_confidence_writes_canonical_zero_pii_sidecar_with_exact_wav_sha(self):
        class GoodAligner:
            def align_take(self, samples, rate, duration_ms, chunks):
                return {
                    "ok": True,
                    "confidence": 0.91,
                    "segments": [
                        {
                            "lang": "yue",
                            "text": "恭喜晒",
                            "startMs": 0,
                            "endMs": 450,
                            "visemes": [
                                {"startMs": 20, "endMs": 150, "viseme": "U", "privateDebug": "stripped"},
                                {"startMs": 150, "endMs": 300, "viseme": "E"},
                                {"startMs": 300, "endMs": 440, "viseme": "A"},
                            ],
                        },
                        {
                            "lang": "en",
                            "text": "Demo",
                            "startMs": 450,
                            "endMs": duration_ms,
                            "visemes": [
                                {"startMs": 460, "endMs": 620, "viseme": "E"},
                                {"startMs": 620, "endMs": duration_ms, "viseme": "O"},
                            ],
                        },
                    ],
                }

        report = av.align_workspace(self.make_args(), aligner=GoodAligner())
        self.assertEqual(report["aligned"], 1)
        self.assertEqual(report["fallbackEnvelope"], 0)
        sidecar = self.wav_path.with_suffix(".segments.json")
        self.assertTrue(sidecar.is_file())
        data = json.loads(sidecar.read_text(encoding="utf-8"))
        self.assertEqual(data["sha256"], self.wav_sha)
        self.assertEqual(data["timingSource"], "aligned")
        # Strictly zero extra keys on segments or visemes!
        for seg in data["segments"]:
            self.assertEqual(set(seg.keys()), {"lang", "text", "startMs", "endMs", "visemes"})
            for v in seg["visemes"]:
                self.assertEqual(set(v.keys()), {"startMs", "endMs", "viseme"})
        # Report never contains raw text / PII
        report_text = (self.work / "alignment-report.json").read_text(encoding="utf-8")
        self.assertNotIn("恭喜晒", report_text)

    def test_low_confidence_or_unavailable_aligner_never_marks_aligned(self):
        class LowConfAligner:
            def align_take(self, samples, rate, duration_ms, chunks):
                return {
                    "ok": True,
                    "confidence": 0.42,
                    "segments": [
                        {"lang": "yue", "text": "恭喜晒", "startMs": 0, "endMs": 400,
                         "visemes": [{"startMs": 0, "endMs": 400, "viseme": "A"}]},
                        {"lang": "en", "text": "Demo", "startMs": 400, "endMs": duration_ms,
                         "visemes": [{"startMs": 400, "endMs": duration_ms, "viseme": "E"}]},
                    ],
                }

        report = av.align_workspace(self.make_args(min_confidence=0.65), aligner=LowConfAligner())
        self.assertEqual(report["aligned"], 0)
        self.assertEqual(report["fallbackEnvelope"], 1)
        self.assertEqual(report["takes"][0]["status"], "fallback-envelope")
        self.assertFalse(self.wav_path.with_suffix(".segments.json").exists())

        # Unavailable aligner (missing --model-dir) ALSO never fabricates "aligned"
        report_unavail = av.align_workspace(self.make_args(model_dir=None), aligner=None)
        self.assertEqual(report_unavail["aligned"], 0)
        self.assertEqual(report_unavail["fallbackEnvelope"], 1)
        self.assertFalse(self.wav_path.with_suffix(".segments.json").exists())

    def test_wav_sha_mismatch_against_render_receipt_raises(self):
        (self.work / "render-receipts" / f"{self.take_id}.json").write_text(
            json.dumps({"format": "voice-take-1", "takeId": self.take_id, "sha256": "0" * 64}),
            encoding="utf-8",
        )
        with self.assertRaises(ValueError):
            av.align_workspace(self.make_args(), aligner=None)


if __name__ == "__main__":
    unittest.main()
