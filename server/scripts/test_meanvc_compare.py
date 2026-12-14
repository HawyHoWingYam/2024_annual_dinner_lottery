"""Tests use generated sine waves and never require a voice model or a microphone."""
import copy
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

if __package__:
    from . import meanvc_compare as mc
else:
    import meanvc_compare as mc


def rows():
    result = {}
    for key, sha in mc.h.PINS.items():
        voice, scene = key
        base, origin = mc.ANCHORS[voice]
        result[key] = dict(sourceSha256=origin if base == scene else "d"*64,
                           anchorSha256=None if scene == base else origin, sha256=sha)
    return result


class Compare(unittest.TestCase):
    def test_exact_anchors_and_six_performances(self):
        r = rows()
        self.assertEqual(mc.anchors(r), {"female_lively": "female_lively-congrats-whole",
                                         "male_host": "male_host-countdown-whole"})
        for k in r:
            changed = copy.deepcopy(r)
            changed[k]["anchorSha256"] = "a"*64
            with self.assertRaises(ValueError):
                mc.anchors(changed)
        r["female_lively", "congrats"]["sha256"] = "b"*64
        with self.assertRaises(ValueError):
            mc.anchors(r)

    def test_compare_multiple_sources_on_every_line(self):
        runs = list(mc.order())
        self.assertEqual(len(runs), 24)
        self.assertEqual(len({r[0] for r in runs}), 24)
        self.assertEqual({r[1:] for r in runs}, {
            (engine, target, scene, source) for target, scene in mc.h.PINS
            for source in mc.h.ROLES for engine in ("llvc", "meanvc")})

    def test_budget_keeps_a_transient_stall_when_average_passes(self):
        timing = mc.budget([15, 65, 35, 10, 20], 40)
        self.assertEqual(timing["p95Ms"], 65)
        self.assertEqual(timing["misses"], 1)
        self.assertLess(timing["rtf"], 1)
        self.assertEqual((timing["maxLagMs"],timing["finalLagMs"]), (25,0))
        self.assertEqual(mc.budget([70, 60, 50], 40)["finalLagMs"], 60)
        for times in [[], [float("nan")], [float("inf")], [-1.]]:
            with self.assertRaises(ValueError):
                mc.budget(times, 40)

    def test_uses_fresh_chunks_flushes_tail_and_counts_speech_only(self):
        data = np.full(1601, .1, dtype=np.float32)
        class Converter:
            n = 640
            def convert(self, x):
                return x * 2
        signal, timing = mc.render(Converter(), data, np, iter(np.arange(80)*.02).__next__)
        self.assertEqual(timing["frames"], 3)
        self.assertEqual(timing["rtf"], .5)
        self.assertEqual(timing["p95Ms"], 20)
        self.assertTrue(np.array_equal(signal[:1601], data*2))
        self.assertEqual(len(signal), 11*640)
        self.assertFalse(signal[1601:].any())
        for bad in [lambda chunk: chunk.copy(), lambda chunk: chunk[1:], lambda chunk: chunk * np.nan]:
            with self.assertRaises(ValueError):
                mc.render(type("Broken", (), dict(n=640, convert=staticmethod(bad)))(), data, np)

    def test_local_page_has_no_external_audio_and_no_html_injected(self):
        text = mc.page(dict(text="</script><b>"), {"clip":b"test"})
        for forbidden in ("</script><b>", "__MATCH_DATA__", "http:", "https:", "fetch(", "getUserMedia", "localStorage"):
            self.assertNotIn(forbidden, text)
        self.assertIn("media-src data:", text)
        self.assertIn("dGVzdA==",text)
        with tempfile.TemporaryDirectory() as directory, patch.object(mc.h,"ART",Path(directory).resolve()):
            p = mc.h.ART/"voice-match-new"
            self.assertEqual(mc.destination(p),p)
            p.mkdir()
            for bad in [p, mc.h.ART/"other",mc.h.ART.parent/"voice-match-new", p/"voice-match-2"]:
                with self.assertRaises(ValueError):
                    mc.destination(bad)

    def test_matched_files_use_one_target_and_validate_actual_written_bytes(self):
        mc.h.audio_tools()
        ref = mc.h.inputs_names()
        def tone(i):
            x = np.arange(16000)/16000
            return np.asarray((.15+i*.005)*np.sin(2*np.pi*(190+i)*x), dtype=np.float32)
        dry = {k:tone(i) for i,k in enumerate(ref)}
        wet = {row[0]:tone(i+6) for i,row in enumerate(mc.order())}
        cosines = {k:dict.fromkeys(ref, .5) for k in {**dry, **wet}}
        clips, audio, target = mc.matched(dry, wet, dict(cosines=cosines))
        self.assertEqual(len(clips), 30)
        self.assertLessEqual(target, -23)
        for name, clip in clips.items():
            self.assertEqual(clip["sha256"], mc.h.digest(audio[name]))
            self.assertAlmostEqual(clip["matchedLufs"], target, delta=.1)
            self.assertLessEqual(clip["peakDb"], -1.4)
            self.assertEqual(len(clip["waveform"]), 84)
            self.assertTrue(all(2 <= x <= 98 for x in clip["waveform"]))
            with mc.h.mix.sf.SoundFile(io.BytesIO(audio[name])) as f:
                self.assertEqual((f.channels, f.samplerate, f.subtype), (1, 16000, "PCM_16"))
        with self.assertRaises(ValueError):
            mc.matched(dry, {}, dict(cosines=cosines))


if __name__ == "__main__":
    unittest.main()
