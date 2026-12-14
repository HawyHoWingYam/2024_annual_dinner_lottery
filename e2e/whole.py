"""Isolated playback of six or ten selected full-sentence takes and three controls."""

import argparse
from array import array
import io
import sys
import wave
from hashlib import sha256
import json
from pathlib import Path
import re
import tempfile
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

from demo import AUDIO, ROLES, VERSION as BASE, VOICES, role, select_role
from rehearsal import ROOT, Show


WHOLE = "demo-whole-v1"
BACKUP = "demo-backup-v1"
SCENES = ("countdown", "congrats", "bonus_hype")
EXTRA = ("claim_remind", "void_redraw")
ARTIFACTS = ROOT / "artifacts"
NOTICE = "全句試演 · 元氣＋興奮 · 倒數／祝賀／加碼"

# Observe the exact bytes decoded into the buffer that starts on the MC
# context. Keep only the digest, timing and post-gain signal measurements.
OUTPUT = """() => {
  const monitor = window.masterMonitor, ctx = monitor.context;
  if (ctx.state !== 'running') throw Error('Projection audio is not unlocked');
  const decode = ctx.decodeAudioData, hashes = new WeakMap();
  const sources = AudioBufferSourceNode.prototype, start = sources.start;
  const samples = new Float32Array(monitor.fftSize);
  const log = window.wholeAudio = {plays:[], active:0, peakActive:0};
  ctx.decodeAudioData = function(bytes, ...args) {
    const hash = crypto.subtle.digest('SHA-256', bytes.slice(0)).then(data =>
      Array.from(new Uint8Array(data), n=>n.toString(16).padStart(2,'0')).join(''));
    const pending = decode.call(this, bytes, ...args);
    pending.then(buf=>hashes.set(buf, hash), ()=>{});
    return pending;
  };
  sources.start = function(...args) {
    if (this.context !== ctx) return start.apply(this, args);
    const row = {start:Date.now(), durationMs:Math.round(this.buffer.duration*1000),
                 audible:0, peak:0, sha256:null};
    log.plays.push(row);
    hashes.get(this.buffer)?.then(digest=>{ row.sha256=digest; });
    log.peakActive = Math.max(log.peakActive, ++log.active);
    const timer = setInterval(()=>{
      monitor.getFloatTimeDomainData(samples);
      let peak = 0;
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      row.peak = Math.max(peak, row.peak);
      if (peak > .001) row.audible++;
    }, 12);
    this.addEventListener('ended', ()=>{
      clearInterval(timer);
      row.end = Date.now();
      log.active--;
    }, {once:true});
    return start.apply(this, args);
  };
}"""

# Observe the renderer used by the Studio iframe after each successful draw.
# A cue must actually animate the arm and open and close the mouth sprite.
ACTOR = """async () => {
  const path = '/src/engine/webglRenderer.ts';
  const asset = performance.getEntriesByType('resource').find(e=>new URL(e.name).pathname===path);
  const {Live2DWebGLRenderer} = await import(asset?.name || new URL(path, location.href).href);
  const proto = Live2DWebGLRenderer.prototype, render = proto.render;
  const log = window.wholeActor = {draws:0, cues:[], overlap:false};
  let cue;
  addEventListener('message', e=>{
    const m=e.data;
    if (e.source!==parent || m?.type!=='AVATAR_AUDIO_FRAME') return;
    if (m.status==='started') {
      if (cue && !cue.closed) log.overlap=true;
      cue={id:m.cueId, seq:m.seq, motion:m.motionPreset, frames:0, open:0,
           vowels:m.segments?.flatMap(s=>s.visemes??[])??[], rounded:0, spread:0,
           question:m.question?.untilMs??0, face:[], keys:m.keyframes?.length??0, positions:[], ms:0, focusFrames:0, starsMax:0, browMax:0,
           armMin:1, armMax:-1, jawMax:0, elevated:0, fan:0, ended:false, closed:false};
      log.cues.push(cue);
    }
    if (!cue || cue.id!==m.cueId || cue.seq!==m.seq) return;
    if (m.status==='playing') cue.ms=Math.round(m.timeMs);
    if (['ended','error','interrupted'].includes(m.status)) cue.ended=m.status;
  },true);
  proto.render = function(p, opts) {
    const result=render.call(this,p,opts);
    if (this.contextLost || !this.parts.length || !Number.isFinite(this.fOpenAlpha)) return result;
    log.draws++;
    if (cue && !cue.ended) {
      cue.frames++;
      cue.positions.push([cue.ms, p.ParamAngleY, p.ParamArmL]);
      if (cue.motion==='void_shrug') {
        const drop = this.parts.some(r=>r.meta.id==='prop_void_sweat' && r.meta.visible && r.liveOpacity>.5);
        cue.face.push([cue.ms,p.ParamEyeStarry,drop]);
      }
      if (this.fOpenAlpha>=.5) {
        cue.open++;
        if (this.fMouthPucker>.18 || this.fMouthFunnel>.30) cue.rounded++;
        if (this.fMouthForm>.4 && this.fMouthFunnel<.15) cue.spread++;
      }
      if (cue.ms >= 450) {
        cue.focusFrames++;
        cue.starsMax = Math.max(cue.starsMax, p.ParamEyeStarry);
        cue.browMax = Math.max(cue.browMax, p.ParamBrowLY, p.ParamBrowRY);
      }
      cue.jawMax=Math.max(cue.jawMax,p.ParamMouthOpenY);
      cue.armMin=Math.min(cue.armMin,p.ParamArmL);
      cue.armMax=Math.max(cue.armMax,p.ParamArmL);
      if (this.parts.some(r=>r.meta.id==='prop_matsuri_fan' && r.meta.visible && r.liveOpacity>.5)) {
        cue.fan++;
        if (p.ParamAngleY>7 && p.ParamArmL>.30) cue.elevated++;
      }
    } else if (cue?.ended==='ended' && this.fOpenAlpha===0 && p.ParamMouthOpenY<.03) {
      cue.closed=true;
    }
    return result;
  };
}"""


def read_json(path):
    assert path.resolve(strict=True) == path
    return json.loads(path.read_bytes())


def version(show):
    return "demo-whole-v2" if show.args.suite in ("whole-extra", "showcase-extra") else WHOLE


def selection(extra=False):
    # The comparison identifies audio, not an event. Its planHash belongs to
    # the original listening comparison. The isolated show has its own plan.
    picks = read_json(ARTIFACTS / ("voice-picks-02.json" if extra else "voice-picks-01.json"))
    scenes = SCENES + EXTRA if extra else SCENES
    assert picks["schema"] == 1 and re.fullmatch("[0-9a-f]{64}", picks["comparisonId"])
    if "planHash" in picks:
        assert re.fullmatch("[0-9a-f]{64}", picks["planHash"])
    if "baseVersion" in picks:
        assert isinstance(picks["baseVersion"], str) and picks["baseVersion"]
    expected = {(*role(r), "soundboard_" + r["scene"]): r["sha256"] for r in picks["picks"]}
    assert len(picks["picks"]) == len(set(expected.values())) == len(VOICES)*len(scenes)
    assert set(expected) == {(v, "lively", "excited", "soundboard_" + s) for v in VOICES for s in scenes}
    assert all(re.fullmatch("[0-9a-f]{64}", h) for h in expected.values())
    return picks["comparisonId"], expected


def library(show, comparison, expected):
    root = show.temp.resolve(strict=True)
    assert show.args.suite in ("whole", "whole-extra", "showcase-extra") and urlsplit(show.url).hostname == "127.0.0.1"
    assert root.parent == Path(tempfile.gettempdir()).resolve() and root.name.startswith("mc-e2e-")
    assert (root / "synthetic.only").read_text() == "isolated"
    cache = root / "data/audio_cache"
    assert (cache / ".synthetic-testing").read_text() == "synthetic"

    def index(version, channel, size):
        manifest = read_json(ARTIFACTS / version / "manifest.json")
        assert manifest["synthetic"] is True and manifest["version"] == version and manifest["channel"] == channel
        if version != BASE:
            installed = cache / "packs" / (channel + "-" + version)
            assert read_json(installed / "manifest.json") == manifest
        rows = {(*role(r), r["key"]): r for r in manifest["entries"]}
        assert len(rows) == len(manifest["entries"]) == size
        return manifest, rows

    original, base = index(BASE, "roles", 1580)
    isolated, whole = index(version(show), "roles", 1580)
    backup, edge = index(BACKUP, "edge", 84)
    assert original["planHash"] == isolated["planHash"] == backup["planHash"] and base.keys() == whole.keys()
    record = isolated["whole"]
    assert isolated["reviewStatus"] == "synthetic-unreviewed"
    assert record["baseVersion"] == BASE and record["comparisonId"] == comparison
    assert record["baseManifestSha256"] == sha256((ARTIFACTS / BASE / "manifest.json").read_bytes()).hexdigest()
    assert len(record["replacements"]) == len(expected)
    assert {(*role(r), "soundboard_" + r["scene"]): r["sha256"] for r in record["replacements"]
            if r["engine"] == "VoxCPM2"} == expected
    assert {k: r["sha256"] for k, r in whole.items() if r["sha256"] != base[k]["sha256"]} == expected
    assert len({r["sha256"] for r in edge.values()}) == 72
    for key, row in whole.items():
        assert row["ext"] == "wav"
        for field in ("category", "text", "scriptHash", "motionPreset"):
            assert row[field] == base[key][field], (key, field)
        if key not in expected:
            for field in ("durationMs", "segments", "timingSource"):
                assert row[field] == base[key][field], (key, field)
    return whole, edge


def speech_spans(wav):
    # Independent of Studio's keyframes: measure where speech begins after
    # each silence in the selected synthetic WAV, and sample actual draws.
    with wave.open(io.BytesIO(wav), "rb") as src:
        assert (src.getnchannels(),src.getsampwidth(),src.getframerate()) == (1,2,24000)
        pcm = array("h",src.readframes(src.getnframes()))
    if sys.byteorder != "little":
        pcm.byteswap()
    spans = []
    for i in range(0,len(pcm),480):
        block = pcm[i:i+480]
        if sum(x*x for x in block) <= len(block)*(.015*32768)**2:
            continue
        ms = i//24
        if spans and ms-spans[-1][1] < 80:
            spans[-1][1] = ms+20
        else:
            spans.append([ms,ms+20])
    return [p for p in spans if p[1]-p[0]>=60]


def check_rhythm(kind, wav, actor):
    spans = speech_spans(wav)
    samples = actor.pop("positions")
    assert len(samples) >= 24 and actor["keys"] >= 10
    accents = []
    def hit(label, at, accept, low=False):
        values = [(t,y) for t,y,arm in samples if at-100<=t<=at+310 and accept(y,arm)]
        assert values, (label, at, spans, [(t, round(y,2),round(a,2)) for t,y,a in samples if abs(t-at)<200])
        time = min(values,key=lambda x:x[1])[0] if low else values[0][0]
        accents.append(dict(label=label,voice=at,visual=time,deltaMs=time-at))
    if kind == "countdown":
        assert len(spans) == 5, spans
        for n, (at, _) in zip([3,2,1],spans[1:4]):
            hit("number-"+str(n),at,lambda y,arm: y < -1,low=True)
        hit("reveal",spans[-1][0],lambda y,arm: y>7 and arm>.30)
    elif kind in EXTRA:
        # Measure directly from the decoded samples. Ignore interruptions
        # before the question and the shorter lead-in to 準備補抽.
        start, end = spans[0][0], spans[-1][1]
        breaks = [(b[0]-a[1],b[0]) for a,b in zip(spans,spans[1:])
                  if a[1]-start >= 1000 and 0.29 <= (b[0]-start)/(end-start) <= .65
                  and end-b[0] >= 1350 and b[0]-a[1] >= 120]
        assert breaks, (kind, spans)
        main = max(breaks, key=lambda gap: gap[0])[1]
        if kind == "void_redraw":
            assert abs(main-actor["question"]) <= 40
            face = actor.pop("face")
            early = [(s,d) for t,s,d in face if 450 <= t < main-250]
            late = [(s,d) for t,s,d in face if main+350 <= t < end-150]
            assert len(early) > 10 and len(late) > 10
            assert max(s for s,_ in early) < .02 and all(d for _,d in early)
            assert min(s for s,_ in late) > .75 and not any(d for _,d in late)
            actor["facialTransition"] = dict(before=len(early), after=len(late),
                                              starsEarlyMax=max(s for s,_ in early), starsLateMin=min(s for s,_ in late))
        hit("photo" if kind == "claim_remind" else "redraw", main, lambda y,arm: y>3 and arm>.42)
    elif kind == "bonus_hype":
        main = max(((b[0]-a[1],b[0]) for a,b in zip(spans,spans[1:]) if b[0]>1500))[1]
        hit("invite",main,lambda y,arm:y>7 and arm>.30)
    else:
        assert kind=="congrats"
        # The full travel of this open palm is .68, not 1.
        hit("applause",spans[1][0],lambda y,arm:y>3 and arm>.68*.7)
    return accents


def play(show, row, label, *, reading=False, backup=False):
    stage = show.stage
    button = ('[data-action=award-present][data-section-id=B1][data-skip-cover=true]:not([data-display-only])'
              if reading else '[data-action="avatar-speak-preset"][data-preset-id="' +
              row["key"].removeprefix("soundboard_") + '"]')
    prefix = "edge-" + BACKUP if backup else "roles-" + version(show)
    path = AUDIO + "packs/" + prefix + "/audio/" + row["sha256"] + (".mp3" if backup else ".wav")
    show.note("Playing on projection", case=label, version=prefix)
    offset = len(show.get_log())
    index = len(show.measurements["whole"]["played"])
    with stage.expect_response(lambda r: urlsplit(r.url).path.startswith(AUDIO), timeout=9500) as request:
        show.admin.locator(button).click()
        stage.bring_to_front()
    response = request.value
    assert response.status == 200 and urlsplit(response.url).path == path, (label, response.status, response.url)
    cue = show.wait_playing("name" if reading else "insert", timeout=8)["active"]["id"]
    if not backup:
        stage.wait_for_function("""id=>measurements.visuals.some(v=>v.id===id && v.status==='started') &&
          document.querySelector('#avatarStageSlot').getAttribute('aria-hidden')==='false'""", arg=cue)
        if reading:
            assert stage.locator("#awardGrid .is-speaking-highlight .winner-name").inner_text().strip() == "小青"
        show.rig().wait_for_function("id=>wholeActor.cues.some(c=>c.id===id && c.open>=2)", arg=cue)
        if label.endswith("void_redraw"):
            show.rig().wait_for_function("wholeActor.cues.at(-1).ms >= 700")
        show.shot("whole-" + label)
        if label.endswith("void_redraw"):
            show.rig().wait_for_function("()=>{const c=wholeActor.cues.at(-1); return c.ms>=c.question+430}")
            show.shot("whole-" + label + "-invite")
    else:
        stage.wait_for_function("document.querySelector('#avatarStageSlot').classList.contains('is-hidden')")
    idle = show.wait_idle(timeout=row["durationMs"] / 1000 + 5)
    assert not idle["failed"] and not idle["queued"] and (not reading or idle["progress"]["next"] == 1)
    stage.wait_for_function("""i=>wholeAudio.plays[i]?.end && wholeAudio.plays[i].sha256 &&
        !wholeAudio.active && measurements.levels.at(-1)?.audible===false""", arg=index, timeout=3000)
    audio = stage.evaluate("wholeAudio")
    assert len(audio["plays"]) == index + 1 and audio["peakActive"] == 1
    output = audio["plays"][index]
    assert output["sha256"] == row["sha256"] == sha256(response.body()).hexdigest()
    assert output["audible"] >= 5 and output["peak"] > .005, output
    events = [e for e in show.get_log()[offset:] if e.get("type") == "play" or
              e.get("event") in ("started", "ended", "interrupted", "error")]
    assert [e.get("event") or e.get("type") for e in events] == ["play", "started", "ended"], label
    assert all(e["cueId"] == cue for e in events)
    assert events[0]["voiceId"] == row["voiceId"] and bool(events[0].get("name")) == reading
    assert events[1]["durationMs"] == output["durationMs"]
    assert output["end"] - output["start"] >= output["durationMs"] - 100
    result = dict(case=label, voice=row["voiceId"], key=row["key"], library=prefix, **output)
    if not backup:
        assert abs(output["durationMs"] - row["durationMs"]) <= 2
        rig = show.rig()
        rig.wait_for_function("id=>wholeActor.cues.at(-1)?.id===id && wholeActor.cues.at(-1).closed", arg=cue)
        actor = rig.evaluate("wholeActor")
        assert len(actor["cues"]) == index + 1 and not actor["overlap"]
        rendered = actor["cues"][-1]
        assert rendered["ended"] == "ended" and rendered["open"] >= 2 and rendered["jawMax"] > .12
        if not reading:
            assert rendered["motion"] == row["motionPreset"]
            travel = rendered["armMax"] - rendered["armMin"]
            if row["motionPreset"] == "roof_open_hype":
                # The authored cheer grip maps -1..+1 to .04.. .41 when
                # carrying a fan. Check visible fan, lifted arm and head
                # together, and require the prop to remain in reach.
                assert rendered["fan"] > 10 and rendered["elevated"] > 5, rendered
                assert .31 < rendered["armMax"] <= .411 and travel > .15, rendered
            else:
                assert rendered["armMax"] > .42 and travel > .25, rendered
        if reading:
            assert rendered["focusFrames"] > 3 and rendered["starsMax"] < .02 and rendered["browMax"] < .08, rendered
        if label not in ("name", "other-role", "backup"):
            result["accents"] = check_rhythm(row["key"].removeprefix("soundboard_"),response.body(),rendered)
        else:
            rendered.pop("positions")
        result["actor"] = rendered
    show.measurements["whole"]["played"].append(result)


def run_whole(show):
    extra = show.args.suite == "whole-extra"
    scenes = SCENES + EXTRA if extra else SCENES
    comparison, expected = selection(extra)
    whole, edge = library(show, comparison, expected)
    state = show.api()
    d = state["director"]
    flags = dict(demoVoices=True, demoBackup=True, demoWhole=True, enableDevices=True)
    if extra:
        flags["demoExtra"] = True
    assert d["rehearsal"] == flags
    assert d["pack"]["activeVersion"] == version(show) and d["pack"]["edgeVersion"] == BACKUP
    assert set(map(role, d["pack"]["roles"])) == ROLES and d["stage"]["rigReady"]
    assert not state["records"] and not state["round"] and d["mode"] == "auto"
    notice = show.admin.locator("#rehearsalNotice")
    notice.wait_for(state="visible")
    banner = notice.inner_text()
    assert "隔離綵排" in banner and NOTICE in banner and "粵語備播" in banner, banner
    assert ("／合照／補抽" in banner) == extra, banner
    setup = show.admin.locator("#mc-setup > summary")
    if not show.admin.locator("#mc-setup").evaluate("el=>el.open"):
        setup.click()
    coverage = show.admin.locator("#mc-missing")
    coverage.wait_for(state="visible")
    assert "只供綵排" in coverage.inner_text(), coverage.inner_text()
    assert version(show) in show.admin.locator("#mc-pack-info").inner_text()
    setup.click()
    show.admin.evaluate("document.querySelector('#aimc').scrollIntoView({behavior:'instant'})")
    assert not show.stage.locator("#rehearsalNotice:visible").count()
    show.shot("whole-notice", show.admin)
    results = show.measurements["whole"] = dict(comparisonId=comparison, unchanged=1580-len(expected), played=[])
    requests = []
    for label, page in show.pages.items():
        page.on("response", lambda r, name=label: requests.append(name)
                if urlsplit(r.url).path.startswith(AUDIO) else None)
    show.stage.evaluate(OUTPUT)
    rig = show.rig()
    rig.evaluate(ACTOR)
    rig.wait_for_function("wholeActor.draws>=3")
    for voice in VOICES:
        chosen = (voice, "lively", "excited")
        select_role(show, chosen)
        for scene in scenes:
            play(show, whole[(*chosen, "soundboard_" + scene)], voice + "-" + scene)
    assert {p["sha256"] for p in results["played"]} == set(expected.values())

    # Same sound card in another role, the B1 name and the independent 3A
    # MP3 all remain on their own routes. Enter audio-only mode last.
    other = ("male_host", "warm", "happy")
    select_role(show, other)
    play(show, whole[(*other, "soundboard_countdown")], "other-role")
    name = next(r for r in whole.values() if r["voiceId"] == other[0] and
                r["category"] == "award-winner" and r["text"] == "活動策劃部，小青！")
    select_role(show, ("male_host", "lively", "excited"))
    play(show, name, "name", reading=True)
    show.clean_exit()
    show.until(lambda s: s["stageMode"] == "lottery")
    assert not rig.evaluate("captureLog.length")
    select_role(show, ("male_host", "lively", "excited"))
    show.change_mode("audio", "admin")
    play(show, edge[("male_host", "lively", "neutral", "soundboard_countdown")], "backup", backup=True)
    assert requests == ["stage"] * (len(expected) + 3), requests
    assert not show.get_log("levels", show.admin) and not show.admin.evaluate("!!window.masterMonitor")
    assert not any(show.get_log("media", page) for page in show.pages.values())
    assert not show.api()["records"] and not show.api()["round"]
    deltas = [abs(a["deltaMs"]) for p in results["played"] for a in p.get("accents",[])]
    assert len(deltas) == (16 if extra else 12), deltas
    show.note("Selected takes, other role, name and spoken backup complete", clips=len(results["played"]),
              accents=len(deltas), slowestAccentMs=max(deltas))
    assert max(deltas)<=150, deltas


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--extra", action="store_true", help="Include the photo and redraw takes in demo-whole-v2")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--dist", type=Path, default=ARTIFACTS / "e2e-static")
    parser.add_argument("--studio", type=Path, default=ROOT.parent / "langcore-live2d-studio")
    args = parser.parse_args()
    if not __debug__ or ARTIFACTS.resolve() not in args.out.resolve().parents or args.out.resolve() != args.out.absolute():
        raise ValueError("Use a new folder under artifacts with checks enabled")
    args.out.mkdir(exist_ok=False)
    args.suite = "whole-extra" if args.extra else "whole"
    args.gpu, args.normal, args.mic_wav, args.inference = "default", True, None, "cpu"
    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
        show = Show(args, temp)
        ok = False
        try:
            show.launch(pw, with_rig=True, voice=False)
            run_whole(show)
            assert not show.errors, show.errors[:3]
            ok = True
            show.note("ok")
        finally:
            try:
                show.report(ok)
            finally:
                try:
                    if hasattr(show, "browser"):
                        show.browser.close()
                finally:
                    show.close()


if __name__ == "__main__":
    main()
