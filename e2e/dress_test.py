"""Offline A18 checks. Does not start a browser or open a device."""

import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

from dress import Dress, check_fixture, check_output, check_records, check_routes, run_dress


VOICE = "male_host"


def audio(kinds):
    events, levels, routes = [], [], []
    for i, kind in enumerate(kinds):
        cid, t = str(i), i * 1200
        live = kind == "live"
        events.append(dict(ms=t, type="live-start" if live else "play", cueId=cid, voiceId=VOICE, name=kind == "name"))
        events.append(dict(ms=t + 30, event="live-started" if live else "started", cueId=cid))
        levels.extend([dict(ms=t + 130, audible=True), dict(ms=t + 950, audible=False)])
        if live:
            events.append(dict(ms=t + 980, type="live-end", cueId=cid))
        if kind == "panic":
            events.append(dict(ms=t + 1000, event="muted"))
        else:
            events.append(dict(ms=t + 1000, event="live-ended" if live else "ended", cueId=cid))
        for action, count in (("connect", 1), ("disconnect", 0)):
            routes.append(dict(action=action, count=count, kind="live" if live else "clip"))
    sample = dict(output=dict(primary=True, state="running", mic=0, routes=0), routes=routes, worker=[])
    return events, levels, sample


class DressChecks(unittest.TestCase):
    def test_short_and_full_runs_keep_one_stage_finish_the_core_and_limit_draws(self):
        class Timeline(Dress):
            def __init__(self, show):
                super().__init__(show)
                self.actions = []
                self.clock = 0

            def elapsed(self):
                return self.clock

            def record(self, *args, **kwargs):
                self.actions.append(args[0] if args else "camera")
                self.clock += 15

            def draw(self, prize, count, redraw=False):
                self.summary["rounds"].append((prize, count, redraw))
                self.record(prize)

            def void(self):
                self.record("void")

            def interlude(self):
                self.record("video")

            def fallback(self):
                self.record("fallback")

            select = award = interact = insert = record
            mark = MagicMock()

        for seconds in (60, 1800):
            with self.subTest(seconds=seconds), tempfile.TemporaryDirectory() as out:
                show = MagicMock(out=Path(out), measurements={})
                show.args = SimpleNamespace(seconds=seconds, normal=True, mic_wav="public.wav")
                show.pages = dict(admin=show.admin, stage=show.stage)
                show.extra_pages.side_effect = lambda: show.pages.update(second=show.assistant, preview=show.preview)
                show.api.return_value = dict(director=dict(mode="auto", stage=dict(rigReady=True, cameraActive=False)))
                show.preload_tracking.return_value = 650
                timeline = Timeline(show)
                with patch("dress.check_fixture", return_value=({}, {})):
                    timeline.run()
                show.preload_tracking.assert_called_once_with()
                self.assertEqual(timeline.summary['preloadMs'], 650)
                show.extra_pages.assert_called_once()
                self.assertEqual(timeline.summary["rounds"], [("P3", 10, False), ("P3", 1, True), ("P2", 1, False)])
                self.assertEqual(timeline.actions[:4], ["P3", "void", "P3", "B1"])
                self.assertIn("A1", timeline.actions)
                self.assertIn("fallback", timeline.actions)
                self.assertIn("countdown", timeline.actions)
                self.assertGreaterEqual(timeline.elapsed(), seconds)
                self.assertEqual(timeline.summary["full30Minutes"], seconds == 1800)
                self.assertEqual(timeline.summary["loops"] > 0, seconds == 1800)

    def test_real_voice_pack_or_unrecognised_origin_is_rejected_before_any_api_call(self):
        with tempfile.TemporaryDirectory(prefix="mc-e2e-") as folder:
            show = MagicMock(temp=folder, url="https://example.invalid")
            show.args = SimpleNamespace(suite="dress", seconds=60)
            with self.assertRaises(RuntimeError):
                check_fixture(show)
            show.url = "http://127.0.0.1:12345"
            Path(folder, "synthetic.only").write_text("isolated", encoding="utf-8")
            Path(folder, "demo-voices").write_text("other", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                check_fixture(show)
            show.api.assert_not_called()

    def test_valid_slot_can_be_reassigned_only_after_void(self):
        records = [dict(recordId=i, participantId=i, prizeId="P3", slotIndex=i, status="VALID") for i in range(10)]
        check_records(records, 10, 0)
        records.append(dict(records[2], participantId=10, recordId=10))
        with self.assertRaises(AssertionError):
            check_records(records, 11, 0)
        records[2]["status"] = "VOIDED"
        check_records(list(reversed(records)), 10, 1)
        records[-1]["participantId"] = 1
        with self.assertRaises(AssertionError):
            check_records(records, 10, 1)

    def test_name_and_mic_handoff_requires_every_accepted_cue_and_post_gain_signal(self):
        expected = ["name"] * 3 + ["live"] + ["name"] * 7
        events, levels, sample = audio(expected)
        check_output(events, levels, expected, VOICE)
        self.assertEqual(check_routes(sample, expected)["peak"], 1)
        with self.assertRaises(AssertionError):
            check_output(events, levels[:6] + levels[8:], expected, VOICE)
        with self.assertRaises(AssertionError):
            check_output(events[:-1], levels, expected, VOICE)
        with self.assertRaises(AssertionError):
            check_output(events, levels, ["name"] * 10, VOICE)

    def test_live_route_preserves_missing_reports_and_transient_starvation_for_review(self):
        _, _, sample = audio(["live"])
        self.assertIn("review", check_routes(sample, ["live"]))
        sample["worker"] = [dict(sessionId=1, glitches=0, maxGapMs=0, queueDrops=0)]
        self.assertIn("review", check_routes(sample, ["live"]))
        sample["worklet"] = [dict(sessionId=1, reason="started"),
                             dict(**sample["worker"][0], final=True, reason="final", startupLateMs=0,
                                  maxTripMs=17, totalGapMs=0, gapCount=0, clockFrame=48000, sampleRate=48000)]
        for field in ("queueDrops", "maxGapMs"):
            last = sample["worker"][0].pop(field)
            self.assertIn("review", check_routes(sample, ["live"]))
            sample["worker"][0][field] = last
        final = sample["worklet"][-1]
        for field in ("startupLateMs", "queueDrops", "totalGapMs", "maxGapMs", "sessionId"):
            final[field] += 1
            self.assertIn("review", check_routes(sample, ["live"]))
            final[field] -= 1
        self.assertNotIn("review", check_routes(sample, ["live"]))
        sample["worker"].insert(0, dict(sessionId=1, glitches=1, maxGapMs=2.5, queueDrops=0, peakMs=77))
        result = check_routes(sample, ["live"])
        self.assertIn("review", result)
        self.assertEqual((result["maxReportedGlitches"], result["maxGapMs"], result["peakMs"]), (1,2.5,77))
        self.assertEqual(result["telemetry"], sample["worker"])

    def test_playout_stats_detect_real_deltas_without_misreporting_unsupported_browsers(self):
        _,_,sample = audio(["name"])
        out = check_routes(sample, ["name"])
        self.assertEqual(out["playout"], [{"status":"unsupported"}])
        for i, route in enumerate(sample["routes"]):
            route["playout"] = dict(context=4, totalMs=1000*i, fallbackMs=7, fallbackEvents=2)
        self.assertNotIn("review", check_routes(sample, ["name"]))
        end = sample["routes"][1]["playout"]
        for field in ("context", "fallbackMs", "fallbackEvents"):
            end[field] += 1
            self.assertIn("review", check_routes(sample, ["name"]))
            end[field] -= 1
        end["fallbackEvents"] = 1
        self.assertIn("review", check_routes(sample, ["name"]))

    def test_live_cannot_start_while_a_name_is_active(self):
        events, levels, sample = audio(["name", "live"])
        events[2], events[3] = events[3], events[2]
        with self.assertRaises(AssertionError):
            check_output(events, levels, ["name", "live"], VOICE)
        sample["routes"][1], sample["routes"][2] = sample["routes"][2], sample["routes"][1]
        with self.assertRaises(AssertionError):
            check_routes(sample, ["name", "live"])

    def test_open_mic_and_repeated_output_are_rejected(self):
        events, levels, sample = audio(["clip", "clip"])
        sample["output"]["mic"] = 1
        with self.assertRaises(AssertionError):
            check_routes(sample, ["clip", "clip"])
        events[3]["cueId"] = events[0]["cueId"]
        with self.assertRaises(AssertionError):
            check_output(events, levels, ["clip", "clip"], VOICE)

    def test_wrong_voice_or_failed_ack_does_not_pass(self):
        events, levels, _ = audio(["clip"])
        with self.assertRaises(AssertionError):
            check_output(events, levels, ["clip"], "female_lively")
        events.insert(1, dict(ms=1, event="failed"))
        with self.assertRaises(AssertionError):
            check_output(events, levels, ["clip"], VOICE)

    def test_panic_requires_mute_instead_of_natural_end(self):
        events, levels, _ = audio(["panic"])
        check_output(events, levels, ["panic"], VOICE)
        with self.assertRaises(AssertionError):
            check_output(events, levels, ["clip"], VOICE)
        with self.assertRaises(AssertionError):
            check_output(events, levels, [], VOICE)

    def test_failure_is_recorded_and_propagated(self):
        with tempfile.TemporaryDirectory() as folder:
            show = SimpleNamespace(out=Path(folder), errors=[], measurements={},
                                   args=SimpleNamespace(seconds=60, normal=True, mic_wav=None))
            with patch.object(Dress, "run", side_effect=AssertionError("test fault")):
                with self.assertRaisesRegex(AssertionError, "test fault"):
                    run_dress(show)
            data = json.loads(Path(folder, "dress.json").read_text(encoding="utf-8"))
            self.assertEqual(data["status"], "failed")
            self.assertFalse(data["full30Minutes"])
            self.assertIn("test fault", data["errors"][0]["message"])


if __name__ == "__main__":
    unittest.main()
