"""A06. Verify the local synthetic A/B player, with a silent Web Audio sink and no votes."""
import argparse
import base64
import hashlib
import io
import json
import math
from pathlib import Path
import re
import wave

from playwright.sync_api import sync_playwright

if __package__:
    from .local_page import wait_local
else:
    from local_page import wait_local


ROOT = Path(__file__).resolve().parents[1]
ART = ROOT / "artifacts"
TEMPLATE = ROOT / "server/scripts/delivery_lab.html"
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
VOICES = ("female_lively", "male_host")
CORE = ("countdown", "congrats", "bonus_hype")
EXTRA = ("department", "welcome", "award")
AUTOMATIC = ("auto_open", "auto_multi", "auto_single", "auto_redraw", "auto_cover")
SIZES = ((1440, 960), (960, 900), (390, 844))


def read(path, limit):
    assert path.resolve(strict=True) == path and not path.is_symlink() and path.is_file()
    assert 0 < path.stat().st_size <= limit
    return path.read_bytes()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def unique(pairs):
    obj = dict(pairs)
    assert len(pairs) == len(obj), "Duplicate embedded field"
    return obj


def verify(source, out):
    """Check the generated page and all media before permitting file navigation."""
    source, out = source.absolute(), out.absolute()
    if (not __debug__ or source.parent != ART or out.parent != ART or source.resolve() != source
            or not re.fullmatch(r"delivery-lab-[A-Za-z0-9_-]+", source.name)
            or not re.fullmatch(r"delivery-lab-check-[A-Za-z0-9_-]+", out.name)
            or out.exists() or out.is_symlink() or out.resolve() != out):
        raise ValueError("Use artifacts/delivery-lab-XX and a new artifacts/delivery-lab-check-XX")
    page = source / "index.html"
    raw = read(page, 100*1024*1024)
    report = json.loads(read(source / "metrics.json", 1024*1024), object_pairs_hook=unique)
    checksum = report.pop("pageSha256")
    assert checksum == digest(raw), "Page and metrics must be from the same build"
    assert report["format"] == "delivery-lab-v1" and report["synthetic"] is True
    template = read(TEMPLATE, 256*1024).decode("utf-8").replace("\r\n", "\n")
    assert '<script id="data" type="application/json">{{PAYLOAD}}</script>' in template
    before, after = template.split("{{PAYLOAD}}")
    html = raw.decode("utf-8").replace("\r\n", "\n")
    assert html.startswith(before) and html.endswith(after), "Build again with the current offline template"
    embedded = html[len(before):-len(after)]
    assert not re.search(r"</?script|<!--", embedded, flags=re.I)
    payload = json.loads(embedded, object_pairs_hook=unique)
    assert set(payload) == {"report", "audio"} and payload["report"] == report
    assert payload["report"]["synthetic"] is True and isinstance(payload["audio"], dict)
    rows = report["groups"]
    assert isinstance(rows, list) and len(rows) in (6, 10, 12, 16, 22)
    index = {(g["voiceId"], g["scene"]): g for g in rows}
    assert len(index) == len(rows)
    assert set(index) in [{(v, s) for v in VOICES for s in subset} for subset in (
        CORE, EXTRA, CORE+EXTRA, AUTOMATIC, CORE+AUTOMATIC, EXTRA+AUTOMATIC, CORE+EXTRA+AUTOMATIC)]
    seen = set()
    for group in rows:
        assert isinstance(group["text"], str) and group["text"].strip()
        assert isinstance(group["versions"], list) and len(group["versions"]) == 2
        assert math.isfinite(group["matchedLufs"])
        for item in group["versions"]:
            sha = item["sha256"]
            assert re.fullmatch("[a-f0-9]{64}", sha) and sha not in seen
            seen.add(sha)
            assert isinstance(item["label"], str) and item["label"].strip()
            assert type(item["durationMs"]) is int and 450 <= item["durationMs"] <= 30000
            assert abs(item["lufs"] - group["matchedLufs"]) <= .11
            assert math.isfinite(item["estimatedTruePeakDb"])
            assert item["estimatedTruePeakDb"] <= report.get("ceilingDbTP", -1.5) + .001
            data = base64.b64decode(payload["audio"][sha], validate=True)
            assert digest(data) == sha and data[:4] == b"RIFF" and data[8:12] == b"WAVE"
            with wave.open(io.BytesIO(data), "rb") as wav:
                assert wav.getsampwidth() == 2 and wav.getnchannels() == 1
                assert wav.getframerate() in (24000, 48000)
                frames = wav.getnframes()
                assert abs(1000 * frames / wav.getframerate() - item["durationMs"]) <= 1
                assert len(wav.readframes(frames)) == frames * 2
    assert seen == set(payload["audio"])
    return page, out, index, checksum


# The normal player schedules, connects and stops its own sources. Keep the
# clock at normal speed, replace only the output sink and observe actual PCM.
PROBE = r"""
(() => {
  const log=window.labProbe={blocked:[],contexts:[],plays:[],overlap:false,connected:0,draws:0};
  const deny=key=>()=>{log.blocked.push(key);throw Error('Blocked '+key);};
  document.addEventListener('securitypolicyviolation',()=>log.blocked.push('CSP'));
  for(const k of ['getUserMedia','getDisplayMedia','selectAudioOutput','enumerateDevices']){
    if(navigator.mediaDevices)navigator.mediaDevices[k]=deny(k);
  }
  for(const k of ['WebSocket','EventSource','fetch','XMLHttpRequest','Worker','RTCPeerConnection','Audio'])
    window[k]=deny(k);
  navigator.sendBeacon=deny('sendBeacon');
  for(const k of ['localStorage','sessionStorage','indexedDB'])
    Object.defineProperty(window,k,{get:deny(k)});
  Object.defineProperty(navigator,'clipboard',{get:deny('clipboard')});
  const random=crypto.getRandomValues.bind(crypto);
  crypto.getRandomValues=a=>{log.draws++;return random(a);};
  const Native=window.AudioContext, hashes=new WeakMap();
  window.AudioContext=class extends Native{
    constructor(opts){
      super({...opts,sinkId:{type:'none'}});
      if(this.sinkId?.type!=='none')deny('non-silent sink')();
      log.contexts.push(this.sinkId.type);
    }
    setSinkId(){return deny('setSinkId')();}
    async decodeAudioData(bytes,...a){
      const hash=await crypto.subtle.digest('SHA-256',bytes);
      const buffer=await super.decodeAudioData(bytes,...a);
      hashes.set(buffer,Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join(''));
      return buffer;
    }
    createBufferSource(){
      const src=super.createBufferSource(), connect=src.connect.bind(src), disconnect=src.disconnect.bind(src);
      const start=src.start.bind(src), stop=src.stop.bind(src);
      let row, connected=false, timer;
      src.connect=(to,...a)=>{
        if(connected || to!==this.destination)deny('unexpected audio route')();
        connected=true;
        if(++log.connected>1)log.overlap=true;
        return connect(to,...a);
      };
      src.disconnect=(...a)=>{
        clearInterval(timer);
        if(!connected || a.length)deny('unexpected disconnect')();
        log.connected--;
        connected=false;
        return disconnect();
      };
      src.start=(...a)=>{
        if(!connected || a.length || !hashes.has(src.buffer))deny('unexpected playback')();
        row={sha:hashes.get(src.buffer),ms:src.buffer.duration*1000,at:this.currentTime,signal:0,
          cut:false,ended:false,rate:src.playbackRate.value,detune:src.detune.value};
        log.plays.push(row);
        const tap=this.createAnalyser(), data=new Float32Array(1024);
        tap.fftSize=data.length;
        connect(tap);
        timer=setInterval(()=>{
          tap.getFloatTimeDomainData(data);
          if(data.some(v=>Math.abs(v)>.0001))row.signal++;
        },35);
        return start();
      };
      src.stop=(...a)=>{if(row && !row.ended)row.cut=true;return stop(...a);};
      src.addEventListener('ended',()=>{
        row.ended=true;
        row.elapsed=1000*(this.currentTime-row.at);
      },{once:true});
      return src;
    }
  };
})();
"""


def fresh(page, total):
    assert page.locator("#lab").is_visible() and page.locator("#problem").is_hidden()
    assert page.locator("#count").inner_text() == f"0 / {total} 組"
    assert page.locator("#stop").is_disabled()
    assert not page.locator("input,select,textarea,form,a,iframe,audio,video,[download]").count()
    state = page.evaluate("labProbe")
    assert state["draws"] == total and not state["contexts"] and not state["plays"] and not state["blocked"]
    blind(page, locked=True)


def blind(page, locked):
    for control in ("#read", "#reveal"):
        assert page.locator(control).is_disabled() == locked
        assert page.locator(control).get_attribute("aria-expanded") == "false"
    for region in ("#script", "#label-A", "#label-B"):
        assert page.locator(region).is_hidden() and not page.locator(region).text_content()


def layouts(page, out, state):
    for width, height in SIZES:
        page.set_viewport_size({"width": width, "height": height})
        page.evaluate("scrollTo(0,0)")
        assert page.evaluate("""() => {
          const w=document.documentElement.clientWidth;
          return document.documentElement.scrollWidth<=w && [...document.querySelectorAll('button:not([hidden])')]
            .every(b=>{const r=b.getBoundingClientRect();
              return r.width>=40 && r.height>=40 && r.left>=0 && r.right<=w+1 && b.scrollWidth<=b.clientWidth+1;
            });
        }"""), (state, width)
        page.screenshot(path=out / f"{state}-{width}.png", full_page=True)
    page.set_viewport_size(dict(width=SIZES[0][0], height=SIZES[0][1]))


def exercise(page, out, index):
    total = len(index)
    scenes = [scene for scene in CORE+EXTRA+AUTOMATIC if (VOICES[0], scene) in index]
    fresh(page, total)
    assert page.locator("#scenes button").count() == len(scenes)
    assert page.locator("#voices button").count() == 2
    layouts(page, out, "blind")

    def choose(voice, scene):
        for attr, value in (("voice", voice), ("scene", scene)):
            button = page.locator(f'button[data-{attr}="{value}"]')
            if button.get_attribute("aria-pressed") != "true":
                button.click()
            assert button.get_attribute("aria-pressed") == "true"

    def playing(n, letter):
        wait_local(page, """n=>labProbe.plays.length===n+1 && labProbe.connected===1 &&
          labProbe.plays[n].signal>0 && !labProbe.plays[n].ended""", arg=n, timeout=7000)
        assert page.locator(f"#play-{letter}").get_attribute("aria-pressed") == "true"
        assert not page.locator("#stop").is_disabled()

    def stopped():
        wait_local(page, """()=>labProbe.connected===0 && document.querySelector('#stop').disabled &&
          !document.querySelector('.listen[aria-pressed=true]')""")
        blind(page, locked=True)

    first, other = VOICES
    # An interrupted listen cannot unlock a script. Check every way of
    # replacing a playing clip before any of the measured pairs.
    choose(first, scenes[0])
    page.locator("#play-A").click()
    playing(0, "A")
    page.keyboard.press("b")
    playing(1, "B")
    page.keyboard.press("Escape")
    stopped()
    page.keyboard.press("a")
    playing(2, "A")
    choose(other, scenes[0])
    stopped()
    page.locator("#pair").click()
    playing(3, "A")
    choose(other, scenes[1])
    stopped()
    page.locator("#play-B").click()
    playing(4, "B")
    page.locator("#stop").click()
    stopped()
    assert all(p["cut"] for p in page.evaluate("labProbe.plays"))
    assert page.locator("#count").inner_text() == f"0 / {total} 組"

    # Use a real click in the scheduled gap. A wall-clock race from Python
    # would miss the short cancellation window on some hosts.
    choose(first, scenes[0])
    page.evaluate("""() => {
      const status=document.querySelector('#status');
      const observer=new MutationObserver(()=>{
        if(status.textContent==='準備播放 B'){
          observer.disconnect();
          document.querySelector('#stop').click();
          window.labProbe.gapStopped=true;
        }
      });
      observer.observe(status,{childList:true});
    }""")
    page.locator("#pair").click()
    wait_local(page, "labProbe.gapStopped===true", timeout=35000)
    page.wait_for_timeout(650)
    stopped()
    log = page.evaluate("labProbe")
    assert len(log["plays"]) == 6 and log["plays"][-1]["ended"] and not log["plays"][-1]["cut"]
    assert log["plays"][0]["sha"] == log["plays"][2]["sha"] == log["plays"][5]["sha"]
    assert log["plays"][1]["sha"] != log["plays"][0]["sha"]

    # Play each pair at native speed and compare labels to the exact WAV
    # received by decodeAudioData, regardless of the random A/B ordering.
    played = set()
    for i, (voice, scene) in enumerate((v, s) for v in VOICES for s in scenes):
        group = index[voice, scene]
        items = {item["sha256"]: item for item in group["versions"]}
        choose(voice, scene)
        blind(page, locked=True)
        offset = 6 + 2*i
        page.locator("#pair").click()
        playing(offset, "A")
        blind(page, locked=True)
        wait_local(page, """i=>labProbe.plays.length===i+2 && labProbe.plays[i+1].ended &&
          labProbe.connected===0 && !document.querySelector('#reveal').disabled""", arg=offset,
                   timeout=sum(v["durationMs"] for v in items.values())+8000)
        blind(page, locked=False)
        rows = page.evaluate("n=>labProbe.plays.slice(n)", offset)
        assert len(rows) == 2 and {p["sha"] for p in rows} == set(items)
        assert rows[1]["at"] >= rows[0]["at"] + rows[0]["ms"]/1000
        if i == 0:
            assert rows[0]["sha"] == log["plays"][0]["sha"]
        page.locator("#read").click()
        assert page.locator("#script").text_content() == group["text"]
        assert page.locator("#label-A").is_hidden() and page.locator("#label-B").is_hidden()
        page.locator("#reveal").click()
        for letter, row in zip("AB", rows):
            item = items[row["sha"]]
            assert row["ended"] and not row["cut"] and row["rate"] == 1 and row["detune"] == 0
            assert row["signal"] > 0 and abs(row["ms"]-item["durationMs"]) <= 2
            assert row["elapsed"] >= row["ms"] - 60
            label = page.locator(f"#label-{letter} b")
            assert label.is_visible() and label.text_content() == item["label"]
            if "seed" in item:
                extra = page.locator(f"#label-{letter} small").inner_text()
                assert "種子 "+str(item["seed"]) in extra
                if "style" in item:
                    assert {"directed":"情緒指令","cantonese":"指定粵語","reference":"聲線參考","hk":"粵語讀稿"}[item["style"]] in extra
            played.add(row["sha"])
        assert page.locator("#count").inner_text() == f"{i+1} / {total} 組"
        if i == total-1:
            layouts(page, out, "revealed")
        page.locator("#reveal").click()
        page.locator("#read").click()
        blind(page, locked=False)
        page.locator("#next").click()
    final = page.evaluate("labProbe")
    assert final["contexts"] == ["none"] and not final["blocked"]
    assert not final["overlap"] and not final["connected"] and final["draws"] == total
    assert len(played) == total*2 and len(final["plays"]) == 6 + total*2
    assert page.locator("#count").inner_text() == f"{total} / {total} 組"
    assert page.locator("#reveal").is_enabled()
    page.reload(wait_until="load")
    fresh(page, total)
    return dict(testOnly=True, synthetic=True, offline=True, silentSink=True, normalSpeed=True,
                widths=[w for w, _ in SIZES], groups=total, distinctPlayed=len(played), completed=total*2,
                interrupted=5, gapCancelled=True, freshOnReopen=True, overlap=False)


def run(browser, source, out, index):
    errors = []
    context = browser.new_context(offline=True, permissions=[], accept_downloads=False,
                                  locale="zh-HK", service_workers="block", bypass_csp=False,
                                  viewport=dict(width=SIZES[0][0], height=SIZES[0][1]))

    def restrict(route):
        if route.request.url == source.as_uri():
            route.continue_()
        else:
            errors.append("unexpected request")
            route.abort()

    try:
        context.route("**/*", restrict)
        context.on("request", lambda r: None if r.url == source.as_uri() else errors.append("unexpected resource"))
        context.add_init_script(PROBE)
        page = context.new_page()
        page.set_default_timeout(10000)
        page.on("pageerror", lambda exc: errors.append(str(exc)[:160]))
        for event in ("popup", "download", "websocket"):
            page.on(event, lambda _, name=event: errors.append(name))
        page.goto(source.as_uri(), wait_until="load", timeout=30000)
        assert not errors, errors
        result = exercise(page, out, index)
        assert page.url == source.as_uri() and context.pages == [page] and not errors, errors
        return result
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    source, out, index, checksum = verify(args.source, args.out)
    out.mkdir(exist_ok=False)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.is_file() else None,
            args=["--mute-audio", "--disable-background-networking", "--disable-sync",
                  "--disable-component-update", "--use-fake-device-for-media-stream"])
        try:
            result = run(browser, source, out, index)
        finally:
            browser.close()
    result["pageSha256"] = checksum
    with (out / "result.json").open("x", encoding="utf-8") as stream:
        json.dump(result, stream, ensure_ascii=False, indent=2)
    print("TEST ONLY", json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
