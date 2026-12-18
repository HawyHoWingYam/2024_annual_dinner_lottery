"""Offline failure injection for the two audition tools."""
import errno
import io
import json
import os
from pathlib import Path, PureWindowsPath
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch

if __package__:
    from . import expressive_pilot as p, whole_handoff as h
else:
    import expressive_pilot as p
    import whole_handoff as h


class HardeningTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.cpu = self.root / "expressive-cpu"
        self.cli = self.cpu / "bin" / "tts.exe"
        self.out = self.root / "whole-handoff-test"
        self.args = SimpleNamespace(out=self.root / "takes", timeout=1, anchor=None)
        self.job = dict(threads=3, maxTokens=4, seed=42, voiceId="v", scene="s", prompt="試音")
        self.enterContext(patch.object(h, "ART", self.root))
        self.enterContext(patch.multiple(p, ARTIFACTS=self.root, CPU=self.cpu, CLI=(str(self.cli),)))
        self.enterContext(patch.object(p, "emit"))
        self.sleep = self.enterContext(patch("time.sleep"))

    def test_stdio(self):
        for module in (h, p):
            for error in (None, OSError(), ValueError()):
                out, err = Mock(), Mock()
                out.reconfigure.side_effect = error
                with patch.multiple(sys, stdout=out, stderr=err):
                    module._configure_utf8_stdio()
                for stream in (out, err):
                    stream.reconfigure.assert_called_once_with(encoding="utf-8", errors="replace")
            with patch.multiple(sys, stdout=io.StringIO(), stderr=io.StringIO()):
                module._configure_utf8_stdio()

    def test_infer_binary_only(self):
        live = SimpleNamespace(REFERENCE_BLOCK=h.BLOCK, RATE=h.RATE, REFERENCE_MODEL=self.root,
                               REFERENCE_SHA="sha", PITCH=dict.fromkeys(h.ROLES), load_session=Mock())
        modules = dict(live_voice=live, llvc_state=SimpleNamespace(STATE_SHA="state"))
        imports = (patch.multiple(sys.modules[h.__package__], create=True, **modules)
                   if h.__package__ else patch.dict(sys.modules, modules))
        np = MagicMock()
        np.savez.side_effect = lambda stream, **kw: stream.write(b"\xff\x00")
        out = Mock(buffer=io.BytesIO())
        with (imports, patch.dict(sys.modules, numpy=np), patch.object(h, "PINS", {}),
              patch.multiple(sys, stdin=Mock(buffer=io.BytesIO()), stdout=out)):
            h.infer(False)
        out.reconfigure.assert_not_called()
        self.assertEqual(out.buffer.getvalue(), b"\xff\x00")

    def reject_remote(self, path):
        for function in (h.physical, h.destination, p.artifact_path):
            with self.assertRaises(ValueError):
                function(path)
        with self.assertRaises(ValueError):
            p.anchor_sha(SimpleNamespace(anchor=path), {})
        with patch.object(p, "CLI", (str(path),)), self.assertRaises(ValueError):
            p.verify_assets()
        for folder, anchor in ((path, None), (self.root, path)):
            with self.assertRaises(ValueError):
                p.command(self.job, folder, anchor)

    def test_unc_before_filesystem_access(self):
        with patch.object(Path, "is_symlink", lambda path: self.assertFalse(str(path).startswith(("\\\\", "//")))):
            for name in (r"\\server\share\raw.wav", "//server/share/raw.wav",
                         r"\\?\UNC\server\share\raw.wav"):
                self.reject_remote(Path(name))
        with patch.object(p, "ARTIFACTS", Path(r"\\server\share")), self.assertRaises(ValueError):
            p.artifact_path(self.out)

    def test_mapped_drive(self):
        for module in (h, p):
            with (patch.object(module, "os", Mock(name="windows")) as windows,
                  patch.object(module, "_drive_type", return_value=4) as drive):
                windows.name = "nt"
                self.assertTrue(module._is_remote_or_unc(PureWindowsPath("Z:/x")))
                drive.assert_called_once_with("Z:\\")
        with (patch.object(h, "_drive_type", return_value=4),
              patch.object(p, "_drive_type", return_value=4)):
            if os.name == "nt":
                self.reject_remote(self.root / "raw.wav")
                with self.assertRaises(ValueError):
                    h.destination(self.out)

    def test_missing_and_dangling_output(self):
        self.assertEqual(h.destination(self.out), self.out)
        try:
            self.out.symlink_to(self.root / "missing", target_is_directory=True)
        except OSError:
            self.enterContext(patch.object(Path, "is_symlink", lambda path: path == self.out))
        for function in (h.physical, h.destination, p.artifact_path):
            with self.assertRaises(ValueError):
                function(self.out)

    def test_linked_ancestors(self):
        parent = self.root / "linked"
        raw = parent / "take" / "raw.wav"
        with patch.object(Path, "is_symlink", lambda path: path == parent):
            for function in (h.physical, p.artifact_path):
                with self.assertRaises(ValueError):
                    function(raw)
            with patch.object(p, "artifact_path", side_effect=AssertionError), self.assertRaises(ValueError):
                p.anchor_sha(SimpleNamespace(anchor=raw), {})
            with self.assertRaises(ValueError):
                p.checked_record(raw.parent, {}, "v")
            with patch.object(h, "ART", parent), self.assertRaises(ValueError):
                h.destination(parent / self.out.name)

    def test_artifact_boundaries(self):
        for folder in (self.root, self.root.parent, self.cpu, self.cpu / "bin"):
            with self.assertRaises(ValueError):
                p.artifact_path(folder)
            with self.assertRaises(ValueError):
                p.anchor_sha(SimpleNamespace(anchor=folder / "raw.wav", voice="v"), {})

    def test_assets_require_physical_files(self):
        self.cli.parent.mkdir(parents=True)
        model = self.cpu / "model"
        self.enterContext(patch.object(p, "PINS", {"model": (1, h.digest(b"x"))}))
        for file in (self.cli, model):
            with self.assertRaises(ValueError):
                p.verify_assets()
            file.write_bytes(b"x")
        self.assertEqual(p.verify_assets(), h.digest(b"x"))
        for link in (self.cpu, self.cli.parent, self.cli, model):
            with patch.object(Path, "is_symlink", lambda path: path == link), self.assertRaises(ValueError):
                p.verify_assets()

    def test_cross_drive(self):
        with patch.object(os.path, "relpath", side_effect=ValueError):
            flags = p.command(self.job, self.root, self.out)
        for path in (self.cpu / p.MODEL, self.cpu / p.PROJECTOR, self.out):
            self.assertIn(str(path.resolve()), flags)

    def test_invalid_timeouts(self):
        with patch.object(subprocess, "run", side_effect=AssertionError):
            for timeout in (None, 0, -5, -1, True, "3", float("nan"), float("inf"), 999999,
                            10**500, 86401, 3601, 301, 0.5):
                if timeout not in (301, 0.5):
                    with self.assertRaises(ValueError):
                        h.convert({}, False, timeout)
                if timeout != 0.5:
                    with self.assertRaises(ValueError):
                        p.public_lines(timeout=timeout)
                if timeout not in (301, 3601):
                    self.args.timeout = timeout
                    with self.assertRaises(ValueError):
                        p.render(self.args, {}, self.job)
        self.assertFalse(self.args.out.exists())

    def test_timeout_forwarding(self):
        with (patch.object(h, "np", Mock(), create=True),
              patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("convert", 1)) as run):
            for seconds in (0.5, 3600):
                with self.assertRaises(subprocess.TimeoutExpired):
                    h.convert({}, False, seconds)
                self.assertEqual(run.call_args.kwargs["timeout"], seconds)
        with patch.object(subprocess, "check_output", side_effect=subprocess.TimeoutExpired("node", 1)) as node:
            for options, seconds in (({}, 15), ({"timeout": 300}, 300)):
                with self.assertRaises(subprocess.TimeoutExpired):
                    p.public_lines(**options)
                self.assertEqual(node.call_args.kwargs["timeout"], seconds)

    def test_atomic_failures_preserve_original(self):
        path = self.root / "run.json"
        path.write_bytes(b"old")
        for write in (lambda: h._atomic_write(path, b"x"), lambda: p.save_record(self.root, {})):
            for op in ("fsync", "replace"):
                for error in (KeyboardInterrupt(), OSError("disk")):
                    with patch.object(os, op, side_effect=error), self.assertRaises(type(error)):
                        write()
                    self.assertEqual(list(self.root.iterdir()), [path])
                    self.assertEqual(path.read_bytes(), b"old")
        self.sleep.assert_not_called()
        with self.assertRaises(ValueError):
            p.save_record(self.root, {"bad": float("nan")})
        self.assertEqual(path.read_bytes(), b"old")

    def test_lock_retries_and_fsync(self):
        replace = os.replace
        path = self.root / "run.json"
        for write in (lambda: h._atomic_write(path, b"{}\n"), lambda: p.save_record(self.root, {})):
            lock = OSError()
            lock.winerror = 32
            errors = [PermissionError(), lock, OSError(errno.EBUSY, "busy")]

            def locked(src, dst):
                if errors:
                    raise errors.pop()
                replace(src, dst)

            with patch.object(os, "replace", locked), patch.object(os, "fsync") as sync:
                write()
            sync.assert_called_once()
            self.assertEqual(self.sleep.call_count, 3)
            self.sleep.reset_mock()
            self.assertEqual(path.read_bytes(), b"{}\n")
            self.assertEqual(list(self.root.iterdir()), [path])

    def test_persistent_lock_exhausts_retries(self):
        for write in (h._atomic_write, p._atomic_write_bytes):
            with (patch.object(os, "replace", side_effect=PermissionError) as replace,
                  self.assertRaises(PermissionError)):
                write(self.root / "output", b"data")
            self.assertEqual(replace.call_count, 9)
            self.assertEqual(self.sleep.call_count, 8)
            self.sleep.reset_mock()
            self.assertEqual(list(self.root.iterdir()), [])

    def build(self):
        with (patch.multiple(h, stage_settings=Mock(return_value={}), sources=Mock(return_value=({}, {}, "m")),
                             audio_tools=Mock(), prepare=Mock(return_value={}), references=Mock(return_value={}),
                             convert=Mock(return_value=({}, {})), page=Mock(return_value="html"),
                             collect=Mock(return_value=({}, -23, {}, {})))):
            h.build(self.out, False)

    def test_interrupted_staging(self):
        replace = os.replace
        for failure in ("metrics.json", self.out.name):
            def interrupt(src, dst):
                if dst.name == failure:
                    raise KeyboardInterrupt
                replace(src, dst)

            with patch.object(os, "replace", interrupt), self.assertRaises(KeyboardInterrupt):
                self.build()
            self.assertEqual(list(self.root.iterdir()), [])

    def test_competing_directory_during_retry(self):
        replace = os.replace

        def compete(src, dst):
            if dst == self.out:
                dst.mkdir()
                raise PermissionError
            replace(src, dst)

        with patch.object(os, "replace", compete), self.assertRaises(FileExistsError):
            self.build()
        self.sleep.assert_called_once()
        self.assertEqual(list(self.root.iterdir()), [self.out])
        self.assertEqual(list(self.out.iterdir()), [])
        with self.assertRaises(ValueError):
            self.build()

    def test_symlink_at_publication(self):
        replace = os.replace
        linked = False

        def compete(src, dst):
            nonlocal linked
            replace(src, dst)
            linked = dst.name == "review.html"

        with (patch.object(os, "replace", compete),
              patch.object(Path, "is_symlink", lambda path: linked and path == self.out),
              self.assertRaises(FileExistsError)):
            self.build()
        self.assertEqual(list(self.root.iterdir()), [])

    def test_render_timeout(self):
        self.args.timeout = 86400
        with (patch.object(os, "fsync") as sync,
              patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("tts", 1)) as run):
            self.assertFalse(p.render(self.args, {}, self.job))
        self.assertEqual(sync.call_count, 3)
        self.assertEqual(run.call_args.kwargs["timeout"], 86400)
        folder, = self.args.out.iterdir()
        self.assertEqual(json.loads((folder / "run.json").read_bytes())["status"], "timeout")
        self.assertEqual((folder / "prompt.txt").read_bytes(), self.job["prompt"].encode())
        self.assertFalse(list(folder.glob("*.tmp")))

    def test_render_interrupted_writes(self):
        for step in (1, 2, 3):
            for error in (KeyboardInterrupt(), OSError("disk")):
                with (patch.object(os, "fsync", side_effect=[None] * (step - 1) + [error]),
                      patch.object(subprocess, "run", return_value=SimpleNamespace(returncode=1)),
                      self.assertRaises(type(error))):
                    p.render(self.args, {}, self.job)
                self.assertFalse(list(self.root.rglob("*.tmp")))

    def test_interrupted_render_preserves_interrupt(self):
        with (patch.object(os, "fsync", side_effect=[None, None, OSError("disk")]),
              patch.object(subprocess, "run", side_effect=KeyboardInterrupt),
              self.assertRaises(KeyboardInterrupt)):
            p.render(self.args, {}, self.job)
        self.assertFalse(list(self.root.rglob("*.tmp")))


if __name__ == "__main__":
    unittest.main()
