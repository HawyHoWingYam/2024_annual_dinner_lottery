"""Record the real, silent projection for the optional five-seat A10 panel."""
import argparse
import base64
import bisect
import math
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import uuid

from playwright.sync_api import sync_playwright
from rehearsal import ROOT, Show

sys.path.insert(0, str(ROOT/"scripts"))
import pose_panel as panel

SLOTS = panel.SLOTS
GESTURES = panel.BUTTONS
CONTROL = '#aimc-director-body button[data-action="avatar-cmd"][data-cmd="set-expression"]'
LABELS = {"listening": "聆聽", "look": "引導名單", "congrats": "祝賀收勢"}
RATE = 30
SECONDS = 4
WATCH = """() => {
    window.poseLog = [];
    addEventListener('message', e => {
        const msg=e.data;
        if (e.source !== parent || msg?.type !== 'AVATAR_STAGE_CONFIG' || !msg.motionPreset) return;
        poseLog.push({at:(performance.timeOrigin+performance.now())/1000, motion:msg.motionPreset,
            seq:msg.seq, mode:msg.mode, expression:msg.expression,
            parts:Object.keys(msg.props || {}).filter(id=>msg.props[id]).sort(),
            keys:msg.keyframes.length, duration:msg.durationMs});
    });
}"""

# Query the actual rig after it paints. A control packet by itself cannot prove
# that a trophy, alternate arm or headband left over from a prior cue is gone.
VISIBLE = """origin => new Promise((resolve,reject)=>{
  const frame=document.querySelector('#avatarIframe').contentWindow;
  const timer=setTimeout(()=>reject(Error('Missing Studio part report')),2200);
  function receive(e){
    const m=e.data;
    if(e.source!==frame || e.origin!==origin || m?.type!=='AVATAR_STAGE_READY' ||
       m.protocol!==2 || m.role!=='stage_primary' || m.characterId!=='onigiri_mc' || !m.externalAudio)return;
    clearTimeout(timer);
    removeEventListener('message',receive);
    resolve(m.visibleParts.filter(id=>/^(arm_|prop_|headdress_)/.test(id)).sort());
  }
  addEventListener('message',receive);
  frame.postMessage({type:'AVATAR_STAGE_PING'},origin);
})"""


def press(show, button):
    with show.admin.expect_response(lambda reply: reply.request.method == "POST" and
                                    reply.url == show.url + "/api/admin/avatar/control") as result:
        button.click()
    reply = result.value
    assert reply.ok and reply.json()["ok"], "The stage did not accept the manual control"
    return reply.request.post_data_json


def record(show, session, folder, layout, name, run):
    stage, rig = show.stage, show.rig()
    n, slot = SLOTS[layout]
    preset, expression = GESTURES[name]
    show.note("Silent stage action", layout=layout, motion=preset)
    stage.wait_for_function("""([n,slot]) => {
      const el=document.querySelector('#avatarStageSlot');
      return document.querySelectorAll('#awardGrid .winner-name').length===n &&
        el?.dataset.slot===slot && !el.classList.contains('is-hidden');
    }""", arg=[n, slot])
    # Start every take in the same ordinary microphone pose. Use the visible
    # controls for the reset and the recorded gesture, never an API-only pose.
    reset = show.admin.locator(CONTROL).filter(has_text="清空道具")
    assert press(show, reset) == dict(action="set-expression", expression="default",
                                      props=["arm_R","arm_L","headdress_top_hat"])
    button = show.admin.locator(CONTROL + f'[data-motion="{preset}"]').filter(has_text=LABELS[name])
    button.click(trial=True)
    stage.bring_to_front()
    stage.wait_for_timeout(860)
    studio = f"http://127.0.0.1:{show.studio_port}"
    assert stage.evaluate(VISIBLE, studio) == panel.BASE_PARTS
    num = rig.evaluate("poseLog.length")
    stamps, sizes = [], set()
    folder.mkdir()
    def receive(evt):
        session.send("Page.screencastFrameAck", {"sessionId": evt["sessionId"]})
        data = base64.b64decode(evt["data"])
        sizes.add(struct.unpack_from(">HH", data, data.index(b"\xff\xc0")+5)[::-1])
        (folder/f"{len(stamps):05}.jpg").write_bytes(data)
        stamps.append(evt["metadata"]["timestamp"])
    session.on("Page.screencastFrame", receive)
    session.send("Page.startScreencast", {"format":"jpeg", "quality":88, "everyNthFrame":1})
    try:
        stage.wait_for_timeout(680)
        command = press(show, button)
        assert command == dict(action="set-expression", motionPreset=preset, expression=expression, props=[])
        event = rig.wait_for_function("n=>poseLog[n]", arg=num, timeout=2800).json_value()
        stage.wait_for_function("""seq=>measurements.visuals.some(v=>v.status==='configured' &&
          v.mode==='manual' && v.seq===seq)""", arg=event["seq"], timeout=2800)
        stage.wait_for_timeout(450)
        visible = stage.evaluate(VISIBLE, studio)
        stage.wait_for_timeout(SECONDS * 1000 - 450)
    finally:
        session.send("Page.stopScreencast")
        session.remove_listener("Page.screencastFrame", receive)
    events = rig.evaluate("n=>poseLog.slice(n)", num)
    assert len(events)==1 and events[0]["motion"]==preset and events[0]["keys"]>=3, events
    if layout == "next":
        assert show.api()["awards"]["active"]["page"] == 1
    assert stage.locator("#awardGrid .winner-name").count() == n
    assert sizes == {(1440,810)} and not show.get_log("levels", stage) and not show.get_log("media", stage)
    assert not rig.evaluate("captureLog.length")
    evidence = dict(event=events[0], layout=layout, slot=slot, people=n, request=command,
                    button=preset, visible=visible)
    panel.check_control(layout, name, evidence)
    panel.write_new(folder/"timing.json", dict(format=panel.CONTROLS, run=run, capture=evidence,
                                               sizes=sorted(sizes), timestamps=stamps))


def capture(show, output):
    assert show.args.suite == "stage" and (show.temp/"synthetic.only").read_text(encoding="utf-8") == "isolated"
    run = uuid.uuid4().hex
    initial = show.api()
    assert not initial["records"] and not initial["director"]["active"] and show.args.suite=="stage"
    show.change_mode("manual")
    show.stage.bring_to_front()
    session = show.ctx.new_cdp_session(show.stage)
    win = session.send("Browser.getWindowForTarget")
    assert show.stage.viewport_size == {"width":1440, "height":810}
    session.send("Browser.setContentsSize", {"windowId":win["windowId"], **show.stage.viewport_size})
    show.rig().evaluate(WATCH)
    for layout in SLOTS:
        if layout == "next":
            revision = show.api()["director"]["progress"]["revision"]
            show.api("/admin/awards/navigate", {"action":"next", "displayOnly":True,
                     "expectedAwardRevision":revision})
            show.stage.wait_for_timeout(1200)
        else:
            show.awards_still("A1" if layout=="ten" else "B1", SLOTS[layout][0])
        for motion in GESTURES:
            record(show, session, output/f"{layout}-{motion}", layout, motion, run)
    show.clean_exit()
    assert not show.api()["records"]


def encode(output, ffmpeg):
    # Validate the entire capture before creating an output folder. The
    # previous API-only recordings have no verified button/part evidence.
    takes = {}
    for layout, key in panel.SCENES:
        ident = layout + "-" + key
        data = panel.read_json(output/ident/"timing.json")
        if data.get("format") != panel.CONTROLS or not panel.hex_id(data.get("run")):
            raise ValueError("Record all nine clips again with the current manual admin buttons")
        panel.check_control(layout, key, data["capture"])
        assert data["capture"]["layout"] == layout and data["sizes"] == [[1440,810]]
        takes[ident] = data
    runs = {data["run"] for data in takes.values()}
    if len(runs) != 1:
        raise ValueError("Do not mix recordings from different rehearsals")
    manifest = dict(format=panel.CONTROLS, run=runs.pop(), synthetic=True, clips={})
    folder = output / "clips"
    folder.mkdir()
    stats = {}
    for layout in SLOTS:
        for key in GESTURES:
            ident = layout + "-" + key
            source = output / ident
            data = takes[ident]
            start = data["capture"]["event"]["at"] - .45
            stamps, idx = zip(*sorted((t, i) for i, t in enumerate(data["timestamps"])))
            assert stamps[0] <= start and stamps[-1] >= start + SECONDS
            gaps = sorted((b-a)*1000 for a, b in zip(stamps, stamps[1:]) if b>start and a<start+SECONDS)
            p95 = gaps[math.ceil(len(gaps)*.95)-1]
            stats[ident] = dict(p95=round(p95,2), worst=round(max(gaps),2), frames=len(gaps))
            if p95 > 60 or max(gaps)>150:
                raise RuntimeError(f"Check screencast timing {ident} {stats[ident]}")
            clip = folder / f"{ident}.mp4"
            proc = subprocess.Popen([ffmpeg, "-n", "-v", "error", "-f", "image2pipe", "-framerate", str(RATE),
                 "-i", "-", "-an", "-c:v", "libx264", "-threads", "3", "-preset", "fast", "-crf", "18",
                 "-pix_fmt", "yuv420p", "-map_metadata", "-1", "-movflags", "+faststart", str(clip)],
                 stdin=subprocess.PIPE)
            try:
                for f in range(SECONDS*RATE):
                    n = bisect.bisect_right(stamps, start + f/RATE) - 1
                    proc.stdin.write((source/f"{idx[n]:05}.jpg").read_bytes())
            finally:
                proc.stdin.close()
                code = proc.wait()
            if code:
                raise RuntimeError("FFmpeg could not encode the stage")
            subprocess.run([ffmpeg, "-v", "error", "-xerror", "-i", str(clip), "-map", "0:v", "-f", "null", "-"],
                           check=True)
            manifest["clips"][ident] = dict(data["capture"], sha256=panel.digest(clip.read_bytes()))
            print(ident, stats[ident], flush=True)
    panel.capture_source(panel.sources(folder, False)[0], manifest)
    panel.write_new(folder/panel.CAPTURE_FILE, manifest)
    panel.write_new(output/"capture.json", stats)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--dist", type=Path, required=True)
    parser.add_argument("--studio", type=Path, default=ROOT.parent/"langcore-live2d-studio")
    parser.add_argument("--encode-only", action="store_true")
    args = parser.parse_args()
    output = args.out.resolve()
    if not __debug__ or output.parent != (ROOT/"artifacts").resolve():
        raise ValueError("Use a child of artifacts, with normal Python checks enabled.")
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        sys.path.insert(0, str(ROOT/"artifacts/capture-deps"))
        import imageio_ffmpeg
        ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    if not args.encode_only:
        output.mkdir(exist_ok=False)
        options = SimpleNamespace(suite="stage", studio=args.studio.resolve(), out=output, dist=args.dist.resolve(),
                                  normal=True, gpu="default", mic_wav=None, inference="cpu")
        with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
            show, done = Show(options, temp), False
            try:
                show.launch(pw, with_rig=True, voice=False)
                capture(show, output)
                done = True
            finally:
                try:
                    show.report(done)
                    if hasattr(show,"browser"):
                        show.browser.close()
                finally:
                    show.close()
    encode(output, ffmpeg)


if __name__ == "__main__":
    main()
