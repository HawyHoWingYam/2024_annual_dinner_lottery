"""Record the real, silent projection for the optional five-seat A10 panel."""
import argparse
import base64
import bisect
import json
import math
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
from types import SimpleNamespace

from playwright.sync_api import sync_playwright
from rehearsal import ROOT, Show

SLOTS = {"single": (1, "reveal-single-side"), "ten": (10, "corner-right"), "next": (2, "corner-right")}
GESTURES = {"listening": ("listening", "focused", []), "look": ("introduce", "happy", []),
            "congrats": ("congrats_bow", "happy", ["prop_trophy"])}
RATE = 30
SECONDS = 4
WATCH = """() => {
    window.poseLog = [];
    addEventListener('message', e => {
        const msg=e.data;
        if (e.source !== parent || msg?.type !== 'AVATAR_STAGE_CONFIG' || !msg.motionPreset) return;
        poseLog.push({at:(performance.timeOrigin+performance.now())/1000, motion:msg.motionPreset,
            keys:msg.keyframes.length, duration:msg.durationMs});
    });
}"""


def record(show, session, folder, layout, name):
    stage, rig = show.stage, show.rig()
    n, slot = SLOTS[layout]
    preset, expression, props = GESTURES[name]
    show.note("Silent stage action", layout=layout, motion=preset)
    stage.wait_for_function("""([n,slot]) => {
      const el=document.querySelector('#avatarStageSlot');
      return document.querySelectorAll('#awardGrid .winner-name').length===n &&
        el?.dataset.slot===slot && !el.classList.contains('is-hidden');
    }""", arg=[n, slot])
    show.control("set-expression", expression="default", props=[])
    stage.wait_for_timeout(860)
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
        show.control("set-expression", motionPreset=preset, expression=expression, props=props)
        rig.wait_for_function("n=>poseLog.length>n", arg=num, timeout=2800)
        stage.wait_for_timeout(SECONDS * 1000)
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
    timing = {"event":events[0], "layout":layout, "sizes":sorted(sizes), "timestamps":stamps}
    (folder/"timing.json").write_text(json.dumps(timing), encoding="utf-8")


def capture(show, output):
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
            record(show, session, output/f"{layout}-{motion}", layout, motion)
    show.clean_exit()
    assert not show.api()["records"]


def encode(output, ffmpeg):
    folder = output / "clips"
    folder.mkdir()
    stats = {}
    for layout in SLOTS:
        for key, (preset, _, _) in GESTURES.items():
            ident = layout + "-" + key
            source = output / ident
            data = json.loads((source/"timing.json").read_text(encoding="utf-8"))
            assert data["event"]["motion"] == preset and data["layout"] == layout and data["sizes"] == [[1440,810]]
            start = data["event"]["at"] - .45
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
            print(ident, stats[ident], flush=True)
    (output/"capture.json").write_text(json.dumps(stats, indent=2)+"\n", encoding="utf-8")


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
