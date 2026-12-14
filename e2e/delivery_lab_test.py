"""Local fixtures for the Cantonese listening lab. No model, DSP package or network."""
import contextlib
import io
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch
import wave

SCRIPTS = Path(__file__).resolve().parents[1]/"server/scripts"
sys.path.insert(0, str(SCRIPTS))
try:
    import delivery_lab as lab
finally:
    sys.path.pop(0)

cosy = lab.cosy
base = lab.base


def wav(peak=640, frames=12000, rate=24000):
    data = io.BytesIO()
    with wave.open(data, "wb") as stream:
        stream.setparams((1, 2, rate, 0, "NONE", ""))
        stream.writeframes(struct.pack("<hh", peak, -peak) * (frames//2))
    return data.getvalue()


class DeliveryLab(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory(prefix="delivery-test-only-"))
        self.root = Path(tmp).resolve()
        self.out = self.root/"cosy3-demo-01"
        self.enterContext(patch.object(base, "ART", self.root))
        self.enterContext(patch.object(base, "sources", return_value=({}, {}, "fixed-reference")))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.out.mkdir()
        self.audio = wav()
        self.item = dict(**cosy.line(base.ROLES[0], "congrats", "directed", 42),
                         **cosy.examine(self.audio), seconds=3.14)
        self.path = self.out/self.item["path"]
        self.path.write_bytes(self.audio)
        self.doc = dict(format=cosy.FORMAT, model=cosy.REPOSITORY, revision=cosy.REVISION,
                        synthetic=True, source="fixed-reference", threads=3, loadSec=.35, clips=[self.item])
        self.write()

    def write(self, **replace):
        doc = {**self.doc, **replace}
        doc["id"] = base.digest(json.dumps(doc, sort_keys=True).encode())
        (self.out/"manifest.json").write_text(json.dumps(doc), encoding="utf-8")
        return doc

    def test_dry_run_pins_distinct_same_speaker_references_without_importing_model(self):
        result = io.StringIO()
        with contextlib.redirect_stdout(result), patch.object(cosy, "engine") as engine:
            cosy.main(["--out", str(self.root/"cosy3-demo-new"), "--dry-run"])
            engine.assert_not_called()
        self.assertFalse((self.root/"cosy3-demo-new").exists())
        jobs = json.loads(result.getvalue())
        self.assertEqual(len(jobs), 6)
        self.assertEqual({(j["voiceId"], j["scene"]) for j in jobs}, set(base.PINS))
        for j in jobs:
            self.assertNotEqual(j["anchor"], j["scene"])
            self.assertEqual(j["anchorSha256"], base.PINS[j["voiceId"], j["anchor"]])
            self.assertEqual(j["text"], base.LINES[j["scene"]])
            self.assertIn("广东话", j["instruction"])
            self.assertEqual(j["style"], "directed")
        self.assertNotEqual(jobs[0]["instruction"], jobs[1]["instruction"])

    def test_normalized_reading_keeps_the_canonical_transcript(self):
        for voice, scene in base.PINS:
            job = cosy.line(voice, scene, "hk", 38)
            self.assertEqual(job["text"],base.LINES[scene])
            self.assertEqual(job["reading"],cosy.READINGS[scene])
            self.assertIn("广东话",job["instruction"])
        self.write(clips=[{**self.item,"style":"hk","reading":"new"}])
        with self.assertRaises(ValueError):
            cosy.load_verified(self.out)

    def test_clip_count_format_and_real_samples(self):
        self.assertEqual(cosy.examine(self.audio)["durationMs"], 500)
        for data in (wav(0), wav(48), wav(frames=1000), wav(rate=22050), self.audio[:-4]):
            with self.assertRaises(ValueError):
                cosy.examine(data)
        self.assertEqual(cosy.load_verified(self.out)["clips"], [self.item])
        self.path.write_bytes(wav(peak=180))
        with self.assertRaises(ValueError):
            cosy.load_verified(self.out)

    def test_rehashed_manifest_still_requires_synthetic_job_and_original_script(self):
        for update in (dict(clips=[]), dict(clips=[self.item]*2), dict(synthetic=False),
                       dict(model="other"), dict(threads=True), dict(source="other"), dict(revision="new"),
                       dict(loadSec=-1), dict(unknown="field")):
            self.write(**update)
            with self.assertRaises(ValueError):
                cosy.load_verified(self.out)
        for changed in (dict(path="other.wav"), dict(text="改稿"), dict(voiceId="other"),
                        dict(anchor="congrats"), dict(anchorSha256="0"*64), dict(style="other"),
                        dict(instruction="extra"), dict(seconds=float("nan")), dict(seconds=True),
                        dict(seed=-3), dict(seed=True), dict(durationMs=490)):
            self.write(clips=[{**self.item, **changed}])
            with self.assertRaises(ValueError):
                cosy.load_verified(self.out)
        self.write()
        doc = json.loads((self.out/"manifest.json").read_bytes())
        doc["clips"][0]["seed"] = 17
        (self.out/"manifest.json").write_text(json.dumps(doc), encoding="utf-8")
        with self.assertRaises(ValueError):
            cosy.load_verified(self.out)

    def test_check_model_files_before_import_and_never_overwrite(self):
        test_file = self.root/"pipeline.py"
        test_file.write_bytes(b"marker")
        with patch.object(cosy, "MODEL", self.root), patch.object(cosy, "FILES", {"pipeline.py":base.digest(b"marker")}):
            cosy.check_models()
            test_file.write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "Changed"):
                cosy.engine(2)
        for path in (self.root/"delivery-lab-01", self.root/"nested"/self.out.name):
            with self.assertRaises(ValueError):
                cosy.destination(path)
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            cosy.main(["--out", str(self.out), "--dry-run"])
        self.assertEqual(self.path.read_bytes(), self.audio)
        with self.assertRaises(ValueError):
            lab.build(self.root/"delivery-lab-01", [], [])

    def test_collect_complete_selected_pairs_and_replace_only_the_same_role_and_scene(self):
        keys = list(base.PINS)
        def read(path):
            items = keys if path.name=="all" else keys[:1]
            for key in items:
                yield key, ("words", ["a", "b"], path.name)
            if path.name=="duplicate":
                yield keys[0], ("words", ["c", "d"], "duplicate")

        chosen = lab.collect([Path("all"),Path("extra")], read, base.LINES)
        self.assertEqual(list(chosen), keys)
        self.assertEqual([v[2] for v in chosen.values()], ["extra"] + ["all"]*5)
        for names in (["extra"], ["duplicate"], ["all", "all"], ["all","extra","all"]):
            with self.assertRaises(ValueError):
                lab.collect(list(map(Path, names)), read, base.LINES)

    def test_multiple_take_flags_extend_in_order(self):
        with patch.object(lab, "build") as build:
            lab.main(["--out","out","--cosy","a","b","--challenge","c","--cosy","x","--challenge","y","z"])
        build.assert_called_once_with(Path("out"), list(map(Path, "abx")), list(map(Path, "cyz")), None)
        with patch.object(lab, "build") as build:
            lab.main(["--out","out","--automatic","a","b","--automatic","y","z"])
        build.assert_called_once_with(Path("out"), None, None, list(map(Path, "abyz")))

    def test_lab_pairs_never_pass_the_three_version_review_or_inject_markup(self):
        self.assertEqual(lab.collect(None, lab.synthetic_pairs, base.LINES), {})
        with patch.object(lab.compare, "match_audio") as mix, self.assertRaises(ValueError):
            lab.compare.match_group((base.ROLES[0], "congrats"), "恭喜",
                                    [dict(kind="whole", label=v) for v in ("A", "B")], {})
        mix.assert_not_called()
        html = lab.page(dict(line="</script><p>測試</p>"), {}).decode()
        self.assertNotIn("</script><p>測試", html)
        self.assertIn(r"\u003c/script>", html)
        self.assertNotIn("{{PAYLOAD}}", html)
        with self.assertRaises(ValueError):
            lab.page(dict(value=float("nan")), {})


if __name__ == "__main__":
    unittest.main()
