"""Profile identity is independent of display names and filesystem paths."""
import unittest
from unittest.mock import Mock

try:
    if __package__:
        from . import live_voice as voice
    else:
        import live_voice as voice
except ModuleNotFoundError as exc:
    if exc.name.split(".")[0] not in {"numpy", "onnxruntime", "soundfile", "websockets"}:
        raise
    raise unittest.SkipTest("Requires the local LLVC environment") from exc


class ProfileRevisionTests(unittest.TestCase):
    def test_verified_graph_ratio_and_reference_colour_determine_revision(self):
        revision = voice.profile_revision("a" * 64, 1, None)
        self.assertRegex(revision, r"^[0-9a-f]{64}$")
        self.assertEqual(revision, voice.profile_revision("a" * 64, 1.0, None))
        self.assertNotEqual(revision, voice.profile_revision("b" * 64, 1, None))
        self.assertNotEqual(revision, voice.profile_revision("a" * 64, 0.9, None))
        self.assertNotEqual(revision, voice.profile_revision("a" * 64, 1, "male_host"))

    def test_health_exposes_stable_per_voice_and_combined_digests(self):
        session = Mock()
        session.get_outputs.return_value = [Mock(shape=[1, 1, 416])]
        profiles = {key: (session, ratio, key, voice.profile_revision("a" * 64, ratio, key))
                    for key, ratio in voice.PITCH.items()}
        health = voice.health_status(profiles, True)
        self.assertEqual(health["profileRevisions"], {key: row[3] for key, row in profiles.items()})
        self.assertRegex(health["profileRevision"], r"^[0-9a-f]{64}$")
        reordered = voice.health_status(dict(reversed(list(profiles.items()))), True)
        self.assertEqual(health["profileRevision"], reordered["profileRevision"])

    def test_meanvc_steps_models_and_embedding_isolate_trim(self):
        base = voice.meanvc_revision(2, "a"*64, "b"*64)
        self.assertEqual(base, voice.meanvc_revision(2, "a"*64, "b"*64))
        for args in ((1, "a"*64, "b"*64), (2, "c"*64, "b"*64), (2, "a"*64, "c"*64)):
            self.assertNotEqual(base, voice.meanvc_revision(*args))

    def test_rvc_pitch_formant_and_graph_isolate_trim(self):
        spec = dict(format="rvc-onnx-v1", sha256="a"*64, pitchShift=7., formantShift=.4, f0Method="rmvpe",
                    blockSize=640, crossfadeMs=20, extraContextMs=160, indexRate=0., speakerId=0, modelSampleRate=16000)
        revision = voice.rvc_engine.profile_revision(spec)
        self.assertEqual(voice.rvc_tuning(spec), dict(pitchShift=7., formantShift=.4,
                                                     f0Method="rmvpe", format="rvc-onnx-v1"))
        for applied in (True, False):
            tuning = voice.rvc_tuning(spec, applied)
            self.assertIs(tuning["formantApplied"], applied)
            self.assertEqual(voice.rvc_engine.profile_revision({**spec, **tuning}), revision)
        for key, value in dict(sha256="b"*64, pitchShift=6., formantShift=.5, hubert={"sha256": "a"*64}).items():
            self.assertNotEqual(revision, voice.rvc_engine.profile_revision({**spec, key: value}))

    def test_rvc_formant_summary_requires_every_voice_to_report(self):
        for flags in ((True,), (False,), (True, False), (True, None), (False, 1)):
            with self.subTest(flags=flags):
                profiles = {str(i): voice.VoiceProfile(
                    "RVC", "CUDAExecutionProvider", 640, "CUDA", "b"*64, Mock(),
                    tuning=None if flag is None else {"formantApplied": flag})
                    for i, flag in enumerate(flags)}
                status = voice.health_status(profiles, False)
                for key, profile in profiles.items():
                    self.assertEqual(status["tuning"][key], profile.tuning)
                if all(isinstance(flag, bool) for flag in flags):
                    self.assertIs(status["formantApplied"], all(flags))
                else:
                    self.assertNotIn("formantApplied", status)

    def test_health_provider_for_gpu_and_legacy_tuples(self):
        session = Mock()
        session.get_outputs.return_value = [Mock(shape=[1, 1, 416])]
        for size in (2, 3, 4):
            row = (session, 1., None, "a"*64)[:size]
            self.assertEqual(voice.health_status({"male_host": row}, False)["provider"], "CPUExecutionProvider")
        for engine in ("RVC", "MeanVC2"):
            row = voice.VoiceProfile(engine, "CUDAExecutionProvider", 640, "CUDA", "b"*64, Mock())
            status = voice.health_status({"male_host": row}, False)
            self.assertEqual(status["provider"], "CUDAExecutionProvider")
            self.assertIsNone(status["referenceGraphSha256"])
