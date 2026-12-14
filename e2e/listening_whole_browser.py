"""Read-only smoke test for the public whole-line listening build. Never casts a ballot.

The real first question is played through its A/B buttons. Advancing requires
human scores, so the other 22 embedded WAVs are played independently from the
same untouched document, in the browser. No disabled control is overridden.
"""
import argparse
import base64
import hashlib
import io
import json
import math
from pathlib import Path
import re
import subprocess
import wave

from playwright.sync_api import sync_playwright

if __package__:
    from .local_page import wait_local
else:
    from local_page import wait_local


ROOT = Path(__file__).resolve().parents[1]
ART = ROOT / "artifacts"
PANEL = ART / "listening-whole"
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
SOURCE = "whole-handoff-02"
VOICES = ("female_lively", "male_host")
TARGETS = {"soundboard_countdown":"anticipation", "soundboard_congrats":"joy",
           "soundboard_bonus_hype":"surprise"}
SAMPLE_RATES = {"delivery":24000, "character":16000}
# Known durations of the six public synthetic sources, in the same order as TARGETS.
WHOLE_MS = {"female_lively":(3680,4160,4960), "male_host":(3520,3680,4960)}
RENDER_HASH = """
const render = require('./server/scripts/listeningPage.cjs');
const data = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
const html = render(data,process.argv[1]==='operator');
process.stdout.write(require('node:crypto').createHash('sha256').update(html).digest('hex'));
"""


def local(name, cap):
    file = PANEL/name
    assert file.is_file() and file.resolve(strict=True)==file and not file.is_symlink()
    assert 0 < file.stat().st_size <= cap
    return file.read_bytes()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def check_page(raw, data, operator=False):
    # Re-render in memory from the trusted local template before executing any file.
    expected = subprocess.run(["node","-e",RENDER_HASH,"operator" if operator else "listener"],
                              input=json.dumps(data,allow_nan=False).encode("utf-8"), cwd=ROOT,
                              check=True, timeout=15, capture_output=True).stdout.decode("ascii")
    assert sha(raw)==expected, "The local page differs from the listening template"


def verify_panel(panel):
    assert set(panel)=={"id","testOnly","seats","pairs","source"}
    assert panel["source"]==SOURCE and panel["testOnly"] is False
    seats = panel["seats"]
    assert len(seats)==len(set(seats))==5
    entries = panel["pairs"]
    assert len(entries)==12
    ids = [panel["id"],*seats,*(p["id"] for p in entries)]
    assert len(ids)==len(set(ids)) and all(re.fullmatch("[a-f0-9]{32}",v) for v in ids)
    pending = {(kind,v,c) for kind in SAMPLE_RATES for v in VOICES for c in TARGETS}
    media = {}
    for pair in entries:
        kind, voice, cue = pair["kind"], pair["voice"], pair["cue"]
        pending.remove((kind,voice,cue))
        delivery = kind=="delivery"
        assert set(pair)=={"id","kind","voice","cue","clips"} | ({"target"} if delivery else set())
        if delivery:
            assert pair["target"]==TARGETS[cue]
        assert len(pair["clips"])==2
        original_ms = WHOLE_MS[voice][list(TARGETS).index(cue)]
        for slot, clip in enumerate(pair["clips"]):
            assert set(clip)=={"sha","lufs","peak"}
            assert re.fullmatch("[0-9a-f]{64}",clip["sha"]) and clip["sha"] not in media
            assert abs(clip["lufs"]+23)<=.1 and math.isfinite(clip["peak"]) and clip["peak"] < -1
            # Delivery A is the public baseline. The LLVC tail is padded to a
            # multiple of 832 samples plus the final 832-sample flush.
            expected_ms = (None if slot==0 else original_ms) if delivery else (
                original_ms if slot==0 else (math.ceil(original_ms/52)+1)*52)
            media[clip["sha"]] = (SAMPLE_RATES[kind],expected_ms)
    assert not pending and len(media)==24
    return media


def verify_seat(raw, panel, number, expected):
    suffix = b");</script></html>"
    assert raw.endswith(suffix)
    body = raw[:-len(suffix)].rpartition(b"})(")[2]
    sheet = json.loads(body)
    assert set(sheet)=={"panel","seat","number","testOnly","media","pairs"}
    assert sheet["number"]==number and sheet["panel"]==panel["id"] and sheet["testOnly"] is False
    assert sheet["seat"]==panel["seats"][number-1]
    assert all(s.encode() not in raw for s in panel["seats"] if s!=sheet["seat"])
    assert not any(x.encode() in raw for x in (SOURCE,"soundboard_","female_lively","male_host",
                                                '"target"', '"source"', '"voice"', '"cue"'))
    pending = {p["id"]:p for p in panel["pairs"]}
    order = []
    for q in sheet["pairs"]:
        assert set(q)=={"id","kind","order"}
        pair = pending.pop(q["id"])
        assert q["kind"]==pair["kind"] and len(q["order"])==2
        assert set(q["order"])=={c["sha"] for c in pair["clips"]}
        order.append((q["id"],q["order"][0]))
    assert not pending and set(sheet["media"])==set(expected)
    durations = {}
    for key, b64 in sheet["media"].items():
        data = base64.b64decode(b64,validate=True)
        assert sha(data)==key
        rate, ms = expected[key]
        with wave.open(io.BytesIO(data),"rb") as audio:
            assert (audio.getframerate(),audio.getnchannels(),audio.getsampwidth())==(rate,1,2)
            n = audio.getnframes()
            assert rate <= n < 20*rate and len(audio.readframes(n))==n*2
            durations[key] = n*1000/rate
            if ms is not None:
                assert abs(ms-durations[key]) < .1
    check_page(raw,sheet)
    return tuple(order),durations


def preflight(pin):
    # No directory traversal, globbing, results, downloads or ticket imports.
    panel = json.loads(local("panel.json",128*1024))
    expected = verify_panel(panel)
    fingerprint = sha(json.dumps(sorted((p["kind"],p["voice"],p["cue"],
                      *[c["sha"] for c in p["clips"]]) for p in panel["pairs"]),
                      separators=(",",":")).encode("ascii"))
    if pin:
        assert pin == fingerprint, "Wrong public audio batch"
    check_page(local("index.html",512*1024),panel,True)
    permutations = set()
    for seat in range(1,6):
        raw = local(f"listen-{seat}.html",16*1024*1024)
        order, durations = verify_seat(raw,panel,seat,expected)
        permutations.add(order)
    assert len(permutations)==5, "Independently shuffled seats expected"
    return panel,durations,fingerprint


PROBE = r"""
(() => {
  const log=window.listenProbe={blocked:[],plays:[],active:0,peak:0,sinks:[]};
  function refuse(name){return ()=>{log.blocked.push(name);throw Error('blocked '+name)}}
  document.addEventListener('securitypolicyviolation',()=>log.blocked.push('CSP'));
  for(const type of ['input','change','submit'])document.addEventListener(type,()=>log.blocked.push(type),true);
  for(const key of ['getUserMedia','getDisplayMedia','enumerateDevices','selectAudioOutput']){
    if(navigator.mediaDevices)navigator.mediaDevices[key]=refuse(key);
  }
  for(const key of ['fetch','WebSocket','EventSource','XMLHttpRequest','RTCPeerConnection','Worker','Audio'])
    window[key]=refuse(key);
  navigator.sendBeacon=refuse('sendBeacon');
  URL.createObjectURL=refuse('file export');
  Object.defineProperty(navigator,'clipboard',{get:refuse('clipboard')});
  const hashes=new WeakMap();
  window.AudioContext=class extends AudioContext{
    constructor(options){
      super({...options,sinkId:{type:'none'}});
      if(this.sinkId?.type!=='none')refuse('missing silent sink')();
      log.sinks.push(this.sinkId.type);
    }
    setSinkId(){return refuse('setSinkId')()}
    async decodeAudioData(bytes,...args){
      const digest=await crypto.subtle.digest('SHA-256',bytes);
      const buffer=await super.decodeAudioData(bytes,...args);
      hashes.set(buffer,Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join(''));
      return buffer;
    }
    createBufferSource(){
      const src=super.createBufferSource(), begin=src.start.bind(src), cut=src.stop.bind(src);
      let item,timer;
      src.start=(...args)=>{
        if(args.length || src.playbackRate.value!==1)refuse('altered playback')();
        const tap=this.createAnalyser(), samples=new Float32Array(tap.fftSize);
        src.connect(tap);
        item={sha:hashes.get(src.buffer),ms:src.buffer.duration*1000,at:this.currentTime,
          ended:false,cut:false,signal:0};
        log.plays.push(item);
        log.peak=Math.max(log.peak,++log.active);
        timer=setInterval(()=>{
          tap.getFloatTimeDomainData(samples);
          if(samples.some(x=>Math.abs(x)>.0001))item.signal++;
        },50);
        return begin(...args);
      };
      src.stop=(...args)=>{if(item)item.cut=true;return cut(...args)};
      src.addEventListener('ended',()=>{
        clearInterval(timer);
        item.elapsed=(this.currentTime-item.at)*1000;
        item.ended=true;
        log.active--;
      },{once:true});
      return src;
    }
  };
})();
"""


# Read the current document's in-memory WAVs without changing its shuffle,
# the question, any answer field, or the confirmation/export gates.
REMAINING = r"""
async () => {
  const raw=document.scripts[0].textContent;
  const sheet=JSON.parse(raw.slice(raw.lastIndexOf('})(')+3,-2));
  const played=new Set(listenProbe.plays.map(p=>p.sha));
  const ctx=new AudioContext();
  try {
    await ctx.resume();
    for(const key of sheet.pairs.flatMap(pair=>pair.order)){
      if(played.has(key))continue;
      const bytes=Uint8Array.from(atob(sheet.media[key]),c=>c.charCodeAt(0));
      const buffer=await ctx.decodeAudioData(bytes.buffer);
      const src=ctx.createBufferSource();
      src.buffer=buffer;
      src.connect(ctx.destination);
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('No ended event')),buffer.duration*1000+5000);
        src.onended=()=>{clearTimeout(timer);resolve()};
        src.start();
      });
      src.disconnect();
    }
  } finally {
    await ctx.close();
  }
}
"""


def check_shell(page):
    csp = page.locator('meta[http-equiv="Content-Security-Policy"]').get_attribute("content")
    directives = {s.split()[0]:s.split()[1:] for s in csp.split(";") if s.strip()}
    for key in ("default-src","base-uri","form-action"):
        assert directives[key]==["'none'"]
    for key in ("style-src","script-src"):
        assert directives[key]==["'unsafe-inline'"]
    assert not page.locator("iframe,embed,object,a[href],script[src],form,.test").count()
    assert page.evaluate("!navigator.onLine && !listenProbe.blocked.length && !listenProbe.plays.length")
    assert page.is_disabled("#export")


def unanswered(page):
    assert page.inner_text("#done")=="0 / 12" and page.is_disabled("#next")
    assert page.is_hidden("#finish") and page.is_disabled("#export") and not page.is_checked("#attest")
    assert not page.inner_text("#saved").strip()
    assert page.evaluate("""() =>
      !document.querySelector('input:checked') &&
      [...document.querySelectorAll('select,input:not([type])')].every(e=>!e.value) &&
      document.querySelector('#progress').value===0 && !listenProbe.blocked.length""")


def check_fields(page, id_, disabled):
    # Playwright's is_disabled covers the interactive controls but not
    # FIELDSET itself. Verify the browser pseudo-class and every input.
    state = page.locator("#"+id_).evaluate("""box => {
       const inputs = [...box.querySelectorAll('input,select,textarea')];
       return [box.disabled,box.matches(':disabled'),inputs.map(x=>x.matches(':disabled'))];
    }""")
    assert state[:2] == [disabled,disabled] and state[2] and all(d == disabled for d in state[2]), (id_,state)


def seat(page, panel, number, durations):
    check_shell(page)
    assert f"匿名席 {number}" in page.inner_text("header small")
    assert panel["id"][:8] in page.inner_text("header small")
    assert "第一輪" in page.inner_text("#part")
    assert page.is_disabled("#stop") and page.is_disabled("#prev")
    for box in ("fieldsA","fieldsB","pref"):
        check_fields(page,box,True)
    assert all(page.is_enabled("#play"+s) and page.inner_text("#heard"+s)=="待聽" for s in "AB")
    assert not page.locator("#upload,#results,#delivery,#voice").count()
    assert page.evaluate("document.documentElement.scrollWidth<=document.documentElement.clientWidth+1")
    unanswered(page)
    if number != 1:
        return
    for slot in "AB":
        page.click("#play"+slot)
        wait_local(page, "s=>document.querySelector('#heard'+s).textContent.includes('已聽完')",
                   arg=slot, timeout=25000)
        check_fields(page,"fields"+slot,False)
        check_fields(page,"pref",slot=="A")
        assert page.is_disabled("#stop") and "已播畢" in page.inner_text("#msg")
        unanswered(page)
    wait_local(page, "()=>listenProbe.active===0",timeout=1500)
    first = page.evaluate("listenProbe.plays.map(p=>p.sha)")
    assert len(first)==2 and len(set(first))==2
    assert any(p["kind"]=="delivery" and set(first)=={c["sha"] for c in p["clips"]}
               for p in panel["pairs"])
    page.evaluate(REMAINING)
    log = page.evaluate("listenProbe")
    assert log["sinks"]==["none","none"] and not log["blocked"]
    assert log["active"]==0 and log["peak"]==1 and len(log["plays"])==24
    assert {entry["sha"] for entry in log["plays"]} == set(durations)
    for entry in log["plays"]:
        assert not entry["cut"] and entry["ended"] and entry["signal"]>=3
        assert abs(entry["ms"]-durations[entry["sha"]]) < .1 and entry["elapsed"]>=entry["ms"]-20
    # Independent playback must not add plays or answers to the questionnaire.
    for s in "AB":
        assert page.inner_text("#heard"+s)=="已聽完 1 次"
    unanswered(page)


def no_results(page, panel):
    check_shell(page)
    assert "主持人" in page.inner_text("header small") and panel["id"][:8] in page.inner_text("header small")
    assert page.inner_text("#done")=="0 / 5" and page.locator("#seats .empty").count()==5
    assert page.is_hidden("#results") and page.is_disabled("#export")
    assert not page.locator("#uploads > *,#delivery tr,#voice tr,#notes > *").count()
    assert page.evaluate("document.getElementById('upload').files.length===0")


def run(browser, panel, durations):
    failures = []
    def intercept(route):
        if route.request.url == permitted and route.request.resource_type=="document":
            route.continue_()
        else:
            failures.append("unexpected resource")
            route.abort()
    def dialog(d):
        failures.append("unexpected dialog")
        d.dismiss()
    context = browser.new_context(offline=True, permissions=[], service_workers="block",
                                  accept_downloads=False, bypass_csp=False, locale="zh-HK")
    try:
        context.route("**/*",intercept)
        context.on("request",lambda req: None if req.url==permitted else failures.append("unexpected URL"))
        context.add_init_script(PROBE)
        # Verify the empty operator dashboard after the read-only playback.
        for number in (1,2,3,4,5,0):
            permitted = (PANEL/(f"listen-{number}.html" if number else "index.html")).as_uri()
            width = {2:390,3:960}.get(number,1440)
            page = context.new_page()
            page.set_default_timeout(8000)
            page.set_viewport_size({"width":width,"height":960})
            page.on("pageerror",lambda _:failures.append("page error"))
            page.on("popup",lambda _:failures.append("popup"))
            page.on("download",lambda _:failures.append("download"))
            page.on("dialog",dialog)
            page.goto(permitted,wait_until="load",timeout=30000)
            if number:
                seat(page,panel,number,durations)
            else:
                no_results(page,panel)
            assert not failures and context.pages==[page] and page.url==permitted, failures
            page.close(run_before_unload=False)
        assert not failures,failures
    finally:
        context.close()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out",type=Path,default=ART/"listening-whole-check-01")
    parser.add_argument("--batch-sha256",help="Optional independently recorded fingerprint of all 24 anonymous WAVs")
    args=parser.parse_args()
    out=args.out.absolute()
    if (not __debug__ or out.parent!=ART or not re.fullmatch("listening-whole-check-[a-zA-Z0-9_-]+",out.name)
            or out.exists() or out.is_symlink() or out.resolve()!=out):
        parser.error("Choose a new local artifacts/listening-whole-check-XX directory")
    if args.batch_sha256 is not None and not re.fullmatch("[0-9a-f]{64}",args.batch_sha256):
        parser.error("Expected a lowercase SHA-256")
    panel,durations,fingerprint=preflight(args.batch_sha256)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.exists() else None,
            args=["--mute-audio","--disable-background-networking","--disable-component-update",
                  "--disable-sync","--use-fake-device-for-media-stream"])
        try:
            run(browser,panel,durations)
        finally:
            browser.close()
    result=dict(testOnly=True,synthetic=True,batch=SOURCE,audioBatchSha256=fingerprint,
                pinChecked=bool(args.batch_sha256),anonymousSeats=5,deliveryPairs=6,characterPairs=6,
                distinctPlayed=24,uiCompleted=2,embeddedCompleted=22,answered=0,ticketsWritten=False,
                operatorLocked=True,offline=True,silentSink=True)
    out.mkdir(exist_ok=False)
    with (out/"result.json").open("x",encoding="utf-8") as f:
        json.dump(result,f,indent=2)
    print("TEST ONLY", json.dumps(result))


if __name__=="__main__":
    main()
