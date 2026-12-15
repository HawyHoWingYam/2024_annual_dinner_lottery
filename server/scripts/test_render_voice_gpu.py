"""Unit tests for render_voice_gpu.py (H3 6-step provenance, -16 LUFS, 24 kHz mono, GPU & human-RVC backends)."""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import math
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import wave

import numpy as np

if __package__:
    from . import render_voice_gpu as rgpu
else:
    import render_voice_gpu as rgpu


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
        path.write_text("   ")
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

    def test_high_crest_pcm16_loudness_and_true_peak(self):
        t = np.arange(48000) / 24000
        x = (0.05 + 0.035 * np.sin(2 * np.pi * 4 * t)) * np.sin(2 * np.pi * 205 * t)
        x[1200::3500] = 0.99
        self.assertGreater(20 * np.log10(np.max(abs(x)) / np.sqrt(np.mean(x*x))), 18)
        limited, stats = rgpu.normalize_lufs(x)
        path = self.root / "limited.wav"
        rgpu.write_wav_mono_24k_pcm16(path, limited)
        pcm, rate = rgpu.read_wav_float32(path)
        self.assertEqual(stats["lufsAfter"], rgpu.measure_lufs(pcm, rate))
        self.assertAlmostEqual(stats["lufsAfter"], -16, delta=1)
        self.assertLessEqual(stats["truePeakDbtp"], -1)
        try:
            from scipy.signal import resample_poly
        except ImportError:
            return
        peak = 20 * math.log10(np.max(np.abs(resample_poly(pcm, 4, 1))))
        self.assertAlmostEqual(stats["truePeakDbtp"], peak, places=5)

    def test_audit_rejects_quiet_take_with_valid_sha(self):
        def synth(text, instruction, key, ref, row):
            return rgpu.read_wav_float32(ref)

        with patch.object(rgpu, "load_backend", return_value=SimpleNamespace(synthesize=synth)):
            rgpu.run(self.make_args(limit=1))
        take = self.rows[0]["takeId"]
        wav = self.work / "takes" / f"{take}.wav"
        make_sine_wav(wav, 24000, 1, 220, amp=0.12)
        proof = self.work / "render-receipts" / f"{take}.json"
        data = json.loads(proof.read_bytes())
        data["sha256"] = rgpu.audio_sha(wav)
        proof.write_text(json.dumps(data))
        args = rgpu.build_parser().parse_args(["--work", str(self.work), "--audit"])
        self.assertEqual(args.lufs_tolerance, 1.5)
        self.assertEqual(rgpu.audit_workspace(self.work)["outOfTolerance"], [take])
        with self.assertRaisesRegex(ValueError, take):
            rgpu.run(args)
        args.lufs_tolerance = 10
        self.assertFalse(rgpu.run(args)["outOfTolerance"])

    def test_human_ingest_and_human_rvc_backends(self):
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
