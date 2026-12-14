"""Test the private preview archive with invented data and no rehearsal materials."""
import base64
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
try:
    import rehearsal_preview as preview
    import rehearsal_films as films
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
            self.assertEqual([p for p in bundle.namelist() if p.startswith("delivery-lab-02/")], [room.DELIVERY])
            self.assertEqual(bundle.read(room.DELIVERY), lab.read_bytes())
            menu = bundle.read(room.EXTRA_NAME).decode()
            self.assertIn('href="delivery-lab-02/index.html"', menu)
            self.assertIn("-NoStudio -NoVoice -DemoVideo", menu)
            sums = bundle.read("SHA256SUMS.txt").decode().splitlines()
            self.assertEqual(len(sums), n)
            self.assertIn(f"{sha256(lab.read_bytes()).hexdigest()}  {room.DELIVERY}", sums)
        self.assertFalse(self.page.exists())

    def films(self):
        # Build separate handoff and reciprocal award fixtures, never an input from the user.
        for i, first in enumerate((None, *preview.VOICES)):
            d = self.root / "automatic-01" / first if first else self.root / "handoff-run-01"
            d.mkdir(parents=True)
            data = b"TESTftyp ONLY projection " + bytes([i])
            (d / "onigiri-rehearsal.mp4").write_bytes(data)
            (d / "do-not-include.txt").write_bytes(b"TEST ONLY")
            stats = dict(synthetic=True, sha256=sha256(data).hexdigest(), audibleGaps=0,
                         width=1440, height=810, channels=1, rate=48000, seconds=34)
            (d / "recording.json").write_text(json.dumps(stats), encoding="utf-8")
            report = dict(success=True, errors=[], metrics={}, events=[])
            if first:
                other, = set(preview.VOICES)-{first}
                rows = [dict(key=k, voice=first if index < 2 else other) for index, k in enumerate(films.AUTO)]
                rows.append(dict(key="example", motion="name_read", voice=other))
                report["metrics"]["autoCues"] = rows
                report["events"].append(dict(step="Automatic trial", devices=0, filmed=True))
            else:
                rows = [dict(voice=v, inputVoice=alt, graph=dict(peak=1, workerSamples=16))
                        for v, alt in zip(preview.VOICES, preview.VOICES[::-1])]
                report["metrics"]["handoffs"] = dict(synthetic=True, sha256=list("abcd"), segments=rows)
            (d / "summary.json").write_text(json.dumps(report), encoding="utf-8")

    def test_explicit_opening_checks_proof_and_omits_every_sibling(self):
        name = "opening-lab-03"
        link = room.opening_page(name)
        path = self.root/link
        path.parent.mkdir()
        path.write_bytes(b"synthetic-only page")
        path.with_name("metrics.json").write_bytes(b"not for export")
        proof = dict(count=70, comparisonId=sha256(path.read_bytes()).hexdigest())
        with patch.object(preview.subprocess, "run") as check:
            check.return_value.returncode = 1
            with self.assertRaises(ValueError):
                preview.build(self.root, self.show, self.out, opening=name)
            check.return_value.returncode = 0
            check.return_value.stdout = json.dumps({**proof, "count":69})
            with self.assertRaises(ValueError):
                preview.build(self.root, self.show, self.out, opening=name)
            check.return_value.stdout = json.dumps(proof)
            _, result = preview.build(self.root, self.show, self.out, opening=name)
            self.assertEqual(check.call_args.args[0][-2:], ["--verify", str(self.root/name)])
            with ZipFile(result) as bundle:
                self.assertEqual([n for n in bundle.namelist() if n.startswith(name+"/")], [link])
                self.assertEqual(bundle.read(link), path.read_bytes())
            path.write_bytes(b"unverified contents")
            with self.assertRaises(ValueError):
                preview.build(self.root, self.show, "onigiri-preview-changed.zip", opening=name)

    def test_projection_movies_verified_then_allowlisted_in_archive(self):
        self.films()
        hashes = films.stage(self.root, "handoff-run-01", "automatic-01")
        self.assertEqual(room.film_hashes(self.root), hashes)
        with self.assertRaises(FileExistsError):
            films.stage(self.root, "handoff-run-01", "automatic-01")
        menu, count = room.render(self.folders, self.root, extra=True)
        self.assertEqual(count, 26)
        self.assertIn("按播放", menu)
        self.assertNotIn("films.json", menu)
        self.assertNotIn("demo-whole-v3", menu)
        self.assertNotIn("mc-films", room.render_html(room.TEMPLATE.read_text("utf-8"), room.DEFAULTS, films=True))
        lab = self.root / room.DELIVERY
        lab.parent.mkdir()
        lab.write_bytes(delivery_page())
        total, path = preview.build(self.root, self.show, self.out)
        self.assertEqual(total, 459)
        with ZipFile(path) as bundle:
            self.assertEqual(set(n for n in bundle.namelist() if n.startswith("mc-films")), set(room.FILMS))
            self.assertFalse(any(n.endswith(("do-not-include.txt", ".json")) for n in bundle.namelist()))
            for film in room.FILMS:
                self.assertIn('href="' + film + '"', bundle.read(room.EXTRA_NAME).decode())
                self.assertEqual(sha256(bundle.read(film)).hexdigest(), hashes[film])
        (self.root / room.FILMS[0]).write_bytes(b"TEST ONLY after staging")
        with self.assertRaisesRegex(ValueError, "影片無法核對"):
            preview.build(self.root, self.show, "onigiri-preview-modified.zip")

    def test_wrong_projection_rejected_before_staging(self):
        self.films()
        with self.assertRaises(ValueError):
            films.stage(self.root, "handoff-run-01/..", "automatic-01")
        folder = self.root / "automatic-01" / preview.VOICES[0]
        data = (folder / "summary.json").read_bytes()
        report = json.loads(data)
        report["metrics"]["autoCues"][-1]["voice"] = preview.VOICES[0]
        (folder / "summary.json").write_text(json.dumps(report), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "換角"):
            films.stage(self.root, "handoff-run-01", "automatic-01")
        (folder / "summary.json").write_bytes(data)
        (folder / "onigiri-rehearsal.mp4").write_bytes(b"TESTftyp different")
        with self.assertRaisesRegex(ValueError, "錄製結果"):
            films.stage(self.root, "handoff-run-01", "automatic-01")
        self.assertFalse((self.root / room.FILM_DIR).exists())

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
    for v, s in product(preview.VOICES, ("countdown", "congrats", "bonus_hype", "department", "award", "welcome",
                                           "auto_open", "auto_multi", "auto_single", "auto_redraw", "auto_cover")):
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
