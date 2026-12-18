"""Isolated VoxCPM2 performances of a single synthetic Cantonese opening.

The same two verified synthetic anchors, text and model are used for each
reading.  The two acting controls are deliberately separate.  No event data,
microphone input, live settings, review receipts or installed voices.
"""
import argparse
import errno
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import sys
import tempfile
import time

if __package__:
    from . import expressive_challenge as challenge
else:
    import expressive_challenge as challenge

compare, pilot = challenge.compare, challenge.pilot
require, sha = compare.require, compare.sha
SCENE = "auto_open"
LINE = challenge.LINES[SCENE]
MARKER = b"onigiri-opening-readings-1\n"
SEED = 76
TIMEOUT = 1800
# A disposition describes the MC across the show. An emotion is for one
# utterance. In particular playful/playful is a valid pair, not one field.
PERSONALITIES = {
    "lively": ("元氣", "爽朗活泼，有弹性"),
    "playful": ("鬼馬", "幽默风趣，像在逗台下的朋友"),
    "warm": ("親切", "亲切温暖，像在和朋友聊天"),
    "calm": ("沉穩", "沉着舒缓，气息平稳"),
    "formal": ("大方", "端庄大方，专业主持，吐字清晰"),
}
# Directing notes only. The spoken text may vary in punctuation, never
# its words, displayed script or candidate identity.
EMOTIONS = {
    "neutral": ("自然", "自然好奇，真诚发问", LINE),
    "happy": ("開心", "开心地笑着说，轻快明亮", LINE),
    "excited": ("興奮", "热烈兴奋，声音有穿透力，越说越激动", LINE),
    "surprised": ("驚喜", "非常惊喜，先是惊讶，接着忍不住笑起来", "開獎喇？！邊位咁好彩呢？"),
    "tense": ("緊張", "压低声音，紧张屏息，悬疑，缓慢轻声地问", "開獎喇……邊位，咁好彩呢？"),
    "touched": ("感動", "很感动，语气深情，轻柔缓慢，含着笑意", "開獎喇……邊位咁好彩呢？"),
    "playful": ("俏皮", "调皮地卖个关子，语调跳跃，俏皮上扬", "開獎喇！邊位，咁好彩呢？"),
}
ROLES = {"/".join((v, p, e)): (v, p, e) for p in PERSONALITIES
         for e in EMOTIONS for v in challenge.ANCHORS}
SAMPLES = {
    "first": [r for r, (_, p, e) in ROLES.items() if p == "lively" and e in ("happy", "tense", "touched")],
    "axes": [r for r, (_, p, e) in ROLES.items() if p == "lively" or e == "neutral"],
    "cross": [r for r, (_, p, e) in ROLES.items() if (p, e) in (("calm", "excited"), ("playful", "touched"))],
    "all": list(ROLES),
}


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


def _publish_staged_dir(out, populate, *, allow_existing=False, exists_message=None):
    stage = Path(tempfile.mkdtemp(prefix=f".{out.name}.stage-", dir=out.parent))
    try:
        populate(stage)
        try:
            _replace_with_retry(stage, out, reject_existing=True, exists_message=exists_message)
        except ValueError:
            if allow_existing and out.exists():
                shutil.rmtree(stage, ignore_errors=True)
                return False
            raise
        return True
    except BaseException:
        shutil.rmtree(stage, ignore_errors=True)
        raise


def destination(raw):
    _reject_remote_drive(raw)
    folder = compare.local(raw)
    require(folder.parent == compare.ARTIFACTS and re.fullmatch("opening-readings-[0-9]{2,6}", folder.name),
            "請用獨立本機目錄，例如 artifacts/opening-readings-01")
    return folder


def job_for(role, seed=SEED):
    require(role in ROLES and type(seed) is int and 0 <= seed <= 2147483647, "聲線、性格、情緒或種子不符")
    voice, personality, emotion = ROLES[role]
    _, mood, line = EMOTIONS[emotion]
    hint = "，".join(("香港粤语", mood, PERSONALITIES[personality][1]))
    require(re.sub("[！？…，]", "", line) == re.sub("[！？…，]", "", LINE), "只可調整固定稿的標點")
    require(len(hint) <= 100, "導演語過長")
    return dict(voiceId=voice, scene=SCENE, text=line, instruction=hint, prompt=f"({hint}){line}",
                seed=seed, threads=3, maxTokens=160, anchorSha256=challenge.ANCHORS[voice][1],
                modelRevision=pilot.REVISION, build="b13171", cliSha256=challenge.CLI_SHA)


def _collect_takes(root, job):
    # Interrupted attempts can coexist with the one completed recording.
    matches = []
    prefix = pilot.prefix(job)
    for sub in sorted(root.glob(prefix+"*")):
        path = compare.local(sub)
        require(re.fullmatch("[0-9a-f]{12}", path.name[len(prefix):]) and path.is_dir(), "試音路徑不符")
        record = compare.read_json(path / "run.json")
        if record["status"] == "ok":
            matches.append((path, pilot.checked_record(path, {SCENE: job["text"]}, job["voiceId"], job)))
    return matches


def _validate_take(matches, role, job, anchor):
    require(len(matches) == 1, "需要一份完整對應的合成紀錄 · "+role)
    path, run = matches[0]
    require(run["flags"] == pilot.command(job, path, anchor) and run["timeoutSec"] == TIMEOUT
            and run["sourceZipSha256"] == pilot.ZIP_SHA256 and run["sampleRate"] == 48000
            and run["channels"] == 1 and run["bits"] == 16 and run["codec"] == "pcm"
            and run["sha256"] != job["anchorSha256"] and 1.4 <= run["durationSec"] <= 10,
            "試音工具、依據、長度或錄音格式不符 · "+role)
    return path, run


def _preserve_failed_takes(folder, stage):
    for attempt in stage.iterdir():
        if attempt.is_dir():
            failed = compare.local(folder / "failed-takes")
            failed.mkdir(exist_ok=True)
            dest = failed / attempt.name
            if dest.exists():
                dest = failed / (attempt.name + "-" + stage.name.removeprefix(".takes-stage-"))
            _replace_with_retry(attempt, dest, reject_existing=True, exists_message="試音路徑已存在")


def read_take(folder, role, seed=SEED, *, create=False):
    _reject_remote_drive(folder)
    job = job_for(role, seed)
    require(compare.bounded(folder / "synthetic.only", 64) == MARKER, "不可使用其他工作目錄")
    anchor = challenge.verified_anchor(job["voiceId"])
    work = compare.local(folder / "takes")
    matches = _collect_takes(work, job)
    if matches or not create:
        path, run = _validate_take(matches, role, job, anchor)
        if create:
            pilot.emit(dict(status="reused", take=path.name, sha256=run["sha256"]))
        return path, run

    # Keep the attempt at the same depth so relative CLI paths survive promotion.
    stage = Path(tempfile.mkdtemp(prefix=".takes-stage-", dir=folder))
    try:
        args = argparse.Namespace(out=stage, anchor=anchor, timeout=TIMEOUT)
        if not pilot.render(args, {SCENE: job["text"]}, job):
            _preserve_failed_takes(folder, stage)
            require(False, "全句合成未完成，請查閱該次 cli.log")
        path, run = _validate_take(_collect_takes(stage, job), role, job, anchor)
        dest = work / path.name
        require(run["flags"] == pilot.command(job, dest, anchor), "試音工具、依據、長度或錄音格式不符 · "+role)
        work.mkdir(exist_ok=True)
        _replace_with_retry(path, dest, reject_existing=True, exists_message="試音路徑已存在")
        return dest, run
    finally:
        shutil.rmtree(stage, ignore_errors=True)


def render(folder, roles, seed, *, dry_run=False):
    _reject_remote_drive(folder)
    require(len(roles) == len(set(roles)) and roles, "請勿重複指定同一配搭")
    jobs = [job_for(role, seed) for role in roles]
    if dry_run:
        for role, job in zip(roles, jobs, strict=True):
            pilot.emit(dict(status="planned", role=role, prompt=job["prompt"], seed=seed))
        return
    for name in compare.THREADS:
        os.environ[name] = "1"
    for voice in {job["voiceId"] for job in jobs}:
        challenge.verified_anchor(voice)
    require(pilot.verify_assets() == challenge.CLI_SHA, "本機語音工具版本不符")
    marker = compare.local(folder / "synthetic.only")
    if not folder.exists():
        def initialize(stage):
            _write_bytes_atomic(stage / "synthetic.only", MARKER)
            (stage / "takes").mkdir()

        _publish_staged_dir(folder, initialize, allow_existing=True)
    require(compare.bounded(marker, 64) == MARKER, "不可使用其他工作目錄")
    compare.local(folder / "takes").mkdir(exist_ok=True)
    for i, role in enumerate(roles, 1):
        pilot.emit(dict(status="render", index=i, total=len(roles), role=role))
        path, run = read_take(folder, role, seed, create=True)
        pilot.emit(dict(status="checked", role=role, seed=seed, take=path.name, sha256=run["sha256"],
                        seconds=run["durationSec"], elapsed=run["elapsedSec"]))


def main(argv=None):
    _configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--seed", type=int, default=SEED)
    which = parser.add_mutually_exclusive_group(required=True)
    which.add_argument("--group", choices=SAMPLES)
    which.add_argument("--only", action="append", metavar="VOICE/PERSONALITY/EMOTION")
    parser.add_argument("--dry-run", action="store_true", help="List the fixed directions. No model or files needed")
    args = parser.parse_args(argv)
    try:
        render(destination(args.out), SAMPLES[args.group] if args.group else args.only,
               args.seed, dry_run=args.dry_run)
    except (OSError, ValueError, TypeError, KeyError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
