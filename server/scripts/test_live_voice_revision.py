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
