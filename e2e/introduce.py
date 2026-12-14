"""A10. Observe actual stage labels and Studio's rendered introduction, without a camera or mic."""
from pathlib import Path
from statistics import median
import tempfile
from urllib.parse import urlsplit

from rig_recovery import assert_parts


# The already-loaded Vite renderer is also observed by the lipsync rehearsal.
# Capture after the real render call, including the meshes used by that frame.
# No pose, frame, postMessage, acknowledgement or timing is injected.
WATCH = """async () => {
  const path = '/src/engine/webglRenderer.ts';
  const asset = performance.getEntriesByType('resource').find(r => new URL(r.name).pathname === path);
  const {Live2DWebGLRenderer} = await import(asset?.name || new URL(path, location.href).href);
  const proto = Live2DWebGLRenderer.prototype, render = proto.render;
  const log = window.introLog = [];
  let current;
  function receive(e) {
    const m = e.data;
    if (e.source !== parent || m?.type !== 'AVATAR_STAGE_CONFIG' || m.motionPreset !== 'introduce') return;
    // The gesture fades over 300 ms, then Studio eases the head and eyes
    // back to procedural gaze. Observe three seconds after that handover.
    const restAt = Math.max(...m.keyframes.map(f=>f.t))*1000 + 750;
    current = {seq:m.seq, input:m.keyframes, start:performance.now(), restAt, samples:[], rest:[]};
    log.push(current);
  }
  addEventListener('message', receive, true);
  proto.render = function(p, options) {
    const result = render.call(this, p, options);
    if (!current || this.contextLost || !this.parts.length) return result;
    const ms = performance.now() - current.start;
    if (ms > current.restAt + 3000) {
      current.done = true;
      current = null;
    } else if (ms >= current.restAt) {
      current.rest.push({ms, x:p.ParamAngleX, gx:p.ParamEyeBallX});
    } else if (ms >= 580 && ms <= 1350) {
      // Centroids from the WebGL vertex buffers in model coordinates.
      const centre = id => {
        const a = this.partMap.get(id).deformedPositions;
        let x=0, y=0;
        for (let i=0;i<a.length;i+=2) { x+=a[i]; y+=a[i+1]; }
        return [2*x/a.length, 2*y/a.length];
      };
      const l = centre('eye_L_sclera'), r = centre('eye_R_sclera');
      const {canvasWidth:w,canvasHeight:h} = this.manifest;
      const v = this.canvas.getBoundingClientRect();
      const fit = Math.min(v.width/w, v.height/h) * options.zoom;
      // Project the eye midpoint through the renderer's actual fit, zoom
      // and pan into iframe fractions. The outer DOM supplies the CSS scale.
      const eyeU = (v.left + v.width*(1+options.panX)/2 + (l[0]+r[0]-w)*fit/2)/innerWidth;
      const eyeV = (v.top + v.height*(1-options.panY)/2 + (l[1]+r[1]-h)*fit/2)/innerHeight;
      const shown = this.parts.filter(t=>t.meta.visible && t.liveOpacity>.01).map(t=>t.meta.id);
      current.samples.push({ms, eyeU, eyeV, x:p.ParamAngleX, y:p.ParamAngleY,
        gx:p.ParamEyeBallX, gy:p.ParamEyeBallY, tilt:p.ParamBodyAngleZ,
        turn:p.ParamBodyAngleX, lean:p.ParamAngleZ,
        left:p.ParamArmL, right:p.ParamArmR, micX:centre('arm_R')[0], freeX:centre('arm_L')[0],
        parts:shown.filter(id=>/^(arm_|prop_|headdress_)/.test(id))});
    }
    return result;
  };
  window.endIntroWatch = () => { proto.render = render; removeEventListener('message', receive, true); };
}"""

GEOMETRY = """selector => {
  const actor = document.querySelector('#avatarIframe');
  const r = actor.getBoundingClientRect();
  const labels = selector ? [...document.querySelectorAll(selector)].map(node=>{
    const b = node.getBoundingClientRect();
    if (!node.checkVisibility({opacityProperty:true,visibilityProperty:true}) || !b.width || !b.height)
      throw Error('Expected fully visible labels');
    return [b.x+b.width/2, b.y+b.height/2];
  }) : [];
  const scaleX = el => new DOMMatrixReadOnly(getComputedStyle(el).transform === 'none' ?
    undefined : getComputedStyle(el).transform).a;
  return {viewport:[innerWidth,innerHeight], actor:[r.x,r.y,r.width,r.height], labels,
          upright:scaleX(actor)>0 && scaleX(actor.parentElement)>0};
}"""


def run_introduce(show):
    root = Path(show.temp).resolve(strict=True)
    if (not __debug__ or show.args.suite != "introduce" or root.parent != Path(tempfile.gettempdir()).resolve()
            or not root.name.startswith("mc-e2e-") or urlsplit(show.url).hostname != "127.0.0.1"
            or (root / "synthetic.only").read_text() != "isolated"):
        raise RuntimeError("Use only the isolated introduction rehearsal.")
    state = show.api()
    assert not state["records"] and state["datasetSummary"]["participants"] == 32
    stats = show.measurements["introduce"] = []
    stage, rig = show.stage, show.rig()
    rig.evaluate(WATCH)

    def observe(label, slot, selector, count, operator):
        show.note("A10 rendered introduction", case=label, slot=slot)
        stage.wait_for_function("""slot => {
          const a = document.querySelector('#avatarStageSlot');
          return a.dataset.slot===slot && a.getAttribute('aria-hidden')==='false' &&
            !a.getAnimations().some(anim=>anim.playState==='running');
        }""", arg=slot)
        geo = stage.evaluate(GEOMETRY, selector)
        assert geo["upright"] and len(geo["labels"]) == count, geo
        if count and "Grid" in selector:
            show.layout(selector.split()[0], count)
        before = rig.evaluate("introLog.length")
        show.spin("Shift+I", operator)
        rig.wait_for_function("i=>introLog[i]?.samples.length || introLog[i]?.done", arg=before)
        show.shot("introduce-" + label)
        rig.wait_for_function("i=>introLog[i].done", arg=before, timeout=12000)
        if label in ("single-left", "draw", "draw-left"):
            show.shot("introduce-" + label + "-rest")
        motion = rig.evaluate("i=>introLog[i]", before)
        stage.wait_for_function("id=>measurements.visuals.some(v=>v.seq===id && v.status==='configured')",
                                arg=motion["seq"])
        samples = motion["samples"]
        stats.append(dict(case=label, slot=slot, seq=motion["seq"], frames=len(samples), **geo))
        assert len(samples) >= 2, (label, "insufficient real rendered frames", len(samples))
        mid = {key: round(median(s[key] for s in samples), 4) for key in samples[0] if key != "parts"}
        x, y, w, h = geo["actor"]
        eyes = [x + w * mid["eyeU"], y + h * mid["eyeV"]]
        target = [sum(t[i] for t in geo["labels"]) / count if count else size / 2
                  for i, size in enumerate(geo["viewport"])]
        dx, dy = target[0] - eyes[0], eyes[1] - target[1]
        stats[-1].update(eyes=eyes, target=target, median=mid, parts=samples[0]["parts"],
                         peak=motion["input"][1]["params"])
        # A gesture aimed at screen centre could pass a sign-only check in
        # both corners. Compare the transmitted peak with the measured label
        # centroid too, allowing small CSS movement between sampling and SSE.
        peak = stats[-1]["peak"]
        horizontal, vertical = (size * .45 for size in geo["viewport"])
        aim_x = max(-1, min(1, (target[0] - x - w / 2) / horizontal))
        aim_y = max(-1, min(1, (y + h * .45 - target[1]) / vertical))
        assert abs(peak["ParamAngleX"] / 10 - aim_x) * horizontal < 15, stats[-1]
        assert abs(peak["ParamAngleY"] / 7 - aim_y) * vertical < 15, stats[-1]
        assert all(0 < mid[k] < 1 for k in ("eyeU", "eyeV")), stats[-1]
        assert dx * mid["x"] > 0 and dx * mid["gx"] > 0 and dx * mid["tilt"] > 0, stats[-1]
        assert dx * mid["turn"] > 0 and dx * mid["lean"] > 0, stats[-1]
        if abs(dy) > h * .1:
            assert dy * mid["y"] > 0 and dy * mid["gy"] > 0, stats[-1]
        assert mid["left"] > .45 and mid["right"] < .3 and mid["micX"] < mid["freeX"], stats[-1]
        for s in samples:
            assert_parts(s["parts"], [])
        if count:
            # Standby can intentionally follow the moving shop worker. A
            # visible award, cover or draw must retain attention on stage.
            rest = motion["rest"]
            assert len(rest) >= 3 and rest[-1]["ms"] - rest[0]["ms"] >= 2000, (label, len(rest))
            inward = sum(dx * s["x"] > 0 and dx * s["gx"] > 0 for s in rest) / len(rest)
            stats[-1]["rest"] = dict(frames=len(rest), inward=round(inward, 3),
                                     head=round(median(s["x"] for s in rest), 4),
                                     gaze=round(median(s["gx"] for s in rest), 4))
            assert inward >= .95, stats[-1]

    try:
        names = "#awardGrid .winner-name"
        observe("standby", "standby", None, 0, show.admin)
        show.awards_still("B1", 1)
        observe("single-right", "reveal-single-side", names, 1, show.assistant)
        show.control("set-slot", slotOverride="corner-left")
        observe("single-left", "corner-left", names, 1, show.admin)
        show.control("set-slot", slotOverride="auto")
        page = show.awards_still("A1", 10)
        observe("ten-right", "corner-right", names, 10, show.assistant)
        show.control("set-slot", slotOverride="corner-left")
        stage.set_viewport_size({"width": 1024, "height": 768})
        show.api("/admin/awards/navigate", {"action": "next", "displayOnly": True,
                 "expectedAwardRevision": page["director"]["progress"]["revision"]})
        stage.wait_for_function("sel=>document.querySelectorAll(sel).length===2", arg=names)
        stage.wait_for_timeout(1150 if show.args.normal else 650)
        observe("page-two-left", "corner-left", names, 2, show.admin)
        show.control("set-slot", slotOverride="auto")
        show.present("B1", displayOnly=True, skipCover=False)
        stage.locator("#awardCoverTitle").wait_for(state="visible")
        stage.wait_for_timeout(800)
        observe("cover", "award-cover-side", "#awardCoverTitle", 1, show.assistant)
        show.clean_exit()
        assert not show.api()["records"]

        # Manual mode leaves the draw silent. Stale award labels must not
        # compete with the new lottery cards on the same mounted projection.
        show.change_mode("manual")
        show.assistant.locator("#mc-draw").click()
        show.until(lambda s: s["director"]["stage"]["phase"] == "holding" and len(s["records"]) == 10,
                   30, "synthetic ten-card draw")
        observe("draw", "corner-right", "#winnerGrid .winner-name", 10, show.admin)
        show.control("set-slot", slotOverride="corner-left")
        observe("draw-left", "corner-left", "#winnerGrid .winner-name", 10, show.assistant)
        show.control("set-slot", slotOverride="auto")
        show.assistant.locator("#mc-dismiss").click()
        show.until(lambda s: s["round"]["status"] == "completed", 10)
        assert rig.evaluate("introLog.length") == len(stats) and not rig.evaluate("captureLog.length")
        for p in (stage, show.preview):
            assert not show.get_log("levels", p) and not show.get_log("media", p)
        show.note("A10 verified stage direction and microphone side", cases=len(stats))
    finally:
        rig.evaluate("endIntroWatch()")
