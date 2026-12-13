"""Offline numerical checks. Run with python -B -X utf8 server/scripts/test_meanvc_dsp.py."""
import unittest

import numpy as np

if __package__:
    from .meanvc_dsp import fbank, istft, upsample
else:
    from meanvc_dsp import fbank, istft, upsample


class EncoderTests(unittest.TestCase):
    def test_frame_boundaries_and_log_floor(self):
        for size, length in ((0, 0), (399, 0), (400, 1), (559, 1), (560, 2),
                             (2000, 11), (3280, 19)):
            with self.subTest(samples=size):
                result = fbank(np.full(size, 0.125, np.float32))
                self.assertEqual(result.shape, (length, 80))
                self.assertEqual(result.dtype, np.float32)
                self.assertTrue(result.flags.c_contiguous)
                # A constant signal vanishes after framewise DC removal.
                np.testing.assert_array_equal(result, np.float32(-15.942385152878742))

    def test_known_impulse_pair_powers(self):
        pcm = np.zeros(400, np.int16)
        pcm[199:201] = [32767, -32767]
        # The zero-mean pair becomes three taps [1, -1.97, .97] * 32768.
        # Evaluate the windowed three-term Fourier polynomial at the
        # triangle bins to obtain these independent log powers.
        bands = [0, 8, 22, 27, 51, 60, 79]
        expected = [5.5523369084, 11.5791990723, 16.2403123909, 17.5696082177,
                    22.2780330541, 23.6928288671, 25.6456983591]
        np.testing.assert_allclose(fbank(pcm)[0, bands], expected, rtol=0, atol=1.2e-6)

    def test_pcm16_and_normalized_tone_match_without_input_changes(self):
        tone = np.rint(15000 * np.sin(np.arange(2000) * (np.pi / 8))).astype(np.int16)
        tone[:2] = [-32768, 32767]
        normalized = tone.astype(np.float32) / 32768
        before = normalized.copy()
        features = fbank(normalized)
        np.testing.assert_array_equal(normalized, before)
        np.testing.assert_array_equal(features, fbank(tone))
        np.testing.assert_array_equal(features, fbank(tone.astype(np.int32)))
        self.assertTrue(np.all(np.argmax(features[1:], axis=1) == 27))  # 1 kHz
        np.testing.assert_array_equal(features[1:], fbank(normalized[160:]))

    def test_mono_and_integer_range(self):
        for invalid in (np.zeros((1, 400)), [32768], [-32769], np.zeros(400, np.uint16)):
            with self.assertRaises(ValueError):
                fbank(invalid)


class InterpolationTests(unittest.TestCase):
    def test_endpoint_alignment_keeps_channels_independent(self):
        values = np.arange(256, dtype=np.float32)
        source = values[None, None, :] + np.array([0, 11, 22], np.float32)[None, :, None]
        result = upsample(source)
        self.assertEqual(result.shape, (1, 12, 256))
        self.assertEqual(result.dtype, np.float32)
        self.assertTrue(result.flags.c_contiguous)
        np.testing.assert_array_equal(result[0], np.arange(0, 24, 2)[:, None] + values)

    def test_half_pixel_alignment_clamps_both_ends(self):
        source = np.zeros((1, 2, 256), np.float32)
        source[0, 1, 47] = 8
        result = upsample(source, align_corners=False)
        np.testing.assert_array_equal(result[0, :, 47], [0, 0, 1, 3, 5, 7, 8, 8])
        self.assertEqual(np.count_nonzero(result), 6)

    def test_short_inputs_and_shapes(self):
        for n in (0, 1):
            source = np.full((1, n, 256), 0.75, np.float32)
            for endpoints in (True, False):
                result = upsample(source, align_corners=endpoints)
                self.assertEqual(result.shape, (1, n * 4, 256))
                np.testing.assert_array_equal(result, 0.75)
        for shape in ((2, 1, 256), (3, 256), (1, 2, 255)):
            with self.assertRaises(ValueError):
                upsample(np.empty(shape))


class SynthesisTests(unittest.TestCase):
    def test_dc_window_envelope_and_gain(self):
        real = np.zeros((1, 321, 6), np.float32)
        real[:, 0, :] = 640
        result = istft(real, np.zeros_like(real))
        # Unit inverse frames yield 1.5 / 1.25 at the leading edge, and
        # 2 / 1.5 throughout the region with four overlapping windows.
        self.assertAlmostEqual(float(result[0]), 1.2, places=6)
        np.testing.assert_allclose(result[160:-160], 4 / 3, atol=1e-6)

    def test_forward_transform_round_trip_including_first_and_last_hops(self):
        for count in (2, 3, 4, 12, 19):
            with self.subTest(frames=count):
                n = (count - 1) * 160
                wave = 0.37 * np.sin(np.arange(n) * (2 * np.pi * 733 / 16000))
                wave[0], wave[-1] = -0.5, 0.75
                padded = np.pad(wave, (320, 320))
                window = np.sin(np.arange(640) * (np.pi / 640)) ** 2
                spectra = np.stack([np.fft.rfft(window * padded[start:start + 640])
                                    for start in range(0, n + 1, 160)], axis=1)
                parts = spectra.astype(np.complex64)[None]
                result = istft(parts.real, parts.imag)
                self.assertEqual(result.shape, (n,))
                self.assertEqual(result.dtype, np.float32)
                self.assertTrue(result.flags.c_contiguous)
                np.testing.assert_allclose(result, wave, rtol=0, atol=1e-7)

    def test_empty_output_and_invalid_spectra(self):
        for n in (0, 1):
            spec = np.zeros((1, 321, n), np.float32)
            result = istft(spec, spec)
            self.assertEqual(result.shape, (0,))
            self.assertEqual(result.dtype, np.float32)
        good = np.zeros((1, 321, 3))
        with self.assertRaises(ValueError):
            istft(good, good[:, :, :2])
        with self.assertRaises(ValueError):
            istft(good[0], good[0])
        with self.assertRaises(ValueError):
            istft(good[:, :320], good[:, :320])


if __name__ == "__main__":
    unittest.main()
