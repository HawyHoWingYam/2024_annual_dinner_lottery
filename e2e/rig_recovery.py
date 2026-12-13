"""A25 integration checks on a disposable Show. Never inject READY, playback or control messages."""
import re


# The ordinary rehearsal probe records status, cue ids, SSE and post-gain audio.
# Observe the other half of the contract, including the actual Web Audio starts.
PROBE = """
(() => {
  const probe = window.rigCheck = {ready:[], pauses:[], renders:0, outputs:0, starts:0};
  if (window===parent) {
    const realFetch=window.fetch;
    measurements.renderTimes=[];
    measurements.reports=[];
    window.fetch = function(url,opts) {
      const result=realFetch.apply(this,arguments);
      if (url==='/api/stage/mc') {
        const {event,cueId,seq,retry}=JSON.parse(opts.body);
        const rec={ms:Date.now(),event,cueId,seq,retry};
        measurements.reports.push(rec);
        result.then(async response=>{
          rec.response=Date.now(); rec.status=response.status;
          rec.accepted=(await response.clone().json()).accepted;
        }).catch(e=>{rec.failure=String(e);});
      }
      return result;
    };
  }
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function(dest, ...args) {
    const result = connect.call(this,dest,...args);
    if (dest instanceof AudioDestinationNode) probe.outputs++;
    return result;
  };
  const start = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function(...args) {
    const result = start.apply(this,args);
    probe.starts++;
    return result;
  };
  addEventListener('message', event => {
    const m = event.data;
    if (window !== parent) {
      if (event.source === parent && m?.type === 'AVATAR_RENDER_PAUSE') probe.pauses.push(m.paused);
      return;
    }
    const frame = document.querySelector('#avatarIframe');
    if (!frame?.src || event.source !== frame.contentWindow || event.origin !== new URL(frame.src).origin ||
        m?.role !== 'stage_primary' || !m.externalAudio || m.protocol !== 2 || m.characterId !== 'onigiri_mc') return;
    if (m.type === 'AVATAR_STAGE_READY') probe.ready.push(m.visibleParts);
    if (m.type === 'AVATAR_STAGE_STATUS' && m.status === 'render') {
      probe.renders++;
      const {width,height,fps,p95Ms,drawP95Ms,stalls}=m;
      measurements.renderTimes.push({ms:Date.now(),width,height,fps,p95Ms,drawP95Ms,stalls});
    }
  });
})();
"""

FAN = ["prop_matsuri_fan"]
STICKS = ["prop_glowstick_L", "prop_glowstick_R"]
BAND = ["prop_headband_ganbatte"]
MIC = ["arm_L", "arm_R"]  # On this rig arm_R is the painted microphone pose.


def assert_parts(parts, props):
    # Match every arm, head accessory and prop, so leftover variants also fail.
    expected = {"arm_L_cheer" if props in (FAN, STICKS) else "arm_L",
                "arm_R_cheer" if props == STICKS else "arm_R", *props}
    if props != BAND:
        expected.add("headdress_top_hat")
    visible = {p for p in parts if p.startswith(("arm_", "prop_", "headdress_"))}
    assert visible == expected, {"wanted": sorted(expected), "shown": sorted(visible)}


def run_rig_recovery(show):
    stage = show.stage
    assert (show.temp / "synthetic.only").is_file() and show.args.suite == "rig"
    studio = f"http://127.0.0.1:{show.studio_port}"
    metrics = show.measurements["rig"] = {"interruptions": 0, "poses": []}
    cues = []

    def owner():
        # Check the real Studio WebSocket registry as well as the host lease.
        response = stage.request.get(studio + "/api/agent/status", timeout=4500)
        assert response.ok
        clients = response.json()["clients"]
        assert [c["role"] for c in clients if c["primary"]] == ["stage_primary"]
        assert stage.evaluate("document.documentElement.dataset.stagePrimary === 'true'")
        assert not show.preview.locator("#avatarIframe").get_attribute("src")
        assert show.rig().evaluate("""() => rigCheck.outputs === 0 && rigCheck.starts === 0 &&
            !captureLog.length && !document.querySelector('audio') &&
            [...document.querySelectorAll('video')].every(v=>v.muted && !v.srcObject)""")

    def manual(ready=True):
        state = show.api()["director"]
        assert state["mode"] == "manual" and not state["pendingMode"] and state["live"] == "off"
        assert state["stage"]["connected"] and state["stage"]["audioReady"]
        assert state["stage"]["rigReady"] is ready and not state["stage"]["cameraActive"]

    def visibility(visible):
        stage.wait_for_function("""shown => {
          const s=document.querySelector('#avatarStageSlot');
          return s && s.classList.contains('is-hidden') !== shown &&
            s.getAttribute('aria-hidden') === String(!shown);
        }""", arg=visible)

    def first_frame(before):
        # Wait for an unsolicited first frame BEFORE permitting a status ping.
        stage.wait_for_function("n => rigCheck.ready.length > n", arg=before, timeout=21000)
        show.wait_mc(lambda d: d["stage"]["rigReady"], 8, "host accepted first frame")
        visibility(True)
        owner()
        manual()
        return stage.evaluate("n => rigCheck.ready[n]", before)

    def pose(props, interrupt=None):
        mark = stage.evaluate("measurements.visuals.length")
        if interrupt:
            show.control("pause")
        # No visual wait between cancellation and the next command.
        show.control("set-expression", expression="happy", props=props, motionPreset="greet_wave")
        stage.wait_for_function("""([n,id]) => {
          const rows=measurements.visuals.slice(n);
          const end=rows.findIndex(v=>v.status==='interrupted' && v.id===id);
          const stop=rows.findIndex(v=>v.status==='stopped');
          const next=rows.findIndex(v=>v.status==='configured' && v.mode==='manual');
          return next>=0 && (!id || (end>=0 && end<stop && stop<next));
        }""", arg=[mark, interrupt])
        # Query the actual embedded character after the command crossed the bridge.
        # PING has no side effects on props or sequence numbers.
        rig = show.rig()
        rig.evaluate("""() => {
          rigCheck.painted=false;
          requestAnimationFrame(()=>requestAnimationFrame(()=>{rigCheck.painted=true}));
        }""")
        rig.wait_for_function("rigCheck.painted", polling=40)
        count = stage.evaluate("""origin => {
          const n=rigCheck.ready.length;
          document.querySelector('#avatarIframe').contentWindow.postMessage({type:'AVATAR_STAGE_PING'},origin);
          return n;
        }""", studio)
        stage.wait_for_function("n=>rigCheck.ready.length>n", arg=count)
        assert_parts(stage.evaluate("n=>rigCheck.ready[n]", count), props)
        if interrupt:
            metrics["interruptions"] += 1
        else:
            metrics["poses"].append(props)
        manual()

    def speak(preset):
        cue = show.api("/admin/avatar/speak", {"presetId": preset})["cueId"]
        assert cue not in cues
        cues.append(cue)
        stage.wait_for_function("""id => measurements.visuals.some(
            v=>v.status==='started' && v.id===id && v.mode==='manual')""", arg=cue)
        assert show.wait_playing("insert")["active"]["id"] == cue
        return cue

    show.note("A25 missing rig manifest on a new projection load")
    stage.add_init_script(PROBE)
    blocked = []
    manifest = re.compile(re.escape(studio) + r"/characters/onigiri_mc/rig\.json(?:\?.*)?$")

    def missing(route):
        blocked.append(1)
        route.fulfill(status=503, body="Synthetic A25 missing rig", headers={"Cache-Control": "no-store"})

    # The outer launcher has already verified normal startup. Reload only the
    # projection, leaving both consoles, the preview and server untouched.
    show.change_mode("manual")
    stage.route(manifest, missing)
    try:
        show.reload_stage()
        stage.wait_for_function("""measurements.visuals.some(v=>
            v.type==='AVATAR_STAGE_NOT_READY' && v.detail==='rig-load-failed')""", timeout=14000)
        assert blocked and stage.evaluate("rigCheck.ready.length === 0")
        show.wait_mc(lambda d: not d["stage"]["rigReady"] and d["stage"].get("warning"),
                     what="missing rig reported to console")
        manual(False)
        visibility(False)
    finally:
        stage.unroute(manifest, missing)
    metrics["missingManifestRequests"] = len(blocked)
    show.control("retry-rig")
    assert_parts(first_frame(0), MIC)
    stage.wait_for_function("measurements.visuals.some(v=>v.status==='configured' && v.mode==='manual')")
    show.note("A25 real operator retry recovered the first visible frame", blocked=len(blocked))

    show.note("A25 refresh Studio only, then interrupt its animation loop while HTTP remains online")
    time_origin = stage.evaluate("performance.timeOrigin")
    before = stage.evaluate("rigCheck.ready.length")
    mark = stage.evaluate("measurements.visuals.length")
    previous = show.rig().evaluate("performance.timeOrigin")
    show.rig().evaluate("setTimeout(()=>location.reload(), 0)")
    assert_parts(first_frame(before), MIC)
    stage.wait_for_function("""n => measurements.visuals.slice(n).some(
      v=>v.status==='configured' && v.mode==='manual')""", arg=mark)
    assert show.rig().evaluate("performance.timeOrigin") != previous
    before = stage.evaluate("rigCheck.ready.length")
    show.rig().evaluate("window.requestAnimationFrame=()=>1")
    show.wait_mc(lambda d: not d["stage"]["rigReady"] and "畫面更新" in d["stage"].get("warning",""),
                 10, "operator sees stalled renderer")
    visibility(False)
    manual(False)
    assert stage.evaluate("rigCheck.ready.length") == before
    show.control("retry-rig")
    assert_parts(first_frame(before), MIC)
    assert stage.evaluate("performance.timeOrigin") == time_origin
    assert not show.get_log("media") and not show.get_log("levels")
    metrics.update(iframeReload=True, stalledRendererRetry=True)

    show.note("A25 interrupt previous insert then switch to fan ten times")
    for _ in range(10):
        pose(FAN, speak("void_redraw"))
    show.shot("rig-fan")
    for name, props in [("sticks", STICKS), ("headband", BAND), ("microphone", MIC)]:
        pose(props)
        show.shot("rig-" + name)
    show.note("A25 exclusive arms and headdress", interruptions=metrics["interruptions"])

    show.note("A25 WebGL context loss while the host is playing the synthetic countdown")
    rig = show.rig()
    assert rig.evaluate("""() => {
      const gl=document.querySelector('canvas').getContext('webgl2');
      window.loseRig=gl?.getExtension('WEBGL_lose_context');
      return !!window.loseRig;
    }"""), "WEBGL_lose_context is required for this suite"
    cue = speak("countdown")
    rig.evaluate("loseRig.loseContext()")
    stage.wait_for_function("""id => measurements.visuals.some(v=>
        v.type==='AVATAR_STAGE_NOT_READY' && v.status==='context-lost') &&
        measurements.visuals.some(v=>v.id===id && v.status==='interrupted')""", arg=cue)
    show.wait_mc(lambda d: not d["stage"]["rigReady"] and d["stage"].get("warning"),
                 what="context loss revoked readiness")
    manual(False)
    visibility(False)
    before = stage.evaluate("rigCheck.ready.length")
    rig.evaluate("loseRig.restoreContext()")
    assert_parts(first_frame(before), FAN)
    show.wait_idle()
    stage.wait_for_function("id => measurements.events.some(e=>e.event==='ended' && e.cueId===id)", arg=cue)
    stage.wait_for_function("measurements.levels.some(x=>x.audible) && !measurements.levels.at(-1).audible")
    assert rig.evaluate("!document.querySelector('canvas').getContext('webgl2').isContextLost()")
    show.shot("rig-restored")
    show.note("A25 recovered without restarting the countdown")

    show.prepare_video()
    show.note("A25 fullscreen movie interrupts speech and pauses the existing iframe")
    movie_cue = speak("countdown")
    show.video("load-play", filename="demo.webm", mode="fullscreen", loop=True, muted=False)
    show.wait_video()
    stage.wait_for_function("document.querySelector('#videoStage.is-fullscreen') && !document.querySelector('#stageVideo').muted")
    show.preview.wait_for_function("document.querySelector('#stageVideo').muted")
    visibility(False)
    rig.wait_for_function("rigCheck.pauses.at(-1)===true")
    stage.wait_for_function("id=>measurements.visuals.some(v=>v.id===id && v.status==='interrupted')", arg=movie_cue)
    show.wait_mc(lambda d: d["paused"] and not d["active"] and d["stage"]["silent"])
    manual()
    show.shot("rig-film")
    stage.wait_for_timeout(5050)
    manual()  # Deliberately paused renders are exempt from the watchdog.
    show.video("stop")
    visibility(True)
    rig.wait_for_function("rigCheck.pauses.at(-1)===false")
    stage.wait_for_function("n=>rigCheck.renders>n", arg=stage.evaluate("rigCheck.renders"))
    pose(MIC)

    show.note("A25 explicit display-only mode unmount and manual remount")
    show.change_mode("human")
    stage.wait_for_function("document.querySelector('#avatarIframe').src==='about:blank'")
    show.wait_mc(lambda d: not d["stage"]["rigReady"])
    before = stage.evaluate("rigCheck.ready.length")
    show.change_mode("manual")
    assert_parts(first_frame(before), MIC)
    # Require a real post-remount render interval, not just an iframe load event.
    stage.wait_for_function("n=>rigCheck.renders>n", arg=stage.evaluate("rigCheck.renders"))
    manual()
    show.shot("rig-remounted")

    events = show.get_log()
    assert [e["cueId"] for e in events if e.get("sse") and e["type"] == "play"] == cues
    assert [e["cueId"] for e in events if e.get("event") == "started" and not e.get("retry")] == cues
    assert [e["cueId"] for e in events if e.get("event") == "ended"] == [cue]
    starts = [e["id"] for e in show.get_log("visuals") if e.get("status") == "started"]
    # The short countdown may have ended by the first restored frame. If it
    # is still playing a new visual sequence rejoins its existing audio clock.
    position = cues.index(cue)
    assert starts in (cues, cues[:position] + [cue] + cues[position:]), starts
    metrics["rejoinedVisual"] = starts.count(cue) == 2
    assert not [e for e in events if e.get("event") in ("failed", "live-started")]
    assert not show.get_log("media")
    outputs, starts = stage.evaluate("[rigCheck.outputs,rigCheck.starts]")
    assert (outputs, starts) == (1, len(cues)), (outputs, starts, len(cues))
    for page in (show.admin, show.assistant, show.preview):
        assert not show.get_log("media", page) and not show.get_log("levels", page)
        assert not [e for e in show.get_log(page=page) if e.get("event") in ("started", "live-started")]
        assert page.evaluate("!window.masterMonitor")
    metrics.update(outputs=outputs, sourceStarts=starts, distinctCues=len(cues), completed=1)
    show.note("A25 one MC output, no duplicate starts or automatic recovery of interrupted audio", **metrics)
