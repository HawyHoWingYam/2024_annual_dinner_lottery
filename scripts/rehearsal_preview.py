"""Build a private file:// preview from the ten-line rehearsal, never from a directory tree."""
import argparse
import base64
from hashlib import sha256
import itertools
import json
from pathlib import Path
import re
import subprocess
import sys
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

if __package__:
    from . import rehearsal_room as room
else:
    import rehearsal_room as room


SPEECH = "onigiri-voice-v2.html"
WHOLE = "onigiri-whole-v2.html"
DELIVERY_TEMPLATE = room.ROOT / "server/scripts/delivery_lab.html"
SCENES = ("welcome", "countdown", "congrats", "bonus_hype", "claim_remind", "void_redraw")
VOICES = ("female_lively", "male_host")
STYLES = ("lively", "playful", "warm", "calm", "formal")
MOODS = ("neutral", "happy", "excited", "surprised", "tense", "touched", "playful")
NOTE = """飯糰 · 私人離線試演

請先把整個 ZIP 解壓到新資料夾，再用 Edge 或 Chrome 開啟 rehearsal-room-03.html。
要做五人盲評，請先讓聽眾各自只開指定席位，完成前不要看影片、試音比較或版本揭曉。
自行試演可先看影片，再試「10 句粵語 A/B 試演」。保留所有相對路徑，否則聽不到聲音。

這份試演只用示範聲音和虛構人物。未含正式抽獎、現場變聲或鏡頭服務。
頁底的啟動指令需在已安裝完整環境的抽獎專案執行。電腦報告記錄產生報告時的測試機。
只限內部試演，請勿公開，亦請勿把本資料夾當成正式聲庫。
"""


def take_files(html, whole):
    # The WebGL players embed the rig but construct relative WAV URLs at play time.
    marker = '<script type="application/json" id="data">'
    data = json.loads(html.partition(marker)[2].partition("</script>")[0])
    slots = (itertools.product(SCENES[1:], VOICES, ["lively"], ["excited"], "AB")
             if whole else itertools.product(SCENES, VOICES, STYLES, MOODS))
    wanted = {"/".join(slot) for slot in slots}
    if (data.get("id") != "onigiri_mc" or (data.get("kind") == "whole") != whole
            or (whole and data.get("extra") is not True)
            or set(data.get("takes", {})) != wanted):
        raise ValueError("聲畫試演未齊指定組合")
    output = {}
    for key, take in data["takes"].items():
        digest = take["sha"]
        if not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise ValueError("聲畫試演的音檔識別碼錯誤")
        pack = "demo-whole-v2" if whole and key.endswith("/B") else "demo-speech-v1"
        output[key] = f"{pack}/audio/{digest}.wav"
    if len({Path(name).stem for name in output.values()}) != len(wanted):
        raise ValueError("重複的試演聲卡")
    return output


def check_delivery(content):
    """Only the 22 synthetic pairs embedded in the local player are portable."""
    template = DELIVERY_TEMPLATE.read_text(encoding="utf-8")
    before, after = template.split("{{PAYLOAD}}")
    html = content.decode("utf-8").replace("\r\n", "\n")
    if not html.startswith(before) or not html.endswith(after):
        raise ValueError("同稿試音頁與本機模板不符")
    raw = html[len(before):-len(after)]
    if "<" in raw:
        raise ValueError("同稿試音資料格式有誤")
    payload = json.loads(raw)
    report, audio = payload["report"], payload["audio"]
    if (set(payload) != {"report", "audio"} or report["format"] != "delivery-lab-v1"
            or report["synthetic"] is not True or report["reviewStatus"] != "synthetic-unreviewed"
            or not isinstance(audio, dict) or len(report["groups"]) != 22):
        raise ValueError("只接受22 組未核音的合成同稿試音")
    scenes = ("countdown", "congrats", "bonus_hype", "department", "award", "welcome",
              "auto_open", "auto_multi", "auto_single", "auto_redraw", "auto_cover")
    expected = set(itertools.product(VOICES, scenes))
    seen = set()
    for row in report["groups"]:
        key = row["voiceId"], row["scene"]
        if key not in expected or len(row["versions"]) != 2:
            raise ValueError("22 組試音場景或聲線有誤")
        expected.remove(key)
        for item in row["versions"]:
            sha = item["sha256"]
            if (sha in seen or sha not in audio or not re.fullmatch(r"[a-f0-9]{64}", sha)
                    or sha256(base64.b64decode(audio[sha], validate=True)).hexdigest() != sha):
                raise ValueError("同稿試音錄音重複或摘要有誤")
            seen.add(sha)
    if expected or set(audio) != seen:
        raise ValueError("同稿試音錄音數量有誤")


def source(root, name):
    room.check_local_path(root)
    path = root / room.check_relative(name)
    if path.resolve() != path or not path.is_file() or not path.stat().st_size:
        raise ValueError(f"欠缺或無法核對 {name}")
    return path.read_bytes()


def checked_opening(root, folder):
    """Rebuild the synthetic-only page locally. Never package raw readings or votes."""
    name = room.opening_page(folder)
    command = [sys.executable, "-B", "-X", "utf8", str(room.ROOT/"server/scripts/opening_compare.py"),
               "--verify", str(root/folder)]
    result = subprocess.run(command, capture_output=True, check=False, timeout=180)
    if result.returncode:
        raise ValueError("請先以 opening_compare.py --verify 核對開獎試音及其原始合成檔")
    try:
        proof = json.loads(result.stdout)
        count, comparison_id = proof["count"], proof["comparisonId"]
    except (json.JSONDecodeError, UnicodeDecodeError, KeyError, TypeError) as exc:
        raise ValueError("開獎試音驗證結果格式有誤") from exc
    content = source(root, name)
    if count != 70 or comparison_id != sha256(content).hexdigest():
        raise ValueError("試音頁內容已變更")
    return content


def note_for(opening_link):
    note = NOTE
    if opening_link:
        note += "\n「聽飯糰 70 種開獎演繹」可盲聽、連聽及估情緒。未經核音，唔會改演出設定。\n"
    return note


def build(root, showcase, destination, *, opening=None):
    room.check_local_path(root)
    if not re.fullmatch(r"run-whole[1-9][0-9]*", showcase):
        raise ValueError("請指定十句版試演影片的資料夾")
    if not re.fullmatch(r"onigiri-preview-[a-zA-Z0-9_-]+\.zip", destination):
        raise ValueError("請用 onigiri-preview- 開頭的新 ZIP 檔名")
    # Rebuild in memory from the trusted template. An old or modified menu
    # in artifacts must never supply links, content or output paths.
    html, count = room.render({**room.EXTRA, "showcase":showcase}, root, extra=True, opening=opening)
    links = room.LocalLinks()
    links.feed(html)
    links.close()
    delivery = room.DELIVERY in links.files
    films = room.film_hashes(root) if links.files.intersection(room.FILMS) else {}
    opening_link = room.opening_page(opening)
    if (count != 23 + int(delivery) + len(films) + int(bool(opening_link)) or
            (opening_link and opening_link not in links.files) or
            not {SPEECH, WHOLE, room.MATCH, room.REPORT, *films} <= links.files):
        raise ValueError("請備妥試音和電腦報告，再建立完整的十句版試演包")
    players = {name:source(root, name) for name in (SPEECH, WHOLE)}
    standard = take_files(players[SPEECH].decode("utf-8"), False)
    pairs = take_files(players[WHOLE].decode("utf-8"), True)
    if any(path != standard[key[:-2]] for key, path in pairs.items() if key.endswith("/A")):
        raise ValueError("整句對照與原節奏版本不同")
    if delivery:
        players[room.DELIVERY] = source(root, room.DELIVERY)
        check_delivery(players[room.DELIVERY])
    if opening_link:
        players[opening_link] = checked_opening(root, opening)
    files = links.files | set(standard.values()) | set(pairs.values())
    digests = {}
    target = root / destination

    def verify(tmp_path):
        with ZipFile(tmp_path) as bundle:
            if (len(bundle.namelist()) != len(digests) + 1
                    or set(bundle.namelist()) != set(digests) | {"SHA256SUMS.txt"}
                    or bundle.read("SHA256SUMS.txt") != sums
                    or any(sha256(bundle.read(name)).hexdigest() != digest for name, digest in digests.items())):
                raise ValueError("試演壓縮檔驗證失敗")

    with room._new_file(target, verify) as tmp:
        with ZipFile(tmp, "w", compression=ZIP_DEFLATED, compresslevel=1) as bundle:
            def add(name, content):
                digest = sha256(content).hexdigest()
                if name in films and digest != films[name]:
                    raise ValueError(f"試演影片內容已變更 {name}")
                if name.endswith(".wav") and Path(name).stem != digest:
                    raise ValueError(f"錯誤音檔 {name}")
                digests[name] = digest
                kind = ZIP_STORED if name.endswith((".mp4", ".jpg")) else ZIP_DEFLATED
                bundle.writestr(name, content, compress_type=kind)

            add("README.txt", note_for(opening_link).encode("utf-8-sig"))
            add(room.EXTRA_NAME, html.encode("utf-8"))
            for name in sorted(files):
                add(name, players[name] if name in players else source(root, name))
            sums = "".join(f"{d}  {n}\n" for n, d in digests.items()).encode("utf-8")
            bundle.writestr("SHA256SUMS.txt", sums)
    return len(digests), target


def main(argv=None):
    room._configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--showcase", default="run-whole3")
    parser.add_argument("--out", default="onigiri-preview-03.zip")
    parser.add_argument("--opening", help="Include verified synthetic opening-lab-NN")
    args = parser.parse_args(argv)
    try:
        count, target = build(room.OUTPUT, args.showcase, args.out, opening=args.opening)
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired) as exc:
        parser.error(str(exc))
    print(f"{target.name} · {count} files verified · {target.stat().st_size:,} bytes")


if __name__ == "__main__":
    main()
