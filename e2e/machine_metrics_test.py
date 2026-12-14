"""Machine report checks using only temporary synthetic summaries."""
import json
from pathlib import Path
import tempfile
import unittest

if __package__:
    from . import machine_metrics as metrics
else:
    import machine_metrics as metrics


class MachineMetricsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="machine-metrics-TEST-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()

    def write(self, file, data):
        path = self.root / file
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data), encoding="utf-8")
        return path

    def plan(self, **states):
        return self.write("programme.json", dict(cases=[
            dict(case=key, status=value, notes=["PRIVATE-MARKER"], log="PRIVATE-MARKER")
            for key, value in states.items()], notRun=["PRIVATE-MARKER"]))

    def summary(self, path, **measurements):
        return self.write(path + "/summary.json", dict(success=True, errors=[], metrics=measurements,
                                                       event="PRIVATE-MARKER"))

    def report(self):
        data = metrics.build_metrics(self.root)
        text = json.dumps(data, allow_nan=False)
        self.assertNotIn("PRIVATE-MARKER", text)
        self.assertNotIn(str(self.root), text)
        self.assertEqual(set(data), {"schema","cases","soak","tracked","latency","motion","lipsync","dress"})
        self.assertEqual(data["schema"], 2)
        self.assertEqual(tuple(data["cases"]), metrics.programme.LOCAL_SHOW)
        self.assertTrue(set(data["cases"].values()) <= set(metrics.STATES))
        for group in ("soak", "tracked"):
            for row in data[group].values():
                self.assertEqual(set(row), {"status","seconds","stageFps","rigFps","p95","p99","max","cpu95",
                                            "rss95","glitches","drops","togetherPct","maxSpacingMs","gpu95","gapMs"})
                self.assertIn(row["status"], metrics.STATES)
                self.assertTrue(all(type(v) in (int,float) or v is None for k,v in row.items() if k != "status"))
        return data

    def test_missing_and_malformed_programme_never_reuse_stray_results(self):
        self.summary("stage", final=True)
        self.summary("dress", dress=dict(elapsedSeconds=1801, loops=1))
        for raw in ("", "[]", "{}", '{"cases": {}}'):
            self.assertEqual(set(self.report()["cases"].values()), {"missing"})
            (self.root / "programme.json").write_text(raw, encoding="utf-8")
        self.assertEqual(self.report()["dress"], dict(seconds=None,loops=None,gaps=None))

    def test_partial_programme_and_standalone_exits(self):
        self.plan(stage="passed", video="review", recovery="passed", concurrency="passed",
                  listening_test="passed", review_browser="blocked", dress="interrupted",
                  soak="blocked", **{"../PRIVATE-MARKER":"passed"})
        self.summary("stage", final=True)
        self.summary("video", final=True)
        self.write("concurrency/summary.json", dict(success=False, errors=["PRIVATE-MARKER"]))
        data = self.report()
        self.assertEqual({k:v for k,v in data["cases"].items() if v != "missing"},
                         dict(stage="passed",video="review",concurrency="failed",listening_test="passed",
                              review_browser="blocked",dress="failed",soak="blocked"))
        self.assertEqual({r["status"] for r in data["soak"].values()}, {"blocked"})
        self.assertIsNone(data["dress"]["gaps"])

    def test_original_failure_and_duplicate_cases_never_become_passes(self):
        self.write("programme.json", dict(cases=[dict(case="stage",status="failed"),
                                                dict(case="show",status="passed",returnCode=7),
                                                dict(case="review_browser",status="PRIVATE-MARKER"),
                                                dict(case="video",status="passed"),
                                                dict(case="video",status="passed")]))
        for name in ("stage","show","video"):
            self.summary(name, final=True)
        cases = self.report()["cases"]
        self.assertEqual({cases[k] for k in ("video","show","stage","review_browser")}, {"failed"})

    def test_dress_rechecks_legacy_counters_and_ignores_clips(self):
        self.plan(dress="passed")
        graph = dict(maxReportedGlitches=0, queueDrops=0, maxGapMs=0)
        def entry(kind, fields):
            return dict(scene="PRIVATE-MARKER", elapsed=10, output=[kind], graph=fields)

        def check(status, gaps):
            self.summary("dress", dress=dress)
            data = self.report()
            self.assertEqual(data["cases"]["dress"], status)
            self.assertEqual(data["dress"], dict(seconds=1803.92, loops=37, gaps=gaps))

        dress = dict(status="passed", elapsedSeconds=1803.92, loops=37, full30Minutes=True,
                     milestones=[entry("name", dict(maxReportedGlitches=7)), entry("live", graph),
                                 entry("live", dict(graph))])
        check("passed", 0)
        graph.update(maxReportedGlitches=1)
        check("review", 1)
        dress["milestones"][2]["graph"]["maxReportedGlitches"] = 2
        check("review", 3)
        del graph["maxReportedGlitches"]
        check("review", None)
        dress.update(full30Minutes=False)
        check("failed", None)

    @staticmethod
    def mode(mode):
        stage = dict(n=100, fps=60.1, p95=17, p99=25, max=40, over100ms=0)
        rig = dict(stage, fps=59.5, p95=20, p99=22, max=100)
        return dict(mode=mode, status="ok", errors=[], review=[], seconds=300, elapsed=300.25,
                    stage=stage, rig=rig, glitches=0, queueDrops=0, maxGapMs=0, pageTurns=1,
                    load=dict(cpuPercent=dict(n=12,p95=18.3), rssMiB=dict(n=12,p95=2400)))

    def test_worst_side_per_metric_and_optional_conversion(self):
        self.plan(soak="passed")
        modes = {m:self.mode(m) for m in metrics.MODES}
        self.summary("soak", soak=modes)
        data = self.report()
        self.assertEqual(data["cases"]["soak"], "passed")
        self.assertEqual(data["soak"]["live"], dict(status="passed",seconds=300.25,stageFps=60.1,
            rigFps=59.5,p95=20,p99=25,max=100,cpu95=18.3,rss95=2400,glitches=0,drops=0,gpu95=None,gapMs=0,
            togetherPct=None,maxSpacingMs=None))
        for mode in ("manual","auto"):
            self.assertIsNone(data["soak"][mode]["glitches"])
            self.assertIsNone(data["soak"][mode]["drops"])

        modes["upper"]["stage"]["fps"] = 59.4
        modes["live"]["settings"] = "PRIVATE-MARKER"
        modes["live"]["glitches"] = 1
        modes["full"]["queueDrops"] = 3
        modes["face"]["rig"]["p95"] = 20.1
        modes["manual"]["stage"]["max"] = 100.1
        self.summary("soak", soak=modes)
        data = self.report()
        self.assertEqual(data["cases"]["soak"], "review")
        self.assertEqual([k for k,v in data["soak"].items() if v["status"]=="passed"], ["auto"])

    def test_optional_gpu_samples_and_actual_stream_gaps_are_separate(self):
        self.plan(soak="passed")
        modes = {m:self.mode(m) for m in metrics.MODES}
        modes["face"]["load"]["gpuPeakEnginePercent"] = dict(n=5,p95=17.6)
        modes["face"]["maxGapMs"] = 60
        modes["manual"]["load"]["gpuPeakEnginePercent"] = dict(n=0,p95=0)
        self.summary("soak", soak=modes)
        rows = self.report()["soak"]
        self.assertEqual((rows["face"]["status"], rows["face"]["gapMs"], rows["face"]["gpu95"]),
                         ("review",60,17.6))
        self.assertIsNone(rows["manual"]["gpu95"])
        self.assertIsNone(rows["manual"]["gapMs"])

    def test_malformed_numbers_are_never_exported_or_treated_as_zero(self):
        self.plan(soak="passed")
        mode = self.mode("face")
        mode["stage"]["p99"] = float("inf")
        mode["rig"]["fps"] = float("nan")
        mode.update(queueDrops=False, glitches="PRIVATE-MARKER")
        mode["load"].update(cpuPercent=dict(p95=-4), rssMiB=dict(n=0,p95=0))
        self.summary("soak", soak={"face":mode})
        data = self.report()
        self.assertEqual(data["cases"]["soak"], "failed")
        self.assertEqual(data["soak"]["full"]["status"], "missing")
        face = data["soak"]["face"]
        self.assertEqual(face["status"], "failed")
        for k in ("p99","rigFps","cpu95","rss95","drops","glitches"):
            self.assertIsNone(face[k])

    def test_tracked_matches_side_summaries_and_time_window(self):
        self.plan(tracked_soak="passed")
        dest = "tracked_soak/results/"
        runs = {}

        def save():
            self.write(dest+"tracked.json", dict(synthetic=True, role="male_host", fixture="d"*64, runs=runs))
            for mode, row in runs.items():
                self.summary(dest + mode, tracked=row)

        for mode, keys in metrics.programme.TARGETS.items():
            row = runs[mode] = self.mode(mode)
            regions = {k:95 if k in keys else 0 for k in metrics.programme.CHANNELS}
            row.update(raw=f"soak-{mode}.jsonl", stream=dict(workerSamples=12,peak=1),
                       audio=dict(maxInputs=1,started=1,ended=1,connections=1),
                       visibility=dict(required=keys,regions=regions,ticks=100,together=95,
                                       togetherPct=95,maxSpacingMs=1000,rearm=0))
            raw = [dict(run=mode,seconds=300),dict(t=0,stage={},rig={}),dict(t=300.25,stage={},rig={})]
            folder = self.root / dest / mode
            folder.mkdir(parents=True)
            (folder / row["raw"]).write_text("\n".join(map(json.dumps,raw)), encoding="utf-8")
        save()
        self.assertEqual(self.report()["cases"]["tracked_soak"], "passed")
        runs["full"]["visibility"].update(together=94,togetherPct=94,maxSpacingMs=1001)
        save()
        data = self.report()
        self.assertEqual(data["cases"]["tracked_soak"], "review")
        self.assertEqual(data["tracked"]["full"]["togetherPct"], 94)
        self.assertEqual(data["tracked"]["full"]["maxSpacingMs"], 1001)
        runs["full"].update(seconds=120,elapsed=120.1)
        save()
        self.assertEqual(self.report()["tracked"]["full"]["status"], "failed")
        self.summary(dest + "face", tracked={})
        self.assertEqual(self.report()["tracked"]["face"]["status"], "failed")

    def test_latency_and_lipsync_use_the_right_distributions(self):
        self.plan(latency="passed", lipsync="passed")
        voices = {k:dict(status="ok", steadyMs=dict(n=24,p95=150), missing=0, glitches=0, outputLatencyMs=42,
                         browserEstimatedOutputMs=dict(n=29,p95=52)) for k in metrics.programme.VOICES}
        sync = dict(status="ok", name=dict(openVsSignalMs=dict(n=20,absP95=80)),
                    live=dict(openVsSignalMs=dict(n=20,absP95=35), pulseOpenMs=dict(absP95=70)))

        def save():
            self.summary("latency", latency=dict(voices=voices))
            self.summary("lipsync", lipsync=sync)
            return self.report()
        data = save()
        self.assertEqual(data["cases"]["latency"], "passed")
        self.assertEqual(data["cases"]["lipsync"], "passed")
        self.assertEqual(data["latency"]["male_host"], dict(p95=150,missing=0,glitches=0,browserOutput=52))
        self.assertEqual(data["lipsync"], dict(name=80, live=35))
        voices["male_host"]["steadyMs"]["p95"] = 150.1
        sync["name"]["openVsSignalMs"]["absP95"] = 80.1
        data = save()
        self.assertEqual(data["cases"]["latency"], "review")
        self.assertEqual(data["cases"]["lipsync"], "review")
        voices["female_lively"]["steadyMs"]["n"] = 19
        voices["male_host"]["browserEstimatedOutputMs"] = dict(n=0)
        del sync["live"]["openVsSignalMs"]
        data = save()
        self.assertEqual(data["cases"]["latency"], "failed")
        self.assertEqual(data["cases"]["lipsync"], "failed")
        self.assertIsNone(data["latency"]["male_host"]["browserOutput"])
        self.assertIsNone(data["lipsync"]["live"])

    def test_motion_keeps_measured_values_on_failed_run(self):
        self.plan(motion_path="passed")
        self.summary("motion_path/results", motion=dict(times=dict(signalMs=dict(p95=203),frameMs=dict(p95=20)),
                                                       missed=1))
        data = self.report()
        self.assertEqual(data["cases"]["motion_path"], "failed")
        self.assertEqual(data["motion"], dict(p95=203,missed=1))


if __name__ == "__main__":
    unittest.main()
