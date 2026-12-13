"""Offline A11 traces with known audio and draw offsets. No browser needed."""
import math
import unittest

from lipsync import analyze, correlate, measure, quiet_openings, timing


def trace(delay=32):
    audio = dict(levels=[], markers=[], baseLatencyMs=10, outputLatencyMs=42)
    rig = dict(draws=[], cues=[])
    voices = {}
    for i in range(40):
        key = str(i)
        live = bool(i%2)
        base = 1000*i
        voices[key] = "male_host" if i < 20 else "female_lively"
        marks = ["live-started","live-ended"] if live else ["started","ended"]
        audio["markers"].extend([dict(id=key,event=marks[0],ms=base),
                                 dict(id=key,event=marks[1],ms=base+800)])
        cue = dict(id=key, live=live, status="interrupted" if live else "ended",
                   frames=[[base+108,.5],[base+308,0]])
        rig["cues"].append(cue)
        for t in range(0,1000,4):
            level = .5 if 100 <= t < 300 or 520 <= t < 700 else 0
            audio["levels"].append([base+t,level])
            if t%16 == 4:
                visible = 100+delay <= t < 300+delay or 520+delay <= t < 700+delay
                rig["draws"].append([base+t,.6 if visible else 0,int(visible)])
    return audio, rig, voices


class LipSync(unittest.TestCase):
    def test_real_submission_time_not_start_ack(self):
        audio, rig, voices = trace()
        rows, stats = analyze(audio, rig, voices)
        self.assertEqual(stats["status"], "ok")
        self.assertEqual(stats["name"]["openVsSignalMs"]["p50"], 32)
        self.assertEqual(stats["live"]["firstFrameVsSignalMs"]["p50"], 8)
        self.assertEqual(rows[0]["openVsFrameMs"], 24)
        self.assertEqual(stats["live"]["pulses"], 40)
        self.assertEqual(stats["live"]["noClose"], 0)
        self.assertEqual(stats["quiet"]["openDraws"], 0)

    def test_excess_lag_is_reported(self):
        _, stats = analyze(*trace(112))
        self.assertEqual(stats["status"], "review")
        self.assertIn("live first opening p95 above 80 ms",stats["review"])
        self.assertEqual(stats["name"]["openVsSignalMs"]["absP95"], 112)

    def test_no_signal_is_missing_not_perfect_sync(self):
        cue = dict(id="1",live=True,frames=[[1,0]])
        record = measure(cue, "male_host", 0, 100, [[1,0]], [[1,0,0]])
        self.assertNotIn("openVsSignalMs",record)
        self.assertEqual(timing([None]),{"n":0})

    def test_silence_allows_a_natural_close(self):
        levels = [[0,.5],[40,0],[160,0],[175,0]]
        draws = [[40,.4,1],[165,.4,1],[175,0,0]]
        silent = quiet_openings(levels,draws)
        self.assertEqual(silent["sampledDraws"], 2)
        self.assertEqual(silent["openDraws"], 1)

    def test_merged_pulses_do_not_count_as_two_openings(self):
        cue = dict(id="1",live=True,frames=[[1,.4]])
        levels = [[0,0],[8,.4],[60,0],[90,.3],[100,.1],[130,0]]
        draws = [[0,0,0],[16,.5,1],[96,.3,1],[144,0,0]]
        result = measure(cue,"female_lively",0,140,levels,draws)
        self.assertEqual([p["openMs"] for p in result["pulses"]], [8,None])
        self.assertTrue(result["pulses"][1]["visible"])

    def test_correlation_and_direction(self):
        def wave(t):
            return (math.sin(t*.011)+2)*.25
        samples = [(t,wave(t)) for t in range(0,1200,2)]
        draws = [(t,math.sqrt(wave(t-38)),1) for t in range(0,1200,16)]
        self.assertEqual(correlate(samples, draws), (38,1))
        self.assertEqual(timing([-100,-42,8])["p50"], -42)
        self.assertEqual(timing([-100,-42,8])["absP95"], 100)


if __name__ == "__main__":
    unittest.main()
