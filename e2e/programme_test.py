"""Standard-library checks for the serial runner, with no subprocess or device access."""
import ast
import contextlib
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import wave

if __package__:
    from . import programme as matrix
else:
    import programme as matrix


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

    def test_console_window_measurements_require_all_phases_and_retain_diagnostic_flags(self):
        rows = []
        for n in (1, 2):
            for phase in ("poll", "fixed", "switch", "minimized", "panic", "assets"):
                rows.append(dict(consoles=n, phase=phase,
                    io=dict(syncAudioReads={"panic":6,"assets":2}.get(phase,0),
                            fullEdgeSetInWindow=False,otherSyncAudioReads=0),
                    consoleBounds={str(i):"minimized" for i in range(n)},
                    panicMs=dict(observed=dict(n=6,max=27)), assetChecks=dict(restored=True,completed=1)))
        report = dict(review=[], rows=rows, layout="windows", withStudio=True,
                      windowsByPage=dict(stage=1, admin=2, second=3))
        def status():
            return matrix.assess_console(dict(success=True, metrics=dict(consoleLoad=report)))[0]
        self.assertEqual(status(), "passed")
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
                            dress=dict(status="passed", full30Minutes=True))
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
        self.actions["dress"] = dict(status="passed",full30Minutes=True,milestones=[
            dict(scene="camera",elapsed=130,output=["live"],graph=dict(maxReportedGlitches=1))])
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
