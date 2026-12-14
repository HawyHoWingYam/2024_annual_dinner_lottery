"""Isolated LLVC rehearsal launch. Report durations only, never input, output or model state."""
import itertools
import json
from pathlib import Path
import sys
from time import perf_counter_ns, time_ns

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/"server/scripts"))


def main():
    import live_voice
    from contextlib import contextmanager

    real_task = live_voice.live_audio_task
    session = itertools.count(1)
    current = None
    last = None

    @contextmanager
    def task():
        nonlocal current, last
        with real_task() as registered:
            current, last = next(session), None
            try:
                yield registered
            finally:
                if last:
                    print(json.dumps(last), flush=True)
                current, last = None, None

    class MeasuredStream(live_voice.Stream):
        sequence = 0
        peak = 0.0

        def convert(self, pcm):
            nonlocal last
            if current is None:
                return super().convert(pcm)  # Startup probes are not sessions.
            self.sequence += 1
            start = perf_counter_ns()
            result = super().convert(pcm)
            cost = (perf_counter_ns()-start)/1e6
            self.peak = max(self.peak, cost)
            # One heartbeat per second plus any call exceeding one input block.
            last = dict(convertMs=round(cost,3), peakMs=round(self.peak,3),
                        seq=self.sequence, stream=current, ms=time_ns()//1_000_000)
            if self.sequence == 1 or self.sequence % 38 == 0 or cost >= 1000*self.n/live_voice.RATE:
                print(json.dumps(last), flush=True)
                last = None
                self.peak = 0.
            return result

    if not __debug__ or sys.argv[1::2] != ["--port", "--stage-port"] or len(sys.argv) != 5:
        raise ValueError("Use the isolated live_switch.py runner")
    live_voice.live_audio_task = task
    live_voice.Stream = MeasuredStream
    live_voice.main()


if __name__ == "__main__":
    main()
