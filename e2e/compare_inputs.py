"""Offline fingerprints for the fixed, synthetic --local-show workload.

No Git, environment inventory, discovery of event directories, or traversal
of links in HTML. Only the allowlisted inputs below contribute to the report.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys

if __package__:
    from .programme import PILOT_SHA, STANDING_SHA
else:
    from programme import PILOT_SHA, STANDING_SHA


ROOT = Path(__file__).resolve().parents[1]
HEX = re.compile(r"[0-9a-f]{64}")
MIB = 1024 * 1024
CORE = """
server/package.json server/package-lock.json server/server.js server/audioFormat.js server/audioPacks.js
server/avatarBridge.js server/csvData.js server/edgeScripts.js server/help.js server/lotteryRounds.js
server/lotteryState.js server/lotteryStore.js server/mcDirector.js server/mcPreferences.js server/mediaStore.js
server/showController.js server/speechPlan.js server/stageChannel.js server/ttsService.js server/voiceProduction.js
server/testing/buildFixturePack.js server/testing/demoSpeech.js server/testing/demoBackup.js server/testing/demoWhole.js
server/scripts/listening.cjs server/scripts/listeningPage.cjs server/scripts/listeningScores.cjs
server/scripts/voice_pack.js server/localVoiceReview.js
product/package.json product/package-lock.json product/webpack.config.js product/postcss.config.js
product/src/lottery/lotteryEngine.cjs
""".split()
SUITE = """
programme.py rehearsal.py stage_cases.py show-server.cjs concurrency.py continuity.py director_races.py
resync.py introduce.py shortcuts.py rig_recovery.py console_status.py handoffs.py lipsync.py lipsync_probe.js
vc_latency.py vc_latency_probe.js dress.py demo.py soak.py soak_metrics.py soak_metrics.js soak_gpu.py
landmarks.py tracked_soak.py motion_path.py motion_path.js voice_trim.py crew.py console_load.py
console_load_server.cjs local_page.py listening_test.py review_browser.py pose_browser.py offline_preview.py
demo_listening_browser.py room_browser.py whole.py whole_preview.py whole_handoff_browser.py handoff_video.py showcase.py
""".split()
# These runners import the local renderers and check HTML against their
# templates. A copied preview alone does not establish which code ran.
TEMPLATES = [f"{stem}.{suffix}" for stem in (
    "scripts/rehearsal_room", "scripts/pose_panel", "server/scripts/whole_handoff"
) for suffix in ("py", "html")]
STUDIO = """
package.json package-lock.json index.html config/vite.config.ts server/agentDriverCore.ts server/agentDriverPlugin.ts
src/main.tsx src/StageApp.tsx src/index.css src/characters/registry.ts src/characters/parseRig.ts src/characters/types.ts
src/types/live2d.ts src/types/petBridge.ts src/engine/agentTimeline.ts src/engine/bangsPassPlan.ts
src/engine/bezierWarp.ts src/engine/eyeGazeConfig.ts src/engine/eyeLayerOpacity.ts src/engine/fullBodyMocap.ts
src/engine/gestureStateMachine.ts src/engine/petFaceCompensation.ts src/engine/physics.ts src/engine/projectionHead.ts
src/engine/projectionInference.ts src/engine/stageAppearance.ts src/engine/stageCamera.ts
src/engine/stageOrigin.ts src/engine/stageRegistration.ts src/engine/stageCameraPreview.ts src/engine/petEmbedGuard.ts
src/engine/stageInference.worker.ts src/engine/stagePerformance.ts src/engine/stageSpeech.ts src/engine/webglRenderer.ts
""".split()
VOICE = "live_voice.py llvc_blocks.py llvc_state.py requirements-voice.txt".split()
VOICE += ["meanvc_engine.py", "rvc_engine.py", "requirements-voice-gpu.txt"]
DIST = """index.html admin.html lottery.js admin.js mc-voice-worker.js mc-voice-worklet.js
img/onigiri-shopfront.webp img/onigiri-rain.svg img/onigiri-shelf-empty.svg img/onigiri-plain.svg img/onigiri-winner.svg
""".split() + [f"worker/{actor}-{motion}-{n:02d}.webp" for actor in ("male", "female")
               for motion, total in (("walk", 8), ("put", 6), ("wave", 8)) for n in range(1, total+1)]
MODELS = {
    "KoeAI-LLVC.llvc.onnx": "4ae5246f25828e1dd8d2f44d1af690f6273573560bf2df9199f295d27fe6f656",
    "KoeAI-LLVC-416.llvc.onnx": "d15a5fc37023710f4aeae9548e65bf1ddcb670823d80daa8d98a4842840cac36",
}
FIXTURES = {
    "male_full_height_hands.jpg": "8a7fe5be8b90d6078b09913ca28f7e5d342f8d3cde856ab4e3327d2970b887f8",
    "portrait.jpg": "a6f11efaa834706db23f275b6115058fa87fc7f14362681e6abe14e82749de3e",
    "pose.jpg": "c8a830ed683c0276d713dd5aeda28f415f10cd6291972084a40d0d8b934ed62b",
}
TASKS = "face_landmarker.task pose_landmarker_lite.task gesture_recognizer.task".split()
PACKS = {
    "speech": ("demo-speech-v1", "roles", "wav", 1580, 802),
    "whole": ("demo-whole-v1", "roles", "wav", 1580, 802),
    "backup": ("demo-backup-v1", "edge", "mp3", 84, 72),
}
GROUPS = ("core", "suite", "templates", "dist", "studio", "rig", "vision", "voice", "weights", "mic",
          "auto_mic", "pictures", *PACKS, "pages", "poses", "handoff")


def require(ok):
    if not ok:
        raise ValueError


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def unique(items):
    obj = dict(items)
    require(len(obj) == len(items))
    return obj


def local(path):
    require(not str(path).startswith(("//", "\\\\")) and not path.drive.startswith("\\\\"))
    require(".." not in path.parts and ":" not in str(path)[len(path.drive):])
    require(path.is_absolute() and path.resolve(strict=True) == path and not path.is_symlink())
    return path


def regular(path, cap=None):
    info = local(path).stat()
    require(stat.S_ISREG(info.st_mode) and info.st_size > 0 and (not cap or info.st_size <= cap))
    return info


def read(path, limit=16*MIB):
    regular(path, limit)
    return json.loads(path.read_bytes().decode("utf-8-sig"), object_pairs_hook=unique)


def digest(path, source=False, cap=None):
    before = regular(path, cap)
    h = hashlib.sha256()
    if source:
        require(before.st_size <= 16*MIB)
        h.update(path.read_bytes().replace(b"\r\n", b"\n"))
    else:
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(MIB), b""):
                h.update(chunk)
    after = path.stat()
    require((before.st_size, before.st_mtime_ns, before.st_ino) == (after.st_size, after.st_mtime_ns, after.st_ino))
    return h.hexdigest()


def files(base, names, source=False):
    return {name: digest(base / name, source) for name in names}


def pinned(base, expected):
    require(files(base, expected) == expected)
    return expected


def rig(studio):
    base = studio / "public"
    name = "characters/onigiri_mc/rig.json"
    model = read(base / name)
    require(model["schema"] == 2 and model["version"].startswith("2.") and "onigiri-mc" in model["modelName"])
    require(0 < len(model["parts"]) <= 4096)
    names = {p["src"] for p in model["parts"]}
    require(all(re.fullmatch(r"\./characters/onigiri_mc/parts/[A-Za-z0-9_.-]+\.png", p) for p in names))
    return files(base, [name, *sorted(names)])


def vision(studio):
    base = studio / "public/mediapipe"
    wasm = local(base / "wasm")
    # Match only the MediaPipe vision loader/binary pairs, including module
    # workers and any installed no-SIMD fallback. Never scan the rest of public/.
    names = {p.name for p in wasm.iterdir() if re.fullmatch(r"vision_wasm[\w-]*\.(?:m?js|wasm)", p.name)}
    require(0 < len(names) <= 36 and any(n.endswith(".wasm") for n in names) and any(n.endswith("js") for n in names))
    return files(base, [*TASKS, *("wasm/" + n for n in sorted(names))])


def mic(assets, explicit=None):
    folder = local(assets / "voice-pilot-v1/matched")
    # The long tracking and trim cases select the first approved pilot even
    # when the continuity, dress and latency cases have an explicit --mic-wav.
    choices = [explicit] if explicit else sorted(folder.glob("*.wav"))
    for clip in choices:
        require(clip.parent == folder and re.fullmatch(r"[a-f0-9]{64}\.wav", clip.name))
        value = digest(clip, cap=16*MIB)
        if value in PILOT_SHA:
            return {"input": value}
    raise ValueError


def pack(assets, spec):
    version, channel, ext, entries, count = spec
    base = assets / version
    data = read(base / "manifest.json")
    require(data["synthetic"] is True and data["version"] == data["demoModel"] == version and
            data["channel"] == channel and len(data["entries"]) == entries)
    takes = set()
    for entry in data["entries"]:
        require(entry["ext"] == ext and HEX.fullmatch(entry["sha256"]))
        takes.add(entry["sha256"])
    require(len(takes) == count)
    # Bind the assignment of each line and the timing marks, not a build
    # timestamp. Do not follow paths from the manifest.
    mapping = {k: data[k] for k in ("version", "channel", "roles", "planHash", "entries")}
    result = {"mapping": hashlib.sha256(canonical(mapping)).hexdigest()}
    for take in sorted(takes):
        require(digest(base / "audio" / (take + "." + ext)) == take)
        result[take] = take
    return result


def poses(assets, folder):
    require(folder.parent.parent == assets and folder.name == "clips" and
            re.fullmatch(r"pose-capture-[A-Za-z0-9_-]+", folder.parent.name))
    meta = read(folder / "pose-capture.json")
    require(meta["format"] == "admin-no-props-v2" and meta["synthetic"] is True)
    names = {f"{layout}-{cue}" for layout in ("single", "ten", "next") for cue in ("listening", "look", "congrats")}
    require(set(meta["clips"]) == names)
    return pinned(folder, {name + ".mp4": meta["clips"][name]["sha256"] for name in names})


def handoff(assets, page):
    folder = page.parent
    require(folder.parent == assets and page.name == "review.html" and re.fullmatch(r"whole-handoff-[\w-]+", folder.name))
    data = read(folder / "metrics.json", MIB)
    require(data["synthetic"] is True and data["format"] == "whole-handoff-v1" and data["source"] == "demo-whole-v1")
    names = ["review.html"]
    voices = ("female_lively", "male_host")
    for role in voices:
        for scene in ("countdown", "congrats", "bonus_hype"):
            names.append(f"stage48/{role}-{scene}-whole.wav")
            names.extend(f"{rate}/{role}-{scene}-wet-{source}.wav" for source in voices for rate in ("stage48", "wet16"))
    return files(folder, names)


def pages(assets, options):
    result = files(assets, ["demo-speech-v1/demo-listening.html", "voice-picks-01.json"])
    for key, prefix in (("voice_preview", "onigiri-voice"), ("room_page", "rehearsal-room"), ("whole_page", "onigiri-whole")):
        page = getattr(options, key)
        require(page.parent == assets and re.fullmatch(prefix + r"[\w.-]*\.html", page.name))
        result[key] = digest(page)
    return result


def inputs(root, args):
    assets = root / "artifacts"
    studio = args.studio

    def frontend():
        require(assets in args.dist.parents or args.dist == root / "product/dist")
        return files(args.dist, DIST)

    def projection():
        require(read(studio / "package.json")["name"] == "langcore-live2d-studio")
        return files(studio, STUDIO, True)

    return {
        "core": lambda: files(root, CORE, True),
        "suite": lambda: files(root / "e2e", SUITE, True),
        "templates": lambda: files(root, TEMPLATES, True),
        "dist": frontend, "studio": projection, "rig": lambda: rig(studio), "vision": lambda: vision(studio),
        "voice": lambda: files(root / "server/scripts", VOICE, True),
        "weights": lambda: pinned(assets / "llvc", MODELS),
        "mic": lambda: mic(assets, args.mic_wav), "auto_mic": lambda: mic(assets),
        "pictures": lambda: pinned(assets / "detector-fixtures", {**FIXTURES, "standing.png": args.standing_sha}),
        **{key: lambda spec=spec: pack(assets, spec) for key, spec in PACKS.items()},
        "pages": lambda: pages(assets, args),
        "poses": lambda: poses(assets, args.pose_clips),
        "handoff": lambda: handoff(assets, args.handoff_page),
    }


def validate(report):
    require(set(report) == {"schema", "groups"} and type(report["schema"]) is int and report["schema"] == 1)
    require(set(report["groups"]) == set(GROUPS))
    for row in report["groups"].values():
        require(set(row) == {"count", "sha256"} and type(row["count"]) is int and
                0 < row["count"] <= 10000 and HEX.fullmatch(row["sha256"]))
    return report


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, "Invalid options. Use --help.\n")


def main(argv=None, root=ROOT):
    parser = Parser(description=__doc__, allow_abbrev=False)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--out", type=Path, help="New anonymous JSON under artifacts/")
    target.add_argument("--against", type=Path, help="Anonymous reference JSON under artifacts/")
    parser.add_argument("--dist", type=Path, default=Path("artifacts/e2e-static"))
    parser.add_argument("--studio", type=Path, default=root.parent / "langcore-live2d-studio")
    parser.add_argument("--mic-wav", type=Path, help="Approved synthetic pilot under artifacts/voice-pilot-v1/matched/")
    parser.add_argument("--standing-sha", default=STANDING_SHA)
    parser.add_argument("--voice-preview", type=Path, default=Path("artifacts/onigiri-voice.html"))
    parser.add_argument("--whole-page", type=Path, default=Path("artifacts/onigiri-whole.html"))
    parser.add_argument("--room-page", type=Path, default=Path("artifacts/rehearsal-room-02.html"))
    parser.add_argument("--pose-clips", type=Path, default=Path("artifacts/pose-capture-admin-01/clips"))
    parser.add_argument("--handoff-page", type=Path, default=Path("artifacts/whole-handoff-02/review.html"))
    args = parser.parse_args(argv)
    group = "options"
    try:
        for key, value in vars(args).items():
            if isinstance(value, Path):
                require(not str(value).startswith(("//", "\\\\")) and not value.drive.startswith("\\\\"))
                setattr(args, key, Path(os.path.normpath(root / value)))
        require(HEX.fullmatch(args.standing_sha))
        require(root not in args.studio.parents and args.studio != root)
        dest = args.out or args.against
        require(dest.parent == root / "artifacts" and re.fullmatch(r"[\w.-]+\.json", dest.name))
        local(dest.parent)
        group = "reference" if args.against else "output"
        if args.against:
            reference = validate(read(dest, 65536))
        else:
            require(not dest.exists() and not dest.is_symlink())
        report = {"schema": 1, "groups": {}}
        for group, collect in inputs(root, args).items():
            entries = collect()
            report["groups"][group] = {"count": len(entries), "sha256": hashlib.sha256(canonical(entries)).hexdigest()}
        validate(report)
        if args.against:
            changed = [k for k in GROUPS if report["groups"][k] != reference["groups"][k]]
            print(json.dumps({"ok": not changed, "changed": changed}))
            return int(bool(changed))
        group = "output"
        with dest.open("xb") as stream:
            stream.write(canonical(report) + b"\n")
        print(json.dumps({"ok": True, "groups": len(GROUPS)}))
        return 0
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RuntimeError, OverflowError):
        print(json.dumps({"ok": False, "invalid": group}), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
