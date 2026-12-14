"""Test the private preview archive with invented data and no rehearsal materials."""
import base64
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
import sys
import tempfile
import unittest
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
try:
    import rehearsal_preview as preview
finally:
    sys.path.pop(0)

room = preview.room


class PreviewTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="preview-TEST-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.out = "onigiri-preview-test.zip"
        self.show = "run-whole42"
        self.folders = {**room.EXTRA, "showcase":self.show}
        html = room.render_html(room.TEMPLATE.read_text("utf-8"), self.folders,
                                extra=True, hardware=True, audition=True)
        menu = room.LocalLinks()
        menu.feed(html)
        menu.close()
        for name in menu.files | {"activity.json", "listening-whole/vote-1.json", "demo-speech-v1/audio/private.wav"}:
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"TEST ONLY")
        self.page = self.root / room.EXTRA_NAME
        self.page.write_bytes(html.encode("utf-8"))
        for whole in (False, True):
            takes = {}
            if whole:
                slots = product(preview.SCENES[1:], preview.VOICES, ["lively"], ["excited"], "AB")
            else:
                slots = product(preview.SCENES, preview.VOICES, preview.STYLES, preview.MOODS)
            for slot in slots:
                name = "/".join(slot)
                key = name.removesuffix("/A")
                takes[name] = {"sha":sha256(key.encode()).hexdigest()}
            data = dict(id="onigiri_mc", kind="whole" if whole else "speech", takes=takes)
            if whole:
                data["extra"] = True
            player = self.root / (preview.WHOLE if whole else preview.SPEECH)
            player.write_text('<script type="application/json" id="data">' + json.dumps(data) + '</script>', "utf-8")
            for k, name in preview.take_files(player.read_text("utf-8"), whole).items():
                self.media = self.root / name
                self.media.parent.mkdir(parents=True, exist_ok=True)
                self.media.write_bytes(k.removesuffix("/A").encode())

    def test_only_linked_sources_and_verified_media(self):
        n, path = preview.build(self.root, self.show, self.out)
        self.assertEqual(n, 23 + 420 + 10 + 2)
        with ZipFile(path) as bundle:
            self.assertEqual(len(bundle.namelist()), n+1)
            self.assertEqual(bundle.read(room.EXTRA_NAME), self.page.read_bytes())
            self.assertNotIn("activity.json", bundle.namelist())
            self.assertNotIn("listening-whole/vote-1.json", bundle.namelist())
            self.assertNotIn("demo-speech-v1/audio/private.wav", bundle.namelist())
            for line in bundle.read("SHA256SUMS.txt").decode().splitlines():
                digest, name = line.split("  ")
                self.assertEqual(sha256(bundle.read(name)).hexdigest(), digest)
        with self.assertRaises(FileExistsError):
            preview.build(self.root, self.show, self.out)

    def test_reject_changed_file_before_export(self):
        for show, name in [("../test", self.out), (self.show, "../"+self.out)]:
            with self.assertRaises(ValueError):
                preview.build(self.root, show, name)
        self.media.write_bytes(b"different")
        with self.assertRaisesRegex(ValueError, "錯誤音檔"):
            preview.build(self.root, self.show, self.out)
        self.assertFalse((self.root / self.out).exists())

    def test_old_room_cannot_supply_links_or_change_output(self):
        expected = self.page.read_bytes()
        stale = expected + b'<a href="activity.json">TEST</a>'
        self.page.write_bytes(stale)
        n, path = preview.build(self.root, self.show, self.out)
        self.assertEqual(n, 455)
        with ZipFile(path) as bundle:
            self.assertEqual(bundle.read(room.EXTRA_NAME), expected)
            self.assertNotIn("activity.json", bundle.namelist())
        self.assertEqual(self.page.read_bytes(), stale)

    def test_ten_line_player_requires_v2_routing_flag(self):
        player = self.root / preview.WHOLE
        old = player.read_text("utf-8")
        for text in (old.replace(', "extra": true', ''), old.replace('"extra": true', '"extra": false')):
            self.assertNotEqual(text, old)
            player.write_text(text, encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "聲畫試演"):
                preview.build(self.root, self.show, self.out)
        self.assertFalse((self.root / self.out).exists())

    def test_delivery_page_is_included_without_metrics_or_any_existing_menu(self):
        self.page.unlink()
        lab = self.root / room.DELIVERY
        lab.parent.mkdir()
        lab.write_bytes(delivery_page())
        (lab.parent / "metrics.json").write_bytes(b"TEST ONLY")
        (lab.parent / "other.html").write_bytes(b"TEST ONLY")
        n, path = preview.build(self.root, self.show, self.out)
        self.assertEqual(n, 456)
        with ZipFile(path) as bundle:
            self.assertEqual(len(bundle.namelist()), 457)
            self.assertEqual([p for p in bundle.namelist() if p.startswith("delivery-lab-01/")], [room.DELIVERY])
            self.assertEqual(bundle.read(room.DELIVERY), lab.read_bytes())
            menu = bundle.read(room.EXTRA_NAME).decode()
            self.assertIn('href="delivery-lab-01/index.html"', menu)
            self.assertIn("-NoStudio -NoVoice -DemoVideo", menu)
            sums = bundle.read("SHA256SUMS.txt").decode().splitlines()
            self.assertEqual(len(sums), n)
            self.assertIn(f"{sha256(lab.read_bytes()).hexdigest()}  {room.DELIVERY}", sums)
        self.assertFalse(self.page.exists())

    def test_optional_lab_does_not_replace_a_required_report(self):
        lab = self.root / room.DELIVERY
        lab.parent.mkdir()
        lab.write_bytes(delivery_page())
        (self.root / room.REPORT).unlink()
        with self.assertRaisesRegex(ValueError, "電腦報告"):
            preview.build(self.root, self.show, self.out)
        self.assertFalse((self.root / self.out).exists())


def delivery_page():
    groups, audio = [], {}
    for v, s in product(preview.VOICES, ("countdown", "congrats", "bonus_hype", "department", "award", "welcome")):
        versions = []
        for label in "AB":
            raw = ("TEST ONLY " + v + s + label).encode()
            sha = sha256(raw).hexdigest()
            audio[sha] = base64.b64encode(raw).decode()
            versions.append(dict(label=label, sha256=sha))
        groups.append(dict(voiceId=v, scene=s, text="TEST ONLY", versions=versions))
    report = dict(format="delivery-lab-v1", synthetic=True, reviewStatus="synthetic-unreviewed", groups=groups)
    raw = json.dumps(dict(report=report, audio=audio))
    return preview.DELIVERY_TEMPLATE.read_text(encoding="utf-8").replace("{{PAYLOAD}}", raw).encode()


class DeliveryTest(unittest.TestCase):
    def test_reject_unmarked_altered_and_incomplete_lab(self):
        source = delivery_page()
        preview.check_delivery(source)
        for bad in (source + b'<a href="extra.html">TEST</a>',
                    source.replace(b'"synthetic": true', b'"synthetic": false'),
                    source.replace(b'"voiceId": "male_host"', b'"voiceId": "female_lively"', 1),
                    source.replace(b'"scene": "award"', b'"scene": "other"', 1),
                    source.replace(b'"sha256": "', b'"sha256": "0', 1)):
            self.assertNotEqual(bad, source)
            with self.assertRaises(ValueError):
                preview.check_delivery(bad)


if __name__ == "__main__":
    unittest.main()
