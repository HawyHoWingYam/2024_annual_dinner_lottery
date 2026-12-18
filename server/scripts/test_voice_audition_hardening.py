"""Offline regression tests for voice audition scripts."""
from array import array
from contextlib import redirect_stderr, redirect_stdout
import errno
import io
import math
import os
from pathlib import Path, PureWindowsPath
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch
import wave

if __package__:
    from . import cosy_pilot as cosy, demo_listening as demo, expressive_challenge as challenge
    from . import expressive_compare as compare, host_capture as capture, host_pairs as pairs
else:
    import cosy_pilot as cosy
    import demo_listening as demo
    import expressive_challenge as challenge
    import expressive_compare as compare
    import host_capture as capture
    import host_pairs as pairs

try:
    import numpy as np
except ImportError:
    # Exercise the same checks on the bare console Python without voice dependencies.
    class Samples(list):
        @property
        def ndim(self):
            return 2 if self and isinstance(self[0], list) else 1

        @property
        def size(self):
            return len(self)

        def astype(self, dtype):
            return self

        def tobytes(self):
            return array("h", self).tobytes()

        def mean(self, axis):
            return Samples(row[0] for row in self)

        def __mul__(self, factor):
            return Samples(x * factor for x in self)

        def __truediv__(self, factor):
            return self * (1 / factor)

    def finite(values):
        rows = values if values.ndim == 2 else [values]
        return SimpleNamespace(all=lambda: all(math.isfinite(x) for row in rows for x in row))

    np = SimpleNamespace(ndarray=Samples, asarray=Samples, max=max,
                         abs=lambda values: list(map(abs, values)),
                         isfinite=finite,
                         frombuffer=lambda raw, dtype: Samples(array("h", raw)))


BAD = (math.nan, math.inf, -math.inf)
MODULES = (compare, challenge, demo, cosy, capture, pairs)


def wav(stream, samples, rate, **kwargs):
    with wave.open(stream, "wb") as audio:
        audio.setparams((1, 2, rate, 0, "NONE", ""))
        audio.writeframes(array("h", (int(x * 32767) for x in samples)).tobytes())


class Workspace(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ))
        self.enterContext(redirect_stdout(io.StringIO()))
        self.err = self.enterContext(redirect_stderr(io.StringIO()))
        self.enterContext(patch.object(compare, "ARTIFACTS", self.root))
        self.enterContext(patch.object(pairs, "ARTIFACTS", self.root))
        self.enterContext(patch.object(cosy.h, "ART", self.root))
        self.enterContext(patch.object(cosy, "MODEL", self.root / "model"))

    def assert_clean(self, path):
        self.assertFalse(path.exists())
        self.assertEqual(list(path.parent.iterdir()), [])


class ConsoleAndPaths(Workspace):
    def test_both_streams(self):
        for module in MODULES:
            for error in (None, OSError, ValueError, AttributeError):
                with self.subTest(module=module.__name__, error=error):
                    streams = Mock(), Mock()
                    for stream in streams:
                        stream.reconfigure.side_effect = error
                    with patch.multiple(sys, stdout=streams[0], stderr=streams[1]):
                        module._configure_utf8_stdio()
                    for stream in streams:
                        stream.reconfigure.assert_called_once_with(encoding="utf-8")
            module._configure_utf8_stdio()  # redirected to StringIO

    def check_paths(self, root):
        private = root / "host-takes-private123.json"
        with patch.object(cosy, "MODEL", root / "model"), patch.object(cosy, "FILES", {}), \
                patch.object(capture, "ASSETS", {"/": root / "desk.html"}):
            for function, args in (
                (compare.local, (root / "file",)),
                (challenge.destination, (root / "expressive-challenge-01",)),
                (cosy.destination, (root / "cosy3-demo-01",)),
                (cosy.check_models, ()),
                (capture.content, (1234, True)),
            ):
                with self.subTest(function=function), self.assertRaises(ValueError):
                    function(*args)
            with self.assertRaises(pairs.Invalid) as caught:
                pairs.read_export(private)
            self.assertEqual(pairs.main([str(private)]), 1)
            for secret in (private.name, str(root)):
                self.assertNotIn(secret, str(caught.exception))
                self.assertNotIn(secret, self.err.getvalue())

    def test_unc(self):
        self.check_paths(Path(r"\\server\share\private"))

    def test_remote_drive(self):
        for module in (compare, cosy, capture, pairs):
            drive = self.enterContext(patch.object(module, "_win_drive_type", return_value=4))
            self.assertTrue(module._is_remote_path(PureWindowsPath("Z:/private")))
            drive.assert_called_with("Z:\\")
            if os.name != "nt":
                self.enterContext(patch.object(module, "_is_remote_path", return_value=True))
        self.check_paths(self.root)
        with self.assertRaises(ValueError):
            demo.destination("demo-listening")

    @unittest.skipUnless(os.name == "nt", "Windows drive API")
    def test_kernel_drive_type(self):
        with patch("ctypes.windll.kernel32.GetDriveTypeW", return_value=4) as kernel:
            with self.assertRaises(ValueError):
                compare.local(self.root / "private")
            kernel.assert_called_once_with(self.root.anchor)

    def test_ancestor_only(self):
        (self.root / "host-takes-private123.json").write_text("{}")
        with patch.object(Path, "is_symlink", lambda path: path == self.root):
            self.check_paths(self.root)
            with self.assertRaises(ValueError):
                demo.destination("demo-listening")

    def test_leaf(self):
        path = self.root / "file"
        path.write_bytes(b"{{PORT}}{{TEST}}{{LABEL}}")
        with patch.object(Path, "is_symlink", lambda candidate: candidate == path), \
                patch.object(capture, "ASSETS", {"/": path}):
            with self.assertRaises(ValueError):
                compare.local(path)
            with self.assertRaises(ValueError):
                capture.content(1024, False)

    def test_linked_child_script(self):
        script = capture.SCRIPTS / "live_voice.py"
        with patch.object(Path, "is_symlink", lambda path: path == script), patch.object(subprocess, "Popen") as spawn:
            with self.assertRaises(ValueError):
                capture.run(1200, 1300, True)
            spawn.assert_not_called()

    def test_ports(self):
        for port in (True, False, "1234", 1234., 1023, 65536, None):
            with self.assertRaises(ValueError):
                capture.content(port, True)
            for args in ((port, 2345), (2345, port), (2345, 2345)):
                with self.assertRaises(ValueError):
                    capture.run(*args, True)


class Publishing(Workspace):
    def test_comparison_interrupt_and_retry(self):
        out = self.root / "review"
        args = ({("voice", "cue"): []}, {"cue": "line"}, out)
        self.enterContext(patch.object(compare, "match_group", return_value={}))
        self.enterContext(patch.object(compare, "mix", SimpleNamespace(SR=24000, TARGET=-23, CEILING=-1),
                                       create=True))
        for operation in ("fsync", "rename"):
            with patch.object(os, operation, side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
                compare.build(*args)
            self.assert_clean(out)
        rename = os.rename
        with patch.object(os, "rename", side_effect=transient_once(rename)), patch.object(compare.time, "sleep") as sleep:
            compare.build(*args)
            sleep.assert_called_once_with(.05)
        self.assertEqual({p.name for p in out.iterdir()}, {"review.html", "metrics.json"})
        with self.assertRaises(ValueError):
            compare.build(*args)
        self.assertEqual(list(self.root.iterdir()), [out])

    def test_demo_interrupt_and_lock(self):
        folder = self.root / demo.SPEECH
        folder.mkdir()
        page = folder / "demo-listening.html"
        self.enterContext(patch.object(demo, "select", return_value=[]))
        self.enterContext(patch.object(demo, "match", return_value=dict(id="test", targetLufs=-23)))
        with patch.object(os, "fsync", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            demo.main(["build"])
        self.assert_clean(page)
        with patch.object(os, "link", side_effect=transient_once(os.link)) as link, \
                patch.object(compare.time, "sleep"):
            self.assertEqual(demo.main(["build"]), 0)
            self.assertEqual(link.call_count, 2)
        self.assertEqual(list(folder.iterdir()), [page])
        self.assertIn(b'"id":"test"', page.read_bytes())

    def test_challenge_interruption_and_fallback(self):
        path = self.root / "clip.wav"
        for operation in ("fdopen", "fsync", "link"):
            with patch.object(os, operation, side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
                challenge.write_new(path, b"clip")
            self.assert_clean(path)
        with patch.object(os, "link", side_effect=OSError(errno.EXDEV, "")), \
                patch.object(os, "replace", side_effect=transient_once(os.replace)), patch.object(compare.time, "sleep"):
            challenge.write_new(path, b"first")
        with self.assertRaises((FileExistsError, ValueError)):
            challenge.write_new(path, b"second")
        self.assertEqual(path.read_bytes(), b"first")
        self.assertEqual(list(self.root.iterdir()), [path])

    def test_competing_writer_during_fallback(self):
        path = self.root / "result"

        def unsupported(source, target):
            target.write_bytes(b"winner")
            raise OSError(errno.EPERM, "unsupported")

        with patch.object(os, "link", side_effect=unsupported), self.assertRaises(ValueError):
            challenge.write_new(path, b"late")
        self.assertEqual(path.read_bytes(), b"winner")
        self.assertEqual(list(self.root.iterdir()), [path])

    def test_lock_retry_limit(self):
        path = self.root / "result"
        busy = PermissionError()
        busy.winerror = 32
        with patch.object(os, "link", side_effect=busy) as link, patch.object(compare.time, "sleep") as sleep:
            with self.assertRaises(PermissionError):
                challenge.write_new(path, b"late")
            self.assertEqual(link.call_count, 5)
            self.assertEqual(sleep.call_count, 4)
        self.assert_clean(path)

    def test_capture_shutdown(self):
        server = self.enterContext(patch.object(capture, "ThreadingHTTPServer")).return_value.__enter__.return_value
        server.handle_request.side_effect = KeyboardInterrupt
        self.enterContext(patch.object(capture.threading, "Thread"))
        self.enterContext(patch.object(capture.queue, "Queue")).return_value.get.return_value = True
        self.enterContext(patch.object(capture, "content", return_value={}))
        for failure in (OSError(), subprocess.TimeoutExpired("voice", 5)):
            with patch.object(subprocess, "Popen") as popen:
                proc = popen.return_value
                proc.poll.return_value = None
                proc.wait.side_effect = [failure, None]
                proc.stdout.close.side_effect = OSError
                with self.assertRaises(KeyboardInterrupt):
                    capture.run(1200, 1300, True)
                proc.terminate.assert_called_once()
                proc.kill.assert_called_once()
                proc.stdout.close.assert_called_once()
                self.assertEqual(proc.wait.call_count, 2)


def transient_once(operation):
    locked = True

    def attempt(*args):
        nonlocal locked
        if locked:
            locked = False
            error = PermissionError(errno.EACCES, "busy")
            error.winerror = 5
            raise error
        return operation(*args)

    return attempt


class CosyRender(Workspace):
    def setUp(self):
        super().setUp()
        self.out = self.root / "cosy3-demo-test"
        self.args = SimpleNamespace(out=self.out, scene="countdown", voice=None, seed=42,
                                    threads=3, style="directed", dry_run=False)
        self.signal = np.asarray([.1 * math.sin(i / 10) for i in range(12000)])
        sf = SimpleNamespace(read=Mock(return_value=(self.signal, 24000)), write=wav)
        self.enterContext(patch.dict(sys.modules, numpy=np, soundfile=sf))
        sources = {key: b"anchor" for key in cosy.h.PINS}
        self.enterContext(patch.object(cosy.h, "sources", return_value=(None, sources, "fixture")))
        self.model = self.enterContext(patch.object(cosy, "engine")).return_value

    def test_interrupt_second_clip_then_verify(self):
        self.model.side_effect = [(self.signal, 24000), KeyboardInterrupt]
        with self.assertRaises(KeyboardInterrupt):
            cosy.render(self.args)
        self.assertEqual(self.model.call_count, 2)
        self.assert_clean(self.out)
        self.model.side_effect = None
        self.model.return_value = self.signal, 24000
        cosy.render(self.args)
        self.assertEqual(len(cosy.load_verified(self.out)["clips"]), 2)
        self.assertEqual(list(self.root.iterdir()), [self.out])

    def test_invalid_synthesis(self):
        for signal, rate in (([math.nan], 24000), ([math.inf], 24000), (self.signal, 16000),
                             ([[.1]], 24000), ([], 24000), ([0], 24000)):
            self.model.return_value = np.asarray(signal), rate
            with self.assertRaisesRegex(ValueError, "Invalid synthesis"):
                cosy.render(self.args)
            self.assert_clean(self.out)

    def test_staged_verification_failure(self):
        self.model.return_value = self.signal, 24000
        with patch.object(cosy, "_verify_folder", side_effect=ValueError), self.assertRaises(ValueError):
            cosy.render(self.args)
        self.assert_clean(self.out)


class Audio(Workspace):
    def setUp(self):
        super().setUp()
        self.mix = Mock(SR=24000, TARGET=-23., CEILING=-1.)
        self.mix.true_peak.return_value = -3.
        self.meter = self.mix.METER.integrated_loudness
        self.meter.return_value = -23.
        self.sf = MagicMock()
        self.src = self.sf.SoundFile.return_value.__enter__.return_value
        self.enterContext(patch.multiple(compare, create=True, mix=self.mix, sf=self.sf, np=np, audio_tools=Mock()))
        self.signal = np.asarray([.1] * 12000)
        self.info = dict(sourceRate=24000, sourceChannels=1, sourceLufs=-23.)
        self.clip = dict(sourceDurationMs=500, path="file", label="test", sourceSha256=compare.sha(b"data"))
        self.groups = [dict(clips=[self.clip])]

    def test_resampling(self):
        self.enterContext(patch.object(compare, "bounded", return_value=b"data"))
        self.src.format, self.src.channels, self.src.samplerate = "WAV", 1, 48000
        self.src.__len__.return_value = 24000
        self.src.read.return_value = np.asarray([[.1]] * 24000)
        buf = io.BytesIO()
        wav(buf, [.1] * 50, 48000)
        for bad in BAD:
            self.mix.resample_poly.return_value = np.asarray([bad])
            with self.assertRaisesRegex(ValueError, "重取樣"):
                compare.decode(self.clip)
            with self.assertRaisesRegex(ValueError, "重取樣"):
                challenge.decode(buf.getvalue(), "wav", 48000)

    def test_mp3(self):
        self.src.format, self.src.channels, self.src.samplerate = "MP3", 1, 24000
        for values in ([], [0, 0], [[1]]):
            self.src.read.return_value = np.asarray(values)
            with self.assertRaises(ValueError):
                challenge.decode(b"", "mp3", 24000)

    def test_measure(self):
        for bad in BAD:
            with self.assertRaisesRegex(ValueError, "目標"):
                compare.measure(b"", bad)
            self.sf.read.return_value = np.asarray([bad] * 12000), 24000
            with self.assertRaisesRegex(ValueError, "取樣"):
                compare.measure(b"", -23.)
            self.sf.read.return_value = self.signal, 24000
            for owner, name in ((self.mix.METER, "integrated_loudness"), (self.mix, "true_peak")):
                with patch.object(owner, name, return_value=bad), self.assertRaisesRegex(ValueError, "峰值無效"):
                    compare.measure(b"", -23.)

    def test_peaks_and_demo_metrics(self):
        decode = self.enterContext(patch.object(compare, "decode"))
        for bad in BAD:
            decode.return_value = np.asarray([bad] * 12000), self.info
            with self.assertRaisesRegex(ValueError, "取樣"):
                demo.match(self.groups)
            decode.return_value = self.signal, self.info
            with patch.object(self.mix, "true_peak", return_value=bad):
                with self.assertRaisesRegex(ValueError, "峰值"):
                    demo.match(self.groups)
                with self.assertRaisesRegex(ValueError, "峰值"):
                    compare.match_audio(("role", "cue"), "text", [self.clip], {})
            for key in ("lufs", "estimatedTruePeakDb"):
                metrics = dict(lufs=-23., estimatedTruePeakDb=-3.)
                metrics[key] = bad
                with patch.object(compare, "measure", return_value=metrics), self.assertRaisesRegex(ValueError, "量度"):
                    demo.match(self.groups)

    def test_pair_levels(self):
        with self.assertRaises(pairs.Invalid):
            pairs.target_level([])
        for bad in (*BAD, True, False):
            for values in ((bad, -3.), (-23., bad)):
                with self.assertRaises(pairs.Invalid):
                    pairs.target_level(iter([values]))

    def test_pair_measurement(self):
        audio = Mock(np=np)
        audio.loudness.Meter.return_value.integrated_loudness.return_value = -23.
        self.enterContext(patch.object(pairs, "tools", return_value=(None, audio)))
        for bad in BAD:
            invalid = np.asarray([bad])
            for signal, oversampled in ((invalid, self.signal), (self.signal, invalid)):
                audio.resample_poly.return_value = oversampled
                with patch.object(pairs, "references", return_value={str(self.root): signal}), \
                        self.assertRaises(pairs.Invalid) as caught:
                    list(pairs.matched({}))
                self.assertNotIn(str(self.root), str(caught.exception))


if __name__ == "__main__":
    unittest.main()
