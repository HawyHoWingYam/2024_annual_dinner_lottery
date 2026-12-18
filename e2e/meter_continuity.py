"""Force a counter stall during synthetic browser traffic. No production services or devices."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import time
from types import SimpleNamespace

from rehearsal import ROOT, Show
from soak import read_counters


def stall(_):
    # Longer than the real 5.2 s output lease. Simulates a blocking OS query.
    time.sleep(6.3)
    return {"processes": 1}


def revoke_delay(events, start, primary_stage_id):
    revokes = [e for e in events if e.get("type") == "revoke" and e["ms"] >= start]
    assert len(revokes) == 1, revokes
    assert revokes[0].get("stageId") == primary_stage_id, revokes
    delay_ms = revokes[0]["ms"] - start
    assert 4500 <= delay_ms <= 7500, delay_ms
    return delay_ms


def trial(show):
    show.extra_pages()
    stage = show.stage
    assert not show.api()["records"] and not show.get_log("media")
    stage.wait_for_timeout(700)
    before = show.api()["director"]["stage"]
    assert before["connected"] and before["audioReady"]
    start = stage.evaluate("Date.now()")
    with ThreadPoolExecutor(max_workers=1) as pool:
        sample = read_counters(stage, pool, SimpleNamespace(sample=stall), time.perf_counter())
    after = show.api()["director"]["stage"]
    assert sample["counterReadMs"] >= 6200
    assert after["lastSeen"] and after["lastSeen"]-before["lastSeen"] >= 4000
    assert after["connected"] and after["audioReady"]
    assert not any(e.get("type")=="revoke" for e in show.get_log() if e["ms"] >= start)
    assert stage.evaluate("document.documentElement.dataset.stagePrimary==='true'")
    show.note("slow measurement with routing", ms=sample["counterReadMs"],
              confirmedInterval=after["lastSeen"]-before["lastSeen"])

    # Negative control. Freeze only the synthetic Python request router. The
    # unmodified real lease must still revoke a page that stops checking in.
    primary_stage_id = stage.evaluate("window.__stageId")
    assert isinstance(primary_stage_id, str) and primary_stage_id
    seen = show.api()["director"]["stage"]["lastSeen"]
    show.wait_mc(lambda d: d["stage"]["lastSeen"] > seen, what="fresh primary heartbeat")
    start = stage.evaluate("Date.now()")
    stall(None)
    stage.wait_for_function("since=>measurements.events.some(e=>e.type==='revoke' && e.ms>=since)", arg=start)
    delay_ms = revoke_delay(show.get_log(), start, primary_stage_id)
    assert not show.api()["records"] and not show.get_log("media") and not show.errors
    show.note("blocked synthetic router revoked", delayMs=delay_ms)
    show.measurements["meter"] = {**sample, "withoutRouterMs":delay_ms, "continuous":True}


def main():
    from playwright.sync_api import sync_playwright
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--dist", type=Path, default=ROOT / "artifacts/e2e-static")
    p.add_argument("--out", type=Path, required=True)
    args = p.parse_args()
    if (not __debug__ or args.out.resolve() != args.out.absolute() or
            args.out.resolve().parent != (ROOT/"artifacts").resolve()):
        p.error("Use a new folder directly under artifacts with Python checks enabled")
    args.out.mkdir(exist_ok=False)
    opts = SimpleNamespace(**vars(args), suite="meter", gpu="default", normal=True,
                           mic_wav=None, inference="cpu")
    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
        show, done = Show(opts, temp), False
        try:
            show.launch(pw, with_rig=False, voice=False)
            trial(show)
            done = True
        finally:
            try:
                show.report(done)
                if hasattr(show,"browser"):
                    show.browser.close()
            finally:
                show.close()


if __name__ == "__main__":
    main()
