"""A03/A04/A11. Continuous takeover at every name, with two consoles."""
import time

from stage_cases import dist


# Observe the projected pixels' source DOM in the next paint. The analyser and
# the rig acknowledge in the same wall-clock domain but neither is a PA meter.
OBSERVE = """
() => {
  const root=document.querySelector("#awardGrid");
  let previous=-1;
  measurements.highlights=[];
  function sample() {
    const index=[...root.querySelectorAll(".winner-card")]
      .findIndex(el=>el.classList.contains("is-speaking-highlight"));
    if (previous!==index) {
      measurements.highlights.push({index,ms:Date.now()});
      previous=index;
    }
    requestAnimationFrame(sample);
  }
  sample();
}
"""


def pairs(show, index, voice, waiting, since):
    events = show.get_log()[since:]
    events = events[:next(i+1 for i,e in enumerate(events) if e.get("event")=="live-ended")]
    phase = [i for i in events if i.get("event") or i.get("type") in ("play","live-start","live-end")]
    expected = ["play","started","ended","live-start","live-started","live-end","live-ended"]
    assert [e.get("event") or e["type"] for e in phase] == expected, (index,phase)
    play, start, end, mic, ready, off, quiet = phase
    assert play["voiceId"] == mic["voiceId"] == voice and play["name"]
    assert len({e["cueId"] for e in phase[:3]}) == len({e["cueId"] for e in phase[3:]}) == 1
    assert play["cueId"] != mic["cueId"] and all(a["ms"]<=b["ms"] for a,b in zip(phase,phase[1:]))
    assert end["ms"]-start["ms"] >= start["durationMs"]-55, (index, phase)
    levels = [l["ms"] for l in show.get_log("levels") if l["audible"] and play["ms"]<=l["ms"]<=end["ms"]]
    assert levels
    highlights = [h for h in show.get_log("highlights") if play["ms"]<=h["ms"]<=off["ms"] and h["index"]>=0]
    assert [h["index"] for h in highlights]==[index], (highlights, index)
    actor = [v for v in show.get_log("visuals") if v.get("id")==play["cueId"] and v.get("status")=="started"]
    assert len(actor)==1
    return dict(index=index, voice=voice, requestPendingMs=waiting, startMs=levels[0]-play["ms"],
                highlightVsAnalyserMs=highlights[0]["ms"]-levels[0],
                rigStartVsAnalyserMs=actor[0]["ms"]-levels[0],
                liveAfterEndMs=ready["ms"]-end["ms"], livePrimeMs=ready["ms"]-mic["ms"],
                stopAckMs=quiet["ms"]-off["ms"])


def run_handoffs(show, hold_ms=380):
    show.note("20 named handoffs with one and two operators")
    show.fake_mic()
    show.stage.evaluate(OBSERVE)
    samples = show.measurements["handoffs"] = []
    for voice, other in (("male_host","female_lively"),("female_lively","male_host")):
        show.control("set-role", voiceId=voice, personality="warm")
        show.control("set-emotion", emotion="neutral")
        first = len(show.get_log())
        show.present()
        for index in range(10):
            playing = show.wait_playing("name", next_index=index)
            assert playing["progress"]["total"]==10
            if index==0:
                show.control("set-role", voiceId=other,personality="lively")
            show.stage.wait_for_function("i=>document.querySelectorAll('#awardGrid .winner-card')[i]?.classList.contains('is-speaking-highlight')", arg=index)
            show.admin.wait_for_function("i=>document.querySelectorAll('.award-winner-chip')[i]?.classList.contains('is-speaking-chip')", arg=index)
            operator = show.assistant if index%2 else show.admin
            before = time.monotonic()
            show.spin("Shift+M", operator)
            pending = show.wait_mc(lambda d:d["pendingLive"],2,"pending while name is playing")
            elapsed = round((time.monotonic()-before)*1000, 2)
            assert pending["progress"]["next"]==index and pending["live"]=="off"
            assert pending["pendingRole"]["voiceId"]==other
            if index==2:
                # Toggle mood while speaking, preserving both voice and cursor.
                show.control("set-emotion", emotion="happy")
            active = show.wait_mc(lambda d:d["live"]=="on", 9, "live after whole name")
            assert active["progress"]["next"]==index+1 and not active["active"]
            show.stage.wait_for_function("!document.querySelector('#awardGrid .is-speaking-highlight')")
            operator.wait_for_function("document.querySelector('#mc-controls .mc-bus').dataset.state==='live'")
            assert show.api()["avatar"]["voiceId"]==voice
            show.stage.wait_for_timeout(hold_ms)
            show.spin("Shift+B",operator)
            if index<9:
                show.wait_playing("name", next_index=index+1)
            else:
                final = show.wait_idle()
                assert final["progress"]["next"]==10
                show.stage.wait_for_timeout(750)
                assert not show.api()["director"]["active"]
            assert show.stage.evaluate("testTracks.every(t=>t.readyState==='ended')")
            log=show.get_log()
            following=next((j for j,e in enumerate(log[first:],first) if e.get("event")=="live-ended"),None)
            assert following is not None
            samples.append(pairs(show,index,voice,elapsed,first))
            first=following+1
        assert show.clean_exit()["avatar"]["voiceId"]==other
        show.note("voice completed without repeated or skipped names", voice=voice, count=10)
    assert not show.api()["records"] and "DRY BYPASS" not in show.get_log("media")
    assert not show.get_log("media",show.preview) and not show.get_log("levels",show.preview)
    stats = show.measurements["handoffSummary"] = {
        k:dist([abs(e[k]) for e in samples]) for k in samples[0] if k.endswith("Ms")
    }
    show.note("handoff latency distributions, browser milliseconds only", **stats)
