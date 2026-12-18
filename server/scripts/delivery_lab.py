"""Build an offline two-way listening comparison from verified synthetic jobs only."""
import argparse
import errno
import json
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import sys
import tempfile
import time
import wave

if __package__:
    from . import cosy_pilot as cosy, expressive_challenge as challenge, expressive_compare as compare
    from . import offline_audio_utils as base
else:
    import cosy_pilot as cosy
    import expressive_challenge as challenge
    import expressive_compare as compare
    import offline_audio_utils as base


FORMAT = "delivery-lab-v1"
TEMPLATE = Path(__file__).with_suffix(".html")


DRIVE_REMOTE = 4


def _drive_type(root):
    if os.name != "nt":
        return None
    import ctypes
    return ctypes.windll.kernel32.GetDriveTypeW(root)


def _reject_remote_drive(path):
    drive = PureWindowsPath(path).drive or Path(path).absolute().drive
    if drive.startswith("\\\\") or (drive and _drive_type(drive + "\\") == DRIVE_REMOTE):
        raise ValueError("請使用本機資料夾，不可使用網路磁碟機")


def _configure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")


def _replace_with_retry(src, dest, *, reject_existing=False, exists_message=None):
    for attempt in range(1, 5):
        if reject_existing and dest.exists():
            raise ValueError(exists_message)
        try:
            os.replace(src, dest)
            return
        except OSError as exc:
            if reject_existing and dest.exists():
                raise ValueError(exists_message) from exc
            transient = (isinstance(exc, PermissionError)
                         or exc.errno in (errno.EACCES, errno.EPERM, errno.EBUSY)
                         or getattr(exc, "winerror", None) in (5, 32))
            if not transient or attempt == 4:
                raise
            time.sleep(0.02 * attempt)


def _write_bytes_atomic(dest, payload):
    tmp = tempfile.NamedTemporaryFile(dir=dest.parent, delete=False)
    try:
        with tmp:
            tmp.write(payload)
            tmp.flush()
            os.fsync(tmp.fileno())
        _replace_with_retry(Path(tmp.name), dest)
    except BaseException:
        Path(tmp.name).unlink(missing_ok=True)
        raise


def _publish_staged_dir(out, populate, *, exists_message=None):
    stage = Path(tempfile.mkdtemp(prefix=f".{out.name}.stage-", dir=out.parent))
    try:
        populate(stage)
        _replace_with_retry(stage, out, reject_existing=True, exists_message=exists_message)
    except BaseException:
        shutil.rmtree(stage, ignore_errors=True)
        raise


def synthetic_pairs(folder):
    batch = cosy.load_verified(folder)
    for item in batch["clips"]:
        voice, scene = item["voiceId"], item["scene"]
        ref = base.PINS[voice, scene]
        controls = [
            compare.take("whole", "VoxCPM2", base.SOURCE / "audio" / (ref+".wav"), ref),
            compare.take("whole", "CosyVoice 3 · 實驗版，未通過核音", folder/item["path"], item["sha256"],
                         style=item["style"], seed=item["seed"], anchorSha256=item["anchorSha256"])]
        yield (voice,scene), (base.LINES[scene], controls, batch["id"])


def challenge_pairs(folder):
    batch = challenge.load_verified(folder)
    for item in batch["groups"]:
        scene = item["scene"]
        first, last = item["versions"]
        label = "VoxCPM2 · 保留原日語" if scene == "welcome" else "VoxCPM2"
        if batch["options"].get("respell") and scene in ("welcome","award","auto_cover"):
            label += " · 讀音調整"
        controls = [
            compare.take("baseline", "Edge · 原節奏" if scene == "welcome" or scene in challenge.AUTOMATIC else "Edge · 原稿",
                         folder/first["path"], first["sha256"]),
            compare.take("whole", label, folder/last["path"], last["sha256"],
                         seed=item["seed"], anchorSha256=item["anchorSha256"],
                         **(dict(jobSha256=last["parts"][0]["jobSha256"]) if scene in challenge.AUTOMATIC else {}))]
        yield (item["voiceId"],scene), (item["text"], controls, batch["id"])


def collect(paths, read, scenes):
    if not paths:
        return {}
    selected, batches = {}, set()
    for folder in paths:
        seen = set()
        for key, entry in read(folder.absolute()):
            compare.require(entry[2] not in batches, "不可重複提供同一批次")
            compare.require(key not in seen, "批次內的試音重複")
            seen.add(key)
            if key in selected:
                print("Replace", *key, "from", folder.name, file=sys.stderr)
            selected[key] = entry
        compare.require(seen, "找不到試音")
        batches.update(selected[k][2] for k in seen)
    expected = [(v,s) for v in base.ROLES for s in scenes]
    compare.require(set(selected) == set(expected), f"須備齊指定的 {len(expected)} 組試音")
    return {k:selected[k] for k in expected}


def page(report, media):
    template = TEMPLATE.read_text(encoding="utf-8")
    compare.require(template.count("{{PAYLOAD}}") == 1, "請核對試音室模板")
    payload = json.dumps(dict(report=report, audio=media), ensure_ascii=False, allow_nan=False,
                         separators=(",",":")).replace("<", r"\u003c")
    return template.replace("{{PAYLOAD}}", payload).encode("utf-8")


def build(out, models, challenges, automatic=None):
    _reject_remote_drive(out)
    out = base.physical(out.absolute())
    compare.require(out.parent==base.ART and re.fullmatch("delivery-lab-[a-zA-Z0-9_-]+", out.name)
                    and not out.exists(), "請指定 artifacts/delivery-lab-新編號")
    compare.require(models or challenges or automatic, "請提供 --cosy、--challenge 或 --automatic 已完成的試音批次")
    for key in compare.THREADS:
        os.environ[key] = "1"
    compare.audio_tools()
    items = collect(models, synthetic_pairs, base.LINES)
    items.update(collect(challenges, challenge_pairs, challenge.SCENES))
    items.update(collect(automatic, challenge_pairs, challenge.AUTOMATIC))
    groups, media = [], {}
    for key, (text, clips, source) in items.items():
        group = compare.match_audio(key, text, clips, media)
        groups.append(dict(**group, sourceId=source))
    report = dict(format=FORMAT, synthetic=True, reviewStatus="synthetic-unreviewed",
                  ceilingDbTP=compare.mix.CEILING, sampleRate=compare.mix.SR, groups=groups)
    html = page(report, media)
    report["pageSha256"] = compare.sha(html)
    auto_bytes = None
    if automatic:
        auto_bytes = json.dumps([folder.name for folder in automatic], separators=(",", ":")).encode("utf-8")
    metrics_bytes = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False).encode("utf-8")

    def populate(stage):
        if auto_bytes is not None:
            _write_bytes_atomic(stage / "automatic-sources.json", auto_bytes)
        _write_bytes_atomic(stage / "index.html", html)
        _write_bytes_atomic(stage / "metrics.json", metrics_bytes)

    _publish_staged_dir(out, populate, exists_message="請指定 artifacts/delivery-lab-新編號")
    print(out.name, len(groups), "pairs", len(media), "files", report["pageSha256"][:12])


def verified_automatic(out):
    """Reconstruct the ten takes from the sealed jobs at packaging time only."""
    _reject_remote_drive(out)
    out = base.physical(out.absolute())
    compare.require(out == base.ART/"delivery-lab-02", "只接受已建立的自動主持試音頁")
    entries = json.loads(compare.bounded(out/"automatic-sources.json", 16384))
    compare.require(isinstance(entries, list) and 1 <= len(entries) <= 64 and
                    all(isinstance(name,str) and re.fullmatch(r"expressive-challenge-[A-Za-z0-9_-]{1,40}",name)
                        for name in entries), "自動試音來源目錄不符")
    metrics = json.loads(compare.bounded(out/"metrics.json", 1024**2))
    page_hash = metrics.pop("pageSha256")
    html = compare.bounded(out/"index.html", 32*1024**2)
    compare.require(metrics["format"] == FORMAT and metrics["synthetic"] is True and
                    metrics["reviewStatus"] == "synthetic-unreviewed" and compare.sha(html) == page_hash,
                    "不是本輪未核音的自動試音頁")
    checked = [g for g in metrics["groups"] if g["scene"] in challenge.AUTOMATIC]
    media, clips = {}, []
    compare.audio_tools()
    selected = collect([base.ART/name for name in entries], challenge_pairs, challenge.AUTOMATIC)
    compare.require(len(checked) == len(selected), "自動試音場景不齊")
    for record, (key, (text, versions, source)) in zip(checked, selected.items()):
        current = dict(**compare.match_audio(key, text, versions, media), sourceId=source)
        compare.require(compare.encoded(current) == compare.encoded(record), "自動試音與合成批次不同")
        clip = current["versions"][1]
        compare.require(clip["kind"] == "whole", "只可揀選同稿全句")
        audio = media[clip["sha256"]]
        clips.append(dict(voiceId=key[0], scene=key[1], text=text, batchSha256=source, audio=audio,
                          **{name:clip[name] for name in ("sha256","durationMs","sourceSha256","jobSha256","seed",
                                                         "anchorSha256","lufs","estimatedTruePeakDb")}))
    # Compare the exact embedded recordings, labels and production notes too.
    start, finish = TEMPLATE.read_text(encoding="utf-8").split("{{PAYLOAD}}")
    raw = html.decode("utf-8")
    compare.require(raw.startswith(start) and raw.endswith(finish), "試音頁與本機版本不同")
    payload = json.loads(raw[len(start):-len(finish)])
    compare.require(compare.encoded(payload["report"]) == compare.encoded(metrics) and
                    all(payload["audio"][k] == v for k,v in media.items()), "試音頁實際播放和製作批次不同")
    return dict(comparisonId=page_hash, clips=clips)


def main(argv=None):
    _configure_utf8_stdio()
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--cosy", nargs="+", action="extend", type=Path, help="CosyVoice batches, last take per line wins")
    p.add_argument("--challenge", nargs="+", action="extend", type=Path, help="Extended batches, last take per line wins")
    p.add_argument("--automatic", nargs="+", action="extend", type=Path, help="Five automatic cues per voice")
    p.add_argument("--out", type=Path)
    p.add_argument("--export-automatic", action="store_true", help=argparse.SUPPRESS)
    args = p.parse_args(argv)
    try:
        if args.export_automatic:
            if args.out or args.cosy or args.challenge or args.automatic:
                p.error("Automatic export reads only the fixed local trial")
            for key in compare.THREADS:
                os.environ[key] = "1"
            print(json.dumps(verified_automatic(base.ART/"delivery-lab-02"), allow_nan=False, separators=(",",":")))
        else:
            if not args.out:
                p.error("Provide --out")
            build(args.out, args.cosy, args.challenge, args.automatic)
    except (ValueError, OSError, KeyError, TypeError, RuntimeError, wave.Error, EOFError, ImportError) as exc:
        p.error(str(exc))


if __name__ == "__main__":
    main()
