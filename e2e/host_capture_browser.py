"""Local A07, exercising converted-only recording through the real LLVC worker without a microphone."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import socket
import subprocess
import sys
import time

if __package__:
    from .local_page import wait_local
else:
    from local_page import wait_local

ROOT = Path(__file__).resolve().parents[1]
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
sys.path.insert(0,str(ROOT/"server/scripts"))
try:
    import host_pairs as jury
    import whole_handoff as data
finally:
    sys.path.pop(0)

ART = ROOT/"artifacts"
PHOTO = {
    "female_lively":"8e57f9c28a4479fd78a13ac0c562062c7efbdba1a7d63279f34fad8107cd0d22",
    "male_host":"833379f8744660ef469dd95dd8a0eec9e8bb114de72571c359ea0c244a1676cd",
}


def fixtures():
    _, clips, _ = data.sources()
    for role,digest in PHOTO.items():
        body = data.bounded(ART/"demo-whole-v2/audio"/(digest+".wav"), 1024*1024)
        assert hashlib.sha256(body).hexdigest() == digest
        clips[role,"improv"] = body
    return clips


# The test-only site denies access to the real microphone at HTTP level.
# Connect synthetic files to a Web Audio stream. Leave the app's Worker,
# loopback server, LLVC output, recorder and download path unchanged.
PROBE = """
(() => {
 const audit=window.audit={tracks:[],sources:[],audio:[],faults:[],started:0,ended:0,replays:0};
 let buffer, source;
 const ctx=new AudioContext({sampleRate:48000});
 window.fixtureAudio=async b64=>{
   buffer=await ctx.decodeAudioData(Uint8Array.from(atob(b64),c=>c.charCodeAt(0)).buffer);
   return buffer.duration;
 };
 const names = new WeakMap();
 const WorkletNode=window.AudioWorkletNode;
 window.AudioWorkletNode=class extends WorkletNode{
   constructor(context,name,...rest){
     super(context,name,...rest);names.set(this,name);
     audit.audio.push(name);
     if(name==="onigiri-converter") audit.converter=this;
   }
 };
 window.forceGap=kind=>audit.converter.port.dispatchEvent(new MessageEvent('message',{
    data:{type:'playout',final:false,glitches:0,queueDrops:0,[kind]:1}
 }));
 const connect=AudioNode.prototype.connect;
 AudioNode.prototype.connect=function(to,...rest){
    const origin=names.get(this), target=names.get(to);
    if(this instanceof MediaStreamAudioSourceNode){
      if(target!=="onigiri-converter")audit.faults.push('dry connection');
      audit.sources.push(target);
    }
    if(origin==="onigiri-converter" && target!=="host-take")audit.faults.push('wet monitor');
    if(target==="host-take" && origin!=="onigiri-converter")audit.faults.push('recorder bypass');
    return connect.call(this,to,...rest);
 };
 document.addEventListener('playing',()=>audit.replays++,true);
 const play=HTMLMediaElement.prototype.play;
 HTMLMediaElement.prototype.play=function(...args){
   if(audit.tracks.some(t=>t.readyState==="live"))audit.faults.push('monitor');
   return play.apply(this,args);
 };
 navigator.mediaDevices.getUserMedia=async options=>{
   if(options.video!==false||!options.audio||!buffer)throw Error("Unexpected device request");
   if(audit.deny)throw new DOMException("Denied","NotAllowedError");
   const bus=ctx.createMediaStreamDestination();
   const input=ctx.createBufferSource();
   input.buffer=buffer; input.connect(bus);
   await ctx.resume(); source=input;
   audit.tracks.push(...bus.stream.getTracks());
   return bus.stream;
 };
 window.speak=()=>{
   const end=++audit.started;
   source.onended=()=>{audit.ended=end};
   source.start();
   return end;
 };
 window.report=()=>({tracks:audit.tracks.length, live:audit.tracks.filter(t=>t.readyState==="live").length,
    routes:audit.sources, nodes:audit.audio, faults:audit.faults, started:audit.started, ended:audit.ended});
})();
"""


def click(page, button):
    page.locator("#"+button).click()


def present(page, text, timeout=10000):
    wait_local(page, "s=>document.getElementById('status').textContent.includes(s)",arg=text,timeout=timeout)


def finished(page):
    wait_local(page,"()=>!report().live && document.querySelector('#cancel').disabled",timeout=4500)
    assert not page.evaluate("audit.faults.length")


def inject(page, raw):
    return page.evaluate("value=>fixtureAudio(value)",base64.b64encode(raw).decode("ascii"))


def exercise(ctx, url, out, takes, clips, process):
    page=ctx.new_page()
    messages, requests, downloads = [], [], []
    page.set_default_timeout(8500)
    page.on("pageerror",lambda exc:messages.append(str(exc)))
    page.on("download",lambda d:downloads.append(d.suggested_filename))
    page.on("request",lambda r:requests.append((r.url,r.method)))
    headers=page.goto(url).headers
    assert "microphone=()" in headers["permissions-policy"] and "camera=()" in headers["permissions-policy"]
    assert page.locator("html").get_attribute("data-test")=="true"
    assert page.evaluate("!document.featurePolicy.allowsFeature('microphone')")
    assert page.locator("#start").is_disabled() and page.locator("#export").is_disabled()
    for width in [1440,960,390]:
        page.set_viewport_size({"width":width,"height":940})
        page.wait_for_timeout(90)
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth+1"),width
        page.screenshot(path=out/f"desk-{width}.png",full_page=True)
    page.set_viewport_size({"width":1440,"height":940})
    assert page.evaluate("report().tracks") == 0
    page.locator("#consent").check()
    inject(page, clips["male_host","countdown"])
    page.evaluate("audit.deny=true")
    click(page,"start")
    present(page,"未獲准")
    finished(page)
    assert page.evaluate("report().tracks") == 0
    page.evaluate("audit.deny=false")
    click(page,"start")
    present(page,"可以講")
    page.keyboard.press("Escape")
    finished(page)
    assert page.inner_text("#score")=="0 / 8 段"
    page.wait_for_timeout(400)
    click(page,"start")
    present(page,"可以講")
    page.evaluate("""() => {
        Object.defineProperty(document,'hidden',{value:true,configurable:true});
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.hidden;
    }""")
    finished(page)
    assert page.inner_text("#score")=="0 / 8 段"
    page.wait_for_timeout(440)
    click(page,"start")
    present(page,"可以講")
    page.evaluate("audit.tracks.at(-1).dispatchEvent(new Event('ended'))")
    present(page,"中斷")
    finished(page)
    assert page.locator("#play").is_disabled() and page.locator("#export").is_disabled()
    page.wait_for_timeout(450)
    click(page,"start")
    present(page,"可以講")
    page.wait_for_timeout(1200)
    click(page,"stop")
    present(page,"音量太細")
    finished(page)
    assert page.inner_text("#score")=="0 / 8 段"
    evidence = []
    for i,(voice,scene) in enumerate((v,s) for v in data.ROLES for s in (*data.LINES,"improv")):
        if i: click(page,"next")
        assert page.locator(f'[data-role="{voice}"]').get_attribute("aria-pressed")=="true"
        assert page.locator(f'[data-scene="{scene}"]').get_attribute("aria-current")=="true"
        assert scene=="improv" or page.inner_text("#line")==data.LINES[scene]
        assert page.is_disabled("#export") and page.is_disabled("#play")
        # An independent scripted line stands in for unscripted speech.
        raw = clips[data.other(voice),scene]
        duration = inject(page,raw)
        if i==7:
            click(page,"start")
            present(page,"可以講")
            page.evaluate("forceGap('glitches')")
            present(page,"斷聲或丟段")
            finished(page)
            assert page.inner_text("#score")=="7 / 8 段" and page.is_disabled("#export")
            page.wait_for_timeout(450)
        click(page,"start")
        present(page,"可以講")
        assert page.evaluate("report().live===1") and page.is_disabled("#next") and page.is_disabled("#play")
        assert page.is_disabled("#export") and page.is_disabled("#refresh") and page.is_disabled("#mic")
        started = time.monotonic()
        expected = page.evaluate("speak()")
        if i==0:
            page.wait_for_timeout(700)
            page.screenshot(path=out/"recording.png",full_page=True)
        wait_local(page,"n=>audit.ended===n",arg=expected,timeout=16000)
        assert time.monotonic()-started >= duration*.9
        click(page,"stop")
        present(page,"已收咪，保留")
        finished(page)
        assert page.inner_text("#score")==f"{i+1} / 8 段"
        note = page.inner_text("#last")
        evidence.append(dict(voiceId=voice,scene=scene,sourceSeconds=duration,note=note))
        print(voice,scene,note,flush=True)
        if i==0:
            click(page,"play")
            assert page.is_disabled("#start")
            page.keyboard.press("Escape")
            finished(page)
            click(page,"play")
            present(page,"已播完",timeout=16000)
            finished(page)
            click(page,"start")
            present(page,"可以講")
            click(page,"cancel")
            finished(page)
            assert not page.locator("#play").is_disabled() and page.inner_text("#last")==note
            page.wait_for_timeout(450)
            click(page,"start")
            present(page,"可以講")
            page.evaluate("forceGap('queueDrops')")
            present(page,"斷聲或丟段")
            finished(page)
            assert not page.locator("#play").is_disabled() and page.inner_text("#last")==note
        page.wait_for_timeout(380)
    assert page.is_enabled("#export") and not downloads
    page.locator("#consent").uncheck()
    assert page.is_disabled("#start") and page.is_disabled("#export")
    page.locator("#consent").check()
    page.screenshot(path=out/"complete.png",full_page=True)
    with page.expect_download() as download:
        click(page,"export")
    item = download.value
    assert re.fullmatch(r"host-takes-TEST-[a-f0-9]{8}\.json",item.suggested_filename)
    exported = item.path().read_bytes()
    doc = json.loads(exported)
    assert doc["testOnly"] is True and doc["processedOnly"] is True
    assert len(doc["clips"])==8 and len(downloads)==1 and not takes.exists()
    with takes.open("xb") as dest:
        dest.write(exported)
    test, recorded = jury.read_export(takes)
    assert test and set(recorded)==set(clips)
    for entry in evidence:
        v,s=entry["voiceId"], entry["scene"]
        samples=recorded[v,s]
        assert entry["sourceSeconds"]-.06 <= len(samples)/32000 <= entry["sourceSeconds"]+2.5
        entry["storedSeconds"]=len(samples)/32000
    audit=page.evaluate("report()")
    assert audit["live"]==0 and not audit["faults"] and audit["started"]==audit["ended"]==8
    assert audit["tracks"]==len(audit["routes"])==audit["nodes"].count("host-take")==15
    assert set(audit["routes"])=={"onigiri-converter"}
    click(page,"discard")
    assert page.inner_text("#score")=="7 / 8 段" and page.is_disabled("#export")
    page.reload()
    assert page.inner_text("#score")=="0 / 8 段" and page.is_disabled("#export")
    assert not page.is_checked("#consent")
    # Stop our own converter during a new take. No automatic restart or
    # dry recording, and no second export, should ever be possible.
    page.locator("#consent").check()
    inject(page,clips["male_host","countdown"])
    click(page,"start")
    present(page,"可以講")
    stop(process)
    present(page,"中斷")
    finished(page)
    assert page.inner_text("#score")=="0 / 8 段" and page.is_disabled("#export")
    assert len(downloads)==1 and page.evaluate("report().tracks===1")
    assert not messages, messages
    assert all(address.startswith(url) and method=="GET" for address,method in requests)
    return dict(testOnly=True, realDevices=False, tracksClosed=True, ledger=audit, clips=evidence,
                speakerMuted=True,exports=len(downloads),serviceFailureClosed=True,
                gapFailuresClosed=2, originalPreserved=True, votes=0)


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def stop(process):
    # EOF tells host_capture to shut down its own LLVC worker first.
    try:
        process.stdin.close()
    except BrokenPipeError:
        pass
    if process.poll() is not None:
        return
    try:
        process.wait(timeout=12)
        return
    except subprocess.TimeoutExpired:
        pass
    if sys.platform == "win32":
        # Terminating the parent alone would orphan the converter on Windows.
        try:
            subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                           timeout=5, check=False, stdout=subprocess.DEVNULL)
        except (OSError, subprocess.TimeoutExpired):
            pass
    if process.poll() is None:
        process.terminate()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)


def wait_ready(process, log):
    deadline = time.monotonic() + 75
    while time.monotonic() < deadline and process.poll() is None:
        if b'"ready": true' in log.read_bytes():
            return
        time.sleep(.1)
    raise RuntimeError(f"Capture service failed to start, see {log}")


def main():
    if not __debug__:
        raise SystemExit("Run without -O")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run",required=True,help="New TEST run number")
    parser.add_argument("--voice-python",type=Path,default=ART/"mc-onnx/Scripts/python.exe")
    args=parser.parse_args()
    if not re.fullmatch("[0-9]{2,4}",args.run):
        parser.error("Choose a numerical test run")
    out=ART/("host-capture-TEST-"+args.run)
    takes=ART/("host-takes-TEST-"+args.run+".json")
    if out.exists() or takes.exists() or takes.resolve()!=takes or out.resolve()!=out:
        parser.error("Use a new test number")
    from playwright.sync_api import sync_playwright

    port,vc=free_port(),free_port()
    assert port!=vc
    clips=fixtures()
    out.mkdir()
    log = out / "desk.log"
    command = [str(args.voice_python), "-B", "-u", "-X", "utf8", "server/scripts/host_capture.py",
               "--test-only", "--port", str(port), "--voice-port", str(vc)]
    with log.open("xb") as output:
        service = subprocess.Popen(command, cwd=ROOT, stdin=subprocess.PIPE, stdout=output,
                                   stderr=subprocess.STDOUT)
    try:
        wait_ready(service, log)
        with sync_playwright() as api:
            browser=api.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.exists() else None,
                args=["--mute-audio","--use-fake-device-for-media-stream","--disable-background-networking",
                      "--disable-renderer-backgrounding","--autoplay-policy=user-gesture-required"])
            try:
                ctx=browser.new_context(permissions=[],accept_downloads=True,service_workers="block")
                url=f"http://127.0.0.1:{port}/"
                ctx.route("**/*",lambda r:r.continue_() if r.request.url.startswith(url) else r.abort())
                ctx.add_init_script(PROBE)
                results=exercise(ctx,url,out,takes,clips,service)
                (out/"result.json").write_text(json.dumps(results,indent=2,ensure_ascii=False),encoding="utf-8")
                print("ok",len(results["clips"]),"converted takes",flush=True)
            finally:
                browser.close()
    finally:
        stop(service)


if __name__=="__main__":
    main()
