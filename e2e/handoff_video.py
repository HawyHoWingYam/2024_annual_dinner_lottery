"""Film two synthetic takeovers on the actual stage with its offline LLVC service.

This recorder accepts no external audio or devices. The two synthetic speakers
are played into MediaStream destinations with the system microphone API replaced.
The only recorded audio is the stage's final MC mix.
"""

import argparse
import base64
import json
from hashlib import sha256
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
from urllib.parse import urlsplit

if __package__:
    from .demo import AUDIO, VOICES, select_role
else:
    from demo import AUDIO, VOICES, select_role

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server/scripts"))
try:
    import whole_handoff as data
finally:
    sys.path.pop(0)

FEMALE, MALE = VOICES
ROLE = {FEMALE: "女聲", MALE: "男聲"}
# Target, synthetic input, first card, spoken reply, last card.
RUN = (
    (FEMALE, MALE, ("C", "countdown"), "congrats", ("F", "claim_remind")),
    (MALE, FEMALE, ("A", "bonus_hype"), "countdown", ("H", "congrats")),
)

FIXTURE = r"""async clips => {
  const ctx = masterMonitor.context;
  if (ctx.state !== "running" || ctx.sampleRate !== 48000 || measurements.media.length)
    throw Error("The stage must be silent with no active capture");
  const clipsIn = await Promise.all(clips.map(raw =>
     ctx.decodeAudioData(Uint8Array.from(atob(raw), c=>c.charCodeAt(0)).buffer)));
  const tracks = [];
  let input, playing = false, next = 0, completed = 0;
  // Only the sound check and the two deliberate handovers request audio.
  // Neither the test source nor the dry microphone has a speaker path.
  navigator.mediaDevices.getUserMedia = async opts => {
    if (!opts.audio || opts.video !== false || tracks.length >= 3 ||
        tracks.some(t=>t.readyState !== 'ended') || playing)
      throw Error("Unexpected device request");
    const bus = ctx.createMediaStreamDestination();
    input = ctx.createBufferSource();
    input.connect(bus);
    window.testTracks = bus.stream.getTracks();
    tracks.push(...testTracks);
    measurements.media.push("audio");
    return bus.stream;
  };
  window.syntheticHandoff = {
    speak(i) {
      if (i !== next || playing || tracks.length !== i+2 || tracks.at(-1).readyState !== 'live')
        throw Error('The selected converted input is not ready');
      playing = true;
      input.buffer = clipsIn[next++];
      input.onended = () => { playing = false; completed++; input.disconnect(); };
      input.start();
      return {ms:Date.now(), seconds:input.buffer.duration};
    },
    state() {
      return {completed, count:tracks.length, live:tracks.filter(t=>t.readyState==="live").length};
    }
  };
  const tag = document.createElement("aside");
  tag.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);top:10px;z-index:99999;" +
    "display:flex;align-items:center;gap:16px;height:42px;padding:0 24px 0 7px;pointer-events:none;" +
    "font:700 19px/1 'Microsoft JhengHei',sans-serif;letter-spacing:.6px;white-space:nowrap;" +
    "border-radius:30px;background:#153e35;color:#fff9ee;box-shadow:0 2px 5px #233c3426";
  const label=document.createElement("b"), caption=document.createElement("span");
  label.style.cssText="border-radius:18px;line-height:30px;padding:0 14px;font-size:17px;color:#193c31";
  tag.append(label,caption);
  document.body.append(tag);
  window.handoffTag=([title,line,accent])=>{
    label.textContent=title;
    label.style.background=accent ? "#ffd689" : "#e1efe1";
    caption.textContent=line;
    const r=tag.getBoundingClientRect();
    if(r.left<230 || r.right>1210 || r.bottom>61)throw Error("Recording label left the reserved header");
    return Date.now();
  };
}"""


def demonstrate(show):
    from dress import check_output, check_routes, read_audio

    page = show.stage
    results = show.measurements["handoffs"]
    show.fake_mic()
    assert page.evaluate("syntheticHandoff.state()") == {"completed": 0, "count": 1, "live": 0}
    for i, (target, source, first, reply, last) in enumerate(RUN):
        actor = ROLE[target] + "飯糰"
        show.note("Synthetic host and return", role=target, reply=reply)
        if i:
            select_role(show, (target, "lively", "excited"))
            page.bring_to_front()
        captions = []
        def label(title, line, active=False):
            stamp = page.evaluate("handoffTag", [title, line, active])
            captions.append(dict(ms=stamp, title=title, line=line))

        marker = len(show.get_log())
        page.evaluate("window.soak('arm')")
        label("AI 預製", actor + "　·　" + ("倒數開獎" if i == 0 else "特別加碼"))
        page.wait_for_timeout(450)
        show.spin("Shift+" + first[0], show.admin)
        show.wait_playing("insert")
        page.wait_for_timeout(720)
        show.spin("Shift+M", show.admin)
        waiting = show.wait_mc(lambda d: d["pendingLive"], 2, "handoff queued during speech")
        assert waiting["active"]["status"] == "playing" and waiting["live"] == "off"
        label("Shift + M", actor + "　·　讀完呢句就接咪", True)
        show.wait_mc(lambda d: d["live"] == "on" and d["stage"]["liveReady"]
                     and "LLVC" in d["stage"]["engine"], 18, "converted input")
        assert page.evaluate("syntheticHandoff.state().live") == 1
        label("LLVC 即時變聲", "合成" + ROLE[source] + "試咪　→　" + actor, True)
        page.wait_for_timeout(320)
        spoken = page.evaluate("i=>syntheticHandoff.speak(i)", i)
        page.wait_for_function("i=>syntheticHandoff.state().completed===i+1", arg=i, timeout=16000)
        page.wait_for_timeout(450)
        assert show.api()["director"]["live"] == "on"
        show.spin("Shift+B", show.admin)
        show.wait_idle()
        assert page.evaluate("syntheticHandoff.state()") == {"completed": i+1, "count": i+2, "live": 0}
        label("Shift + B", "交還畀" + actor)
        page.wait_for_timeout(900)
        label("AI 預製", actor + "　·　" + ("邀請合照" if i == 0 else "恭喜得獎同事"))
        show.spin("Shift+" + last[0], show.admin)
        show.wait_playing("insert")
        state = show.wait_idle(17)
        assert not state["failed"] and not state["queued"] and not state["pendingLive"]
        page.wait_for_timeout(620)
        expected = ["clip", "live", "clip"]
        events = show.get_log()[marker:]
        check_output(events, show.get_log("levels"), expected, target)
        route = check_routes(read_audio(page, expected), expected)
        results["segments"].append(dict(voice=target, inputVoice=source, syntheticScene=reply, captions=captions,
                                        inputSha256=data.PINS[source, reply], graph=route, **spoken))
        assert route["peak"] == 1 and route["workerSamples"] > 0 and not route.get("review"), route.get("review")
    assert show.get_log("media") == ["audio"] * 3 and not show.get_log("media", show.admin)
    assert not show.rig().evaluate("captureLog.length") and not show.api()["records"]
    assert not show.errors, show.errors[:3]


def capture(show, output):
    from dress import PROBE
    from showcase import record_projection
    from whole import library, selection, version

    initial = show.api()
    assert not initial["records"] and show.args.suite == "whole-extra"
    assert initial["director"]["rehearsal"] == dict(demoVoices=True, demoWhole=True, demoExtra=True,
                                                    demoBackup=True, enableDevices=True)
    comparison, chosen = selection(True)
    library(show, comparison, chosen)
    _, clips, source_hash = data.sources()
    raw, expected = [], []
    for target, source, first, reply, last in RUN:
        raw.append(base64.b64encode(clips[source, reply]).decode("ascii"))
        expected.extend(chosen[target, "lively", "excited", "soundboard_" + item[1]] for item in (first, last))

    page = show.stage
    show.change_mode("manual")
    select_role(show, (FEMALE, "lively", "excited"))
    page.evaluate(PROBE)
    page.evaluate(FIXTURE, raw)
    page.evaluate("handoffTag", ["合成試咪", "AI 預製　→　即時變聲　→　交回飯糰", False])
    plays = []
    page.on("response", lambda r: plays.append(r) if urlsplit(r.url).path.startswith(AUDIO) else None)
    show.measurements["handoffs"] = dict(synthetic=True, sourceSha256=source_hash, version=version(show),
                                          sha256=expected, segments=[])
    record_projection(show, output, demonstrate)
    assert len(plays) == len(expected) == 4 and len(set(expected)) == 4
    for response, sha in zip(plays, expected):
        assert response.status == 200 and sha256(response.body()).hexdigest() == sha
        assert urlsplit(response.url).path == AUDIO+"packs/roles-"+version(show)+"/audio/"+sha+".wav"
    assert len(show.measurements["handoffs"]["segments"]) == 2


def verify_recording(output):
    metadata = output / "recording.json"
    mp4 = output / "onigiri-rehearsal.mp4"
    try:
        for path in (metadata, mp4):
            if not path.is_file() or not path.stat().st_size:
                raise RuntimeError(f"Missing or empty {path.name}")
        data = json.loads(metadata.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or data.get("synthetic") is not True:
            raise RuntimeError("Expected a synthetic recording")
        frames, seconds = data.get("encodedFrames"), data.get("seconds")
        if type(frames) is not int or frames <= 0:
            raise RuntimeError("Invalid encodedFrames")
        if type(seconds) not in (int, float) or not 0 < seconds < float("inf"):
            raise RuntimeError("Invalid recording duration")
        if data.get("sha256") != sha256(mp4.read_bytes()).hexdigest():
            raise RuntimeError("Recording SHA-256 mismatch")
        return data
    except (OSError, ValueError) as err:
        raise RuntimeError("Cannot read recording") from err


def write_summary_atomic(output, summary):
    temp = output / "summary.json.tmp"
    temp.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    temp.replace(output / "summary.json")


def finalize_handoff(output, ffmpeg, encode_fn=None):
    summary = json.loads((output / "summary.json").read_text(encoding="utf-8"))
    handoffs = summary.setdefault("metrics", {}).setdefault("handoffs", {})
    try:
        if (summary.get("success") is not False or handoffs.get("captureSuccess") is not True
                or handoffs.get("encodeSuccess") is not False):
            raise RuntimeError("Expected a completed capture awaiting encoding")
        if encode_fn is None:
            from showcase import encode as encode_fn
        encode_fn(output, ffmpeg)
        recording = verify_recording(output)
        handoffs.update(encodeSuccess=True, recordingSha256=recording["sha256"],
                        encodedFrames=recording["encodedFrames"])
        summary["success"] = True
        write_summary_atomic(output, summary)
        return recording
    except Exception as err:
        summary["success"] = False
        handoffs["encodeSuccess"] = False
        summary.setdefault("errors", []).append(repr(err)[:1200])
        write_summary_atomic(output, summary)
        raise


def main():
    from playwright.sync_api import sync_playwright
    from rehearsal import Show

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--dist", type=Path, default=ROOT / "artifacts/e2e-static")
    parser.add_argument("--voice-python", type=Path, default=ROOT / "artifacts/mc-onnx/Scripts/python.exe")
    args = parser.parse_args()
    output = args.out.resolve()
    if not __debug__ or output.parent != (ROOT / "artifacts").resolve():
        raise ValueError("Use a new child of artifacts and normal Python checks.")
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        sys.path.insert(0, str(ROOT / "artifacts/capture-deps"))
        import imageio_ffmpeg
        ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    options = SimpleNamespace(suite="whole-extra", studio=ROOT.parent/"langcore-live2d-studio", out=output,
                              dist=args.dist.resolve(strict=True), normal=True, gpu="default", mic_wav=None,
                              inference="cpu", voice_python=args.voice_python.resolve(strict=True))
    output.mkdir(exist_ok=False)
    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
        show = Show(options, temp)
        capture_ok = False
        try:
            show.launch(pw, with_rig=True, voice=True)
            capture(show, output)
            show.measurements["handoffs"].update(captureSuccess=True, encodeSuccess=False)
            capture_ok = True
        finally:
            try:
                show.report(False)
            finally:
                try:
                    if hasattr(show, "browser"):
                        show.browser.close()
                finally:
                    show.close()
    if capture_ok:
        finalize_handoff(output, ffmpeg)


if __name__ == "__main__":
    main()
