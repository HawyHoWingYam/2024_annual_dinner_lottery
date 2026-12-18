"""Offline, anonymous five-seat recognition panel for nine silent stage clips."""
import argparse
import base64
from collections import Counter
import hashlib
import json
import math
from pathlib import Path
import random
import re
import secrets
import struct
import sys
import tempfile


LAYOUTS = {"single": "單人", "ten": "十人", "next": "下一頁"}
GESTURES = {"listening": "聆聽", "look": "望向名單", "congrats": "祝賀"}
CHOICES = (*GESTURES, "unknown")
SCENES = [(layout, action) for layout in LAYOUTS for action in GESTURES]
SEATS = range(1, 6)
PANEL = "onigiri-pose-panel-v1"
BALLOT = "onigiri-pose-ballot-v1"
RESULTS = "onigiri-pose-results-v1"
STATES = {"untested": "未測", "partial": "未測完", "passed": "達標", "failed": "未達標"}
# These expectations belong to the operator's buttons, not to the ballot.
# Never embed motion names, layout hints or this evidence in a seat page.
CONTROLS = "admin-no-props-v2"
CAPTURE_FILE = "pose-capture.json"
SLOTS = {"single": (1, "reveal-single-side"), "ten": (10, "corner-right"), "next": (2, "corner-right")}
BUTTONS = {"listening": ("listening", "focused"), "look": ("introduce", "happy"),
           "congrats": ("congrats_bow", "happy")}
BASE_PARTS = ["arm_L", "arm_R", "headdress_top_hat"]


def require(ok, message):
    if not ok:
        raise ValueError(message)


def local(path):
    unc = ("\\\\", "//")
    require(not str(path).startswith(unc), "請用本機實體路徑")
    path = Path(path)
    require(not path.is_symlink() and not str(path.resolve(strict=False)).startswith(unc), "請用本機實體路徑")
    return path.absolute()


def _is_within(child: Path, parent: Path) -> bool:
    try:
        return child.resolve().is_relative_to(parent.resolve())
    except ValueError:
        return False


def digest(data):
    return hashlib.sha256(data).hexdigest()


def checksum(value):
    return digest(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                             allow_nan=False).encode("utf-8"))


def hex_id(value, size=32):
    return isinstance(value, str) and bool(re.fullmatch("[0-9a-f]{%d}" % size, value))


def read_json(path):
    path = local(path)
    require(path.suffix.lower() == ".json" and path.is_file() and 0 < path.stat().st_size <= 65536,
            "請選用本工具的小型 JSON 檔")
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    require(isinstance(data, dict), "JSON 格式不符")
    return data


def write_new(path, value):
    text = json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False)
    with path.open("x", encoding="utf-8", newline="\n") as stream:
        stream.write(text + "\n")


# A bounded ISO BMFF header check. Media bytes remain unchanged. Decodability
# and successful playback are checked separately in the participant's browser.
def boxes(data):
    pos = 0
    while pos < len(data):
        require(len(data)-pos >= 8, "MP4 標頭不完整")
        length, kind = struct.unpack_from(">I4s", data, pos)
        header = 8
        if length == 1:
            require(len(data)-pos >= 16, "MP4 延伸標頭不完整")
            length = struct.unpack_from(">Q", data, pos+8)[0]
            header = 16
        elif length == 0:
            length = len(data)-pos
        require(header <= length <= len(data)-pos, "MP4 區段長度不符")
        yield kind, data[pos+header:pos+length]
        pos += length


def only(data, kind):
    found = [payload for name, payload in boxes(data) if name == kind]
    require(len(found) == 1, f"應有單一 {kind.decode('ascii')} 區段，請確認影片沒有聲軌或其他軌道")
    return found[0]


def video_info(raw):
    data = memoryview(raw)
    require(len(only(data, b"ftyp")) >= 8 and any(k == b"mdat" and len(v) > 0 for k,v in boxes(data)),
            "未找到 MP4 格式或影片內容")
    track = only(only(data, b"moov"), b"trak")
    mdia = only(track, b"mdia")
    require(bytes(only(mdia, b"hdlr")[8:12]) == b"vide", "只接受無聲影片")
    stsd = only(only(only(mdia, b"minf"), b"stbl"), b"stsd")
    require(len(stsd) >= 8 and int.from_bytes(stsd[4:8], "big") == 1, "影片取樣格式不符")
    entries = list(boxes(stsd[8:]))
    require(len(entries) == 1 and entries[0][0] in (b"avc1", b"avc3"), "影片須用 H.264")
    avc = entries[0][1]
    require(len(avc) >= 78 and struct.unpack_from(">HH", avc, 24) == (1440, 810),
            "影片須為 1440 × 810")
    require(len(only(avc[78:], b"avcC")) >= 7, "找不到 H.264 解碼設定")
    mdhd = only(mdia, b"mdhd")
    require(len(mdhd) >= 20 and mdhd[0] in (0, 1), "影片時間軸不符")
    if mdhd[0]:
        require(len(mdhd) >= 32, "影片時間軸不完整")
        rate, length = struct.unpack_from(">IQ", mdhd, 20)
    else:
        rate, length = struct.unpack_from(">II", mdhd, 12)
    require(rate > 0 and 0 < length < 3600 * rate, "影片時長不符")
    return dict(sha256=digest(raw), durationMs=round(1000 * length / rate))


def sources(folder, include_media):
    folder = local(folder)
    require(folder.is_dir(), "找不到影片資料夾")
    expected = {f"{layout}-{action}.mp4" for layout, action in SCENES}
    actual = {f.name for f in folder.iterdir() if f.suffix.lower() == ".mp4"}
    require(actual == expected, "請提供指定的九個 MP4，不可缺片或混用其他片段")
    entries, media = {}, {}
    for key in SCENES:
        path = local(folder / ("-".join(key) + ".mp4"))
        require(path.is_file() and 0 < path.stat().st_size <= 96*1024*1024, "MP4 空白或超過 96 MiB")
        raw = path.read_bytes()
        try:
            entries[key] = video_info(raw)
        except ValueError as error:
            raise ValueError(f"{path.name} · {error}") from error
        if include_media:
            media[key] = base64.b64encode(raw).decode("ascii")
    require(len({c["sha256"] for c in entries.values()}) == 9, "九個片段中發現重複影片")
    return entries, media


def check_control(layout, action, item):
    require(isinstance(item, dict) and (layout, action) in SCENES, "控台姿勢不符")
    preset, expression = BUTTONS[action]
    count, slot = SLOTS[layout]
    require(item.get("layout") == layout and item.get("button") == preset and item.get("slot") == slot and
            type(item.get("people")) is int and item["people"] == count and
            item.get("request") == dict(action="set-expression", expression=expression, props=[], motionPreset=preset),
            "控台姿勢、畫面或清空道具指令不符，請重新錄製")
    event = item.get("event")
    require(isinstance(event, dict), "角色動作格式不符")
    duration = event.get("duration")
    require(event.get("mode") == "manual" and event.get("motion") == preset and event.get("expression") == expression and
            type(event.get("keys")) is int and event["keys"] >= 3 and
            type(duration) in (int, float) and 0 < duration <= 3200 and math.isfinite(duration) and
            event.get("parts") == BASE_PARTS and item.get("visible") == BASE_PARTS,
            "角色動作或可見部件不符，請檢查手臂、帽子與額外道具")


def capture_source(entries, evidence):
    """Tie each recorded control to its final MP4 without changing the blind payload."""
    if evidence is None:
        return {"kind": "unverified"}
    require(isinstance(entries, dict) and isinstance(evidence, dict) and
            evidence.get("format") == CONTROLS and evidence.get("synthetic") is True and
            hex_id(evidence.get("run")) and isinstance(evidence.get("clips"), dict) and
            set(evidence["clips"]) == {"-".join(k) for k in SCENES},
            "請使用同一輪無額外道具的控台錄影")
    for key in SCENES:
        item = evidence["clips"]["-".join(key)]
        entry = entries.get(key)
        require(isinstance(item, dict) and isinstance(entry, dict) and hex_id(entry.get("sha256"), 64) and
                item.get("sha256") == entry["sha256"] and type(entry.get("durationMs")) is int and
                entry["durationMs"] == 4000,
                "來源影片與本次控台錄影摘要不符")
        check_control(*key, item)
    return {"kind": CONTROLS, "run": evidence["run"], "manifestSha256": checksum(evidence)}


def source_for(clips, entries):
    file = local(Path(clips) / CAPTURE_FILE)
    return capture_source(entries, read_json(file) if file.exists() else None)


def require_source(source, strict):
    require(isinstance(source, dict) and isinstance(source.get("kind"), str), "錄影來源格式不符")
    if strict:
        require(source.get("kind") == CONTROLS and hex_id(source.get("run")) and
                hex_id(source.get("manifestSha256"), 64),
                "欠缺新版控台無道具錄影紀錄，舊片與自備片只可獨立參考")


def build(clips, out, *, require_controls=False):
    out = local(out)
    require(not out.exists(), "請選擇未使用的輸出目錄")
    entries, media = sources(clips, True)
    source = source_for(clips, entries)
    require_source(source, require_controls)
    ids = {key: secrets.token_hex(16) for key in SCENES}
    bank = {ids[key]: dict(layout=key[0], action=key[1], **info) for key,info in entries.items()}
    rng = random.SystemRandom()
    seats = []
    for number in SEATS:
        order = list(bank)
        rng.shuffle(order)
        while any(order == row["order"] for row in seats):
            rng.shuffle(order)
        seats.append(dict(seat=number, ticket=secrets.token_hex(16), order=order))
    panel = dict(format=PANEL, clips=bank, seats=seats, source=source)
    panel["batchId"] = checksum(panel)
    template = Path(__file__).with_name("pose_panel.html").read_text(encoding="utf-8")
    require(template.count("__SEAT_JSON__") == 1, "找不到試看頁模板")
    before, after = template.split("__SEAT_JSON__")
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent, prefix=".pose-") as tmp:
        dest = Path(tmp) / "bundle"
        dest.mkdir()
        write_new(dest / "panel.json", panel)
        (dest / "received").mkdir()
        for seat in seats:
            # No filenames, layout keys, answer key, or other seat tickets.
            playlist = []
            for ident in seat["order"]:
                row = bank[ident]
                playlist.append(dict(id=ident, sha256=row["sha256"], video=media[row["layout"],row["action"]]))
            data = dict(batchId=panel["batchId"], seat=seat["seat"], ticket=seat["ticket"],
                        format=BALLOT, clips=playlist)
            with (dest / f"seat-{seat['seat']}.html").open("x", encoding="utf-8", newline="\n") as page:
                page.write(before)
                json.dump(data, page, separators=(",", ":"), allow_nan=False)
                page.write(after)
        require(not out.exists() and not out.is_symlink(), "輸出目錄已存在")
        dest.rename(out)
    return dict(batchId=panel["batchId"], seats=len(seats), clips=len(entries), source=source,
                status="untested", label="未測")


def check_panel(panel, clips=None, *, require_controls=False):
    require(isinstance(panel, dict), "批次格式不符")
    batch = panel.get("batchId")
    require(panel.get("format") == PANEL and hex_id(batch, 64) and
            batch == checksum({k:v for k,v in panel.items() if k != "batchId"}), "批次或答案對照表已改動")
    bank, seats = panel.get("clips"), panel.get("seats")
    require(isinstance(bank, dict) and len(bank) == len(SCENES) and all(
                hex_id(k) and isinstance(v, dict) and hex_id(v.get("sha256"), 64) and
                (v.get("layout"), v.get("action")) in SCENES for k, v in bank.items()) and
            len({(v["layout"], v["action"]) for v in bank.values()}) == len(SCENES) and
            len({v["sha256"] for v in bank.values()}) == len(SCENES), "片段編號或摘要不完整")
    require(isinstance(seats, list) and len(seats) == len(SEATS) and all(
                isinstance(r, dict) and type(r.get("seat")) is int and r["seat"] == n and
                hex_id(r.get("ticket")) and isinstance(r.get("order"), list) and
                len(r["order"]) == len(bank) and all(hex_id(k) for k in r["order"]) and
                set(r["order"]) == set(bank) for n, r in zip(SEATS, seats)) and
            len({r["ticket"] for r in seats}) == len(SEATS) and
            len({tuple(r["order"]) for r in seats}) == len(SEATS),
            "匿名席位或次序不完整")
    source = panel.get("source", {"kind": "unverified"})
    require_source(source, require_controls)
    require(not require_controls or clips is not None, "核對控台錄影時請一併指定 --clips")
    if clips:
        originals, _ = sources(clips, False)
        require(all(originals[v["layout"],v["action"]]["sha256"] == v["sha256"] for v in bank.values()),
                "來源影片已改動，請另開新批次")
        if source["kind"] == CONTROLS:
            require(source_for(clips, originals) == source, "控台錄影紀錄已改動或遺失")


def seal(vote):
    rows = [[a["id"], a["sha256"], a["choice"], a["plays"]] for a in vote["answers"]]
    return checksum([vote["format"], vote["batchId"], vote["seat"], vote["ticket"], rows])


def check_vote(panel, vote):
    check_panel(panel)
    require(isinstance(vote, dict) and set(vote) == {"format","batchId","seat","ticket","answers","seal"}
            and vote["format"] == BALLOT and vote["batchId"] == panel["batchId"], "選票格式或來源批次不符")
    number = vote["seat"]
    require(type(number) is int and number in SEATS, "匿名席號不符")
    seat = panel["seats"][number-1]
    require(vote["ticket"] == seat["ticket"], "匿名席位憑證不符")
    answers = vote["answers"]
    require(isinstance(answers,list) and len(answers) == len(SCENES), "請完整觀看及回答九段影片")
    for ident, row in zip(seat["order"], answers):
        require(isinstance(row, dict) and set(row) == {"id","sha256","choice","plays"} and row["id"] == ident
                and row["sha256"] == panel["clips"][ident]["sha256"], "片段次序或影片摘要不符")
        require(row["choice"] in CHOICES and type(row["plays"]) is int and row["plays"] > 0,
                "欠缺完整播放紀錄或答案不符")
    require(seal(vote) == vote["seal"], "選票在匯出後已改動")
    return number


def status(submitted, passed):
    if submitted < len(SEATS):
        return "partial" if submitted else "untested"
    return "passed" if passed else "failed"


def tally(panel, votes, duplicates):
    totals = {ident:Counter() for ident in panel["clips"]}
    for vote in votes.values():
        for answer in vote["answers"]:
            totals[answer["id"]][answer["choice"]] += 1
    rows = []
    for ident, clip in panel["clips"].items():
        counts = totals[ident]
        correct = counts[clip["action"]]
        result = status(len(votes), correct >= 4)
        rows.append(dict(layout=clip["layout"], action=clip["action"],
                         scene=LAYOUTS[clip["layout"]] + " · " + GESTURES[clip["action"]],
                         correct=correct if votes else None, unsure=counts["unknown"] if votes else None,
                         counts={k:counts[k] for k in CHOICES} if votes else None,
                         status=result, label=STATES[result]))
    state = status(len(votes), all(r["status"] == "passed" for r in rows))
    return dict(format=RESULTS, batchId=panel["batchId"], submitted=len(votes), required=5,
                source=panel.get("source", {"kind": "unverified"}),
                missing=[i for i in SEATS if i not in votes], duplicates=duplicates,
                threshold=4, status=state, label=STATES[state], rows=rows)


def report(folder, ballots, out=None, clips=None, *, require_controls=False):
    folder = local(folder)
    received = local(folder / "received")
    require(received.is_dir(), "找不到本批次的收票目錄")
    if out:
        out = local(out)
        require(out.suffix.lower()==".json" and out.parent.is_dir() and not out.exists() and
                not _is_within(out, received),
                "請在收票目錄以外另選未使用的 JSON 輸出檔")
    panel = read_json(folder / "panel.json")
    check_panel(panel, clips, require_controls=require_controls)
    votes, new = {}, {}
    duplicates = 0
    for file in sorted(received.glob("*.json")):
        vote = read_json(file)
        seat = check_vote(panel, vote)
        require(file.name == f"seat-{seat}.json" and seat not in votes, "原有選票的席號或檔名不符")
        votes[seat] = vote
    for file in ballots:
        vote = read_json(file)
        seat = check_vote(panel, vote)
        if seat in votes:
            require(votes[seat] == vote, f"第 {seat} 席出現不同答案，請保留原票。本次未收新票")
            duplicates += 1
        else:
            votes[seat] = new[seat] = vote
    # Validate every incoming vote before retaining any of them. Completed
    # seats are write-once, including when imports arrive in separate runs.
    for seat, vote in new.items():
        write_new(received / f"seat-{seat}.json", vote)
    result = tally(panel, votes, duplicates)
    if out:
        write_new(out, result)
    return result


def _configure_utf8_streams():
    for stream in (sys.stdout, sys.stderr):
        try:
            configure = getattr(stream, "reconfigure", None)
            if callable(configure):
                configure(encoding="utf-8", errors="backslashreplace")
        except (AttributeError, OSError, ValueError):
            pass


def main(argv=None):
    _configure_utf8_streams()
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    create = commands.add_parser("build")
    create.add_argument("--clips", required=True, type=Path)
    create.add_argument("--out", required=True, type=Path)
    read = commands.add_parser("report")
    read.add_argument("--panel", required=True, type=Path)
    read.add_argument("--clips", type=Path, help="Also recheck all original movie hashes")
    read.add_argument("--out", type=Path, help="New summary JSON file")
    for command in (create, read):
        command.add_argument("--require-controls", action="store_true",
                             help="Require the matching nine silent clips recorded through the current admin controls")
    read.add_argument("ballots", nargs="*", type=Path)
    args = parser.parse_args(argv)
    try:
        value = (build(args.clips, args.out, require_controls=args.require_controls) if args.action == "build" else
                 report(args.panel, args.ballots, args.out, args.clips, require_controls=args.require_controls))
        print(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False))
        return 0
    except (OSError, ValueError, KeyError, TypeError, AttributeError, struct.error) as error:
        print(f"動作盲測 · {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
