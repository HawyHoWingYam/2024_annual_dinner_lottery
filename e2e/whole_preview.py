"""Check the isolated, file-only A/B player with the browser's default file policy."""

import argparse
from array import array
from decimal import Decimal, ROUND_HALF_UP
from hashlib import sha256
import io
import json
import math
from pathlib import Path
import re
import sys
import wave

from playwright.sync_api import sync_playwright
from local_page import wait_local
from offline_preview import EDGE
from programme import programme_output


ARTIFACTS = Path(__file__).resolve().parents[1] / "artifacts"
PACKS = {"A": "demo-speech-v1", "B": "demo-whole-v1"}
TAKES = {"A": "A · 原節奏", "B": "B · AI 全句"}
VOICES = {"female_lively": "女聲", "male_host": "男聲"}
SCENES = {"countdown": "倒數", "congrats": "祝賀", "bonus_hype": "加碼"}
TEN_SCENES = {**SCENES, "claim_remind": "合照", "void_redraw": "補抽"}
TEN_PACKS = {**PACKS, "B": "demo-whole-v2"}

# The preview is a closed, bundled script. Observe its existing part map
# during initial rig loading, then restore Map.set. Sample only after a WebGL
# draw. No second renderer, clock, sound source or injected pose is used.
PROBE = """(() => {
  const m=window.previewLog={plays:[], requests:0, overlap:false, draws:0,
    closed:0, blocked:0, gapStops:0, devices:0};
  const audio=[], Native=window.Audio;
  let parts, lastDraw=0, current;
  const put=Map.prototype.set;
  Map.prototype.set=function(k,v) {
    const result=put.call(this,k,v);
    if (k==='mouth_closed' && v?.meta?.id===k && v.deformedPositions instanceof Float32Array) {
      parts=this;
      Map.prototype.set=put;
    }
    return result;
  };
  for (const method of ['drawArrays','drawElements']) {
    const draw=WebGL2RenderingContext.prototype[method];
    WebGL2RenderingContext.prototype[method]=function(...args) {
      const result=draw.apply(this,args);
      m.draws++;
      return result;
    };
  }
  const live=()=>audio.filter(a=>!a.paused && !a.ended);
  const opacity=key=>{
    const p=parts?.get(key);
    return p?.meta.visible ? p.liveOpacity : 0;
  };
  function sample() {
    requestAnimationFrame(sample);
    const running=live();
    if (running.length>1) m.overlap=true;
    if (!parts || m.draws===lastDraw) return;
    lastDraw=m.draws;
    m.closed=opacity('mouth_closed');
    if (!current || !running.includes(current.element) || !current.element.currentSrc) return;
    const p=current.row;
    p.frames++;
    if (Math.max(opacity('mouth_cavity'),opacity('mouth_pout'))>.3 && m.closed<.5) p.open++;
    const arm=opacity('arm_L_cheer')>.5 ? 'arm_L_cheer' : 'arm_L';
    if (opacity(arm)>.5) {
      const mesh=parts.get(arm).deformedPositions;
      let x=0,y=0;
      for(let i=0;i<mesh.length;i+=2) { x+=mesh[i]; y+=mesh[i+1]; }
      x=2*x/mesh.length; y=2*y/mesh.length;
      const start=p.arms[arm]??=[x,y];
      p.travel=Math.max(p.travel,Math.hypot(x-start[0],y-start[1]));
    }
  }
  requestAnimationFrame(sample);
  window.Audio=class extends Native {
    constructor(...args) {
      super(...args);
      audio.push(this);
      m.requests++;
      let row;
      this.addEventListener('playing',()=>{
        if (live().length>1) m.overlap=true;
        row={src:this.currentSrc, ms:Math.round(this.duration*1000), started:performance.now(),
             frames:0, open:0, arms:{}, travel:0, ended:false, audible:!this.muted && this.volume>0,
             interruptions:0};
        current={row,element:this};
        m.plays.push(row);
      },{once:true});
      // Ignore initial buffering and the pause event of a natural finish.
      for (const type of ['waiting','pause','error']) this.addEventListener(type,()=>{
        if (row && !row.ended && !this.ended && this.currentTime<this.duration-0.002) row.interruptions++;
      });
      this.addEventListener('ended',()=>{
        row.ended=true;
        row.end=performance.now();
        row.finalMs=Math.round(this.currentTime*1000);
        if (m.cancelPair) {
          m.cancelPair=false;
          // Queue the real stop button after the ended handler arms B.
          setTimeout(()=>{
            if (document.querySelector('#status').textContent.includes('準備播放 B')) {
              document.querySelector('#stop').click();
              m.gapStops++;
            }
          },0);
        }
      },{once:true});
    }
  };
  window.playerState=()=>({running:live().length, ms:(current?.element.currentTime||0)*1000,
    bars:document.querySelectorAll('#wave .heard').length,
    status:document.querySelector('#status')?.textContent});
  document.addEventListener('securitypolicyviolation',()=>m.blocked++);
  if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia=async()=>{
    m.devices++;
    throw Error('Device access is forbidden in a file preview');
  };
})()"""


def local_bytes(path):
    assert path.resolve(strict=True) == path and path.is_file()
    return path.read_bytes()


def envelope(blob, ms):
    """Independently reproduce the preview's 20 ms RMS envelope from signed PCM."""
    with wave.open(io.BytesIO(blob)) as pcm:
        assert (pcm.getframerate(), pcm.getsampwidth(), pcm.getnchannels()) == (24000, 2, 1)
        samples = array("h", pcm.readframes(pcm.getnframes()))
    if sys.byteorder != "little":
        samples.byteswap()
    assert abs(len(samples) / 24 - ms) <= 1
    levels = []
    for start in range(0, len(samples), 480):
        segment = samples[start:start+480]
        rms = math.sqrt(sum(x*x for x in segment) / len(segment)) / 32768
        levels.append(math.floor(100 * min(1, rms * 5.2) + .5))
    assert sum(v > 10 for v in levels) > 10
    return levels


def matrix(source, extra=False):
    # Only the requested pair of synthetic libraries can supply the audio.
    scenes, packs = (TEN_SCENES, TEN_PACKS) if extra else (SCENES, PACKS)
    html = local_bytes(source).decode("utf-8")
    data = json.loads(re.search(r'<script type="application/json" id="data">(.*?)</script>', html, re.S)[1])
    assert data["kind"] == "whole" and data["id"] == "onigiri_mc"
    assert data["voices"] == VOICES and data["titles"] == scenes
    assert data["styles"] == {"lively": "元氣"} and data["moods"] == {"excited": "興奮"}
    assert data["scenes"].keys() == scenes.keys()
    if extra:
        assert data.pop("extra") is True
    assert set(data) == {"id", "render", "props", "rig", "kind", "voices", "styles", "moods",
                         "titles", "scenes", "takes"}
    assert all(p["src"].startswith("data:image/png;base64,") for p in data["rig"]["parts"])
    index = {}
    for choice, version in packs.items():
        base = ARTIFACTS / version
        raw = local_bytes(base / "manifest.json")
        pack = json.loads(raw)
        assert pack["version"] == pack["demoModel"] == version and pack["synthetic"] is True
        assert pack["channel"] == "roles"
        if choice == "A":
            baseline = sha256(raw).hexdigest()
        else:
            whole = pack["whole"]
            assert local_bytes(base / "synthetic.only") == sha256(raw).hexdigest().encode("ascii")
            assert whole["baseVersion"] == packs["A"] and whole["baseManifestSha256"] == baseline
            assert pack["reviewStatus"] == "synthetic-unreviewed"
            assert len(whole["replacements"]) == len(scenes) * len(VOICES)
            if extra:
                assert whole["comparison"] == "expressive-compare-02"
                assert whole["selection"] == "voice-picks-02.json"
                assert len({p["sourceSha256"] for p in whole["replacements"]}) == 10
        for voice in VOICES:
            for scene in scenes:
                key = f"{scene}/{voice}/lively/excited/{choice}"
                row, = [r for r in pack["entries"] if r["category"] == "soundboard" and
                        r["key"] == "soundboard_" + scene and r["voiceId"] == voice and
                        r["personality"] == "lively" and r["emotion"] == "excited"]
                take, action = data["takes"][key], data["scenes"][scene]
                assert set(take) == {"sha", "ms", "levels", "expression"}
                assert set(action) == {"title", "line", "motionPreset", "props", "keyframes"}
                assert action["line"] == row["spokenText"] and action["title"] == scenes[scene]
                assert action["motionPreset"] == row["motionPreset"] and action["keyframes"]
                if scene not in SCENES:
                    assert action["props"]["prop_void_sweat"] is (scene == "void_redraw")
                assert re.fullmatch("[0-9a-f]{64}", take["sha"]) and take["sha"] == row["sha256"]
                assert take["ms"] == row["durationMs"] and row["ext"] == "wav"
                path = base / "audio" / (take["sha"] + ".wav")
                audio = local_bytes(path)
                assert sha256(audio).hexdigest() == take["sha"]
                assert take["levels"] == envelope(audio, take["ms"]), key
                if choice == "B":
                    match, = [p for p in pack["whole"]["replacements"] if p["voiceId"] == voice and
                              p["scene"] == scene]
                    assert match["engine"] == "VoxCPM2" and match["sha256"] == take["sha"]
                    assert match["previousSha256"] == index[key[:-1] + "A"]["sha"]
                    assert match["takeId"] == row["takeId"] and match["durationMs"] == take["ms"]
                    assert take["expression"] == data["takes"][key[:-1] + "A"]["expression"]
                    if scene not in SCENES:
                        assert re.fullmatch("[0-9a-f]{64}", match["anchorSha256"])
                        assert any(p["voiceId"] == voice and p["scene"] in SCENES and p["anchorSha256"] is None
                                   and p["sourceSha256"] == match["anchorSha256"] for p in whole["replacements"])
                index[key] = dict(uri=path.as_uri(), ms=take["ms"], line=action["line"], sha=take["sha"])
    assert data["takes"].keys() == index.keys()
    assert len(index) == len({r["sha"] for r in index.values()}) == (20 if extra else 12)
    return index


def check(page, folder, source, index, extra=False):
    scenes, packs = (TEN_SCENES, TEN_PACKS) if extra else (SCENES, PACKS)
    allowed = {source.as_uri(), *(r["uri"] for r in index.values())}
    failures = []

    def local(url):
        return url in allowed or url.startswith(("data:", "blob:"))

    def route(request):
        if local(request.request.url):
            request.continue_()
        else:
            failures.append("unexpected resource")
            request.abort()

    page.context.route("**/*", route)
    page.context.on("request", lambda r: None if local(r.url) else failures.append("unexpected request"))
    page.on("websocket", lambda _: failures.append("WebSocket"))
    page.on("pageerror", lambda err: failures.append(str(err)[:160]))
    page.add_init_script(PROBE)
    page.goto(source.as_uri())
    wait_local(page, "previewLog.draws>1 && previewLog.closed>.9 && document.querySelector('#message').hidden")
    assert page.locator("body").get_attribute("data-kind") == "whole"
    assert ("兩把聲 × 五句對白" if extra else "兩把聲 × 三句對白") in page.locator(".headline").inner_text()
    assert not page.locator("#copy,#reference,#styles,#moods,iframe,form").count()
    assert not page.evaluate("previewLog.requests")
    assert page.locator("#take").inner_text() == TAKES["B"]
    assert page.locator("#stop").is_disabled()
    for group, choices in (("titles", scenes), ("voices", VOICES)):
        assert page.locator("#" + group + " button").evaluate_all(
            "b=>Object.fromEntries(b.map(el=>[el.value,el.textContent]))") == choices
        assert page.locator(f"#{group} button[aria-pressed=true]").get_attribute("value") == next(iter(choices))
    page.screenshot(path=folder / "initial.png", full_page=True)

    def choose(group, value):
        button = page.locator(f'#{group} button[value="{value}"]')
        if button.get_attribute("aria-pressed") != "true":
            button.click()
        assert button.get_attribute("aria-pressed") == "true"
        assert page.locator("button[aria-pressed=true]").count() == 2

    def playing(n, scene, voice, letter):
        key = f"{scene}/{voice}/lively/excited/{letter}"
        row = index[key]
        wait_local(page, """n=>previewLog.plays.length===n+1 && playerState().running===1 &&
           playerState().ms>180 && playerState().bars>1""", arg=n, timeout=9000)
        take = page.evaluate("previewLog.plays.at(-1)")
        assert take["src"] == row["uri"] and abs(take["ms"] - row["ms"]) <= 2, key
        assert take["audible"] and not page.locator("#stop").is_disabled()
        assert page.locator("#take").inner_text() == TAKES[letter]
        assert page.locator('#compare[aria-current=true],#play[aria-current=true]').get_attribute("id") == (
            "compare" if letter == "A" else "play")
        assert page.locator("#now").inner_text() == VOICES[voice] + " · 元氣 · 興奮"
        assert page.locator("#badge").inner_text() == scenes[scene]
        prompt = page.locator("#prompt").inner_text()
        assert prompt and prompt != "undefined"
        if scene not in SCENES:
            assert ("影張靚相" if scene == "claim_remind" else "準備補抽") in prompt
        assert page.locator("#line").inner_text() == row["line"]
        # JS toFixed rounds an exact half up. Python's default rounds ties to even.
        duration = Decimal.from_float(row["ms"]/1000).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        assert page.locator("#time").inner_text().endswith(f" / {duration} s")
        assert page.locator("#status").inner_text() == "正播放 " + TAKES[letter]
        return key

    def stopped():
        wait_local(page, """playerState().running===0 && playerState().bars===0 &&
            previewLog.closed>.9 && document.querySelector('#stop').disabled""", timeout=3000)

    completed = []
    for voice in VOICES:
        choose("voices", voice)
        for scene in scenes:
            choose("titles", scene)
            offset = len(completed)
            assert page.evaluate("previewLog.requests") == offset
            page.locator("#pair").click()
            for n, letter in enumerate(packs, offset):
                key = playing(n, scene, voice, letter)
                if scene == "countdown":
                    page.screenshot(path=folder / f"{voice}-{letter}.png", full_page=True)
                if scene not in SCENES and letter == "B" and voice == "female_lively":
                    page.screenshot(path=folder / f"{scene}-{voice}-{letter}.png", full_page=True)
                wait_local(page, "i=>previewLog.plays[i].ended", arg=n, timeout=max(9000, index[key]["ms"]+4000))
                take = page.evaluate("i=>previewLog.plays[i]", n)
                take.pop("src")
                assert abs(take["finalMs"]-take["ms"]) <= 2, key
                assert take["end"] - take["started"] >= take["ms"] - 200, key
                assert take["frames"] > 5 and take["open"] > 1 and take["travel"] > 1, (key, take)
                if extra:
                    assert take["interruptions"] == 0, (key, take)
                else:
                    take.pop("interruptions")
                if letter == "B":
                    assert take["started"] >= completed[-1]["end"]
                take.pop("arms")
                completed.append(dict(key=key, sha256=index[key]["sha"], **take))
            wait_local(page, """playerState().status==='已播完' && playerState().running===0 &&
                playerState().bars===76 && previewLog.closed>.9 && document.querySelector('#stop').disabled""")

    # Interrupt a running A with B, then stop. A stale ended event must not
    # clear the new source or allow the old voice to resume.
    count, last = len(completed), next(reversed(scenes))
    assert count == len(index) == (20 if extra else 12)
    page.keyboard.press("a")
    playing(count, last, "male_host", "A")
    page.keyboard.press("b")
    playing(count+1, last, "male_host", "B")
    page.keyboard.press("Escape")
    stopped()
    page.locator("#compare").click()
    playing(count+2, last, "male_host", "A")
    choose("voices", "female_lively")
    stopped()
    assert page.locator("#take").inner_text() == TAKES["B"]
    page.locator("#play").click()
    playing(count+3, last, "female_lively", "B")
    choose("titles", "countdown")
    stopped()
    page.emulate_media(reduced_motion="reduce")
    page.locator("h1").click()
    page.keyboard.press("Space")
    playing(count+4, "countdown", "female_lively", "B")
    page.locator("#stop").click()
    stopped()

    # Also cancel within the quiet pause between files. No request for B
    # may appear after its normal delay.
    page.evaluate("previewLog.cancelPair=true")
    page.locator("#pair").click()
    key = playing(count+5, "countdown", "female_lively", "A")
    wait_local(page, "previewLog.gapStops===1", timeout=max(9000, index[key]["ms"]+4000))
    stopped()
    page.wait_for_timeout(850)
    for w, h in ((1024, 768), (768, 1024), (375, 812)):
        page.set_viewport_size({"width": w, "height": h})
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
        assert page.evaluate("[...document.querySelectorAll('button')].every(b=>b.scrollWidth<=b.clientWidth+1)")
        if extra:
            assert page.locator("#titles button").evaluate_all(
                "b=>b.length===5 && new Set(b.map(t=>t.offsetTop)).size===1")
        page.screenshot(path=folder / f"layout-{w}.png", full_page=True)
    stats = page.evaluate("""()=>{const {plays,...rest}=previewLog;
        return {...rest, started:plays.length, ended:plays.filter(p=>p.ended).length, running:playerState().running}}""")
    assert stats["started"] == stats["requests"] == count+6 and stats["ended"] == count+1, stats
    assert not any(stats[k] for k in ("overlap", "blocked", "devices", "running")), stats
    assert not failures, failures
    return dict(completed=completed, controls=stats, unexpectedRequests=0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--page", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--extra", action="store_true", help="Check all ten A/B pairs from demo-whole-v2")
    args = parser.parse_args()
    source, folder = args.page.absolute(), args.out.absolute()
    if (not __debug__ or source.parent != ARTIFACTS or source.suffix != ".html" or folder.resolve() != folder
            or not (folder.parent == ARTIFACTS or programme_output(folder, ARTIFACTS, "whole_preview"))):
        parser.error("Use an isolated preview HTML and a new output folder directly under artifacts")
    if args.extra and source.name != "onigiri-whole-v2.html":
        parser.error("--extra requires artifacts/onigiri-whole-v2.html")
    index = matrix(source, args.extra)
    folder.mkdir(exist_ok=False)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.is_file() else None,
                                     args=["--mute-audio", "--use-fake-device-for-media-stream"])
        try:
            context = browser.new_context(viewport={"width": 1440, "height": 810}, offline=True,
                                          service_workers="block")
            result = check(context.new_page(), folder, source, index, args.extra)
            if args.extra:
                result["packs"] = TEN_PACKS
            result["version"] = browser.version
            report = json.dumps(result, ensure_ascii=False, indent=2)
            (folder / "result.json").write_text(report + "\n", encoding="utf-8")
            print(report)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
