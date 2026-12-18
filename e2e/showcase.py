"""Record a local demonstration from the synthetic stage only. No OS audio, camera or desktop capture."""
import argparse
import base64
import bisect
from contextlib import suppress
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from urllib.parse import urlsplit
import wave

from demo import AUDIO, load_demo, select_role

ROOT = Path(__file__).resolve().parents[1]
MAX_FRAME_GAP_MS = 1000.0
MAX_END_GAP_MS = 1000.0


def configure_utf8_streams(streams=None):
    if streams is None:
        streams = (sys.stdout, sys.stderr)
    for stream in streams:
        try:
            reconfigure = getattr(stream, "reconfigure", None)
            if callable(reconfigure):
                reconfigure(encoding="utf-8", errors="backslashreplace")
        except (AttributeError, OSError, ValueError):
            pass


def write_json_atomic(target, payload, *, exclusive=False, indent=2):
    target = Path(target)
    data = json.dumps(payload, indent=indent, ensure_ascii=False, allow_nan=False) + "\n"
    if exclusive and (target.exists() or target.is_symlink()):
        raise FileExistsError(str(target))
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", newline="\n", dir=target.parent,
            prefix=f".{target.name}.", suffix=".tmp", delete=False,
        ) as draft:
            tmp_path = Path(draft.name)
            draft.write(data)
            draft.flush()
            os.fsync(draft.fileno())
        if exclusive:
            try:
                os.link(tmp_path, target)
                return
            except FileExistsError:
                raise
            except OSError:
                # Filesystems without hard links only allow a best-effort existence check.
                if target.exists() or target.is_symlink():
                    raise FileExistsError(str(target))
        os.replace(tmp_path, target)
        tmp_path = None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


# Read the same post-gain MC bus that the lip-sync test measures. The tap
# has zero outputs and no microphone inputs. The browser itself stays muted.
TAP = r"""async () => {
  const monitor = window.masterMonitor, ctx = monitor.context;
  if (ctx.state !== "running" || ctx.sampleRate !== 48000 || measurements.media.length)
    throw Error("Expected unlocked synthetic playback only");
  const js = `class CaptureMC extends AudioWorkletProcessor {
    constructor() {super(); this.chunk=new Float32Array(4096); this.used=0;}
    flush() {
      this.port.postMessage({at:this.start, data:this.chunk.slice(0,this.used)});
      this.used=0;
    }
    process(inputs) {
      const c=inputs[0][0];
      if(this.used && currentFrame!==this.start+this.used) this.flush();
      if(!this.used) this.start=currentFrame;
      if(c) this.chunk.set(c,this.used);
      else this.chunk.fill(0,this.used,this.used+128);
      this.used+=128;
      if(this.used===this.chunk.length) this.flush();
      return true;
    }
  }
  registerProcessor("fixture-capture", CaptureMC);`;
  const url = URL.createObjectURL(new Blob([js],{type:"text/javascript"}));
  try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
  const tap = new AudioWorkletNode(ctx,'fixture-capture',{numberOfInputs:1, numberOfOutputs:0});
  const block = new Int16Array(48000*90);
  let start=null, count=0, peak=0;
  const gaps=[];
  // The MC source disconnects between lines. Keep the observation branch
  // alive with digital silence, with no connection to a speaker.
  const zero = new ConstantSourceNode(ctx,{offset:0});
  zero.connect(tap); zero.start();
  const anchors=[];
  const anchor = () => {
    const wall=(performance.timeOrigin+performance.now())/1000, clock=ctx.currentTime;
    if(!anchors.length || clock>anchors.at(-1)[0]) anchors.push([clock,wall]);
    return wall-clock;
  };
  const firstClock=anchor(), ticker=setInterval(anchor,200);
  tap.port.onmessage = ({data:{at,data}}) => {
    if (start===null) start=at;
    if (at-start!==count) gaps.push([count,at-start]);
    count=at-start;
    for(const x of data) {
      peak=Math.max(peak,Math.abs(x));
      block[count++]=Math.round(32767*Math.max(-1,Math.min(1,x)));
    }
  };
  monitor.connect(tap);
  window.stopCapture = () => {
    clearInterval(ticker);
    zero.stop(); zero.disconnect();
    monitor.disconnect(tap);
    tap.port.onmessage=null;
    tap.port.close();
    const lastClock=anchor();
    // A skipped device quantum during silence leaves literal zeroes in the
    // time-indexed PCM. Reject any skip within 50ms of audible output.
    const audibleGaps=gaps.filter(([a,b])=>a>b || block.subarray(Math.max(0,a-2400),b+2400).some(x=>x!==0));
    return {firstClock,lastClock,start,count,gaps,missing:audibleGaps.length,anchors,peak,rate:ctx.sampleRate,overflow:count>block.length};
  };
  window.audioSlice = offset => {
    const bytes = new Uint8Array(block.buffer,offset,Math.min(131072,count*2-offset));
    let s="";
    for(let i=0;i<bytes.length;i+=8192) s+=String.fromCharCode(...bytes.subarray(i,i+8192));
    return btoa(s);
  };
}"""


def commands(show):
    page = show.stage
    extra = show.args.suite == "showcase-extra"
    def speak(key, kind="insert"):
        if key:
            show.spin("Shift+" + key, show.admin)
        show.wait_playing(kind, timeout=9)
        d = show.wait_idle(17)
        assert not d["failed"] and not d["queued"]
        page.wait_for_timeout(330)
    page.wait_for_timeout(520)
    if extra:
        show.note("Whole-phrase invitation to applaud the bonus")
        speak("A")
    show.note("Female countdown, fictional draw and presentation")
    speak("C")
    show.spin("Shift+D", show.admin)
    show.until(lambda s: len(s["records"]) == 10 and s["director"]["stage"]["phase"] == "holding", 32, "cards")
    show.spin("Shift+I", show.admin)
    page.wait_for_timeout(1500)
    speak("H")
    show.spin("Shift+G", show.admin)
    show.until(lambda s: s["round"]["status"] == "completed", 10, "completed draw")
    show.note("Male voice at a new segment, fictional stable name and photo invitation")
    male = ("male_host", "lively", "excited") if extra else ("male_host", "warm", "happy")
    select_role(show, male)
    show.change_mode("auto")
    page.wait_for_timeout(520)
    show.present("B1")
    speak(None, "name")
    page.wait_for_function("document.querySelector('#awardGrid .winner-name')?.textContent.trim()==='小青'")
    show.spin("Shift+N", show.admin)
    page.wait_for_timeout(700)
    speak("F")
    show.spin("Shift+O", show.admin)
    page.wait_for_timeout(1680)
    assert not show.get_log("media") and not show.get_log("media", show.admin)
    assert not show.rig().evaluate("captureLog.length")
    events = show.get_log()
    for key in ("started", "ended"):
        assert sum(e.get("event")==key and not e.get("retry") for e in events)==(5 if extra else 4), key
    assert len(show.api()["records"]) == 10


def record_projection(show, output, perform):
    """Capture video and post-gain audio on the same timeline in an isolated show."""
    page = show.stage
    page.bring_to_front()
    client = show.ctx.new_cdp_session(page)
    # The most recently opened console can leave the headless window
    # taller than the stage and clip the right side of CDP's recording.
    win = client.send("Browser.getWindowForTarget")
    assert page.viewport_size == {"width":1440, "height":810}
    client.send("Browser.setContentsSize", {"windowId":win["windowId"], **page.viewport_size})
    page.wait_for_timeout(550)
    page.evaluate(TAP)
    folder = output / "frames"
    folder.mkdir()
    frames = []
    sizes = set()
    def receive(evt):
        timestamp = evt["metadata"]["timestamp"]
        position = len(frames)
        frames.append(timestamp)
        data = base64.b64decode(evt["data"])
        sizes.add(struct.unpack_from(">HH",data,data.index(b"\xff\xc0")+5)[::-1])
        (folder / f"{position:05}.jpg").write_bytes(data)
        client.send("Page.screencastFrameAck", {"sessionId":evt["sessionId"]})
    client.on("Page.screencastFrame", receive)
    client.send("Page.startScreencast", {"format":"jpeg", "quality":85, "everyNthFrame":1})
    try:
        perform(show)
    finally:
        client.send("Page.stopScreencast")
        client.remove_listener("Page.screencastFrame", receive)
        tap = page.evaluate("stopCapture()")
        write_json_atomic(output / "timing.json", dict(capture=tap, timestamps=frames, sizes=sorted(sizes)),
                          exclusive=False, indent=None)
        with wave.open(str(output/"host.wav"),"wb") as wav:
            wav.setparams((1,2,tap["rate"],0,"NONE","NONE"))
            for offset in range(0,tap["count"]*2,131072):
                wav.writeframesraw(base64.b64decode(page.evaluate("n=>audioSlice(n)",offset)))
    assert not tap["overflow"] and tap["peak"]>.01 and not tap["missing"], (tap["peak"],tap["gaps"])
    assert len(frames) > 200
    assert sizes == {(1440,810)}, sizes


def capture(show, output):
    admin = show.api()
    assert not admin["records"] and show.args.suite in ("demo", "showcase-extra")
    extra = show.args.suite == "showcase-extra"
    flags = {"demoVoices":True, "enableDevices":False}
    page = show.stage
    if extra:
        from whole import library, selection, version
        flags.update(demoWhole=True, demoExtra=True, demoBackup=True)
        plays = []
        comparison, chosen = selection(True)
        roles, _ = library(show, comparison, chosen)
        voice_version = version(show)
        female = ("female_lively", "lively", "excited")
        expected = [chosen[(*female, "soundboard_"+scene)] for scene in ("bonus_hype", "countdown", "congrats")]
        expected.append(next(r["sha256"] for r in roles.values() if r["voiceId"]=="male_host"
                             and r["category"]=="award-winner" and r["text"]=="活動策劃部，小青！"))
        expected.append(chosen["male_host","lively","excited","soundboard_claim_remind"])
        page.on("response", lambda r: plays.append(r) if urlsplit(r.url).path.startswith(AUDIO) else None)
    else:
        load_demo(show.temp)
        female = ("female_lively", "playful", "excited")
    assert admin["director"]["rehearsal"] == flags
    show.change_mode("manual")
    select_role(show, female)
    record_projection(show, output, commands)
    if extra:
        # Match the actual five decoded resources to the four selected lines
        # and the single unmodified name after recording the synthetic show.
        assert len(plays) == len(expected) == 5
        for response, sha in zip(plays, expected):
            assert response.status == 200 and sha256(response.body()).hexdigest()==sha
            assert urlsplit(response.url).path==AUDIO+"packs/roles-"+voice_version+"/audio/"+sha+".wav"
        show.measurements["showcase"]=dict(synthetic=True, version=voice_version, sha256=expected,
                                           tenWinners=True, nameUnmodified=True, deviceRequests=0)
    assert not show.errors, show.errors[:3]


def wall_time(seconds, anchors):
    # Sample the capture on the audio clock. Software audio can drift a
    # fraction of a second relative to CDP's wall clock during a long shot.
    k = max(1, min(len(anchors)-1, bisect.bisect_right(anchors, [seconds, float("inf")])))
    (a,x),(b,y) = anchors[k-1:k+1]
    return x + (seconds-a)*(y-x)/(b-a)


def encode(folder, ffmpeg, *, max_gap_ms=MAX_FRAME_GAP_MS, max_end_gap_ms=MAX_END_GAP_MS):
    timing = json.loads((folder/"timing.json").read_text(encoding="utf-8"))
    # JPEG compression can finish out of order. Retain the original image
    # number, sorted by paint timestamp instead of transport arrival.
    timestamps = timing.get("timestamps")
    if not isinstance(timestamps, list) or len(timestamps) < 2:
        raise RuntimeError("Incomplete speech capture: insufficient frames")
    if any(isinstance(t, bool) or not isinstance(t, (int, float)) or not math.isfinite(t)
           for t in timestamps):
        raise RuntimeError("Incomplete speech capture: invalid frame timestamps")
    frames, indices = zip(*sorted((t, i) for i, t in enumerate(timestamps)))
    tap = timing["capture"]
    anchors=tap["anchors"]
    if timing["sizes"] != [[1440,810]] or tap["missing"] or tap["overflow"] or tap["peak"]<=.01 or len(anchors)<2:
        raise RuntimeError("Incomplete speech capture")
    first = tap["start"]/tap["rate"]
    start = wall_time(first, anchors)
    duration = tap["count"]/tap["rate"]
    clock_range = abs(tap["lastClock"]-tap["firstClock"])
    if abs(frames[0]-start)>1 or not 10 < duration < 85 or clock_range > .15:
        raise RuntimeError(f"Unexpected clocks {frames[0]-start:.3f}, {duration:.3f}, {clock_range:.3f}")
    rate = 30
    frame_count = round(duration*rate)
    final = folder / "onigiri-rehearsal.mp4"
    end = wall_time(first + duration, anchors)
    gaps = sorted((b - a) * 1000.0 for a, b in zip(frames, frames[1:]))
    max_gap = gaps[-1]
    head_gap_ms = max(0.0, (frames[0] - start) * 1000.0)
    tail_gap_ms = max(0.0, (end - frames[-1]) * 1000.0)
    if head_gap_ms > max_gap_ms:
        raise RuntimeError(f"Incomplete frame coverage: first frame trails audio start by "
                           f"{head_gap_ms:.1f}ms (limit {max_gap_ms:.1f}ms)")
    if max_gap > max_gap_ms:
        raise RuntimeError(f"Frozen frame gap {max_gap:.1f}ms exceeds {max_gap_ms:.1f}ms limit")
    if tail_gap_ms > max_end_gap_ms:
        raise RuntimeError(f"Incomplete frame coverage: last frame precedes audio end by "
                           f"{tail_gap_ms:.1f}ms (limit {max_end_gap_ms:.1f}ms)")
    stats = dict(seconds=round(duration,3), originalFrames=len(frames), encodedFrames=frame_count,
                 width=1440, height=810,
                 sourceFps=round(len(frames)/duration,2), sourceP95Ms=round(gaps[int(.95*len(gaps))],2),
                 maxGapMs=round(max_gap, 2), tailGapMs=round(tail_gap_ms, 2), clockDriftMs=round(clock_range*1000,2),
                 channels=1, rate=tap["rate"], peak=round(tap["peak"],5),
                 silentGaps=len(tap["gaps"]), audibleGaps=tap["missing"])
    print(json.dumps(stats), flush=True)
    proc = subprocess.Popen([ffmpeg, "-v", "error", "-n", "-f", "image2pipe", "-framerate", str(rate),
       "-vcodec", "mjpeg", "-i", "pipe:0", "-i", str(folder/"host.wav"),
       "-c:v","libx264","-threads","3","-preset","fast","-crf","17","-pix_fmt","yuv420p",
       "-c:a","aac","-b:a","160k","-movflags","+faststart","-shortest",str(final)],stdin=subprocess.PIPE)
    try:
        for i in range(frame_count):
            # Event timestamps preserve wall time when the capture drops a frame.
            n=max(0, bisect.bisect_right(frames,wall_time(first+(i+.5)/rate, anchors))-1)
            proc.stdin.write((folder/"frames"/f"{indices[n]:05}.jpg").read_bytes())
    finally:
        with suppress(OSError):
            proc.stdin.close()
        returncode = proc.wait()
    if returncode:
        raise RuntimeError("Failed to encode preview")
    subprocess.run([ffmpeg,"-v","error","-xerror","-i",str(final),"-map","0:v","-map","0:a","-f","null","-"],check=True)
    stats.update(sha256=sha256(final.read_bytes()).hexdigest(), synthetic=True)
    write_json_atomic(folder / "recording.json", stats, exclusive=True, indent=2)


def main():
    configure_utf8_streams()
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--dist", type=Path, default=ROOT / "artifacts/e2e-static")
    parser.add_argument("--encode-only", action="store_true")
    parser.add_argument("--record-only", action="store_true")
    parser.add_argument("--extra", action="store_true", help="Show the extended whole-line demo with devices locked")
    args=parser.parse_args()
    output=args.out.resolve()
    if not __debug__ or output.parent!=(ROOT/"artifacts").resolve() or args.record_only and args.encode_only:
        raise ValueError("Use a new child of artifacts, with normal Python checks enabled.")
    sys.path.insert(0,str(ROOT/"artifacts/capture-deps"))
    ffmpeg=shutil.which("ffmpeg")
    if not ffmpeg and not args.record_only:
        import imageio_ffmpeg
        ffmpeg=imageio_ffmpeg.get_ffmpeg_exe()
    if not args.encode_only:
        from playwright.sync_api import sync_playwright
        from rehearsal import Show

        output.mkdir(exist_ok=False)
        options=SimpleNamespace(suite="showcase-extra" if args.extra else "demo",
            studio=ROOT.parent/"langcore-live2d-studio",out=output,
            dist=args.dist.resolve(),normal=True,gpu="default",mic_wav=None,inference="cpu")
        with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
            show = Show(options, temp)
            done = False
            try:
                show.launch(pw,with_rig=True,voice=False)
                capture(show,output)
                done=True
            finally:
                try:
                    show.report(done)
                    if hasattr(show,"browser"):
                        show.browser.close()
                finally:
                    show.close()
    if not args.record_only:
        encode(output,ffmpeg)


if __name__ == "__main__":
    main()
