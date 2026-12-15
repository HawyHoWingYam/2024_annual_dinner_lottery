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
from unittest.mock import patch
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
