"""Run the existing synthetic E2E checks serially, without installing or building anything."""

import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import time
from urllib.request import urlopen
import wave


ROOT = Path(__file__).resolve().parents[1]
STANDALONE = ("listening_test", "review_browser")
BASIC = ("stage", "video", "recovery", "concurrency")
QUICK = BASIC + STANDALONE
FULL = QUICK + ("continuity", "resync", "races", "introduce", "shortcuts", "rig", "show", "demo",
                "modes", "consistency", "outage", "latency", "safety", "handoffs", "lipsync",
                "voice", "smoke", "draw", "awards", "soak", "dress")
EXTRA = ("landmarks", "crew", "offline_preview", "pose_browser", "demo_listening_browser", "console_load")
EXTENDED = FULL[:-2] + EXTRA + FULL[-2:]
LOCAL_PAGES = ("whole_preview", "whole_handoff_browser", "room_browser")
LOCAL = ("standing", "motion_path", "whole") + LOCAL_PAGES + ("voice_trim", "tracked_soak")
GPU_LOCAL_CASES = ("motion_path", "voice_trim", "tracked_soak")
LOCAL_SHOW = EXTENDED[:-2] + LOCAL + EXTENDED[-2:]
STANDING_SHA = "3a092b4b485f8da23504931633ad31fa988fa993d8013cfd21f946d4964a9012"
CHANNELS = ("face", "pose", "leftHand", "rightHand", "leftFoot", "rightFoot")
TARGETS = {"face": CHANNELS[:1], "upper": CHANNELS[:4], "full": CHANNELS}
SCENES = ("countdown", "congrats", "bonus_hype")
VOICES = ("female_lively", "male_host")
COMPENSATION_DB = {"female_lively": 4.0, "male_host": 4.5}
ACCENTS = {"countdown": ["number-3", "number-2", "number-1", "reveal"],
           "congrats": ["applause"], "bonus_hype": ["invite"]}
MOTION_SIGNALS = {
    "face": ("blinkL", "blinkR", "yawPos", "yawNeg", "limbs"),
    "upper": ("blinkL", "blinkR", "armL", "armR", "feet", "maskedL"),
    "full": ("blinkL", "blinkR", "yawPos", "yawNeg", "armL", "armR", "stepL", "stepR", "rise"),
}
STUDIO = set(FULL) - set(QUICK) - {"voice", "outage", "consistency"}
VOICE = set(FULL) - set(QUICK) - {"demo", "rig", "shortcuts", "introduce"}
STUDIO.update(("crew", "landmarks", "console_load", "standing", "motion_path", "tracked_soak", "whole", "voice_trim"))
VOICE.update(("crew", "tracked_soak", "voice_trim"))
MIC = {"continuity", "resync", "races", "latency", "dress"}
SECONDS = {"soak": 300, "dress": 1800, "tracked_soak": 300}
# Same six public synthetic samples as test_llvc_blocks.py. Never pick an
# arbitrary WAV by filename or look inside event data for microphone input.
PILOT_SHA = {
    "fad0f3edb0d9388685b899d83cdd4738455afa54f2b8efa360f374f2faef7840",
    "1dbd0a1e65c11d74fc8ef37eca4fafda66df8a7348b32d9c24c726f7a783160a",
    "dde04330f9c6007c40650c978d3f83c0dff865ca2f69a5fb4bc394520985885e",
    "2583296bc44516ee7d491e7ce9fbaa0dc741b4435e2a34b03b98efbcf583285d",
    "a8af95929637ff6a77d8699009fea15d7c6fbde7f2a4f236a21b13442df15131",
    "0659b6e61f4a48a02fb14dbed1f6051164134812a51b6dc5d0b1f0808abfed6c",
}


def arguments(argv, root):
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--case", action="extend", nargs="+", choices=LOCAL_SHOW, help="One or more checks in order")
    group.add_argument("--full", action="store_true", help="All checks including six 300 s modes and 1800 s dress")
    group.add_argument("--extended", action="store_true", help="Full programme plus six optional media and production checks")
    group.add_argument("--local-show", action="store_true", help="Extended plus eight local checks, about two hours")
    parser.add_argument("--voice-preview", type=Path, default=root / "artifacts/onigiri-voice.html")
    parser.add_argument("--pose-clips", type=Path, default=root / "artifacts/pose-capture-admin-01/clips")
    parser.add_argument("--room-page", type=Path, default=root / "artifacts/rehearsal-room-02.html")
    parser.add_argument("--whole-page", type=Path, default=root / "artifacts/onigiri-whole.html")
    parser.add_argument("--handoff-page", type=Path, default=root / "artifacts/whole-handoff-02/review.html")
    parser.add_argument("--standing-sha", help="SHA-256 of a replacement synthetic standing.png")
    preview = parser.add_mutually_exclusive_group()
    preview.add_argument("--dry-run", action="store_true", help="Print commands only. No file or model checks.")
    preview.add_argument("--check-only", action="store_true", help="Check prerequisites without launching cases or writing results.")
    parser.add_argument("--out", type=Path, help="New run directory under artifacts/")
    parser.add_argument("--dist", type=Path, default=root / "artifacts/e2e-static")
    parser.add_argument("--studio", type=Path, default=root.parent / "langcore-live2d-studio")
    parser.add_argument("--voice-python", type=Path, default=root / "artifacts/mc-onnx/Scripts/python.exe")
    parser.add_argument("--mic-wav", type=Path, help="Synthetic mono PCM WAV for continuity, resync, races, latency and dress")
    parser.add_argument("--gpu", choices=("default", "software", "d3d11"), default="default")
    parser.add_argument("--inference", choices=("cpu", "auto"), default="cpu")
    args = parser.parse_args(argv)
    for path in (args.out, args.dist, args.studio, args.voice_python, args.mic_wav,
                 args.voice_preview, args.pose_clips, args.room_page, args.whole_page, args.handoff_page):
        if path and path.drive.startswith("\\\\"):
            parser.error("請使用本機路徑")
    if args.standing_sha is not None and not re.fullmatch("[0-9a-f]{64}", args.standing_sha):
        parser.error("--standing-sha 請填 64 位小寫十六進制 SHA-256")
    cases = LOCAL_SHOW if args.local_show else EXTENDED if args.extended else FULL if args.full else QUICK
    args.cases = list(dict.fromkeys(args.case or cases))
    fresh = datetime.now(timezone.utc).strftime("e2e-%Y%m%d-%H%M%SZ-") + secrets.token_hex(4)
    args.out = (args.out or root / "artifacts" / fresh).absolute()
    return args


def command(root, args, case, mic):
    script = case if case in STANDALONE + EXTRA + LOCAL else "rehearsal"
    if case == "standing":
        script = "landmarks"
    # The legacy entry points do not capture backend evidence, and landmarks
    # hardcodes CPU. Use the same exercises with a telemetry-aware Show runner.
    if args.inference == "auto" and case in ("landmarks", "latency", "soak"):
        script = "tracked_soak"
    cmd = [sys.executable, "-B", "-X", "utf8", "-u", str(root / "e2e" / (script + ".py"))]
    if case in STANDALONE:
        return cmd
    if case in EXTRA + LOCAL:
        cmd.extend(["--out", str(args.out / case / "results")])
        if case == "demo_listening_browser":
            return cmd
        if case == "offline_preview":
            return cmd + ["--page", str(args.voice_preview.absolute())]
        if case in LOCAL_PAGES:
            page = {"room_browser": args.room_page, "whole_preview": args.whole_page,
                    "whole_handoff_browser": args.handoff_page}[case]
            return cmd + ["--page", str(page.absolute())]
        if case == "pose_browser":
            if args.local_show:
                cmd.append("--require-controls")
            return cmd + ["--clips", str(args.pose_clips.absolute())]
        cmd.extend(["--dist", str(args.dist.absolute()), "--studio", str(args.studio.absolute())])
        if case in VOICE:
            cmd.extend(["--voice-python", str(args.voice_python.absolute())])
        if case == "landmarks" and args.inference == "auto":
            cmd.extend(["--suite", case, "--gpu", args.gpu, "--inference", args.inference])
        if case in GPU_LOCAL_CASES:
            cmd.extend(["--gpu", args.gpu, "--inference", args.inference])
        if case == "standing":
            cmd.append("--standing")
        if case == "motion_path":
            cmd.extend(["--rounds", "2"])
        if case == "tracked_soak":
            cmd.extend(["--seconds", str(SECONDS[case])])
        if case in ("standing", "tracked_soak") and args.standing_sha:
            cmd.extend(["--standing-sha", args.standing_sha])
        return cmd
    cmd += ["--suite", case, "--dist", str(args.dist.absolute()), "--out", str(args.out / case),
            "--gpu", args.gpu, "--inference", args.inference]
    if case not in ("stage", "recovery", "concurrency"):
        cmd.append("--normal")
    if case in STUDIO:
        cmd += ["--studio", str(args.studio.absolute())]
    if case in VOICE:
        cmd += ["--voice-python", str(args.voice_python.absolute())]
    if case in MIC:
        cmd += ["--mic-wav", str(mic or "<auto:artifacts/voice-pilot-v1/matched>")]
    if case in SECONDS:
        cmd += ["--seconds", str(SECONDS[case])]
    if case == "safety":
        cmd += ["--samples", "20"]
    return cmd


def mic_sample(root, explicit):
    folder = root / "artifacts/voice-pilot-v1/matched"
    if explicit:
        candidates = [explicit]
    elif folder.is_dir() and folder.resolve() == folder:
        candidates = sorted(folder.glob("*.wav"))
    else:
        return None
    for path in candidates:
        try:
            if not path.is_file() or path.is_symlink() or not 0 < path.stat().st_size <= 16 * 1024 * 1024:
                continue
            if not explicit and hashlib.sha256(path.read_bytes()).hexdigest() not in PILOT_SHA:
                continue
            with wave.open(str(path), "rb") as clip:
                if (clip.getnchannels() == 1 and clip.getsampwidth() == 2 and clip.getnframes() > 0
                        and len(clip.readframes(clip.getnframes())) == 2 * clip.getnframes()):
                    return path.absolute()
        except (OSError, EOFError, wave.Error):
            continue
    return None


def runtime_issues():
    issues = []
    if not shutil.which("node"):
        issues.append("找不到 Node.js")
    if not importlib.util.find_spec("playwright"):
        issues.append("執行此指令的 Python 缺少 Playwright")
    return issues


def programme_output(folder, base, case):
    """Allow only the new results directory of a planned local check."""
    run = folder.parent.parent
    plan = run / "plan.json"
    log = folder.parent / "run.log"
    if (case not in LOCAL_PAGES + ("motion_path",) or folder != run / case / "results"
            or base not in run.parents or folder.resolve() != folder or folder.exists()
            or not log.is_file() or log.is_symlink() or (folder.parent / "status.json").exists()
            or not plan.is_file() or plan.is_symlink() or plan.stat().st_size > 1024 * 1024):
        return False
    try:
        cmd = json.loads(plan.read_bytes())[case]
        return isinstance(cmd, list) and cmd[cmd.index("--out") + 1] == str(folder)
    except (OSError, ValueError, TypeError, KeyError, IndexError):
        return False


def room_issues(assets, page, template):
    """Check the same local template as room_browser without opening any seats."""
    try:
        if template.resolve() != template or page.stat().st_size > 1024*1024:
            raise ValueError("無法核對本機模板或綵排頁")
        html = page.read_text(encoding="utf-8-sig")
        # Run only the fixed renderer in this checkout, independent of the
        # supplied asset directory. Do not open any of the five seats here.
        spec = importlib.util.spec_from_file_location("rehearsal_room", ROOT / "scripts/rehearsal_room.py")
        room = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(room)
        showcase = "run-clip6" if "run-clip6/onigiri-rehearsal.mp4" in html else "showcase-01"
        expected = room.render_html(template.read_text(encoding="utf-8"), {**room.DEFAULTS, "showcase": showcase})
        links = set(re.findall(r'\b(?:href|src|poster)="(?!#)([^"]+)"', expected))
        if (expected != html or len(links) != 21 or "whole-handoff-02/review.html" not in links
                or any(not re.fullmatch(r"[A-Za-z0-9][\w.-]*", part) or part.endswith(".")
                       for link in links for part in link.split("/"))):
            raise ValueError("請按現行模板重建含 21 個本機檔案的綵排室")
        paths = [assets / link for link in sorted(links)]
        return [f"欠缺或無法核對綵排室檔案 {p}" for p in paths
                if p.resolve() != p or not p.is_file() or not p.stat().st_size]
    except (ValueError, OSError) as exc:
        return [f"綵排室 {page} · {exc}"]


def local_issues(root, args, case):
    assets = root / "artifacts"
    files = []
    issues = []
    if case == "motion_path":
        files.extend([root / "e2e/landmarks.py", root / "e2e/motion_path.js"])
    if case in ("standing", "tracked_soak"):
        picture = assets / "detector-fixtures/standing.png"
        try:
            if (picture.resolve() != picture or not picture.is_file() or not 0 < picture.stat().st_size <= 8*1024*1024
                    or hashlib.sha256(picture.read_bytes()).hexdigest() != (args.standing_sha or STANDING_SHA)):
                issues.append("欠缺本機合成人像 standing.png 或 SHA-256 不符")
        except OSError as exc:
            issues.append(f"無法核對 standing.png {exc}")
        if not (shutil.which("ffmpeg") or (assets / "capture-deps/imageio_ffmpeg/__init__.py").is_file()
                or importlib.util.find_spec("imageio_ffmpeg")):
            issues.append("欠缺 FFmpeg 或 imageio-ffmpeg")
    if case == "tracked_soak":
        files.extend(root / "e2e" / name for name in ("landmarks.py", "soak.py", "soak_metrics.py", "soak_gpu.py"))
    if case == "voice_trim":
        files.append(root / "e2e/continuity.py")
    if case in ("tracked_soak", "voice_trim"):
        files.extend(root / "e2e" / name for name in ("soak_metrics.js", "dress.py", "demo.py"))
        # Both tests deliberately accept only an approved public pilot WAV.
        if not mic_sample(root, None):
            issues.append("欠缺 artifacts/voice-pilot-v1/matched/ 內的已核對合成試音")
    if case in LOCAL_PAGES:
        files.append(root / "e2e/local_page.py")
    if case in ("whole_preview", "room_browser"):
        page = (args.whole_page if case == "whole_preview" else args.room_page).absolute()
        if (page.parent != assets or page.resolve() != page or page.suffix != ".html"
                or case == "room_browser" and not re.fullmatch(r"rehearsal-room[\w.-]*\.html", page.name)):
            issues.append("請用 artifacts/ 直下的本機試演頁")
        else:
            files.append(page)
            if case == "room_browser":
                issues.extend(room_issues(assets, page, root / "scripts/rehearsal_room.html"))
    if case == "whole_handoff_browser":
        files.extend([root / "server/scripts/whole_handoff.py", root / "server/scripts/whole_handoff.html"])
        page = args.handoff_page.absolute()
        folder = page.parent
        if (folder.parent != assets or page.resolve() != page or page.name != "review.html"
                or not re.fullmatch(r"whole-handoff-[a-zA-Z0-9_-]+", folder.name)):
            issues.append("請指定 artifacts/whole-handoff-編號/review.html 本機試聽頁")
        else:
            files.append(page)
            metadata = folder / "metrics.json"
            try:
                if metadata.resolve() != metadata or not metadata.is_file() or metadata.stat().st_size > 1024*1024:
                    raise ValueError("欠缺或無法核對 metrics.json")
                report = json.loads(metadata.read_bytes())
                if (not isinstance(report, dict) or report.get("synthetic") is not True
                        or report.get("format") != "whole-handoff-v1" or report.get("source") != "demo-whole-v1"
                        or report.get("compensation") != dict(targetsDb=COMPENSATION_DB, comparisonOnly=True,
                                                              forcedCompressor=True)):
                    raise ValueError("請用包含固定補償對照的合成試聽頁")
            except (OSError, ValueError) as exc:
                issues.append(f"接咪試聽頁 {metadata} · {exc}")
            for voice in VOICES:
                for scene in SCENES:
                    files.append(folder / "stage48" / f"{voice}-{scene}-whole.wav")
                    files.extend(folder / sub / f"{voice}-{scene}-wet-{source}.wav"
                                 for source in VOICES for sub in ("stage48", "wet16"))
    if case == "room_browser":
        files.extend([root / "scripts/rehearsal_room.py", assets / "expressive-compare-01/metrics.json"])
    if case == "whole_preview":
        files.append(root / "e2e/offline_preview.py")
    if case in ("whole", "whole_preview"):
        packs = ["demo-speech-v1", "demo-whole-v1"]
        if case == "whole":
            files.extend([root / "e2e/demo.py", assets / "voice-picks-01.json"])
            packs.append("demo-backup-v1")
        for pack in packs:
            files.append(assets / pack / "manifest.json")
            if not (assets / pack / "audio").is_dir():
                issues.append(f"欠缺示範音庫 {pack}/audio/")
    return issues + [f"欠缺檔案 {file}" for file in files if not file.is_file()]


def prerequisites(root, args, case, mic):
    if case in STANDALONE + LOCAL_PAGES + ("offline_preview", "pose_browser", "demo_listening_browser"):
        files = [root / "e2e" / (case + ".py")]
    else:
        files = [root / "e2e/rehearsal.py", root / "e2e/show-server.cjs",
                 root / "server/node_modules/express/package.json"]
        files.extend(args.dist / f for f in ("index.html", "admin.html", "mc-voice-worklet.js"))
    if args.inference == "auto" and case in ("landmarks", "latency", "soak"):
        files.extend(root / "e2e" / name for name in ("tracked_soak.py", "landmarks.py", "soak.py"))
    if case == "races":
        files.append(root / "e2e/director_races.py")
    if case in ("pose_browser", "offline_preview", "demo_listening_browser"):
        files.append(root / "e2e/local_page.py")
    if case == "console_load":
        files.append(root / "e2e/console_load_server.cjs")
    if case == "demo_listening_browser":
        files.extend([root / "e2e/offline_preview.py", root / "artifacts/demo-speech-v1/demo-listening.html"])
    if case in ("crew", "landmarks", "console_load"):
        files.append(root / "e2e" / (case + ".py"))
    if case in ("standing", "motion_path", "tracked_soak", "whole", "voice_trim"):
        files.extend([root / "e2e/stage_cases.py", root / "e2e" / ("landmarks.py" if case == "standing" else case + ".py")])
    if case == "offline_preview":
        files += [args.voice_preview, args.voice_preview.parent / "demo-speech-v1/manifest.json"]
    if case == "pose_browser":
        if args.local_show:
            files.append(args.pose_clips / "pose-capture.json")
        files += [root / "scripts/pose_panel.py", root / "scripts/pose_panel.html"]
        files += [args.pose_clips / f"{layout}-{motion}.mp4" for layout in ("single","ten","next")
                  for motion in ("listening","look","congrats")]
    if case == "landmarks":
        files += [root / "artifacts/detector-fixtures" / name
                  for name in ("male_full_height_hands.jpg", "portrait.jpg", "pose.jpg")]
    if case == "crew":
        files += [root / "artifacts/demo-backup-v1/manifest.json"]
    if case in STUDIO:
        files.extend(args.studio / f for f in ("config/vite.config.ts", "node_modules/vite/package.json"))
    if case in VOICE:
        files += [args.voice_python, args.dist / "mc-voice-worker.js", root / "server/scripts/live_voice.py",
                  root / "server/scripts/llvc_blocks.py", root / "server/scripts/llvc_state.py",
                  root / "artifacts/llvc/KoeAI-LLVC.llvc.onnx", root / "artifacts/llvc/KoeAI-LLVC-416.llvc.onnx"]
    issues = [f"欠缺檔案 {file}" for file in files if not file.is_file()]
    if case in LOCAL:
        issues.extend(local_issues(root, args, case))
    if case in ("demo", "dress", "crew"):
        source = root / "artifacts/demo-speech-v1"
        if not (source / "manifest.json").is_file() or not (source / "audio").is_dir():
            issues.append("欠缺示範音庫 artifacts/demo-speech-v1/manifest.json 或 audio/")
    if case in MIC and not mic:
        issues.append("找不到可用的公開試音。請以 --mic-wav 指定本機單聲道 16-bit PCM 合成 WAV")
    return issues


def assess_console(data):
    measured = data["metrics"]["consoleLoad"]
    rows = measured["rows"]
    phases = {"poll", "fixed", "switch", "minimized", "panic", "assets"}
    ids = measured["windowsByPage"]
    expected = {(n, phase) for n in (1, 2) for phase in phases}
    if (data["success"] is not True or data.get("errors") or measured["layout"] != "windows"
            or set(ids) != {"stage", "admin", "second"} or len(set(ids.values())) != 3
            or not measured["withStudio"] or len(rows) != len(expected)
            or {(r["consoles"], r["phase"]) for r in rows} != expected):
        return "failed", ["未完成單、雙控台獨立視窗測試"]
    notes = list(measured["review"])
    for r in rows:
        phase, io = r["phase"], r["io"]
        if phase in ("panic", "assets") and io["syncAudioReads"] < (6 if phase == "panic" else 2):
            return "failed", ["未能觀察到單句讀取"]
        if phase == "switch" and (r.get("focusAttempts") != 12 or r.get("focusVerified") != 12
                                  or r.get("unconfirmed") != []):
            if not any(str(note).startswith(f'{r["consoles"]}/switch confirmed ') for note in notes):
                notes.append(f'{r["consoles"]}/switch · 未逐次確認 12 次投影與控台焦點')
        if phase == "panic":
            timing = r["panicMs"]["observed"]
            if timing["n"] != 6:
                return "failed", ["缺少急停取樣"]
            if timing["max"] > 200:
                notes.append(f'{r["consoles"]} 控台 · 急停超過 200 ms')
        if phase == "assets" and (not r["assetChecks"]["restored"] or r["assetChecks"]["completed"] != 1):
            return "failed", ["備播音檔未正確恢復"]
        if phase == "minimized":
            states = r["consoleBounds"]
            if len(states) != r["consoles"] or set(states.values()) != {"minimized"}:
                return "failed", ["未核對後台縮細狀態"]
        if io["fullEdgeSetInWindow"] or io["otherSyncAudioReads"]:
            notes.append(f'{r["consoles"]}/{phase} · 檢查同步讀取')
    return ("review", notes) if notes else ("passed", [])


def assess_extra(case, folder):
    if case == "console_load":
        return assess_console(json.loads((folder / "summary.json").read_text(encoding="utf-8")))
    if case in ("pose_browser", "offline_preview", "demo_listening_browser"):
        data = json.loads((folder / "result.json").read_text(encoding="utf-8"))
        if case == "demo_listening_browser":
            ok = (data["testOnly"] is True and data["decoded"] == 18 and data["single"] == 14
                  and data["pairs"] == 2 and data["tailRepeat"] and data["hiddenBeforeReveal"]
                  and data["external"] == data["pageErrors"] == 0)
        elif case == "pose_browser":
            ok = data["testOnly"] is True and data["decoded"] == 9 and data["reload"] and data["sameExport"]
        else:
            ok = (data["matrix"] == {"count":420,"unique":420,"requests":0}
                  and data["playback"]["started"] == 8 and not data["playback"]["overlap"]
                  and data["playback"]["draws"] > 10 and data["external"] == data["pageErrors"] == 0)
        return ("passed", []) if ok else ("failed", ["離線頁面回歸未完成"])
    if case == "landmarks":
        required = {"face": ("face",), "upper": ("pose","leftHand","rightHand"),
                    "full": ("pose","leftFoot","rightFoot")}
        for mode, fields in required.items():
            data = json.loads((folder / mode / "summary.json").read_text(encoding="utf-8"))
            d = data["metrics"]["detector"]
            if (data["success"] is not True or data.get("errors") or d["mode"] != mode or
                    not d["rearmed"] or d["together"] < 3 or d["workerCompletions"] < 1 or
                    any(d["regions"][field] < 3 for field in fields)):
                return "failed", [mode + " 未確認完整偵測及手動重連"]
        return "passed", []
    data = json.loads((folder / "summary.json").read_text(encoding="utf-8"))
    sessions = data["metrics"]["crew"]
    modes = {"face","upper","full","live","manual","auto","audio","video","human"}
    if (data["success"] is not True or data.get("errors") or len(sessions) != 2 or
            {(s["consoles"],s["voice"]) for s in sessions} != {(1,"female_lively"),(2,"male_host")} or
            any({r["mode"] for r in s["switches"]} != modes or (s["reads"],s["backup"],s["panic"]) != (2,2,1)
                for s in sessions)):
        return "failed", ["單人或雙人操作有缺項"]
    return "passed", []


def local_measurement(folder, key):
    data = json.loads((folder / "summary.json").read_bytes())
    if data["success"] is not True or data["errors"]:
        raise ValueError(f"{folder.name} 未完成 {key} 量度")
    return data["metrics"][key]


def regions_ok(report, fields):
    return (tuple(report["required"]) == fields and 3 <= report["together"] <= report["ticks"]
            and all(report["together"] <= report["regions"][k] <= report["ticks"]
                    if k in fields else report["regions"][k] == 0 for k in CHANNELS))


def assess_standing(folder):
    for mode, fields in TARGETS.items():
        d = local_measurement(folder / mode, "detector")
        face = d["facePass"]
        if (d["mode"] != mode or d["source"] != "standing" or not regions_ok(d, fields)
                or not d["rearmed"] or not d["calibrated"] or d["workerCompletions"] < 3
                or face["detected"] < 1 or mode == "full" and min(face["guidedDetections"], face["steadyDetections"]) < 3):
            return "failed", [mode + " 合成人像偵測、校正或手動重連未完成"]
        # Verify the actual sequence, including detection while still latched.
        latch = "face" if mode == "face" else "pose"
        step = 0
        for row in json.loads((folder / mode / "channels.json").read_bytes()):
            if row["mode"] != mode:
                continue
            fresh = all(row[k] for k in fields) and not row["rearm"]
            locked = latch in row["rearm"]
            if (fresh, locked and not row[latch], locked and row[latch], fresh)[step]:
                step += 1
                if step == 4:
                    break
        if step != 4:
            return "failed", [mode + " 欠缺失聯、重現仍鎖定及手動重連的訊號紀錄"]
    return "passed", []


def assess_motion(folder):
    motion = local_measurement(folder, "motion")
    trace = folder / "motion-trace.json"
    pulses = motion["pulses"]
    expected = {(mode, signal, n) for mode, signals in MOTION_SIGNALS.items()
                for signal in signals for n in (1, 2)}
    if (motion["errors"] or motion["missed"] != 0 or motion["expected"] != 34
            or motion["targetMs"] != 200 or motion["meetsTarget"] is not True
            or not trace.is_file() or trace.is_symlink() or not trace.stat().st_size
            or len(pulses) != len(expected) or len({r["id"] for r in pulses}) != len(expected)
            or {(r["mode"], r["signal"], r["round"]) for r in pulses} != expected
            or any(r["draws"] < 5 for r in pulses)):
        return "failed", ["未完成兩輪三模式動作、遮擋及 WebGL 回應檢查"]

    shoulders = motion.get("shoulderSteps", [])
    if ([s["side"] for s in shoulders] != ["L", "R"]
            or len({s["id"] for s in shoulders}) != 2
            or any(s["visible"] < 2 or not .10 <= s["peak"] <= .35 for s in shoulders)):
        return "failed", ["上半身提肩時未確認左右腳的獨立短動作"]

    # Six negative controls must not count as successful movements.
    guards = {"limbs", "feet", "maskedL"}
    actions = [r for r in pulses if r["signal"] not in guards]
    if any("signalMs" in r for r in pulses if r["signal"] in guards):
        return "failed", ["動作限制測試出現非預期動作"]

    def matches(stats, values):
        times = sorted(values)
        n = len(times)
        return (times[0] >= 0 and stats["count"] == n and stats["p50"] == times[(n-1)//2]
                and stats["p95"] == times[(95*n-1)//100] and stats["max"] == times[-1])

    if (motion["times"]["signalMs"]["p95"] > 200
            or not all(matches(motion["times"][k], [r[k] for r in actions])
                       for k in ("signalMs", "frameMs", "modelMs", "replyMs"))
            or not all(matches(motion["byMode"][m], [r["signalMs"] for r in actions if r["mode"] == m])
                       for m in MOTION_SIGNALS)):
        return "failed", ["動作時間分佈不符或輸入至 WebGL 回應 P95 超過 200 ms"]
    return "passed", []


def assess_trim(folder):
    data = local_measurement(folder, "voiceTrim")
    female, male = VOICES
    applied = [(r["voice"], r["db"], r["console"], r["stored"][female], r["stored"][male])
               for r in data["applied"]]
    if (data["synthetic"] is not True or data["sourceSha256"] not in PILOT_SHA
            or applied != [(female, 4, 1, 4, 0), (male, 4.5, 2, 4, 4.5), (female, 0, 1, 0, 4.5),
                           (female, 4, 1, 4, 4.5), (female, 4, 2, 4, 0), (female, 4, 1, 4, 0)]
            or data["rejected"] != ["stale", "invalid -6.5", "invalid 6.5", "invalid 0.25",
                                    "while-live", "previous role", "previous projection"]
            or data["resets"] != ["input", "output", "reload"]):
        return "failed", ["未完成雙台音量套用、拒絕及歸零驗證"]

    streams = data["streams"]
    expected = [(female, 0, "return"), (female, 4, "return"), (male, 4.5, "panic"), (female, 0, "return")]
    if ([(r["voice"], r["trimDb"], r["stop"]) for r in streams] != expected
            or len({r["sessionId"] for r in streams}) != 4):
        return "failed", ["四次接咪的聲線、音量、停止操作或工作階段不符"]
    notes = list(data["review"])
    previous = -1
    for i, row in enumerate(streams, 1):
        sid, graph = row["sessionId"], row["graph"]
        worker, worklet = graph["telemetry"], graph["worklet"]
        label = f'第 {i} 次接咪 · {row["voice"]} {row["trimDb"]:g} dB'
        if (type(sid) is not int or sid <= 0 or row["rate"] != 48000 or row["blockSize"] != 416
                or not (row["samples"] >= 8 and row["peak"] > .002 and previous < row["first"]
                        and row["last"] - row["first"] >= .15)
                or graph["peak"] != 1 or graph["inputs"] != 1 or len(graph["playout"]) != 1
                or not worker or graph["workerSamples"] != len(worker)
                or any(r["sessionId"] != sid for r in worker + worklet)
                or len(worklet) < 2 or worklet[0]["reason"] != "started" or worklet[-1]["reason"] != "final"
                or any(r["reason"] != "gap" for r in worklet[1:-1])
                or any(r["sampleRate"] != row["rate"] or r["final"] is not (r["reason"] == "final")
                       for r in worklet)
                or worklet[0]["clockFrame"] >= worklet[-1]["clockFrame"]):
            return "failed", [label + " · 變聲處理、單一輸出或首尾紀錄不符"]
        previous = row["last"]
        playout = graph["playout"][0]
        # Recheck raw observations even if the producer omitted its review flag.
        if (graph.get("review") or len(worklet) > 2 or playout["status"] not in ("ok", "unsupported")
                or playout.get("fallbackEvents") or playout.get("fallbackMs")
                or any(graph.get(k) != 0 for k in ("maxReportedGlitches", "maxGapMs", "queueDrops",
                                                     "startupLateMs", "totalGapMs"))
                or any(r.get(k) != 0 for r in worker + worklet for k in ("glitches", "maxGapMs", "queueDrops"))
                or any(r.get(k) != 0 for r in worklet for k in ("startupLateMs", "totalGapMs", "gapCount"))):
            notes.append(label + " · 變聲緩衝或輸出回報需覆核")
    return ("review" if notes else "passed"), notes


def assess_tracked(folder, standing_sha):
    data = json.loads((folder / "tracked.json").read_bytes())
    seconds = SECONDS["tracked_soak"]
    if (data["synthetic"] is not True or data["fixture"] != standing_sha or data["role"] not in VOICES
            or set(data["runs"]) != set(TARGETS)):
        return "failed", ["未完成三模式合成人像長測"]
    notes = []
    for mode, fields in TARGETS.items():
        row = data["runs"][mode]
        if (row != local_measurement(folder / mode, "tracked") or row["status"] not in ("ok", "review")
                or row["errors"] or row["mode"] != mode or row["seconds"] != seconds or row["elapsed"] < seconds
                or row["pageTurns"] < 1 or row["raw"] != f"soak-{mode}.jsonl"):
            return "failed", [f"{mode} 未完成 {seconds} 秒追蹤、翻頁及量度"]
        with (folder / mode / row["raw"]).open(encoding="utf-8") as raw:
            header = json.loads(next(raw, ""))
            samples = [r["t"] for r in map(json.loads, raw) if "t" in r and "stage" in r and "rig" in r]
        if (header["run"] != mode or header["seconds"] != seconds or not samples
                or samples[0] != 0 or samples[-1] != row["elapsed"]):
            return "failed", [mode + " 欠缺完整投影及角色取樣"]
        v, audio, stream = row["visibility"], row["audio"], row["stream"]
        if (not regions_ok(v, fields) or v["ticks"] < 8 or v["togetherPct"] != round(100*v["together"]/v["ticks"], 2)
                or stream["workerSamples"] < 1 or stream["peak"] != 1 or audio["maxInputs"] != 1
                or not (audio["started"] == audio["ended"] == audio["connections"] == 1)
                or any(row[s]["n"] < 1 or row[s]["fps"] <= 0 for s in ("stage", "rig"))):
            return "failed", [mode + " 欠缺追蹤、畫面或單一變聲輸出量度"]
        flags = list(row["review"])
        if not flags:
            if v["rearm"] or v["maxSpacingMs"] > 1000 or v["togetherPct"] < 95:
                flags.append("追蹤曾中斷或部位同時有效率偏低")
            if row["glitches"] or row["queueDrops"] or row["maxGapMs"] or stream.get("review"):
                flags.append("變聲緩衝需覆核")
            for side in ("stage", "rig"):
                stats = row[side]
                if stats["fps"] < 59.5 or stats["p95"] > 20 or stats["over100ms"]:
                    flags.append(side + " 畫面流暢度需覆核")
        if row["status"] == "review" or flags:
            notes.append(mode + " · " + ", ".join(flags or ["需覆核"]))
    return ("review" if notes else "passed"), notes


def assess_whole(folder):
    data = local_measurement(folder, "whole")
    rows = data["played"]
    scenes = {f"{v}-{s}": (v, "soundboard_" + s) for v in VOICES for s in SCENES}
    expected = set(scenes) | {"other-role", "name", "backup"}
    if (data["unchanged"] != 1574 or not re.fullmatch("[a-f0-9]{64}", data["comparisonId"])
            or len(rows) != 9 or {r["case"] for r in rows} != expected or len({r["sha256"] for r in rows}) != 9):
        return "failed", ["未確定六段全句及三段對照"]
    for r in rows:
        label = r["case"]
        backup = label == "backup"
        if (r["library"] != ("edge-demo-backup-v1" if backup else "roles-demo-whole-v1")
                or label in scenes and (r["voice"], r["key"]) != scenes[label]
                or label == "name" and not r["key"].startswith("award_winner_")
                or label in ("other-role", "backup") and r["key"] != "soundboard_countdown"
                or not re.fullmatch("[a-f0-9]{64}", r["sha256"]) or r["audible"] < 5 or r["peak"] <= .005
                or r["durationMs"] <= 0 or r["end"] - r["start"] < r["durationMs"] - 100):
            return "failed", [label + " 未確認投影音檔及播放"]
        if not backup:
            actor = r["actor"]
            if actor["ended"] != "ended" or actor["open"] < 2 or not actor["closed"]:
                return "failed", [label + " 角色未完成口型"]
        if label in scenes:
            accents = r.get("accents", [])
            expected = ACCENTS[r["key"].removeprefix("soundboard_")]
            if ([a["label"] for a in accents] != expected or r["actor"]["keys"] < 10
                    or any(not (0 <= a["voice"] <= r["durationMs"] and 0 <= a["visual"] <= r["durationMs"]
                                and -100 <= a["deltaMs"] <= 150 and a["visual"] - a["voice"] == a["deltaMs"])
                           for a in accents)):
                return "failed", [label + " 重音動作缺漏或時間不符"]
        elif r.get("accents"):
            return "failed", [label + " 對照段出現額外重音"]
    return "passed", []


def assess_page(case, folder):
    data = json.loads((folder / "result.json").read_bytes())
    if case == "whole_handoff_browser":
        ok = (all(data[k] is True for k in ("testOnly", "synthetic", "offline", "silentSink",
                                            "stageCompressor", "matchedGain"))
              and data["widths"] == [1440, 960, 390] and data["pageSource"] == "demo-whole-v1"
              and all(re.fullmatch("[a-f0-9]{64}", data[k]) for k in ("pageSha256", "manifestSha256"))
              and data["distinctPlayed"] == 18 and data["completed"] == 46 and data["verifiedFiles"] == 30
              and data["interruptedSequences"] == 4 and data["compensatedCompleted"] == 10
              and data["compensationDb"] == COMPENSATION_DB)
    elif case == "room_browser":
        ok = (data["testOnly"] is True and data["offline"] is True and data["links"] == 21
              and len(data["videoSize"]) == 2 and min(data["videoSize"]) > 0 and data["videoPause"]
              and data["widths"] == [1440, 960, 390] and re.fullmatch("[a-f0-9]{64}", data["comparisonId"])
              and data["groups"] == 6 and 18 <= data["recordings"] <= 36 and data["cancelled"] == 1
              and data["notesChecked"] and data["freshOnReopen"])
    else:
        controls, rows = data["controls"], data["completed"]
        ordered = [f"{s}/{v}/lively/excited/{letter}" for v in VOICES for s in SCENES for letter in "AB"]
        ok = ([r["key"] for r in rows] == ordered and len({r["sha256"] for r in rows}) == 12
              and all(re.fullmatch("[a-f0-9]{64}", r["sha256"]) and r["ended"] and r["audible"]
                      and r["frames"] > 5 and r["open"] > 1 and r["travel"] > 1 for r in rows)
              and controls["started"] == controls["requests"] == 18 and controls["ended"] == 13
              and controls["gapStops"] == 1 and controls["draws"] > 10 and controls["closed"] > .9
              and not any(controls[k] for k in ("overlap", "blocked", "devices", "running"))
              and data["unexpectedRequests"] == 0)
    return ("passed", []) if ok else ("failed", [case + " 離線播放或操作驗證未完成"])


CAMERA_CASES = ("tracked_soak", "soak", "landmarks")
MODE_DETECTORS = {"face": {"face"}, "upper": {"face", "hand", "pose"}, "full": {"face", "hand", "pose"}}
LLVC_CASES = ("voice_trim", "latency", "soak", "tracked_soak")


def detector_history(rows):
    """A final GPU sample must never erase an earlier CPU or synthetic observation."""
    delegates = {}
    fallback = synthetic = False
    for row in rows:
        synthetic |= (row.get("synthetic") is True or row.get("syntheticDelegates") is True
                      or row.get("delegateSource") == "synthetic")
        fallback |= row.get("fallbackObserved") is True
        current = row.get("delegates")
        if isinstance(current, dict):
            for detector, value in current.items():
                if value is None:
                    continue  # An inactive detector carries no new observation.
                fallback |= str(value).upper() == "CPU"
                synthetic |= str(value).lower() == "synthetic"
                delegates[detector] = value
    return dict(delegates=delegates or None, fallbackObserved=fallback, syntheticDelegates=synthetic)


def inspect_backend(show, case, rows=()):
    embed = show.stage.evaluate("() => document.querySelector('#avatarIframe')?.src || ''")
    gl = show.rig().evaluate("""() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      const ext = gl?.getExtension('WEBGL_debug_renderer_info');
      return {webgl2: !!gl, webglRenderer: ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
              webglVendor: ext && gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)};
    }""")
    backend = dict(requestedGpu=show.args.gpu, requestedInference=show.args.inference,
                   embedUrl=embed, cpuOverrideInUrl="inference=cpu" in embed if embed else None, **gl)
    backend.update(detector_history(rows))
    if case in LLVC_CASES:
        try:
            with urlopen(f"http://127.0.0.1:{show.vc_port}/health", timeout=4) as resp:
                data = json.load(resp)
            backend["voice"] = {key: data.get(key) for key in (
                "engine", "provider", "protocol", "blockSize", "blockMs", "sampleRate", "reference",
                "referenceGraphSha256")}
            for key in ("expectedVoiceProvider", "voiceProvider"):
                if key in data:
                    backend[key] = data[key]
        except (OSError, ValueError):
            backend["voice"] = None
    return backend


def backend_gpu_issues(backend, inference, gpu, case="tracked_soak", mode=None):
    if not isinstance(backend, dict):
        return ["GPU 驗證欠缺後端與渲染器回報"] if inference == "auto" else []
    issues = []
    voice = backend.get("voice") if isinstance(backend.get("voice"), dict) else {}
    requested_cuda = any(source.get(key) == "CUDAExecutionProvider"
                         for source in (backend, voice) for key in ("expectedVoiceProvider", "voiceProvider"))
    provider = voice.get("provider")
    engine = str(voice.get("engine", "")).upper()
    if engine in ("MEANVC2", "RVC"):
        if provider == "CUDAExecutionProvider":
            voice["qualification"] = "gpu-cuda-vc"
        else:
            voice["qualification"] = "gpu-provider-mismatch"
            issues.append("Expected CUDAExecutionProvider for GPU voice engine, received " + str(provider))
    elif requested_cuda and provider != "CUDAExecutionProvider":
        voice["qualification"] = "gpu-provider-mismatch"
        backend["voice"] = voice
        issues.append("Expected CUDAExecutionProvider for voice, received " + str(provider))
    elif case in LLVC_CASES:
        # The legacy LLVC health endpoint identifies its engine but omits provider.
        if engine != "LLVC":
            if inference == "auto" or requested_cuda:
                issues.append("Missing or unexpected voice engine")
        elif provider in (None, "CPUExecutionProvider"):
            voice["qualification"] = "historical-cpu-llvc"
        elif provider != "CUDAExecutionProvider" and inference == "auto":
            issues.append("Missing or unexpected voice provider")
    if case == "motion_path":
        backend["detectorQualification"] = "synthetic-not-real-gpu"
    if inference != "auto":
        return issues
    if backend.get("cpuOverrideInUrl") is not False:
        issues.append("GPU 驗證出現或未確認 inference=cpu 網址覆寫")
    renderer = backend.get("webglRenderer")
    if (gpu == "software" or backend.get("webgl2") is False
            or (case == "motion_path" and backend.get("webgl2") is not True) or not isinstance(renderer, str)
            or not renderer.strip() or re.search("swiftshader|llvmpipe|software|basic render", renderer, re.I)):
        issues.append(f"GPU 驗證欠缺硬件 WebGL2 渲染器 ({renderer})")
    if case in CAMERA_CASES:
        history = detector_history([backend])
        active = history["delegates"] or {}
        required = MODE_DETECTORS.get(mode or backend.get("mode"), set())
        if history["syntheticDelegates"]:
            issues.append("Synthetic detectors cannot qualify MediaPipe GPU inference")
        if not active or not required.issubset(active) or any(v != "GPU" for v in active.values()):
            issues.append("Missing or non-GPU MediaPipe delegates")
        if history["fallbackObserved"]:
            issues.append("MediaPipe CPU fallback observed")
    return issues


def case_backends(case, folder, inference):
    """Yield the backend for each camera mode, or the single case backend."""
    results = folder / "results"
    if case == "tracked_soak":
        report = json.loads((results / "tracked.json").read_bytes())
        for mode, row in report["runs"].items():
            yield mode, row.get("backend")
    elif case == "landmarks":
        for mode in TARGETS:
            metrics = json.loads((results / mode / "summary.json").read_bytes())["metrics"]
            yield mode, metrics.get("detector", {}).get("backend", metrics.get("backend"))
    elif case in LLVC_CASES or case == "motion_path":
        location = results if case in LOCAL else folder
        report = json.loads((location / "summary.json").read_bytes())
        metrics = report["metrics"]
        key = {"motion_path": "motion", "voice_trim": "voiceTrim"}.get(case, case)
        # A failed exercise may have captured the backend before it produced
        # its normal per-case or per-mode measurements.
        measurement = metrics.get(key, {})
        for mode in TARGETS if case == "soak" else (case,):
            row = measurement.get(mode, {}) if case == "soak" else measurement
            backend = row.get("backend", measurement.get("backend", metrics.get("backend")))
            if backend is None and inference == "cpu" and case in ("latency", "soak"):
                # Legacy CPU-only exercises predate provider telemetry.
                backend = {"voice": {"engine": "LLVC", "provider": None}}
            for source in (report, metrics, measurement, row):
                for field in ("expectedVoiceProvider", "voiceProvider"):
                    if source.get(field) == "CUDAExecutionProvider":
                        backend = {**(backend or {}), field: source[field]}
            yield mode, backend


def qualify_backends(case, folder, inference, gpu, evidence):
    issues = []
    for mode, backend in case_backends(case, folder, inference):
        issues.extend(f"{mode} · {msg}" for msg in backend_gpu_issues(backend, inference, gpu, case, mode))
        if evidence is not None:
            if mode == case:
                evidence["backend"] = backend
            else:
                evidence.setdefault("backends", {})[mode] = backend
    return issues


def assess(case, folder, standing_sha=STANDING_SHA, inference="cpu", gpu="default", evidence=None):
    status, notes = assess_measurements(case, folder, standing_sha)
    if status == "failed":
        return status, notes
    issues = qualify_backends(case, folder, inference, gpu, evidence)
    return ("failed", notes + issues) if issues else (status, notes)


def assess_measurements(case, folder, standing_sha):
    if case == "standing":
        return assess_standing(folder / "results")
    if case == "motion_path":
        return assess_motion(folder / "results")
    if case == "voice_trim":
        return assess_trim(folder / "results")
    if case == "tracked_soak":
        return assess_tracked(folder / "results", standing_sha)
    if case == "whole":
        return assess_whole(folder / "results")
    if case in LOCAL_PAGES:
        return assess_page(case, folder / "results")
    if case in EXTRA:
        return assess_extra(case, folder / "results")
    if case in STANDALONE:
        return "passed", []
    with (folder / "summary.json").open(encoding="utf-8") as src:
        summary = json.load(src)
    if summary["success"] is not True or summary.get("errors"):
        return "failed", ["summary.json 未通過"]
    metrics = summary.get("metrics", {})
    if case == "latency":
        groups = {v: metrics[case]["voices"][v] for v in ("female_lively", "male_host")}
    elif case == "soak":
        groups = {v: metrics[case][v] for v in ("face", "upper", "full", "live", "manual", "auto")}
    elif case == "lipsync":
        groups = {case: metrics[case]}
    elif case == "dress":
        dress = metrics.get(case) if isinstance(metrics, dict) else None
        if not isinstance(dress, dict):
            dress = {}
        elapsed = dress.get("elapsedSeconds")
        milestones = dress.get("milestones")
        rounds = dress.get("rounds")
        loops = dress.get("loops")
        has_rounds = isinstance(rounds, list) and bool(rounds)
        legacy_loops = ("rounds" not in dress and isinstance(loops, int)
                        and not isinstance(loops, bool) and loops > 0)
        if (dress.get("status") not in ("passed", "review") or dress.get("full30Minutes") is not True
                or dress.get("errors") or type(elapsed) not in (int, float) or not 0 < elapsed < float("inf")
                or not (has_rounds or legacy_loops)
                or not isinstance(milestones, list) or not milestones
                or not all(isinstance(entry, dict) and isinstance(entry.get("scene"), str)
                           and entry["scene"].strip() and isinstance(entry.get("graph"), dict)
                           and isinstance(entry.get("output"), list) for entry in milestones)):
            return "failed", ["未完成 30 分鐘綵排"]
        notes = list(dress.get("review", []))
        if not notes:
            for entry in milestones:
                graph = entry["graph"]
                if graph.get("review") or ("live" in entry["output"] and (
                        graph.get("maxReportedGlitches") != 0 or graph.get("queueDrops") != 0 or
                        graph.get("maxGapMs") != 0 or graph.get("startupLateMs") or graph.get("totalGapMs"))):
                    notes.append(f"{entry['scene']} ({entry.get('elapsed', '?')}s) · 變聲緩衝回報需覆核")
        if dress["status"] == "review" or notes:
            return "review", notes or ["綵排需覆核"]
        return "passed", []
    else:
        return "passed", []
    notes = []
    for label, row in groups.items():
        if row["status"] not in ("ok", "review") or row.get("errors"):
            return "failed", [f"{label} 量度失敗"]
        if row["status"] == "review" or row.get("review"):
            notes.append(label + " · " + ", ".join(row.get("review") or ["需覆核"]))
    return ("review" if notes else "passed"), notes


def write_new(path, data):
    with path.open("x", encoding="utf-8") as stream:
        json.dump(data, stream, ensure_ascii=False, indent=2)
        stream.write("\n")


def run_case(case, folder, cmd, issues, root, runner, standing_sha=STANDING_SHA, inference="cpu", gpu="default"):
    folder.mkdir()
    start = time.monotonic()
    code = None
    status, notes = "blocked", issues
    evidence = {}
    with (folder / "run.log").open("x", encoding="utf-8") as log:
        if not issues:
            env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONOPTIMIZE="0",
                       PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="1", npm_config_offline="true",
                       NO_PROXY="127.0.0.1,localhost,::1", no_proxy="127.0.0.1,localhost,::1")
            try:
                code = runner(cmd, cwd=root, env=env, stdout=log, stderr=subprocess.STDOUT,
                              stdin=subprocess.DEVNULL, check=False).returncode
                if code in (130, -2, 3221225786, -1073741510):
                    status, notes = "interrupted", ["已中斷"]
                elif code and not (code == 3 and case in LOCAL):
                    status, notes = "failed", [f"子程序結束碼 {code}，請查閱 run.log"]
                    # A child can fail its own GPU assertions after recording
                    # telemetry. Keep that evidence in the programme summary.
                    try:
                        notes += qualify_backends(case, folder, inference, gpu, evidence)
                    except (OSError, ValueError, TypeError, KeyError, AttributeError):
                        pass
                else:
                    status, notes = assess(case, folder, standing_sha, inference=inference, gpu=gpu, evidence=evidence)
                    if code == 3 and status == "passed":
                        status, notes = "review", ["子程序要求覆核，請查閱 run.log"]
            except KeyboardInterrupt:
                status, notes = "interrupted", ["已中斷"]
            except (OSError, ValueError, TypeError, KeyError, AttributeError, IndexError) as error:
                status, notes = "failed", [f"{type(error).__name__} {error}"]
        for note in notes:
            print(note, file=log)
    result = dict(case=case, status=status, returnCode=code, seconds=round(time.monotonic()-start, 2),
                  notes=notes, log=f"{case}/run.log", **evidence)
    write_new(folder / "status.json", result)
    return result


def check_only(root, args, mic, common):
    """List every missing input once, grouped by all affected cases."""
    blocked = []
    requirements = {}
    if args.out.exists():
        common = [*common, "測試輸出目錄已存在，請另選新目錄"]
    for case in args.cases:
        try:
            issues = [*common, *prerequisites(root, args, case, mic)]
        except (OSError, ValueError) as exc:
            issues = [*common, f"無法核對測試材料 {exc}"]
        if issues:
            blocked.append(case)
            for message in dict.fromkeys(issues):
                requirements.setdefault(message, []).append(case)
    print(json.dumps(dict(checkOnly=True, ready=not blocked, cases=args.cases, blocked=blocked,
                          missing=[dict(issue=k, cases=v) for k, v in requirements.items()]),
                     ensure_ascii=False, indent=2))
    return 1 if blocked else 0


def main(argv=None, *, root=ROOT, runner=subprocess.run, check_runtime=runtime_issues):
    args = arguments(argv, root)
    mic = args.mic_wav.absolute() if args.mic_wav else None
    if not args.dry_run and MIC.intersection(args.cases):
        mic = mic_sample(root, mic)
    selected = args.mic_wav.absolute() if args.mic_wav else mic
    plan = {case: command(root, args, case, selected) for case in args.cases}
    if args.dry_run:
        print(json.dumps(dict(dryRun=True, out=str(args.out), gpu=args.gpu, inference=args.inference, commands=plan),
                         ensure_ascii=False, indent=2))
        return 0
    if args.out.resolve() != args.out or root / "artifacts" not in args.out.parents:
        print("--out 請選用專案 artifacts/ 之下的全新目錄", file=sys.stderr)
        return 2
    if args.check_only:
        return check_only(root, args, mic, check_runtime())
    try:
        args.out.mkdir(parents=True, exist_ok=False)
    except OSError as exc:
        print(f"無法建立全新測試目錄 {exc}", file=sys.stderr)
        return 2
    print(args.out, flush=True)
    write_new(args.out / "plan.json", plan)
    common = check_runtime()
    results = []
    for case, cmd in plan.items():
        print(f"[{len(results)+1}/{len(plan)}] {case}", flush=True)
        issues = common + prerequisites(root, args, case, mic)
        row = run_case(case, args.out / case, cmd, issues, root, runner, args.standing_sha or STANDING_SHA,
                       inference=args.inference, gpu=args.gpu)
        results.append(row)
        print(f"{row['status']} {row['seconds']}s", *row["notes"], sep="\n", flush=True)
        if row["status"] == "interrupted":
            break
    states = {r["status"] for r in results}
    code = (130 if "interrupted" in states else 1 if states & {"failed", "blocked"}
            else 3 if "review" in states else 0)
    report = dict(exitCode=code, gpu=args.gpu, inference=args.inference, cases=results,
                  notRun=args.cases[len(results):])
    write_new(args.out / "programme.json", report)
    print(args.out / "programme.json", flush=True)
    return code


if __name__ == "__main__":
    sys.exit(main())
