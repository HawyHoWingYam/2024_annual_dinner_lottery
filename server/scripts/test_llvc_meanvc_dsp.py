"""Deterministic LLVC and MeanVC checks without model files or ONNX Runtime."""
import hashlib
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

if __package__:
    from . import llvc_blocks as blocks, llvc_state as state
else:
    import llvc_blocks as blocks
    import llvc_state as state

try:
    import numpy as np
except ModuleNotFoundError:
    np = None
else:
    if __package__:
        from . import meanvc_dsp as dsp
    else:
        import meanvc_dsp as dsp


def reference_bank():
    low, high = np.log1p(np.array([20., 8000.]) / 700)
    frequencies = np.fft.rfftfreq(512, 1 / 16000)[:-1]
    index = (np.log1p(frequencies / 700) - low) * (81 / (high - low))
    return np.maximum(1 - np.abs(np.arange(1, 81)[:, None] - index), 0)


def reference_fbank(signal):
    scaled = signal * np.float32(32768 * (32768 / 32767))
    frames = np.lib.stride_tricks.sliding_window_view(scaled, 400)[::160]
    centered = frames - frames.mean(axis=1, dtype=np.float64, keepdims=True)
    filtered = np.zeros_like(centered)
    filtered[:, 1:] = -0.97 * centered[:, :-1] + centered[:, 1:]
    filtered *= np.hanning(400) ** 0.85
    power = np.square(np.abs(np.fft.rfft(filtered, n=512)[:, :-1]))
    bands = np.einsum("tf,mf->tm", power, reference_bank(), optimize=False)
    return np.log(np.maximum(bands, float(np.finfo(np.float32).eps))).astype(np.float32)


@unittest.skipIf(np is None, "NumPy required")
class DspTests(unittest.TestCase):
    def bits(self, result, expected):
        self.assertEqual(result.dtype, np.float32)
        np.testing.assert_array_equal(result.view(np.uint32), expected.view(np.uint32))

    def test_bank_and_pcm(self):
        np.testing.assert_array_equal(dsp._BANK, reference_bank())
        sine = np.sin(np.arange(1200) * .13).astype(np.float32)
        impulse = np.zeros_like(sine)
        impulse[199] = 1
        for signal in (sine, impulse):
            self.bits(dsp.fbank(signal), reference_fbank(signal))
        for dtype in (np.int16, np.int32):
            pcm = (sine * 32767).astype(dtype)
            pcm[:2] = [-32768, 32767]
            self.bits(dsp.fbank(pcm), reference_fbank(pcm.astype(np.float32) / np.float32(32768)))
        self.bits(dsp.fbank(sine[:399]), np.empty((0, 80), np.float32))

    def test_interpolation(self):
        for length in (0, 1, 3):
            x = np.random.default_rng(35).normal(size=(1, length, 256)).astype(np.float32)
            for align in (True, False):
                if length < 2:
                    expected = np.repeat(x, 4, axis=1)
                else:
                    positions = np.linspace(0, 2, 12) if align else np.clip(np.arange(12)/4 - .375, 0, 2)
                    left = np.minimum(positions.astype(int), 1)
                    weight = (positions - left)[:, None]
                    expected = (x[:, left] * (1 - weight) + x[:, left + 1] * weight).astype(np.float32)
                self.bits(dsp.upsample(x, align_corners=align), expected)

    def test_round_trip(self):
        x = np.random.default_rng(416).normal(size=960).astype(np.float32)
        frames = np.lib.stride_tricks.sliding_window_view(np.pad(x, 320), 640)[::160]
        spec = np.fft.rfft(frames * np.hanning(641)[:-1]).T[None]
        self.bits(dsp.istft(spec.real, spec.imag), x)
        for n in (0, 1):
            short = spec[:, :, :n]
            self.bits(dsp.istft(short.real, short.imag), np.empty(0, np.float32))

    def test_invalid_arrays(self):
        for dtype in (bool, np.uint16, complex, object):
            self.assertRaises(ValueError, dsp.fbank, np.zeros(1, dtype))
            self.assertRaises(ValueError, dsp.upsample, np.zeros((1, 1, 256), dtype))
            bad = np.zeros((1, 321, 1), dtype)
            good = np.zeros(bad.shape)
            self.assertRaises(ValueError, dsp.istft, bad, good)
            self.assertRaises(ValueError, dsp.istft, good, bad)
        for signal in ([-32769], [32768], [[0]]):
            self.assertRaises(ValueError, dsp.fbank, signal)
        for shape in ((1, 256), (2, 1, 256), (1, 1, 255)):
            self.assertRaises(ValueError, dsp.upsample, np.zeros(shape))
        for bins in (320, 321):
            self.assertRaises(ValueError, dsp.istft, np.zeros((1, bins, 1)), np.zeros((1, bins, 2)))
        bad = np.zeros((1, 320, 2))
        self.assertRaises(ValueError, dsp.istft, bad, bad)

    def test_nonfinite_and_overflow(self):
        for value in (np.nan, np.inf, -np.inf, 1e39):
            for n in (1, 2):
                self.assertRaises(ValueError, dsp.fbank, np.full(n * 200, value))
                self.assertRaises(ValueError, dsp.upsample, np.full((1, n, 256), value))
                if not np.isfinite(value):
                    bad = np.full((1, 321, n), value)
                    good = np.zeros_like(bad)
                    self.assertRaises(ValueError, dsp.istft, bad, good)
                    self.assertRaises(ValueError, dsp.istft, good, bad)
        self.assertRaises(ValueError, dsp.fbank, np.full(400, 1e35, np.float32))
        # A flat real spectrum places its impulse at the zero of the Hann window.
        spectrum = np.full((1, 321, 3), 1e39)
        spectrum[:, 1::2] *= -1
        self.assertRaises(ValueError, dsp.istft, spectrum, np.zeros_like(spectrum))

    def test_parameters(self):
        for flag in (1, 0, "true", None):
            self.assertRaises(ValueError, dsp.upsample, np.zeros((1, 3, 256)), align_corners=flag)
        for key, values in dict(fft=(0, 3, True, 512.), bands=(0, 257, True, 2.),
                                rate=(0, -1, np.nan, True), fmin=(-1, 8000, 9000, False),
                                fmax=(8001, 20, np.inf, True)).items():
            for value in values:
                with self.subTest(key=key, value=value):
                    self.assertRaises(ValueError, dsp._mel_weights, **{key: value})
        self.assertEqual(dsp._mel_weights(8, 8000, 4, 0, 4000).shape, (4, 4))


class GuardTests(unittest.TestCase):
    def test_samples_and_bytes(self):
        for n in (True, False, 416., 320, "../208", []):
            self.assertRaises(ValueError, blocks.candidate_path, n)
            self.assertRaises(ValueError, blocks.derive, b"", n)
            self.assertRaises(ValueError, blocks.build, n)
        for raw in ("", None, memoryview(b"x")):
            self.assertRaises(ValueError, blocks.derive, raw, 208)

    def test_fields(self):
        for value in (False, -1, 2**64, 1., "1", None):
            self.assertRaises(ValueError, state._varint, value)
            self.assertRaises(ValueError, state._entry, 1, value)
        for number in (True, 0, -1, 1 << 29, 1.):
            self.assertRaises(ValueError, state._entry, number, 0)
        self.assertEqual(state._entry(1, bytearray(b"a")), b"\x0a\x01a")

    def test_timings(self):
        for bad in ([], [10**400], [True], [-1], [float("inf")], [0, float("nan")], ["1"]):
            self.assertRaises(ValueError, state._summary, bad)
        self.assertEqual(state._summary([0, 1., 2])["p50"], 1.)

    def test_compare_arguments(self):
        with patch.object(state, "_verified", side_effect=AssertionError):
            for n in (True, 2., "2", 1, 4097):
                self.assertRaises(ValueError, state.compare, None, n, False)
            for flag in (1, 0, None, "true"):
                self.assertRaises(ValueError, state.compare, None, 2, flag)


class FileTests(unittest.TestCase):
    graph = b"model"
    sha = hashlib.sha256(graph).hexdigest()

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.path = self.root / "model"

    def test_publish(self):
        with patch.object(blocks.os, "fsync", wraps=blocks.os.fsync) as sync:
            for _ in range(2):
                self.assertEqual(blocks.write_verified(self.path, self.graph, self.sha), self.path)
            sync.assert_called_once()
        self.assertEqual(state._verified(self.path, self.sha), self.graph)
        self.assertEqual(list(self.root.iterdir()), [self.path])
        self.path.write_bytes(b"other")
        self.assertRaises(FileExistsError, blocks.write_verified, self.path, self.graph, self.sha)
        self.assertEqual(self.path.read_bytes(), b"other")

    def test_failed_sync(self):
        with patch.object(blocks.os, "fsync", side_effect=OSError):
            self.assertRaises(OSError, blocks.write_verified, self.path, self.graph, self.sha)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_publish_arguments(self):
        for sha in (None, self.sha.upper(), "0"*64, "g"*64, self.sha[:-1]):
            self.assertRaises(ValueError, blocks.write_verified, self.path, self.graph, sha)
        self.assertRaises(ValueError, blocks.write_verified, self.path, memoryview(self.graph), self.sha)
        self.assertFalse(self.path.exists())

    def test_bounds(self):
        for size in (0, blocks.MODEL_LIMIT):
            with self.path.open("wb") as f:
                f.truncate(size)
            with patch.object(Path, "read_bytes", side_effect=AssertionError):
                self.assertRaises(ValueError, blocks.build, 416, self.root, source=self.path)
                self.assertRaises(ValueError, state.build, self.root, source=self.path)
                self.assertRaises(ValueError, state._verified, self.path, self.sha)
            data = bytes(size)
            digest = state.digest(data)
            self.assertRaises(ValueError, blocks.write_verified, self.root / "out", data, digest)
            self.path.write_bytes(self.graph)
            with patch.object(Path, "read_bytes", return_value=data):
                self.assertRaises(ValueError, state._verified, self.path, digest)

    def reject_path(self, path):
        with patch.object(Path, "is_file", side_effect=AssertionError), \
                patch.object(Path, "mkdir", side_effect=AssertionError), \
                patch.object(Path, "resolve", side_effect=AssertionError):
            self.assertRaises(ValueError, blocks.build, 416, source=path)
            self.assertRaises(ValueError, blocks.write_verified, path, self.graph, self.sha)
            self.assertRaises(ValueError, state._verified, path, self.sha)
            self.assertRaises(ValueError, state.build, path.parent)

    def test_unc(self):
        self.reject_path(Path("//server/share/model"))

    def test_remote_drive(self):
        with patch.object(Path, "drive", "Z:"), patch.object(blocks, "_drive_type", return_value=4):
            self.reject_path(self.path)

    def test_links(self):
        for attr in ("is_symlink", "is_junction"):
            for target in (self.root, state.candidate_path(self.root)):
                with patch.object(Path, attr, lambda p: p == target, create=True):
                    self.reject_path(state.candidate_path(self.root))
            with patch.object(Path, attr, lambda p: p == self.root, create=True):
                deep = self.root / "dir" / "file"
                self.assertRaises(ValueError, state._verified, deep, self.sha)
                self.assertRaises(ValueError, state.build, deep.parent)


class Session:
    def __init__(self):
        self.inputs = [SimpleNamespace(name=name.decode(), shape=shape)
                       for name, shape in zip(state.INPUTS, [(1, 1, 448), [1, 2], [2], [3], [1, 4]])]
        self.outputs = [np.ones((1, 1, 416), np.float32)]
        self.outputs.extend(np.zeros(i.shape, np.float32) for i in self.inputs[1:])

    def get_inputs(self):
        return self.inputs

    def get_outputs(self):
        return [SimpleNamespace(shape=[1, 1, 416])]

    def run(self, _, feed):
        return self.outputs


@unittest.skipIf(np is None, "NumPy required")
class CompareTests(unittest.TestCase):
    def compare(self, a, b, benchmark=False):
        live = SimpleNamespace(load_session=Mock(side_effect=[a, b]))
        modules = {"onnxruntime": SimpleNamespace(__version__="mock"), "live_voice": live}
        with patch.dict(sys.modules, modules), patch.object(state, "_verified"), \
                patch.object(state.time, "perf_counter_ns", return_value=0):
            if state.__package__:
                with patch.object(sys.modules[state.__package__], "live_voice", live, create=True):
                    return state.compare("candidate", 2, benchmark)
            return state.compare("candidate", 2, benchmark)

    def test_valid(self):
        report = self.compare(Session(), Session())
        self.assertTrue(report["bitwiseEqual"])
        timed = self.compare(Session(), Session(), True)
        self.assertIsNone(timed["speedup"])
        self.assertEqual(timed["checkedBlocks"], 11)

    def test_interface(self):
        for index, shape in [(0, [1, 1, 416]), (0, [True, 1, 448]), (1, []), (1, None),
                             (1, [1, 3]), (2, [True]), (3, [2.]), (4, ["time"])] + [
                                 (1, [1, d, 2]) for d in (0, -1, None)]:
            bad = Session()
            bad.inputs[index].shape = shape
            self.assertRaises(ValueError, self.compare, Session(), bad)
            if shape != [1, 3]:
                self.assertRaises(ValueError, self.compare, bad, bad)
        bad = Session()
        bad.inputs[-1].name = "other"
        self.assertRaises(ValueError, self.compare, bad, Session())
        bad.inputs.pop()
        self.assertRaises(ValueError, self.compare, Session(), bad)

    def test_nonfinite(self):
        for index in range(5):
            for value in (np.nan, np.inf, -np.inf):
                bad = Session()
                bad.outputs[index].flat[0] = value
                self.assertRaises(ValueError, self.compare, bad, bad)
                self.assertRaises(ValueError, self.compare, Session(), bad)

    def test_output_contract(self):
        for index, shape in ((0, (1, 1, 0)), (0, (1, 1, 415)), (1, (2, 1)), (4, (1, 5))):
            bad = Session()
            bad.outputs[index] = np.ones(shape, np.float32)
            self.assertRaises(ValueError, self.compare, bad, bad)
        bad = Session()
        bad.outputs[1].flat[0] = -0.
        self.assertRaises(ValueError, self.compare, Session(), bad)
        bad.outputs[1] = bad.outputs[1].astype(np.float64)
        self.assertRaises(ValueError, self.compare, bad, bad)
        bad.outputs.pop()
        self.assertRaises(ValueError, self.compare, Session(), bad)


if __name__ == "__main__":
    unittest.main()
