"""A10/A11. Hold a synthetic cover fetch and interrupt WebGL during one converted handoff."""
import argparse
from hashlib import sha256
from pathlib import Path
import tempfile
import time
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

from programme import PILOT_SHA, mic_sample
from rehearsal import ROOT, Show
from whole import ACTOR


OBSERVE = """() => {
  window.visualOrder = {config:[], starts:[]};
  addEventListener('message', e => {
    const m = e.data;
    if (e.source!==parent || !m) return;
    if (m.type==='AVATAR_STAGE_CONFIG') visualOrder.config.push({
      emotion:m.emotion, expression:m.expression, motion:m.motionPreset,
      frames:m.keyframes?.length||0, replacement:!!m.replaceGesture,
      trophy:!!m.props?.prop_trophy, camera:!!m.startCamera
    });
    if (m.type==='AVATAR_AUDIO_FRAME' && m.status==='started') visualOrder.starts.push({
      id:m.cueId, ms:m.timeMs, rejoin:!!m.rejoin, live:!!m.live, name:!!m.nameReading,
      face:'expression' in m || 'emotion' in m, acted:!!(m.props || m.motionPreset || m.keyframes)
    });
  },true);
}"""


def exercise(show):
    root = show.temp.resolve(strict=True)
    if (not __debug__ or show.args.suite != "voice" or urlsplit(show.url).hostname != "127.0.0.1"
            or root.parent != Path(tempfile.gettempdir()).resolve() or not root.name.startswith("mc-e2e-")
            or (root / "synthetic.only").read_text() != "isolated"):
        raise RuntimeError("Use the temporary synthetic voice fixture only")
    assert sha256(show.args.mic_wav.read_bytes()).hexdigest() in PILOT_SHA
    initial = show.api()
    assert initial["director"]["pack"]["activeVersion"] == "synthetic-1"
    assert not initial["records"] and not initial["round"]
    show.fake_mic()
    stage, rig = show.stage, show.rig()
    rig.evaluate(ACTOR)
    rig.evaluate(OBSERVE)
    rig.wait_for_function("wholeActor.draws>=3")

    def hold_line(kind):
        # Release the original bytes only after the operator config reaches
        # Studio. Never substitute an audio buffer or change a playback rate.
        pending = []
        stage.route(show.url + "/api/avatar/audio/**", lambda route: pending.append(route), times=1)
        show.present("B1", skipCover=kind == "name")
        until = time.monotonic() + 3
        while not pending and time.monotonic() < until:
            stage.wait_for_timeout(15)
        assert len(pending) == 1
        active = show.api()["director"]["active"]
        assert active["kind"] == kind and active["status"] == "sent"
        return pending[0]

    def parts():
        stage.evaluate("""() => {
          const frame = document.querySelector('#avatarIframe');
          window.visibleAfter = null;
          const reply = e => {
            if (e.source!==frame.contentWindow || e.data?.type!=='AVATAR_STAGE_READY') return;
            window.visibleAfter = e.data.visibleParts;
            removeEventListener('message',reply);
          };
          addEventListener('message',reply);
          frame.contentWindow.postMessage({type:'AVATAR_STAGE_PING'},new URL(frame.src).origin);
        }""")
        stage.wait_for_function("Array.isArray(window.visibleAfter)")
        return stage.evaluate("visibleAfter")

    def wave():
        show.control("set-expression", expression="wink", props=["prop_trophy"], motionPreset="greet_wave")

    show.note("Delayed cover, newer emotion, then one queued microphone request")
    request = hold_line("cover")
    show.control("set-emotion", emotion="excited")
    rig.wait_for_function("visualOrder.config.at(-1)?.emotion==='excited'", timeout=3000)
    assert show.control("takeover")["director"]["pendingLive"]
    request.continue_()
    show.wait_mc(lambda d: d["live"] == "on" and d["progress"]["completed"] == 1, 12, "cover to mic")
    rig.wait_for_function("wholeActor.cues[1]?.open>1", timeout=8000)
    cover = rig.evaluate("wholeActor.cues[0]")
    assert cover["starsMax"] > .5 and cover["fan"] > 0 and cover["ended"] == "ended"
    assert not rig.evaluate("visualOrder.starts[0].face")
    visible = parts()
    assert "prop_matsuri_fan" not in visible and "arm_L_cheer" not in visible and "arm_L" in visible
    assert not rig.evaluate("captureLog.length")
    before = show.get_log("media")
    assert before and set(before) == {"audio"}

    show.note("Lose the actual renderer, request a wave, restore after the gesture expired")
    rig.evaluate("""() => {
      const gl = document.querySelector('canvas').getContext('webgl2');
      window.ext = gl.getExtension('WEBGL_lose_context');
      if (!ext) throw Error('WebGL context loss is unavailable');
      ext.loseContext();
    }""")
    stage.wait_for_function("measurements.visuals.some(m=>m.status==='context-lost')")
    show.wait_mc(lambda d: not d["stage"]["rigReady"] and d["live"] == "on")
    at = rig.evaluate("visualOrder.config.length")
    wave()
    stage.wait_for_timeout(3000)
    assert rig.evaluate("visualOrder.config.length") == at
    rig.evaluate("ext.restoreContext()")
    show.wait_mc(lambda d: d["stage"]["rigReady"] and d["live"] == "on", 15, "restore without reconnect")
    rig.wait_for_function("wholeActor.cues[2]?.open>1", timeout=8000)
    restored = rig.evaluate("at=>visualOrder.config.slice(at)", at)
    assert restored and all(m["emotion"] == "excited" and not m.get("expression")
                            and not m.get("motion") and not m["frames"] and not m["replacement"]
                            and not m["trophy"] and not m["camera"] for m in restored), restored
    assert not {"prop_trophy", "prop_matsuri_fan"}.intersection(parts())
    assert show.get_log("media") == before
    show.control("return")
    show.wait_idle()
    show.clean_exit()

    show.note("An already running manual pose joins the next mouth clock once")
    # The synthetic pack has neutral covers. Change the emotion only after
    # dispatch so this is a visual-order test, not a missing-pack exercise.
    show.control("set-emotion", emotion="neutral")
    request = hold_line("cover")
    at = rig.evaluate("visualOrder.config.length")
    wave()
    rig.wait_for_function("n=>visualOrder.config.slice(n).some(m=>m.motion==='greet_wave' && m.trophy)",
                          arg=at, timeout=3000)
    request.continue_()
    rig.wait_for_function("wholeActor.cues[3]?.open>1")
    assert "prop_trophy" in parts()
    show.wait_mc(lambda d: not d["active"] and d["progress"]["completed"] == 1)
    assert rig.evaluate("n=>visualOrder.config.slice(n).filter(m=>m.motion==='greet_wave').length", at) == 1
    show.clean_exit()

    show.note("A fresh synthetic name has quiet hands and no previous emotion or guessed vowels")
    request = hold_line("name")
    show.control("set-emotion", emotion="excited")
    show.api("/admin/avatar/control", {"action":"set-expression", "expression":"wink",
                                      "props":["prop_trophy"], "motionPreset":"greet_wave"}, expected=400)
    request.continue_()
    show.wait_mc(lambda d: not d["active"] and d["progress"]["completed"] == 1)
    rig.wait_for_function("wholeActor.cues[4]?.ended==='ended'")
    name = rig.evaluate("wholeActor.cues[4]")
    assert name["focusFrames"] and name["open"] and not name["vowels"] and name["starsMax"] < .02
    assert not {"prop_trophy", "prop_matsuri_fan"}.intersection(parts())
    entries = rig.evaluate("visualOrder.starts")
    assert len(entries) == 5 and entries[4]["name"]
    assert [s["rejoin"] for s in entries] == [False, False, True, True, False]
    assert [s["live"] for s in entries] == [False, True, True, False, False]
    assert entries[1]["id"] == entries[2]["id"] and entries[2]["ms"] >= 3000 and entries[3]["ms"] == 0
    assert all(not s["face"] and not s["acted"] for s in entries[2:4])
    events = show.get_log()
    assert [e["event"] for e in events if e.get("event") and not e.get("retry")] == [
        "started", "ended", "live-started", "live-ended", "started", "ended", "started", "ended"]
    assert sum(e.get("type") == "live-start" for e in events) == 1
    assert not show.errors and not rig.evaluate("captureLog.length")
    assert not show.api()["records"]
    show.measurements["visualOrder"] = dict(synthetic=True, stars=cover["starsMax"], fanFrames=cover["fan"],
                                           resumedMs=entries[2]["ms"], protectedFrames=name["focusFrames"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT / "artifacts/visual-order-01")
    parser.add_argument("--dist", type=Path, default=ROOT / "artifacts/e2e-static")
    parser.add_argument("--studio", type=Path, default=ROOT.parent / "langcore-live2d-studio")
    parser.add_argument("--voice-python", type=Path, default=ROOT / "artifacts/mc-onnx/Scripts/python.exe")
    args = parser.parse_args()
    if (not __debug__ or any(p.drive.startswith("\\\\") for p in vars(args).values())
            or ROOT / "artifacts" not in args.out.absolute().parents or args.out.resolve() != args.out.absolute()
            or args.out.exists()):
        parser.error("Use Python checks, local paths and a new output under artifacts")
    args.mic_wav = mic_sample(ROOT, None)
    if not args.mic_wav:
        parser.error("A verified synthetic Cantonese WAV is required under artifacts/voice-pilot-v1/matched")
    args.suite, args.normal, args.gpu, args.inference = "voice", True, "default", "cpu"
    args.out.mkdir(exist_ok=False)
    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
        show = Show(args, temp)
        ok = False
        try:
            show.launch(pw, with_rig=True, voice=True)
            exercise(show)
            ok = True
        finally:
            try:
                show.report(ok)
            finally:
                try:
                    if hasattr(show, "browser"):
                        show.browser.close()
                finally:
                    show.close()


if __name__ == "__main__":
    main()
