"""Small, single-utterance NumPy transforms for a 16 kHz MeanVC2 stream."""
from functools import lru_cache
import math

import numpy as np


_HOP = 160
_FRAME = 400
_FFT = 512
_BANDS = 80
_POVEY = np.hanning(_FRAME) ** 0.85
_LOG_FLOOR = float(np.finfo(np.float32).eps)


def _mel_weights(fft=_FFT, rate=16000, bands=_BANDS, fmin=20.0, fmax=8000.0):
    if type(fft) is not int or fft < 2 or fft % 2 or type(bands) is not int or not 1 <= bands <= fft // 2:
        raise ValueError("Expected even FFT size and 1 to fft/2 mel bands")
    try:
        valid = all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)
                    for x in (rate, fmin, fmax))
    except OverflowError:
        valid = False
    if not valid or rate <= 0 or not 0 <= fmin < fmax <= rate / 2:
        raise ValueError("Expected finite ordered frequencies within Nyquist")
    # Map each positive frequency to its fractional index on the mel grid.
    # The common mel scale factor cancels in the ratio. Skip Nyquist.
    low, high = np.log1p(np.array([fmin, fmax], dtype=np.float64) / 700)
    if high <= low or not math.isfinite(1 / rate):
        raise ValueError("Mel frequency interval cannot be represented")
    freqs = np.fft.rfftfreq(fft, 1 / rate)[:-1]
    index = (np.log1p(freqs / 700) - low) * ((bands + 1) / (high - low))
    offsets = np.arange(1, bands + 1)[:, None] - index
    return np.maximum(1 - np.abs(offsets), 0)


_BANK = _mel_weights()


def _finite(array):
    if array.dtype.kind not in "if" or not np.isfinite(array).all():
        raise ValueError("Expected finite signed integer or floating-point data")
    return array


def _float32(array):
    with np.errstate(over="ignore"):
        return _finite(array.astype(np.float32, copy=False))


def fbank(pcm):
    """Return [frames, 80] float32 log powers from mono floats or signed PCM16.

    Floats use the standard sample / 32768 convention. The reference encoder
    expects sample / 32767 before Kaldi's 16-bit scaling. Apply that correction
    once here. Only complete 25 ms windows contribute, at a 10 ms hop.
    """
    signal = np.asarray(pcm)
    if signal.ndim != 1 or signal.dtype.kind not in "if":
        raise ValueError("Expected a one-dimensional float or signed PCM16 signal")
    if signal.dtype.kind == "i":
        if signal.dtype != np.int16 and signal.size and (signal.min() < -32768 or signal.max() > 32767):
            raise ValueError("Signed PCM outside the 16-bit range")
        signal = signal.astype(np.float32) / np.float32(32768)
    else:
        signal = _float32(_finite(signal))
    if signal.size < _FRAME:
        return np.empty((0, _BANDS), np.float32)

    with np.errstate(over="ignore"):
        scaled = _finite(signal * np.float32(32768 * (32768 / 32767)))
    windows = np.lib.stride_tricks.sliding_window_view(scaled, _FRAME)[::_HOP]
    centered = windows - windows.mean(axis=1, dtype=np.float64, keepdims=True)
    # First sample uses its own predecessor and the Povey window starts at 0.
    filtered = np.empty_like(centered)
    filtered[:, 0] = 0
    np.multiply(centered[:, :-1], -0.97, out=filtered[:, 1:])
    filtered[:, 1:] += centered[:, 1:]
    filtered *= _POVEY
    power = np.abs(np.fft.rfft(filtered, n=_FFT)[:, :-1])
    np.square(power, out=power)
    # Tiny batches (often 11 frames) do not need a threaded BLAS dispatch.
    bands = np.einsum("tf,mf->tm", power, _BANK, optimize=False)
    np.maximum(bands, _LOG_FLOOR, out=bands)
    np.log(bands, out=bands)
    return _float32(bands)


@lru_cache(maxsize=8)
def _interpolation(length, align_corners):
    count = 4 * length
    if align_corners:
        source = np.linspace(0, length - 1, count)
    else:
        source = np.clip(np.arange(count) * 0.25 - 0.375, 0, length - 1)
    left = np.minimum(source.astype(np.intp), length - 2)
    right_weight = (source - left)[:, None]
    return left, 1 - right_weight, right_weight


def upsample(bn, *, align_corners=True):
    """Linearly expand [1, T, 256] to [1, 4*T, 256] along time only.

    The model uses endpoint alignment. False selects half-pixel centres.
    """
    if not isinstance(align_corners, bool):
        raise ValueError("Expected boolean align_corners")
    raw = np.asarray(bn)
    if raw.ndim != 3 or raw.shape[0] != 1 or raw.shape[2] != 256:
        raise ValueError("Expected bottleneck shape [1, T, 256]")
    features = _float32(_finite(raw))
    length = features.shape[1]
    if length < 2:
        return np.repeat(features, 4, axis=1)
    left, a, b = _interpolation(length, align_corners)
    expanded = features[0, left] * a + features[0, left + 1] * b
    return _float32(expanded)[None]


_VOCODER_FFT = 4 * _HOP
_HANN = np.hanning(_VOCODER_FFT + 1)[:-1]  # periodic
_PHASE_ENERGY = np.square(_HANN).reshape(4, _HOP)
_FULL_ENERGY = _PHASE_ENERGY.sum(axis=0)


def istft(real, imag):
    """Centred Vocos synthesis from two [1, 321, T] spectra to float32 mono.

    A centred inverse transform returns 160*(T-1) samples. Zero or one
    frame has no complete output interval. Supply context across chunks.
    """
    r, i = np.asarray(real), np.asarray(imag)
    if r.shape != i.shape or r.ndim != 3 or r.shape[:2] != (1, _VOCODER_FFT // 2 + 1):
        raise ValueError("Expected matching real and imaginary shapes [1, 321, T]")
    _finite(r)
    _finite(i)
    count = r.shape[2]
    if count < 2:
        return np.empty(0, np.float32)
    spectrum = np.empty((count, r.shape[1]), np.complex128)
    spectrum.real = r[0].T
    spectrum.imag = i[0].T
    signal = np.fft.irfft(spectrum, n=_VOCODER_FFT)
    signal *= _HANN

    # A window spans exactly four hops. Add only the intervals retained
    # after centre trimming, avoiding a Python loop over the time frames.
    hops = signal.reshape(count, 4, _HOP)
    mixed = hops[:-1, 2] + hops[1:, 1]
    mixed[:-1] += hops[2:, 0]
    mixed[1:] += hops[:-2, 3]
    energy = np.broadcast_to(_FULL_ENERGY, mixed.shape).copy()
    energy[0] -= _PHASE_ENERGY[3]
    energy[-1] -= _PHASE_ENERGY[0]
    mixed /= energy
    return _float32(mixed.ravel())
