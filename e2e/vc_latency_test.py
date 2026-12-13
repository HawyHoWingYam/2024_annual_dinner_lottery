"""Offline A07 checks for onset selection and missed samples."""
import unittest

from vc_latency import analyze, measure


def timeline(delays):
    markers = [200+i*900 for i in range(len(delays))]
    samples = []
    for start, delay in zip(markers,delays):
        for t in range(-100,800,5):
            loud = delay is not None and delay <= t < delay+80
            samples.append([start+t,.075 if loud else 0])
    return dict(markers=markers,samples=samples,ended=True,state="running",primeMs=250,
                baseLatencyMs=10,outputLatencyMs=42,
                routes=[dict(active=False, workletInputs=1, limiterInputs=1)],
                health=[dict(live="on",connected=True,audioReady=True,glitches=0,audioLatencyMs=52)])


class Latency(unittest.TestCase):
    def test_warmup_and_output_estimate_are_reported_separately(self):
        result = analyze(timeline([250,250]+[130]*24))
        self.assertEqual(result["steadyMs"], dict(n=24,p50=130,p95=130,max=130))
        self.assertEqual(result["includingWarmupMs"]["p95"], 250)
        self.assertEqual(result["browserEstimatedOutputMs"]["p50"], 52)
        self.assertEqual(result["status"], "review")

    def test_high_latency_is_retained(self):
        result = analyze(timeline([120]*23+[270,410,650]))
        self.assertEqual(result["steadyMs"]["n"], 24)
        self.assertEqual(result["steadyMs"]["p95"], 410)
        self.assertEqual(result["steadyMs"]["max"], 650)
        self.assertEqual(result["missing"], 0)

    def test_isolated_noise_is_not_an_onset(self):
        trace = timeline([150])
        trace["samples"][30][1] = .01
        result = measure(trace["markers"],trace["samples"])[0]
        self.assertEqual(result["latencyMs"], 150)
        self.assertEqual(result["samplingGapMs"], 5)

    def test_no_output_and_loud_baseline_are_missing(self):
        trace = timeline([120]*21+[None]*5)
        trace["samples"][360][1] = .1
        result = analyze(trace)
        self.assertEqual(result["observations"][2]["missing"], "baseline not quiet")
        self.assertEqual(result["observations"][-1]["missing"], "no sustained output")
        self.assertEqual(result["missing"], 6)
        self.assertEqual(result["status"], "failed")

    def test_duplicate_route_fails_at_low_latency(self):
        trace = timeline([115]*26)
        trace["routes"][0]["limiterInputs"] = 2
        self.assertEqual(analyze(trace)["status"], "failed")


if __name__ == "__main__":
    unittest.main()
