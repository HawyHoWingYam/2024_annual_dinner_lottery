"""A11 / A25. Recover the actual mouth without replaying or reclaiming a microphone."""
from lipsync import PROBE


# Register before Studio subscribes. Chromium dispatches postMessage directly
# to Window. An observer added after the app cannot reliably block the feed.
INTERRUPT_FEED = """(() => {
  if (window === parent) return;
  window.blockVisual = false;
  window.filteredFrames = 0;
  addEventListener("message", e => {
    const m = e.data;
    if (window.blockVisual && e.source === parent &&
        m?.type === "AVATAR_AUDIO_FRAME" && m.status === "playing") {
      ++window.filteredFrames;
      e.stopImmediatePropagation();
    }
  }, true);
})();"""


def run_resync(show):
    stage = show.stage
    assert show.args.suite == "resync" and (show.temp / "synthetic.only").is_file()
    show.fake_mic()
    rig = show.rig()
    rig.evaluate(PROBE)
    rig.wait_for_function("window.lipDrawCount()>=3")
    rig.evaluate("""() => {
      window.rejoins=[];
      addEventListener("message", e => {
        const m=e.data;
        if(e.source!==parent || m?.type!=="AVATAR_AUDIO_FRAME") return;
        if(m.status==="started") rejoins.push({seq:m.seq, time:m.timeMs, id:m.cueId, live:m.live,
          rejoin:!!m.rejoin, acted:["motionPreset","keyframes","expression","emotion","props"].some(k=>k in m)});
      }, true);
    }""")

    def lose():
        before = stage.evaluate("measurements.visuals.length")
        rig.evaluate("""() => {
          const gl = document.querySelector("canvas").getContext("webgl2");
          window.ext = gl.getExtension("WEBGL_lose_context");
          if (!ext) throw Error("WEBGL_lose_context unavailable");
          ext.loseContext();
        }""")
        stage.wait_for_function("""n => measurements.visuals.slice(n).some(m=>
          m.type==='AVATAR_STAGE_NOT_READY' && m.status==='context-lost')""", arg=before)
        show.wait_mc(lambda d: not d["stage"]["rigReady"] and d["live"]=="on")
        assert stage.evaluate("testTracks.some(t=>t.readyState==='live')")

    def restore():
        rig.evaluate("ext.restoreContext()")
        show.wait_mc(lambda d: d["stage"]["rigReady"], 14, "restored first frame")

    show.note("A25 start one converted stream, then lose and restore the actual WebGL context")
    show.admin.keyboard.press("Shift+M")
    show.wait_mc(lambda d: d["live"]=="on")
    rig.wait_for_function("rejoins.length===1")
    stage.wait_for_function("measurements.levels.some(s=>s.audible)")
    media = show.get_log("media")
    assert media and all(v == "audio" for v in media), media
    stage.wait_for_timeout(380)
    lose()
    restore()
    rig.wait_for_function("rejoins.length===2", timeout=5000)
    stage.wait_for_timeout(2200)
    assert show.api()["director"]["live"] == "on"
    show.note("A11 miss visual frames for over 1.5 s without blocking audio, heartbeat or camera")
    rig.evaluate("window.blockVisual=true")
    rig.wait_for_function("window.filteredFrames>3")
    stage.wait_for_function("measurements.visuals.some(e=>e.detail==='audio-frame-timeout')", timeout=4500)
    # A new manual costume during the interruption wins over the old cue.
    before = stage.evaluate("measurements.visuals.length")
    show.control("set-expression", expression="happy", props=["prop_matsuri_fan"], motionPreset="greet_wave")
    stage.wait_for_function("n=>measurements.visuals.slice(n).some(e=>e.status==='configured')", arg=before)
    rig.evaluate("window.blockVisual=false")
    rig.wait_for_function("rejoins.length===3", timeout=5000)
    stage.evaluate("""() => {
        const frame = document.querySelector("#avatarIframe");
        window.afterJoin = null;
        const listener = event => {
          if(event.source !== frame.contentWindow || event.data?.type !== 'AVATAR_STAGE_READY') return;
          window.afterJoin = event.data.visibleParts;
          removeEventListener('message', listener);
        };
        addEventListener('message', listener);
        frame.contentWindow.postMessage({type:'AVATAR_STAGE_PING'}, new URL(frame.src).origin);
    }""")
    stage.wait_for_function("window.afterJoin?.includes('prop_matsuri_fan')", timeout=4500)
    stage.wait_for_timeout(2200)
    assert show.api()["director"]["live"] == "on"

    show.note("A25 hand back during a second context loss and verify no late resurrection")
    lose()
    show.assistant.keyboard.press("Shift+B")
    show.wait_mc(lambda d: d["live"] == "off" and d["stage"]["silent"])
    stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
    restore()
    stage.wait_for_timeout(650)
    joins = rig.evaluate("rejoins")
    result = rig.evaluate("endLipProbe()")
    assert len(joins) == 3 and len(set(d["id"] for d in joins)) == 1, joins
    assert all(d["live"] for d in joins)
    assert [d["rejoin"] for d in joins] == [False, True, True]
    assert not any(d["acted"] for d in joins[1:])
    assert joins[0]["time"] == 0 < joins[1]["time"] < joins[2]["time"]
    assert joins[0]["seq"] < joins[1]["seq"] < joins[2]["seq"]
    image = result["cues"]
    assert len(image) == 3
    peaks = []
    for item in image[1:]:
        alphas = [alpha for t, _, alpha in result["draws"] if item["started"] <= t < item["started"]+2100]
        assert len(alphas) >= 18 and max(alphas) >= .5 and min(alphas) < .5, (len(alphas), min(alphas,default=None), max(alphas,default=None))
        peaks.append([len(alphas), min(alphas), max(alphas)])
    events = show.get_log()
    assert sum(e.get("sse") and e["type"]=="live-start" or False for e in events) == 1
    assert sum(e.get("event")=="live-started" and not e.get("retry") for e in events) == 1
    assert not any(e.get("event") in ("failed","live-failed") for e in events)
    assert media == show.get_log("media")
    assert not rig.evaluate("captureLog.length")
    for page in [show.admin, show.assistant, show.preview]:
        assert not show.get_log("media", page) and not show.get_log("levels", page)
    state = show.api()["director"]
    assert not state["stage"]["cameraActive"] and state["stage"]["silent"] and state["live"]=="off"
    data = dict(contextLosses=2, visualTimeouts=1, filteredFrames=rig.evaluate("filteredFrames"),
                joinedAtMs=[round(e["time"]) for e in joins],
                renderedMouthSamplesMinMax=peaks, manualPosePreserved=True, voiceStarts=1, reopenedTracks=0)
    show.measurements["resync"] = data
    show.note("A11 A25 actual mouth opacity changed on both recoveries, no duplicate audio", **data)
