"""Offline regression checks for rehearsal reports and frame coverage."""
from hashlib import sha256
import importlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

HERE = str(Path(__file__).resolve().parent)
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import dress
import showcase
import tracked_soak as tracked

TEXT = "瀏覽器輸出補幀或計數中斷"


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.out = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="mc-e2e-")))

    def assert_clean(self):
        self.assertEqual(list(self.out.glob("*.tmp")), [])

    def test_browser_free_imports(self):
        with patch.dict(sys.modules, {"playwright": None, "playwright.sync_api": None, "rehearsal": None}):
            for name in ("dress", "tracked_soak", "showcase"):
                sys.modules.pop(name, None)
                importlib.import_module(name)

    def test_runners_without_dress(self):
        # Match programme's isolated loader. The real soak imports dress itself.
        with patch.dict(sys.modules, {"dress": None, "soak": Mock(spec=["Load", "run_mode", "run_soak"])}):
            for name in ("tracked_soak", "showcase"):
                sys.modules.pop(name, None)
                importlib.import_module(name)

    def test_string_report_paths(self):
        for module in (dress, tracked, showcase):
            target = self.out / f"{module.__name__}.json"
            module.write_json_atomic(str(target), [TEXT])
            self.assertEqual(json.loads(target.read_bytes()), [TEXT])
        self.assert_clean()

    def test_streams(self):
        for module in (dress, tracked, showcase):
            with self.subTest(module=module.__name__), io.TextIOWrapper(io.BytesIO(), encoding="cp1252") as stream:
                broken = [Mock() for _ in range(3)]
                for stub, error in zip(broken, (AttributeError, OSError, ValueError)):
                    stub.reconfigure.side_effect = error
                module.configure_utf8_streams([None, io.StringIO(), *broken, stream])
                stream.write(TEXT)
                stream.flush()
                self.assertEqual(stream.errors, "backslashreplace")
                self.assertEqual(stream.buffer.getvalue(), TEXT.encode("utf-8"))

    def test_run_dress_configures_streams(self):
        with patch.object(dress, "configure_utf8_streams") as configure, patch.object(dress, "Dress"):
            dress.run_dress(Mock())
            configure.assert_called_once_with()

    def test_panic_output(self):
        play = [dict(type="play", cueId="a", name=False, voiceId="v"),
                dict(event="started", cueId="a", ms=20)]
        failed = dict(event="mute-failed", ms=30)
        muted = dict(event="muted", ms=40)
        levels = [dict(ms=25, audible=True)]
        dress.check_output(play + [muted], levels, ["panic"], "v")
        with self.assertRaises(AssertionError):
            dress.check_output(play + [failed, muted], levels, ["panic"], "v")
        with self.assertRaises(AssertionError):
            dress.check_output([failed], [], [], "v")

    def test_fixture_reads_utf8_before_api(self):
        show = Mock(temp=self.out, url="http://127.0.0.1")
        show.args.suite, show.args.seconds = "dress", 10
        (self.out / "synthetic.only").write_bytes(b"isolated")
        (self.out / "demo-voices").write_bytes(TEXT.encode("utf-8"))
        read = Path.read_text
        with patch.object(Path, "read_text", autospec=True, side_effect=read) as reads:
            with self.assertRaisesRegex(RuntimeError, "isolated dress"):
                dress.check_fixture(show)
        self.assertEqual([(c.args[0].name, c.kwargs["encoding"]) for c in reads.call_args_list],
                         [("synthetic.only", "utf-8"), ("demo-voices", "utf-8")])
        show.api.assert_not_called()

    def test_dress_save_preserves_last_report(self):
        show = Mock(out=self.out, measurements={})
        show.args.seconds, show.args.normal = 10, True
        run = dress.Dress(show)
        run.summary["review"].append(TEXT)
        target = self.out / "dress.json"
        run.save()
        original = target.read_bytes()
        self.assertIn(TEXT.encode(), original)
        self.assertNotIn(b"\r", original)
        self.assertTrue(original.endswith(b"\n"))
        self.assertEqual(json.loads(original), run.summary)
        self.assert_clean()
        run.summary["loops"] = float("nan")
        with self.assertRaises(ValueError):
            run.save()
        self.assertEqual(target.read_bytes(), original)
        self.assert_clean()
        run.summary["loops"] = 3
        with patch("os.replace", side_effect=OSError), self.assertRaises(OSError):
            run.save()
        self.assertEqual(target.read_bytes(), original)
        self.assert_clean()

    def test_exclusive_report(self):
        target = self.out / "tracked.json"
        tracked.write_json_atomic(target, [TEXT], exclusive=True)
        original = target.read_bytes()
        self.assertEqual(original, f'[\n  "{TEXT}"\n]\n'.encode())
        self.assert_clean()
        with self.assertRaises(FileExistsError):
            tracked.write_json_atomic(target, [], exclusive=True)
        self.assertEqual(target.read_bytes(), original)
        self.assert_clean()

    def test_failed_publication(self):
        target = self.out / "tracked.json"
        with self.assertRaises(ValueError):
            tracked.write_json_atomic(target, float("nan"), exclusive=True)
        self.assertEqual(list(self.out.iterdir()), [])
        with patch("os.link", side_effect=OSError), patch("os.replace", side_effect=OSError) as replace:
            with self.assertRaises(OSError):
                tracked.write_json_atomic(target, [], exclusive=True)
            replace.assert_called_once()
        self.assertEqual(list(self.out.iterdir()), [])
        with patch("os.link", side_effect=FileExistsError), patch("os.replace") as replace:
            with self.assertRaises(FileExistsError):
                tracked.write_json_atomic(target, [], exclusive=True)
            replace.assert_not_called()
        self.assert_clean()
        with patch("os.fsync", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            tracked.write_json_atomic(target, [])
        self.assertEqual(list(self.out.iterdir()), [])


class TrackingTests(unittest.TestCase):
    def check_tracking(self, change, camera, recalibrate, dropped, review):
        rows = [dict(ms=i * 100, face=True) for i in range(10)]
        rows[3].update(change)
        stats = tracked.visibility(rows, "face")
        self.assertEqual(stats["recalibrateRequired"], recalibrate)
        self.assertEqual(stats["droppedFrames"], dropped)
        result = dict(raw="samples.jsonl", status="passed", errors=[], review=[], camera=camera,
                      stage=dict(fps=60), rig=dict(fps=60), glitches=0, queueDrops=0)
        with (tempfile.TemporaryDirectory() as folder, patch.object(tracked, "Load"),
              patch.object(tracked, "run_mode", return_value=result),
              patch.object(tracked, "inspect_backend", return_value={}),
              patch.object(tracked, "backend_gpu_issues", return_value=[])):
            show = Mock(out=Path(folder), measurements={}, errors=[])
            show.api.return_value = dict(records=[], avatar=dict(voiceId=show.args.role))
            sample = dict(t=1, live="on", stage=dict(tracking=rows))
            (show.out / result["raw"]).write_text(json.dumps(sample) + "\n", encoding="utf-8")
            measured = tracked.measure(show, "face")
        self.assertEqual(measured["status"], "review" if review else "passed")
        self.assertEqual(measured["review"], review)
        self.assertEqual(measured["visibility"]["recalibrateRequired"], recalibrate)
        self.assertEqual(measured["visibility"]["droppedFrames"], max(dropped, camera.get("dropped") or 0))

    def test_healthy(self):
        self.check_tracking({}, {}, 0, 0, [])

    def test_recalibration(self):
        review = ["review camera recalibration required"]
        for change in ({"recalibrateRequired": True}, {"recalibrate-required": True},
                       {"warning": "rearm:face,recalibrate-required"}, {"warning": " RecalibrateRequired "}):
            with self.subTest(change=change):
                self.check_tracking(change, {}, 1, 0, review)
        self.check_tracking({}, dict(warnings=["other, recalibrate-required"]), 0, 0, review)

    def test_dropped_frames(self):
        self.check_tracking(dict(dropped=3), dict(dropped=1), 0, 3, ["review dropped camera frames (3)"])
        self.check_tracking(dict(dropped=None), dict(dropped=2), 0, 0, ["review dropped camera frames (2)"])

    def test_drop_numbers(self):
        for value in (None, True, -1, float("inf"), float("nan"), "2"):
            self.assertIsNone(tracked._finite_nonneg_number(value))
        self.assertIsInstance(tracked._finite_nonneg_number(3.0), int)
        self.assertEqual(tracked._finite_nonneg_number(0.5), 0.5)


class EncodeTests(unittest.TestCase):
    def setUp(self):
        self.out = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.popen = self.enterContext(patch("subprocess.Popen"))
        self.run_ffmpeg = self.enterContext(patch("subprocess.run"))
        self.enterContext(patch("builtins.print"))
        self.proc = self.popen.return_value
        self.proc.wait.return_value = 0
        self.frames = [1000 + i / 2 for i in range(25)]

    def timing(self, timestamps):
        tap = dict(rate=48000, count=12 * 48000, start=0, anchors=[[0, 1000], [12, 1012]],
                   firstClock=0, lastClock=0, gaps=[], missing=0, overflow=False, peak=.5)
        data = dict(capture=tap, timestamps=timestamps, sizes=[[1440, 810]])
        (self.out / "timing.json").write_text(json.dumps(data), encoding="utf-8")

    def reject(self, timestamps, message, **limits):
        self.timing(timestamps)
        with self.assertRaisesRegex(RuntimeError, message):
            showcase.encode(self.out, "ffmpeg", **limits)
        self.popen.assert_not_called()

    def test_invalid_frames(self):
        for timestamps in (None, [], [1000.0]):
            self.reject(timestamps, "insufficient frames")
        for value in (True, "1001", float("nan"), float("inf")):
            self.reject([1000, value], "invalid frame timestamps")

    def test_coverage(self):
        self.reject(self.frames[:10] + self.frames[12:], "Frozen frame gap 1500")
        self.reject(self.frames[:-4], "Incomplete frame coverage: last frame")
        self.reject(self.frames[1:], "Incomplete frame coverage: first frame", max_gap_ms=400)
        self.reject(self.frames[:-1], "Incomplete frame coverage: last frame", max_end_gap_ms=400)

    def prepare_images(self):
        timestamps = self.frames[:-1][::-1]
        self.timing(timestamps)
        images = self.out / "frames"
        images.mkdir()
        for index, timestamp in enumerate(timestamps):
            (images / f"{index:05}.jpg").write_bytes(str(timestamp).encode())

    def test_encode_out_of_order_and_exclusive_recording(self):
        self.prepare_images()

        def spawn(command, **kwargs):
            Path(command[-1]).write_bytes(b"video")
            return self.proc

        self.popen.side_effect = spawn
        showcase.encode(self.out, "ffmpeg")
        self.run_ffmpeg.assert_called_once()
        self.assertEqual(self.proc.stdin.write.call_count, 360)
        self.assertEqual(self.proc.stdin.write.call_args_list[0].args, (b"1000.0",))
        target = self.out / "recording.json"
        stats = json.loads(target.read_bytes())
        self.assertEqual(stats["maxGapMs"], 500)
        self.assertEqual(stats["tailGapMs"], 500)
        self.assertEqual(stats["sha256"], sha256(b"video").hexdigest())
        self.assertIs(stats["synthetic"], True)
        self.assertEqual(list(self.out.glob("*.tmp")), [])
        target.write_bytes(b"prior")
        with self.assertRaises(FileExistsError):
            showcase.encode(self.out, "ffmpeg")
        self.assertEqual(target.read_bytes(), b"prior")
        self.assertEqual(list(self.out.glob("*.tmp")), [])

    def test_pipe_failure_reaps_encoder(self):
        self.prepare_images()
        self.proc.stdin.write.side_effect = BrokenPipeError("write failed")
        self.proc.stdin.close.side_effect = OSError("close failed")
        self.proc.wait.return_value = 1
        with self.assertRaisesRegex(BrokenPipeError, "write failed"):
            showcase.encode(self.out, "ffmpeg")
        self.proc.stdin.close.assert_called_once()
        self.proc.wait.assert_called_once()
        self.run_ffmpeg.assert_not_called()


if __name__ == "__main__":
    unittest.main()
