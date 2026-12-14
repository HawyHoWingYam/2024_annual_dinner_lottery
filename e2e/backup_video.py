"""Start the rehearsal-only 3B launcher and operate the real Admin video deck from an empty session."""
import argparse
from hashlib import sha256
from pathlib import Path
import re
import tempfile
from types import SimpleNamespace

from playwright.sync_api import sync_playwright

from rehearsal import ROOT, Show, start

CLIP = "3B-practice.webm"


class VideoRehearsal(Show):
    def service(self, which, enabled):
        if not enabled:
            return super().service(which, False)
        assert which == "show" and self.temp.parent.resolve() == Path(tempfile.gettempdir()).resolve()
        assert self.temp.name.startswith("mc-e2e-") and not list(self.temp.iterdir())
        args = ["node","server/scripts/startShow.cjs","--rehearsal","--demo-voices","--demo-backup",
                "--no-studio","--no-voice","--demo-video","--rehearsal-dir",str(self.temp),
                "--dist-dir",str(self.args.dist),"--lottery-port",str(self.port)]
        self.show = start(args, ROOT, self.out/"launcher.log", ready='"event":"ready"')


# Read samples only from the actual playing video element. The browser output
# is muted outside the page. No virtual or physical microphone is requested.
PROBE = """
async () => {
  const v=document.querySelector('#stageVideo'), ctx=new AudioContext({sampleRate:48000});
  await ctx.resume();
  const log=window.card={plays:0,finished:0,times:[],peaks:[0,0,0],maxIdle:0,volume:[],errors:[]};
  const src=ctx.createMediaElementSource(v), node=ctx.createAnalyser();
  node.fftSize=2048;
  const data=new Float32Array(node.fftSize);
  src.connect(node).connect(ctx.destination);
  v.addEventListener('playing',()=>log.plays++);
  v.addEventListener('ended',()=>log.finished++);
  v.addEventListener('error',()=>log.errors.push(v.error?.message));
  function frame(now, info) {
    if(!log.finished){
      log.times.push(info.mediaTime);
      const i=[1,3,5].findIndex(beat=>Math.abs(beat-info.mediaTime)<.35);
      node.getFloatTimeDomainData(data);
      const peak=data.reduce((a,b)=>Math.max(a, Math.abs(b)),0);
      if(i>=0)log.peaks[i]=Math.max(log.peaks[i],peak);
      else if([.6,2.65,4.65].some(at=>Math.abs(info.mediaTime-at)<.095))log.maxIdle=Math.max(log.maxIdle,peak);
      if(!v.paused) log.volume.push(v.muted ? 0 : v.volume);
    }
    v.requestVideoFrameCallback(frame);
  }
  v.requestVideoFrameCallback(frame);
  return ctx.state;
}
"""


def exercise(show):
    stage, admin = show.stage, show.admin
    state = show.api()
    assert state["director"]["rehearsal"] == dict(demoVoices=True, demoBackup=True, demoVideo=True, enableDevices=False)
    assert [v["filename"] for v in state["videos"]["items"]] == [CLIP] and not state["videos"]["active"]["active"]
    data = (show.temp/"data/videos"/CLIP).read_bytes()
    assert data == (ROOT/"server/testing/fixtures"/CLIP).read_bytes()
    preview = show.page("preview","/?preview=1",960,540)
    assert stage.evaluate(PROBE) == "running"
    show.spin("Shift+8", admin)
    show.wait_mc(lambda d:d["mode"]=="video")
    stage.wait_for_timeout(650)
    assert not show.api()["videos"]["active"]["active"] and stage.evaluate("card.plays") == 0
    assert not stage.evaluate("document.querySelector('#stageVideo').currentSrc")
    show.note("3B waits for operator, no microphone, camera, automatic cue or autoplay")

    def button(mode):
        return admin.locator(f'#videos-table-body [data-cmd="load-play"][data-mode="{mode}"][data-filename="{CLIP}"]')

    def play(mode):
        btn = button(mode)
        btn.scroll_into_view_if_needed()
        btn.click()
        show.wait_video()
        stage.wait_for_function("m=>document.querySelector('#videoStage.is-'+m)", arg=mode)
        preview.wait_for_function("""() => {
            const v=document.querySelector('#stageVideo');
            return v.readyState>=2 && v.muted && !v.paused && v.currentTime>0;
        }""")
        show.shot("3b-"+mode)

    play("fullscreen")
    stage.wait_for_function("card.finished === 1", timeout=11000)
    show.until(lambda s:not s["videos"]["active"]["active"],what="auto hide")
    metrics = stage.evaluate("card")
    show.measurements["fullscreen"] = metrics
    assert metrics["plays"] == metrics["finished"] == 1 and not metrics["errors"]
    assert len(metrics["times"]) >= 100 and metrics["times"][-1] >= 5.8
    assert min(metrics["peaks"]) > .01 and metrics["maxIdle"] < .003 and min(metrics["volume"]) > 0
    assert show.api()["director"]["mode"] == "video"
    show.note("Three audible markers on the primary only, manual 3B selection preserved after end",
              peaks=metrics["peaks"], frames=len(metrics["times"]))

    play("corner")
    deck = admin.locator("#video-transport-deck")
    deck.locator('[data-cmd="toggle"]').click()
    show.wait_video(False)
    paused = stage.locator("#stageVideo").evaluate("el=>el.currentTime")
    stage.wait_for_timeout(350)
    assert abs(stage.locator("#stageVideo").evaluate("el=>el.currentTime")-paused) < .06
    deck.locator('[data-cmd="toggle"]').click()
    show.wait_video()
    stage.wait_for_function("t=>document.querySelector('#stageVideo').currentTime>t+.15", arg=paused)
    deck.locator('[data-cmd="stop"]').click()
    show.until(lambda s:not s["videos"]["active"]["active"],what="corner stopped")
    stage.wait_for_function("document.querySelector('#stageVideo').paused")
    stage.wait_for_timeout(760)
    state = show.api()
    assert stage.evaluate("card.finished") == 1 and not stage.evaluate("card.errors")
    assert not state["videos"]["active"]["active"] and state["director"]["mode"] == "video"
    assert state["director"]["live"] == "off" and not state["records"] and not state["round"]
    for p in (admin,stage,preview):
        assert p.evaluate("measurements.media") == []
    assert not show.errors
    show.measurements["practice"] = dict(sha256=sha256(data).hexdigest(), automatic=False, mutedPreview=True,
                                          corner=["play","pause","resume","stop"], live="off")
    show.note("Corner, pause, resume, explicit stop, no restart and no draw")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--dist", required=True, type=Path)
    args = parser.parse_args()
    out, dist = args.out.absolute(), args.dist.resolve(strict=True)
    if (not __debug__ or out.exists() or out.resolve() != out or out.parent != ROOT/"artifacts"
            or not re.fullmatch("practice-video-[a-zA-Z0-9_-]+",out.name) or dist.parent != ROOT/"artifacts"):
        parser.error("Use new artifacts/practice-video-<run> and an isolated front-end build")
    options = SimpleNamespace(out=out,dist=dist,suite="practice",gpu="auto",mic_wav=None,normal=True)
    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as session, sync_playwright() as pw:
        show = VideoRehearsal(options,session)
        success = False
        try:
            show.launch(pw,with_rig=False,voice=False)
            exercise(show)
            success = True
            show.note("ok")
        finally:
            try:
                show.report(success)
                if hasattr(show,"browser"):
                    show.browser.close()
            finally:
                show.close()


if __name__ == "__main__":
    main()
