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

if __package__:
    from . import motion_path, programme as matrix
else:
    import motion_path, programme as matrix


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
        for field, value in (("scene", " "), ("graph", []), ("output", "name")):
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
        graph = dict(review="playout fallback")
        dress["milestones"][0].update(output=["clip"], graph=graph)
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
                   "artifacts/e2e-static/lottery.js", "artifacts/e2e-static/admin.js")

    def full(self):
        self.quick()
        self.touch("../langcore-live2d-studio/config/vite.config.ts",
                   "../langcore-live2d-studio/node_modules/vite/package.json",
                   "artifacts/demo-speech-v1/manifest.json")
        (self.artifacts / "demo-speech-v1/audio").mkdir()

    def local_inputs(self):
        self.full()
        self.touch(*("e2e/" + f for f in ("stage_cases.py", "landmarks.py", "tracked_soak.py", "soak.py",
                   "soak_metrics.py", "soak_metrics.js", "soak_gpu.py", "dress.py", "demo.py", "whole.py",
                   "whole_preview.py", "room_browser.py", "local_page.py", "offline_preview.py",
                   "motion_path.py", "motion_path.js", "continuity.py")))
        self.touch("scripts/rehearsal_room.py", "scripts/rehearsal_room.html", "artifacts/onigiri-whole.html",
                   "artifacts/rehearsal-room-02.html", "artifacts/expressive-compare-01/review.html",
                   "artifacts/expressive-compare-01/metrics.json", "artifacts/voice-picks-01.json",
                   "artifacts/detector-fixtures/standing.png", "artifacts/capture-deps/imageio_ffmpeg/__init__.py")
        room = ('<video src="{{showcase}}/onigiri-rehearsal.mp4" poster="{{showcase}}/frames/00093.jpg"></video>'
                '<a href="#show"></a>'
                + ''.join(f'<a href="seat-{i}.html"></a>' for i in range(17)))
        (self.root / "scripts/rehearsal_room.html").write_text(room, encoding="utf-8")
        (self.artifacts / "rehearsal-room-02.html").write_text(room.replace("{{showcase}}", "run-clip6"), encoding="utf-8")
        for link in ["run-clip6/onigiri-rehearsal.mp4", "run-clip6/frames/00093.jpg",
                     *(f"seat-{i}.html" for i in range(17))]:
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
            if case in ("whole_preview", "room_browser", "motion_path"):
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
            self.assertEqual(args[args.index("--out")+1], str(self.out/name/"results"))
        self.assertIn("--studio", cmds["console_load"])
        self.assertNotIn("--studio", cmds["demo_listening_browser"])
        self.assertIn("--studio", cmds["landmarks"])
        self.assertIn("--clips", cmds["pose_browser"])
        self.assertIn("--page", cmds["offline_preview"])
        self.assertEqual(self.invoke("--case", *matrix.EXTRA), 1)
        self.assertFalse(self.calls)
        self.assertTrue(all(row["status"]=="blocked" for row in self.report()["cases"]))

    def test_local_show_is_an_opt_in_superset_with_three_full_tracked_runs(self):
        for option, size in [((),6), (("--full",),24), (("--extended",),30), (("--local-show",),36)]:
            self.assertEqual(self.invoke("--dry-run", *option, runtime=self.fail), 0)
            commands = json.loads(self.text)["commands"]
            self.assertEqual(len(commands), size)
            if size == 30:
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
            self.assertNotIn("--standing-sha", cmd)
            self.assertEqual("--studio" in cmd, name in ("standing", "motion_path", "whole", "tracked_soak"))
            self.assertEqual(Path(cmd[cmd.index("--out")+1]), self.out / name / "results")
        self.assertEqual(commands["tracked_soak"][-2:], ["--seconds", "300"])
        self.assertEqual(commands["motion_path"][-2:], ["--rounds", "2"])
        self.assertIn("--standing", commands["standing"])
        self.assertEqual(commands["whole_preview"][-1], str(self.artifacts / "onigiri-whole.html"))
        self.assertEqual(commands["room_browser"][-1], str(self.artifacts / "rehearsal-room-02.html"))
        self.assertEqual(self.invoke("--dry-run", "--case", *matrix.LOCAL, "--standing-sha", "a"*64,
                                     "--room-page", "rehearsal-room-new.html", "--whole-page", "other.html"), 0)
        commands = json.loads(self.text)["commands"]
        for name, cmd in commands.items():
            self.assertEqual("a"*64 in cmd, name in ("standing", "tracked_soak"))
        self.assertEqual(commands["whole_preview"][-1], str(Path("other.html").absolute()))
        self.assertEqual(commands["room_browser"][-1], str(Path("rehearsal-room-new.html").absolute()))
        self.assertFalse(self.root.exists())
        self.assertFalse(self.calls)
        for invalid in [("--case", "standing"), ("--extended",), ("--full",), ("--standing-sha", "x"*64)]:
            with self.assertRaises(SystemExit):
                self.invoke("--local-show", "--dry-run", *invalid)

    def test_local_preflight_rejects_unverified_standing_picture(self):
        self.local_inputs()
        (self.artifacts / "voice-picks-01.json").unlink()
        (self.root / "e2e/motion_path.js").unlink()
        self.assertEqual(self.invoke("--case", *matrix.LOCAL, "--room-page",
                                     self.root / "outside.html", "--whole-page", self.artifacts / "bad.html"), 1)
        self.assertEqual(self.calls, [])
        self.assertIn("standing.png", self.text)
        self.assertIn("voice-picks-01.json", self.text)
        self.assertIn("bad.html", self.text)
        self.assertIn("motion_path.js", self.text)
        self.assertTrue(all(row["status"] == "blocked" for row in self.report()["cases"]))

    def test_room_preflight_expands_the_original_variant_and_rejects_a_mix(self):
        self.local_inputs()
        template = self.root / "scripts/rehearsal_room.html"
        source = template.read_text(encoding="utf-8")
        page = self.artifacts / "rehearsal-room-02.html"
        extra = '<a href="extra-page/index.html">alternate</a>'
        template.write_text("{% if delivery %}" + extra + "{% endif %}"
                            "{% if extra %}v2{% else %}" + source + "{% endif %}"
                            "{% if hardware %}test{% endif %}", encoding="utf-8")
        self.assertEqual(matrix.room_issues(self.artifacts, page, template), [])
        page.write_text(extra + page.read_text(encoding="utf-8"), encoding="utf-8")
        self.assertIn("19 個", " ".join(matrix.room_issues(self.artifacts, page, template)))

    def test_room_dependencies_block_before_running(self):
        self.local_inputs()
        missing = ["e2e/local_page.py"]
        for name in missing:
            (self.root / name).unlink()
        (self.artifacts / "seat-16.html").write_bytes(b"")
        self.assertEqual(self.invoke("--case", "room_browser"), 1)
        self.assertFalse(self.calls)
        self.assertTrue(all(r["status"] == "blocked" for r in self.report()["cases"]))
        for name in missing + ["seat-16.html"]:
            self.assertIn(Path(name).name, self.text)

        args = matrix.arguments(["--case", "room_browser"], self.root)
        page = args.room_page
        text = page.read_text(encoding="utf-8")
        page.write_text(text.replace("seat-16", "seat-99"), encoding="utf-8")
        self.assertIn("19 個", " ".join(matrix.prerequisites(self.root, args, "room_browser")))

    def test_empty_reports_and_arbitrary_nested_page_outputs_are_rejected(self):
        self.local_inputs()
        out = self.out / "room_browser" / "results"
        self.assertFalse(matrix.programme_output(out, self.artifacts, "room_browser"))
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

    def gpu_backend(self, **changes):
        return {**dict(webglRenderer="ANGLE NVIDIA D3D11", webgl2=True, cpuOverrideInUrl=False,
                       delegates={"face": "GPU", "hand": "GPU", "pose": "GPU"}),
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

    def test_failed_exercises_capture_backend_before_reporting(self):
        self.root.mkdir(parents=True)
        rows = [{"delegates": {"face": "GPU", "hand": None, "pose": None}}]
        for suite in ("landmarks", "soak"):
            with self.subTest(suite=suite):
                # Exercise the real reporting context without Playwright or services.
                modules = {name: MagicMock() for name in
                           ("playwright.sync_api", "landmarks", "rehearsal", "soak")}
                modules["programme"] = matrix
                modules["landmarks"].CASES = {"face": ("portrait.jpg", ())}
                exercise = {"landmarks": modules["landmarks"].probe,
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

    def test_auto_soak_summary_checks_each_camera_mode(self):
        self.local_inputs()
        self.actions["soak"] = modes = {mode: dict(status="ok", backend=self.gpu_backend())
                                       for mode in ("face", "upper", "full", "manual", "auto")}
        modes["face"]["backend"]["delegates"] = dict(face="GPU", hand=None, pose=None)
        modes["upper"]["backend"]["fallbackObserved"] = True
        self.assertEqual(self.invoke("--case", "soak", "--inference", "auto"), 1)
        case = self.report()["cases"][0]
        self.assertEqual(case["status"], "failed")
        self.assertIn("upper", case["notes"][0])
        modes["upper"]["backend"]["fallbackObserved"] = False
        self.assertEqual(self.invoke("--case", "soak", "--inference", "auto", out=self.artifacts/"retry"), 0)

    def test_tracked_review_exit_preserves_evidence_and_rejects_missing_or_short_runs(self):
        self.local_inputs()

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

    def test_whole_line_and_room_reports_require_playback_controls_and_original_routes(self):
        folder = self.out / "results"
        folder.mkdir(parents=True)

        def check(case, payload, expected):
            name = "summary.json" if case == "whole" else "result.json"
            (folder / name).write_text(json.dumps(payload), encoding="utf-8")
            self.assertEqual(matrix.assess(case, self.out)[0], expected)

        room = dict(testOnly=True, offline=True, links=19, widths=[1440,960,390], groups=6, recordings=23,
                    videoSize=[1440,810], videoPause=True, comparisonId="0"*64, notesChecked=True,
                    freshOnReopen=True, cancelled=1)
        check("room_browser", room, "passed")
        check("room_browser", {**room, "links":18}, "failed")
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
        modes = ["face","upper","full","manual","auto","audio","video","human"]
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

    def test_check_only_preserves_outputs_and_enforces_picture_rules(self):
        self.local_inputs()
        self.assertEqual(self.invoke("--check-only", "--case", "tracked_soak"), 1)
        report = json.loads(self.text)
        self.assertEqual(report["blocked"], ["tracked_soak"])
        self.assertTrue(any("standing.png" in row["issue"] for row in report["missing"]))
        self.assertFalse(self.out.exists())
        self.out.mkdir()
        payload = self.out / "programme.json"
        payload.write_bytes(b"ORIGINAL")
        self.assertEqual(self.invoke("--check-only", "--case", "stage"), 1)
        self.assertIn("已存在", self.text)
        self.assertEqual(payload.read_bytes(), b"ORIGINAL")
        self.assertEqual(self.invoke("--check-only", out=self.root / "other"), 2)
        with self.assertRaises(SystemExit):
            self.invoke("--check-only", "--dry-run")
        self.assertEqual(self.calls, [])

    def test_dry_run_has_no_dependencies_or_side_effects_and_tracks_actual_suites(self):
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
        self.assertNotIn("--studio", cmds["outage"])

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
            self.assertFalse({"--studio"}.intersection(plan[row["case"]]))
        original = (self.out / "programme.json").read_bytes()
        self.assertEqual(self.invoke(), 2)
        self.assertEqual((self.out / "programme.json").read_bytes(), original)
        self.assertEqual(self.invoke(out=self.root / "outside"), 2)
        self.assertFalse((self.root / "outside").exists())

    def test_missing_file_blocks_only_affected_cases_and_repeats_run_once(self):
        self.touch("e2e/listening_test.py", "e2e/review_browser.py")
        self.assertEqual(self.invoke("--case", "stage", "review_browser", "--case", "listening_test", "stage"), 1)
        self.assertEqual(self.calls, ["review_browser", "listening_test"])
        self.assertIn("lottery.js", self.text)
        self.assertEqual(self.report()["cases"][0]["status"], "blocked")

    def test_measurements_require_review(self):
        self.full()
        ok = dict(status="ok")
        self.actions.update(
                            lipsync=dict(status="review", review=["timing"]),
                            soak=dict.fromkeys(("face", "upper", "full", "manual", "auto"), ok),
                            dress=complete_dress())
        self.assertEqual(self.invoke("--case", "lipsync", "soak", "dress"), 3)
        self.assertEqual([r["status"] for r in self.report()["cases"]], ["review", "passed", "passed"])
    def test_complete_dress_with_one_audio_stall_requires_review_including_legacy_report(self):
        self.full()
        self.actions["dress"] = complete_dress()
        self.actions["dress"]["milestones"][0].update(output=["name"], graph=dict(review=["audio stall"]))
        self.assertEqual(self.invoke("--case","dress"),3)
        self.assertEqual(self.report()["cases"][0]["status"],"review")

    def test_incomplete_dress_is_not_a_pass_even_with_zero_process_exit_code(self):
        self.full()
        self.actions["dress"] = dict(status="passed", full30Minutes=False)
        self.assertEqual(self.invoke("--case", "dress"), 1)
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
