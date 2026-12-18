"""Unit tests for render_voice_gpu.py (H3 6-step provenance, -16 LUFS, 24 kHz mono, GPU & human-RVC backends)."""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import math
import os
import subprocess
import sys
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch
import wave

import numpy as np

if __package__:
    from . import render_voice_gpu as rgpu
else:
    import render_voice_gpu as rgpu


def _has_ffmpeg() -> bool:
    try:
        rgpu._ffmpeg_path()
        return True
    except ValueError as exc:
        if "requires praat-parselmouth or local ffmpeg" in str(exc):
            return False
        raise


def _has_dsp_backend() -> bool:
    try:
        rgpu._dsp_engine()
        return True
    except ValueError as exc:
        if ("requires praat-parselmouth or local ffmpeg" in str(exc)
                or "requires scipy or praat-parselmouth" in str(exc)):
            return False
        raise


def _has_scipy_resample() -> bool:
    try:
        from scipy.signal import resample_poly
        return True
    except ModuleNotFoundError as exc:
        if exc.name in ("scipy", "scipy.signal"):
            return False
        raise


def _make_high_crest_signal() -> np.ndarray:
    t = np.arange(48000) / 24000
    x = (0.05 + 0.035 * np.sin(2 * np.pi * 4 * t)) * np.sin(2 * np.pi * 205 * t)
    x[1200::3500] = 0.99
    return x


def make_sine_wav(path: Path, rate: int, channels: int, freq: float, dur_s: float = 0.6, amp: float = 0.08) -> None:
    t = np.arange(int(rate * dur_s), dtype=np.float64) / rate
    tone = (amp * np.sin(2.0 * math.pi * freq * t)).astype(np.float32)
    if channels == 2:
        data = np.stack([tone, tone * 0.9], axis=1).reshape(-1)
    else:
        data = tone
    pcm = np.clip(np.round(data * 32767.0), -32768, 32767).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm.tobytes())


class RenderVoiceGpuTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {}, clear=False))
        tmp = self.enterContext(tempfile.TemporaryDirectory(prefix="TEST-render-gpu-"))
        self.root = Path(tmp).resolve()
        self.work = self.root / "work"
        self.work.mkdir()
        (self.work / "takes").mkdir()
        self.model_dir = self.root / "model"
        self.model_dir.mkdir()
        (self.model_dir / "config.json").write_bytes(b'{"model":"cosyvoice2-yue-fixture"}')
        self.anchor_dir = self.root / "ext-anchors"
        self.anchor_dir.mkdir()
        make_sine_wav(self.anchor_dir / "female_lively.wav", 48000, 2, 440.0, 0.5, 0.06)
        make_sine_wav(self.anchor_dir / "male_host.wav", 44100, 1, 220.0, 0.5, 0.06)
        for voice in ("female_lively", "male_host"):
            (self.anchor_dir / f"{voice}.txt").write_text("大家好！", encoding="utf-8")
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))

        self.rows = []
        for voice, freq in (("female_lively", 523.25), ("male_host", 261.63)):
            self.rows.append({
                "takeId": rgpu.sha256_bytes(voice.encode()),
                "voiceId": voice,
                "personality": "lively",
                "emotion": "neutral",
                "instruction": "香港粵語，測試",
                "text": "跟住落嚟開獎喇！",
                "chunks": [{"lang": "yue", "text": "跟住落嚟開獎喇！"}],
                "_freq": freq,
            })
        clean_rows = [{k: v for k, v in r.items() if not k.startswith("_")} for r in self.rows]
        (self.work / "jobs.json").write_bytes(b'{"fixture":true}')
        (self.work / "render.json").write_bytes(json.dumps(clean_rows, ensure_ascii=False).encode("utf-8"))
        self.marker = self.work / "render-origin.json"
        rgpu.write_json_exclusive(self.marker, {
            "format": "voice-render-1",
            "renderId": "b" * 32,
            "model": "cosy-yue-fixture",
            "jobsSha256": rgpu.sha256_bytes((self.work / "jobs.json").read_bytes()),
            "renderSha256": rgpu.sha256_bytes((self.work / "render.json").read_bytes()),
            "batch": None,
        })

    def make_args(self, **overrides):
        defaults = dict(
            work=self.work,
            backend="cosyvoice2-yue",
            model_dir=self.model_dir,
            input_dir=None,
            source_map=None,
            anchor_dir=self.anchor_dir,
            device="cuda",
            seed=42,
            target_lufs=-16.0,
            split_languages=False,
            rvc_pitch=7.0,
            rvc_formant=0.45,
            rvc_f0_method="rmvpe",
            rvc_index_rate=0.5,
            dry_run=False,
            anchors_only=False,
            audit=False,
            limit=None,
        )
        return argparse.Namespace(**{**defaults, **overrides})

    def test_invalid_wav_rejected_before_hashing(self):
        path = self.root / "invalid.wav"
        make_sine_wav(path, 24000, 1, 440, dur_s=0.1)
        raw = path.read_bytes()
        self.assertEqual(len(raw), 44 + 2400 * 2)
        for data, message in ((raw[:-2], "Truncated WAV"), (b"not wave data", "Invalid or truncated WAV"),
                              (b"RIFF", "Invalid or truncated WAV")):
            path.write_bytes(data)
            with self.subTest(message=message), patch.object(rgpu, "sha256_bytes") as digest:
                with self.assertRaisesRegex(ValueError, message):
                    rgpu.verify_wav_mono_24k_pcm16(path)
                digest.assert_not_called()

    def test_exclusive_writers_clean_up_partial_writes(self):
        create = tempfile.NamedTemporaryFile

        def interrupted_file(**kwargs):
            tmp = create(**kwargs)
            write = tmp.write

            def partial(raw):
                write(raw[:3])
                raise KeyboardInterrupt

            tmp.write = partial
            return tmp

        for name, writer, data in (
            ("anchor.wav", rgpu.write_wav_mono_24k_pcm16, np.ones(10) * 0.1),
            ("proof.json", rgpu.write_json_exclusive, {"valid": True}),
        ):
            path = self.work / name
            with self.subTest(name=name):
                with patch.object(tempfile, "NamedTemporaryFile", interrupted_file), self.assertRaises(KeyboardInterrupt):
                    writer(path, data)
                self.assertFalse(path.exists())
                self.assertEqual(list(self.work.rglob("*.tmp")), [])

    def test_exclusive_fallback_rechecks_destination(self):
        path = self.work / "proof.json"

        def competing_writer(src, dst):
            dst.write_bytes(b"other")
            raise OSError("links unsupported")

        with patch.object(os, "link", competing_writer), self.assertRaises(FileExistsError):
            rgpu.write_json_exclusive(path, {})
        self.assertEqual(path.read_bytes(), b"other")
        with patch.object(os, "link", side_effect=OSError):
            rgpu.write_json_exclusive(self.work / "new.json", {})
        self.assertEqual((self.work / "new.json").read_bytes(), b"{}")
        self.assertEqual(list(self.work.rglob("*.tmp")), [])

    def _render_fixture(self):
        signal = 0.1 * np.sin(2 * np.pi * 440 * np.arange(14400) / 24000)
        backend = SimpleNamespace(synthesize=Mock(return_value=(signal, 24000)), needs_anchor_synth=False)
        self.enterContext(patch.object(rgpu, "load_backend", return_value=backend))
        return backend

    def test_failed_origin_replace_is_retryable(self):
        self._render_fixture()
        original = self.marker.read_bytes()
        replace = Path.replace

        def fail_origin(tmp, dst):
            if dst == self.marker:
                raise OSError("origin replace failed")
            return replace(tmp, dst)

        with patch.object(Path, "replace", fail_origin), self.assertRaisesRegex(OSError, "origin replace failed"):
            rgpu.run(self.make_args())
        self.assertEqual(self.marker.read_bytes(), original)
        self.assertIsNone(rgpu.load_origin(self.work)["batch"])
        self.assertFalse((self.work / "render-receipts").exists())
        self.assertEqual(list(self.work.rglob("*.tmp")), [])
        self.assertEqual(rgpu.run(self.make_args())["pending"], 0)

    def test_committed_origin_recovers_missing_receipts_only_for_empty_takes(self):
        self._render_fixture()
        receipts = self.work / "render-receipts"
        mkdir = Path.mkdir

        def interrupt(path, *args, **kwargs):
            if path == receipts:
                raise KeyboardInterrupt
            return mkdir(path, *args, **kwargs)

        with patch.object(Path, "mkdir", interrupt), self.assertRaises(KeyboardInterrupt):
            rgpu.run(self.make_args())
        batch = rgpu.load_origin(self.work)["batch"]
        self.assertIsNotNone(batch)
        self.assertFalse(receipts.exists())
        for suffix in (".wav", ".segments.json"):
            stray = self.work / "takes" / (self.rows[0]["takeId"] + suffix)
            stray.write_bytes(b"unverified")
            with self.assertRaisesRegex(ValueError, "Unverified or changed WAV"):
                rgpu.pending_rows(self.work, self.rows, batch)
            stray.unlink()
        self.assertEqual(rgpu.run(self.make_args())["pending"], 0)
        self.assertTrue(receipts.is_dir())

    def test_receipt_interrupt_rolls_back_measured_take_and_retries(self):
        self._render_fixture()
        plan = self.work / "render.json"
        rows = rgpu.load_plan(self.work)
        doc = rgpu.load_origin(self.work)
        rows[0]["chunks"].append({"lang": "en", "text": "Hello"})
        rows[0]["text"] += "Hello"
        plan.write_bytes(json.dumps(rows).encode())
        doc["renderSha256"] = rgpu.sha256_bytes(plan.read_bytes())
        self.marker.write_bytes(json.dumps(doc).encode())
        args = self.make_args(split_languages=True)
        takes = self.work / "takes"
        receipts = self.work / "render-receipts"
        link = os.link

        def interrupt(tmp, dst):
            if dst.parent == receipts:
                self.assertEqual(len(list(takes.glob("*.wav"))), 1)
                self.assertEqual(len(list(takes.glob("*.segments.json"))), 1)
                raise KeyboardInterrupt
            link(tmp, dst)

        with patch.object(os, "link", interrupt), self.assertRaises(KeyboardInterrupt):
            rgpu.run(args)
        self.assertEqual(list(takes.iterdir()), [])
        self.assertEqual(list(receipts.iterdir()), [])
        self.assertEqual(list(self.work.rglob("*.tmp")), [])
        self.assertEqual(rgpu.run(args)["pending"], 0)
        self.assertEqual(len(list(takes.glob("*.segments.json"))), 1)

    def test_changed_anchor_prevents_any_take_publication(self):
        backend = self._render_fixture()
        rgpu.run(self.make_args(anchors_only=True))
        ref = self.work / "anchors" / rgpu.anchor_name(self.rows[0]["voiceId"])
        original = ref.read_bytes()

        def change_reference(*args):
            ref.write_bytes(b"changed")
            return backend.synthesize.return_value

        backend.synthesize.side_effect = change_reference
        with patch.object(os, "link") as publish:
            with self.assertRaisesRegex(ValueError, "Voice reference changed during rendering"):
                rgpu.run(self.make_args())
            publish.assert_not_called()
        self.assertEqual(list((self.work / "takes").iterdir()), [])
        self.assertEqual(list((self.work / "render-receipts").iterdir()), [])
        self.assertEqual(list(self.work.rglob("*.tmp")), [])
        ref.write_bytes(original)
        backend.synthesize.side_effect = None
        self.assertEqual(rgpu.run(self.make_args())["pending"], 0)


    def test_gpu_backend_enforces_24k_mono_lufs_before_hashing_and_provenance(self):
        def fake_synth(text, instruction, key, ref=None, row=None):
            # Return stereo-like / quiet 48 kHz audio to verify 24 kHz mono resampling + -16 LUFS normalization
            freq = 440.0 if (row and row["voiceId"] == "female_lively") else 220.0
            t = np.arange(int(48000 * 0.6), dtype=np.float64) / 48000.0
            sig = (0.04 * np.sin(2.0 * math.pi * freq * t)).astype(np.float32)
            return sig, 48000

        fake_backend = SimpleNamespace(rate=48000, synthesize=fake_synth, needs_anchor_synth=False)
        with patch.object(rgpu, "load_backend", return_value=fake_backend):
            summary = rgpu.run(self.make_args(limit=1))
            self.assertEqual(summary["completedNow"], 1)
            self.assertEqual(summary["pending"], 1)

            # Verify first take is mono 24 kHz PCM16 normalized near -16 LUFS and receipt matches final bytes
            wav0 = self.work / "takes" / f"{self.rows[0]['takeId']}.wav"
            proof0 = self.work / "render-receipts" / f"{self.rows[0]['takeId']}.json"
            info0 = rgpu.verify_wav_mono_24k_pcm16(wav0)
            self.assertEqual((info0["rate"], info0["channels"], info0["sampwidth"]), (24000, 1, 2))
            sig0, sr0 = rgpu.read_wav_float32(wav0)
            self.assertEqual(sr0, 24000)
            lufs0 = rgpu.measure_lufs(sig0, 24000)
            self.assertAlmostEqual(lufs0, -16.0, delta=1.5)

            rec0 = json.loads(proof0.read_bytes())
            self.assertEqual(rec0["lufsAfter"], lufs0)
            self.assertEqual(rec0["truePeakDbtp"], rgpu.audio_levels(sig0, sr0)["truePeakDbtp"])
            self.assertEqual(rec0["format"], "voice-take-1")
            self.assertEqual(rec0["sha256"], info0["sha256"])
            self.assertEqual(rec0["batchSha256"], rgpu.sha256_bytes(self.marker.read_bytes()))

            # Changing backend or target_lufs on resume is strictly rejected!
            with self.assertRaises(ValueError):
                rgpu.run(self.make_args(backend="qwen3-tts"))
            with self.assertRaises(ValueError):
                rgpu.run(self.make_args(target_lufs=-18.0))

            # Resume finishes remaining take cleanly
            res2 = rgpu.run(self.make_args())
            self.assertEqual(res2["completedNow"], 1)
            self.assertEqual(res2["pending"], 0)

        # Read-only provenance audit succeeds
        audit = rgpu.run(self.make_args(audit=True))
        self.assertEqual(audit["completed"], 2)
        self.assertEqual(audit["pending"], 0)
        self.assertEqual(audit["sampleRate"], 24000)

        # Post-hoc tampering with a WAV fails audit immediately
        orig = wav0.read_bytes()
        make_sine_wav(wav0, 24000, 1, 880.0, 0.5, 0.2)
        with self.assertRaises(ValueError):
            rgpu.run(self.make_args(audit=True))
        wav0.write_bytes(orig)

    def test_transcript_required_and_bound_to_mood_reference(self):
        path = self.anchor_dir / "female_lively.txt"
        path.unlink()
        for backend in ("qwen3-tts", "cosyvoice2-yue"):
            with self.assertRaisesRegex(ValueError, "anchor-text"):
                rgpu.run(self.make_args(backend=backend))
        path.write_text("   ", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "anchor-text"):
            rgpu.run(self.make_args(backend="qwen3-tts"))
        mood = "female_lively:neutral"
        ref = self.root / "approved.wav"
        make_sine_wav(ref, 24000, 1, 500)
        transcript = self.root / "approved.txt"
        transcript.write_text("你好！", encoding="utf-8")
        args = self.make_args(backend="qwen3-tts", anchor=[f"{mood}={ref}"],
                              anchor_text=["female_lively=早晨"], anchor_text_file=[f"{mood}={transcript}"])
        first = rgpu.compute_config_sha(args)
        calls = []

        def synth(text, instruction, key, ref, row):
            calls.append((ref.name, row["anchorText"]))
            return rgpu.read_wav_float32(ref)

        with patch.object(rgpu, "load_backend", return_value=SimpleNamespace(synthesize=synth)):
            rgpu.run(args)
        self.assertEqual(calls, [("female_lively.neutral.wav", "你好！"), ("male_host.wav", "大家好！")])
        batch = json.loads(self.marker.read_bytes())["batch"]
        self.assertEqual(batch["anchorTextSha256"][mood], rgpu.sha256_bytes("你好！".encode()))
        self.assertEqual(batch["configSha256"], first)
        receipt = self.work / "render-receipts" / (self.rows[0]["takeId"] + ".json")
        self.assertEqual(json.loads(receipt.read_bytes())["anchorSha256"], batch["anchors"][mood])
        transcript.write_text("晚上好", encoding="utf-8")
        self.assertNotEqual(first, rgpu.compute_config_sha(args))
        with self.assertRaisesRegex(ValueError, "configSha256"):
            rgpu.run(args)

    def test_qwen_base_reuses_prompts_and_respects_direct_signature(self):
        calls = []

        class Base:
            def get_supported_languages(self):
                return ["Chinese", "Auto"]

            def create_voice_clone_prompt(self, ref_audio, ref_text):
                calls.append((ref_audio, ref_text))
                return "prompt"

            def generate_voice_clone(self, text, language, voice_clone_prompt, **kwargs):
                return text, language, voice_clone_prompt, kwargs

        ref = self.anchor_dir / "female_lively.wav"
        clone = rgpu.qwen_clone(Base())
        for line in ("一", "二"):
            self.assertEqual(clone(line, ref, "早晨"), (line, "Auto", "prompt", {}))
        self.assertEqual(calls, [(str(ref), "早晨")])

        class Direct:
            def generate_voice_clone(self, text, ref_audio, ref_text):
                return text, ref_audio, ref_text

        self.assertEqual(rgpu.qwen_clone(Direct())("三", ref, "大家好"), ("三", str(ref), "大家好"))

    def test_cosyvoice_unavailable_devices_fail_before_construction(self):
        factory = Mock()
        torch = Mock(backends=None)
        torch.cuda.is_available.return_value = False
        modules = {"torch": torch, "cosyvoice.cli.cosyvoice": SimpleNamespace(CosyVoice2=factory, CosyVoice3=factory)}
        with patch.dict(sys.modules, modules):
            for backend in ("cosyvoice2-yue", "cosyvoice3-yue"):
                for device in ("cuda", "mps"):
                    with self.subTest(backend=backend, device=device):
                        with self.assertRaisesRegex(ValueError, f"--device {device} but .* is unavailable"):
                            rgpu.load_backend(self.make_args(backend=backend, device=device))
        factory.assert_not_called()

    def test_cosyvoice_rejects_silent_device_changes(self):
        torch = Mock()
        torch.cuda.is_available.return_value = True
        factory = Mock()
        modules = {"torch": torch, "cosyvoice.cli.cosyvoice": SimpleNamespace(CosyVoice2=factory, CosyVoice3=factory)}
        with patch.dict(sys.modules, modules):
            for backend in ("cosyvoice2-yue", "cosyvoice3-yue"):
                for requested, actual in (("cuda", "cpu"), ("cpu", "cuda:0")):
                    param = SimpleNamespace(device=actual)
                    for model in (SimpleNamespace(model=param), SimpleNamespace(device=actual),
                                  SimpleNamespace(parameters=lambda: iter([param]))):
                        with self.subTest(backend=backend, requested=requested, model=model):
                            factory.return_value = model
                            with self.assertRaisesRegex(RuntimeError, f"instead of requested --device '{requested}'"):
                                rgpu.load_backend(self.make_args(backend=backend, device=requested))

    def test_cosyvoice_passes_explicit_device_and_accepts_matching_placement(self):
        torch = Mock()
        torch.cuda.is_available.return_value = True
        devices = []

        def factory(model_dir, *, device, **kwargs):
            devices.append(device)
            return SimpleNamespace(model=SimpleNamespace(device=actual))

        modules = {"torch": torch, "cosyvoice.cli.cosyvoice": SimpleNamespace(CosyVoice2=factory, CosyVoice3=factory)}
        with patch.dict(sys.modules, modules):
            for backend in ("cosyvoice2-yue", "cosyvoice3-yue"):
                for requested, actual in (("cpu", "cpu"), ("cuda", "cuda:0"), ("cuda", SimpleNamespace(type="cuda"))):
                    with self.subTest(backend=backend, requested=requested, actual=actual):
                        rgpu.load_backend(self.make_args(backend=backend, device=requested))
                        self.assertEqual(devices.pop(), requested)


    def test_cosyvoice_zero_shot_uses_exact_reference_text(self):
        model = Mock(sample_rate=24000)
        tensor = Mock()
        tensor.detach().cpu().numpy.return_value = np.ones(2000)
        model.inference_zero_shot.return_value = [{"tts_speech": tensor}]
        modules = {"torch": Mock(), "cosyvoice.cli.cosyvoice": SimpleNamespace(CosyVoice2=lambda *a, **kw: model)}
        with patch.dict("sys.modules", modules):
            backend = rgpu.load_backend(self.make_args(device="cpu"))
            ref = self.anchor_dir / "female_lively.wav"
            backend.synthesize("好！", "instruction", "key", ref, {"anchorText": "早晨"})
        model.inference_zero_shot.assert_called_once_with("好！", "早晨", str(ref), stream=False, text_frontend=False)

    def test_chunk_cantonese_text(self):
        self.assertEqual(rgpu.chunk_cantonese_text("  大家好！ "), ["大家好！"])
        clauses = ["甲" * 20 + "，", "乙" * 22 + "！", "丙" * 25 + "、", "丁" * 18 + "?"]
        chunks = rgpu.chunk_cantonese_text("".join(clauses))
        self.assertEqual(chunks, [clauses[0] + clauses[1], clauses[2] + clauses[3]])
        self.assertTrue(all(len(chunk) <= 45 for chunk in chunks))
        self.assertEqual(rgpu.chunk_cantonese_text("好" * 99), ["好" * 45, "好" * 45, "好" * 9])
        with self.assertRaises(ValueError):
            rgpu.chunk_cantonese_text("好", 0)

    def test_chunk_boundaries_and_punctuation(self):
        chunk = rgpu.chunk_cantonese_text
        for text in ("", "  ", "！", "…！？"):
            self.assertEqual(chunk(text), [])
        self.assertEqual(chunk("好" * 45 + "！再見"), ["好" * 45, "再見"])
        self.assertEqual(chunk("好！！再見", 3), ["好！！", "再見"])
        self.assertEqual(chunk("大家 Hello world", 7), ["大家", "Hello", "world"])
        self.assertEqual(chunk("大家Hello你好", 5), ["大家", "Hello", "你好"])
        self.assertEqual(chunk("abcdefgh", 4), ["abcd", "efgh"])
        self.assertEqual(chunk("好， Hi  Ben！"), ["好， Hi  Ben！"])

    def test_cosyvoice3_yaml_frontend_and_cantonese_instruction(self):
        args = self.make_args(backend="cosyvoice3-yue", cosy_no_frontend=False)
        cfg = self.model_dir / "cosyvoice3.yaml"
        cfg.write_bytes(b"v1")
        before = rgpu.compute_config_sha(args)
        cfg.write_bytes(b"v2")
        after = rgpu.compute_config_sha(args)
        self.assertNotEqual(before, after)
        args.cosy_no_frontend = True
        self.assertNotEqual(after, rgpu.compute_config_sha(args))
        ref = self.anchor_dir / "female_lively.wav"
        ref.with_suffix(".txt").unlink()
        self.assertEqual(rgpu.anchor_inputs(args, self.rows)[1], {})
        model = Mock(sample_rate=24000)
        model.inference_instruct2.return_value = [{"tts_speech": np.ones(12000)}]
        factory = Mock(return_value=model)
        modules = {"torch": Mock(), "cosyvoice.cli.cosyvoice": SimpleNamespace(AutoModel=factory)}
        with patch.dict("sys.modules", modules):
            for disabled in (False, True):
                args.cosy_no_frontend = disabled
                backend = rgpu.load_backend(args)
                factory.assert_called_with(model_dir=str(self.model_dir))
                backend.synthesize("你好", "instruction", "key", ref)
                torch = modules["torch"]
                torch.cuda.manual_seed_all.assert_called_with(torch.manual_seed.call_args.args[0])
                model.inference_instruct2.assert_called_with(
                    "你好", "You are a helpful assistant. 请用广东话表达。<|endofprompt|>", str(ref),
                    stream=False, text_frontend=not disabled,
                )

    def test_hk_speaker_collision_and_opt_in(self):
        cli = ["--work", str(self.work), "--backend", "hk-qwen3-tts", "--dry-run"]
        args = rgpu.build_parser().parse_args(cli)
        with self.assertRaisesRegex(ValueError, "--hk-voice-speaker.*--allow-shared-hk-speaker"):
            rgpu.run(args)
        args.model_dir = self.model_dir
        with self.assertRaisesRegex(ValueError, "same HK speaker"):
            rgpu.compute_config_sha(args)
        args = rgpu.build_parser().parse_args(cli + ["--allow-shared-hk-speaker"])
        with self.assertWarnsRegex(UserWarning, "intentionally share"):
            self.assertTrue(rgpu.run(args)["dryRun"])

    def test_hk_speaker_validation_and_single_default(self):
        args = self.make_args(backend="hk-qwen3-tts")
        self.assertEqual(rgpu._resolve_hk_speakers(args, self.rows[:1]), {"female_lively": rgpu.HK_SPEAKER})
        for entries in (["male_host"], ["male_host= "], ["unknown=x"], ["male_host=x", "male_host=y"]):
            args.hk_voice_speaker = entries
            with self.subTest(entries=entries), self.assertRaises(ValueError):
                rgpu._resolve_hk_speakers(args, self.rows)
        args.hk_speaker = " "
        args.hk_voice_speaker = ["male_host=x"]
        with self.assertRaisesRegex(ValueError, "--hk-speaker"):
            rgpu._resolve_hk_speakers(args, self.rows)
        args.hk_voice_speaker.append("female_lively=y")
        self.assertEqual(rgpu._resolve_hk_speakers(args, self.rows), {"female_lively": "y", "male_host": "x"})

    def test_hk_qwen_custom_speaker_and_stitching(self):
        args = rgpu.build_parser().parse_args([
            "--work", str(self.work), "--backend", "hk-qwen3-tts", "--model-dir", str(self.model_dir),
            "--hk-voice-speaker", "male_host=hk_voice_456",
        ])
        self.assertEqual(args.hk_speaker, "hk_voice_343")
        self.assertIsNone(args.max_duration_sec)
        original = rgpu.compute_config_sha(args)
        args.hk_voice_speaker = ["male_host=hk_voice_789"]
        self.assertNotEqual(original, rgpu.compute_config_sha(args))
        args.hk_voice_speaker = ["male_host=hk_voice_456"]
        args.allow_shared_hk_speaker = True
        self.assertNotEqual(original, rgpu.compute_config_sha(args))
        args.allow_shared_hk_speaker = False
        args.hk_speaker = "hk_voice_123"
        self.assertNotEqual(original, rgpu.compute_config_sha(args))
        args.hk_speaker = "hk_voice_343"
        (self.model_dir / "config.json").write_bytes(b"{}")
        changed = rgpu.compute_config_sha(args)
        self.assertNotEqual(original, changed)
        (self.model_dir / "adapter_config.json").write_bytes(b"{}")
        self.assertNotEqual(changed, rgpu.compute_config_sha(args))

        torch, factory = Mock(), Mock()
        model = factory.from_pretrained.return_value
        samples = np.pad(np.full(4800, 0.25), 2400)
        model.generate_custom_voice.return_value = ([samples], 24000)
        modules = {"torch": torch, "qwen_tts": SimpleNamespace(Qwen3TTSModel=factory)}
        with patch.dict("sys.modules", modules):
            backend = rgpu.load_backend(args)
        self.assertFalse(backend.needs_anchor_synth)
        factory.from_pretrained.assert_called_once_with(
            str(self.model_dir), dtype=torch.bfloat16, device_map="cuda", attn_implementation="sdpa",
            local_files_only=True,
        )
        chunks = ["大家好" * 10 + "！", "早晨" * 12 + "。"]
        audio, rate = backend.synthesize("".join(chunks), "", "key")
        self.assertEqual(model.generate_custom_voice.call_args_list, [
            call(text=[chunk], speaker=["hk_voice_343"], language=["chinese"]) for chunk in chunks
        ])
        self.assertEqual(rate, 24000)
        length = 4800 + 2 * 960
        self.assertEqual(len(audio), 2 * length + 2160)
        self.assertFalse(audio[length:length + 2160].any())
        self.assertEqual(np.count_nonzero(audio), 9600)
        for key, row, expected in (("male_host:42", None, "hk_voice_456"),
                                   ("key", self.rows[1], "hk_voice_456"),
                                   ("male_host:42", self.rows[0], "hk_voice_343")):
            backend.synthesize("好", "", key, row=row)
            self.assertEqual(model.generate_custom_voice.call_args.kwargs["speaker"], [expected])
        with self.assertRaisesRegex(ValueError, "No speakable text chunks"):
            backend.synthesize("！", "", "key")

    def test_hk_qwen_workspace_needs_no_supplied_anchor(self):
        args = self.make_args(backend="hk-qwen3-tts", anchor_dir=None, hk_voice_speaker=["male_host=x"])

        def synthesize(text, instruction, key, ref=None, row=None):
            freq = 220 + ord(text[0]) % 300
            return 0.1 * np.sin(2 * np.pi * freq * np.arange(14400) / 24000), 24000

        backend = SimpleNamespace(synthesize=synthesize, needs_anchor_synth=False)
        with patch.object(rgpu, "load_backend", return_value=backend):
            self.assertEqual(rgpu.run(args)["completedNow"], 2)
            self.assertEqual(rgpu.run(args)["pending"], 0)
        self.assertEqual(rgpu.audit_workspace(self.work)["completed"], 2)

    def test_duration_ceiling_and_runaway_before_publication(self):
        self.assertEqual(rgpu.max_allowed_duration_sec("短句"), 18.0)
        self.assertAlmostEqual(rgpu.max_allowed_duration_sec(" 字\n" * 25), 35.5)
        self.assertEqual(rgpu.max_allowed_duration_sec("字" * 100), 60.0)
        self.assertEqual(rgpu.max_allowed_duration_sec("句", 12.5), 12.5)
        self.assertIsNone(rgpu.max_allowed_duration_sec("句", 0))
        for invalid in (-1, math.nan, math.inf):
            with self.assertRaises(ValueError):
                rgpu.max_allowed_duration_sec("句", invalid)
        args = self.make_args()
        backend = Mock()
        backend.synthesize.return_value = (np.ones(38 * 24000), 24000)
        with patch.object(rgpu, "load_backend", return_value=backend):
            with self.assertRaisesRegex(ValueError, r"38\.000s.*18\.000s"):
                rgpu.run(args)
        self.assertEqual(list((self.work / "takes").iterdir()), [])
        self.assertEqual(list((self.work / "render-receipts").iterdir()), [])

    def test_duration_override_applies_to_joined_tts_only(self):
        args = self.make_args(split_languages=True, max_duration_sec=1.0)
        row = dict(self.rows[0], chunks=[{"lang": "yue", "text": "早晨"}, {"lang": "en", "text": "Hi"}])
        backend = Mock()
        backend.synthesize.return_value = (np.sin(np.arange(14400) * 0.1), 24000)
        with patch.object(rgpu, "load_plan", return_value=[row]), patch.object(rgpu, "load_backend", return_value=backend):
            with self.assertRaisesRegex(ValueError, r"1\.200s.*1\.000s"):
                rgpu.run(args)
            self.assertFalse(list((self.work / "takes").iterdir()))
            args.max_duration_sec = 0
            self.assertEqual(rgpu.run(args)["completedNow"], 1)

    def test_native_voxcpm_checkpoint_fallback(self):
        model = Mock()
        model.tts_model.sample_rate = 48000
        model.generate.return_value = np.ones(4800)

        class Native:
            @staticmethod
            def from_pretrained(path, device, optimize, load_denoiser):
                return model

        modules = {"torch": Mock(), "voxcpm": SimpleNamespace(VoxCPM=Native)}
        with patch.dict("sys.modules", modules):
            backend = rgpu.load_backend(self.make_args(backend="voxcpm2-cuda"))
            ref = self.anchor_dir / "male_host.wav"
            audio, rate = backend.synthesize("好", "粵語", "key", ref)
        self.assertEqual((len(audio), rate), (4800, 48000))
        self.assertEqual(model.generate.call_args.kwargs["reference_wav_path"], str(ref))

    def test_gguf_detection_command_hash_and_output(self):
        binary = self.root / "llama-tts.exe"
        model = self.model_dir / "VoxCPM2.gguf"
        projector = self.model_dir / "mmproj-test.gguf"
        args = self.make_args(backend="voxcpm2-cuda", llama_bin=binary, limit=1)
        self.assertIsNone(rgpu.gguf_assets(self.make_args(backend="voxcpm2-cuda")))
        for path in (binary, model, projector):
            path.write_bytes(b"fixture")
        self.assertEqual(rgpu.gguf_assets(args), (binary, model, projector))
        default = self.root / "artifacts/tts-models/llama-cuda/llama-tts.exe"
        default.parent.mkdir(parents=True)
        default.write_bytes(b"fixture")
        with patch.object(rgpu, "__file__", str(self.root / "server/scripts/render_voice_gpu.py")):
            self.assertEqual(rgpu.gguf_assets(self.make_args(backend="voxcpm2-cuda")), (default, model, projector))
        for path in (binary, model, projector):
            before = rgpu.compute_config_sha(args)
            path.write_bytes(b"changed")
            self.assertNotEqual(before, rgpu.compute_config_sha(args))

        def fake_run(cmd, **kwargs):
            self.assertTrue(kwargs["check"])
            self.assertFalse(kwargs.get("shell"))
            make_sine_wav(Path(cmd[-1]), 48000, 2, 330)

        with patch.object(rgpu.subprocess, "run", side_effect=fake_run) as run:
            rgpu.run(args)
            cmd = run.call_args.args[0]
            row = self.rows[0]
            seed = int(rgpu.sha256_bytes((row["takeId"] + ":42").encode())[:7], 16)
            self.assertEqual(cmd, [str(binary), "-m", str(model), "-mm", str(projector), "-ngl", "99",
                                   "--tts-speaker-file", str(self.work / "anchors/female_lively.wav"),
                                   "--seed", str(seed), "-p", f"({row['instruction']}){row['text']}", "-o", cmd[-1]])
            self.assertFalse(Path(cmd[-1]).exists())
            self.assertEqual(rgpu.audit_workspace(self.work)["outOfTolerance"], [])
            args.device = "cpu"
            rgpu.load_backend(args).synthesize("好", "粵語", "test")
            cmd = run.call_args.args[0]
            self.assertEqual(cmd[cmd.index("-ngl") + 1], "0")
            self.assertNotIn("--tts-speaker-file", cmd)

    def test_enforce_offline_env_restored_after_teardown(self):
        os.environ["HF_HUB_OFFLINE"] = "0"
        os.environ.pop("MODELSCOPE_CACHE", None)
        case = RenderVoiceGpuTest()
        try:
            case.setUp()
            rgpu._enforce_offline_env()
            self.assertEqual(os.environ["HF_HUB_OFFLINE"], "1")
            self.assertEqual(os.environ["MODELSCOPE_CACHE"], "")
        finally:
            case.doCleanups()
        self.assertEqual(os.environ["HF_HUB_OFFLINE"], "0")
        self.assertNotIn("MODELSCOPE_CACHE", os.environ)

    def test_high_crest_pcm16_loudness_and_true_peak(self):
        x = _make_high_crest_signal()
        self.assertGreater(20 * np.log10(np.max(abs(x)) / np.sqrt(np.mean(x*x))), 18)
        limited, stats = rgpu.normalize_lufs(x)
        path = self.root / "limited.wav"
        rgpu.write_wav_mono_24k_pcm16(path, limited)
        pcm, rate = rgpu.read_wav_float32(path)
        self.assertEqual(stats["lufsAfter"], rgpu.measure_lufs(pcm, rate))
        self.assertAlmostEqual(stats["lufsAfter"], -16, delta=1)
        self.assertLessEqual(stats["truePeakDbtp"], -1)

    @unittest.skipUnless(_has_scipy_resample(), "scipy required")
    def test_high_crest_true_peak_matches_scipy_resample_poly(self):
        from scipy.signal import resample_poly

        limited, stats = rgpu.normalize_lufs(_make_high_crest_signal())
        path = self.root / "limited.wav"
        rgpu.write_wav_mono_24k_pcm16(path, limited)
        pcm, _ = rgpu.read_wav_float32(path)
        peak = 20 * math.log10(np.max(np.abs(resample_poly(pcm, 4, 1))))
        self.assertAlmostEqual(stats["truePeakDbtp"], peak, places=5)

    def test_audit_rejects_pending_takes(self):
        def synth(text, instruction, key, ref, row):
            return rgpu.read_wav_float32(ref)

        with patch.object(rgpu, "load_backend", return_value=SimpleNamespace(synthesize=synth)):
            rgpu.run(self.make_args(limit=1))
        with self.assertRaisesRegex(ValueError, "1 of 2 takes pending"):
            rgpu.run(self.make_args(audit=True))
        result = subprocess.run([sys.executable, "-B", "-X", "utf8", rgpu.__file__,
                                 "--work", str(self.work), "--audit"], capture_output=True, timeout=60)
        self.assertEqual(result.returncode, 1)
        self.assertIn(b"pending", result.stderr)
        summary = json.loads(result.stdout)
        self.assertEqual(summary["pending"], 1)
        self.assertEqual(summary["outOfTolerance"], [])

    def test_ffmpeg_subprocess_timeouts(self):
        rgpu._has_rubberband.cache_clear()
        self.addCleanup(rgpu._has_rubberband.cache_clear)
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("ffmpeg", 15)) as run:
            with self.assertRaisesRegex(RuntimeError, "ffmpeg filter probe timed out after 15s"):
                rgpu._has_rubberband("ffmpeg")
            self.assertEqual(run.call_args.kwargs["timeout"], 15)
        with (patch.object(rgpu, "_ffmpeg_path", return_value="ffmpeg"),
              patch.object(rgpu, "_has_rubberband", return_value=True),
              patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("ffmpeg", 120)) as run):
            with self.assertRaisesRegex(RuntimeError, "ffmpeg DSP shift timed out after 120s"):
                rgpu._ffmpeg_shift(np.zeros(2400), 24000, 1.1, 1.0)
            self.assertEqual(run.call_args.kwargs["timeout"], 120)

    def test_hk_qwen_model_safetensors_provenance(self):
        args = self.make_args(backend="hk-qwen3-tts", anchor_dir=None, hk_voice_speaker=["male_host=x"])
        weights = self.model_dir / "model.safetensors"
        previous = rgpu.compute_config_sha(args)
        for content in (b"one", b"two", b"two!", (2).to_bytes(8, "little") + b"{}" + bytes(9 << 20)):
            weights.write_bytes(content)
            current = rgpu.compute_config_sha(args)
            self.assertNotEqual(current, previous)
            os.utime(weights, (1000000000, 1000000000))
            self.assertEqual(rgpu.compute_config_sha(args), current)
            previous = current
        self.assertEqual(rgpu._safetensors_fingerprint(weights)["mode"], "header+sample")
        for offset in (8, 100, weights.stat().st_size // 2, -1):
            with weights.open("r+b") as stream:
                stream.seek(offset, os.SEEK_END if offset < 0 else os.SEEK_SET)
                stream.write(b"x")
            current = rgpu.compute_config_sha(args)
            self.assertNotEqual(current, previous)
            previous = current
        with weights.open("r+b") as stream:
            stream.write(bytes(8))  # Invalid header length uses the first two MiB.
        previous = rgpu.compute_config_sha(args)
        with weights.open("r+b") as stream:
            stream.seek(1500000)
            stream.write(b"x")
        self.assertNotEqual(rgpu.compute_config_sha(args), previous)
        weights.write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "Empty weights"):
            rgpu.compute_config_sha(args)

    def test_hk_qwen_sharded_and_adapter_provenance(self):
        args = self.make_args(backend="hk-qwen3-tts", anchor_dir=None, hk_voice_speaker=["male_host=x"])
        previous = rgpu.compute_config_sha(args)
        for name in ("model.safetensors.index.json", "model-02.safetensors", "model-01.safetensors",
                     "adapter_model.safetensors"):
            for content in (b"{}", b"{ }"):
                (self.model_dir / name).write_bytes(content)
                current = rgpu.compute_config_sha(args)
                self.assertNotEqual(current, previous)
                previous = current

    def test_audit_rejects_quiet_take_with_valid_sha(self):
        def synth(text, instruction, key, ref, row):
            return rgpu.read_wav_float32(ref)

        with patch.object(rgpu, "load_backend", return_value=SimpleNamespace(synthesize=synth)):
            rgpu.run(self.make_args())
        take = self.rows[0]["takeId"]
        wav = self.work / "takes" / f"{take}.wav"
        make_sine_wav(wav, 24000, 1, 220, amp=0.12)
        proof = self.work / "render-receipts" / f"{take}.json"
        data = json.loads(proof.read_bytes())
        data["sha256"] = rgpu.audio_sha(wav)
        proof.write_text(json.dumps(data), encoding="utf-8")
        args = rgpu.build_parser().parse_args(["--work", str(self.work), "--audit"])
        self.assertEqual(args.lufs_tolerance, 1.5)
        self.assertEqual(rgpu.audit_workspace(self.work)["outOfTolerance"], [take])
        with self.assertRaisesRegex(ValueError, take):
            rgpu.run(args)
        args.lufs_tolerance = 10
        self.assertFalse(rgpu.run(args)["outOfTolerance"])

    def test_rvc_checkpoint_resolution_and_weight_provenance(self):
        self.enterContext(patch.object(rgpu, "_dsp_engine_provenance", return_value="parselmouth"))
        args = self.make_args(backend="human-rvc", input_dir=self.root)
        with self.assertRaisesRegex(ValueError, "Missing RVC"):
            rgpu.compute_config_sha(args)
        first = self.model_dir / "a.pth"
        first.write_bytes(b"first")
        self.assertEqual(rgpu._resolve_rvc_checkpoint(self.model_dir, None), first)
        selected = self.model_dir / "b.onnx"
        selected.write_bytes(b"second")
        with self.assertRaisesRegex(ValueError, "Ambiguous RVC checkpoints.*--rvc-checkpoint"):
            rgpu.compute_config_sha(args)
        args.rvc_checkpoint = selected
        self.assertEqual(rgpu._resolve_rvc_checkpoint(self.model_dir, selected), selected)
        original = rgpu.compute_config_sha(args)
        first.write_bytes(b"unused")
        self.assertEqual(original, rgpu.compute_config_sha(args))
        selected.write_bytes(b"edited")
        self.assertNotEqual(original, rgpu.compute_config_sha(args))
        for invalid in (self.model_dir / "config.json", self.root / "absent.pth",
                        Path("https://example.invalid/voice.pth"), Path("//server/share/model.pth")):
            with self.assertRaises(ValueError):
                rgpu._resolve_rvc_checkpoint(self.model_dir, invalid)

    def test_rvc_native_and_ignored_kwargs_formant(self):
        selected = self.root / "voice.pth"
        selected.write_bytes(b"weights")
        args = self.make_args(backend="human-rvc", input_dir=self.root, rvc_checkpoint=selected)
        row = self.rows[0]
        make_sine_wav(self.root / f"{row['takeId']}.wav", 24000, 1, 330)
        converter = Mock()
        converter.infer_file.side_effect = lambda src, dest: make_sine_wav(Path(dest), 24000, 1, 220)
        modules = {"rvc_python.infer": SimpleNamespace(RVCInference=Mock(return_value=converter))}
        with patch.dict("sys.modules", modules), patch.object(rgpu, "_apply_formant_shift") as shift:
            shift.return_value = np.zeros(14400)
            backend = rgpu.load_backend(args)
            converter.load_model.assert_called_once_with(str(selected))
            self.assertNotIn("formant_shift", converter.set_params.call_args.kwargs)
            audio, rate = backend.synthesize("", "", "key", row=row)
            self.assertIs(audio, shift.return_value)
            shift.assert_called_once()
            self.assertEqual(shift.call_args.args[1:], (24000, 0.45))
            shift.reset_mock()
            received = []

            def native(*, formant_shift, **kwargs):
                received.append(formant_shift)

            converter.set_params = native
            rgpu.load_backend(args).synthesize("", "", "key", row=row)
            self.assertEqual(received, [0.45])
            shift.assert_not_called()

    def test_rvc_formant_engine_provenance(self):
        (self.model_dir / "voice.pth").write_bytes(b"weights")
        args = self.make_args(backend="human-rvc", input_dir=self.root)
        hashes = set()
        for engine, rubberband, expected in (("parselmouth", False, "parselmouth"),
                                             ("ffmpeg", True, "ffmpeg+rubberband"),
                                             ("ffmpeg", False, "ffmpeg+scipy")):
            with (patch.object(rgpu, "_dsp_engine", return_value=engine),
                  patch.object(rgpu, "_ffmpeg_path", return_value="ffmpeg"),
                  patch.object(rgpu, "_has_rubberband", return_value=rubberband)):
                self.assertEqual(rgpu._dsp_engine_provenance(), expected)
                hashes.add(rgpu.compute_config_sha(args))
        self.assertEqual(len(hashes), 3)
        args.rvc_formant = 0.0
        with patch.object(rgpu, "_dsp_engine", side_effect=AssertionError):
            self.assertNotIn(rgpu.compute_config_sha(args), hashes)

    def test_dsp_engine_dependencies_and_dry_run(self):
        (self.model_dir / "voice.pth").write_bytes(b"weights")
        with (patch.dict("sys.modules", {"parselmouth": None, "scipy.signal": None}),
              patch.object(rgpu, "_ffmpeg_path", return_value="ffmpeg"),
              patch.object(rgpu, "_has_rubberband", return_value=False) as rubberband):
            with self.assertRaisesRegex(ValueError, "requires scipy"):
                rgpu._dsp_engine()
            for backend in ("mascot-dsp", "human-rvc"):
                args = self.make_args(backend=backend, input_dir=self.root, dry_run=True)
                with self.subTest(backend=backend), self.assertRaisesRegex(ValueError, "requires scipy"):
                    rgpu.run(args)
            with patch.object(rgpu, "_has_scipy_envelope", return_value=True):
                self.assertEqual(rgpu._dsp_engine(), "ffmpeg")
            rubberband.return_value = True
            self.assertEqual(rgpu._dsp_engine(), "ffmpeg")

    def test_mascot_transform_required_and_hashed(self):
        args = self.make_args(backend="mascot-dsp", model_dir=None, input_dir=self.root,
                              mascot_pitch=0.0, mascot_formant=0.0)
        with self.assertRaisesRegex(ValueError, "non-zero"):
            rgpu.compute_config_sha(args)
        for pitch, formant in ((0, 0), (0.49, -0.049), (13, 0.35), (6, -2.1)):
            with self.assertRaises(ValueError):
                rgpu._apply_mascot_dsp(np.ones(24000), 24000, pitch, formant)
        args.mascot_pitch = 6.5
        with patch.object(rgpu, "_dsp_engine", return_value="ffmpeg") as engine, \
                patch.object(rgpu, "_ffmpeg_path", return_value="ffmpeg"), \
                patch.object(rgpu, "_has_rubberband", return_value=True):
            pitch_only = rgpu.compute_config_sha(args)
            args.mascot_formant = 0.35
            both = rgpu.compute_config_sha(args)
            self.assertNotEqual(pitch_only, both)
            args.mascot_pitch = 7.0
            higher = rgpu.compute_config_sha(args)
            self.assertNotEqual(both, higher)
            engine.return_value = "parselmouth"
            self.assertNotEqual(higher, rgpu.compute_config_sha(args))

    def test_parselmouth_mascot_sets_range_and_median(self):
        sound = Mock()
        original = np.ones(12000, dtype=np.float32) * 0.1
        result = SimpleNamespace(values=[-original])
        praat = Mock()
        praat.call.side_effect = [200.0, result]
        module = SimpleNamespace(Sound=Mock(return_value=sound), praat=praat)
        with patch.dict("sys.modules", {"parselmouth": module}):
            output = rgpu._apply_mascot_dsp(original, 24000, 6, 0.5)
        sound.to_pitch.assert_called_once_with(pitch_floor=75, pitch_ceiling=600)
        self.assertEqual(praat.call.call_args_list, [
            call(sound.to_pitch.return_value, "Get quantile", 0, 0, 0.5, "Hertz"),
            call(sound, "Change gender", 75, 600, 2 ** 0.25, 200 * 2 ** 0.5, 1.0, 1.0),
        ])
        np.testing.assert_array_equal(output, -original)

        sound.to_pitch.reset_mock()
        praat.call.reset_mock()
        praat.call.side_effect = [result]
        with patch.dict("sys.modules", {"parselmouth": module}):
            formant_only = rgpu._apply_formant_shift(original, 24000, 0.5)
        sound.to_pitch.assert_not_called()
        self.assertEqual(praat.call.call_args_list, [
            call(sound, "Change gender", 75, 600, 2 ** 0.25, 0, 1.0, 1.0),
        ])
        np.testing.assert_array_equal(formant_only, -original)

    @unittest.skipUnless(_has_dsp_backend(), "Requires praat-parselmouth or local ffmpeg")
    def test_real_mascot_dsp_changes_pitch_and_stays_finite(self):
        row = self.rows[0]
        src = self.root / f"{row['takeId']}.wav"
        make_sine_wav(src, 24000, 1, 220.0, dur_s=1.0)
        original, _ = rgpu.read_wav_float32(src)
        args = self.make_args(backend="mascot-dsp", model_dir=None, input_dir=self.root)
        audio, rate = rgpu.load_backend(args).synthesize("", "", "key", row=row)
        self.assertEqual(rate, 24000)
        self.assertTrue(np.isfinite(audio).all())
        self.assertLessEqual(np.max(np.abs(audio)), 1.0)
        self.assertAlmostEqual(len(audio) / rate, 1.0, delta=0.1)
        n = min(len(audio), len(original))
        self.assertGreater(np.mean(np.abs(audio[:n] - original[:n])), 0.01)
        peak_hz = np.argmax(np.abs(np.fft.rfft(audio))) * rate / len(audio)
        self.assertAlmostEqual(peak_hz, 220 * 2 ** (6.5 / 12), delta=8)

    @unittest.skipUnless(_has_dsp_backend(), "Requires praat-parselmouth or local ffmpeg")
    def test_formant_dsp_moves_spectral_peak_without_changing_pitch_grid(self):
        # Harmonics of 100 Hz with a vowel-like envelope centred at 1100 Hz.
        rate = 24000
        frequencies = np.arange(1, 41) * 100
        envelope = 0.08 * np.exp(-((frequencies - 1100) / 210) ** 2)
        tone = np.sin(2 * np.pi * np.arange(rate)[:, None] / rate * frequencies) @ envelope
        modes = []
        if _has_ffmpeg():
            if rgpu._has_scipy_envelope():
                modes.append(False)
            if rgpu._has_rubberband(rgpu._ffmpeg_path()):
                modes.append(True)
        if modes:
            with patch.object(rgpu, "_dsp_engine", return_value="ffmpeg"):
                for rubberband in modes:
                    with self.subTest(rubberband=rubberband), patch.object(rgpu, "_has_rubberband", return_value=rubberband):
                        shifted = rgpu._apply_formant_shift(tone, rate, -1.0)
                        peak = np.argmax(np.abs(np.fft.rfft(shifted))) * rate / len(shifted)
                        self.assertLess(peak, 1000)
                        self.assertAlmostEqual(peak, round(peak / 100) * 100, delta=5)
        else:
            shifted = rgpu._apply_formant_shift(tone, rate, -1.0)
            peak = np.argmax(np.abs(np.fft.rfft(shifted))) * rate / len(shifted)
            self.assertLess(peak, 1000)
            self.assertAlmostEqual(peak, round(peak / 100) * 100, delta=5)

    def test_mascot_rejects_unchanged_dsp_output(self):
        x = np.full(12000, 0.25, dtype=np.float32)
        with patch.object(rgpu, "_dsp_engine", return_value="ffmpeg"), \
                patch.object(rgpu, "_ffmpeg_shift", return_value=x):
            with self.assertRaisesRegex(ValueError, "unchanged"):
                rgpu._apply_mascot_dsp(x, 24000, 6.5, 0.35)

    def test_human_ingest_and_human_rvc_backends(self):
        self.enterContext(patch.object(rgpu, "_dsp_engine_provenance", return_value="parselmouth"))
        # Human ingest directly converts 44.1 kHz stereo native HK Cantonese recordings into verified 24 kHz mono takes
        input_dir = self.root / "human-raw"
        input_dir.mkdir()
        make_sine_wav(input_dir / f"{self.rows[0]['takeId']}.wav", 44100, 2, 330.0, 0.6, 0.05)
        make_sine_wav(input_dir / f"{self.rows[1]['takeId']}.wav", 48000, 1, 210.0, 0.6, 0.05)

        res = rgpu.run(self.make_args(backend="human-ingest", model_dir=None, input_dir=input_dir))
        self.assertEqual(res["completedNow"], 2)
        for row in self.rows:
            wav_p = self.work / "takes" / f"{row['takeId']}.wav"
            info = rgpu.verify_wav_mono_24k_pcm16(wav_p)
            self.assertEqual(info["rate"], 24000)
            self.assertEqual(info["channels"], 1)

        # Validate human-rvc configSha256 captures Pitch (+6..+9), Formant (+0.3..+0.6), and RMVPE
        rvc_dir = self.root / "rvc-model"
        rvc_dir.mkdir()
        (rvc_dir / "config.json").write_bytes(b'{"rvc":"v2"}')
        (rvc_dir / "voice.pth").write_bytes(b"fixture weights")
        sha_a = rgpu.compute_config_sha(self.make_args(
            backend="human-rvc", model_dir=rvc_dir, input_dir=input_dir,
            rvc_pitch=7.0, rvc_formant=0.45, rvc_f0_method="rmvpe",
        ))
        sha_b = rgpu.compute_config_sha(self.make_args(
            backend="human-rvc", model_dir=rvc_dir, input_dir=input_dir,
            rvc_pitch=8.0, rvc_formant=0.45, rvc_f0_method="rmvpe",
        ))
        self.assertNotEqual(sha_a, sha_b)

        # Out-of-range pitch rejected
        with self.assertRaises(ValueError):
            rgpu.compute_config_sha(self.make_args(
                backend="human-rvc", model_dir=rvc_dir, input_dir=input_dir, rvc_pitch=24.0
            ))


if __name__ == "__main__":
    unittest.main()
