"""Produce raw A06 challenge pairs from fixed fictional examples only.

    python -B server/scripts/expressive_challenge.py --out artifacts/expressive-challenge-01 --dry-run
    python -B server/scripts/expressive_challenge.py --out artifacts/expressive-challenge-01
    python -B server/scripts/expressive_challenge.py --out artifacts/expressive-challenge-02 --voice male_host --scene award --seed 76

Use the same local audio tools as expressive_compare. No mixing to a target
loudness, scoring, role pack, live data or online service. A failed invocation
keeps its isolated take logs, but never publishes a complete manifest.
"""
import argparse
import io
import json
import os
from pathlib import Path
import re
import sys
import wave

if __package__:
    from . import expressive_compare as compare
else:
    import expressive_compare as compare

pilot = compare.pilot
require, sha = compare.require, compare.sha
SR = 24000
FORMAT = "expressive-challenge-v1"
CLI_SHA = "a571d798ae69dca1dab3fd67fce3d84fe259a7b22b79e0812f3bbb3935898b5f"
SPEECH, BACKUP = "demo-speech-v1", "demo-backup-v1"
MANIFESTS = {
    SPEECH: "e46a57bda9b84422a32c59af9216459834cc98672b468575d85ca2e0d74bc06a",
    BACKUP: "f61f8285a0bb758e54c89bced31c32bbff4714603aae5507df09499a8e1c644d",
}
ANCHORS = {
    "female_lively": ("female_lively-congrats-s76-703d851fdf06-fc63dbe579e5",
                      "a246c771b8c07bb74e3b263d39fd5ba8536c11c50c70c94730d218c660f85eb4"),
    "male_host": ("male_host-countdown-s42-02aa42c9d0ae-edde6e671ff8",
                  "16ab8b937ee021be549d41711e3132de9403f54923437a98ae16b449475c5741"),
}
ROOT_TEXT = {"congrats":"恭喜晒！掌聲鼓勵一下各位得獎同事！", "countdown":"大家準備好未？三、二、一，開獎！"}
OPEN, JA, CLOSE = "哈囉！各位同事、嘉賓朋友，晚上好！", "皆様、こんばんは！", "祝大家今晚食得開心、滿載而歸！"
SCENES = {
    "welcome": (SPEECH, "soundboard_welcome", "soundboard", OPEN+"[JA]"+JA+"[/JA]"+CLOSE),
    "award": (BACKUP, "award_cover_B1", "award-cover",
              "接下來係頒獎環節，Grand Hyatt 限定紀念！Small World，請大家掌聲鼓勵！"),
    "department": (SPEECH, "award_winner_9fcf446ea940a68c1c7049219499fda6", "award-winner",
                   "跨區市場營運及品牌體驗測試部，可可！"),
}
# Public shared scripts in edgeScripts.js, never an event-specific prize title.
# Each key below is a representative of a group that must use identical text.
AUTOMATIC = {
    "auto_open": (SPEECH, "lottery_open_P3", "lottery-open", "開獎喇！邊位咁好彩呢？"),
    "auto_multi": (SPEECH, "lottery_congrats_multi_P3", "lottery-congrats", "恭喜晒各位！大家畀啲掌聲佢哋啦！"),
    "auto_single": (SPEECH, "lottery_congrats_single_P1", "lottery-congrats", "恭喜晒！份禮物係你㗎喇！"),
    "auto_redraw": (SPEECH, "lottery_redraw_P3", "lottery-redraw", "補抽喇！今次會係邊位呢？"),
    "auto_cover": (SPEECH, "award_cover_A1", "award-cover", "到頒獎環節喇！一齊為得獎嘅同事，送上最熱烈嘅掌聲！"),
}
SCRIPTS = {**SCENES, **AUTOMATIC}
LINES = {"welcome_open":OPEN, "welcome_close":CLOSE, **{s:r[3] for s,r in SCRIPTS.items() if s != "welcome"}}
DIRECTIONS = {
    "welcome_open": "笑住同全場打招呼，哈囉後停一停，招呼嘉賓時親切有起伏，晚上好輕輕揚聲",
    "welcome_close": "延續歡迎嘅笑意，食得開心讀得輕快，稍停，滿載而歸溫暖收尾",
    "award": "從容介紹獎項，兩個英文名用自然英文清楚讀出，前後略停，轉返粵語熱情邀請拍掌",
    "department": "清晰平穩讀出完整部門名，按詞組自然分拍，稍停，再清楚讀出兩個可字，唔好拖音",
    "auto_open": "帶笑宣布開獎，開獎喇讀得爽快，稍停，神秘咁問台下邊位咁好彩呢，留位等回應",
    "auto_multi": "見到成班同事一齊得獎，開心帶笑恭喜各位，稍停，邀請台下拍掌，掌聲兩字有力",
    "auto_single": "真心笑住恭喜一位同事，稍停，第二句好似望住得獎者直接同佢講，重音落喺你",
    "auto_redraw": "有少少意外，多咗次機會，補抽喇講得清楚，稍停，帶住期待問台下今次會係邊位呢",
    "auto_cover": "開心又隆重咁宣布頒獎，稍停，講到得獎嘅同事時溫暖親切，送上最熱烈嘅掌聲逐步加強",
}


# Fixed pronunciation respellings for synthetic trials. Never applied to names,
# the displayed transcript, a baseline or a production speech plan.
READINGS = {**LINES, "welcome_open":OPEN.replace("晚上好","晚尚好"),
            "award":LINES["award"].replace("頒獎","班獎"),
            "auto_cover":LINES["auto_cover"].replace("頒獎","班獎")}


def options(voice=None, scene=None, seed=42, threads=3, maxTokens=160, timeout=1800, respell=False):
    require((voice is None or voice in ANCHORS) and (scene is None or scene in SCRIPTS), "只接受固定示範聲線及稿件")
    require(all(type(n) is int for n in (seed, threads, maxTokens, timeout)) and
            0 <= seed <= 2147483647 and threads in (3, 4) and 4 <= maxTokens <= 256 and 1 <= timeout <= 86400,
            "請核對 seed、threads、max-tokens 及 timeout")
    require(type(respell) is bool and (not respell or scene in (None, "welcome", "award", "auto_cover")), "只可為公開開場及頒獎稿調整讀音")
    result = dict(voice=voice, scene=scene, seed=seed, threads=threads, maxTokens=maxTokens, timeout=timeout)
    if respell:
        result["respell"] = True
    return result


def destination(path):
    require(not compare._is_remote_path(Path(path)), "請使用本機資料夾")
    path = Path(path).absolute()
    require(path.parent == compare.ARTIFACTS and re.fullmatch("expressive-challenge-[A-Za-z0-9_-]{1,40}", path.name),
            "請用 artifacts/expressive-challenge-01 一類嘅獨立目錄")
    return compare.local(path)


def verified_anchor(voice):
    name, expected = ANCHORS[voice]
    folder = compare.local(compare.ARTIFACTS / "expressive-pilot" / name)
    run = pilot.checked_record(folder, ROOT_TEXT, voice)
    require(run["sha256"] == expected and run["cliSha256"] == CLI_SHA and run["build"] == "b13171",
            "合成參考聲線來源不符")
    return folder / "raw.wav"


def bank(version):
    raw = compare.bounded(compare.ARTIFACTS / version / "manifest.json", 8 * 1024**2)
    require(sha(raw) == MANIFESTS[version], "示範聲庫清單摘要不符 · "+version)
    doc = json.loads(raw)
    require(doc["synthetic"] is True and doc["version"] == doc["demoModel"] == version and doc["schema"] == 1
            and doc["channel"] == ("roles" if version == SPEECH else "edge"), "只接受隔離虛構示範聲庫")
    return doc["entries"]


def source(rows, voice, scene):
    version, key, category, script = SCRIPTS[scene]
    emotion = "excited" if scene in AUTOMATIC else "neutral"
    selected = [r for r in rows if (r["voiceId"], r["key"], r["personality"], r["emotion"])
                == (voice, key, "lively", emotion)]
    require(len(selected) == 1, "缺少唯一示範錄音 · "+voice+"/"+scene)
    r = selected[0]
    ext = "wav" if version == SPEECH else "mp3"
    require(r["category"] == category and r["spokenText"] == script and r["ext"] == ext
            and compare.HEX.fullmatch(r["sha256"]), "示範發聲稿或音檔格式不符")
    path = compare.ARTIFACTS / version / "audio" / (r["sha256"]+"."+ext)
    raw = compare.bounded(path, compare.MAX_SOURCE)
    require(sha(raw) == r["sha256"], "示範音檔摘要不符")
    if scene == "welcome":
        parts = r["segments"]
        require(r["timingSource"] == "measured" and [(s["lang"],s["text"]) for s in parts] ==
                [("yue",OPEN),("ja",JA),("yue",CLOSE)], "缺少粵日歡迎詞實測分段")
        bounds = [s[k] for s in parts for k in ("startMs","endMs")]
        require(all(type(n) is int for n in bounds) and 0 <= bounds[0] and bounds[-1] <= r["durationMs"]
                and all(x < y for x,y in zip(bounds,bounds[1:])), "日語分段時間不符")
    return r, raw


def prepare(settings):
    """Validate all selected roots and baseline identities before starting a model."""
    voices = [settings["voice"]] if settings["voice"] else list(ANCHORS)
    scenes = [settings["scene"]] if settings["scene"] else list(SCENES)
    banks = {v:bank(v) for v in dict.fromkeys(SCRIPTS[s][0] for s in scenes)}
    pairs = []
    for voice in voices:
        anchor = verified_anchor(voice)
        for scene in scenes:
            version = SCRIPTS[scene][0]
            row, body = source(banks[version], voice, scene)
            jobs = []
            for part in (("welcome_open","welcome_close") if scene == "welcome" else (scene,)):
                hint = pilot.VOICES[voice]+"，"+DIRECTIONS[part]
                line = (READINGS if settings.get("respell") else LINES)[part]
                jobs.append(dict(voiceId=voice, scene=part, text=line, instruction=hint,
                                 prompt=f"({hint}){line}", seed=settings["seed"], threads=settings["threads"],
                                 maxTokens=settings["maxTokens"], anchorSha256=ANCHORS[voice][1],
                                 modelRevision=pilot.REVISION, build="b13171", cliSha256=CLI_SHA))
            pairs.append((scene, row, body, anchor, jobs))
    return pairs


def wav_bytes(pcm):
    require(len(pcm) % 2 == 0 and .45 <= len(pcm)/(2*SR) <= 20 and pcm.strip(b"\0"), "音檔為空、太短或太長")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as dst:
        dst.setparams((1,2,SR,0,"NONE","not compressed"))
        dst.writeframes(pcm)
    return buf.getvalue()


def decode(raw, ext, rate):
    """Format conversion only. Integer PCM and the copied Japanese samples stay exact."""
    if ext == "wav":
        with wave.open(io.BytesIO(raw)) as src:
            require((src.getnchannels(), src.getsampwidth(), src.getframerate()) == (1,2,rate), "來源 WAV 規格不符")
            pcm = src.readframes(src.getnframes())
            require(len(pcm) == src.getnframes()*2, "來源 WAV 不完整")
        if rate == SR:
            return pcm
        require(rate == 48000, "合成輸出取樣率不符")
        x = compare.np.frombuffer(pcm, dtype="<i2").astype("float64")
        require(len(x) > 0 and bool(compare.np.isfinite(x).all()), "合成原音含無效取樣")
        y = compare.mix.resample_poly(x, 1, 2)
        require(len(y) > 0 and bool(compare.np.isfinite(y).all()), "合成音檔重取樣含無效取樣")
        return compare.np.rint(y).clip(-32768,32767).astype("<i2").tobytes()
    with compare.sf.SoundFile(io.BytesIO(raw)) as src:
        require((src.format, src.samplerate, src.channels) == ("MP3", SR, 1), "備援音檔規格不符")
        samples = src.read(dtype="int16")
        require(samples.ndim == 1 and samples.size > 0, "備援音檔為空或聲道不符")
        pcm = samples.astype("<i2").tobytes()
        require(bool(pcm.strip(b"\0")), "備援音檔無聲")
        return pcm


def baseline_pcm(row, body):
    pcm = decode(body, row["ext"], SR)
    require(abs(len(pcm)*500/SR - row["durationMs"]) <= (1 if row["ext"] == "wav" else 80),
            "對照聲音時長不符")
    return pcm


def take(folder, anchor, job, timeout, lines, *, create):
    work = compare.local(folder / "takes")
    if create:
        require(pilot.file_sha(anchor) == job["anchorSha256"], "合成參考被更改")
        args = argparse.Namespace(out=work, anchor=anchor, timeout=timeout)
        require(pilot.render(args, lines, job), "合成失敗，請查看隔離目錄下嘅 cli.log，重試請另選 --out")
    prefix = pilot.prefix(job)
    matches = list(work.glob(prefix+"*"))
    require(len(matches) == 1 and re.fullmatch("[0-9a-f]{12}", matches[0].name[len(prefix):]),
            "缺少唯一合成紀錄 · "+job["scene"])
    path = compare.local(matches[0])
    run = pilot.checked_record(path, lines, job["voiceId"], job)
    require(run["flags"] == pilot.command(job, path, anchor) and run["timeoutSec"] == timeout
            and run["sourceZipSha256"] == pilot.ZIP_SHA256 and run["sampleRate"] == 48000
            and run["channels"] == 1 and run["bits"] == 16 and run["codec"] == "pcm"
            and run["sha256"] != job["anchorSha256"], "合成工具、聲線或輸出規格不符")
    raw = compare.bounded(path/"raw.wav", compare.MAX_SOURCE)
    require(sha(raw) == run["sha256"], "合成原音摘要不符")
    audio = decode(raw, "wav", 48000)
    require(.45 <= len(audio)/(2*SR) <= 20 and audio.strip(b"\0"), "合成片段無聲或時長不符")
    meta = dict(kind="generated", lang="yue+en" if job["scene"] == "award" else "yue", text=job["text"],
                instruction=job["instruction"], jobSha256=run["jobSha256"], sourceSha256=run["sha256"],
                sourcePath="takes/"+path.name+"/raw.wav", pcmSha256=sha(audio))
    return audio, meta


def assemble(scene, row, baseline, rendered):
    """Replace only the two Cantonese intervals. Keep all measured gaps and Japanese PCM."""
    if scene != "welcome":
        (audio, meta), = rendered
        return audio, [dict(**meta, startFrame=0, endFrame=len(audio)//2)]
    (before, left), (after, right) = rendered
    spans = [(s["startMs"]*SR//1000, s["endMs"]*SR//1000) for s in row["segments"]]
    (begin, end), (ja_start, ja_end), (resume, finish) = spans
    require(finish <= len(baseline)//2, "歡迎詞粵日分段越界")
    middle = baseline[2*end:2*resume]
    combined = baseline[:2*begin]+before+middle+after+baseline[2*finish:]
    delta = begin+len(before)//2-end
    retained = dict(kind="retained", lang="ja", text=JA, sourceSha256=row["sha256"],
                    sourceStartFrame=ja_start, sourceEndFrame=ja_end,
                    startFrame=ja_start+delta, endFrame=ja_end+delta,
                    pcmSha256=sha(baseline[2*ja_start:2*ja_end]))
    return combined, [dict(**left, startFrame=begin, endFrame=end+delta), retained,
                      dict(**right, startFrame=resume+delta, endFrame=resume+delta+len(after)//2)]


def write_new(path, data):
    compare._write_atomic_exclusive(path, data, "輸出檔案已存在")


def version(folder, voice, scene, kind, pcm, create, **fields):
    raw = wav_bytes(pcm)
    relative = f"audio/{voice}-{scene}-{kind}.wav"
    path = compare.local(folder/relative)
    if create:
        write_new(path, raw)
    require(compare.bounded(path, compare.MAX_SOURCE) == raw, "輸出 WAV 唔符合製作紀錄 · "+relative)
    return dict(kind=kind, path=relative, sha256=sha(raw), frames=len(pcm)//2,
                durationMs=(len(pcm)*500+SR//2)//SR, **fields)


def build(folder, settings, pairs, *, create):
    """Creation and read-only verification derive the same metadata from fixed inputs."""
    compare.audio_tools()
    # Decode every selected baseline before even the first model invocation.
    baselines = [baseline_pcm(row, body) for _,row,body,_,_ in pairs]
    if create:
        require(pilot.verify_assets() == CLI_SHA, "請使用原本本機 b13171 推理工具")
        folder.mkdir(exist_ok=False)
        (folder/"audio").mkdir()
        (folder/"takes").mkdir()
    groups, hashes, generated = [], set(), set()
    for (scene, row, _, anchor, jobs), old in zip(pairs, baselines):
        voice = row["voiceId"]
        source_version, key, _, spoken = SCRIPTS[scene]
        first = version(folder, voice, scene, "baseline", old, create, sourceVersion=source_version,
                        manifestSha256=MANIFESTS[source_version], sourceSha256=row["sha256"],
                        timingSource=row["timingSource"], segments=row["segments"])
        lines = READINGS if settings.get("respell") else LINES
        rendered = [take(folder, anchor, job, settings["timeout"], lines, create=create) for job in jobs]
        for _, metadata in rendered:
            require(metadata["pcmSha256"] not in generated, "合成片段重複")
            generated.add(metadata["pcmSha256"])
        new, parts = assemble(scene, row, old, rendered)
        second = version(folder, voice, scene, "whole", new, create, anchorSha256=ANCHORS[voice][1], parts=parts)
        for clip in (first, second):
            require(clip["sha256"] not in hashes, "輸出試音重複")
            hashes.add(clip["sha256"])
        groups.append(dict(voiceId=voice, scene=scene, key=key, text=spoken.replace("[JA]","").replace("[/JA]",""),
                           spokenText=spoken, anchorSha256=ANCHORS[voice][1], seed=settings["seed"],
                           versions=[first, second]))
    doc = dict(format=FORMAT, synthetic=True, reviewStatus="synthetic-unreviewed", sampleRate=SR,
               channels=1, bits=16, normalized=False, options=settings, groups=groups,
               model="VoxCPM2-Q8_0", modelRevision=pilot.REVISION, cliSha256=CLI_SHA)
    doc["id"] = pilot.fingerprint(doc)
    return doc


def load_verified(folder):
    """Read only our fixed local challenge outputs. No synthesis, CLI calls or writes."""
    folder = destination(folder)
    doc = json.loads(compare.bounded(folder/"manifest.json", 1024**2))
    require(doc["format"] == FORMAT and doc["synthetic"] is True and doc["reviewStatus"] == "synthetic-unreviewed"
            and pilot.fingerprint({k:v for k,v in doc.items() if k!="id"}) == doc["id"], "試音清單來源或摘要不符")
    settings = options(**doc["options"])
    expected = build(folder, settings, prepare(settings), create=False)
    require(compare.encoded(doc) == compare.encoded(expected), "試音清單與實際原稿或合成記錄不符")
    return expected


def _configure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8")
            except (AttributeError, OSError, ValueError):
                pass


def main(argv=None):
    _configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--out", type=Path, default=compare.ARTIFACTS/"expressive-challenge-01")
    parser.add_argument("--dry-run", action="store_true", help="Verify sources and plan only. No model or audio libraries")
    parser.add_argument("--voice", choices=ANCHORS)
    parser.add_argument("--scene", choices=SCRIPTS, help="Select one line. By default only the three mixed language and name trials run")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--threads", type=int, choices=(3,4), default=3)
    parser.add_argument("--respell", action="store_true", help="Try fixed HK sound-alikes in the welcome or award announcements")
    parser.add_argument("--max-tokens", type=int, default=160)
    parser.add_argument("--timeout", type=int, default=1800)
    args = parser.parse_args(argv)
    try:
        settings = options(args.voice, args.scene, args.seed, args.threads, args.max_tokens, args.timeout, args.respell)
        folder = destination(args.out)
        require(not folder.exists(), "試音目錄已存在，請另選 --out")
        pairs = prepare(settings)
        if args.dry_run:
            for scene,row,_,_,jobs in pairs:
                pilot.emit(dict(status="planned", voiceId=row["voiceId"], scene=scene, spokenText=row["spokenText"],
                                sourceSha256=row["sha256"], retainJapanese=scene=="welcome", jobs=jobs))
            return 0
        for name in compare.THREADS:
            os.environ[name] = "1"
        doc = build(folder, settings, pairs, create=True)
        write_new(folder/"manifest.json", (json.dumps(doc, ensure_ascii=False, indent=2, allow_nan=False)+"\n").encode("utf-8"))
        pilot.emit(dict(status="ok", folder=folder.name, pairs=len(doc["groups"]), id=doc["id"]))
        return 0
    except (KeyError, ValueError, TypeError, OSError, EOFError, wave.Error, ImportError, RuntimeError) as error:
        print(f"expressive challenge: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    _configure_utf8_stdio()
    raise SystemExit(main())
