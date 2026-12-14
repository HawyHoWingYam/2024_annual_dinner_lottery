"""Synthetic file checks only. No real clips, votes, network or browser."""
import contextlib
import importlib.util
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


src = Path(__file__).resolve().parents[1] / "scripts" / "rehearsal_room.py"
spec = importlib.util.spec_from_file_location("rehearsal_room", src)
room = importlib.util.module_from_spec(spec)
spec.loader.exec_module(room)


class RehearsalRoomTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="test-room-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.enterContext(patch.object(room, "OUTPUT", self.root))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.enterContext(contextlib.redirect_stderr(io.StringIO()))
        self.out = self.root / "rehearsal-room.html"

    def fixtures(self, *, extra=False, report=False, **paths):
        folders = {**(room.EXTRA if extra else room.DEFAULTS), **paths}
        showcase, listening = folders["showcase"], folders["listening"]
        whole = "onigiri-whole-v2.html" if extra else "onigiri-whole.html"
        files = [whole, "onigiri-voice-v2.html" if extra else "onigiri-voice.html", "onigiri-poses.html", "demo-speech-v1/demo-listening.html",
                 showcase+"/onigiri-rehearsal.mp4", showcase+"/frames/00093.jpg", listening+"/index.html"]
        files.extend(d+"/review.html" for d in (folders["comparison"], "voice-pilot-v1", "vc-audition-02", "whole-handoff-02"))
        for i in range(1, 6):
            files.extend([folders["gestures"]+f"/seat-{i}.html", listening+f"/listen-{i}.html"])
        if report:
            files.append("report-live-03/index.html")
        for name in files:
            f = self.root / name
            f.parent.mkdir(exist_ok=True, parents=True)
            f.write_bytes(b"fixture")
        return len(files)

    def test_all_files_and_exclusive_write(self):
        n = self.fixtures()
        text, count = room.render(room.DEFAULTS, self.root)
        self.assertEqual(n, count)
        self.assertEqual(count, 21)
        self.assertIn('href="onigiri-whole.html"', text)
        self.assertNotIn("DemoExtra", text)
        self.assertNotIn("{%", text)
        self.assertIn('href="whole-handoff-02/review.html"', text)
        self.assertNotIn("{{", text)
        room.main(["--check"])
        self.assertFalse(self.out.exists())
        room.main([])
        self.assertEqual(self.out.read_text(encoding="utf-8"), text)
        with self.assertRaises(SystemExit):
            room.main([])
        self.assertEqual(self.out.read_text(encoding="utf-8"), text)

    def test_extra_has_distinct_assets_and_no_implicit_hardware(self):
        self.fixtures()
        room.main([])
        original = self.out.read_bytes()
        dest = self.root / "rehearsal-room-03.html"
        with self.assertRaises(SystemExit):
            room.main(["--extra"])  # Don't silently use the legacy files.
        self.assertFalse(dest.exists())
        self.fixtures(extra=True)
        room.main(["--extra", "--check"])
        self.assertFalse(dest.exists())
        room.main(["--extra"])
        text = dest.read_text(encoding="utf-8")
        expected, count = room.render(room.EXTRA, extra=True)
        self.assertEqual(count, 21)
        self.assertEqual(text, expected)
        for item in ('href="onigiri-voice-v2.html"', 'href="onigiri-whole-v2.html"', 'href="expressive-compare-02/review.html"',
                     'href="listening-whole/index.html"', 'id="standard" checked', '-DemoWhole -DemoExtra',
                     '-NoStudio -NoVoice', '3A', '3B', '3C'):
            self.assertIn(item, text)
        for number in range(1,6):
            self.assertIn(f'href="listening-whole/listen-{number}.html"', text)
        for item in ("onigiri-whole.html", "expressive-compare-01", "listening-panel", "report-live-03",
                     'id="devices" checked', 'id="extra" checked', "{{", "{%"):
            self.assertNotIn(item, text)
        with self.assertRaises(SystemExit):
            room.main(["--extra"])
        self.assertEqual(dest.read_text(encoding="utf-8"), text)
        self.assertEqual(self.out.read_bytes(), original)

    def test_extra_report_and_all_folder_overrides(self):
        paths = dict(showcase="run-clip6", comparison="local/compare", listening="custom-panel", gestures="custom-poses")
        self.fixtures(extra=True, report=True, **paths)
        args = ["--extra", "--name", "rehearsal-room-custom.html"]
        for key, folder in paths.items():
            args.extend(["--"+key, folder])
        room.main(args)
        text = (self.root / "rehearsal-room-custom.html").read_text(encoding="utf-8")
        expected, count = room.render(paths, extra=True)
        self.assertEqual((text, count), (expected, 22))
        self.assertIn('href="report-live-03/index.html"', text)
        for folder in paths.values():
            self.assertIn(folder+"/", text)
        no_report, count = room.render(paths, extra=True, hardware=False)
        self.assertEqual(count, 21)
        self.assertNotIn("report-live-03", no_report)
        match_file = self.root / room.MATCH
        match_file.parent.mkdir()
        match_file.write_bytes(b"test comparison")
        with_both, count = room.render(paths, extra=True)
        self.assertEqual(count, 23)
        self.assertIn('href="voice-match-01/index.html"', with_both)
        self.assertIn('href="report-live-03/index.html"', with_both)
        persisted, count = room.render(paths, extra=True, audition=False)
        self.assertEqual((persisted, count), (text, 22))
        match_file.write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "voice-match-01/index.html"):
            room.render(paths, extra=True)
        match_file.write_bytes(b"ok")
        (self.root / room.REPORT).write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "report-live-03/index.html"):
            room.render(paths, extra=True)
        self.fixtures()
        legacy, count = room.render(room.DEFAULTS)
        self.assertEqual(count, 21)
        self.assertNotIn("report-live-03", legacy)

    def test_opening_requires_explicit_request_in_extended_menu(self):
        self.fixtures()
        self.fixtures(extra=True, report=True)
        name = "opening-lab-03"
        before = room.render(room.EXTRA, extra=True)
        with self.assertRaises(ValueError):
            room.render(room.EXTRA, extra=True, opening=name)
        path = self.root / room.opening_page(name)
        path.parent.mkdir()
        path.write_bytes(b"TEST ONLY")
        self.assertEqual(room.render(room.EXTRA, extra=True), before)
        text, count = room.render(room.EXTRA, extra=True, opening=name)
        self.assertEqual(count, before[1]+1)
        self.assertEqual(text.count('href="opening-lab-03/index.html"'), 1)
        with self.assertRaises(ValueError):
            room.render(room.DEFAULTS, opening=name)
        for value in ("../opening-lab-01", "", "opening-study-03", "opening-lab-1", "opening-lab-03/index.html"):
            with self.assertRaises(ValueError):
                room.opening_page(value)

    def test_missing_and_empty_clip_prevent_build(self):
        self.fixtures()
        (self.root / "onigiri-voice.html").write_bytes(b"")
        (self.root / "listening-panel/listen-2.html").unlink()
        with self.assertRaises(ValueError) as error:
            room.render(room.DEFAULTS, self.root)
        self.assertIn("onigiri-voice.html", str(error.exception))
        self.assertIn("listen-2.html", str(error.exception))
        self.assertFalse(self.out.exists())

    def test_lab_is_optional_only_for_ten_lines_and_persisted_menus_keep_their_links(self):
        self.fixtures()
        self.fixtures(extra=True, report=True)
        for name in (room.MATCH, room.DELIVERY):
            page = self.root / name
            page.parent.mkdir()
            page.write_bytes(b"fixture")
        latest, size = room.render(room.EXTRA, extra=True)
        self.assertEqual(size, 24)
        self.assertEqual(latest.count('href="delivery-lab-02/index.html"'), 1)
        for item in ("22 組", "唔計入五席投票", "id=\"auto\"", " -DemoAuto", "Shift + 6", "直接要求接咪", "要求開鏡", "手動選播 3B-practice.webm"):
            self.assertIn(item, latest)
        self.assertIn("bare?' -NoStudio -NoVoice -DemoVideo':voices+", latest)
        self.assertEqual(latest.count("-DemoVideo"), 1)
        before, size = room.render(room.EXTRA, extra=True, delivery=False)
        self.assertEqual(size, 23)
        self.assertNotIn("delivery-lab", before)
        self.assertNotIn("-DemoAuto", before)
        legacy, size = room.render(room.DEFAULTS, delivery=True)
        self.assertEqual(size, 21)
        self.assertNotIn("delivery-lab", legacy)
        self.assertNotIn("practice-note", legacy)
        self.assertNotIn("-DemoVideo", legacy)
        (self.root / room.DELIVERY).write_bytes(b"")
        with self.assertRaisesRegex(ValueError, room.DELIVERY):
            room.render(room.EXTRA, extra=True)
        self.assertEqual(room.render(room.EXTRA, extra=True, delivery=False), (before, 23))

    def test_check_detects_a_stale_named_page_without_touching_it(self):
        self.fixtures(extra=True, showcase="run-whole3")
        args = ["--extra", "--showcase", "run-whole3"]
        path = self.root / room.EXTRA_NAME
        room.main(args + ["--check"])
        self.assertFalse(path.exists())
        room.main(args)
        original = path.read_bytes()
        room.main(args + ["--check"])
        for name in (room.REPORT, room.MATCH):
            page = self.root / name
            page.parent.mkdir()
            page.write_bytes(b"fixture")
        with self.assertRaises(SystemExit):
            room.main(args + ["--check"])
        self.assertEqual(path.read_bytes(), original)
        new = args + ["--name", "rehearsal-room-current.html"]
        room.main(new)
        room.main(new + ["--check"])
        self.assertIn(room.MATCH, (self.root / new[-1]).read_text("utf-8"))
        self.assertEqual(path.read_bytes(), original)

    def test_original_ten_line_menu_remains_valid_without_the_new_note(self):
        self.fixtures(extra=True, report=True)
        match_file = self.root / room.MATCH
        match_file.parent.mkdir()
        match_file.write_bytes(b"fixture")
        old, count = room.render(room.EXTRA, extra=True, guide=False)
        self.assertEqual(count, 23)
        self.assertNotIn("practice-note", old)
        self.assertNotIn("-DemoVideo", old)
        target = self.root / room.EXTRA_NAME
        target.write_bytes(old.encode())
        room.main(["--extra", "--check"])
        target.write_bytes(old.replace("只開隔離綵排", "TEST ONLY").encode())
        with self.assertRaises(SystemExit):
            room.main(["--extra", "--check"])

    def test_only_relative_local_paths(self):
        self.fixtures()
        for name in ("../", "", "x/../../y", "https://example.com", "file:///clip", "//other", "a\\b", '"a"'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                room.render({**room.DEFAULTS, "comparison": name}, self.root)
        with self.assertRaises(SystemExit):
            room.main(["--name", "rehearsal-room-1/new.html"])
        self.assertFalse(self.out.exists())
