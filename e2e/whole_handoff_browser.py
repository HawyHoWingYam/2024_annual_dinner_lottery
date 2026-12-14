"""Exercise the offline synthetic LLVC comparison through a silent Web Audio sink."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import sys

from playwright.sync_api import sync_playwright

if __package__:
    from .local_page import wait_local
    from .programme import programme_output
else:
    from local_page import wait_local
    from programme import programme_output

ROOT = Path(__file__).resolve().parents[1]
ART = ROOT / "artifacts"
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
sys.path.insert(0, str(ROOT / "server/scripts"))
try:
    import whole_handoff as handoff  # standard library only, never call build() or sources()
finally:
    sys.path.pop(0)

VOICES = {"female_lively": "女聲", "male_host": "男聲"}
SCENES = {"countdown": "倒數", "congrats": "祝賀", "bonus_hype": "加碼"}
SIZES = ((1440, 960), (960, 900), (390, 844))
STAGE = {"threshold": -6, "knee": 3, "ratio": 14, "attack": .002, "release": .12}
FIXED_DB = {"female_lively": 4.0, "male_host": 4.5}
MODES = {"raw":"原音量", "matched":"配平", "compensated":"角色補償"}


def key(role, scene, source=None):
    return f"{role}-{scene}-" + (f"wet-{source}" if source else "whole")


def read(path, cap):
    assert path.is_file() and not path.is_symlink() and path.resolve(strict=True) == path
    assert 0 < path.stat().st_size <= cap
    return path.read_bytes()


def verify(source, out):
    """Validate exact template, pinned public identities, all WAVs and embedded bytes before navigation."""
    source, out = source.absolute(), out.absolute()
    folder = source.parent
    standalone = out.parent == ART and re.fullmatch(r"handoff-check-[a-zA-Z0-9_-]+", out.name)
    if (not __debug__ or folder.parent != ART or source.name != "review.html" or
            not re.fullmatch(r"whole-handoff-[a-zA-Z0-9_-]+", folder.name) or
            out.exists() or out.is_symlink() or out.resolve() != out or
            not (standalone or programme_output(out, ART, "whole_handoff_browser"))):
        raise ValueError("Use artifacts/whole-handoff-XX/review.html and a new artifacts/handoff-check-XX")
    report = json.loads(read(folder / "metrics.json", 1024*1024))
    assert report["format"] == "whole-handoff-v1" and report["synthetic"] is True
    assert report["source"] == "demo-whole-v1" and report["lines"] == handoff.LINES
    assert re.fullmatch("[0-9a-f]{64}", report["manifestSha256"])
    assert report["stage"] == dict(rate=48000, master=1, measuredBeforeCompressor=True, compressor=STAGE)
    assert report.get("compensation") == dict(targetsDb=FIXED_DB, comparisonOnly=True, forcedCompressor=True), \
        "Rebuild the synthetic comparison with fixed role gain in a new directory."
    llvc = report["llvc"]
    assert llvc["block"] == 416 and llvc["rate"] == 16000
    assert llvc["graphSha256"] == "d15a5fc37023710f4aeae9548e65bf1ddcb670823d80daa8d98a4842840cac36"
    if "speakerSha256" in llvc:
        assert llvc["speakerSha256"] == "24764e4095c917db72078cf8490947a0d623a61e078b72dbfb8efbc8d76f2b46"
    pins = {(r,s): report["sources"][key(r,s)] for r in VOICES for s in SCENES}
    assert len(report["sources"]) == 6 and {k: v["sha256"] for k,v in pins.items()} == handoff.PINS
    assert handoff.references(pins) == report["references"]
    clips = report["clips"]
    assert len(clips) == 18 and len(llvc["timing"]) == 12
    assert abs(report["matchedLufs"] - handoff.level_target(clips.values())) < .001
    embedded, digests = {}, set()
    for role, scene in pins:
        for src in (None, *VOICES):
            name = key(role, scene, src)
            c = clips[name]
            assert (c["target"], c["scene"], c["source"]) == (role, scene, src)
            assert 2000 <= c["durationMs"] <= 12000
            assert abs(c["matchedGainDb"]+c["lufs"]-report["matchedLufs"]) < .001
            assert abs(c["matchedPeakDb"]-c["estimatedTruePeakDb"]-c["matchedGainDb"]) < .001
            assert c["matchedPeakDb"] <= -1.499
            fixed = FIXED_DB[role] if src else 0
            assert c["fixedGainDb"] == fixed
            assert abs(c["fixedPeakDb"]-c["estimatedTruePeakDb"]-fixed) < .001
            if src:
                t = llvc["timing"][name]
                assert t["frame_ms"] == 26 and t["frames"] * 26 == c["durationMs"]
                assert 0 <= t["p50_ms"] <= t["p95_ms"] <= t["p100_ms"]
                assert abs(c["lufs"] - clips[key(role, scene)]["lufs"] - c["deltaLu"]) < .001
                assert abs(c["fixedDeltaLu"] - c["deltaLu"] - fixed) < .001
                a, b = c["onsetMs"], clips[key(src, scene)]["onsetMs"]
                assert c["onsetDeltaMs"] == (None if None in (a,b) else a-b)
            else:
                assert c["durationMs"] == pins[role,scene]["durationMs"]
                assert c["fixedDeltaLu"] is None
            if "speakerSha256" in llvc:
                assert c["similarity"] == handoff.cosine_stats(name, role, scene, llvc["cosines"])
            for sub, field in (("stage48", "sha256"), ("wet16", "wet16Sha256")):
                if sub == "wet16" and src is None:
                    continue
                data = read(folder / sub / (name+".wav"), 3*1024*1024)
                assert data[:4] == b"RIFF" and data[8:12] == b"WAVE"
                sha = hashlib.sha256(data).hexdigest()
                assert sha == c[field] and sha not in digests, (sub, name)
                digests.add(sha)
                if sub == "stage48":
                    embedded[name] = data
    assert len(digests) == 30
    html = read(source, 64*1024*1024)
    ordered = {name: embedded[name] for name in clips}
    assert html.decode("utf-8").replace("\r\n", "\n") == handoff.page(report, ordered), "Rebuild stale handoff page"
    return source, out, report, hashlib.sha256(html).hexdigest()


PROBE = r"""
(() => {
  const log = window.handoffProbe = {blocked:[],contexts:[],plays:[],decoded:[],buses:[],overlap:false};
  function reject(name) {return () => {log.blocked.push(name); throw Error('blocked '+name)}}
  document.addEventListener('securitypolicyviolation',e=>log.blocked.push('CSP '+e.violatedDirective));
  for (const api of ['getUserMedia','getDisplayMedia','enumerateDevices','selectAudioOutput']) {
    if(navigator.mediaDevices)navigator.mediaDevices[api]=reject(api);
  }
  for (const api of ['fetch','WebSocket','EventSource','XMLHttpRequest','RTCPeerConnection','Audio','Worker'])
    window[api]=reject(api);
  navigator.sendBeacon=reject('sendBeacon');
  Object.defineProperty(navigator,'clipboard',{get:reject('clipboard')});
  const hashes=new WeakMap(), path=new WeakMap(), buses=new WeakMap();
  const connect=AudioNode.prototype.connect, disconnect=AudioNode.prototype.disconnect;
  const active=new Set();
  // Passive parallel tap. The player's original route, scheduling and compressor stay connected.
  AudioNode.prototype.connect=function(to,...rest) {
    const result=connect.call(this,to,...rest);
    path.set(this,to);
    if(to===this.context.destination){
      const tap=this.context.createAnalyser();
      tap.fftSize=1024;
      connect.call(this,tap);
      const record={index:log.buses.length,disconnected:false};
      const bus={record,tap,samples:new Float32Array(tap.fftSize),items:[],ctx:this.context};
      buses.set(this,bus);active.add(bus);log.buses.push(record);
      if(active.size>1)log.overlap=true;
    }
    return result;
  };
  AudioNode.prototype.disconnect=function(...args){
    const result=disconnect.apply(this,args), bus=buses.get(this);
    if(bus){bus.record.disconnected=true;active.delete(bus)}
    return result;
  };
  setInterval(()=>{
    for(const bus of active){
      const t=bus.ctx.currentTime;
      const now=bus.items.filter(p=>!p.cut && p.start<=t && t<p.end);
      if(now.length>1)log.overlap=true;
      if(now.length!==1)continue;
      const item=now[0];
      bus.tap.getFloatTimeDomainData(bus.samples);
      let peak=0;
      for(const x of bus.samples)peak=Math.max(peak,Math.abs(x));
      if(peak>.0001)item.signal++;
      item.peak=Math.max(item.peak,peak);
      const bar=document.querySelector('#track button.active');
      if(bar && parseFloat(bar.style.getPropertyValue('--fill'))>0){
        const idx=Array.from(bar.parentNode.children).indexOf(bar);
        if(!item.bars.includes(idx))item.bars.push(idx);
      }
    }
  },40);
  const Native=window.AudioContext;
  window.AudioContext=class extends Native{
    constructor(opts){
      super({...opts,sinkId:{type:'none'}});
      if(this.sinkId?.type!=='none')reject('non-silent output')();
      log.contexts.push({sink:this.sinkId.type,rate:this.sampleRate});
    }
    setSinkId(){return reject('setSinkId')()}
    async decodeAudioData(bytes,...args){
      const digest=await crypto.subtle.digest('SHA-256',bytes);
      const sha=Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('');
      const audio=await super.decodeAudioData(bytes,...args);
      hashes.set(audio,sha);log.decoded.push(sha);
      return audio;
    }
    createBufferSource(){
      const src=super.createBufferSource(), start=src.start.bind(src), stop=src.stop.bind(src);
      let item;
      src.start=(at,...args)=>{
        const gain=path.get(src), next=path.get(gain);
        const comp=next instanceof DynamicsCompressorNode?next:null;
        const master=comp?path.get(comp):next;
        const bus=buses.get(master);
        if(!bus||!(master instanceof GainNode)||!(gain instanceof GainNode)||args.length)
          reject('unexpected audio graph')();
        const settings=comp?Object.fromEntries(['threshold','knee','ratio','attack','release'].map(k=>[k,comp[k].value])):null;
        item={sha:hashes.get(src.buffer),ms:src.buffer.duration*1000,start:at,end:at+src.buffer.duration,
          gain:gain.gain.value,master:master.gain.value,settings,bus:bus.record.index,cut:false,
          ended:false,peak:0,signal:0,bars:[]};
        bus.items.push(item);log.plays.push(item);
        return start(at,...args);
      };
      src.stop=(...args)=>{
        if(item&&!item.ended&&this.currentTime<item.end-.01)item.cut=true;
        return stop(...args);
      };
      src.addEventListener('ended',()=>{
        item.ended=true;item.finishedAt=this.currentTime;
      },{once:true});
      return src;
    }
  };
})();
"""


def layouts(page, out):
    for width, height in SIZES:
        page.set_viewport_size(dict(width=width, height=height))
        page.evaluate("scrollTo(0,0)")
        bad = page.evaluate("""() => {
          const w=document.documentElement.clientWidth;
          const bad=[...document.querySelectorAll('select,button,input,#sim,#anchors,#delta')].filter(n=>{
            const r=n.getBoundingClientRect();
            return r.width<1 || r.left < -1 || r.right>w+1 || (n.tagName==='BUTTON'&&n.scrollWidth>n.clientWidth+1);
          }).map(n=>n.id||n.tagName);
          if(document.documentElement.scrollWidth>w+1)bad.push('page');
          return bad;
        }""")
        assert not bad, (width,bad)
        page.screenshot(path=out/f"handoff-{width}.png",full_page=True)
    page.set_viewport_size(dict(width=1440, height=960))


def select(page, report, role, scene, sequence, source, stage):
    other, = (r for r in VOICES if r != role)
    for field, value in (("role",role), ("scene",scene), ("sequence",sequence)):
        page.select_option("#"+field, value)
    both = sequence == "both"
    assert page.is_disabled("#input") == both
    if not both:
        page.select_option("#input", "same" if source == role else "other")
    page.locator("#stage").set_checked(stage)
    assert page.inner_text("#line") == report["lines"][scene]
    assert VOICES[role]+"飯糰" in page.inner_text("#path")
    assert ("已套用" in page.inner_text("#mode")) == stage
    assert f'{report["matchedLufs"]:.1f} LUFS' in page.inner_text("#target")
    assert f"{VOICES[role]}接咪 +{FIXED_DB[role]:.1f} dB" in page.inner_text("#compTarget")
    ref = report["references"]["roles"][role]
    anchors = page.inner_text("#anchors")
    assert ("三句共用同一參考摘要" in anchors) == ref["shared"]
    if ref["anchorScene"]:
        assert SCENES[ref["anchorScene"]] in anchors
    assert ("有重疊" in anchors) != report["references"]["distinct"]
    chosen = [role, other] if both else [source]
    delta = []
    for i, src in enumerate((None,role,other)):
        name = key(role, scene, src)
        clip = report["clips"][name]
        row = page.locator("#meter tr").nth(i)
        cells = row.locator("td").all_inner_texts()
        assert cells[0] == ("接咪 · "+VOICES[src]+"入" if src else "預製 · "+VOICES[role])
        assert ("chosen" in (row.get_attribute("class") or "")) == (src in chosen)
        assert abs(float(cells[1])-clip["lufs"]) <= .051
        assert abs(float(cells[2])-clip["estimatedTruePeakDb"]) <= .051
        if clip["f0"]:
            assert abs(float(cells[3])-clip["f0"]["p50Hz"]) <= .051
            assert abs(float(cells[4])-clip["f0"]["spanSemitones"]) <= .051
        else:
            assert cells[3:5] == ["—","—"]
        assert abs(float(cells[5])*1000-clip["durationMs"]) <= 5.1
        if src:
            onset = clip["onsetDeltaMs"]
            assert cells[6] == ("—" if onset is None else ("+" if onset > 0 else "")+str(onset))
            assert abs(float(cells[7])-report["llvc"]["timing"][name]["p95_ms"]) <= .0051
            if src in chosen:
                delta.append(clip["deltaLu"])
        if "similarity" in clip:
            sim = page.locator("#sim tr").nth(i+1).locator("td").all_inner_texts()
            for j,k in enumerate(("target","opposite","margin"),1):
                assert abs(float(sim[j])-clip["similarity"][k]) <= .00051
        else:
            assert "未計算" in page.inner_text("#simNote")
    assert page.locator("#delta.warn").count() == int(any(abs(x)>1 for x in delta))
    labels = re.findall(r"[-+]?\d+\.\d+", page.inner_text("#delta"))
    assert len(labels) == len(delta) and all(abs(float(a)-b)<=.051 for a,b in zip(labels,delta))
    note = page.inner_text("#fixedDelta")
    estimates = re.findall(r"[-+]?\d+\.\d+",note)
    assert "估算" in note and "壓縮前" in note and len(estimates)==len(delta)
    assert all(abs(float(a)-b-FIXED_DB[role])<=.051 for a,b in zip(estimates,delta))
    prev = after = scene
    if sequence == "across":
        scenes = list(SCENES)
        pos = scenes.index(scene)
        prev, after = scenes[pos-1], scenes[(pos+1)%3]
    names = [key(role,prev), *(key(role,scene,s) for s in chosen), key(role,after)]
    assert page.locator("#track button").all_inner_texts() == [
        "預製 · "+SCENES[prev], *("接咪 · "+VOICES[s]+"入" for s in chosen), "預製 · "+SCENES[after]]
    return names


def check_graph(plays, names, report, mode, compressed):
    assert len(plays) == len(names)
    assert len({p["bus"] for p in plays}) == 1
    for i, (p, name) in enumerate(zip(plays, names)):
        clip = report["clips"][name]
        assert p["sha"] == clip["sha256"] and abs(p["ms"]-clip["durationMs"]) < .1, name
        db = clip["matchedGainDb"] if mode == "matched" else 0
        if mode == "compensated":
            db = FIXED_DB[clip["target"]] if clip["source"] else 0
            assert compressed
        expected = 10**(db/20)
        assert math.isclose(p["gain"], expected, rel_tol=1e-6) and p["master"] == 1
        if compressed:
            for prop, value in STAGE.items():
                assert math.isclose(p["settings"][prop],value,rel_tol=1e-6), prop
        else:
            assert p["settings"] is None
        if i:
            assert abs(p["start"]-plays[i-1]["end"]-.180)<.0001, "wrong gap or overlapping handoff"


def play(page, report, names, mode, compressed, *, only=None, interrupt=None):
    start = page.evaluate("handoffProbe.plays.length")
    suffix = MODES[mode]
    if only is None:
        page.click("#"+mode)
    else:
        page.locator("#track button").nth(only).click()
        names = [names[only]]
    wait_local(page, """n=>handoffProbe.plays.length>n && handoffProbe.plays[n].signal>=3
        && document.querySelector('#track button.active')""", arg=start, timeout=8000)
    assert page.inner_text("#status") == suffix + ("連聽中" if only is None else "重播中")
    assert "跟隨"+suffix in page.inner_text("#mode")
    assert page.is_checked("#stage") == compressed
    if interrupt:
        if interrupt=="role":
            current = page.input_value("#role")
            page.select_option("#role", next(role for role in VOICES if role != current))
            assert page.input_value("#role") != current
        elif interrupt=="escape":
            page.keyboard.press("Escape")
        elif interrupt=="stage":
            page.locator("#stage").set_checked(not compressed)
        else:
            page.click("#stop")
        assert not page.locator("#track .active").count()
        assert "已停止" in page.inner_text("#status") or "重播" in page.inner_text("#status")
    else:
        total = sum(report["clips"][n]["durationMs"] for n in names)
        wait_local(page, "()=>document.querySelector('#status').textContent==='播放完畢'", timeout=total+7000)
    wait_local(page, """n=>handoffProbe.plays.slice(n).every(p=>p.ended)
         && handoffProbe.buses.at(-1).disconnected""",arg=start,timeout=3000)
    plays = page.evaluate("n=>handoffProbe.plays.slice(n)",start)
    check_graph(plays, names, report, mode, compressed)
    if interrupt:
        assert all(p["cut"] for p in plays), plays
        assert not any(p["signal"] for p in plays[1:])
    else:
        for i,p in enumerate(plays):
            assert not p["cut"] and p["finishedAt"] >= p["end"]-.02, p
            assert p["signal"] >= 3 and .0001 < p["peak"] <= 1.01, p
            assert (i if only is None else only) in p["bars"], p
    assert page.evaluate("!handoffProbe.overlap && handoffProbe.blocked.length===0")
    return len(names)


def exercise(page, report, out):
    assert page.evaluate("!navigator.onLine && !handoffProbe.plays.length && !handoffProbe.contexts.length")
    policy = page.locator('meta[http-equiv="Content-Security-Policy"]').get_attribute("content")
    rules = {s.split()[0]:s.split()[1:] for s in policy.split(";") if s.strip()}
    assert all(rules[k] == ["'none'"] for k in ("default-src","connect-src","base-uri","form-action"))
    assert all(rules[k] == ["'unsafe-inline'"] for k in ("script-src","style-src"))
    assert not page.locator("iframe,form,object,embed,script[src],a[href],audio,video").count()
    assert not page.is_checked("#stage") and page.input_value("#input") == "same"
    assert "角色補償只供比較" in page.inner_text("body")
    female, male = VOICES
    names = select(page,report,female,"countdown","same",female,False)
    # A cut must discard the active buffer and future scheduled buffers, even between voices.
    play(page,report,names,"raw",False,interrupt="role")
    names = select(page,report,male,"bonus_hype","across",female,True)
    play(page,report,names,"matched",True,interrupt="escape")
    play(page,report,names,"compensated",True,interrupt="stage")
    assert "跟隨原音量" in page.inner_text("#mode")
    play(page,report,names,"raw",False,interrupt="stop")
    finished = fixed = 0
    for i, role in enumerate(VOICES):
        for j, scene in enumerate(SCENES):
            compressed = (i+j)%2 == 1
            mode = "matched" if (i+j)%3 != 0 else "raw"
            names = select(page,report,role,scene,"both",None,compressed)
            if i == j == 0:
                layouts(page,out)
            finished += play(page,report,names,mode,compressed)
            if i == j == 0:
                # Original and matched level comparison of the exact same cross-input WAV.
                finished += play(page,report,names,"raw",False,only=2)
                finished += play(page,report,names,"matched",False)
                finished += play(page,report,names,"matched",False,only=2)
            if j == 0:
                # From bypass, force the shared limiter and check both input voices for
                # each target. Replay one converted and one unchanged prepared buffer.
                page.locator("#stage").uncheck()
                fixed += play(page,report,names,"compensated",True)
                fixed += play(page,report,names,"compensated",True,only=2 if i==0 else 0)
    finished += fixed
    names = select(page,report,female,"countdown","same",female,True)
    finished += play(page,report,names,"raw",True)
    names = select(page,report,male,"congrats","across",female,True)
    finished += play(page,report,names,"matched",True)
    log = page.evaluate("handoffProbe")
    assert log["contexts"] == [{"sink":"none","rate":48000}]
    assert not log["blocked"] and not log["overlap"] and all(b["disconnected"] for b in log["buses"])
    expected = {clip["sha256"] for clip in report["clips"].values()}
    assert expected == set(log["decoded"]) == {p["sha"] for p in log["plays"] if not p["cut"]}
    assert sum(not p["cut"] for p in log["plays"]) == finished
    assert not page.locator("#track .active").count()
    return dict(testOnly=True, synthetic=True, offline=True, silentSink=True,
                widths=[w for w,_ in SIZES], distinctPlayed=len(expected), completed=finished,
                verifiedFiles=30, interruptedSequences=4, stageCompressor=True,
                compensatedCompleted=fixed, compensationDb=FIXED_DB,
                matchedGain=True, similarity="speakerSha256" in report["llvc"],
                pageSource=report["source"], manifestSha256=report["manifestSha256"])


def run(browser, source, out, report):
    errors = []
    def restrict(route):
        if route.request.url == source.as_uri():
            route.continue_()
        else:
            errors.append("unexpected request")
            route.abort()
    context = browser.new_context(offline=True, permissions=[], accept_downloads=False, locale="zh-HK",
                                  service_workers="block", bypass_csp=False)
    try:
        context.route("**/*", restrict)
        context.on("request",lambda req: None if req.url == source.as_uri() else errors.append("unexpected resource"))
        context.add_init_script(PROBE)
        page = context.new_page()
        page.set_default_timeout(10000)
        page.on("pageerror",lambda exc:errors.append(str(exc)))
        page.on("popup",lambda _:errors.append("popup"))
        page.on("download",lambda _:errors.append("download"))
        page.goto(source.as_uri(),wait_until="load",timeout=30000)
        assert not errors, errors
        result = exercise(page,report,out)
        assert page.url == source.as_uri() and context.pages == [page] and not errors,errors
        return result
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--page",type=Path,default=ART/"whole-handoff-02/review.html")
    parser.add_argument("--out",type=Path,default=ART/"handoff-check-02")
    args = parser.parse_args()
    source,out,report,sha = verify(args.page,args.out)
    out.mkdir(exist_ok=False)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.exists() else None,
            args=["--mute-audio","--disable-background-networking","--disable-sync",
                  "--disable-component-update","--use-fake-device-for-media-stream"])
        try:
            result = run(browser,source,out,report)
        finally:
            browser.close()
    result["pageSha256"] = sha
    with (out/"result.json").open("x",encoding="utf-8") as f:
        json.dump(result,f,ensure_ascii=False,indent=2)
    print("TEST ONLY",json.dumps(result,ensure_ascii=False))


if __name__ == "__main__":
    main()
