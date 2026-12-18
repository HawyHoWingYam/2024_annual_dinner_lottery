"""Shared offline speech validation and audio processing. DSP dependencies are optional until use."""
import errno
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[2]
ART = ROOT / "artifacts"
VERSION = "demo-whole-v1"
SOURCE = ART / VERSION
ROLES = ("female_lively", "male_host")
LINES = {
    "countdown": "大家準備好未？三、二、一，開獎！",
    "congrats": "恭喜晒！掌聲鼓勵一下各位得獎同事！",
    "bonus_hype": "嘩！多謝特別加碼！全場掌聲同歡呼聲喺邊度呀？",
}
# Pin the actual public WAV contents, not just a user-editable manifest.
# This also prevents a validly rehashed pack with swapped voices being used.
PINS = {
    (ROLES[0], "countdown"): "4e8c80758b88c230575e34bba38eb36a0cfeb8e82a24c2b01a5ee2316a53f2fb",
    (ROLES[0], "congrats"): "5469d78f4ccad09df8e090741cf9ea457d923b746974df78079105bcc93629d5",
    (ROLES[0], "bonus_hype"): "389061848075018f2ecc06baa0384d2592c1766bb9a8d9f0df8610181a4d9493",
    (ROLES[1], "countdown"): "cc5b30a872b70848aaf158bd2cc42377260d780374645b129e95ece9cc0e07d7",
    (ROLES[1], "congrats"): "2316adaedd5c992e8f54c3789e30a48491e6555a9f2cee835382d8d0d7f15b1b",
    (ROLES[1], "bonus_hype"): "79407b4562380bcc992f570f1f1ec8d6b36b59d6526464db053dab91d1e443eb",
}
RATE = 16000
STAGE = 48000
SR = 24000
TARGET = -23.0
CEILING = -1.5


def _import_dsp():
    import numpy as np
    import pyloudnorm as pyln
    import soundfile as sf
    from scipy.signal import resample_poly

    return np, pyln, sf, resample_poly, pyln.Meter(SR)


def load_dsp():
    """Cache the libraries and meter only after every dependency loads."""
    global np, pyln, sf, resample_poly, METER
    if "METER" not in globals():
        np, pyln, sf, resample_poly, METER = _import_dsp()
    return np, pyln, sf, resample_poly, METER


def __getattr__(name):
    if name in {"np", "pyln", "sf", "resample_poly", "METER"}:
        load_dsp()
        return globals()[name]
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def audio_tools():
    """Let the comparison tool locate local dependencies before loading DSP."""
    if __package__:
        from . import expressive_compare as comparison
    else:
        import expressive_compare as comparison
    comparison.audio_tools()


def read(file):
    load_dsp()
    y, sr = sf.read(file)
    if sr != SR or y.ndim != 1 or not len(y) or not np.all(np.isfinite(y)):
        raise ValueError("Expected a 24kHz mono recording")
    return y


def _require_finite_1d(y, message):
    load_dsp()
    y = np.asarray(y, dtype=float)
    if y.ndim != 1 or not y.size or not np.isfinite(y).all():
        raise ValueError(message)
    return y


def true_peak(y):
    load_dsp()
    message = "Silent or non-finite audio has no measurable true peak"
    y = _require_finite_1d(y, message)
    peak = float(np.max(np.abs(resample_poly(y, 4, 1))))
    if not np.isfinite(peak) or peak <= 0.0:
        raise ValueError(message)
    return float(20.0 * np.log10(peak))


def normalize(y):
    load_dsp()
    y = _require_finite_1d(y, "Expected finite mono audio")
    loudness = float(METER.integrated_loudness(y))
    if not np.isfinite(loudness):
        raise ValueError("Silent or unmeasurable loudness cannot be normalized")
    try:
        scaled = y * (10.0 ** ((TARGET - loudness) / 20.0))
    except OverflowError as exc:
        raise ValueError("Normalized audio contains non-finite samples") from exc
    if not np.isfinite(scaled).all():
        raise ValueError("Normalized audio contains non-finite samples")
    return scaled


def _configure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8")
            except (OSError, ValueError, TypeError):
                pass


def _safe_print(*args):
    line = " ".join(map(str, args))
    try:
        print(line)
    except UnicodeEncodeError:
        encoding = getattr(sys.stdout, "encoding", None) or "ascii"
        sys.stdout.write(line.encode(encoding, errors="backslashreplace").decode(encoding) + "\n")


def _require_absent(dest):
    if dest.exists() or dest.is_symlink():
        raise FileExistsError(dest)


def _replace_with_retry(src, dest, *, reject_existing=False):
    _replace_file(src, Path(dest), reject_existing=reject_existing, delays=(.02, .04, .06))


def _replace_file(src, dest, *, reject_existing, delays):
    for attempt in range(len(delays) + 1):
        if reject_existing:
            _require_absent(dest)
        try:
            os.replace(src, dest)
            return
        except OSError as exc:
            transient = (isinstance(exc, PermissionError) or exc.errno in (errno.EACCES, errno.EPERM, errno.EBUSY)
                         or getattr(exc, "winerror", None) in (5, 32))
            if not transient or attempt == len(delays):
                raise
            time.sleep(delays[attempt])


def _stage_bytes(dest, payload):
    with tempfile.NamedTemporaryFile(dir=dest.parent, prefix=f".{dest.name}.tmp-", delete=False) as f:
        tmp = Path(f.name)
    try:
        with tmp.open("wb") as out:
            out.write(payload)
            out.flush()
            os.fsync(out.fileno())
        return tmp
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def _write_bytes_atomic(dest, payload, *, reject_existing=False):
    tmp = _stage_bytes(dest, payload)
    try:
        _replace_with_retry(tmp, dest, reject_existing=reject_existing)
    finally:
        tmp.unlink(missing_ok=True)


def _measure(file):
    load_dsp()
    result = read(file)
    lufs = float(METER.integrated_loudness(result))
    peak = true_peak(result)
    if not np.isfinite(lufs) or not np.isfinite(peak):
        raise ValueError("Non-finite WAV measurements")
    return {"durationMs": round(1000 * len(result) / SR), "lufs": round(lufs, 3),
            "estimatedTruePeakDb": round(peak, 2), "sha256": hashlib.sha256(file.read_bytes()).hexdigest()}


def _stage_wav(dest_dir, y, *, prefix):
    load_dsp()
    y = _require_finite_1d(y, "Expected finite mono audio")
    with tempfile.NamedTemporaryFile(dir=dest_dir, prefix=prefix, suffix=".wav", delete=False) as f:
        tmp = Path(f.name)
    try:
        with tmp.open("w+b") as out:
            sf.write(out, y, SR, format="WAV", subtype="PCM_16")
            out.flush()
            os.fsync(out.fileno())
        return tmp, _measure(tmp)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def save(file, y):
    load_dsp()
    _require_absent(file)
    tmp, meta = _stage_wav(file.parent, y, prefix=f".{file.stem}.tmp-")
    try:
        _replace_with_retry(tmp, file, reject_existing=True)
        return meta
    finally:
        tmp.unlink(missing_ok=True)


def check(ok, text):
    if not ok:
        raise ValueError(text)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def _drive_type(root):
    import ctypes
    return ctypes.windll.kernel32.GetDriveTypeW(root)


def _is_remote_or_unc(path: Path) -> bool:
    drive = path.drive
    letter = drive.removeprefix("\\\\?\\")
    if (os.name == "nt" and len(letter) == 2 and letter.endswith(":")
            and _drive_type(f"{letter}\\") == 4):
        return True
    return str(path).startswith(("\\\\", "//")) or drive.startswith("\\\\")


def physical(path):
    check(not _is_remote_or_unc(path) and
          not any(p.is_symlink() for p in (*reversed(path.parents), path)) and path.resolve() == path,
          "只接受本機原始目錄及檔案，請移除連結。")
    return path


def bounded(path, limit):
    physical(path)
    check(path.is_file() and 0 < path.stat().st_size <= limit, f"找不到或檔案過大 · {path.name}")
    return path.read_bytes()


def validate(doc):
    whole = doc["whole"]
    check(doc["schema"] == 1 and doc["version"] == doc["demoModel"] == VERSION and
          doc["synthetic"] is True and doc["channel"] == "roles" and
          doc["reviewStatus"] == "synthetic-unreviewed" and whole["baseVersion"] == "demo-speech-v1",
          "僅限指定的隔離合成綵排音庫。")
    check(len(whole["replacements"]) == len(PINS), "必須有六張整句聲卡。")
    rows = {}
    for r in whole["replacements"]:
        key = role, scene = r["voiceId"], r["scene"]
        check(key in PINS and key not in rows and r["sha256"] == PINS[key] and
              r["engine"] == "VoxCPM2" and r["personality"] == "lively" and r["emotion"] == "excited",
              "聲卡重複、來源或聲線不符。")
        anchor = r["anchorSha256"]
        check(re.fullmatch("[0-9a-f]{64}", r["sourceSha256"]) and
              (anchor is None or re.fullmatch("[0-9a-f]{64}", anchor)), "參考摘要格式錯誤。")
        matches = [a for a in doc["entries"] if a["takeId"] == r["takeId"]]
        check(len(matches) == 1, "整句用途缺失或重複。")
        a = matches[0]
        check(a["category"] == "soundboard" and a["key"] == "soundboard_" + scene and
              a["text"] == a["spokenText"] == LINES[scene] and a["ext"] == "wav" and
              all(a[k] == r[k] for k in ("voiceId", "personality", "emotion", "sha256", "durationMs")) and
              type(a["durationMs"]) is int and 2000 <= a["durationMs"] <= 10000,
              "只接受預先核對的六句公開試音稿。")
        rows[key] = {k: r[k] for k in ("sourceSha256", "anchorSha256", "durationMs", "sha256")}
    return rows


def references(rows):
    summary = {}
    for role in ROLES:
        takes = {s: rows[role, s] for s in LINES}
        roots = {s: r["anchorSha256"] or r["sourceSha256"] for s, r in takes.items()}
        own = [s for s, r in takes.items() if not r["anchorSha256"] and
               all(root == r["sourceSha256"] for root in roots.values())]
        summary[role] = dict(roots=roots, shared=len(set(roots.values())) == 1,
                             anchorScene=own[0] if len(own) == 1 else None)
    overlap = set(summary[ROLES[0]]["roots"].values()) & set(summary[ROLES[1]]["roots"].values())
    return dict(roles=summary, distinct=not overlap)


def sources():
    manifest = bounded(SOURCE / "manifest.json", 8 * 1024 * 1024)
    check(digest(manifest).encode() == bounded(SOURCE / "synthetic.only", 64), "隔離標記與清單不符。")
    rows = validate(json.loads(manifest))
    raw = {}
    for key, sha in PINS.items():
        data = bounded(SOURCE / "audio" / (sha + ".wav"), 1024 * 1024)
        check(digest(data) == sha, "六句公開 WAV 的內容校驗失敗。")
        raw[key] = data
    return rows, raw, digest(manifest)


def key_for(role, scene, source=None):
    return f"{role}-{scene}-" + ("whole" if source is None else "wet-" + source)


def other(role):
    return ROLES[1 - ROLES.index(role)]


def inputs_names():
    return [key_for(*key) for key in PINS]


def pitch_and_onset(x):
    """Short-lag YIN on 16 kHz voiced frames. Pitch range is descriptive only."""
    load_dsp()
    energy = np.mean(x[:len(x)//80*80].reshape(-1, 80)**2, axis=1)
    on = energy > 10**(-42/10)
    sustained = np.flatnonzero(on[1:] & on[:-1])
    onset = int(sustained[0])*5 if len(sustained) else None
    # 30 ms integration plus up to 14.4 ms of context, 10 ms hop.
    n, max_lag = 480, 230
    frames = np.lib.stride_tricks.sliding_window_view(x, n + max_lag)[::160].astype(float)
    frames = frames[np.mean(frames[:, :n]**2, axis=1) > 10**(-42/10)]
    if not len(frames):
        return None, onset
    power = np.pad(np.cumsum(frames**2, axis=1), ((0, 0), (1, 0)))
    corr = np.fft.irfft(np.fft.rfft(frames, 1024) *
                        np.conj(np.fft.rfft(frames[:, :n], 1024)))[:, 1:max_lag+1]
    diff = np.maximum(0, power[:, n:n+1] + power[:, n+1:] - power[:, 1:max_lag+1] - 2*corr)
    cmnd = diff * np.arange(1, max_lag+1) / np.maximum(1e-12, np.cumsum(diff, axis=1))
    mid = cmnd[:, 1:-1]
    low = (mid < .2) & (mid <= cmnd[:, :-2]) & (mid < cmnd[:, 2:])
    low[:, :30] = False   # first eligible lag is 32 samples (500 Hz)
    idx = np.flatnonzero(low.any(axis=1))
    if len(idx) < 8:
        return None, onset
    j = np.argmax(low[idx], axis=1) + 1
    l, m, r = (cmnd[idx, j+k] for k in (-1, 0, 1))
    lag = j + 1 + .5*(l-r) / np.maximum(l+r-2*m, 1e-12)
    a, b, c = map(float, np.percentile(RATE / lag, [10, 50, 90]))
    return dict(voicedFrames=len(idx), p10Hz=round(a, 1), p50Hz=round(b, 1),
                p90Hz=round(c, 1), spanSemitones=round(12 * math.log2(c/a), 2)), onset


def _atomic_write(path, data):
    temp = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False) as stream:
            temp = Path(stream.name)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        _replace_file(temp, path, reject_existing=False, delays=(.02,) * 8)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)
