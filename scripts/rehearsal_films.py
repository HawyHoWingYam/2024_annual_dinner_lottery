"""Stage only the three synthetic, verified projection movies for the offline room."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import tempfile

if __package__:
    from . import rehearsal_room as room
else:
    import rehearsal_room as room

VOICES = ("female_lively", "male_host")
AUTO = ("lottery_open_P3", "lottery_congrats_multi_P3", "soundboard_void_redraw", "lottery_redraw_P3",
        "lottery_congrats_single_P3", "award_cover_B1")


def load(folder, filename, ceiling):
    room.check_local_path(folder)
    path = folder / filename
    if path.resolve() != path or not path.is_file() or not 0 < path.stat().st_size < ceiling:
        raise ValueError("試演檔案不完整 " + filename)
    return path.read_bytes()


def movie(folder, first=None):
    report = json.loads(load(folder, "summary.json", 2 * 1024**2))
    stats = json.loads(load(folder, "recording.json", 16384))
    if (report.get("success") is not True or report["errors"] or stats.get("synthetic") is not True
            or stats["audibleGaps"] != 0 or (stats["width"], stats["height"]) != (1440, 810)
            or stats["channels"] != 1 or stats["rate"] != 48000 or not 10 < stats["seconds"] < 85):
        raise ValueError("需要已通過的合成投影試演 " + folder.name)
    if first is None:
        output = report["metrics"]["handoffs"]
        rows = output["segments"]
        if (output.get("synthetic") is not True or len(output["sha256"]) != 4 or
                [(r["voice"], r["inputVoice"]) for r in rows] != list(zip(VOICES, VOICES[::-1])) or
                any(r["graph"]["peak"] != 1 or r["graph"]["workerSamples"] <= 0 or
                    r["graph"].get("review") for r in rows)):
            raise ValueError("接咪片欠缺兩次即時變聲驗證")
    else:
        rows = report["metrics"]["autoCues"]
        second, = set(VOICES) - {first}
        if (not any(e["step"] == "Automatic trial" and e["devices"] == 0 and e["filmed"] is True
                    for e in report["events"]) or [r["voice"] for r in rows] != [first] * 2 + [second] * 5 or
                tuple(r["key"] for r in rows[:-1]) != AUTO or rows[-1]["motion"] != "name_read"):
            raise ValueError("自動主持片欠缺換角或讀名驗證")
    data = load(folder, "onigiri-rehearsal.mp4", 128 * 1024**2)
    if data[4:8] != b"ftyp" or sha256(data).hexdigest() != stats["sha256"]:
        raise ValueError("試演影片與錄製結果不符")
    return data


def _write_synced(path, data):
    with path.open("xb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def stage(root, handoff, automatic):
    room.check_local_path(root)
    if (not re.fullmatch("handoff-run-[0-9]+", handoff)
            or not re.fullmatch("automatic-[0-9]+", automatic)):
        raise ValueError("請指定兩個隔離試演資料夾名稱")
    destination = root / room.FILM_DIR
    if destination.exists() or destination.is_symlink():
        raise FileExistsError("試演影片已存在，保留原檔。")
    with tempfile.TemporaryDirectory(dir=root, prefix="prepare-films-") as parent:
        work = Path(parent)
        (work / room.FILM_DIR).mkdir()
        hashes = {}
        for name, voice in zip(room.FILMS, (None, *VOICES), strict=True):
            content = movie(root / automatic / voice, voice) if voice else movie(root / handoff)
            hashes[name] = sha256(content).hexdigest()
            _write_synced(work / name, content)
        _write_synced(work / room.FILM_INDEX, json.dumps(dict(synthetic=True, films=hashes)).encode("utf-8"))
        room.film_hashes(work)
        if destination.exists() or destination.is_symlink():
            raise FileExistsError("試演影片已存在，保留原檔。")
        (work / room.FILM_DIR).rename(destination)
    return hashes


def main(argv=None):
    room._configure_utf8_stdio()
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--handoff", required=True, help="e.g. handoff-run-01")
    p.add_argument("--automatic", required=True, help="e.g. automatic-01")
    args = p.parse_args(argv)
    try:
        for filename in stage(room.OUTPUT, args.handoff, args.automatic):
            print(filename)
    except (OSError, ValueError, TypeError, KeyError, IndexError) as exc:
        p.error(str(exc))


if __name__ == "__main__":
    main()
