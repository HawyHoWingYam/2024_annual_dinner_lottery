"""Run official MediaPipe vision fixtures through the actual projection workers.

The browser sees only a temporary file camera. No microphone or hardware camera.
No imitation of a detector response, no identity recognition, no event inputs.
"""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from urllib.request import urlopen

from playwright.sync_api import sync_playwright

from rehearsal import ROOT, Show


ASSETS = ROOT/"artifacts/detector-fixtures"
URL = "https://storage.googleapis.com/mediapipe-assets/tasks/testdata/vision/"
# From google-ai-edge/mediapipe, third_party/external_files.bzl.
SOURCES = {
    "male_full_height_hands.jpg": ("1782184892683350",
        "8a7fe5be8b90d6078b09913ca28f7e5d342f8d3cde856ab4e3327d2970b887f8"),
    "portrait.jpg": ("1782185108020964",
        "a6f11efaa834706db23f275b6115058fa87fc7f14362681e6abe14e82749de3e"),
    "pose.jpg": ("1782185208547605",
        "c8a830ed683c0276d713dd5aeda28f415f10cd6291972084a40d0d8b934ed62b"),
}
CASES = {
    "face": ("portrait.jpg", ("face",)),
    "upper": ("male_full_height_hands.jpg", ("pose","leftHand","rightHand")),
    "full": ("pose.jpg", ("pose","leftFoot","rightFoot")),
}
CHANNELS = ("face","pose","leftHand","rightHand","leftFoot","rightFoot")
CAPTURE = """() => {
  const frame=document.querySelector('#avatarIframe');
  const expected=new URL(frame.src).origin;
  window.trackSeries=[];
  addEventListener("message",e=>{
    const d=e.data;
    if (e.source!==frame.contentWindow || e.origin!==expected || d?.type!=='AVATAR_STAGE_STATUS' ||
        d.status!=='tracking' || !d.tracking) return;
    // Keep state and timing, never camera pixels.
    const {face,pose,leftHand,rightHand,leftFoot,rightFoot,frameAgeMs,faceAgeMs,poseAgeMs,leftHandAgeMs,
           rightHandAgeMs,faceFps,poseFps,handFps,fps,warning,rearm}=d.tracking;
    trackSeries.push({at:Date.now(), mode:d.mode, face,pose,leftHand,rightHand,leftFoot,rightFoot,frameAgeMs,
      faceAgeMs,poseAgeMs,leftHandAgeMs,rightHandAgeMs,faceFps,poseFps,handFps,fps,warning,rearm});
  });
}"""
OBSERVE = """() => {
  if (captureLog.length || window.workerTimes) throw Error("Test must start before the camera");
  window.workerTimes=[];
  window.workerCommands=[];
  // Observe actual worker completion. Do not change the frames, configuration
  // or result objects, including the deliberately empty interval.
  window.Worker=new Proxy(window.Worker,{construct(klass,args) {
    const w=Reflect.construct(klass,args);
    const post=w.postMessage;
    w.postMessage=function(...m){
      if(["configure","calibrate","prepare"].includes(m[0]?.type)) workerCommands.push(m[0].type);
      return post.apply(this,m);
    };
    w.addEventListener('message',e=>{
      const q=e.data, m=q?.measurements;
      if(q?.type!=='result'||!m) return;
      workerTimes.push({at:Date.now(), ms:Math.round((performance.now()-q.at)*10)/10,
        face:m.face===true, pose:m.pose===true,
        L:m.hands?.includes("L") || false, R:m.hands?.includes("R") || false,
        legL:Number.isFinite(m.params?.ParamLegL),legR:Number.isFinite(m.params?.ParamLegR)});
    });
    return w;
  }});
}"""


def verify_asset(label, fetch=False):
    generation, wanted = SOURCES[label]
    path = ASSETS / label
    if ASSETS.resolve() != ASSETS or path.is_symlink():
        raise ValueError("Expected local fixture directory")
    if not path.exists() and fetch:
        ASSETS.mkdir(parents=True,exist_ok=True)
        with urlopen(URL+label+"?generation="+generation,timeout=30) as response:
            body=response.read(4*1024*1024)
        if hashlib.sha256(body).hexdigest()!=wanted:
            raise ValueError("Reference fixture changed")
        with path.open("xb") as f:
            f.write(body)
    if not path.is_file() or path.stat().st_size>4*1024*1024 or hashlib.sha256(path.read_bytes()).hexdigest()!=wanted:
        raise ValueError("Missing or altered reference "+label+" (run --fetch once)")
    return path


def prepare_camera(path, picture):
    command=shutil.which("ffmpeg")
    if not command:
        sys.path.insert(0,str(ROOT/"artifacts/capture-deps"))
        import imageio_ffmpeg
        command=imageio_ffmpeg.get_ffmpeg_exe()
    # One still for nine seconds, then three seconds of blank input. Chromium
    # loops the file, allowing us to test the manual rearm on reappearance.
    # Frame an upper-body shot with the head, torso, elbows and both hands
    # inside the frame. A full-height view answers a different test.
    framing = "crop=600:580:18:38," if picture.name == "male_full_height_hands.jpg" else ""
    vf=(framing+"scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,"
        "pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,"
        "tpad=stop_mode=clone:stop_duration=9,tpad=stop_mode=add:stop_duration=3")
    subprocess.run([command,"-v","error","-n","-threads","1","-filter_threads","1",
                    "-framerate","30","-i",str(picture),"-vf",vf,"-frames:v","360",
                    "-pix_fmt","yuv420p","-f","yuv4mpegpipe",str(path)],check=True,timeout=75)
    if not path.is_file() or path.stat().st_size<1280*720*3*360//2:
        raise ValueError("Incomplete test camera file")


def probe(show,mode):
    _,required=CASES[mode]
    latch="face" if mode=="face" else "pose"
    show.note("Exercising real vision tasks on a file camera",mode=mode)
    show.stage.evaluate(CAPTURE)
    rig=show.rig()
    rig.evaluate(OBSERVE)
    show.change_mode(mode,"admin")
    stage=show.stage
    # Detection, dropout and reappearance are independent observations.
    stage.wait_for_function("""fields=>trackSeries.some(s=>fields.every(f=>s[f]) && !s.rearm.length)""",
                            arg=list(required),timeout=20000)
    show.shot("tracked-"+mode)
    settings=rig.evaluate("() => {const {width,height,frameRate}=cameraTracks[0].getSettings(); return {width,height,frameRate}}")
    assert settings["width"]==1280 and settings["height"]==720,settings
    assert rig.evaluate("captureLog.length===1 && cameraTracks[0].readyState==='live'")
    before=show.api()["director"]
    assert before["mode"]==mode and before["live"]=="off"
    show.note("Required regions observed together",mode=mode,regions=required,settings=settings)
    stage.wait_for_function("""f=>trackSeries.some(s=>!s[f] && s.rearm.includes(f) && s.frameAgeMs<250)""",
                            arg=latch,timeout=16500)
    state=show.wait_mc(lambda d:d["stage"].get("cameraWarning"),5,"visible operator warning")
    assert state["mode"]==mode and state["live"]=="off" and not state["pendingMode"]
    hidden=stage.evaluate("f=>trackSeries.find(s=>!s[f] && s.rearm.includes(f)).at", latch)
    lost=stage.evaluate("f=>trackSeries.filter(s=>!s[f] && s.rearm.includes(f)).at(-1)",latch)
    assert all(not lost[k] for k in required), lost
    setup = show.admin.locator("#mc-setup")
    if not setup.evaluate("d=>d.open"):
        setup.locator("summary").click()
    show.shot("warning-"+mode,show.admin)
    show.note("Loss latched without changing modes or opening the microphone",mode=mode)
    # Recognised again, but the previous loss must stay latched until the
    # operator presses reconnect. Freshness and control are separate signals.
    stage.wait_for_function("""([k,at])=>trackSeries.some(s=>s.at>at && s[k] && s.rearm.includes(k))""",
                            arg=[latch,hidden],timeout=11000)
    stage.wait_for_timeout(350)
    assert stage.evaluate("f=>trackSeries.at(-1).rearm.includes(f)",latch)
    assert show.api()["director"]["mode"]==mode
    mark=stage.evaluate("trackSeries.length")
    show.click("reconnect-camera")
    stage.wait_for_function("""([n,fields])=>trackSeries.slice(n).some(s=>fields.every(f=>s[f]) &&
        !s.rearm.length)""",arg=[mark,list(required)],timeout=7000)
    assert rig.evaluate("captureLog.length===1")
    if stage.evaluate("trackSeries.at(-1).face"):
        show.click("calibrate")
        rig.wait_for_function("workerCommands.includes('calibrate')",timeout=4000)
    details=stage.evaluate("trackSeries")
    frames=rig.evaluate("workerTimes")
    commands=rig.evaluate("workerCommands")
    assert frames and "configure" in commands and not show.get_log("media")
    if mode=="face":
        assert all(not r[k] for r in details for k in CHANNELS[1:])
        assert not any(r["pose"] or r["L"] or r["R"] for r in frames)
    accepted=[r for r in details if all(r[k] for k in required) and not r["rearm"]]
    assert len(accepted)>=3,len(accepted)
    times=sorted(r["ms"] for r in frames)
    summary=show.measurements["detector"]=dict(mode=mode,settings=settings,
        ticks=len(details),together=len(accepted),regions={k:sum(1 for r in details if r[k]) for k in CHANNELS},
        firstLostMs=hidden-details[0]["at"],rearmed=True,calibrated="calibrate" in commands,
        workerCompletions=len(times),workerP95Ms=times[int((len(times)-1)*.95)],workerMaxMs=max(times))
    show.change_mode("manual","admin")
    rig.wait_for_function("cameraTracks.every(t=>t.readyState==='ended')")
    assert show.api()["director"]["mode"]=="manual" and not show.api()["records"]
    stage.wait_for_timeout(600)
    assert not show.api()["director"]["stage"]["cameraActive"]
    assert not show.get_log("levels") and not show.get_log("media")
    show.note("Manual rearm and release verified",**summary)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out",type=Path)
    parser.add_argument("--dist",type=Path,default=ROOT/"artifacts/e2e-static")
    parser.add_argument("--studio",type=Path,default=ROOT.parent/"langcore-live2d-studio")
    parser.add_argument("--mode",choices=tuple(CASES))
    parser.add_argument("--fetch",action="store_true",help="Get and verify the three public fixtures only")
    a=parser.parse_args()
    if a.fetch:
        if a.out or a.mode:
            parser.error("--fetch is separate from offline playback")
        for label,_ in CASES.values():
            print("verified",verify_asset(label,True).name)
        return
    if not __debug__ or not a.out or (ROOT/"artifacts").resolve() not in a.out.resolve().parents or a.out.resolve()!=a.out.absolute():
        parser.error("Use --out with a new child of artifacts, and normal Python checks")
    a.out.mkdir(exist_ok=False)
    for mode in [a.mode] if a.mode else CASES:
        with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp,sync_playwright() as pw:
            # The server expects an empty scratch root at startup. The video
            # lives in a separate temporary folder and is never served.
            with tempfile.TemporaryDirectory(prefix="mc-fixture-") as camera:
                video=Path(camera)/"detector.y4m"
                prepare_camera(video,verify_asset(CASES[mode][0]))
                args=SimpleNamespace(out=a.out/mode,dist=a.dist,studio=a.studio,
                                     suite="landmarks",gpu="default",normal=True,
                                     camera_fixture=video,mic_wav=None,inference="cpu")
                show=Show(args,temp)
                ok=False
                try:
                    show.launch(pw,with_rig=True,voice=False)
                    probe(show,mode)
                    assert not show.errors,show.errors[:4]
                    ok=True
                    show.note("ok")
                finally:
                    try:
                        if hasattr(show,"stage"):
                            data=show.stage.evaluate("window.trackSeries || []")
                            (show.out/"channels.json").write_text(json.dumps(data),encoding="utf-8")
                        show.report(ok)
                        if hasattr(show,"browser"):
                            show.browser.close()
                    finally:
                        show.close()


if __name__=="__main__":
    main()
