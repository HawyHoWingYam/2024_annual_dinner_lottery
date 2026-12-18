"""Standard-library checks for the serial runner, including a Node landmark probe without device access."""
import ast
import contextlib
import hashlib
import io
import json
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
import wave

if __package__:
    from . import handoff_video, motion_path, programme as matrix
else:
    import handoff_video, motion_path, programme as matrix


def complete_dress():
    return dict(status="passed", full30Minutes=True, elapsedSeconds=1800, rounds=["first"],
                milestones=[dict(scene="camera", elapsed=130, output=["clip"], graph={})])


class QualificationTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.output = Path(temp.name)
        self.summary = self.output / "summary.json"

    def test_incomplete_dress(self):
        cases = [None, {}, dict(status="passed", full30Minutes=True)]
        for field, values in (("elapsedSeconds", [0, -1, True, "1800"]), ("rounds", [[], "round"]),
                              ("milestones", [[], {}, [None], [{}]])):
            partial = complete_dress()
            del partial[field]
            cases.append(partial)
            cases.extend({**partial, field: value} for value in values)
        for field, value in (("scene", " "), ("graph", []), ("output", "live")):
            report = complete_dress()
            report["milestones"][0][field] = value
            cases.append(report)
        for dress in cases:
            with self.subTest(dress=dress):
                self.summary.write_text(json.dumps(dict(success=True, metrics=dict(dress=dress))), encoding="utf-8")
                self.assertEqual(matrix.assess_measurements("dress", self.output, None)[0], "failed")

    def assess_dress(self, dress):
        self.summary.write_text(json.dumps(dict(success=True, metrics=dict(dress=dress))), encoding="utf-8")
        return matrix.assess_measurements("dress", self.output, None)[0]

    def test_legacy_dress_pass_and_review(self):
        dress = dict(complete_dress(), loops=37)
        del dress["rounds"]
        self.assertEqual(self.assess_dress(dress), "passed")
        self.assertEqual(self.assess_dress(dict(dress, status="review")), "review")
        graph = dict(maxReportedGlitches=1, queueDrops=0, maxGapMs=0)
        dress["milestones"][0].update(output=["live"], graph=graph)
        self.assertEqual(self.assess_dress(dress), "review")

    def test_invalid_legacy_dress(self):
        dress = dict(complete_dress(), loops=37)
        del dress["rounds"]
        for field, values in (("loops", [0, -1, True, False, 1.5, "37", None]),
                              ("rounds", [[], None, {}, "round"]),
                              ("elapsedSeconds", [0, -1, True, "1800", float("inf"), float("nan")]),
                              ("milestones", [[], {}, [None], [{}]]),
                              ("full30Minutes", [False]), ("errors", [["error"]]), ("status", ["failed"])):
            for value in values:
                with self.subTest(field=field, value=value):
                    self.assertEqual(self.assess_dress({**dress, field: value}), "failed")
        for field in ("loops", "milestones"):
            with self.subTest(missing=field):
                partial = dress.copy()
                del partial[field]
                self.assertEqual(self.assess_dress(partial), "failed")

    def pending(self):
        handoffs = dict(captureSuccess=True, encodeSuccess=False)
        handoff_video.write_summary_atomic(self.output, dict(success=False, metrics=dict(handoffs=handoffs)))

    def encode(self, output, ffmpeg):
        self.assertFalse(json.loads(self.summary.read_text(encoding="utf-8"))["success"])
        (output / "onigiri-rehearsal.mp4").write_bytes(b"movie")
        recording = dict(synthetic=True, encodedFrames=60, seconds=2, sha256=hashlib.sha256(b"movie").hexdigest())
        (output / "recording.json").write_text(json.dumps(recording), encoding="utf-8")

    def test_verified_handoff(self):
        self.pending()
        recording = handoff_video.finalize_handoff(self.output, "ffmpeg", self.encode)
        summary = json.loads(self.summary.read_text(encoding="utf-8"))
        self.assertIs(summary["success"], True)
        self.assertEqual(summary["metrics"]["handoffs"], dict(captureSuccess=True, encodeSuccess=True,
                                                             encodedFrames=60, recordingSha256=recording["sha256"]))
        self.assertFalse((self.output / "summary.json.tmp").exists())

    def test_failed_handoff(self):
        def fail(output, ffmpeg):
            raise RuntimeError("encoder failed")

        def corrupt(output, ffmpeg):
            self.encode(output, ffmpeg)
            (output / "recording.json").write_text("{", encoding="utf-8")

        def mismatch(output, ffmpeg):
            self.encode(output, ffmpeg)
            (output / "onigiri-rehearsal.mp4").write_bytes(b"changed")

        def missing(output, ffmpeg):
            self.encode(output, ffmpeg)
            (output / "recording.json").unlink()

        for encode in (fail, missing, corrupt, mismatch):
            with self.subTest(encode=encode):
                self.pending()
                with self.assertRaises(RuntimeError) as error:
                    handoff_video.finalize_handoff(self.output, "ffmpeg", encode)
                summary = json.loads(self.summary.read_text(encoding="utf-8"))
                self.assertIs(summary["success"], False)
                self.assertIs(summary["metrics"]["handoffs"]["encodeSuccess"], False)
                self.assertIn(repr(error.exception), summary["errors"])

    def test_invalid_recording_fields(self):
        self.pending()
        path = self.output / "recording.json"
        for field, value in (("synthetic", 1), ("seconds", True), ("seconds", 0),
                             ("encodedFrames", True), ("encodedFrames", -1), ("sha256", "bad")):
            with self.subTest(field=field, value=value):
                self.encode(self.output, "ffmpeg")
                data = json.loads(path.read_text(encoding="utf-8"))
                data[field] = value
                path.write_text(json.dumps(data), encoding="utf-8")
                with self.assertRaises(RuntimeError):
                    handoff_video.verify_recording(self.output)

    def test_pixel_space_motion(self):
        subprocess.run(["node", "--input-type=module", "-e", """
import assert from 'node:assert/strict';
import {buildPoseLandmarks, buildHandLandmarks} from './motion_path.js';
const clamp = (x, low, high) => Math.min(high, Math.max(low, x));
for (const [w, h] of [[1280,720], [640,480], [720,1280]]) {
  const rest = buildPoseLandmarks('rest', w, h);
  const mid = p => (p[11].y + p[12].y) / 2;
  for (const name of ['rest','armL','armR','maskedL','stepL','stepR','feet','limbs','return','rise','noL','blank']) {
    const p = buildPoseLandmarks(name, w, h);
    const hands = buildHandLandmarks(name, w, h);
    for (const {x,y} of [...p, ...hands.landmarks.flat()])
      assert.ok(x >= 0 && x <= 1 && y >= 0 && y <= 1);
    hands.landmarks.forEach((hand, i) => {
      const wrist = hands.handedness[i][0].categoryName === 'Left' ? 16 : 15;
      for (const point of hand) assert.deepEqual(point, p[wrist]);
    });
    const span = Math.max(.08 * Math.min(w,h),
      Math.hypot((p[11].x-p[12].x)*w, (p[11].y-p[12].y)*h));
    assert.ok(Math.abs(span - .20 * Math.min(w,h)) < 1e-9);
    assert.ok(Math.abs(((mid(p)-p[0].y)*h/span - .72)*35) < 1e-9);
    const arm = i => clamp((p[i-4].y-p[i].y)*h/(span*1.25), -1, 1);
    const leg = i => clamp((rest[i].y-p[i].y)*h/(span*.36), 0, 1);
    if (['armL','maskedL','limbs','return'].includes(name)) assert.ok(arm(16) >= .95);
    if (['armR','limbs'].includes(name)) assert.ok(arm(15) >= .95);
    if (['stepL','feet','limbs','return'].includes(name)) assert.ok(leg(28) >= .95);
    if (['stepR','feet','limbs'].includes(name)) assert.ok(leg(27) >= .95);
    if (name === 'rise') {
      const dy = (mid(rest)-mid(p))*h;
      assert.ok(clamp(dy/(span*.48), -1, 1) > .60);
      assert.ok(clamp(dy/(span*.36), -.9, .9) > .60);
    }
  }
}
"""], cwd=Path(motion_path.__file__).parent, check=True)


class ProgrammeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="programme-TEST-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "lottery"
        self.artifacts = self.root / "artifacts"
        self.out = self.artifacts / "run"
        self.calls = []
        self.actions = {}

    def touch(self, *names):
        for name in names:
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()

    def quick(self):
        self.touch("e2e/rehearsal.py", "e2e/show-server.cjs", "e2e/listening_test.py",
                   "e2e/review_browser.py", "server/node_modules/express/package.json",
                   "artifacts/e2e-static/admin.html", "artifacts/e2e-static/index.html",
                   "artifacts/e2e-static/mc-voice-worklet.js")

    def full(self):
        self.quick()
        self.touch("../langcore-live2d-studio/config/vite.config.ts",
                   "../langcore-live2d-studio/node_modules/vite/package.json",
                   "artifacts/mc-onnx/Scripts/python.exe", "server/scripts/live_voice.py",
                   "server/scripts/llvc_state.py", "server/scripts/llvc_blocks.py", "artifacts/e2e-static/mc-voice-worker.js",
                   "artifacts/llvc/KoeAI-LLVC.llvc.onnx", "artifacts/llvc/KoeAI-LLVC-416.llvc.onnx",
                   "artifacts/demo-speech-v1/manifest.json")
        (self.artifacts / "demo-speech-v1/audio").mkdir()

    def synthetic(self):
        path = self.artifacts / "voice-pilot-v1/matched/test.wav"
        path.parent.mkdir(parents=True, exist_ok=True)
        with wave.open(str(path), "wb") as wav:
            wav.setparams((1, 2, 16000, 0, "NONE", "PCM"))
            wav.writeframes(b"\0\0" * 4000)
        return path

    def local_inputs(self):
        self.full()
        self.touch(*("e2e/" + f for f in ("stage_cases.py", "landmarks.py", "tracked_soak.py", "soak.py",
                   "soak_metrics.py", "soak_metrics.js", "soak_gpu.py", "dress.py", "demo.py", "whole.py",
                   "whole_preview.py", "room_browser.py", "local_page.py", "offline_preview.py",
                   "motion_path.py", "motion_path.js", "whole_handoff_browser.py", "voice_trim.py", "continuity.py")))
        self.touch("server/scripts/whole_handoff.py", "server/scripts/whole_handoff.html",
                   "artifacts/whole-handoff-02/review.html")
        handoff = self.artifacts / "whole-handoff-02"
        matrix.write_new(handoff / "metrics.json", dict(format="whole-handoff-v1", synthetic=True,
                         source="demo-whole-v1", compensation=dict(comparisonOnly=True, forcedCompressor=True,
                                                                 targetsDb=dict(female_lively=4, male_host=4.5))))
        for voice in matrix.VOICES:
            for scene in matrix.SCENES:
                self.touch(handoff / "stage48" / f"{voice}-{scene}-whole.wav")
                for source in matrix.VOICES:
                    for sub in ("wet16", "stage48"):
                        self.touch(handoff / sub / f"{voice}-{scene}-wet-{source}.wav")
        self.touch("scripts/rehearsal_room.py", "scripts/rehearsal_room.html", "artifacts/onigiri-whole.html",
                   "artifacts/rehearsal-room-02.html", "artifacts/expressive-compare-01/review.html",
                   "artifacts/expressive-compare-01/metrics.json", "artifacts/voice-picks-01.json",
                   "artifacts/detector-fixtures/standing.png", "artifacts/capture-deps/imageio_ffmpeg/__init__.py")
        room = ('<video src="{{showcase}}/onigiri-rehearsal.mp4" poster="{{showcase}}/frames/00093.jpg"></video>'
                '<a href="whole-handoff-02/review.html"></a><a href="#show"></a>'
                + ''.join(f'<a href="seat-{i}.html"></a>' for i in range(18)))
        (self.root / "scripts/rehearsal_room.html").write_text(room, encoding="utf-8")
        (self.artifacts / "rehearsal-room-02.html").write_text(room.replace("{{showcase}}", "run-clip6"), encoding="utf-8")
        for link in ["run-clip6/onigiri-rehearsal.mp4", "run-clip6/frames/00093.jpg", "whole-handoff-02/review.html",
                     *(f"seat-{i}.html" for i in range(18))]:
            self.touch(self.artifacts / link)
            (self.artifacts / link).write_bytes(b"TEST ONLY")
        for pack in ("demo-whole-v1", "demo-backup-v1"):
            self.touch(f"artifacts/{pack}/manifest.json")
            (self.artifacts / pack / "audio").mkdir()
        picture = self.artifacts / "detector-fixtures/standing.png"
        picture.write_bytes(b"TEST ONLY")
        self.standing_sha = hashlib.sha256(picture.read_bytes()).hexdigest()

    def runner(self, cmd, **opts):
        folder = Path(opts["stdout"].name).parent
        case = folder.name
        self.calls.append(case)
        self.assertEqual(opts["cwd"], self.root)
        self.assertEqual(opts["env"]["PYTHONOPTIMIZE"], "0")
        self.assertEqual(opts["env"]["PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD"], "1")
        self.assertEqual(opts["env"]["npm_config_offline"], "true")
        self.assertEqual(opts["stdin"], subprocess.DEVNULL)
        print("TEST ONLY", case, file=opts["stdout"])
        action = self.actions.get(case)
        if action == "stop":
            raise KeyboardInterrupt
        if action == "failure":
            return subprocess.CompletedProcess(cmd, 7)
        if case in matrix.LOCAL:
            output = Path(cmd[cmd.index("--out") + 1])
            self.assertEqual(output, folder / "results")
            self.assertFalse(output.exists())
            if case in ("whole_preview", "room_browser", "whole_handoff_browser", "motion_path"):
                self.assertTrue(matrix.programme_output(output, self.artifacts, case))
                self.assertFalse(matrix.programme_output(output, self.artifacts, "other"))
            output.mkdir()
            return subprocess.CompletedProcess(cmd, action(output) if action else 0)
        if case not in matrix.STANDALONE and action != "missing":
            self.assertEqual(cmd[cmd.index("--suite") + 1], case)
            self.assertEqual(Path(cmd[cmd.index("--out") + 1]), folder)
            summary = dict(success=True, errors=[], metrics={case: action or {}})
            (folder / "summary.json").write_text(json.dumps(summary), encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0)

    def invoke(self, *extra, out=None, runtime=lambda: []):
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(printed):
            code = matrix.main(["--out", str(out or self.out), *map(str, extra)], root=self.root,
                               runner=self.runner, check_runtime=runtime)
        self.text = printed.getvalue()
        return code

    def report(self, name="programme.json"):
        return json.loads((self.out / name).read_bytes())

    def test_extended_plan_is_offline_and_separate_from_full(self):
        self.assertEqual(self.invoke("--dry-run","--extended",runtime=self.fail), 0)
        cmds = json.loads(self.text)["commands"]
        self.assertEqual(len(cmds), len(matrix.FULL)+6)
        self.assertEqual(list(cmds)[-2:], ["soak", "dress"])
        self.assertFalse(self.root.exists())
        for name in matrix.EXTRA:
            args = cmds[name]
            self.assertNotIn("--fetch", args)
            self.assertNotIn("--mic-wav", args)
            self.assertEqual(args[args.index("--out")+1], str(self.out/name/"results"))
        self.assertIn("--studio", cmds["console_load"])
        self.assertNotIn("--studio", cmds["demo_listening_browser"])
        self.assertIn("--studio", cmds["landmarks"])
        self.assertIn("--voice-python", cmds["crew"])
        self.assertIn("--clips", cmds["pose_browser"])
        self.assertIn("--page", cmds["offline_preview"])
        self.assertEqual(self.invoke("--case", *matrix.EXTRA), 1)
        self.assertFalse(self.calls)
        self.assertTrue(all(row["status"]=="blocked" for row in self.report()["cases"]))

    def test_local_show_is_an_opt_in_superset_with_three_full_tracked_runs(self):
        with patch.object(matrix, "mic_sample", side_effect=AssertionError):
            for option, size in [((),6), (("--full",),27), (("--extended",),33), (("--local-show",),41)]:
                self.assertEqual(self.invoke("--dry-run", *option, runtime=self.fail), 0)
                commands = json.loads(self.text)["commands"]
                self.assertEqual(len(commands), size)
                if size == 33:
                    previous = commands
        self.assertNotIn("--require-controls", previous["pose_browser"])
        previous["pose_browser"].insert(previous["pose_browser"].index("--clips"), "--require-controls")
        self.assertEqual({k:v for k,v in commands.items() if k not in matrix.LOCAL}, previous)
        self.assertEqual(list(commands)[-3:], ["tracked_soak", "soak", "dress"])
        for name in matrix.LOCAL:
            cmd = commands[name]
            self.assertTrue(cmd[5].endswith(("landmarks" if name == "standing" else name) + ".py"))
            self.assertNotIn("--fetch", cmd)
            self.assertNotIn("--mode", cmd)
            self.assertNotIn("--mic-wav", cmd)
            self.assertNotIn("--standing-sha", cmd)
            self.assertEqual("--studio" in cmd, name in ("standing", "motion_path", "whole", "voice_trim", "tracked_soak"))
            self.assertEqual("--voice-python" in cmd, name in ("voice_trim", "tracked_soak"))
            self.assertEqual(Path(cmd[cmd.index("--out")+1]), self.out / name / "results")
        self.assertEqual(commands["tracked_soak"][-2:], ["--seconds", "300"])
        self.assertEqual(commands["motion_path"][-2:], ["--rounds", "2"])
        self.assertEqual(commands["whole_handoff_browser"][-2:],
                         ["--page", str(self.artifacts / "whole-handoff-02/review.html")])
        self.assertIn("--standing", commands["standing"])
        self.assertEqual(commands["whole_preview"][-1], str(self.artifacts / "onigiri-whole.html"))
        self.assertEqual(commands["room_browser"][-1], str(self.artifacts / "rehearsal-room-02.html"))
        self.assertEqual(self.invoke("--dry-run", "--case", *matrix.LOCAL, "--standing-sha", "a"*64,
                                     "--handoff-page", "whole-handoff-test/review.html",
                                     "--room-page", "rehearsal-room-new.html", "--whole-page", "other.html"), 0)
        commands = json.loads(self.text)["commands"]
        for name, cmd in commands.items():
            self.assertEqual("a"*64 in cmd, name in ("standing", "tracked_soak"))
        self.assertEqual(commands["whole_preview"][-1], str(Path("other.html").absolute()))
        self.assertEqual(commands["room_browser"][-1], str(Path("rehearsal-room-new.html").absolute()))
        self.assertEqual(commands["whole_handoff_browser"][-1], str(Path("whole-handoff-test/review.html").absolute()))
        self.assertFalse(self.root.exists())
        self.assertFalse(self.calls)
        for invalid in [("--case", "standing"), ("--extended",), ("--full",), ("--standing-sha", "x"*64)]:
            with self.assertRaises(SystemExit):
                self.invoke("--local-show", "--dry-run", *invalid)

    def test_local_preflight_does_not_use_explicit_mic_or_unverified_standing_picture(self):
        self.local_inputs()
        mic = self.synthetic()
        (self.artifacts / "voice-picks-01.json").unlink()
        (self.root / "e2e/motion_path.js").unlink()
        (self.artifacts / "whole-handoff-02/wet16/male_host-congrats-wet-female_lively.wav").unlink()
        self.assertEqual(self.invoke("--case", *matrix.LOCAL, "--mic-wav", mic, "--room-page",
                                     self.root / "outside.html", "--whole-page", self.artifacts / "bad.html"), 1)
        self.assertEqual(self.calls, [])
        self.assertIn("standing.png", self.text)
        self.assertIn("voice-pilot-v1", self.text)
        self.assertIn("voice-picks-01.json", self.text)
        self.assertIn("bad.html", self.text)
        self.assertIn("motion_path.js", self.text)
        self.assertIn("male_host-congrats-wet-female_lively.wav", self.text)
        self.assertTrue(all(row["status"] == "blocked" for row in self.report()["cases"]))

    def test_room_preflight_expands_the_original_variant_and_rejects_a_mix(self):
        self.local_inputs()
        template = self.root / "scripts/rehearsal_room.html"
        source = template.read_text(encoding="utf-8")
        page = self.artifacts / "rehearsal-room-02.html"
        extra = '<a href="voice-match-01/index.html">alternate</a>'
        template.write_text("{% if audition %}" + extra + "{% endif %}"
                            "{% if extra %}v2{% else %}" + source + "{% endif %}"
                            "{% if hardware %}test{% endif %}", encoding="utf-8")
        self.assertEqual(matrix.room_issues(self.artifacts, page, template), [])
        page.write_text(extra + page.read_text(encoding="utf-8"), encoding="utf-8")
        self.assertIn("21 個", " ".join(matrix.room_issues(self.artifacts, page, template)))

    def test_room_and_trim_dependencies_block_before_running(self):
        self.local_inputs()
        mic = self.synthetic()
        missing = ["server/scripts/llvc_state.py", "server/scripts/llvc_blocks.py", "e2e/continuity.py",
                   "artifacts/e2e-static/mc-voice-worker.js", "artifacts/whole-handoff-02/review.html"]
        for name in missing:
            (self.root / name).unlink()
        (self.artifacts / "seat-17.html").write_bytes(b"")
        self.assertEqual(self.invoke("--case", "voice_trim", "room_browser", "--mic-wav", mic), 1)
        self.assertFalse(self.calls)
        self.assertTrue(all(r["status"] == "blocked" for r in self.report()["cases"]))
        for name in missing + ["seat-17.html", "voice-pilot-v1"]:
            self.assertIn(Path(name).name, self.text)

        args = matrix.arguments(["--case", "room_browser"], self.root)
        page = args.room_page
        text = page.read_text(encoding="utf-8")
        page.write_text(text.replace("whole-handoff-02", "whole-handoff-01"), encoding="utf-8")
        self.assertIn("21 個", " ".join(matrix.prerequisites(self.root, args, "room_browser", None)))

    def test_empty_reports_and_arbitrary_nested_page_outputs_are_rejected(self):
        self.local_inputs()
        out = self.out / "room_browser" / "results"
        self.assertFalse(matrix.programme_output(out, self.artifacts, "room_browser"))
        mic = self.synthetic()
        with patch.object(matrix, "PILOT_SHA", {hashlib.sha256(mic.read_bytes()).hexdigest()}):
            self.actions["tracked_soak"] = lambda _: 3
            self.assertEqual(self.invoke("--case", *matrix.LOCAL, "--standing-sha", self.standing_sha), 1)
        self.assertEqual(self.calls, list(matrix.LOCAL))
        self.assertTrue(all(r["status"] == "failed" for r in self.report()["cases"]))
        self.assertFalse(matrix.programme_output(out, self.artifacts, "room_browser"))
        out.rmdir()
        self.assertFalse(matrix.programme_output(out, self.artifacts, "room_browser"))
        (out.parent / "status.json").unlink()
        self.assertFalse(matrix.programme_output(out, self.root / "other", "room_browser"))
        self.assertFalse(matrix.programme_output(out.parent / "other", self.artifacts, "room_browser"))
        self.assertFalse(matrix.programme_output(out, self.artifacts, "whole_preview"))
        (self.out / "plan.json").write_text('{"room_browser": ["--out", "elsewhere"]}', encoding="utf-8")
        self.assertFalse(matrix.programme_output(out, self.artifacts, "room_browser"))

    def test_standing_requires_simultaneous_regions_and_latched_redetection(self):
        folder = self.out / "results"
        for mode, fields in matrix.TARGETS.items():
            target = folder / mode
            target.mkdir(parents=True)
            latch = ["face" if mode == "face" else "pose"]
            frame = dict(mode=mode, rearm=[], **{key:True for key in fields})
            lost = {**frame, **{key:False for key in fields}, "rearm":latch}
            channels = [frame, frame, lost, {**frame, "rearm":latch}, frame]
            detector = dict(mode=mode, source="standing", required=fields, workerCompletions=7, ticks=5,
                            rearmed=True, calibrated=True, together=3,
                            regions={key:4 if key in fields else 0 for key in matrix.CHANNELS},
                            facePass=dict(detected=4, guidedDetections=4, steadyDetections=3))
            report = dict(success=True, errors=[], metrics=dict(detector=detector))
            matrix.write_new(target / "summary.json", report)
            matrix.write_new(target / "channels.json", channels)
        self.assertEqual(matrix.assess("standing", self.out)[0], "passed")
        (target / "channels.json").write_text(json.dumps(channels[:3] + [frame]), encoding="utf-8")
        self.assertEqual(matrix.assess("standing", self.out)[0], "failed")
        (target / "channels.json").write_text(json.dumps(channels), encoding="utf-8")
        detector["regions"]["rightFoot"] = 0
        (target / "summary.json").write_text(json.dumps(report), encoding="utf-8")
        self.assertEqual(matrix.assess("standing", self.out)[0], "failed")

    def test_trim_four_sessions_must_match_dual_console_operations_and_raw_audio(self):
        self.local_inputs()
        digest = hashlib.sha256(self.synthetic().read_bytes()).hexdigest()
        a, b = "female_lively", "male_host"
        applied = [(a, 4, 1, 4, 0), (b, 4.5, 2, 4, 4.5), (a, 0, 1, 0, 4.5),
                   (a, 4, 1, 4, 4.5), (a, 4, 2, 4, 0), (a, 4, 1, 4, 0)]
        data = dict(synthetic=True, sourceSha256=digest, review=[], streams=[], resets=["input","output","reload"],
                    rejected=["stale","invalid -6.5","invalid 6.5","invalid 0.25","while-live",
                              "previous role","previous projection"],
                    applied=[dict(voice=v, db=db, console=c, stored={a:f,b:m}) for v,db,c,f,m in applied])
        for i, (voice, db) in enumerate([(a,0),(a,4),(b,4.5),(a,0)], 7):
            worker = dict(sessionId=i, queueDrops=0, glitches=0, maxGapMs=0)
            worklet = dict(**worker, sampleRate=48000, startupLateMs=0, totalGapMs=0, gapCount=0)
            graph = dict(inputs=1, peak=1, workerSamples=1, maxReportedGlitches=0, maxGapMs=0,
                         queueDrops=0, startupLateMs=0, totalGapMs=0, playout=[dict(status="unsupported")],
                         telemetry=[worker], worklet=[dict(**worklet, reason="started", final=False, clockFrame=10),
                                                      dict(**worklet, reason="final", final=True, clockFrame=1000)])
            data["streams"].append(dict(voice=voice, trimDb=db, stop="panic" if voice==b else "return",
                                        sessionId=i, rate=48000, blockSize=416, samples=9, first=i, last=i+.2,
                                        peak=.2, graph=graph))
        report = dict(success=True, errors=[], metrics=dict(voiceTrim=data))

        def trim(folder):
            matrix.write_new(folder / "summary.json", report)
            return 3

        self.actions["voice_trim"] = trim
        with patch.object(matrix, "PILOT_SHA", {digest}):
            self.assertEqual(self.invoke("--case", "voice_trim"), 3)
            self.assertEqual(self.report()["cases"][0]["status"], "review")
            path = self.out / "voice_trim/results/summary.json"

            def check(expected, node=None, **change):
                with patch.dict(node if node is not None else {}, change):
                    path.write_text(json.dumps(report), encoding="utf-8")
                    self.assertEqual(matrix.assess("voice_trim", self.out / "voice_trim")[0], expected, change)

            check("passed")
            check("failed", data, streams=data["streams"][:3])
            check("failed", data, rejected=data["rejected"][:-1])
            check("failed", data, resets=["input","reload"])
            check("failed", data, sourceSha256="f"*64)
            check("failed", data["applied"][1], console=1)
            check("failed", data["applied"][2], stored={a:0,b:0})
            check("failed", data["streams"][2], stop="return")
            check("failed", data["streams"][3], sessionId=7)
            check("review", data, review=["check buffer"])
            for row in data["streams"]:
                graph = row["graph"]
                check("failed", row, voice="different")
                check("failed", row, trimDb=-1)
                check("failed", row, peak=0)
                check("failed", graph, peak=2)
                check("failed", graph, telemetry=[])
                check("failed", graph["telemetry"][0], sessionId=100)
                check("failed", graph["worklet"][0], sessionId=101)
                check("failed", graph["worklet"][-1], final=False)
                check("review", graph, startupLateMs=1)
                check("review", graph["telemetry"][0], queueDrops=1)
                check("review", graph["worklet"][-1], totalGapMs=5)
                check("review", graph, playout=[dict(status="ok", fallbackEvents=1)])
                start, end = graph["worklet"]
                check("review", graph, worklet=[start, dict(start, reason="gap"), end])

    def gpu_backend(self, **changes):
        return {**dict(webglRenderer="ANGLE NVIDIA D3D11", webgl2=True, cpuOverrideInUrl=False,
                       delegates={"face": "GPU", "hand": "GPU", "pose": "GPU"},
                       voice={"engine": "LLVC", "provider": "CPUExecutionProvider"}),
                **changes}

    def test_tracking_requires_nonempty_real_gpu_delegates(self):
        for case in matrix.CAMERA_CASES:
            with self.subTest(case=case):
                self.assertFalse(matrix.backend_gpu_issues(self.gpu_backend(), "auto", "default", case))
                for invalid in [dict(delegates=None), dict(delegates={}), dict(delegates={"face": None}),
                                dict(delegates={"pose": "GPU", "hand": "CPU"}), dict(synthetic=True),
                                dict(syntheticDelegates=True), dict(delegateSource="synthetic")]:
                    self.assertTrue(matrix.backend_gpu_issues(self.gpu_backend(**invalid), "auto", "default", case))
                self.assertFalse(matrix.backend_gpu_issues(None, "cpu", "default", case))

    def test_face_mode_ignores_inactive_detectors_but_requires_active_gpu(self):
        face = dict(face="GPU", hand=None, pose=None)
        backend = self.gpu_backend(delegates=face)
        for case in matrix.CAMERA_CASES:
            for mode in ("face", None):
                self.assertFalse(matrix.backend_gpu_issues(backend, "auto", "default", case, mode))
            for mode in ("upper", "full"):
                self.assertTrue(matrix.backend_gpu_issues(backend, "auto", "default", case, mode))
                self.assertFalse(matrix.backend_gpu_issues(self.gpu_backend(), "auto", "default", case, mode))
            hand_only = self.gpu_backend(delegates=dict(hand="GPU", face=None))
            self.assertTrue(matrix.backend_gpu_issues(hand_only, "auto", "default", case, "face"))
        history = matrix.detector_history([dict(delegates=face), dict(delegates={"face": None})])
        self.assertEqual(history["delegates"], {"face": "GPU"})

    def test_face_fallback_and_synthetic_delegate_values_are_latched(self):
        for value, flag in [("CPU", "fallbackObserved"), ("synthetic", "syntheticDelegates")]:
            rows = [dict(delegates=dict(face=v, hand=None, pose=None)) for v in ("GPU", value, None)]
            history = matrix.detector_history(rows)
            self.assertEqual(history["delegates"], {"face": value})
            self.assertTrue(history[flag])
            for samples in (rows, rows + [rows[0]]):
                backend = self.gpu_backend(**matrix.detector_history(samples))
                self.assertTrue(backend[flag])
                self.assertTrue(matrix.backend_gpu_issues(backend, "auto", "default", "tracked_soak", "face"))

    def test_fallback_survives_later_gpu_samples(self):
        for earlier in [dict(delegates={"face": "CPU"}), dict(fallbackObserved=True)]:
            history = matrix.detector_history([earlier, dict(delegates={"face": "GPU"})])
            self.assertEqual(history["delegates"], {"face": "GPU"})
            self.assertTrue(history["fallbackObserved"])
            for case in matrix.CAMERA_CASES:
                self.assertTrue(matrix.backend_gpu_issues(self.gpu_backend(**history), "auto", "default", case))

    def test_motion_qualifies_only_the_hardware_renderer(self):
        backend = self.gpu_backend(synthetic=True, delegates={"face": "synthetic"})
        self.assertFalse(matrix.backend_gpu_issues(backend, "auto", "default", "motion_path"))
        self.assertEqual(backend["detectorQualification"], "synthetic-not-real-gpu")
        for changes in [dict(webglRenderer=""), dict(webglRenderer="ANGLE SwiftShader"), dict(webgl2=False),
                        dict(cpuOverrideInUrl=True), dict(cpuOverrideInUrl=None)]:
            self.assertTrue(matrix.backend_gpu_issues({**backend, **changes}, "auto", "default", "motion_path"))
        self.assertTrue(matrix.backend_gpu_issues(backend, "auto", "software", "motion_path"))

    def test_auto_voice_cases_require_known_engine_and_provider(self):
        for case in matrix.LLVC_CASES:
            for voice in (None, {}, {"provider": "CPUExecutionProvider"},
                          {"engine": "other", "provider": "CPUExecutionProvider"},
                          {"engine": "LLVC", "provider": "unknown"}):
                with self.subTest(case=case, voice=voice):
                    backend = self.gpu_backend(voice=voice)
                    self.assertTrue(matrix.backend_gpu_issues(backend, "auto", "default", case))
                    self.assertNotIn("qualification", voice or {})
            legacy = self.gpu_backend(voice={"engine": "LLVC"})
            self.assertFalse(matrix.backend_gpu_issues(legacy, "auto", "default", case))
            self.assertEqual(legacy["voice"]["qualification"], "historical-cpu-llvc")

    def test_gpu_voice_requires_cuda_even_in_cpu_mode(self):
        for case in matrix.LLVC_CASES:
            for engine in ("MeanVC2", "rvc"):
                for inference in ("auto", "cpu"):
                    for provider in ("CUDAExecutionProvider", "CPUExecutionProvider", None):
                        voice = dict(engine=engine, provider=provider)
                        issues = matrix.backend_gpu_issues(self.gpu_backend(voice=voice), inference, "default", case)
                        if provider == "CUDAExecutionProvider":
                            self.assertFalse(issues)
                            self.assertEqual(voice["qualification"], "gpu-cuda-vc")
                        else:
                            self.assertIn("Expected CUDAExecutionProvider for GPU voice engine, received "
                                          + str(provider), issues)
                            self.assertEqual(voice["qualification"], "gpu-provider-mismatch")

    def test_historical_llvc_and_cuda_voice_mismatch(self):
        for case in matrix.LLVC_CASES:
            backend = self.gpu_backend()
            if case not in matrix.CAMERA_CASES:
                backend["delegates"] = None
            self.assertFalse(matrix.backend_gpu_issues(backend, "auto", "default", case))
            self.assertEqual(backend["voice"]["qualification"], "historical-cpu-llvc")
            for request in ("expectedVoiceProvider", "voiceProvider"):
                for provider in (None, "CPUExecutionProvider", "CUDAExecutionProvider"):
                    voice = {"engine": "LLVC", "provider": provider}
                    row = {**backend, request: "CUDAExecutionProvider", "voice": voice}
                    errors = matrix.backend_gpu_issues(row, "auto", "default", case)
                    self.assertEqual(bool(errors), provider != "CUDAExecutionProvider")
                    if errors:
                        self.assertEqual(voice["qualification"], "gpu-provider-mismatch")
                    else:
                        self.assertNotIn("qualification", voice)

    def test_failed_exercises_capture_backend_before_reporting(self):
        self.root.mkdir(parents=True)
        rows = [{"delegates": {"face": "GPU", "hand": None, "pose": None}}]
        for suite in ("landmarks", "latency", "soak"):
            with self.subTest(suite=suite):
                # Exercise the real reporting context without Playwright or services.
                modules = {name: MagicMock() for name in
                           ("playwright.sync_api", "landmarks", "rehearsal", "soak", "vc_latency")}
                modules["programme"] = matrix
                modules["landmarks"].CASES = {"face": ("portrait.jpg", ())}
                exercise = {"landmarks": modules["landmarks"].probe, "latency": modules["vc_latency"].run_latency,
                            "soak": modules["soak"].run_soak}[suite]
                exercise.side_effect = AssertionError("exercise failed")
                show = modules["rehearsal"].Show.return_value
                show.out = self.root
                show.stage.evaluate.return_value = rows
                show.measurements = {}
                if suite == "soak":
                    show.measurements["soak"] = {"face": {"raw": "partial.jsonl"}}
                    raw = {"stage": {"tracking": rows}}
                    (show.out / "partial.jsonl").write_text(json.dumps(raw), encoding="utf-8")
                reported = []
                show.report.side_effect = lambda ok: reported.append((ok, dict(show.measurements)))
                backend = self.gpu_backend(delegates=None)
                with patch.dict("sys.modules", modules), patch.object(matrix, "inspect_backend", return_value=backend):
                    runner = runpy.run_path(str(Path(__file__).with_name("tracked_soak.py")))
                    with self.assertRaisesRegex(AssertionError, "exercise failed"):
                        runner["run_with_telemetry"](SimpleNamespace(suite=suite, out=self.root / suite))
                self.assertEqual(len(reported), 1)
                ok, metrics = reported[0]
                self.assertFalse(ok)
                self.assertEqual(metrics["backend"], backend)
                if suite == "landmarks":
                    self.assertEqual(json.loads((show.out / "channels.json").read_bytes()), rows)
                if suite == "soak":
                    self.assertEqual(metrics["soak"]["face"]["backend"]["delegates"], {"face": "GPU"})

    def test_auto_soak_summary_checks_each_camera_mode_and_keeps_voice_scope(self):
        self.local_inputs()
        self.actions["soak"] = modes = {mode: dict(status="ok", backend=self.gpu_backend())
                                       for mode in ("face", "upper", "full", "live", "manual", "auto")}
        modes["face"]["backend"]["delegates"] = dict(face="GPU", hand=None, pose=None)
        modes["upper"]["backend"]["fallbackObserved"] = True
        modes["live"]["backend"]["delegates"] = None
        self.assertEqual(self.invoke("--case", "soak", "--inference", "auto"), 1)
        case = self.report()["cases"][0]
        self.assertEqual(case["status"], "failed")
        self.assertIn("upper", case["notes"][0])
        self.assertEqual(case["backends"]["face"]["voice"]["qualification"], "historical-cpu-llvc")
        modes["upper"]["backend"]["fallbackObserved"] = False
        self.assertEqual(self.invoke("--case", "soak", "--inference", "auto", out=self.artifacts/"retry"), 0)

    def test_tracked_review_exit_preserves_evidence_and_rejects_missing_or_short_runs(self):
        self.local_inputs()
        mic = self.synthetic()

        def tracked(folder):
            runs = {}
            for mode, fields in matrix.TARGETS.items():
                target = folder / mode
                target.mkdir()
                fps = dict(n=18000, fps=60, p95=16.7, over100ms=0)
                v = dict(ticks=1000, together=1000, togetherPct=100, required=fields, rearm=0,
                         regions={k:1000 if k in fields else 0 for k in matrix.CHANNELS}, maxSpacingMs=250)
                r = runs[mode] = dict(mode=mode, seconds=300, elapsed=300.1, visibility=v, pageTurns=10,
                    status="ok", errors=[], review=[], raw="soak-"+mode+".jsonl", stage=fps, rig=fps,
                    stream=dict(workerSamples=300, peak=1), glitches=0, queueDrops=0, maxGapMs=0,
                    audio=dict(started=1, ended=1, connections=1, maxInputs=1))
                if mode == "full":
                    r.update(status="review", review=["check pose"])
                matrix.write_new(target / "summary.json", dict(success=True, errors=[], metrics=dict(tracked=r)))
                lines = [dict(run=mode, seconds=300), dict(t=0, stage={}, rig={}), dict(t=300.1, stage={}, rig={})]
                (target / r["raw"]).write_text("\n".join(map(json.dumps, lines)), encoding="utf-8")
            matrix.write_new(folder / "tracked.json", dict(role="female_lively", synthetic=True,
                                                         fixture=self.standing_sha, runs=runs))
            return 3

        self.actions["tracked_soak"] = tracked
        with patch.object(matrix, "PILOT_SHA", {hashlib.sha256(mic.read_bytes()).hexdigest()}):
            self.assertEqual(self.invoke("--case", "tracked_soak", "--standing-sha", self.standing_sha), 3)
        status = self.report()["cases"][0]
        self.assertEqual((status["returnCode"], status["status"]), (3, "review"))
        self.assertIn("full · check pose", status["notes"])
        folder = self.out / "tracked_soak/results"
        data = self.report("tracked_soak/results/tracked.json")
        full = data["runs"]["full"]

        def check(expected):
            report = dict(success=True, errors=[], metrics=dict(tracked=full))
            (folder / "full/summary.json").write_text(json.dumps(report), encoding="utf-8")
            (folder / "tracked.json").write_text(json.dumps(data), encoding="utf-8")
            self.assertEqual(matrix.assess_tracked(folder, self.standing_sha)[0], expected)

        full.update(status="ok", review=[])
        check("passed")
        full["visibility"]["maxSpacingMs"] = 1001
        check("review")
        full["seconds"] = 120
        check("failed")
        full["seconds"] = 300
        del data["runs"]["upper"]
        check("failed")

    def test_motion_requires_both_rounds_correct_sides_and_consistent_timings(self):
        folder = self.out / "results"
        folder.mkdir(parents=True)
        (folder / "motion-trace.json").write_text('{"testOnly":true}', encoding="utf-8")
        pulses = []
        clocks = ("signalMs", "frameMs", "modelMs", "replyMs")
        for mode, names in matrix.MOTION_SIGNALS.items():
            for n in (1, 2):
                for signal in names:
                    row = dict(mode=mode, round=n, signal=signal, id=len(pulses)+1, draws=12)
                    if signal not in ("limbs", "feet", "maskedL"):
                        row.update(dict.fromkeys(clocks, 50))
                    pulses.append(row)

        def stats(n):
            return dict(count=n, p50=50, p95=50, max=50)

        motion = dict(pulses=pulses, expected=34, targetMs=200, meetsTarget=True, missed=0, errors=[],
                      shoulderSteps=[dict(side="L", id=44, visible=4, peak=.22),
                                     dict(side="R", id=46, visible=5, peak=.23)],
                      times={k:stats(34) for k in clocks}, byMode=dict(face=stats(8), upper=stats(8), full=stats(18)))

        def check(status):
            report = dict(success=True, errors=[], metrics=dict(motion=motion))
            (folder / "summary.json").write_text(json.dumps(report), encoding="utf-8")
            self.assertEqual(matrix.assess("motion_path", self.out)[0], status)

        check("passed")
        steps = motion.pop("shoulderSteps")
        check("failed")
        motion["shoulderSteps"] = [steps[0], steps[0]]
        check("failed")
        motion["shoulderSteps"] = [steps[0], {**steps[1], "visible":1}]
        check("failed")
        motion["shoulderSteps"] = steps
        check("passed")
        motion["times"]["signalMs"]["p95"] = 201
        check("failed")
        motion["times"]["signalMs"]["p95"] = 50
        pulses[0]["replyMs"] = 80
        check("failed")
        pulses[0]["replyMs"] = 50
        pulses[1]["signal"] = pulses[0]["signal"]
        check("failed")
        pulses[1]["signal"] = "blinkR"
        masked = next(r for r in pulses if r["signal"] == "maskedL")
        masked["signalMs"] = 20
        check("failed")
        del masked["signalMs"]
        pulses.remove(masked)
        check("failed")

    def test_handoff_uses_prepared_synthetic_files_and_checks_compensated_playback(self):
        self.local_inputs()
        case = "whole_handoff_browser"
        page = self.artifacts / "whole-handoff-02/review.html"
        args = matrix.arguments(["--case", case, "--handoff-page", str(page)], self.root)
        self.assertFalse(matrix.prerequisites(self.root, args, case, None))
        args.handoff_page = self.root / "whole-handoff-02/review.html"
        self.assertTrue(matrix.prerequisites(self.root, args, case, None))
        args.handoff_page = page
        meta = page.with_name("metrics.json")
        legacy = json.loads(meta.read_bytes())
        del legacy["compensation"]
        meta.write_text(json.dumps(legacy), encoding="utf-8")
        self.assertEqual(self.invoke("--case", case), 1)
        self.assertIn("固定補償", self.text)
        self.assertFalse(self.calls)
        folder = self.out / "results"
        folder.mkdir()
        data = dict(testOnly=True, synthetic=True, offline=True, silentSink=True, stageCompressor=True,
                    matchedGain=True, widths=[1440,960,390], pageSource="demo-whole-v1", manifestSha256="0"*64,
                    pageSha256="a"*64, distinctPlayed=18, completed=46, verifiedFiles=30, interruptedSequences=4,
                    compensatedCompleted=10, compensationDb=dict(female_lively=4.0, male_host=4.5))
        for difference in ({}, {"silentSink":False}, {"verifiedFiles":18}, {"completed":36},
                           {"compensatedCompleted":0}, {"compensationDb":{"female_lively":4, "male_host":4}}):
            with self.subTest(difference=difference):
                (folder / "result.json").write_text(json.dumps({**data, **difference}), encoding="utf-8")
                self.assertEqual(matrix.assess(case, self.out)[0], "failed" if difference else "passed")

    def test_whole_line_and_room_reports_require_playback_controls_and_original_routes(self):
        folder = self.out / "results"
        folder.mkdir(parents=True)

        def check(case, payload, expected):
            name = "summary.json" if case == "whole" else "result.json"
            (folder / name).write_text(json.dumps(payload), encoding="utf-8")
            self.assertEqual(matrix.assess(case, self.out)[0], expected)

        room = dict(testOnly=True, offline=True, links=21, widths=[1440,960,390], groups=6, recordings=23,
                    videoSize=[1440,810], videoPause=True, comparisonId="0"*64, notesChecked=True,
                    freshOnReopen=True, cancelled=1)
        check("room_browser", room, "passed")
        check("room_browser", {**room, "links":20}, "failed")
        check("room_browser", {**room, "recordings":0}, "failed")
        check("room_browser", {**room, "freshOnReopen":False}, "failed")
        controls = dict(requests=18, started=18, ended=13, draws=100, gapStops=1, closed=1,
                        overlap=False, blocked=0, devices=0, running=0)
        preview = dict(completed=[], controls=controls, unexpectedRequests=0)
        rows = []
        for v in matrix.VOICES:
            for s in matrix.SCENES:
                for letter in "AB":
                    preview["completed"].append(dict(key=f"{s}/{v}/lively/excited/{letter}",
                        sha256=f"{len(preview['completed']):064x}", frames=10, open=2, travel=2, ended=True, audible=True))
                accents = [dict(label=k, voice=10*n, visual=10*n+5, deltaMs=5)
                           for n,k in enumerate(matrix.ACCENTS[s],1)]
                rows.append(dict(case=f"{v}-{s}", voice=v, key="soundboard_"+s, accents=accents))
        check("whole_preview", preview, "passed")
        controls["overlap"] = True
        check("whole_preview", preview, "failed")
        controls["overlap"] = False
        preview["completed"].pop()
        check("whole_preview", preview, "failed")
        for name in ("other-role", "name", "backup"):
            rows.append(dict(case=name, voice="male_host",
                             key="award_winner_test" if name == "name" else "soundboard_countdown"))
        for i, row in enumerate(rows):
            row.update(sha256=f"{i:064x}", start=10, end=210, durationMs=200, audible=10, peak=.8,
                       library="roles-demo-whole-v1", actor=dict(open=4, closed=True, ended="ended", keys=12))
        rows[-1]["library"] = "edge-demo-backup-v1"
        del rows[-1]["actor"]
        report = dict(success=True, errors=[], metrics=dict(whole=dict(comparisonId="a"*64, unchanged=1574, played=rows)))
        check("whole", report, "passed")
        self.assertEqual(sum(len(row.get("accents", [])) for row in rows), 12)
        accent = rows[0]["accents"].pop()
        check("whole", report, "failed")
        rows[0]["accents"].append(accent)
        accent.update(visual=190, deltaMs=150)
        check("whole", report, "passed")
        accent.update(visual=191, deltaMs=151)
        check("whole", report, "failed")
        accent.update(deltaMs=0)
        check("whole", report, "failed")
        accent.update(visual=40)
        check("whole", report, "passed")
        rows[-1]["library"] = "roles-demo-whole-v1"
        check("whole", report, "failed")
        rows.pop()
        check("whole", report, "failed")

    def test_console_window_measurements_require_all_phases_and_retain_diagnostic_flags(self):
        rows = []
        for n in (1, 2):
            for phase in ("poll", "fixed", "switch", "minimized", "panic", "assets"):
                rows.append(dict(consoles=n, phase=phase,
                    io=dict(syncAudioReads={"panic":6,"assets":2}.get(phase,0),
                            fullEdgeSetInWindow=False,otherSyncAudioReads=0),
                    focusAttempts=12, focusVerified=12, unconfirmed=[],
                    consoleBounds={str(i):"minimized" for i in range(n)},
                    panicMs=dict(observed=dict(n=6,max=27)), assetChecks=dict(restored=True,completed=1)))
        report = dict(review=[], rows=rows, layout="windows", withStudio=True,
                      windowsByPage=dict(stage=1, admin=2, second=3))
        def status():
            return matrix.assess_console(dict(success=True, metrics=dict(consoleLoad=report)))[0]
        self.assertEqual(status(), "passed")
        del rows[2]["focusAttempts"]
        self.assertEqual(status(), "review")
        rows[2].update(focusAttempts=12, focusVerified=11)
        self.assertEqual(status(), "review")
        rows[2].update(focusVerified=12, unconfirmed=[{"attempt":2}])
        self.assertEqual(status(), "review")
        rows[2]["unconfirmed"] = []
        report["review"] = ["focus unconfirmed"]
        self.assertEqual(status(), "review")
        report["review"] = []
        report["windowsByPage"]["admin"] = 1
        self.assertEqual(status(), "failed")
        report["windowsByPage"]["admin"] = 2
        rows[4]["panicMs"]["observed"]["max"] = 201
        self.assertEqual(status(), "review")
        rows[4]["panicMs"]["observed"]["max"] = 27
        rows[0]["io"]["otherSyncAudioReads"] = 1
        self.assertEqual(status(), "review")
        rows[4]["io"]["syncAudioReads"] = 0
        self.assertEqual(status(), "failed")
        rows[4]["io"]["syncAudioReads"] = 6
        rows.pop()
        self.assertEqual(status(), "failed")

    def test_extra_reports_require_both_crews_all_regions_and_complete_browser_runs(self):
        folder = self.out/"results"
        folder.mkdir(parents=True)

        def verify(case, expected, name, data):
            (folder/name).write_text(json.dumps(data),encoding="utf-8")
            self.assertEqual(matrix.assess(case,self.out)[0], expected)

        samples = dict(testOnly=True, decoded=18, pairs=2, single=14, tailRepeat=True, hiddenBeforeReveal=True,
                       external=0, pageErrors=0)
        verify("demo_listening_browser","passed","result.json",samples)
        verify("demo_listening_browser","failed","result.json",{**samples,"hiddenBeforeReveal":False})
        modes = ["face","upper","full","live","manual","auto","audio","video","human"]
        sessions = [dict(consoles=n,voice=v,reads=2,backup=2,panic=1,switches=[dict(mode=m) for m in modes])
                    for n,v in enumerate(("female_lively","male_host"),1)]
        summary = dict(success=True,metrics={"crew":sessions})
        verify("crew","passed","summary.json",summary)
        sessions[1]["switches"].pop()
        verify("crew","failed","summary.json",summary)
        for mode in ("face","upper","full"):
            (folder/mode).mkdir()
            record = dict(mode=mode,rearmed=True,together=4,workerCompletions=12,
                          regions=dict(face=4,pose=4,leftHand=4,rightHand=4,leftFoot=4,rightFoot=4))
            data = dict(success=True,metrics={"detector":record})
            (folder/mode/"summary.json").write_text(json.dumps(data),encoding="utf-8")
        verify("landmarks","passed","full/summary.json",data)
        self.assertEqual(matrix.assess("landmarks", self.out, inference="auto")[0], "failed")
        for mode in matrix.TARGETS:
            path = folder / mode / "summary.json"
            report = json.loads(path.read_bytes())
            report["metrics"]["backend"] = self.gpu_backend()
            if mode == "face":
                report["metrics"]["backend"]["delegates"] = dict(face="GPU", hand=None, pose=None)
            path.write_text(json.dumps(report), encoding="utf-8")
        self.assertEqual(matrix.assess("landmarks", self.out, inference="auto")[0], "passed")
        record["regions"]["leftFoot"] = 1
        verify("landmarks","failed","full/summary.json",data)
        panel = dict(testOnly=True,decoded=9,reload=True,sameExport=True)
        verify("pose_browser","passed","result.json",panel)
        verify("pose_browser","failed","result.json",{**panel,"decoded":8})
        demo = dict(matrix=dict(count=420,unique=420,requests=0),playback=dict(started=8,overlap=False,draws=34),
                    external=0,pageErrors=0)
        verify("offline_preview","passed","result.json",demo)
        demo["playback"]["overlap"] = True
        verify("offline_preview","failed","result.json",demo)

    def test_check_only_reports_all_affected_cases_once_without_starting_anything(self):
        self.quick()
        self.assertEqual(self.invoke("--check-only"), 0)
        self.assertEqual(json.loads(self.text), dict(checkOnly=True, ready=True, cases=list(matrix.QUICK),
                                                     blocked=[], missing=[]))
        self.assertFalse(self.out.exists())
        self.assertEqual(self.calls, [])
        (self.artifacts / "e2e-static/admin.html").unlink()
        self.assertEqual(self.invoke("--check-only", "--case", "stage", "stage", "video", "review_browser"), 1)
        report = json.loads(self.text)
        self.assertEqual(report["blocked"], ["stage", "video"])
        self.assertFalse(report["ready"])
        self.assertEqual(len(report["missing"]), 1)
        self.assertIn("admin.html", report["missing"][0]["issue"])
        self.assertEqual(report["missing"][0]["cases"], report["blocked"])
        self.assertEqual(self.invoke("--check-only", runtime=lambda: ["no playwright"]), 1)
        self.assertEqual(json.loads(self.text)["blocked"], list(matrix.QUICK))
        self.assertFalse(self.out.exists())
        self.assertEqual(self.calls, [])

    def test_check_only_preserves_outputs_and_enforces_same_mic_and_picture_rules(self):
        self.local_inputs()
        wav = self.synthetic()
        self.assertEqual(self.invoke("--check-only", "--case", "latency", "tracked_soak", "--mic-wav", wav), 1)
        report = json.loads(self.text)
        self.assertEqual(report["blocked"], ["tracked_soak"])
        self.assertTrue(any("standing.png" in row["issue"] for row in report["missing"]))
        self.assertTrue(any("voice-pilot" in row["issue"] for row in report["missing"]))
        self.assertFalse(self.out.exists())
        self.out.mkdir()
        payload = self.out / "programme.json"
        payload.write_bytes(b"ORIGINAL")
        self.assertEqual(self.invoke("--check-only", "--case", "latency", "--mic-wav", wav), 1)
        self.assertIn("已存在", self.text)
        self.assertEqual(payload.read_bytes(), b"ORIGINAL")
        self.assertEqual(self.invoke("--check-only", out=self.root / "other"), 2)
        with self.assertRaises(SystemExit):
            self.invoke("--check-only", "--dry-run")
        self.assertEqual(self.calls, [])

    def test_dry_run_has_no_dependencies_or_side_effects_and_tracks_actual_suites(self):
        with patch.object(matrix, "mic_sample", side_effect=AssertionError):
            self.assertEqual(self.invoke("--dry-run", "--full", runtime=self.fail), 0)
        self.assertFalse(self.root.exists())
        self.assertFalse(self.calls)
        cmds = json.loads(self.text)["commands"]
        # Parse the parser declaration without importing Playwright or rehearsal.
        tree = ast.parse(Path(__file__).with_name("rehearsal.py").read_bytes())
        choices = next(ast.literal_eval(k.value) for n in ast.walk(tree) if isinstance(n, ast.Call)
                       and n.args and getattr(n.args[0], "value", None) == "--suite"
                       for k in n.keywords if k.arg == "choices")
        self.assertEqual(set(cmds), set(choices) | set(matrix.STANDALONE))
        self.assertEqual(cmds["soak"][-2:], ["--seconds", "300"])
        self.assertEqual(cmds["dress"][-2:], ["--seconds", "1800"])
        self.assertEqual(cmds["safety"][-2:], ["--samples", "20"])
        self.assertNotIn("--voice-python", cmds["rig"])
        self.assertNotIn("--studio", cmds["outage"])
        self.assertNotIn("--mic-wav", cmds["soak"])
        self.assertIn("--mic-wav", cmds["latency"])

    def test_quick_serial_outputs_are_fresh_and_never_need_studio_or_voice(self):
        self.quick()
        self.assertEqual(self.invoke(), 0)
        self.assertEqual(tuple(self.calls), matrix.QUICK)
        plan = self.report("plan.json")
        self.assertIn("--normal", plan["video"])
        self.assertNotIn("--normal", plan["stage"])
        for row in self.report()["cases"]:
            self.assertEqual(row["status"], "passed")
            self.assertEqual(row, self.report(row["case"] + "/status.json"))
            self.assertIn("TEST ONLY", (self.out / row["log"]).read_text(encoding="utf8"))
            self.assertFalse({"--studio", "--voice-python", "--mic-wav"}.intersection(plan[row["case"]]))
        original = (self.out / "programme.json").read_bytes()
        self.assertEqual(self.invoke(), 2)
        self.assertEqual((self.out / "programme.json").read_bytes(), original)
        self.assertEqual(self.invoke(out=self.root / "outside"), 2)
        self.assertFalse((self.root / "outside").exists())

    def test_missing_file_blocks_only_affected_cases_and_repeats_run_once(self):
        self.touch("e2e/listening_test.py", "e2e/review_browser.py")
        self.assertEqual(self.invoke("--case", "stage", "review_browser", "--case", "listening_test", "stage"), 1)
        self.assertEqual(self.calls, ["review_browser", "listening_test"])
        self.assertIn("mc-voice-worklet.js", self.text)
        self.assertEqual(self.report()["cases"][0]["status"], "blocked")

    def test_custom_wav_and_measurements_require_review(self):
        self.full()
        mic = self.synthetic()
        self.assertIsNone(matrix.mic_sample(self.root, None))
        with patch.object(matrix, "PILOT_SHA", {hashlib.sha256(mic.read_bytes()).hexdigest()}):
            self.assertEqual(matrix.mic_sample(self.root, None), mic)
        ok = dict(status="ok")
        self.actions.update(latency=dict(voices=dict(female_lively=ok, male_host=dict(status="review", review=["p95"]))),
                            lipsync=dict(status="review", review=["timing"]),
                            soak=dict.fromkeys(("face", "upper", "full", "live", "manual", "auto"), ok),
                            dress=complete_dress())
        self.assertEqual(self.invoke("--case", "latency", "lipsync", "soak", "dress", "--mic-wav", mic), 3)
        self.assertEqual([r["status"] for r in self.report()["cases"]], ["review", "review", "passed", "passed"])
        self.assertIn("male_host", self.text)
        self.assertIn(str(mic), self.report("plan.json")["dress"])

    def test_missing_voice_assets_and_unverified_auto_mic_never_launch(self):
        self.full()
        self.synthetic()
        (self.artifacts / "llvc/KoeAI-LLVC-416.llvc.onnx").unlink()
        self.assertEqual(self.invoke("--case", "dress", "rig"), 1)
        self.assertIn("416.llvc.onnx", self.text)
        self.assertIn("--mic-wav", self.text)
        self.assertEqual(self.calls, ["rig"])

    def test_bad_explicit_audio_never_falls_back_to_an_auto_pick(self):
        self.full()
        mic = self.synthetic()
        bad = self.artifacts / "broken.wav"
        bad.write_bytes(b"not a wave file")
        with patch.object(matrix, "PILOT_SHA", {hashlib.sha256(mic.read_bytes()).hexdigest()}):
            self.assertEqual(self.invoke("--case", "latency", "--mic-wav", bad), 1)
        self.assertFalse(self.calls)
        self.assertIn(str(bad), self.report("plan.json")["latency"])
        self.assertEqual(self.report()["cases"][0]["status"], "blocked")

    def test_complete_dress_with_one_audio_stall_requires_review_including_legacy_report(self):
        self.full()
        self.actions["dress"] = complete_dress()
        self.actions["dress"]["milestones"][0].update(output=["live"], graph=dict(maxReportedGlitches=1))
        self.assertEqual(self.invoke("--case","dress","--mic-wav",self.synthetic()),3)
        self.assertEqual(self.report()["cases"][0]["status"],"review")

    def test_incomplete_dress_is_not_a_pass_even_with_zero_process_exit_code(self):
        self.full()
        self.actions["dress"] = dict(status="passed", full30Minutes=False)
        self.assertEqual(self.invoke("--case", "dress", "--mic-wav", self.synthetic()), 1)
        self.assertEqual(self.report()["cases"][0]["status"], "failed")

    def test_failure_and_missing_summary_are_recorded_before_shutdown(self):
        self.quick()
        self.actions.update(stage="failure", video="missing", recovery="stop")
        self.assertEqual(self.invoke(), 130)
        report = self.report()
        self.assertEqual([r["status"] for r in report["cases"]], ["failed", "failed", "interrupted"])
        self.assertEqual(report["cases"][0]["returnCode"], 7)
        self.assertIn("summary.json", self.text)
        self.assertEqual(report["notRun"], list(matrix.QUICK[3:]))


if __name__ == "__main__":
    unittest.main()
