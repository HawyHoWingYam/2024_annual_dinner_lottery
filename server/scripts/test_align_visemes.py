"""Unit tests for align_visemes.py (H1+H5 Cantonese alignment confidence gate & zero-PII sidecars)."""

from __future__ import annotations

import argparse
import io
import json
import math
import os
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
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

    def test_read_wav_info_rejects_short_pcm(self):
        write_test_wav(self.wav_path, dur_s=0.1)
        raw = self.wav_path.read_bytes()
        self.assertEqual(len(raw), 44 + 2400 * 2)
        self.wav_path.write_bytes(raw[:-2])
        with self.assertRaisesRegex(ValueError, "Truncated WAV"):
            av.read_wav_info(self.wav_path)

    def test_atomic_alignment_outputs_preserve_prior_files(self):
        sidecar = self.wav_path.with_suffix(".segments.json")
        report = self.work / "alignment-report.json"
        for path, write in (
            (sidecar, lambda: av.write_sidecar(sidecar, {"segments": []})),
            (report, lambda: av.align_workspace(self.make_args(limit=0), aligner=object())),
        ):
            path.write_bytes(b"previous")
            for owner, method, error in ((av.os, "fsync", KeyboardInterrupt), (Path, "replace", OSError)):
                with self.subTest(path=path, method=method):
                    with patch.object(owner, method, side_effect=error), self.assertRaises(error):
                        write()
                    self.assertEqual(path.read_bytes(), b"previous")
                    self.assertEqual(list(self.work.rglob("*.tmp")), [])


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
        self.assertEqual([v for _, v in units], ["U", "E", "A"])

    def align_letters(self, lang, text, letters):
        aligner = av.CtcCantoneseAligner.__new__(av.CtcCantoneseAligner)
        aligner.jyutping_fn = None
        aligner.vocab = {ch: i for i, ch in enumerate(dict.fromkeys(letters))}
        blank = aligner.blank_id = len(aligner.vocab)
        frames = [token for ch in letters for token in (aligner.vocab[ch], blank)][:-1]
        probs = np.full((len(frames), blank + 1), -20.)
        probs[np.arange(len(frames)), frames] = 0.
        return aligner.align_emissions(probs, len(frames) * 20, [{"lang": lang, "text": text}])

    def test_english_consonants_keep_acoustic_tokens(self):
        self.assertEqual(av.chunk_to_viseme_units("en", "Moon"),
                         [("M", "REST"), ("o", "O"), ("o", "O"), ("n", "REST")])
        self.assertEqual(av.chunk_to_viseme_units("en", "Demo"),
                         [("D", "REST"), ("e", "E"), ("m", "REST"), ("o", "O")])
        for text in ("M", "MC"):
            self.assertEqual(av.english_to_visemes(text), ["REST"])
        self.assertEqual(self.align_letters("en", "MC", "mc")["reason"], "no-vowel-marks")
        with patch.object(av, "viterbi_ctc_align", wraps=av.viterbi_ctc_align) as align:
            result = self.align_letters("en", "Moon", "moon")
        self.assertEqual(align.call_args.args[1], [0, 1, 1, 2])
        self.assertTrue(result["ok"], result)
        marks = result["segments"][0]["visemes"]
        self.assertEqual([(m["startMs"], m["viseme"]) for m in marks], [(40, "O"), (80, "O")])

    def test_kana_alignment_preserves_moras(self):
        for kana in ("ゎゐゔゑゕゖ", "ヮヰヴヱヵヶ"):
            self.assertEqual(list(map(av.kana_to_viseme, kana)), list("AIUEAE"))
        for text, codes in (("ありがとう！", "A I A O U"), ("こんばんは！", "O REST A REST A"),
                            ("コーヒー！", "O O I I"), ("やった！", "A REST A")):
            with self.subTest(text=text):
                letters = text[:-1]
                self.assertEqual(av.chunk_to_viseme_units("ja", text), list(zip(letters, codes.split())))
                result = self.align_letters("ja", text, letters)
                self.assertTrue(result["ok"], result)
                marks = result["segments"][0]["visemes"]
                self.assertEqual([(m["startMs"], m["viseme"]) for m in marks],
                                 [(40 * i, v) for i, v in enumerate(codes.split()) if v != "REST"])

    def test_unmapped_japanese_falls_back_for_entire_chunk(self):
        for text in ("あB", "あ1", "あ々", "あ★", "ーあ", "あんー"):
            self.assertEqual(av.chunk_to_viseme_units("ja", text), [])
        for text in ("皆様、こんばんは！", "本日はありがとうございます！", "人々"):
            with self.subTest(text=text):
                self.assertEqual(av.chunk_to_viseme_units("ja", text), [])
                result = self.align_letters("ja", text, text)
                self.assertEqual(result["reason"], "no-phonetic-units:ja")
                self.rows[0].update(text=text, chunks=[{"lang": "ja", "text": text}])
                (self.work / "render.json").write_text(json.dumps(self.rows), encoding="utf-8")
                aligner = av.CtcCantoneseAligner.__new__(av.CtcCantoneseAligner)
                aligner.jyutping_fn = None
                aligner.align_take = lambda samples, rate, ms, chunks: aligner.align_emissions(
                    np.zeros((1, 1)), ms, chunks)
                take = av.align_workspace(self.make_args(), aligner=aligner)["takes"][0]
                self.assertEqual(take["status"], "fallback-envelope")
                self.assertEqual(take["reason"], "no-phonetic-units:ja")

    def test_punctuated_countdown_only_marks_verified_blank_gaps(self):
        text = "好啦！跟住落嚟，三、二、一，開獎！"
        chars = "好啦跟住落嚟三二一開獎"
        aligner = av.CtcCantoneseAligner.__new__(av.CtcCantoneseAligner)
        aligner.vocab = {ch: i for i, ch in enumerate(chars)}
        aligner.jyutping_fn = lambda s: [(ch, "aa1") for ch in s if ch.isalpha()]
        blank = aligner.blank_id = len(chars)
        path = [blank] * 3 + [0, 1, 2] + [blank] * 4 + list(range(3, blank)) + [blank] * 3
        probs = np.full((len(path), blank + 1), -20.)
        probs[np.arange(len(path)), path] = 0.
        duration = len(path) * 20
        for sentence in (text, "MC 123★ " + text):
            chunks = [{"lang": "yue", "text": sentence}]
            result = aligner.align_emissions(probs, duration, chunks)
            self.assertTrue(result["ok"], result)
            marks = av.canonicalize_aligned_segments(chunks, result["segments"], duration)[0]["visemes"]
            self.assertEqual(len(marks), len(chars) + 3)
            self.assertEqual([(m["startMs"], m["endMs"]) for m in marks if m["viseme"] == "REST"],
                             [(0, 60), (120, 200), (duration - 60, duration)])
        # Another acoustic label wins inside the forced blank interval.
        noisy = np.pad(probs, ((0, 0), (0, 1)), constant_values=-20.)
        noisy[7, -1] = 1.
        result = aligner.align_emissions(noisy, duration, chunks)
        self.assertNotIn({"startMs": 120, "endMs": 200, "viseme": "REST"},
                         result["segments"][0]["visemes"])
        del aligner.vocab["獎"]
        self.assertEqual(aligner.align_emissions(probs, duration, chunks)["reason"], "oov-token")

    def test_lowercase_token_zero_is_not_oov(self):
        aligner = av.CtcCantoneseAligner.__new__(av.CtcCantoneseAligner)
        aligner.vocab, aligner.blank_id, aligner.jyutping_fn = {"a": 0}, 1, None
        result = aligner.align_emissions(np.array([[0., -10.]]), 20, [{"lang": "en", "text": "A!"}])
        self.assertTrue(result["ok"])

    def test_homophone_index(self):
        vocab = {"寫": 4, "些": 2, "舍": 1, "空": 0, "英": True, "字": -1, "多字": 5,
                 "A": 6, "壞": None, "錯": 7, "亂": 8, "缺": 9}
        calls = []

        def reading(ch):
            calls.append(ch)
            return {"錯": [("別", "se1")], "亂": [(ch, "se1se2")], "缺": [(ch, None)]}.get(
                ch, [(ch, "se3" if ch == "舍" else "SE1")])

        index = av.build_jyutping_homophone_index(vocab, jyutping_fn=reading)
        self.assertEqual(calls, list("舍些寫錯亂缺"))
        self.assertEqual(index, av.build_jyutping_homophone_index(
            dict(reversed(vocab.items())), jyutping_fn=reading))
        self.assertEqual(av.resolve_oov_homophone(" SE1 ", vocab, index), (2, "exact"))
        self.assertEqual(av.resolve_oov_homophone("se2", vocab, index), (1, "base"))
        self.assertEqual(av.resolve_oov_homophone("se1", vocab, index, blank_id=2), (1, "base"))
        self.assertIsNone(av.resolve_oov_homophone("se1", {}, index))
        self.assertIsNone(av.resolve_oov_homophone("zi6", vocab, index))

    def test_oov_alignment_and_private_report(self):
        original, replacements = "奢忱瓷茗鏽", "些心詞明秀"
        readings = dict(zip(original + replacements,
                            "se1 sam4 ci4 ming5 sau3 se1 sam1 ci4 ming4 sau3".split()))

        def pronounce(text):
            return [(text, "".join(readings[ch] for ch in text))]

        aligner = av.CtcCantoneseAligner.__new__(av.CtcCantoneseAligner)
        aligner.vocab = {ch: n for n, ch in enumerate(replacements, 1)}
        aligner.blank_id = 0
        aligner.jyutping_fn = pronounce
        aligner.homophone_index = av.build_jyutping_homophone_index(aligner.vocab, jyutping_fn=pronounce)
        probs = np.full((11, 6), -20.0)
        probs[::2, 0] = 0
        probs[1::2, 1:] = np.where(np.eye(5), 0, -20)
        aligner.align_take = lambda samples, rate, duration, chunks: aligner.align_emissions(
            probs, duration, chunks)
        row = {"takeId": self.take_id, "text": original}
        (self.work / "render.json").write_text(json.dumps([row]), encoding="utf-8")
        stdout = io.StringIO()
        with patch.object(av, "load_aligner", return_value=aligner), patch("sys.stdout", stdout):
            self.assertEqual(av.main(["--work", str(self.work), "--require-all-aligned"]), 0)
        report = json.loads((self.work / "alignment-report.json").read_bytes())
        self.assertTrue(report["alignerAvailable"])
        self.assertEqual(report["aligned"], 1)
        self.assertEqual(report["oovSubstitutions"], 5)
        self.assertEqual(report["takes"][0]["oovSubstitutions"], 5)
        self.assertEqual(report["takes"][0]["oovMatchCounts"], {"exact": 3, "base": 2})
        summary = json.loads(stdout.getvalue())
        self.assertNotIn("takes", summary)
        for secret in [*readings, *readings.values()]:
            self.assertNotIn(secret, json.dumps([report, summary], ensure_ascii=False))
        data = json.loads(self.wav_path.with_suffix(".segments.json").read_bytes())
        self.assertEqual(set(data), {"sha256", "timingSource", "segments"})
        segment = data["segments"][0]
        self.assertEqual(set(segment), {"lang", "text", "startMs", "endMs", "visemes"})
        self.assertEqual(segment["text"], original)
        for mark in segment["visemes"]:
            self.assertEqual(set(mark), {"startMs", "endMs", "viseme"})
        self.assertEqual([m["viseme"] for m in segment["visemes"] if m["viseme"] != "REST"],
                         [av.jyutping_to_viseme(readings[ch]) for ch in original])

        del aligner.vocab["秀"]
        with patch.object(av, "load_aligner", return_value=aligner), patch("sys.stdout", io.StringIO()):
            self.assertEqual(av.main(["--work", str(self.work)]), 0)
            self.assertEqual(av.main(["--work", str(self.work), "--require-all-aligned"]), 1)
        fallback = json.loads((self.work / "alignment-report.json").read_bytes())
        self.assertEqual(fallback["oovSubstitutions"], 4)
        self.assertEqual(fallback["takes"][0]["oovMatchCounts"], {"exact": 2, "base": 2})

    def test_real_ctc_vocab_homophones(self):
        model_dir = os.environ.get("W2V2_YUE_CTC_DIR")
        if not model_dir:
            self.skipTest("W2V2_YUE_CTC_DIR is not set")
        path = Path(model_dir) / "vocab.json"
        if not path.is_file():
            self.skipTest("Local Cantonese CTC vocabulary unavailable")
        try:
            import pycantonese
        except ImportError:
            self.skipTest("pycantonese unavailable")
        vocab = json.loads(path.read_bytes())
        index = av.build_jyutping_homophone_index(vocab)
        self.assertEqual(index, av.build_jyutping_homophone_index(dict(reversed(vocab.items()))))
        for ch in "奢忱瓷茗鏽":
            with self.subTest(ch=ch):
                self.assertNotIn(ch, vocab)
                syl = pycantonese.characters_to_jyutping(ch)[0][1]
                match = av.resolve_oov_homophone(syl, vocab, index)
                self.assertIsNotNone(match)
                self.assertEqual(match[1], "exact" if ch in "奢瓷鏽" else "base")

    def test_private_fallback_diagnostics(self):
        class FailedAligner:
            def align_take(self, *args):
                return {"ok": False, "reason": "奢 ce1", "oovSubstitutions": 1,
                        "oovMatchCounts": {"exact": "1", "base": 0, "text": "奢 ce1"}}

        report = av.align_workspace(self.make_args(), aligner=FailedAligner())
        self.assertEqual(report["takes"][0]["reason"], "alignment-failed")
        self.assertEqual(report["takes"][0]["oovMatchCounts"], {"exact": 1, "base": 0})
        with patch.object(av, "load_aligner", side_effect=ValueError("奢 ce1")):
            report = av.align_workspace(self.make_args())
        self.assertEqual(report["takes"][0]["reason"], "aligner-unavailable")

    def test_require_all_aligned_unavailable(self):
        for flags, code in [([], 0), (["--require-all-aligned"], 1)]:
            argv = ["--work", str(self.work), *flags]
            with patch("sys.stdout", io.StringIO()):
                self.assertEqual(av.main(argv), code)
            result = subprocess.run([sys.executable, "-B", "-X", "utf8", av.__file__, *argv],
                                    capture_output=True, timeout=60)
            self.assertEqual(result.returncode, code, result.stderr)
            self.assertFalse(json.loads(result.stdout)["alignerAvailable"])
            if code:
                self.assertIn(b"incomplete", result.stderr)

    def test_real_punctuated_cantonese_workspace(self):
        artifacts = Path(__file__).resolve().parents[2] / "artifacts"
        model = artifacts / "tts-models/wav2vec2-cantonese-ctc"
        audition = artifacts / "gpu-tts-audition-01"
        audio = audition / "audio/voxcpm2-cuda/02_countdown.wav"
        if not (model / "pytorch_model.bin").is_file() or not audio.is_file():
            self.skipTest("Local Cantonese CTC or audition WAV unavailable")
        lines = json.loads((audition / "lines.json").read_bytes())["lines"]
        text = next(line["text"] for line in lines if line["id"] == audio.stem)
        self.wav_path.write_bytes(audio.read_bytes())
        receipt = self.work / "render-receipts" / f"{self.take_id}.json"
        receipt.write_text(json.dumps({"sha256": av.sha256_bytes(audio.read_bytes())}), encoding="utf-8")
        (self.work / "render.json").write_text(json.dumps([{"takeId": self.take_id, "text": text}]), encoding="utf-8")
        python = artifacts / "tts-gpu-env/Scripts/python.exe"
        subprocess.run([str(python if python.exists() else sys.executable), "-B", "-X", "utf8",
                        av.__file__, "--work", str(self.work), "--model-dir", str(model)], check=True, timeout=120)
        report = json.loads((self.work / "alignment-report.json").read_bytes())
        self.assertEqual(report["aligned"], 1, report)
        data = json.loads(self.wav_path.with_suffix(".segments.json").read_bytes())
        self.assertEqual(data["segments"][0]["text"], text)
        self.assertTrue(any(m["viseme"] == "REST" for m in data["segments"][0]["visemes"]))

    def test_stale_sidecar_cleanup_and_dry_run(self):
        class Low:
            def align_take(self, *args):
                return {"ok": True, "confidence": 0.64999}

        class Failed:
            def align_take(self, *args):
                raise RuntimeError("inference unavailable")

        class BadTiming:
            def align_take(self, *args):
                return {"ok": True, "confidence": 0.9, "segments": []}

        sidecar = self.wav_path.with_suffix(".segments.json")
        for aligner in (Low(), None, Failed(), BadTiming()):
            raw = json.dumps({"sha256": self.wav_sha, "timingSource": "aligned", "segments": []})
            sidecar.write_text(raw, encoding="utf-8")
            report = av.align_workspace(self.make_args(dry_run=True), aligner)
            self.assertTrue(report["takes"][0]["wouldRemoveStaleSidecar"])
            self.assertEqual(sidecar.read_text(encoding="utf-8"), raw)
            report = av.align_workspace(self.make_args(), aligner)
            self.assertTrue(report["takes"][0]["staleSidecarRemoved"])
            self.assertFalse(sidecar.exists())

    def test_measured_timing_survives_fallback(self):
        sidecar = self.wav_path.with_suffix(".segments.json")
        data = {"sha256": self.wav_sha, "timingSource": "measured",
                "segments": [{"startMs": 0, "endMs": 800}]}
        raw = json.dumps(data, indent=2)
        sidecar.write_text(raw, encoding="utf-8")
        av.align_workspace(self.make_args())
        self.assertEqual(sidecar.read_text(encoding="utf-8"), raw)
        stale = json.loads(raw)
        stale["segments"][0]["visemes"] = [{"viseme": "U"}]
        sidecar.write_text(json.dumps(stale), encoding="utf-8")
        report = av.align_workspace(self.make_args())
        self.assertTrue(report["takes"][0]["staleVisemesCleared"])
        self.assertEqual(json.loads(sidecar.read_bytes()), data)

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
