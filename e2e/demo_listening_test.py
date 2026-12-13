"""Small synthetic fixture tests. No audio libraries, network, services or browser."""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server" / "scripts"))
try:
    import demo_listening as demo
finally:
    sys.path.pop(0)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


class DemoListeningTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="test-demo-listening-")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.enterContext(patch.object(demo.comparison, "ARTIFACTS", self.root))
        self.enterContext(patch.dict(os.environ))
        self.primary = self.root / demo.SPEECH
        self.backup = self.root / demo.BACKUP
        (self.primary / "names").mkdir(parents=True)
        self.fixture(self.primary)
        self.fixture(self.backup)

    def fixture(self, folder):
        # Stable IDs and opaque, non-playable bytes. Only this temporary root is used.
        primary = folder == self.primary
        ext = "wav" if primary else "mp3"
        meta = dict(schema=1, version=folder.name, demoModel=folder.name, planHash=demo.PLAN,
                    channel="roles" if primary else "edge", model="edge-beats-1" if primary else "edge-neural-24k-legacy",
                    synthetic=True, style="edge-beats" if primary else "original",
                    reviewStatus="synthetic-unreviewed", entries=[])
        for voice in demo.VOICES:
            for scene, (_, key, category, use, text) in demo.SCENES.items():
                if use not in ("pair", "shared", folder.name):
                    continue
                payload = f"TEST ONLY {folder.name} {voice} {key}".encode()
                path = folder / "audio" / (digest(payload) + "." + ext)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(payload)
                if not primary and use == "shared":
                    seed = json.dumps([voice, text], ensure_ascii=False, separators=(",", ":")).encode()
                    (self.primary / "names" / (digest(seed) + ".mp3")).write_bytes(payload)
                meta["entries"].append(dict(key=key, category=category, voiceId=voice, spokenText=text,
                                            text="測試11組，夏天！" if scene == "pronunciation" else text,
                                            pronunciation="夏田" if scene == "pronunciation" else "",
                                            personality="lively", emotion="neutral", ext=ext, sha256=digest(payload),
                                            durationMs=1000 if primary else 1500))
        self.write(folder, meta)

    @staticmethod
    def write(folder, data):
        (folder / "manifest.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

    @staticmethod
    def read(folder):
        return json.loads((folder / "manifest.json").read_bytes())

    def test_inventory_compare_only_matching_claim(self):
        groups = demo.select()
        self.assertEqual(len(groups), 16)
        self.assertEqual(sum(len(g["clips"]) for g in groups), 18)
        for voice in demo.VOICES:
            selected = {g["scene"]: g for g in groups if g["voiceId"] == voice}
            self.assertEqual([k for k, g in selected.items() if g["mode"] == "pair"], ["claim"])
            self.assertEqual([c["label"] for c in selected["claim"]["clips"]], [demo.SPEECH, demo.BACKUP])
            self.assertNotEqual(selected["welcome"]["text"], selected["greeting"]["text"])
            self.assertNotIn("[JA]", selected["welcome"]["text"])
            self.assertEqual(selected["pronunciation"]["text"], "測試11組，夏田！")
            self.assertEqual(selected["pronunciation"]["display"], "測試11組，夏天！")
            for k in ("department", "pronunciation", "english"):
                self.assertEqual([c["label"] for c in selected[k]["clips"]], ["shared"])
            for k in ("award", "prize"):
                self.assertEqual(selected[k]["clips"][0]["label"], demo.BACKUP)

    def test_manifest_identity_script_and_duplicate_rejected(self):
        for key, value in (("synthetic", False), ("planHash", "not-the-example"), ("channel", "edge")):
            doc = self.read(self.primary)
            self.write(self.primary, {**doc, key: value})
            with self.subTest(key=key), self.assertRaises(ValueError):
                demo.select()
            self.write(self.primary, doc)
        pristine = self.read(self.backup)
        for field, value in (("spokenText", "TEST ONLY"), ("durationMs", 1000), ("ext", "wav"),
                             ("sha256", "../invalid")):
            doc = self.read(self.backup)
            row = next(r for r in doc["entries"] if r["key"] == "soundboard_claim_remind")
            row[field] = value
            self.write(self.backup, doc)
            with self.subTest(field=field), self.assertRaises(ValueError):
                demo.select()
            self.write(self.backup, pristine)
        pristine["entries"].append(pristine["entries"][0])
        self.write(self.backup, pristine)
        with self.assertRaises(ValueError):
            demo.select()

    def test_replaced_input_or_shared_origin_rejected(self):
        original = next((self.primary / "names").glob("*.mp3"))
        saved = original.read_bytes()
        original.write_bytes(b"TEST ONLY different origin")
        with self.assertRaisesRegex(ValueError, "共用"):
            demo.select()
        original.write_bytes(saved)
        next((self.backup / "audio").glob("*.mp3")).write_bytes(b"TEST ONLY changed")
        with self.assertRaisesRegex(ValueError, "摘要"):
            demo.select()

    def fake_mix(self, duplicate=False):
        # Track the common attenuation without synthesising or decoding any sound.
        class Signal:
            def __init__(self, clip):
                self.clip = clip

            def __len__(self):
                return self.clip["sourceDurationMs"] * 24

            def __mul__(self, gain):
                return b"TEST ONLY" if duplicate else (self.clip["sourceSha256"] + str(gain)).encode()

        def measure(raw, target):
            self.assertAlmostEqual(target, -23.52)
            return dict(sha256=digest(raw), lufs=target, estimatedTruePeakDb=-1.52)

        self.enterContext(patch.multiple(demo.comparison, create=True, audio_tools=lambda: None,
                          mix=SimpleNamespace(SR=24000, TARGET=-23., CEILING=-1.5,
                                              true_peak=lambda y: -1 if len(y) == 24000 else -6),
                          sf=SimpleNamespace(write=lambda stream, y, *args, **kwargs: stream.write(y)),
                          decode=lambda c: (Signal(c), dict(sourceRate=24000, sourceChannels=1)), measure=measure))

    def test_global_attenuation_single_page_and_preservation(self):
        self.fake_mix()
        output = self.primary / "demo-listening.html"
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(demo.main(["build"]), 0)
            page = output.read_text(encoding="utf-8")
            self.assertEqual(demo.main(["build"]), 1)
            self.assertEqual(output.read_text(encoding="utf-8"), page)
            self.assertEqual(demo.main(["build", "--name", "../outside"]), 1)
        payload = json.loads(page.split('id="data" type="application/json">', 1)[1].split("</script>", 1)[0])
        self.assertEqual(len(payload["media"]), 18)
        self.assertEqual(payload["targetLufs"], -23.52)
        self.assertIn("default-src 'none'", page)
        self.assertIn("onigiri-demo-listening-1", page)
        self.assertNotIn(str(self.root), page)
        self.assertNotIn("fetch(", page)
        self.assertNotIn("localStorage", page)
        self.assertNotIn("approval", page)

    def test_duplicate_render_never_writes_a_page(self):
        self.fake_mix(duplicate=True)
        with self.assertRaisesRegex(ValueError, "相同配平"):
            demo.match(demo.select())
        self.assertFalse(list(self.primary.glob("*.html")))


if __name__ == "__main__":
    unittest.main()
