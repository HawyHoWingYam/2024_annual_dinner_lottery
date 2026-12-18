"""A07 only. Prepare blind handover pairs from a local, post-LLVC browser export.

    python -B -X utf8 server/scripts/host_pairs.py artifacts/host-takes-TEST.json

Use the existing artifacts/voice-tools on PYTHONPATH. Only the panel JSON is
written to stdout. No recordings, identity information or filenames are saved.
"""
import base64
import binascii
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import struct
import sys

ROOT = Path(__file__).resolve().parents[2]
ARTIFACTS = ROOT / "artifacts"
VOICES = ("female_lively", "male_host")
CUES = ("countdown", "congrats", "bonus_hype")
SCENES = CUES + ("improv",)
ROUTES = ("direct", "converted")
RATE = 16000
TARGET = -23.0
CEILING = -1.0
HEADER = struct.Struct("<4sI4s4sIHHIIHH4sI")
MAX_WAV = HEADER.size + 20 * RATE * 2
MAX_B64 = 4 * ((MAX_WAV + 2) // 3)
MAX_INPUT = 8 * MAX_B64 + 64 * 1024


class Invalid(ValueError):
    """User-facing errors must never echo arbitrary input or local paths."""


def _configure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8")
            except (AttributeError, OSError, ValueError):
                pass


DRIVE_REMOTE = 4


def _win_drive_type(root: str):
    if os.name != "nt":
        return None
    try:
        import ctypes
        return int(ctypes.windll.kernel32.GetDriveTypeW(root))
    except (AttributeError, OSError, ValueError):
        return None


def _is_remote_path(path: Path) -> bool:
    raw = str(path)
    drive = path.drive
    if raw.startswith("\\\\") or raw.startswith("//") or drive.startswith("\\\\"):
        return True
    if not drive:
        return False
    root = drive if drive.endswith("\\") else drive + "\\"
    return _win_drive_type(root) == DRIVE_REMOTE


def _has_symlink_component(path: Path) -> bool:
    for candidate in (path, *path.parents):
        try:
            if candidate.is_symlink():
                return True
        except OSError:
            return True
    return False


def check(ok, message):
    if not ok:
        raise Invalid(message)


def unique(entries):
    obj = dict(entries)
    check(len(obj) == len(entries), "交接紀錄有重複欄位。")
    return obj


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def pcm(raw):
    """Accept exactly a browser PCM WAV. Exclude tags, extra chunks and trailing data."""
    frames, odd = divmod(len(raw) - HEADER.size, 2)
    check(not odd and RATE <= frames <= 20*RATE, "每段聲音須長一至二十秒。")
    check(HEADER.unpack_from(raw) == (b"RIFF", len(raw)-8, b"WAVE", b"fmt ", 16, 1, 1, RATE,
                                      RATE*2, 2, 16, b"data", frames*2),
          "只接受 16 kHz 單聲道 PCM16 WAV，唔可以附加其他資料。")
    samples = raw[HEADER.size:]
    check(samples != samples[:2]*frames, "交接片段無聲或無效。")
    return samples


def read_export(path):
    raw_path = Path(path)
    check(not _is_remote_path(raw_path), "請使用本機交接檔。")
    path = raw_path.absolute()
    name = re.fullmatch(r"host-takes-([A-Za-z0-9][A-Za-z0-9_-]{0,79})\.json", path.name)
    check(not _is_remote_path(path) and not _is_remote_path(ARTIFACTS)
          and name and path.parent == ARTIFACTS and not _has_symlink_component(path)
          and path.resolve() == path and path.is_file(),
          "請使用 artifacts 內原本嘅 host-takes-編號.json。")
    with path.open("rb") as source:
        data = source.read(MAX_INPUT+1)
    check(0 < len(data) <= MAX_INPUT, "交接檔案大小不符。")
    doc = json.loads(data.decode("utf-8-sig"), object_pairs_hook=unique)
    check(type(doc) is dict and set(doc) == {"format","testOnly","processedOnly","engine","sampleRate","clips"}
          and doc["format"] == "onigiri-host-takes-1" and type(doc["testOnly"]) is bool
          and doc["processedOnly"] is True and doc["engine"] == "LLVC"
          and type(doc["sampleRate"]) is int and doc["sampleRate"] == RATE
          and type(doc["clips"]) is list and len(doc["clips"]) == 8,
          "只接受完整八段、經 LLVC 處理嘅交接匯出檔。")
    check(doc["testOnly"] or not re.search(r"(?:^|[-_])test(?:$|[-_])", name[1], re.I),
          "測試檔案必須保留 testOnly 標記。")
    replies, hashes = {}, set()
    for clip in doc["clips"]:
        check(type(clip) is dict and set(clip) == {"voiceId","scene","sha256","audio"}
              and clip["voiceId"] in VOICES and clip["scene"] in SCENES,
              "交接片段嘅聲線、場景或欄位不符。")
        key = clip["voiceId"], clip["scene"]
        audio, sha = clip["audio"], clip["sha256"]
        check(key not in replies and isinstance(sha,str) and re.fullmatch("[0-9a-f]{64}", sha)
              and sha not in hashes, "交接用途或錄音重複，或者摘要不符。")
        check(isinstance(audio,str) and audio.isascii() and 0 < len(audio) <= MAX_B64, "交接音訊編碼不符。")
        try:
            raw = base64.b64decode(audio, validate=True)
        except binascii.Error as error:
            raise Invalid("交接音訊編碼不符。") from error
        check(digest(raw) == sha and base64.b64encode(raw).decode("ascii") == audio, "交接音訊摘要或編碼不符。")
        hashes.add(sha)
        replies[key] = pcm(raw)
    return doc["testOnly"], replies


def tools():
    # Keep all optional DSP dependencies out of fixture-only tests and input rejection.
    sys.path.insert(0, str(ROOT / "e2e"))
    try:
        import listening_whole as whole
        import listening_audio as audio
    finally:
        sys.path.pop(0)
    return whole, audio


def references(whole, audio):
    """Reuse the exact A07 identity checks and dry/wet transform. Skip A06 completely."""
    h = whole.handoff
    whole.validate(json.loads(h.bounded(whole.PREVIEW/"metrics.json", 1024*1024)))
    result = {}
    for voice in VOICES:
        for cue in CUES:
            _, direct, converted = whole.paths(voice, cue)
            for path, _, _ in (direct, converted):
                check(not _is_remote_path(path) and not _has_symlink_component(path), "請使用本機原始參考檔。")
                h.physical(path)
                check(path.is_file() and 0 < path.stat().st_size <= 3*1024*1024, "公開交接參考檔案不完整。")
            _, stage = audio.source(*direct)
            _, wet = audio.source(*converted)
            check(len(stage) % 3 == 0, "公開預製參考時長不符。")
            dry = stage.reshape(-1,3).mean(axis=1).astype("float32").astype("float64")
            result[voice,cue,"direct"] = dry
            result[voice,cue,"converted"] = wet
    return result


def target_level(levels):
    # One level for all twenty files, including both uses of every improv reference.
    # The extra margin allows for integer rounding before the final true-peak check.
    items = list(levels)
    check(bool(items) and all(isinstance(value, (int, float)) and not isinstance(value, bool)
                              and math.isfinite(value) for level, peak in items for value in (level, peak)),
          "音量或峰值無效。")
    result = min(TARGET, min(level + CEILING - .02 - peak for level, peak in items))
    check(math.isfinite(result), "目標音量無效。")
    return result


def matched(replies):
    whole, audio = tools()
    np = audio.np
    signals = references(whole, audio)
    for (voice, scene), samples in replies.items():
        signals[voice,scene,"reply"] = np.frombuffer(samples, dtype="<i2").astype("float64") / 32768
    meter = audio.loudness.Meter(RATE)

    def measure(signal):
        check(len(signal) > 0 and bool(np.isfinite(signal).all()), "交接音訊含無效取樣。")
        level = float(meter.integrated_loudness(signal))
        oversampled = audio.resample_poly(signal, 4, 1)
        check(len(oversampled) > 0 and bool(np.isfinite(oversampled).all()), "峰值量度失敗。")
        peak = float(np.max(np.abs(oversampled)))
        check(math.isfinite(level) and math.isfinite(peak) and peak > 0, "音量不足或無法量度。")
        peak_db = 20 * math.log10(peak)
        check(math.isfinite(peak_db), "峰值量度無效。")
        return level, peak_db

    levels = {k:measure(x) for k,x in signals.items()}
    target = target_level(levels.values())
    for key, signal in signals.items():
        gain = 10 ** ((target - levels[key][0]) / 20)
        check(math.isfinite(gain), "交接增益無效。")
        y = signal * gain
        check(bool(np.isfinite(y).all()) and float(np.max(np.abs(y))) < 1, "片段峰值過高。")
        wav = io.BytesIO()
        audio.sf.write(wav, y, RATE, format="WAV", subtype="PCM_16")
        raw = wav.getvalue()
        rounded = np.frombuffer(pcm(raw), dtype="<i2").astype("float64") / 32768
        level, peak = measure(rounded)
        check(abs(level-target) <= .1 and peak <= CEILING, "交接錄音未能配平，請檢查音量同峰值。")
        yield key, raw


def build(path: Path):
    test_only, replies = read_export(path)
    media, ids, pairs = {}, {}, []
    for key, wav in matched(replies):
        sha = digest(wav)
        check(key not in ids and sha not in media, "配平後用途或試音重複。")
        media[sha] = base64.b64encode(wav).decode("ascii")
        ids[key] = sha
    check(len(media) == 20, "未備齊二十段試音。")
    for voice in VOICES:
        for scene in SCENES:
            cue = "congrats" if scene == "improv" else scene
            for route in ROUTES:
                pairs.append(dict(voiceId=voice, scene=scene, route=route,
                                  ref=ids[voice,cue,route], reply=ids[voice,scene,"reply"]))
    return dict(format="onigiri-host-pairs-1", testOnly=test_only, media=media, pairs=pairs)


def main(argv=None):
    _configure_utf8_stdio()
    args = sys.argv[1:] if argv is None else argv
    try:
        check(len(args)==1, "請指定一份本機交接匯出檔。")
        for variable in ("OPENBLAS_NUM_THREADS","MKL_NUM_THREADS","OMP_NUM_THREADS","NUMEXPR_NUM_THREADS"):
            os.environ[variable] = "1"
        result = build(Path(args[0]))
        print(json.dumps(result, separators=(",",":"), allow_nan=False))
        return 0
    except Invalid as exc:
        print(str(exc), file=sys.stderr)
    except (OSError, ValueError, TypeError, KeyError, ImportError, RuntimeError, ArithmeticError):
        print("無法建立交接盲聽。請核對本機匯出檔、公開參考版本同 voice-tools。", file=sys.stderr)
    return 1


if __name__ == "__main__":
    _configure_utf8_stdio()
    raise SystemExit(main())
