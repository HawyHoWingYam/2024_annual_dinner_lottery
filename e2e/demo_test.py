"""Offline fixture tests for demo.py. No Chromium, hardware or network needed."""
import io
import math
import struct
import unittest
import wave

from demo import ROLES, VOICES, check_index, check_signal


def pcm(hz):
    data = io.BytesIO()
    with wave.open(data, "wb") as out:
        out.setparams((1, 2, 24000, 0, "NONE", "PCM"))
        out.writeframes(b"".join(struct.pack("<h", int(9000 * math.sin(2 * math.pi * hz * i / 24000)))
                                 for i in range(24000)))
    return data.getvalue()


def item(key, selection, number, name=False):
    voice, trait, mood = selection
    return dict(key=key, voiceId=voice, personality=trait, emotion=mood, ext="wav",
                takeId=str(number), sha256=f"{number:064x}", category="award-winner" if name else "soundboard",
                timingSource="estimated" if name else "measured")


def fixture():
    roles = [item(str(i), selection, j * 11 + i % 11)
             for j, selection in enumerate(sorted(ROLES)) for i in range(22)]
    names = [item(str(i), (voice, "lively", "neutral"), 770 + j * 16 + i % 16, name=True)
             for j, voice in enumerate(VOICES) for i in range(20)]
    return roles + names


class DemoChecks(unittest.TestCase):
    def test_440_hz_burst_and_silence_cannot_pass_as_demo_recordings(self):
        with self.assertRaisesRegex(AssertionError, "440 Hz"):
            check_signal(pcm(440))
        with self.assertRaisesRegex(AssertionError, "silent"):
            check_signal(pcm(0))
        self.assertLess(check_signal(pcm(250)), 0.01)

    def test_role_matrix_rejects_missing_slots_or_repeated_takes(self):
        entries = fixture()
        roles, names = check_index(entries)
        self.assertEqual(len(roles), 70)
        self.assertEqual(len(names), 2)
        with self.assertRaises(AssertionError):
            check_index(entries[:-1])
        entries[0]["sha256"] = entries[1]["sha256"]
        with self.assertRaises(AssertionError):
            check_index(entries)

    def test_reading_cannot_depend_on_the_selected_emotion(self):
        entries = fixture()
        entries[-1]["emotion"] = "touched"
        with self.assertRaises(AssertionError):
            check_index(entries)


if __name__ == "__main__":
    unittest.main()
