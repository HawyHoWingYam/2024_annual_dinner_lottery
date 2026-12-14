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

    def fixtures(self):
        directories = ["showcase-01", "expressive-compare-01", "voice-pilot-v1", "vc-audition-02", "whole-handoff-02"]
        files = ["onigiri-whole.html", "onigiri-voice.html", "onigiri-poses.html", "demo-speech-v1/demo-listening.html",
                 "showcase-01/onigiri-rehearsal.mp4", "showcase-01/frames/00093.jpg", "listening-panel/index.html"]
        files.extend(d+"/review.html" for d in directories[1:])
        for i in range(1, 6):
            files.extend([f"pose-panel-01/seat-{i}.html", f"listening-panel/listen-{i}.html"])
        for name in files:
            f = self.root / name
            f.parent.mkdir(exist_ok=True, parents=True)
            f.write_bytes(b"fixture")
        return len(files)

    def test_all_files_and_exclusive_write(self):
        n = self.fixtures()
        text, count = room.render(room.DEFAULTS, self.root)
        self.assertEqual(n, count)
        self.assertIn('href="whole-handoff-02/review.html"', text)
        self.assertNotIn("{{", text)
        room.main(["--check"])
        self.assertFalse(self.out.exists())
        room.main([])
        self.assertEqual(self.out.read_text(encoding="utf-8"), text)
        with self.assertRaises(SystemExit):
            room.main([])
        self.assertEqual(self.out.read_text(encoding="utf-8"), text)

    def test_missing_and_empty_clip_prevent_build(self):
        self.fixtures()
        (self.root / "onigiri-voice.html").write_bytes(b"")
        (self.root / "listening-panel/listen-2.html").unlink()
        with self.assertRaises(ValueError) as error:
            room.render(room.DEFAULTS, self.root)
        self.assertIn("onigiri-voice.html", str(error.exception))
        self.assertIn("listen-2.html", str(error.exception))
        self.assertFalse(self.out.exists())

    def test_only_relative_local_paths(self):
        self.fixtures()
        for name in ("../", "", "x/../../y", "https://example.com", "file:///clip", "//other", "a\\b", '"a"'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                room.render({**room.DEFAULTS, "comparison": name}, self.root)
        with self.assertRaises(SystemExit):
            room.main(["--name", "rehearsal-room-1/new.html"])
        self.assertFalse(self.out.exists())
