"""Offline speech fixtures use only temporary files and synthetic tones."""
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

if __package__:
    from . import offline_audio_utils as audio
else:
    import offline_audio_utils as audio


def manifest():
    takes, entries = [], []
    for (role, scene), sha in audio.PINS.items():
        source = audio.digest(f"{role}-{scene}".encode())
        anchor = None if scene == "countdown" else audio.digest(f"{role}-countdown".encode())
        take = dict(voiceId=role, scene=scene, takeId=f"{role}-{scene}", durationMs=3000,
                    engine="VoxCPM2", personality="lively", emotion="excited",
                    sha256=sha, sourceSha256=source, anchorSha256=anchor)
        takes.append(take)
        entries.append(dict(take, category="soundboard", key="soundboard_" + scene, ext="wav",
                            text=audio.LINES[scene], spokenText=audio.LINES[scene]))
    return dict(schema=1, version=audio.VERSION, demoModel=audio.VERSION, synthetic=True,
                channel="roles", reviewStatus="synthetic-unreviewed", entries=entries,
                whole=dict(baseVersion="demo-speech-v1", replacements=takes))


class AsciiOutput(io.StringIO):
    encoding = "ascii"

    def write(self, value):
        value.encode(self.encoding)
        return super().write(value)


class OfflineHelpers(unittest.TestCase):
    def test_utf8_stdio_and_ascii_fallback(self):
        for configurable in (True, False):
            with self.subTest(configurable=configurable):
                def stream():
                    return io.TextIOWrapper(io.BytesIO(), encoding="ascii") if configurable else AsciiOutput()

                with stream() as out, stream() as err, patch.multiple(sys, stdout=out, stderr=err):
                    audio._configure_utf8_stdio()
                    audio._safe_print("多謝晒", "🎤")
                    if configurable:
                        out.flush()
                        self.assertEqual((out.encoding, err.encoding), ("utf-8", "utf-8"))
                        self.assertEqual(out.buffer.getvalue().decode().strip(), "多謝晒 🎤")
                    else:
                        self.assertEqual(out.getvalue().strip(), r"\u591a\u8b1d\u6652 \U0001f3a4")

    def test_transient_retries(self):
        with patch.object(audio.time, "sleep"), patch.object(audio.os, "replace") as replace:
            replace.side_effect = [PermissionError(), PermissionError(), PermissionError(), None]
            audio._replace_with_retry("src", "dest")
            self.assertEqual(replace.call_count, 4)
            replace.reset_mock()
            replace.side_effect = PermissionError()
            with self.assertRaises(PermissionError):
                audio._replace_with_retry("src", "dest")
            self.assertEqual(replace.call_count, 4)

    def test_stdlib_only_callers(self):
        script = """
import sys
import cosy_pilot, delivery_lab, opening_compare, offline_audio_utils as audio
from offline_audio_utils import read, normalize, save, CEILING, true_peak
assert cosy_pilot.h is delivery_lab.base is opening_compare.offline_audio_utils is audio
assert not {'numpy', 'pyloudnorm', 'scipy', 'soundfile'} & sys.modules.keys()
assert 'METER' not in vars(audio)
assert not hasattr(audio, 'unknown')
"""
        subprocess.run([sys.executable, "-B", "-E", "-S", "-c", script],
                       cwd=Path(__file__).resolve().parent, check=True)

    def test_lazy_loading_retries_after_missing_dependency(self):
        script = """
import sys
from unittest.mock import Mock
import offline_audio_utils as audio
import expressive_compare as compare

sys.modules["numpy"] = Mock()
try:
    audio.load_dsp()
except ModuleNotFoundError as exc:
    assert exc.name == "pyloudnorm"
else:
    raise AssertionError("Expected a missing DSP dependency")
assert "np" not in vars(audio)
for name in ("pyloudnorm", "soundfile", "scipy", "scipy.signal"):
    sys.modules[name] = Mock()
meter = audio.METER
audio.audio_tools()
assert compare.mix is audio and compare.np is audio.np and compare.sf is audio.sf
assert audio.load_dsp() == (audio.np, audio.pyln, audio.sf, audio.resample_poly, meter)
audio.pyln.Meter.assert_called_once_with(24000)
"""
        subprocess.run([sys.executable, "-B", "-E", "-S", "-c", script],
                       cwd=Path(__file__).resolve().parent, check=True)

    def test_checks_and_names(self):
        audio.check(True, "ok")
        with self.assertRaisesRegex(ValueError, "invalid"):
            audio.check(False, "invalid")
        self.assertEqual(audio.digest(b"test"), hashlib.sha256(b"test").hexdigest())
        first, second = audio.ROLES
        self.assertEqual(audio.other(first), second)
        self.assertEqual(audio.other(second), first)
        self.assertEqual(audio.key_for(first, "congrats"), f"{first}-congrats-whole")
        self.assertEqual(audio.key_for(first, "congrats", second), f"{first}-congrats-wet-{second}")
        self.assertEqual(len(set(audio.inputs_names())), 6)

    def test_local_bounded_files(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        file = root / "sample"
        file.write_bytes(b"abc")
        self.assertEqual(audio.bounded(file, 3), b"abc")
        with self.assertRaises(ValueError):
            audio.bounded(file, 2)
        file.write_bytes(b"")
        with self.assertRaises(ValueError):
            audio.bounded(file, 3)
        with self.assertRaises(ValueError):
            audio.physical(Path("//host/share/clip.wav"))
        # Windows may require elevated privileges to create a real link.
        with patch.object(Path, "is_symlink", lambda p: p == root), self.assertRaises(ValueError):
            audio.physical(file)

    def test_pinned_takes_and_shared_references(self):
        doc = manifest()
        rows = audio.validate(doc)
        self.assertEqual(set(rows), set(audio.PINS))
        refs = audio.references(rows)
        self.assertTrue(refs["distinct"])
        for role in audio.ROLES:
            self.assertTrue(refs["roles"][role]["shared"])
            self.assertEqual(refs["roles"][role]["anchorScene"], "countdown")
        first, second = audio.ROLES
        rows[first, "congrats"]["anchorSha256"] = rows[second, "countdown"]["sourceSha256"]
        refs = audio.references(rows)
        self.assertFalse(refs["distinct"])
        self.assertFalse(refs["roles"][first]["shared"])
        doc["entries"][0]["sha256"] = doc["whole"]["replacements"][0]["sha256"] = "f" * 64
        with self.assertRaises(ValueError):
            audio.validate(doc)

    def test_sources_verifies_marker_and_wav_content(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.object(audio, "SOURCE", root))
        raw = {key: str(key).encode() for key in audio.PINS}
        pins = {key: audio.digest(data) for key, data in raw.items()}
        self.enterContext(patch.object(audio, "PINS", pins))
        (root / "audio").mkdir()
        for key, sha in pins.items():
            (root / "audio" / (sha + ".wav")).write_bytes(raw[key])
        data = json.dumps(manifest()).encode()
        (root / "manifest.json").write_bytes(data)
        marker = root / "synthetic.only"
        marker.write_bytes(b"0" * 64)
        with self.assertRaises(ValueError):
            audio.sources()
        marker.write_bytes(audio.digest(data).encode())
        self.assertEqual(audio.sources()[1:], (raw, audio.digest(data)))
        next((root / "audio").iterdir()).write_bytes(b"changed")
        with self.assertRaises(ValueError):
            audio.sources()

    def test_atomic_write_rechecks_destination_after_contention(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        dest = root / "sample"
        with patch.object(audio.os, "replace", side_effect=PermissionError), \
                patch.object(audio.time, "sleep", side_effect=lambda delay: dest.write_bytes(b"other")):
            with self.assertRaises(FileExistsError):
                audio._write_bytes_atomic(dest, b"new", reject_existing=True)
        self.assertEqual(dest.read_bytes(), b"other")
        self.assertEqual(list(root.iterdir()), [dest])
        audio._atomic_write(dest, b"updated")
        self.assertEqual(dest.read_bytes(), b"updated")


class OfflineDSP(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            cls.np = audio.np
        except ModuleNotFoundError as exc:
            if exc.name not in {"numpy", "pyloudnorm", "scipy", "soundfile"}:
                raise
            raise unittest.SkipTest(f"Missing optional DSP package {exc.name}") from exc

    def tone(self, rate):
        return .25 * self.np.sin(2 * self.np.pi * 200 * self.np.arange(rate) / rate)

    def test_shared_meter_and_comparison(self):
        meter = audio.METER
        audio.audio_tools()
        if __package__:
            from . import expressive_compare as compare
        else:
            import expressive_compare as compare
        self.assertIs(compare.mix, audio)
        self.assertIs(compare.np, self.np)
        self.assertIs(compare.sf, audio.sf)
        self.assertIs(audio.load_dsp()[-1], meter)

    def test_loudness_and_true_peak(self):
        signal = self.tone(audio.SR)
        self.assertAlmostEqual(audio.true_peak(signal), -12.04, delta=.05)
        normalized = audio.normalize(signal)
        self.assertAlmostEqual(audio.METER.integrated_loudness(normalized), audio.TARGET, places=3)

    def test_invalid_measurements(self):
        np = self.np
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for invalid in ([], np.zeros(12000), np.zeros(audio.SR), [np.nan], [np.inf], [[1, 2]]):
            for function in (audio.normalize, audio.true_peak):
                with self.subTest(function=function), self.assertRaises(ValueError):
                    function(invalid)
        for target, method in ((audio.METER, "integrated_loudness"), (audio, "true_peak")):
            with patch.object(target, method, return_value=np.inf), self.assertRaises(ValueError):
                audio.save(root / "bad.wav", self.tone(audio.SR))
            self.assertEqual(list(root.iterdir()), [])

    def test_save_cleanup_retry_and_no_overwrite(self):
        signal = self.tone(audio.SR)
        for target, method, error in ((audio.sf, "write", OSError), (audio.os, "replace", KeyboardInterrupt)):
            with self.subTest(method=method), tempfile.TemporaryDirectory() as folder:
                dest = Path(folder) / "tone.wav"
                with patch.object(target, method, side_effect=error), self.assertRaises(error):
                    audio.save(dest, signal)
                self.assertEqual(list(dest.parent.iterdir()), [])
                meta = audio.save(dest, signal)
                self.assertEqual(meta["sha256"], hashlib.sha256(dest.read_bytes()).hexdigest())
                with self.assertRaises(FileExistsError):
                    audio.save(dest, -signal)
                self.assertEqual(meta["sha256"], hashlib.sha256(dest.read_bytes()).hexdigest())

    def test_pcm_roundtrip_and_overwrite_guard(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        path = root / "tone.wav"
        signal = audio.normalize(self.tone(audio.SR))
        meta = audio.save(path, signal)
        self.np.testing.assert_allclose(audio.read(path), signal, atol=1 / 32768)
        self.assertEqual(meta["durationMs"], 1000)
        self.assertAlmostEqual(meta["lufs"], audio.TARGET, delta=.01)
        with self.assertRaises(FileExistsError):
            audio.save(path, -signal)
        self.assertEqual(meta["sha256"], audio.digest(path.read_bytes()))
        self.assertEqual(list(root.iterdir()), [path])

    def test_pitch_and_onset(self):
        silence = self.np.zeros(audio.RATE // 10)
        self.assertEqual(audio.pitch_and_onset(silence), (None, None))
        pitch, onset = audio.pitch_and_onset(self.np.concatenate([silence, self.tone(audio.RATE)]))
        self.assertEqual(onset, 100)
        self.assertAlmostEqual(pitch["p50Hz"], 200, delta=1)


if __name__ == "__main__":
    unittest.main()
