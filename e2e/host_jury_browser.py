"""Read-only, silent browser check for the synthetic A07 host jury.

Only the first pair is reachable without answering. Play the other 30 slots
at normal speed in an independent Web Audio probe on that same TEST ONLY
page. Never set an answer, advance the questionnaire, import or export votes.
"""
import argparse
import base64
import hashlib
import io
import json
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import wave

from playwright.sync_api import sync_playwright

if __package__:
    from .local_page import wait_local
else:
    from local_page import wait_local


ROOT = Path(__file__).resolve().parents[1]
ART = ROOT / "artifacts"
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
SIZES = ((1440, 900), (960, 760), (390, 844))
VOICES = ("female_lively", "male_host")
SCENES = ("countdown", "congrats", "bonus_hype", "improv")
ROUTES = ("direct", "converted")
GROUPS = {(v, s, r) for v in VOICES for s in SCENES for r in ROUTES}
NAMES = ["index.html", *(f"listen-{n}.html" for n in range(1, 6))]
COMMON = {"format", "panel", "testOnly", "marker", "pairs"}
RENDER = """
const {renderPage}=require('./server/scripts/host_jury.cjs');
const data=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
const page=renderPage(data,process.argv[1]==='operator');
process.stdout.write(require('node:crypto').createHash('sha256').update(page).digest('hex'));
"""


def sha(data):
    return hashlib.sha256(data).hexdigest()


def unique(fields):
    obj = dict(fields)
    assert len(obj) == len(fields), "Repeated JSON field"
    return obj


def local(path, folder=False):
    info = path.lstat()
    assert not (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)
    assert path.resolve(strict=True) == path and not path.is_symlink()
    if folder:
        assert stat.S_ISDIR(info.st_mode)
    else:
        assert stat.S_ISREG(info.st_mode) and info.st_nlink == 1
        assert 0 < info.st_size <= (256*1024 if path.name == "index.html" else 18*1024*1024)


def paths(source, out):
    source, out = source.absolute(), out.absolute()
    if (not __debug__ or source.parent != ART or out.parent != ART or
            not re.fullmatch(r"host-jury-TEST-[a-zA-Z0-9][a-zA-Z0-9_-]{0,74}", source.name) or
            not re.fullmatch(r"host-jury-check-TEST-[a-zA-Z0-9][a-zA-Z0-9_-]{0,74}", out.name)):
        raise ValueError("Use artifacts/host-jury-TEST-XX and a new artifacts/host-jury-check-TEST-XX")
    local(ART, True)
    local(source, True)
    if out.exists() or out.is_symlink() or out.resolve() != out:
        raise ValueError("Choose an unused TEST output directory")
    assert {p.name for p in source.iterdir()} == set(NAMES), "Expected only six offline test pages"
    return source, out


def document(file, operator):
    local(file)
    raw = file.read_bytes()
    assert raw.count(b'<span id="marker">TEST ONLY</span>') == 1, "Missing synthetic test marker"
    start = b'<script id="data" type="application/json">'
    assert raw.count(start) == 1
    payload = raw.partition(start)[2].partition(b"</script>")[0]
    doc = json.loads(payload, object_pairs_hook=unique)
    assert doc["testOnly"] is True and doc["marker"] == "TEST ONLY"
    assert doc["format"] == "onigiri-host-jury-1" and re.fullmatch("[0-9a-f]{32}", doc["panel"])
    assert set(doc) == COMMON | ({"seats"} if operator else {"number", "seat", "media"})
    assert len(doc["pairs"]) == 16
    expected = subprocess.run(["node", "-e", RENDER, "operator" if operator else "listener"],
                              cwd=ROOT, input=payload, capture_output=True, check=True, timeout=30)
    digest = sha(raw)
    assert expected.stdout.decode("ascii") == digest, "Page differs from the local A07 template"
    return doc, digest


def audio(media):
    assert len(media) == 20
    durations = {}
    for key, item in media.items():
        assert re.fullmatch("[0-9a-f]{32}", key) and set(item) == {"sha256", "audio"}
        raw = base64.b64decode(item["audio"], validate=True)
        digest = sha(raw)
        assert digest == item["sha256"] and digest not in durations
        with wave.open(io.BytesIO(raw), "rb") as wav:
            assert (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (16000, 1, 2)
            frames = wav.getnframes()
            assert 16000 <= frames <= 320000 and len(raw) == 44 + 2*frames
            assert len(wav.readframes(frames)) == 2*frames
            durations[digest] = frames / 16
    return durations


def preflight(source):
    """Validate all six documents before starting a browser, including every opaque audio alias."""
    host, digest = document(source / NAMES[0], True)
    hashes = [digest]
    assert len(host["seats"]) == 5
    groups = {}
    ids = {host["panel"]}
    for pair in host["pairs"]:
        assert set(pair) == {"id", "voiceId", "scene", "route"}
        groups[pair["id"]] = (pair["voiceId"], pair["scene"], pair["route"])
    assert set(groups.values()) == GROUPS
    ids.update(groups)
    assert len(ids) == 17
    for seat in host["seats"]:
        assert set(seat) == {"seat", "number", "pairs"} and seat["seat"] not in ids
        ids.add(seat["seat"])
    assert all(re.fullmatch("[0-9a-f]{32}", key) for key in ids)
    schedules = set()
    for n, ticket in enumerate(host["seats"], 1):
        doc, digest = document(source / NAMES[n], False)
        hashes.append(digest)
        assert doc["panel"] == host["panel"] and type(doc["number"]) is int and doc["number"] == n
        assert all(doc[field] == value for field, value in ticket.items())
        assert not ids.intersection(doc["media"]), "Expected independent anonymous clip IDs"
        ids.update(doc["media"])
        lengths = audio(doc["media"])
        schedule, sequence = {}, []
        for pair in doc["pairs"]:
            assert set(pair) == {"id", "order"} and isinstance(pair["order"], list) and len(pair["order"]) == 2
            a, b = (doc["media"][alias]["sha256"] for alias in pair["order"])
            assert a != b
            schedule[groups[pair["id"]]] = {a, b}
            sequence.extend([a, b])
        assert set(schedule) == GROUPS and set(sequence) == set(lengths)
        schedules.add(tuple(sequence))
        if n == 1:
            reference, durations, order = schedule, lengths, sequence
        else:
            assert schedule == reference and lengths == durations, "Seats have different audio pairs"
    assert len(schedules) == 5
    # Direct and converted share the reply. Improv reuses the congrats reference.
    for voice in VOICES:
        refs = {}
        for scene in SCENES:
            direct, converted = (reference[voice, scene, route] for route in ROUTES)
            reply = direct & converted
            assert len(reply) == 1
            refs[scene] = direct - reply, converted - reply
        assert refs["improv"] == refs["congrats"]
    return hashes, durations, order


# Leave the real controls, markers, completion events and audio clock alone.
# Only select a silent sink and observe the source before it reaches that sink.
PROBE = r"""
(() => {
  const log = window.juryProbe = {blocked:[], sinks:[], active:0, peak:0, plays:[]};
  const block = key => () => { log.blocked.push(key); throw Error('Blocked '+key); };
  for (const key of ['input','change','submit','securitypolicyviolation'])
    document.addEventListener(key, block(key), true);
  for (const key of ['fetch','WebSocket','EventSource','XMLHttpRequest','RTCPeerConnection','Worker','Audio'])
    window[key]=block(key);
  for (const key of ['getUserMedia','getDisplayMedia','enumerateDevices','selectAudioOutput'])
    if(navigator.mediaDevices)navigator.mediaDevices[key]=block(key);
  for (const key of ['localStorage','sessionStorage','indexedDB'])
    Object.defineProperty(window,key,{get:block(key)});
  navigator.sendBeacon=block('beacon');
  URL.createObjectURL=block('export');
  Object.defineProperty(navigator,'clipboard',{get:block('clipboard')});
  const ids=new WeakMap();
  window.AudioContext=class extends AudioContext {
    constructor(opts) {
      super({...opts,sinkId:{type:'none'}});
      if(this.sinkId?.type!=='none')block('missing silent sink')();
      log.sinks.push('none');
    }
    setSinkId(){return block('setSinkId')();}
    async decodeAudioData(bytes,...args){
      const hash=await crypto.subtle.digest('SHA-256',bytes);
      const buf=await super.decodeAudioData(bytes,...args);
      ids.set(buf, Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join(''));
      return buf;
    }
    createBufferSource(){
      const src=super.createBufferSource(), start=src.start.bind(src), stop=src.stop.bind(src);
      const connect=src.connect.bind(src);
      let row,timer,connected=false;
      src.connect=(to,...args)=>{connected=true;return connect(to,...args);};
      src.start=(...args)=>{
        if(!connected || !ids.has(src.buffer) || args.some(x=>x!==0) || src.loop ||
           src.playbackRate.value!==1 || src.detune.value!==0)block('unexpected audio source')();
        row={sha:ids.get(src.buffer),ms:src.buffer.duration*1000,at:this.currentTime,wall:performance.now(),
          ended:false,cut:false,signal:0};
        log.plays.push(row);
        log.peak=Math.max(log.peak,++log.active);
        const tap=this.createAnalyser(), pcm=new Float32Array(tap.fftSize);
        connect(tap);
        timer=setInterval(()=>{
          tap.getFloatTimeDomainData(pcm);
          if(pcm.some(x=>Math.abs(x)>.0001))row.signal++;
        },40);
        return start(...args);
      };
      src.stop=(...args)=>{if(row && !row.ended)row.cut=true;return stop(...args);};
      src.addEventListener('ended',()=>{
        clearInterval(timer);
        row.ended=true;
        row.elapsed=1000*(this.currentTime-row.at);
        row.wall=performance.now()-row.wall;
        log.active--;
      },{once:true});
      return src;
    }
  };
})();
"""


# Do not deduplicate by SHA. Some of these 30 slots share WAVs by design.
REMAINING = r"""
async () => {
  const seat=JSON.parse(document.getElementById('data').textContent);
  if(seat.testOnly!==true || seat.marker!=='TEST ONLY' || seat.number!==1)throw Error('Wrong seat');
  const ctx=new AudioContext();
  try {
    await ctx.resume();
    for(const alias of seat.pairs.slice(1).flatMap(pair=>pair.order)){
      const bytes=Uint8Array.from(atob(seat.media[alias].audio),c=>c.charCodeAt(0));
      const src=ctx.createBufferSource();
      src.buffer=await ctx.decodeAudioData(bytes.buffer);
      src.connect(ctx.destination);
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('Missing ended event')),src.buffer.duration*1000+7000);
        src.onended=()=>{clearTimeout(timer);resolve();};
        src.start();
      });
      src.disconnect();
    }
  } finally { await ctx.close(); }
}
"""


def shell(page):
    assert page.locator("#marker").is_visible() and page.inner_text("#marker") == "TEST ONLY"
    assert page.is_visible("#practice")
    csp = page.locator('meta[http-equiv="Content-Security-Policy"]').get_attribute("content")
    directives = {rule.split()[0]: rule.split()[1:] for rule in csp.split(";") if rule.strip()}
    assert all(directives[k] == ["'none'"] for k in ("default-src", "base-uri", "form-action"))
    assert all(directives[k] == ["'unsafe-inline'"] for k in ("style-src", "script-src"))
    assert not page.locator("iframe,embed,object,a[href],script[src],audio,video,[download]").count()
    assert page.evaluate("""() => {
      const d=JSON.parse(document.getElementById('data').textContent);
      return !navigator.onLine && d.testOnly===true && d.marker==='TEST ONLY' &&
        d.pairs.length===16 && !juryProbe.blocked.length && !juryProbe.plays.length;
    }""")


def layouts(page, out, label):
    for width, height in SIZES:
        page.set_viewport_size(dict(width=width, height=height))
        page.evaluate("scrollTo(0,0)")
        assert page.evaluate("""() => {
          const root=document.documentElement,w=root.clientWidth;
          return root.scrollWidth<=w+1 &&
            [...document.querySelectorAll('button,#marker,#part,#status,#summary,#done,#pref')]
              .filter(el=>el.getClientRects().length).every(el=>{
                const r=el.getBoundingClientRect();
                return r.left>=-1 && r.right<=w+1 && el.scrollWidth<=el.clientWidth+1;
              });
        }"""), (label, width)
        if label in ("seat-1", "operator"):
            with (out / f"{label}-{width}.png").open("xb") as stream:
                stream.write(page.screenshot(full_page=True))
    page.set_viewport_size(dict(width=SIZES[0][0], height=SIZES[0][1]))


def unanswered(page, a=0, b=0):
    assert page.inner_text("#done").strip() == "0 / 16"
    assert page.inner_text("#part") == "第 1 / 16 對" and page.locator("#progress").evaluate("p=>p.value") == 0
    assert all(page.is_disabled("#"+key) for key in ("prev", "next", "export"))
    assert not page.locator("input:checked").count()
    for side, n in zip("AB", (a, b)):
        heard = page.locator("#heard"+side)
        assert heard.get_attribute("data-count") == str(n)
        if n:
            assert heard.inner_text() == f"已聽完 {n} 次"
    locked = not (a and b)
    assert page.locator("#pref").evaluate("f=>f.matches(':disabled')") == locked
    choices = page.locator('#pref input[name="choice"]')
    assert choices.count() == 3
    for value in ("same", "different", "unsure"):
        choice = page.locator(f'#pref input[name="choice"][value="{value}"]')
        assert choice.count() == 1 and choice.is_disabled() == locked


def exercise(page, durations, order):
    # Abort A and finish B first. A premature completion would now unlock
    # the preference field. Check again during the real replay of A.
    page.click("#playA")
    wait_local(page, "()=>juryProbe.active===1 && performance.now()-juryProbe.plays[0].wall>=160")
    page.click("#stop")
    wait_local(page, "()=>juryProbe.active===0 && juryProbe.plays[0].ended", timeout=3000)
    stopped = page.evaluate("juryProbe.plays[0]")
    assert stopped["cut"] and stopped["sha"] == order[0] and 0 < stopped["elapsed"] < stopped["ms"]-30
    assert "已停止" in page.inner_text("#status") and page.is_disabled("#stop")
    unanswered(page)
    for side, other in (("B", 0), ("A", 1)):
        page.click("#play"+side)
        wait_local(page, "()=>juryProbe.active===1", timeout=5000)
        assert page.get_attribute("#play"+side, "aria-pressed") == "true"
        assert "播放緊 "+side in page.inner_text("#status") and page.is_enabled("#stop")
        unanswered(page, b=other)
        wait_local(page, """s=>juryProbe.active===0 &&
          document.querySelector('#heard'+s).dataset.count==='1'""", arg=side, timeout=27000)
        assert page.is_disabled("#stop")
        unanswered(page, a=other, b=1)
    assert page.evaluate("juryProbe.plays.length===3")
    page.evaluate(REMAINING)
    log = page.evaluate("juryProbe")
    assert log["sinks"] and set(log["sinks"]) == {"none"} and not log["blocked"]
    assert log["active"] == 0 and log["peak"] == 1 and len(log["plays"]) == 33
    full = log["plays"][1:]
    assert [item["sha"] for item in full] == [order[1], order[0], *order[2:]]
    for item in full:
        assert item["ended"] and not item["cut"] and item["signal"] > 0
        assert abs(item["ms"] - durations[item["sha"]]) < .2
        assert item["elapsed"] >= item["ms"]-40 and item["wall"] >= item["ms"]-150
    unanswered(page, 1, 1)
    return sum(item["ms"] for item in full)


def empty_host(page):
    assert page.locator("#files").evaluate("el=>el.multiple && !el.disabled && !el.files.length")
    assert page.is_enabled("#clear") and page.is_hidden("#error") and not page.text_content("#error")
    assert page.inner_text("#summary").strip() == "0 / 5 席 · 暫無結果"
    assert page.is_hidden("#report") and page.locator("#results tbody tr").count() == 0
    assert not page.locator("#playA,#playB,#export,#pref").count()


def run(browser, source, out, hashes, durations, order):
    context = browser.new_context(locale="zh-HK", offline=True, permissions=[], accept_downloads=False,
                                  service_workers="block", bypass_csp=False, viewport=dict(width=1440, height=900))
    failures = []
    allowed = None

    def intercept(route):
        if route.request.url == allowed and route.request.resource_type == "document":
            route.continue_()
        else:
            failures.append("unexpected resource")
            route.abort()

    def dialog(item):
        failures.append("dialog")
        item.dismiss()

    try:
        context.route("**/*", intercept)
        context.on("request", lambda r: None if r.url == allowed else failures.append("unexpected URL"))
        context.add_init_script(PROBE)
        for number in (1, 2, 3, 4, 5, 0):
            # Give the browser a transient copy of the exact verified bytes.
            # It never opens the source folder or a possibly replaced user page.
            with tempfile.TemporaryDirectory(prefix="TEST-ONLY-", dir=out) as tmp:
                file = source / NAMES[number]
                local(file)
                raw = file.read_bytes()
                assert sha(raw) == hashes[number], "Page changed after preflight"
                snapshot = Path(tmp) / file.name
                with snapshot.open("xb") as stream:
                    stream.write(raw)
                del raw
                allowed = snapshot.as_uri()
                page = context.new_page()
                page.set_default_timeout(10000)
                page.on("dialog", dialog)
                for event in ("pageerror", "popup", "download", "websocket", "filechooser"):
                    page.on(event, lambda _, key=event: failures.append(key))
                try:
                    page.goto(allowed, wait_until="load", timeout=30000)
                    assert not failures, failures
                    shell(page)
                    if number:
                        assert page.inner_text("#seat").startswith(f"席 {number} · ")
                        assert all(page.is_enabled("#play"+s) and page.inner_text("#heard"+s) == "待聽" for s in "AB")
                        assert page.is_disabled("#stop") and not page.locator("#files,#results").count()
                        unanswered(page)
                        layouts(page, out, f"seat-{number}")
                        if number == 1:
                            total_ms = exercise(page, durations, order)
                        else:
                            unanswered(page)
                    else:
                        empty_host(page)
                        layouts(page, out, "operator")
                        empty_host(page)
                    assert page.evaluate("!juryProbe.blocked.length && !juryProbe.active")
                    if number != 1:
                        assert page.evaluate("!juryProbe.plays.length && !juryProbe.sinks.length")
                    assert page.url == allowed and context.pages == [page] and not failures, failures
                finally:
                    page.close(run_before_unload=False)
        assert not failures, failures
    finally:
        context.close()
    return dict(testOnly=True, marker="TEST ONLY", synthetic=True, offline=True, silentSink=True,
                normalSpeed=True, widths=[w for w, _ in SIZES], seats=5, pairsPerSeat=16,
                distinctWavs=len(durations), completed=32, uiCompleted=2, embeddedCompleted=30,
                fullPlaybackMs=round(total_ms), interrupted=1, overlap=False, answered=0,
                ticketsWritten=False, ticketsImported=0, operatorEmpty=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    source, out = paths(args.source, args.out)
    hashes, durations, order = preflight(source)
    out.mkdir(exist_ok=False)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.is_file() else None,
            args=["--mute-audio", "--disable-background-networking", "--disable-sync",
                  "--disable-component-update", "--use-fake-device-for-media-stream"])
        try:
            result = run(browser, source, out, hashes, durations, order)
        finally:
            browser.close()
    with (out / "result.json").open("x", encoding="utf-8") as stream:
        json.dump(result, stream, indent=2, ensure_ascii=False)
    print("TEST ONLY", json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
