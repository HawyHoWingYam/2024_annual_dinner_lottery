"""Integrated keyboard, voice queue and gesture tests for the synthetic Show only."""
import json
from pathlib import Path
import subprocess
from urllib.parse import urlsplit


# Deliberately independent of the product's keyboard table.
SPEECH = {"W": "welcome", "C": "countdown", "H": "congrats", "F": "claim_remind",
          "V": "void_redraw", "A": "bonus_hype"}
GESTURES = {"L": ("listening", "focused", []), "I": ("introduce", "happy", []),
            "N": ("name_nod", "focused", []), "O": ("photo", "happy", ["arm_L_finger_heart", "arm_R"])}
KEYS = [*SPEECH, *GESTURES]
SPEAK = "/api/admin/avatar/speak"
CONTROL = "/api/admin/avatar/control"

# Synthetic events cover browser-reserved combinations and the composition
# flag without changing the operating system's keyboard layout or input method.
IGNORED = """keys => {
  let n=0;
  function key(el,letter,extra={},prevented=false) {
    const event=new KeyboardEvent('keydown',{key:letter,code:'Key'+letter,
      bubbles:true,cancelable:true,shiftKey:true,...extra});
    if (extra.keyCode===229 && event.keyCode!==229)
      Object.defineProperty(event,'keyCode',{value:229});
    if (extra.isComposing && !event.isComposing) throw Error('IME flag unavailable');
    if (prevented) event.preventDefault();
    el.dispatchEvent(event);
    ++n;
  }
  for (const tag of ['input','textarea','select','div']) {
    const el=document.createElement(tag);
    if (tag==='div') el.contentEditable='true';
    document.body.appendChild(el);
    try {
      if (tag==='div' && !el.isContentEditable) throw Error('Missing editable test target');
      for (const letter of keys) key(el,letter);
    } finally { el.remove(); }
  }
  for (const letter of keys) {
    for (const flags of [{isComposing:true},{keyCode:229},{repeat:true},{shiftKey:false},
                         {ctrlKey:true},{altKey:true},{metaKey:true}]) key(document.body,letter,flags);
    key(document.body,letter,{},true);
  }
  return n;
}"""

# Observe real postMessage deliveries. No commands, ACKs or motion data are
# injected. The normal Show probe independently records Studio's status reply.
WATCH_RIG = """() => {
  window.keyMotions=[];
  let speaking=null;
  addEventListener('message',e=>{
    if(e.source!==parent) return;
    const m=e.data;
    if(m?.type==='AVATAR_AUDIO_FRAME'){
      if(m.status==='started') speaking=m.cueId;
      else if(m.status!=='playing' && speaking===m.cueId) speaking=null;
    }
    if(m?.type==='AVATAR_STAGE_STOP') speaking=null;
    if(m?.type==='AVATAR_STAGE_CONFIG' && m.keyframes?.length)
      keyMotions.push({seq:m.seq,preset:m.motionPreset,frames:m.keyframes,speaking});
  });
}"""


# All three shortcut matrices run before the first award or draw. In this
# scene the actor aims at the viewport centre. The introduce suite separately
# measures aiming at real labels, covers and highlighted names.
STANDBY_BOX = """() => {
  const actor = document.querySelector('#avatarIframe');
  if (document.querySelector('#awardMoment[aria-hidden="false"],#drawMoment[aria-hidden="false"]') ||
      !actor.checkVisibility({opacityProperty:true,visibilityProperty:true}))
    throw Error('Expected a visible avatar and no award or draw target');
  const r = actor.getBoundingClientRect();
  return [innerWidth, innerHeight, r.left, r.top, r.width, r.height];
}"""


def standby_introduction(frames, box):
    width, height, left, top, w, h = box
    assert min(width, height, w, h) > 0, box
    x = max(-1, min(1, (width / 2 - (left + w / 2)) / (width * .45)))
    y = max(-1, min(1, (top + h * .45 - height / 2) / (height * .45))) * .7
    expected = []
    for frame in frames:
        source = frame["params"]
        params = dict(source)
        for key in ("ParamAngleX", "ParamEyeBallX", "ParamAngleZ", "ParamBodyAngleX", "ParamBodyAngleZ"):
            params[key] = source[key] * x
        params["ParamAngleY"] = source["ParamAngleX"] * y
        params["ParamEyeBallY"] = source["ParamEyeBallX"] * y
        expected.append({**frame, "params": params})
    return expected


# Observe completed WebGL calls, not just command acknowledgements. Keep this
# probe in the isolated same-version Studio used by the rest of this suite.
POSE_PROBE = """async () => {
  const path='/src/engine/webglRenderer.ts';
  const module=performance.getEntriesByType('resource').find(e=>new URL(e.name).pathname===path);
  const {Live2DWebGLRenderer} = await import(module?.name || new URL(path,location.href).href);
  const proto=Live2DWebGLRenderer.prototype, draw=proto.render;
  const data=window.replacedPoses=[];
  let active;
  addEventListener('message',e=>{
    const m=e.data;
    if (e.source===parent && m?.type==='AVATAR_STAGE_CONFIG' && m.replaceGesture===true) {
      active={at:performance.now(),seq:m.seq,motion:m.motionPreset||'',frames:[]};
      data.push(active);
    }
  },true);
  proto.render=function(p,opts) {
    const result=draw.call(this,p,opts);
    if (active && !this.contextLost && this.parts.length && performance.now()-active.at<3000) {
      const bowl=this.parts.some(r=>r.meta.id==='prop_feast_bowl_plain' && r.meta.visible && r.liveOpacity>.5);
      active.frames.push({ms:performance.now()-active.at, jaw:p.ParamMouthOpenY,
         foot:Math.max(p.ParamLegL,p.ParamLegR), puff:p.ParamCheekPuff, hat:Math.abs(p.ParamHatLift), bowl});
    }
    return result;
  };
  window.releasePoseProbe=()=>{proto.render=draw;active=null;};
}"""


def manual_reset(show):
    rig = show.rig()
    rig.evaluate(POSE_PROBE)
    checks = []
    def press(label, motion):
        button = show.admin.locator('#aimc-director-body [data-cmd="set-expression"]').filter(has_text=label)
        index = rig.evaluate("replacedPoses.length")
        # The two presets live in different rows. Scroll instantly so an
        # animated page scroll cannot consume the motion we need to interrupt.
        button.evaluate("el=>el.scrollIntoView({behavior:'instant',block:'center'})")
        with show.admin.expect_response(lambda r: urlsplit(r.url).path==CONTROL and r.request.method=="POST") as event:
            button.click(no_wait_after=True)
        assert event.value.ok
        assert (event.value.request.post_data_json.get("motionPreset") or "") == motion
        seq = rig.wait_for_function("""([i,motion])=>replacedPoses[i]?.motion===motion && replacedPoses[i].seq""",
                                    arg=[index,motion]).json_value()
        return index, seq
    try:
        for label, preset, condition, stop in (
            ("拿筷子吃飯", "feast_chew", "f.jaw>.44 && f.bowl", "雙手待機"),
            ("Q彈律動舞", "dance_groove", "f.foot>.36", "主持標配"),
        ):
            show.note("Static pose replaces transient motion", previous=preset)
            show.admin.bring_to_front()
            before, seq = press(label,preset)
            # Keep Stage rAF unthrottled (background tabs drop to ~1 Hz on slow CI).
            show.stage.bring_to_front()
            rig.wait_for_function("i=>replacedPoses[i].frames.some(f=>"+condition+")",arg=before)
            after, rest = press(stop,"")
            # Keep the projection fully visible while observing the release.
            show.stage.bring_to_front()
            assert after==before+1 and rest>seq
            # Wait beyond a *later* strong beat of the original motion.
            rig.wait_for_function("i=>replacedPoses[i].frames.at(-1)?.ms>1880",arg=after)
            on, off = rig.evaluate("i=>replacedPoses.slice(i,i+2)",before)
            frames = [f for f in off["frames"] if f["ms"]>=350]
            row = dict(motion=preset, releaseMs=round(off["at"]-on["at"]), frames=len(frames),
                       visibleBowl=any(f["bowl"] for f in frames),
                       **{key:round(max(abs(f[key]) for f in frames),4) for key in ("jaw","foot","puff","hat")})
            checks.append(row)
            assert row["releaseMs"] < 900 and len(frames)>=20, row
            assert not row["visibleBowl"] and max(row[key] for key in ("jaw","foot","puff","hat"))<.045, row
    finally:
        rig.evaluate("releasePoseProbe()")
        show.stage.bring_to_front()
    assert not show.get_log("levels") and not show.api()["director"]["active"]
    show.note("No old gesture after static control", poses=checks)
    return checks


def assert_no_camera(show, label):
    captures = show.get_log("iframeCaptures")
    assert not captures, (label, captures)
    try:
        rig = show.rig()
    except StopIteration:
        return
    assert not rig.evaluate("captureLog.length"), label


def check_non_text_inputs(show, page, label):
    page.bring_to_front()
    rig = show.rig()
    count = 0
    for input_type in ("checkbox", "range", "radio"):
        try:
            focused = page.evaluate("""type => {
              const el = document.createElement('input');
              window.__shortcutInput = el;
              el.type = type;
              document.body.appendChild(el);
              el.focus({preventScroll:true});
              return document.activeElement === el;
            }""", input_type)
            assert focused, (label, input_type)
            n = rig.evaluate("keyMotions.length")
            with page.expect_response(lambda r: urlsplit(r.url).path == CONTROL and r.request.method == "POST"
                                      and (r.request.post_data_json or {}).get("motionPreset") == "listening") as reply:
                page.keyboard.press("Shift+L")
            assert reply.value.status == 200, (label, input_type, reply.value.status)
            rig.wait_for_function("n => keyMotions.slice(n).some(m => m.preset === 'listening')", arg=n)
            count += 1
        finally:
            page.evaluate("window.__shortcutInput?.remove(); delete window.__shortcutInput")
    return count


def run_shortcuts(show):
    assert show.args.suite == "shortcuts" and (show.temp / "synthetic.only").is_file()
    stage = show.stage
    initial = show.api()
    texts = {p["id"]: p["text"] for p in initial["avatar"]["soundboard"]}
    motions = json.loads(subprocess.check_output(
        ["node", "-p", "JSON.stringify(require('./server/avatarBridge.js').MOTION_PRESETS)"],
        cwd=Path(__file__).resolve().parents[1]))
    stats = show.measurements["shortcuts"] = {"ignored": 0, "matrix": {}, "gesturesDuringSpeech": 0}
    commands, forbidden, cues, completed = [], [], [], []

    def observe(page):
        def sent(req):
            if req.method != "POST":
                return
            path = urlsplit(req.url).path
            if path in (CONTROL, SPEAK):
                commands.append((path, req.post_data_json))
            elif path.startswith("/api/") and not path.startswith("/api/stage/") and path != "/api/admin/videos/upload":
                forbidden.append(path)
        page.on("request", sent)

    def intact():
        assert not forbidden, forbidden
        state = show.api()
        for field in ("records", "round", "nextRoundId", "selectedPrizeId", "version"):
            assert state[field] == initial[field], ("unexpected lottery change", field)
        assert not state["director"]["stage"]["cameraActive"]

    def ignored(fn, label):
        before = len(commands)
        mark = len(show.get_log())
        fn()
        # Let synchronous key handlers, browser request events and SSE drain.
        stage.wait_for_timeout(250)
        assert len(commands) == before, (label, "unexpected command", commands[before:before+1])
        assert not any(e.get("sse") and e.get("type") == "play" for e in show.get_log()[mark:]), label
        actor = show.api()["director"]
        assert not actor["active"] and not actor["queued"], label
        intact()

    def send(page, key, *, trigger=None, queued=False):
        revision = show.api()["director"]["playbackRevision"]
        assert isinstance(revision, str) and revision
        with page.expect_response(lambda r: urlsplit(r.url).path == SPEAK and r.request.method == "POST" and
                                  r.request.post_data_json.get("presetId") == SPEECH[key] and r.ok) as reply:
            if trigger:
                trigger()
            else:
                show.spin("Shift+" + key, page)
        data = reply.value.json()
        assert data["ok"] and bool(data.get("waiting")) == queued
        assert reply.value.request.post_data_json == {"presetId": SPEECH[key], "expectedPlaybackRevision": revision}
        return data.get("cueId")

    def playing(kind, text, *, position=None, expect=None):
        item = show.wait_playing(kind, next_index=position)["active"]
        cue = item["id"]
        assert item["text"] == text and (expect is None or expect == cue), (kind, position)
        assert cue not in cues
        cues.append(cue)
        stage.wait_for_function("""id=>{
          const start=measurements.events.find(e=>e.sse && e.type==='play' && e.cueId===id);
          return start && measurements.levels.some(v=>v.audible && v.ms>=start.ms) &&
            measurements.visuals.some(v=>v.status==='started' && v.id===id);
        }""", arg=cue)
        return cue

    def gesture(page, key, cue):
        preset, expression, props = GESTURES[key]
        rig = show.rig()
        n = rig.evaluate("keyMotions.length")
        expected = motions[preset]
        if preset == "introduce":
            box = stage.evaluate(STANDBY_BOX)
            expected = standby_introduction(expected, box)
        with page.expect_response(lambda r: urlsplit(r.url).path == CONTROL and r.request.method == "POST"
                                  and r.request.post_data_json.get("motionPreset") == preset) as reply:
            show.spin("Shift+" + key, page)
        assert reply.value.ok, (key, reply.value.status)
        cmd = reply.value.request.post_data_json
        assert (cmd["action"], cmd["expression"], cmd["props"]) == ("set-expression", expression, props), cmd
        motion = rig.wait_for_function("n=>keyMotions[n]", arg=n).json_value()
        assert (motion["speaking"], motion["preset"]) == (cue, preset), (key, preset)
        if preset == "introduce":
            assert stage.evaluate(STANDBY_BOX) == box, "Actor moved during the standby shortcut"
        assert len(motion["frames"]) == len(expected), (key, preset)
        for i, (actual, wanted) in enumerate(zip(motion["frames"], expected)):
            assert actual == wanted, (key, preset, i, actual, wanted)
        stage.wait_for_function("seq=>measurements.visuals.some(v=>v.status==='configured' && v.seq===seq)",
                                arg=motion["seq"])
        stats["gesturesDuringSpeech"] += 1

    def finished(cue, key):
        stage.wait_for_function("id=>measurements.events.some(v=>v.cueId===id && v.event==='ended')", arg=cue)
        actor = show.wait_idle()
        assert not actor["queued"] and not actor["failed"] and actor["lastEnded"] == texts[SPEECH[key]]
        completed.append(cue)
        intact()

    def matrix(page, label):
        show.note("Shortcut speech and concurrent reactions", source=label)
        rows = stats["matrix"][label] = []
        for i, key in enumerate(SPEECH):
            expected = send(page, key)
            assert expected
            cue = playing("insert", texts[SPEECH[key]], expect=expected)
            if i < len(GESTURES):
                gesture(page, list(GESTURES)[i], cue)
            finished(cue, key)
            rows.append(key)

    def all_keys(page):
        for key in KEYS:
            show.spin("Shift+" + key, page)

    def check_inputs(page, label):
        def exercise():
            stats["ignored"] += page.evaluate(IGNORED, KEYS)
        ignored(exercise, label)

    for page in (show.admin, stage):
        observe(page)
    stage.evaluate("""() => {
      const start=AudioBufferSourceNode.prototype.start;
      window.shortcutStarts=0;
      AudioBufferSourceNode.prototype.start=function(...args) {
        const result=start.apply(this,args);
        if (this.context===window.masterMonitor?.context) ++window.shortcutStarts;
        return result;
      };
    }""")
    def unused_keys(page):
        page.keyboard.down("Shift")
        try:
            for code in ("Digit9", "KeyM", "KeyB"):
                page.keyboard.press(code)
        finally:
            page.keyboard.up("Shift")

    for page in (show.admin, stage):
        ignored(lambda: unused_keys(page), "unassigned shortcuts")
    show.change_mode("manual")
    stage.wait_for_function("measurements.visuals.some(v=>v.status==='configured' && v.mode==='manual')")
    stats["staticPoseRelease"] = manual_reset(show)
    show.rig().evaluate(WATCH_RIG)
    stats["nonTextInputs"] = (check_non_text_inputs(show, show.admin, "operator") +
                              check_non_text_inputs(show, stage, "projection"))
    check_inputs(show.admin, "operator form/IME/modifiers")
    check_inputs(stage, "projection form/IME/modifiers")
    matrix(show.admin, "single-console")
    show.extra_pages()
    for page in (show.assistant, show.preview):
        observe(page)
    check_inputs(show.assistant, "second operator form/IME/modifiers")
    ignored(lambda: all_keys(show.preview), "preview")
    matrix(show.assistant, "second-console")
    matrix(stage, "primary-projection")

    show.note("Hold, double press, duplicate console and double click")
    def held():
        keyboard = show.admin.keyboard
        show.admin.evaluate("document.activeElement?.blur()")
        keyboard.down("Shift")
        try:
            keyboard.down("w")
            keyboard.down("w")  # Playwright marks additional keydown events as repeat.
            keyboard.down("w")
            keyboard.up("w")
            keyboard.press("w")
        finally:
            keyboard.up("Shift")

    welcome = send(show.admin, "W", trigger=held)
    cue = playing("insert", texts["welcome"], expect=welcome)
    show.spin("Shift+W", show.assistant)
    finished(cue, "W")
    button = show.admin.locator('[data-action="avatar-speak-preset"][data-preset-id="countdown"]')
    double = send(show.admin, "C", trigger=button.dblclick)
    finished(playing("insert", texts["countdown"], expect=double), "C")
    show.note("Two names with a single keyboard insert at the sentence boundary")
    show.change_mode("auto")
    show.present("B2")
    first = show.wait_playing("name", next_index=0)
    show.api("/admin/avatar/control", {"action":"set-expression", "motionPreset":"photo",
                                       "expression":"happy", "props":["arm_L_finger_heart", "arm_R"]}, 400)
    assert show.api()["director"]["active"]["id"] == first["active"]["id"]
    titles = first["progress"]["titles"]
    assert len(titles) == 2
    first_id = playing("name", titles[0], position=0)
    show.spin("Shift+O", show.admin)
    send(show.assistant, "F", queued=True)
    queued = show.wait_mc(lambda d: d["queued"] == texts["claim_remind"], what="queued keyboard insert")
    assert queued["active"]["id"] == first_id and queued["progress"]["next"] == 0
    # The second console and the stage can hit the same pad. Only one queued
    # insert may run, and it must never count as an award name.
    show.spin("Shift+F")
    inserted = playing("insert", texts["claim_remind"], position=1)
    second_id = playing("name", titles[1], position=1)
    final = show.wait_mc(lambda d: d["progress"]["next"] == 2 and not d["active"], what="both names completed")
    assert not final["failed"] and not final["queued"] and final["lastEnded"] == titles[1]
    completed.extend([first_id, inserted, second_id])
    show.clean_exit()
    intact()

    show.note("Fullscreen and display-only modes reject keyboard cards and gestures")
    show.prepare_video()
    show.video("load-play", filename="demo.webm", mode="fullscreen", loop=True)
    show.wait_video()
    for page in (show.admin, show.assistant):
        page.wait_for_function("document.querySelector('#mc-callout').textContent.includes('影片')")
    ignored(lambda: [all_keys(p) for p in (show.admin, show.assistant, stage)], "movie")
    show.video("stop")
    assert_no_camera(show, "before human mode")
    show.change_mode("human")
    show.wait_mc(lambda d: not d["stage"]["rigReady"])
    for page in (show.admin, show.assistant):
        page.wait_for_function("""document.querySelector('#mc-controls [data-mode="human"]')
                                   ?.getAttribute('aria-pressed')==='true'""")
    ignored(lambda: [all_keys(p) for p in (show.admin, show.assistant, stage)], "no rig")
    show.change_mode("manual")
    show.wait_mc(lambda d: d["stage"]["rigReady"], 22, "manual stage remounted")

    show.note("Panic while playing, disabled cards and manual restore")
    abort = send(stage, "A")
    cancelled = playing("insert", texts["bonus_hype"], expect=abort)
    assert_no_camera(show, "before panic")
    show.spin("Shift+X", show.assistant)
    stop = show.until(lambda s: not s["avatar"]["enabled"] and s["director"]["mute"] == "confirmed")
    assert stop["director"]["paused"] and not stop["director"]["active"]
    stage.wait_for_function("measurements.levels.at(-1)?.audible===false && !!measurements.muted.at(-1)?.zero")
    stage.wait_for_function("document.querySelector('#avatarIframe').src==='about:blank'")
    for page in (show.admin, show.assistant):
        page.locator("#mc-restore").wait_for(state="visible")
    ignored(lambda: [all_keys(p) for p in (show.admin, show.assistant, stage, show.preview)], "panic")
    assert not show.api()["avatar"]["enabled"]
    show.click("restore", show.admin)
    restored = show.until(lambda s: s["avatar"]["enabled"] and s["director"]["stage"]["rigReady"],
                          22, "explicit restore")
    assert restored["director"]["paused"] and not restored["director"]["active"]
    stage.wait_for_timeout(350)
    assert not show.get_log("levels")[-1]["audible"]
    after = send(show.admin, "H")
    finished(playing("insert", texts["congrats"], expect=after), "H")

    events = show.get_log()
    assert [e["cueId"] for e in events if e.get("sse") and e.get("type") == "play"] == cues
    assert [e["cueId"] for e in events if e.get("event") == "started" and not e.get("retry")] == cues
    assert [e["cueId"] for e in events if e.get("event") == "ended"] == completed
    assert [e["id"] for e in show.get_log("visuals") if e.get("status") == "started"] == cues
    assert [c for c in cues if c not in completed] == [cancelled]
    source_starts = stage.evaluate("shortcutStarts")
    assert source_starts == len(cues), ("Web Audio source count", source_starts, len(cues))
    assert not [e for e in events if e.get("event") == "failed"]
    for page in (show.admin, show.assistant, show.preview):
        assert not show.get_log("levels", page)
        assert not any(e.get("event") == "started" for e in show.get_log(page=page))
    assert all(not show.get_log("media", p) for p in (show.admin, show.assistant, stage, show.preview))
    assert_no_camera(show, "end of shortcuts")
    intact()
    stats.update(starts=len(cues), sourceStarts=source_starts, ended=len(completed),
                 names=2, cancelled=1, lotteryWrites=len(forbidden))
    show.note("Shortcut matrix, queue order, panic and output ownership verified", **stats)
