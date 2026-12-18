"""Offline regression checks. No services, media, or browser required."""
import unittest
from types import SimpleNamespace

from concurrent.futures import ThreadPoolExecutor
import threading
import time

from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
added_path = str(HERE) not in sys.path
if added_path:
    sys.path.insert(0, str(HERE))
try:
    from soak import check, read_counters
    from soak_gpu import usage
    from soak_metrics import dist, frames, playback, summarize, process_group
finally:
    if added_path:
        sys.path.remove(str(HERE))


class CounterTest(unittest.TestCase):
    def test_slow_counters_keep_browser_routing_on_the_test_thread(self):
        parked = threading.Event()
        released = threading.Event()
        caller = threading.get_ident()

        def probe(now):
            self.assertNotEqual(caller, threading.get_ident())
            parked.set()
            self.assertTrue(released.wait(10))
            return {"processes": 17}

        def pump(ms):
            try:
                self.assertEqual(caller, threading.get_ident())
                self.assertTrue(parked.wait(10))
            finally:
                released.set()

        page = SimpleNamespace(wait_for_timeout=pump)
        with ThreadPoolExecutor(max_workers=1) as pool:
            result = read_counters(page, pool, SimpleNamespace(sample=probe), time.perf_counter())
            self.assertEqual(result["processes"], 17)
            self.assertGreaterEqual(result["counterReadMs"], 0)
            with self.assertRaisesRegex(RuntimeError, "missing counter"):
                def fail(_):
                    raise RuntimeError("missing counter")
                read_counters(page, pool, SimpleNamespace(sample=fail), time.perf_counter())

    def test_arrival_interval_does_not_hide_an_incomplete_heartbeat(self):
        rows = [row(t) for t in (0,2,4,6)]
        rows[1]["stage"]["presence"] = [dict(ms=700, durationMs=8, status=200)]
        rows[2]["stage"]["presence"] = [dict(ms=1850, durationMs=1800, status=0)]
        rows[3]["stage"]["presence"] = [dict(ms=3900, durationMs=18, status=200)]
        result = summarize(rows, "face", set(), set())["presence"]
        self.assertEqual(result["requestMs"]["max"], 1800)
        self.assertEqual(result["intervalMs"]["max"], 2050)
        self.assertEqual(result["incomplete"], 1)


class ProcessGrouping(unittest.TestCase):
    def test_venv_child_process_and_studio_subprocesses_belong_to_their_service(self):
        parents = {91:81, 81:71, 71:1, 31:21, 21:1, 1:0, 44:45, 45:44}
        services = {71:"vc", 21:"studio"}
        group = lambda pid:process_group(pid,parents,services,1)
        self.assertEqual(group(91), "vc")
        self.assertEqual(group(71), "vc")
        self.assertEqual(group(31), "studio")
        self.assertEqual(group(1), "runner")
        self.assertEqual(group(44), "browserAndTools")
        self.assertEqual(group(404), "browserAndTools")


def chunk():
    return dict(frames=[16.6,16.7,16.7], elapsedMs=50, firstMs=1, tailMs=2,
                hidden=False, changes=[], routes=[], worker=[], tracking=[], renders=[],
                cameraTracks=1, cameraOpens=1,
                output=dict(primary=True, state="running", routes=1, mic=1, cards=10, highlights=0))


def row(t):
    stage = chunk()
    stage["renders"] = [dict(mode="face", fps=60, p95=17)]
    stage["worker"] = [dict(vcMs=7, glitches=0)]
    stage["tracking"] = [dict(frameAgeMs=24, fps=30, faceFps=30, faceAgeMs=None, dropped=1)]
    load = dict(cpuPercent=10, rssMiB=100+t)
    if t:
        load["gpuPeakEnginePercent"] = 7
    return dict(t=t, stage=stage, rig=chunk(), load=load,
                mode="face", pendingMode=None, live="on", active=None, failed=False,
                ok=True, video=False, stageMode="award", page=0,
                health=dict(connected=True, rigReady=True, audioReady=True, cameraActive=True))


class Metrics(unittest.TestCase):
    def test_gpu_only_counts_our_share_of_each_physical_engine(self):
        def item(pid, engine, value):
            name = f"pid_{pid}_luid_0x00000000_0x12345678_phys_0_eng_{engine}_engtype_3D"
            return SimpleNamespace(name=name, status=0, percent=value)

        counters = [item(10,1,20),item(11,1,15),item(10,2,30),item(99,1,60)]
        self.assertEqual(usage(counters,{10,11}), dict(gpuProcesses=2,gpuEngines=2,
                         gpuPeakEnginePercent=35,gpu3DPercent=35))
        self.assertEqual(usage(counters,{12}), {})

    def test_gpu_missing_is_not_zero(self):
        errors, review = set(), set()
        rows = [row(0),row(2)]
        rows[-1]["load"].pop("gpuPeakEnginePercent")
        result = summarize(rows, "face", errors, review)
        self.assertIn("GPU sampling unavailable", review)
        self.assertNotIn("gpuPeakEnginePercent", result["load"])
        self.assertEqual(result["gpuMissingSamples"], 1)

    def test_available_memory_is_separate_from_process_load_and_not_invented(self):
        rows = [row(t) for t in (0, 2, 4, 6)]
        self.assertNotIn("hostAvailableMiB", summarize(rows, "face", set(), set())["load"])
        for r, value in zip(rows, [1428.2, 209.5, 321.1]):
            r["load"]["hostAvailableMiB"] = value
        result = summarize(rows, "face", set(), set())
        sample = result["load"]["hostAvailableMiB"]
        self.assertEqual((sample["n"], sample["min"], sample["atSeconds"]), (3, 209.5, 2))
        self.assertEqual(result["delta"]["load_rssMiB"], 3)

    def test_intervals_not_window_averages(self):
        metric = frames([{"frames":[10]*99}, {"frames":[110]}])
        self.assertEqual((metric["p95"], metric["p99"], metric["max"]), (10,10,110))
        self.assertEqual(metric["over100ms"], 1)
        self.assertEqual(metric["fps"], 90.91)
        self.assertEqual(dist([None]), {"n":0})

    def test_tracking_absence_and_memory_growth(self):
        errors, review = set(), set()
        rows = [row(t) for t in (0,2,4,6)]
        for item in rows:
            check(item, "face", 1, errors)
        result = summarize(rows, "face", errors, review)
        self.assertEqual((errors, review), (set(),set()))
        self.assertEqual(result["camera"]["faceAgeMs"]["missing"], 3)
        self.assertIsNone(result["camera"]["faceAgeMs"]["last"])
        self.assertEqual(result["camera"]["dropped"], 1)
        self.assertEqual(result["delta"]["load_rssMiB"], 3)

    def test_review_is_distinct_from_functional_failure(self):
        errors, review = set(), set()
        rows = [row(0),row(2),row(4)]
        rows[1]["stage"]["frames"].append(150)
        rows[1]["stage"]["worker"][0]["glitches"] = 2
        rows[2]["stage"]["worker"][0]["glitches"] = 2
        rows[2]["stage"]["tracking"][0]["frameAgeMs"] = 500
        result = summarize(rows, "face", errors, review)
        self.assertFalse(errors)
        self.assertIn("stage stalled over 100 ms", review)
        self.assertEqual(result["glitches"], 2)
        self.assertEqual(result["camera"]["frameAgeMs"]["over250ms"], 1)

    def test_transient_mode_and_camera_change(self):
        errors = set()
        sample = row(2)
        sample["rig"]["changes"] = [{"mode":"manual"}, {"mode":"face"}]
        sample["rig"]["cameraOpens"] = 2
        check(sample,"face",1,errors)
        self.assertEqual(errors, {"unexpected mode change","unexpected camera restart"})

    def test_routes_and_post_gain_signal(self):
        log = dict(media=[], levels=[dict(ms=25, audible=True)], events=[
            dict(ms=10, cueId=1, sse=True, type="play"),
            dict(ms=20, cueId=1, event="started", durationMs=100),
            dict(ms=125, cueId=1, event="ended")])
        routes = [dict(action="connect", kind="clip", count=1), dict(action="disconnect", kind="clip", count=0)]
        errors = set()
        result = playback(log, routes, "manual", errors)
        self.assertFalse(errors)
        self.assertEqual(result["commandToSignalMs"]["p50"], 15)
        self.assertEqual(result["clipEndDriftMs"]["p50"], 5)
        routes[0]["count"] = 2
        log["levels"] = []
        playback(log, routes, "manual", errors)
        self.assertIn("overlapping, wrong or unreleased audio route", errors)
        self.assertIn("no observed post-gain signal for a cue", errors)


if __name__ == "__main__":
    unittest.main()
