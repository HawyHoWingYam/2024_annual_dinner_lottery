"""Compare public synthetic Cantonese takes locally. No synthesis, installation or approval."""
import argparse
import errno
import base64
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import subprocess
import shutil
import sys
import tempfile
import time

if __package__:
    from . import expressive_pilot as pilot
else:
    import expressive_pilot as pilot

ARTIFACTS = pilot.ARTIFACTS
FORMAT = "cantonese-comparison-v1"
HEX = re.compile("[0-9a-f]{64}")
MAX_SOURCE = 24 * 1024 * 1024
MAX_MEDIA = 16 * 1024 * 1024
KINDS = ("baseline", "rhythm", "whole")
DEMO = "demo-speech-v1"
DEMO_SHA = "e46a57bda9b84422a32c59af9216459834cc98672b468575d85ca2e0d74bc06a"
DEMO_LABELS = {"neutral": "節奏版 · 元氣／自然", "excited": "節奏版 · 元氣／興奮"}
THREADS = ("OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "OMP_NUM_THREADS", "NUMEXPR_NUM_THREADS")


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


def _retry_locked(operation, source, target):
    for attempt in range(5):
        try:
            return operation(source, target)
        except OSError as exc:
            transient = (getattr(exc, "winerror", None) in (5, 32)
                         or exc.errno in (errno.EACCES, errno.EBUSY))
            if not transient or attempt == 4:
                raise
            time.sleep(.05 * (attempt + 1))


def _publish_dir_exclusive(staging, out, exists_msg):
    def rename_new(source, target):
        require(not target.exists() and not target.is_symlink(), exists_msg)
        os.rename(source, target)

    try:
        _retry_locked(rename_new, staging, out)
    except OSError as exc:
        if isinstance(exc, (FileExistsError, IsADirectoryError)) or exc.errno == errno.ENOTEMPTY:
            raise ValueError(exists_msg) from exc
        raise


def _write_synced(path, data):
    with path.open("xb") as handle:
        handle.write(data)
        handle.flush()
        os.fsync(handle.fileno())


def _publish_file_exclusive(tmp, path, exists_msg):
    try:
        _retry_locked(os.link, tmp, path)
    except FileExistsError as exc:
        raise ValueError(exists_msg) from exc
    except OSError as exc:
        if exc.errno not in (errno.EPERM, errno.ENOTSUP, errno.EXDEV, errno.EINVAL):
            raise
        # Recheck on every attempt when the filesystem lacks hard links.
        def replace_new(source, target):
            require(not target.exists() and not target.is_symlink(), exists_msg)
            os.replace(source, target)

        _retry_locked(replace_new, tmp, path)


def _write_atomic_exclusive(path: Path, data: bytes, exists_msg: str):
    require(not path.exists(), exists_msg)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.tmp-", dir=str(path.parent))
    tmp = Path(tmp_name)
    try:
        try:
            handle = os.fdopen(fd, "wb")
        except BaseException:
            os.close(fd)
            raise
        with handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        _publish_file_exclusive(tmp, path, exists_msg)
    finally:
        tmp.unlink(missing_ok=True)


def audio_tools():
    # Load the shared meter and peak estimator while local audio dependencies are on sys.path.
    global mix, np, sf
    tools = pilot.ROOT / "artifacts/voice-tools"
    use_tools = (not _is_remote_path(tools) and not _has_symlink_component(tools)
                 and tools.is_dir() and tools.resolve() == tools.absolute())
    if use_tools:
        sys.path.insert(0, str(tools))
    try:
        if __package__:
            from . import offline_audio_utils as mix
        else:
            import offline_audio_utils as mix
        mix.load_dsp()
        np, sf = mix.np, mix.sf
    finally:
        if use_tools:
            sys.path.pop(0)


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def encoded(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True, allow_nan=False).encode("utf-8")


def local(path):
    path = Path(path)
    require(not _is_remote_path(path), "請使用本機資料夾")
    path = path.absolute()
    require(not _is_remote_path(path) and not _is_remote_path(ARTIFACTS), "請使用本機資料夾")
    require(ARTIFACTS in path.parents and not _has_symlink_component(path) and path.resolve() == path,
            "路徑須位於 artifacts 內，不可使用連結或跨目錄路徑")
    return path


def bounded(path, limit):
    path = local(path)
    require(path.is_file() and 0 < path.stat().st_size <= limit, f"檔案不存在、空白或過大 · {path.name}")
    return path.read_bytes()


def read_json(path):
    return json.loads(bounded(path, 1024 * 1024).decode("utf-8-sig"))


def take(kind, label, path, expected, **extra):
    require(kind in KINDS and isinstance(label, str) and label.strip() and
            len(label) <= 48 and label.isprintable(), "請填寫 1 至 48 個字的版本標籤")
    require(isinstance(expected, str) and HEX.fullmatch(expected), "請提供原檔的 SHA-256")
    return dict(kind=kind, label=label.strip(), path=local(path), sourceSha256=expected, **extra)


def manual_groups(path, lines):
    path = local(path)
    config = read_json(path)
    require(config.get("schema") == 1 and config.get("synthetic") is True and
            path.parent != ARTIFACTS, "請在獨立資料夾提供只含合成例句的 schema 1 清單")
    groups = {}
    for row in config["groups"]:
        key = row["voiceId"], row["scene"]
        require(key not in groups and key[0] in pilot.VOICES and key[1] in pilot.SCENES and row["text"] == lines[key[1]],
                "重複組合、聲線或公開原稿不符")
        clips = groups[key] = []
        for item in row["clips"]:
            file = Path(item["file"])
            require(not file.anchor and ":" not in str(file) and ".." not in file.parts and
                    file.suffix.lower() in (".wav", ".flac", ".mp3"),
                    "請使用清單目錄內的 WAV、FLAC 或 MP3 相對路徑")
            clips.append(take(item["kind"], item["label"], path.parent / file, item["sha256"].lower()))
    return groups


def core_pairs(base):
    """Keep the original six-item pilot contract independent of extra presets."""
    base = local(base)
    jobs, metrics = read_json(base / "jobs.json"), read_json(base / "metrics.json")
    expected = {(v, "soundboard_" + s) for v in pilot.VOICES for s in pilot.SCENES}
    entries = {(r["voiceId"], r["key"]): r for r in jobs["entries"]}
    levels = {(r["voiceId"], r["cue"]): r for r in metrics}
    require(jobs.get("pilot") is True and entries.keys() == levels.keys() == expected
            and len(jobs["entries"]) == len(metrics) == len(expected), "請使用六組公開節奏試音工作目錄")
    return entries, levels


def demo_pairs(lines):
    """Index only the eight fixed, public rhythm clips. Never accept a caller's manifest."""
    folder = ARTIFACTS / DEMO
    raw = bounded(folder / "manifest.json", 4*1024*1024)
    require(sha(raw) == DEMO_SHA, "指定綵排節奏版清單 SHA-256 不符")
    doc = json.loads(raw)
    require(doc["schema"] == 1 and doc["version"] == doc["demoModel"] == DEMO and
            doc["synthetic"] is True and doc["channel"] == "roles" and doc["style"] == "edge-beats"
            and doc["model"] == "edge-beats-1", "只接受指定隔離綵排版")
    keys = {"soundboard_"+scene: scene for scene in pilot.EXTRA_SCENES}
    rows = {}
    for row in doc["entries"]:
        if (row["key"] not in keys or row["voiceId"] not in pilot.VOICES or
                row["personality"] != "lively" or row["emotion"] not in DEMO_LABELS):
            continue
        voice, scene, emotion = row["voiceId"], keys[row["key"]], row["emotion"]
        digest = row["sha256"]
        require((voice,scene,emotion) not in rows and row["ext"] == "wav" and
                row["category"] == "soundboard" and row["text"] == row["spokenText"] == lines[scene] and
                HEX.fullmatch(digest) and HEX.fullmatch(row["takeId"]), "綵排節奏版用途、原稿或身份不符")
        rows[voice,scene,emotion] = take(
            "rhythm", DEMO_LABELS[emotion], folder/"audio"/(digest+".wav"), digest,
            demoVersion=DEMO, manifestSha256=DEMO_SHA, takeId=row["takeId"], personality="lively", emotion=emotion)
    require(len(rows) == len({x["sourceSha256"] for x in rows.values()}) ==
            len(pilot.VOICES)*len(pilot.EXTRA_SCENES)*len(DEMO_LABELS), "綵排節奏版缺項或重複")
    return {(v,s): [rows[v,s,e] for e in DEMO_LABELS] for v in pilot.VOICES for s in pilot.EXTRA_SCENES}


def pilot_groups(base, choices, lines):
    """Choose references by scene. Each source is opened only when requested."""
    core = demo = None
    groups = {}
    for item in choices:
        label, sep, path = item.partition("=")
        raw = local(path)
        require(sep and raw.name == "raw.wav", "--take 格式為 標籤=試音目錄/raw.wav")
        run = read_json(raw.parent / "run.json")
        voice, scene = key = run["voiceId"], run["scene"]
        require(voice in pilot.VOICES and scene in lines, "全句試音聲線或場景不符")
        job = {k: run[k] for k in pilot.JOB_FIELDS}
        require(job["anchorSha256"] is None or HEX.fullmatch(job["anchorSha256"]), "缺少有效的參考聲摘要")
        run = pilot.checked_record(raw.parent, lines, voice, expected=job)
        if scene in pilot.EXTRA_SCENES:
            require(job["anchorSha256"] is not None, "合照及補抽必須使用同聲線的合成參考")
            if demo is None:
                demo = demo_pairs(lines)
            if key not in groups:
                groups[key] = demo[key]
        elif key not in groups:
            if core is None:
                base = local(base)
                core = core_pairs(base)
            entries, levels = core
            cue = (voice, "soundboard_" + scene)
            row = entries[cue]
            require(row["text"] == lines[scene] and HEX.fullmatch(row["takeId"]), "節奏版原稿或錄音編號不符")
            name = row["takeId"] + ".wav"
            groups[key] = [
                take("baseline", "原版", base / "matched" / name, levels[cue]["baseline"]["sha256"]),
                take("rhythm", "節奏版", base / "takes" / name, levels[cue]["trial"]["sha256"])
            ]
        groups[key].append(take("whole", label, raw, run["sha256"], seed=job["seed"],
                                jobSha256=run["jobSha256"], anchorSha256=job["anchorSha256"]))
    return groups


def decode(clip):
    source = bounded(clip["path"], MAX_SOURCE)
    require(sha(source) == clip["sourceSha256"], "來源檔摘要不符 · " + clip["label"])
    with sf.SoundFile(io.BytesIO(source)) as snd:
        rate, channels = snd.samplerate, snd.channels
        require(snd.format in ("WAV", "WAVEX", "FLAC", "MP3") and 8000 <= rate <= 192000 and
                1 <= channels <= 2 and 0.45 <= len(snd) / rate <= 20, "只接受 0.45 至 20 秒的單聲道或雙聲道例句")
        signal = snd.read(always_2d=True)
        require(len(signal) == len(snd) and np.isfinite(signal).all(), "試音不完整或含無效取樣")
    y = signal.mean(axis=1)
    if rate != mix.SR:
        y = mix.resample_poly(y, mix.SR, rate)
    require(len(y) > 0 and bool(np.isfinite(y).all()), "試音重取樣後含無效取樣")
    source_lufs = float(mix.METER.integrated_loudness(y))
    require(math.isfinite(source_lufs), "試音無聲或音量低於量度範圍")
    normalized = y * 10 ** ((mix.TARGET - source_lufs) / 20)
    require(bool(np.isfinite(normalized).all()), "音量配平後含無效取樣")
    return normalized, dict(sourceRate=rate, sourceChannels=channels, sourceLufs=round(source_lufs, 4))


def measure(body, target):
    """Check the actual PCM output after rounding, including headroom."""
    require(isinstance(target, (int, float)) and not isinstance(target, bool) and math.isfinite(target), "目標音量無效")
    y, sr = sf.read(io.BytesIO(body))
    require(bool(np.isfinite(y).all()), "配平音檔含無效取樣")
    require(sr == mix.SR and y.ndim == 1 and 0.45 <= len(y)/sr <= 20.001, "配平音檔格式不符")
    lufs, peak = float(mix.METER.integrated_loudness(y)), float(mix.true_peak(y))
    require(math.isfinite(lufs) and math.isfinite(peak), "配平音量或峰值無效")
    require(abs(lufs-target) <= .1 and peak <= mix.CEILING, "未能在保留峰值餘量下配平這組音量")
    return dict(sha256=sha(body), lufs=round(lufs, 4), estimatedTruePeakDb=round(peak, 4),
                durationMs=round(1000*len(y)/sr))


def check_versions(scene, clips):
    require(3 <= len(clips) <= 6 and len({c["label"] for c in clips}) == len(clips),
            "每組需有 3 至 6 個不同的版本標籤")
    kinds = [c["kind"] for c in clips]
    if scene in pilot.EXTRA_SCENES:
        controls = [c for c in clips if c["kind"] == "rhythm"]
        require(len(controls) == 2 and kinds.count("whole") == len(clips)-2 and
                {c.get("emotion") for c in controls} == set(DEMO_LABELS) and
                all(c.get("personality") == "lively" and c.get("demoVersion") == DEMO and
                    c.get("manifestSha256") == DEMO_SHA and c["label"] == DEMO_LABELS[c["emotion"]]
                    and HEX.fullmatch(c.get("takeId","")) for c in controls) and
                all(HEX.fullmatch(c.get("anchorSha256") or "") for c in clips if c["kind"] == "whole"),
                "合照及補抽須使用元氣自然、元氣興奮兩個節奏版及同聲線參考的全句版")
    else:
        require(scene in pilot.SCENES and kinds.count("baseline") == kinds.count("rhythm") == 1
                and kinds.count("whole") == len(clips)-2, "每組需有一份原版、一份節奏版及一至四份全句版")


def match_group(key, text, clips, media):
    check_versions(key[1], clips)
    return match_audio(key, text, clips, media)


def match_audio(key, text, clips, media):
    """Apply equal loudness and a shared peak margin to verified recordings of one line."""
    decoded = [decode(c) for c in clips]
    peaks = [float(mix.true_peak(y)) for y, _ in decoded]
    require(bool(peaks) and all(math.isfinite(p) for p in peaks), "試音峰值無法量度")
    peak = max(peaks)
    # Same attenuation for every take, with a small PCM rounding margin.
    attenuation = min(0.0, mix.CEILING - .02 - peak)
    target = mix.TARGET + attenuation
    require(math.isfinite(attenuation) and math.isfinite(target), "配平目標音量無效")
    versions = []
    for clip, (y, details) in zip(clips, decoded):
        output = io.BytesIO()
        scaled = y * 10 ** (attenuation / 20)
        require(bool(np.isfinite(scaled).all()), "縮放後音檔含無效取樣")
        require(math.isfinite(details["sourceLufs"]) and math.isfinite(target - details["sourceLufs"]), "試音增益無效")
        sf.write(output, scaled, mix.SR, format="WAV", subtype="PCM_16")
        body = output.getvalue()
        metrics = measure(body, target)
        digest = metrics["sha256"]
        require(digest not in media, "發現重複的配平音檔，請檢查聲線、原稿和版本")
        media[digest] = base64.b64encode(body).decode("ascii")
        require(sum(map(len, media.values())) <= MAX_MEDIA * 4 // 3, "試音過多，請按場景分批比較")
        public = {k:v for k,v in clip.items() if k != "path"}
        versions.append(dict(**public, **details, **metrics, gainDb=round(target-details["sourceLufs"], 4)))
    return dict(voiceId=key[0], scene=key[1], text=text, matchedLufs=round(target, 4),
                attenuationDb=round(attenuation, 4), versions=versions)


def build(groups, lines, out):
    out = local(out)
    require(not out.exists(), "輸出目錄已存在，請另選新名稱")
    require(1 <= len(groups) <= len(pilot.VOICES)*len(pilot.DIRECTIONS), "請指定一至十組公開例句")
    media, rows = {}, []
    for key, clips in groups.items():
        rows.append(match_group(key, lines[key[1]], clips, media))
    report = dict(format=FORMAT, synthetic=True, sampleRate=mix.SR, targetLufs=mix.TARGET,
                  ceilingDbTP=mix.CEILING, oversampling=4, groups=rows)
    report["id"] = sha(encoded(report))
    data = encoded(dict(report=report, media=media)).replace(b"<", b"\\u003c")
    html = PAGE.encode("utf-8").replace(b"__PAYLOAD__", data)
    record = dict(**report, pageSha256=sha(html))
    record_bytes = json.dumps(record, ensure_ascii=False, indent=2, allow_nan=False).encode("utf-8")
    out.parent.mkdir(parents=True, exist_ok=True)
    staging = None
    try:
        staging = Path(tempfile.mkdtemp(prefix=f".{out.name}.staging-", dir=str(out.parent)))
        _write_synced(staging / "review.html", html)
        _write_synced(staging / "metrics.json", record_bytes)
        _publish_dir_exclusive(staging, out, "輸出目錄已存在，請另選新名稱")
    except BaseException:
        if staging is not None:
            shutil.rmtree(staging, ignore_errors=True)
        raise
    return report


def verified_payload(folder):
    folder = local(folder)
    report = read_json(folder / "metrics.json")
    page = bounded(folder / "review.html", MAX_MEDIA * 2)
    require(sha(page) == report.pop("pageSha256"), "核對頁面雜湊失敗")
    block = page.split(b'<script id="payload" type="application/json">', 1)
    require(len(block) == 2, "找不到內嵌音檔")
    payload = json.loads(block[1].split(b"</script>", 1)[0])
    require(payload["report"] == report and report["format"] == FORMAT and report["synthetic"] is True and
            report["id"] == sha(encoded({k:v for k,v in report.items() if k != "id"})), "量度紀錄與頁面不符")
    media = payload["media"].copy()
    for group in report["groups"]:
        check_versions(group["scene"], group["versions"])
        for version in group["versions"]:
            body = base64.b64decode(media.pop(version["sha256"]), validate=True)
            fresh = measure(body, group["matchedLufs"])
            require(all(version[k] == value for k,value in fresh.items()), "內嵌音檔或量度結果已變更")
    require(not media, "有未列入清單的錄音")
    return report, payload["media"]


def verify(folder):
    return verified_payload(folder)[0]


def candidate_audio(folder, request):
    """Read and verify the page once. Return selected public whole takes only."""
    report, media = verified_payload(folder)
    picks = request["picks"]
    require(report["sampleRate"] == mix.SR and request["comparisonId"] == report["id"] and isinstance(picks, list)
            and 1 <= len(picks) <= 24, "試音批次或選取數量不符")
    lines = pilot.public_lines(include_extra=any(g["scene"] in pilot.EXTRA_SCENES for g in report["groups"]))
    found = {}
    for group in report["groups"]:
        voice, scene = group["voiceId"], group["scene"]
        require(voice in pilot.VOICES and lines[scene] == group["text"], "試音原稿或聲線不符")
        for row in group["versions"]:
            if row["kind"] == "whole" and HEX.fullmatch(row.get("jobSha256", "")):
                found[voice, scene, row["sha256"]] = row
    clips = []
    for item in picks:
        voice, scene, digest = item["voiceId"], item["scene"], item["sha256"]
        row = found.pop((voice, scene, digest), None)
        require(row is not None and HEX.fullmatch(row["sourceSha256"]),
                "只接受同一聲線及場景的已核對全句錄音，不可重複或使用自備清單")
        fields = {k: row[k] for k in ("sha256", "sourceSha256", "jobSha256", "seed",
                                      "durationMs", "lufs", "estimatedTruePeakDb", "anchorSha256")}
        # JS audioInfo uses Math.round, whereas the comparison's Python round
        # is ties-to-even. Use exact frames at the scheduling boundary.
        frames = sf.info(io.BytesIO(base64.b64decode(media[digest], validate=True))).frames
        fields["durationMs"] = (frames*1000 + mix.SR//2) // mix.SR
        clips.append(dict(**fields, voiceId=voice, scene=scene, text=lines[scene], audio=media[digest]))
    return dict(comparisonId=report["id"], clips=clips)


def main(argv=None):
    _configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--take", action="append", help="Repeat for each 'label=.../raw.wav' from expressive_pilot.py")
    inputs.add_argument("--manifest", type=Path, help="Explicit synthetic example manifest")
    inputs.add_argument("--verify", type=Path, help="Recheck an existing comparison without its sources")
    parser.add_argument("--pilot", type=Path, help="Public Edge pilot workspace, for --take only")
    parser.add_argument("--out", type=Path)
    parser.add_argument("--candidate-audio", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if (bool(args.verify) == bool(args.out) or (args.pilot and not args.take)
            or (args.candidate_audio and not args.verify)):
        parser.error("製作時請指定 --out，核對時只需 --verify。--pilot 只配合 --take。")
    try:
        audio_tools()
        if args.candidate_audio:
            request = json.loads(sys.stdin.buffer.read(32768))
            print(json.dumps(candidate_audio(args.verify, request), allow_nan=False, ensure_ascii=False))
            return 0
        if args.verify:
            report = verify(args.verify)
        else:
            lines = pilot.public_lines(include_extra=bool(args.take))
            groups = (manual_groups(args.manifest, lines) if args.manifest else
                      pilot_groups(args.pilot or ARTIFACTS / "voice-pilot-v1", args.take, lines))
            report = build(groups, lines, args.out)
        print(json.dumps(dict(id=report["id"], groups=len(report["groups"]), verified=bool(args.verify),
                              clips=sum(len(g["versions"]) for g in report["groups"]))))
        return 0
    except (OSError, ImportError, ValueError, KeyError, TypeError, AttributeError,
            RuntimeError, subprocess.SubprocessError) as exc:
        print(f"未能完成本機試音比較 · {exc}", file=sys.stderr)
        return 1


PAGE = r'''<!doctype html><html lang="zh-HK"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline'">
<title>飯糰主持 · 粵語試音室</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f3f3ec;color:#163e39;font:16px/1.55 "Microsoft JhengHei","PingFang HK",sans-serif}
main{max-width:1160px;margin:auto;padding:28px 22px}header,.row,nav,.actions{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,.row{justify-content:space-between}h1{font-size:26px;margin:0;font-weight:800}h2{font-size:clamp(22px,3.2vw,33px);line-height:1.45;margin:10px 0}
small,footer,.detail,#info{font-size:14px;color:#526c63}.tag{font-weight:700;letter-spacing:.1em;color:#9f5c16}
button,textarea{font:inherit;border:1px solid #bdcec5;border-radius:10px;color:inherit;background:white;padding:9px 15px;cursor:pointer}
button:focus-visible,textarea:focus-visible{outline:3px solid #ecb15d}button:disabled{opacity:.35;cursor:default}
button:hover:enabled{border-color:#29766c}button[aria-pressed="true"],.primary,.play{color:white;background:#156355;border-color:#156355}
#lead{background:#153f38;color:#fcfcf2;margin:20px 0 14px;padding:20px 24px;border-radius:18px}
#lead small{color:#bde9dc}#lead .row{gap:7px}#lead button{background:#274e48;color:white;border-color:#688d82}
#lead button:first-child{background:#f7be64;color:#303522;border-color:#f7be64}#message{margin:5px 0 0;min-height:24px;color:#d7eae2}
nav{margin-top:18px}nav div{display:flex;gap:6px;flex-wrap:wrap}nav div+div{border-left:1px solid #b7c9c0;padding-left:14px}
#cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,306px),1fr));gap:14px;margin:13px 0}
article{background:white;border:2px solid transparent;border-radius:18px;padding:16px;box-shadow:0 5px 16px #163e3908}
article.active{border-color:#16826d}.letter{display:grid;place-items:center;width:42px;height:42px;border-radius:10px;
font-size:22px;font-weight:800;background:#e1f1e9;color:#155c50}
.name{font-weight:700;max-width:calc(100% - 60px);overflow-wrap:anywhere}.play{width:100%;margin-top:10px;font-weight:bold}
progress{width:100%;accent-color:#13816f;height:9px}.detail{min-height:22px}
fieldset{margin:12px 0 0;padding:0;border:0;min-width:0}fieldset[disabled]{opacity:.45}
legend{padding:0;font-size:15px;font-weight:700}fieldset div{display:flex;gap:6px;margin-top:4px}
fieldset button{padding:5px;flex:1}textarea{width:100%;margin-top:4px;resize:vertical;cursor:text;font-size:15px}
label{display:block;margin-top:12px;font-weight:700;font-size:15px}footer{margin:18px 0}
@media(max-width:620px){main{padding:17px 12px}#lead{padding:16px}nav div+div{padding:0;border:0}button{padding:8px 11px}}
</style>
<main>
<header><div><span class="tag">飯糰主持　／　本機試音</span><h1>邊個版本最有現場感？</h1></div>
<div class="actions"><small id="counter"></small><button id="save" class="primary">匯出試音筆記</button></div></header>
<nav><div id="voices" aria-label="聲線"></div><div id="scenes" aria-label="場景"></div></nav>
<section id="lead"><div class="row"><small id="level"></small><small id="privacy">版本次序已打亂</small></div>
<h2 id="script"></h2><div class="actions"><button id="sequence">▶　順序試聽</button><button id="stop" disabled>停止</button>
<button id="reveal">顯示版本</button></div><p id="message" role="status"></p></section>
<div class="row"><b>聽完整段再評分　1 分最低，5 分最高</b><span id="info"></span></div>
<section id="cards"></section>
<footer>固定耳機音量，留意提問後的空位、重音、粵語聲調和收尾。按 A 至 F 可重播，Esc 停止。<br>
只在本機處理。切換聲線和場景會保留筆記，重新整理前請先匯出。任何評分均不會核准音庫或改動演出。</footer>
</main>
<script id="payload" type="application/json">__PAYLOAD__</script>
<script>
"use strict";
const $ = id => document.getElementById(id);
const {report,media}=JSON.parse($("payload").textContent);
const voices={female_lively:"女聲",male_host:"男聲"};
const scenes={countdown:"倒數",congrats:"祝賀",bonus_hype:"加碼",claim_remind:"上台合照",void_redraw:"補抽"};
const axes={intonation:"抑揚頓挫",emotion:"感情投入",naturalness:"粵語自然度",clarity:"咬字清晰度"};
const letter=i=>String.fromCharCode(65+i);
function shuffle(items){
  for(let i=items.length-1;i>0;i--){
    const j=crypto.getRandomValues(new Uint32Array(1))[0]%(i+1);
    [items[i],items[j]]=[items[j],items[i]];
  }
  return items;
}
const sessions=report.groups.map(group=>({group,visible:false,revealed:false,
  choices:shuffle(group.versions.map(version=>({version,plays:0,note:"",scores:{},sighted:false})))}));
let selected=sessions[0], ctx, current, generation=0, dirty=false;
const all=sessions.flatMap(s=>s.choices);
function message(text){ $("message").textContent=text; }
function button(parent,text,click,pressed){
  const b=document.createElement("button");
  b.textContent=text;
  if(pressed!=null)b.setAttribute("aria-pressed",String(pressed));
  b.onclick=click;
  parent.append(b);
  return b;
}
function update(){
  const scored=all.filter(c=>Object.keys(c.scores).length===4).length;
  $("counter").textContent="已評 "+scored+" / "+all.length+" 段";
  $("info").textContent="本組已聽 "+selected.choices.filter(c=>c.plays).length+" / "+selected.choices.length+" 段";
  $("save").disabled=!all.some(c=>c.plays || c.note);
}
function stop(){
  generation++;
  if(current){
    current.node.onended=null;
    current.node.stop();
    current.node.disconnect();
    current.card.classList.remove("active");
    current.card.querySelector("progress").value=0;
    current=null;
  }
  $("stop").disabled=true;
}
function labels(){
  $("reveal").textContent=selected.visible?"隱藏版本":"顯示版本";
  $("privacy").textContent=selected.visible?"已顯示版本":selected.revealed?"本組曾顯示版本":"版本次序已打亂";
  selected.choices.forEach((c,i)=>{
    const card=$("clip"+i);
    card.querySelector(".name").textContent=selected.visible?c.version.label:"版本 "+letter(i);
    card.querySelector(".detail").textContent=(c.plays?"已播畢 "+c.plays+" 次":"待試聽")+
      (selected.visible?" · "+c.version.lufs.toFixed(1)+" LUFS · "+c.version.estimatedTruePeakDb.toFixed(1)+" dBTP":"");
  });
}
async function play(i,next=false){
  stop();
  const id=generation, c=selected.choices[i], card=$("clip"+i);
  const meter=card.querySelector("progress");
  $("stop").disabled=false;
  try {
    ctx ||= new AudioContext();
    await ctx.resume();
    const bytes=Uint8Array.from(atob(media[c.version.sha256]),b=>b.charCodeAt(0));
    const digest=await crypto.subtle.digest("SHA-256",bytes);
    if(Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("")!==c.version.sha256)
      throw Error("音檔摘要不符");
    const buffer=await ctx.decodeAudioData(bytes.buffer);
    if(id!==generation)return;
    const node=ctx.createBufferSource();
    node.buffer=buffer;
    node.connect(ctx.destination);
    current={node,card};
    const start=ctx.currentTime;
    node.onended=()=>{
      if(id!==generation)return;
      current=null;
      node.disconnect();
      card.classList.remove("active");
      meter.value=1;
      c.plays++;
      card.querySelectorAll("fieldset").forEach(el=>el.disabled=false);
      labels();update();
      message("已播畢 "+letter(i)+"，可以評分或重播。");
      if(next && i+1<selected.choices.length){
        setTimeout(()=>{if(id===generation)play(i+1,true);},350);
      }else $("stop").disabled=true;
    };
    node.start();
    card.classList.add("active");
    message("正在播放 "+letter(i));
    function frame(){
      if(id!==generation || current?.node!==node)return;
      meter.value=Math.min(1,(ctx.currentTime-start)/buffer.duration);
      requestAnimationFrame(frame);
    }
    frame();
  }catch(e){if(id===generation){stop();message("未能播放　"+e.message);}}
}
function render(session){
  stop();
  selected=session;
  const {group}=session;
  $("voices").replaceChildren();
  $("scenes").replaceChildren();
  for(const [id,name] of Object.entries(voices)){
    const list=sessions.filter(s=>s.group.voiceId===id);
    const target=list.find(s=>s.group.scene===group.scene)||list[0];
    button($("voices"),name,()=>render(target),id===group.voiceId).disabled=!target;
  }
  for(const [id,name] of Object.entries(scenes)){
    if(!sessions.some(s=>s.group.scene===id))continue;
    const target=sessions.find(s=>s.group.voiceId===group.voiceId&&s.group.scene===id);
    button($("scenes"),name,()=>render(target),id===group.scene).disabled=!target;
  }
  $("script").textContent=group.text;
  $("level").textContent="本組配平至 "+group.matchedLufs.toFixed(1)+" LUFS · "+session.choices.length+" 個版本";
  $("cards").replaceChildren();
  session.choices.forEach((c,i)=>{
    const card=document.createElement("article");
    card.id="clip"+i;
    card.innerHTML='<div class="row"><b class="letter"></b><span class="name"></span></div>'+
      '<button class="play"></button><progress max="1" value="0"></progress><div class="detail"></div>';
    card.querySelector(".letter").textContent=letter(i);
    const start=card.querySelector(".play");
    start.textContent="▶　試聽 "+letter(i)+"　"+(c.version.durationMs/1000).toFixed(1)+" 秒";
    start.onclick=()=>play(i);
    for(const [axis,name] of Object.entries(axes)){
      const field=document.createElement("fieldset");
      field.disabled=!c.plays;
      const title=document.createElement("legend"), row=document.createElement("div");
      title.textContent=name;
      field.append(title,row);
      for(let n=1;n<=5;n++)button(row,n,()=>{
        if(!c.plays)return;
        if(c.scores[axis]===n)delete c.scores[axis];
        else c.scores[axis]=n;
        c.sighted ||= session.revealed;
        dirty=true;
        [...row.children].forEach((b,j)=>b.setAttribute("aria-pressed",String(c.scores[axis]===j+1)));
        update();
      },c.scores[axis]===n);
      card.append(field);
    }
    const label=document.createElement("label"),note=document.createElement("textarea");
    label.textContent="試聽筆記";
    note.rows=2;
    note.maxLength=600;
    note.placeholder="錯音、停頓、漏字、尾音或角色感…";
    note.value=c.note;
    note.oninput=()=>{c.note=note.value;dirty=true;update();};
    label.append(note);card.append(label);
    $("cards").append(card);
  });
  labels();update();
  message("先聽各個版本，再開標籤對照。");
}
$("sequence").onclick=()=>play(0,true);
$("stop").onclick=()=>{stop();message("已停止。");};
$("reveal").onclick=()=>{
  selected.visible=!selected.visible;
  selected.revealed=true;
  labels();
};
$("save").onclick=()=>{
  const notes={format:"cantonese-audition-notes-v1",comparisonId:report.id,savedUtc:new Date().toISOString(),
    groups:sessions.map(s=>({voiceId:s.group.voiceId,scene:s.group.scene,labelsSeen:s.revealed,
      clips:s.choices.map((c,i)=>({letter:letter(i),sha256:c.version.sha256,label:s.revealed?c.version.label:undefined,
        completePlays:c.plays,scores:c.scores,scoredAfterReveal:c.sighted,note:c.note}))}))};
  const a=document.createElement("a");
  a.href=URL.createObjectURL(new Blob([JSON.stringify(notes,null,2)],{type:"application/json"}));
  a.download="audition-"+report.id.slice(0,10)+"-"+Date.now()+".json";
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),5000);
  dirty=false;
  message("已送出本機下載要求。請確認筆記已儲存。");
};
addEventListener("keydown",e=>{
  if(e.repeat||e.altKey||e.ctrlKey||e.metaKey||e.isComposing||e.target.matches("textarea,input,select"))return;
  if(e.key==="Escape")$("stop").click();
  if(/^[a-f]$/i.test(e.key)){
    const i=e.key.toUpperCase().charCodeAt(0)-65;
    if(i<selected.choices.length)play(i);
  }
});
addEventListener("beforeunload",e=>{if(dirty){e.preventDefault();e.returnValue="";}});
render(selected);
</script></html>'''


if __name__ == "__main__":
    _configure_utf8_stdio()
    for key in THREADS:
        os.environ[key] = "1"
    raise SystemExit(main())
