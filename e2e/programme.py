"""Run the existing synthetic E2E checks serially, without installing or building anything."""

import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import time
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
STUDIO = set(FULL) - set(QUICK) - {"voice", "outage", "consistency"}
VOICE = set(FULL) - set(QUICK) - {"demo", "rig", "shortcuts", "introduce"}
STUDIO.update(("crew", "landmarks", "console_load"))
VOICE.add("crew")
MIC = {"continuity", "resync", "races", "latency", "dress"}
SECONDS = {"soak": 300, "dress": 1800}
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
    group.add_argument("--case", action="extend", nargs="+", choices=EXTENDED, help="One or more checks in order")
    group.add_argument("--full", action="store_true", help="All checks including six 300 s modes and 1800 s dress")
    group.add_argument("--extended", action="store_true", help="Full programme plus six optional media and production checks")
    parser.add_argument("--voice-preview", type=Path, default=root / "artifacts/onigiri-voice.html")
    parser.add_argument("--pose-clips", type=Path, default=root / "artifacts/pose-capture-01/clips")
    parser.add_argument("--dry-run", action="store_true", help="Print commands only. No file or model checks.")
    parser.add_argument("--out", type=Path, help="New run directory under artifacts/")
    parser.add_argument("--dist", type=Path, default=root / "artifacts/e2e-static")
    parser.add_argument("--studio", type=Path, default=root.parent / "langcore-live2d-studio")
    parser.add_argument("--voice-python", type=Path, default=root / "artifacts/mc-onnx/Scripts/python.exe")
    parser.add_argument("--mic-wav", type=Path, help="Synthetic mono PCM WAV for continuity, resync, races, latency and dress")
    parser.add_argument("--gpu", choices=("default", "software", "d3d11"), default="default")
    parser.add_argument("--inference", choices=("cpu", "auto"), default="cpu")
    args = parser.parse_args(argv)
    for path in (args.out, args.dist, args.studio, args.voice_python, args.mic_wav,
                 args.voice_preview, args.pose_clips):
        if path and path.drive.startswith("\\\\"):
            parser.error("請使用本機路徑")
    args.cases = list(dict.fromkeys(args.case or (EXTENDED if args.extended else FULL if args.full else QUICK)))
    fresh = datetime.now(timezone.utc).strftime("e2e-%Y%m%d-%H%M%SZ-") + secrets.token_hex(4)
    args.out = (args.out or root / "artifacts" / fresh).absolute()
    return args


def command(root, args, case, mic):
    script = case if case in STANDALONE + EXTRA else "rehearsal"
    cmd = [sys.executable, "-B", "-X", "utf8", "-u", str(root / "e2e" / (script + ".py"))]
    if case in STANDALONE:
        return cmd
    if case in EXTRA:
        cmd.extend(["--out", str(args.out / case / "results")])
        if case == "demo_listening_browser":
            return cmd
        if case == "offline_preview":
            return cmd + ["--page", str(args.voice_preview.absolute())]
        if case == "pose_browser":
            return cmd + ["--clips", str(args.pose_clips.absolute())]
        cmd.extend(["--dist", str(args.dist.absolute()), "--studio", str(args.studio.absolute())])
        if case == "crew":
            cmd.extend(["--voice-python", str(args.voice_python.absolute())])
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


def prerequisites(root, args, case, mic):
    if case in STANDALONE + ("offline_preview", "pose_browser", "demo_listening_browser"):
        files = [root / "e2e" / (case + ".py")]
    else:
        files = [root / "e2e/rehearsal.py", root / "e2e/show-server.cjs",
                 root / "server/node_modules/express/package.json"]
        files.extend(args.dist / f for f in ("index.html", "admin.html", "mc-voice-worklet.js"))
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
    if case == "offline_preview":
        files += [args.voice_preview, args.voice_preview.parent / "demo-speech-v1/manifest.json"]
    if case == "pose_browser":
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
        files += [args.voice_python, root / "server/scripts/live_voice.py",
                  root / "artifacts/llvc/KoeAI-LLVC.llvc.onnx", root / "artifacts/llvc/KoeAI-LLVC-416.llvc.onnx"]
    issues = [f"欠缺檔案 {file}" for file in files if not file.is_file()]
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


def assess(case, folder):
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
        dress = metrics[case]
        if dress["status"] not in ("passed", "review") or dress["full30Minutes"] is not True or dress.get("errors"):
            return "failed", ["未完成 30 分鐘綵排"]
        notes = list(dress.get("review", []))
        if not notes:
            for entry in dress.get("milestones", []):
                graph = entry["graph"]
                if graph.get("review") or ("live" in entry["output"] and (
                        graph.get("maxReportedGlitches") != 0 or graph.get("queueDrops") != 0 or
                        graph.get("maxGapMs") != 0 or graph.get("startupLateMs") or graph.get("totalGapMs"))):
                    notes.append(f"{entry['scene']} ({entry['elapsed']}s) · 變聲緩衝回報需覆核")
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


def run_case(case, folder, cmd, issues, root, runner):
    folder.mkdir()
    start = time.monotonic()
    code = None
    status, notes = "blocked", issues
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
                elif code:
                    status, notes = "failed", [f"子程序結束碼 {code}，請查閱 run.log"]
                else:
                    status, notes = assess(case, folder)
            except KeyboardInterrupt:
                status, notes = "interrupted", ["已中斷"]
            except (OSError, ValueError, TypeError, KeyError) as error:
                status, notes = "failed", [f"{type(error).__name__} {error}"]
        for note in notes:
            print(note, file=log)
    result = dict(case=case, status=status, returnCode=code, seconds=round(time.monotonic()-start, 2),
                  notes=notes, log=f"{case}/run.log")
    write_new(folder / "status.json", result)
    return result


def main(argv=None, *, root=ROOT, runner=subprocess.run, check_runtime=runtime_issues):
    args = arguments(argv, root)
    mic = args.mic_wav.absolute() if args.mic_wav else None
    if not args.dry_run and MIC.intersection(args.cases):
        mic = mic_sample(root, mic)
    selected = args.mic_wav.absolute() if args.mic_wav else mic
    plan = {case: command(root, args, case, selected) for case in args.cases}
    if args.dry_run:
        print(json.dumps(dict(dryRun=True, out=str(args.out), commands=plan), ensure_ascii=False, indent=2))
        return 0
    if args.out.resolve() != args.out or root / "artifacts" not in args.out.parents:
        print("--out 請選用專案 artifacts/ 之下的全新目錄", file=sys.stderr)
        return 2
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
        row = run_case(case, args.out / case, cmd, issues, root, runner)
        results.append(row)
        print(f"{row['status']} {row['seconds']}s", *row["notes"], sep="\n", flush=True)
        if row["status"] == "interrupted":
            break
    states = {r["status"] for r in results}
    code = (130 if "interrupted" in states else 1 if states & {"failed", "blocked"}
            else 3 if "review" in states else 0)
    report = dict(exitCode=code, cases=results, notRun=args.cases[len(results):])
    write_new(args.out / "programme.json", report)
    print(args.out / "programme.json", flush=True)
    return code


if __name__ == "__main__":
    sys.exit(main())
