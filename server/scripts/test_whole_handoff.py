"""Pure metadata/decision tests. No audio, model, user data, browser or subprocess."""
import copy
import unittest
from unittest.mock import patch

if __package__:
    from . import whole_handoff as h
else:
    import whole_handoff as h


def fixture():
    rows, entries = [], []
    for i, ((role, scene), sha) in enumerate(h.PINS.items()):
        take = dict(voiceId=role, scene=scene, sha256=sha, personality="lively", emotion="excited",
                    engine="VoxCPM2", durationMs=3500, takeId=f"example-{i}",
                    sourceSha256=f"{i+1:064x}", anchorSha256=None if i%3 == 0 else rows[i-i%3]["sourceSha256"])
        entries.append(dict(**take, key="soundboard_"+scene, category="soundboard", ext="wav",
                            text=h.LINES[scene], spokenText=h.LINES[scene]))
        rows.append(take)
    return dict(schema=1, version=h.VERSION, demoModel=h.VERSION, synthetic=True, channel="roles",
                reviewStatus="synthetic-unreviewed", entries=entries,
                whole=dict(baseVersion="demo-speech-v1", replacements=rows))


class HandoffTests(unittest.TestCase):
    def test_six_pinned_in_any_order(self):
        doc = fixture()
        doc["whole"]["replacements"].reverse()
        rows = h.validate(doc)
        self.assertEqual(set(rows), set(h.PINS))
        self.assertEqual(len(set(h.inputs_names())), 6)
        self.assertEqual(len(set(h.PINS.values())), 6)
        refs = h.references(rows)
        self.assertTrue(refs["distinct"])
        for r in h.ROLES:
            self.assertTrue(refs["roles"][r]["shared"])
            self.assertEqual(refs["roles"][r]["anchorScene"], "countdown")

    def test_changed_reference_is_reported_not_concealed(self):
        rows = h.validate(fixture())
        voice, other = h.ROLES
        rows[voice, "bonus_hype"]["anchorSha256"] = rows[other, "countdown"]["sourceSha256"]
        refs = h.references(rows)
        self.assertFalse(refs["distinct"])
        self.assertFalse(refs["roles"][voice]["shared"])
        self.assertIsNone(refs["roles"][voice]["anchorScene"])
        self.assertTrue(refs["roles"][other]["shared"])

    def test_unknown_external_reference_marked_unconfirmed(self):
        rows = h.validate(fixture())
        for row in rows.values():
            row["anchorSha256"] = "a"*64
        summary = h.references(rows)
        self.assertFalse(summary["distinct"])
        for role in h.ROLES:
            self.assertTrue(summary["roles"][role]["shared"])
            self.assertIsNone(summary["roles"][role]["anchorScene"])

    def test_wrong_manifest_voice_or_text_is_rejected(self):
        base = fixture()
        for modify in (
            lambda d: d.update(synthetic=False),
            lambda d: d.update(reviewStatus="approved"),
            lambda d: d["entries"][0].update(spokenText="另一句"),
            lambda d: d["entries"][0].update(voiceId=h.ROLES[1]),
            lambda d: d["entries"].append(d["entries"][0]),
            lambda d: d["whole"]["replacements"].pop(),
            lambda d: d["whole"]["replacements"][1].update(d["whole"]["replacements"][0]),
            lambda d: d["whole"]["replacements"][0].update(anchorSha256="../bad"),
            lambda d: d["whole"]["replacements"][0].update(personality="warm"),
        ):
            with self.subTest(change=modify), self.assertRaises(ValueError):
                doc = copy.deepcopy(base)
                modify(doc)
                h.validate(doc)
        # Rehashing a substituted WAV and setting both hashes is still rejected.
        for row in (base["entries"][0], base["whole"]["replacements"][0]):
            row["sha256"] = "e"*64
        with self.assertRaises(ValueError):
            h.validate(base)

    def test_media_is_bounded_to_six_exact_names_and_hashes(self):
        data = h.json.dumps(fixture()).encode()
        def read(path, limit):
            return {"manifest.json": data, "synthetic.only": h.digest(data).encode()}.get(path.name, b"wrong")
        with patch.object(h, "bounded", side_effect=read) as mock, self.assertRaises(ValueError):
            h.sources()
        self.assertEqual(mock.call_count, 3)
        self.assertEqual(mock.call_args.args[0], h.SOURCE / "audio" / (next(iter(h.PINS.values()))+".wav"))

    def test_level_matching_has_one_shared_peak_safe_target(self):
        a = dict(lufs=-22.9, estimatedTruePeakDb=-7)
        b = dict(lufs=-27.2, estimatedTruePeakDb=-3.5)
        self.assertEqual(h.level_target([a]), -23)
        target = h.level_target([a,b])
        self.assertAlmostEqual(target, -25.2)
        for row in (a,b):
            self.assertLessEqual(row["estimatedTruePeakDb"]+target-row["lufs"], -1.5)

    def test_fixed_preview_only_boosts_converted_samples_by_target_role(self):
        for target, gain in (("female_lively", 4.0), ("male_host", 4.5)):
            for source in (None, *h.ROLES):
                with self.subTest(target=target, source=source):
                    clip = dict(target=target, source=source, estimatedTruePeakDb=-10, matchedGainDb=2.9)
                    if source:
                        clip["deltaLu"] = -5.25
                    before = dict(clip)
                    actual = h.fixed_preview(clip)
                    self.assertEqual(clip, before)
                    self.assertEqual(actual["fixedGainDb"], gain if source else 0)
                    self.assertEqual(actual["fixedPeakDb"], -10 + (gain if source else 0))
                    self.assertEqual(actual["fixedDeltaLu"], gain - 5.25 if source else None)

    def test_timbre_comparison_excludes_same_scene_from_both_groups(self):
        female, male = h.ROLES
        distances = {h.key_for(role, scene): score for role, score in ((female,.55), (male,.15))
                     for scene in ("congrats", "bonus_hype")}
        item = h.cosine_stats("sample", female, "countdown", {"sample": distances})
        self.assertEqual(item, {"target": .55, "opposite": .15, "margin": .4})
        self.assertEqual(h.cosine_stats("sample", male, "countdown", {"sample": distances})["margin"], -.4)

    def test_all_handoffs_use_target_level_and_input_timing(self):
        # Dictionaries stand in for signals. No numerical or sound libraries loaded.
        female, male = h.ROLES
        dry = {h.key_for(r,s): dict(lufs=-21 if r==female else -25, onsetMs=40 if r==female else 110,
                                    estimatedTruePeakDb=-6) for r,s in h.PINS}
        wet = {h.key_for(r,s,src): dict(lufs=-24, onsetMs=130, estimatedTruePeakDb=-7)
               for r,s in h.PINS for src in h.ROLES}
        with patch.object(h, "mix", create=True), patch.object(h, "measure", lambda x, m: x), \
             patch.object(h, "worklet_output", lambda x: x), patch.object(h, "wav", lambda x, rate: b"fixture"):
            clips, target, files, raw = h.collect(dry, wet, {})
        self.assertEqual((len(clips), len(files), len(raw), target), (18, 18, 12, -23))
        self.assertEqual(sum(c["fixedGainDb"]==0 for c in clips.values()), 6)
        self.assertEqual(sum(c["fixedGainDb"]==4 for c in clips.values()), 6)
        self.assertEqual(sum(c["fixedGainDb"]==4.5 for c in clips.values()), 6)
        self.assertEqual(set(files.values()) | set(raw.values()), {b"fixture"})
        sample = clips[h.key_for(female, "countdown", male)]
        self.assertEqual((sample["deltaLu"], sample["onsetDeltaMs"]), (-3, 20))
        self.assertEqual((sample["matchedGainDb"], sample["fixedDeltaLu"]), (1, 1))
        sample = clips[h.key_for(male, "countdown", female)]
        self.assertEqual((sample["deltaLu"], sample["onsetDeltaMs"]), (1, 90))
        self.assertEqual((sample["matchedGainDb"], sample["fixedDeltaLu"]), (1, 5.5))

    def test_stage_contract_and_isolated_page(self):
        settings = h.stage_settings()
        self.assertEqual(settings["master"], 1)
        self.assertEqual(settings["compressor"]["threshold"], -6)
        self.assertEqual(h.BLOCK * 1000 / h.RATE, 26)
        html = h.page({"text": "</script><other>"}, {})
        self.assertIn("connect-src 'none'", html)
        self.assertNotIn("</script><other>", html)
        self.assertNotIn("__WHOLE_DATA__", html)
        for feature in ("getUserMedia", "fetch(", "XMLHttpRequest", "WebSocket", "localStorage"):
            self.assertNotIn(feature, html)
        self.assertIn("角色補償只供比較", html)
        for element in ("input", "role", "sequence", "raw", "matched", "compensated", "fixedDelta",
                        "stage", "anchors", "stop"):
            self.assertIn('id="'+element+'"', html)

    def test_cannot_write_outside_new_dedicated_folder(self):
        for name in ("elsewhere", "whole-handoff-", "whole-handoff-a/child", "../whole-handoff-a"):
            with self.assertRaises(ValueError):
                h.destination(h.ART/name)
        with patch.object(h.Path, "exists", return_value=True), self.assertRaises(ValueError):
            h.destination(h.ART/"whole-handoff-existing")


if __name__ == "__main__":
    unittest.main()
