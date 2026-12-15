"""Two real consoles and an isolated projection, using a public WAV and CPU LLVC only."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import tempfile
from urllib.parse import urlsplit
from urllib.request import urlopen

from playwright.sync_api import sync_playwright

from continuity import CONTROL, posted
from dress import PROBE, check_routes, read_audio
from programme import PILOT_SHA, mic_sample
from rehearsal import ROOT, Show


FEMALE, MALE = "female_lively", "male_host"
APPLY = "set-live-trim"
BUTTON = 'button[data-direct="set-live-trim"]'

# Observe the constructor arguments without changing the processor, audio graph
# or samples. Measure only the existing downstream analyser, never the raw mic.
OBSERVE = """() => {
  if (window.trimLog || !window.masterMonitor) throw Error("Expected the unlocked projection");
  const log = window.trimLog = [];
  window.AudioWorkletNode = new Proxy(AudioWorkletNode, {
    construct(target, args, receiver) {
      const node = Reflect.construct(target, args, receiver);
      if (args[1] === 'onigiri-converter') {
        const {trimDb, sessionId, blockSize} = args[2].processorOptions;
        log.push({trimDb,sessionId,blockSize,rate:node.context.sampleRate,
                  samples:0,peak:0,first:null,last:null});
      }
      return node;
    }
  });
  const bins = new Float32Array(masterMonitor.fftSize);
  window.trimAudible = index => {
    const row = log[index];
    if (!row || masterMonitor.context.state !== "running") return false;
    const t = masterMonitor.context.currentTime;
    if (row.last === t) return false;
    masterMonitor.getFloatTimeDomainData(bins);
    let square = 0, peak = 0;
    for (const y of bins) { square += y*y; peak = Math.max(peak,Math.abs(y)); }
    if (Math.sqrt(square / bins.length) > .002) {
      row.first ??= t;
      row.last = t;
      row.samples++;
      row.peak = Math.max(row.peak, peak);
    }
    return row.samples >= 8 && row.last-row.first >= .15;
  };
}"""


def values(stage):
    return {voice: stage["voiceTrim"].get(voice, 0) for voice in (FEMALE, MALE)}


def inspect_backend(show):
    embed_url = show.stage.evaluate("() => document.querySelector('#avatarIframe')?.src || ''")
    gl_info = show.rig().evaluate("""() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      if (!gl) return { renderer: null, vendor: null };
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return {
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)
      };
    }""")
    voice_health = None
    try:
        with urlopen(f"http://127.0.0.1:{show.vc_port}/health", timeout=4) as resp:
            data = json.load(resp)
        voice_health = {
            "engine": data.get("engine"),
            "provider": data.get("provider", "CPUExecutionProvider"),
            "protocol": data.get("protocol"),
            "blockSize": data.get("blockSize"),
            "blockMs": data.get("blockMs"),
            "sampleRate": data.get("sampleRate"),
            "reference": data.get("reference"),
            "referenceGraphSha256": data.get("referenceGraphSha256"),
        }
    except Exception:
        voice_health = None
    stage_state = show.api()["director"]["stage"]
    return {
        "requestedGpu": show.args.gpu,
        "requestedInference": show.args.inference,
        "embedUrl": embed_url,
        "cpuOverrideInUrl": "inference=cpu" in embed_url,
        "webglRenderer": gl_info.get("renderer"),
        "webglVendor": gl_info.get("vendor"),
        "delegates": stage_state.get("delegates") if isinstance(stage_state.get("delegates"), dict) else None,
        "voice": voice_health,
    }


def exercise(show):
    root = show.temp.resolve(strict=True)
    if (not __debug__ or show.args.suite != "voice" or urlsplit(show.url).hostname != "127.0.0.1"
            or root.parent != Path(tempfile.gettempdir()).resolve() or not root.name.startswith("mc-e2e-")
            or (root / "synthetic.only").read_text() != "isolated"):
        raise RuntimeError("Use the temporary synthetic voice fixture only")
    digest = sha256(show.args.mic_wav.read_bytes()).hexdigest()
    assert digest in PILOT_SHA
    initial = show.api()
    assert initial["director"]["pack"]["activeVersion"] == "synthetic-1"
    assert not initial["records"] and not initial["round"]
    show.extra_pages()
    a, b, stage = show.admin, show.assistant, show.stage
    stage.evaluate(PROBE)
    stage.evaluate(OBSERVE)
    results = show.measurements["voiceTrim"] = dict(
        synthetic=True, sourceSha256=digest, applied=[], rejected=[], streams=[], resets=[], review=[],
        backend=inspect_backend(show))
    show.measurements["backend"] = results["backend"]
    if show.args.inference == "auto":
        assert not results["backend"]["cpuOverrideInUrl"], results["backend"]
        renderer = str(results["backend"].get("webglRenderer") or "").strip()
        if show.args.gpu != "software":
            assert renderer and "swiftshader" not in renderer.lower(), results["backend"]
    zero = {FEMALE: 0, MALE: 0}

    def current():
        return show.api()["director"]["stage"]

    def check_monitors():
        for page in (a, b, show.preview):
            assert not show.get_log("media", page) and not show.get_log("levels", page)
            assert page.evaluate("!window.masterMonitor")
        assert not show.preview.locator("#avatarIframe").get_attribute("src")
        assert "DRY BYPASS" not in show.get_log("media")
        assert not show.rig().evaluate("captureLog.length")

    def displayed(role, db):
        text = ("+" if db > 0 else "") + f"{db:g} dB"
        for page in (a, b):
            # A draft hint can also contain the requested number. The first
            # dB figure must be the value confirmed by the projection.
            page.wait_for_function(r"""([id,text]) =>
              document.querySelector('#aimc-voice-select').value===id &&
              document.querySelector('#mc-trim-report').textContent.match(/[+\-]?\d+(?:\.5)? dB/)?.[0]===text
            """, arg=[role, text], timeout=8500)

    def changed(before, expected):
        d = show.wait_mc(lambda d: d["stage"]["connected"] and d["stage"].get("trimRevision")
                         and d["stage"]["trimRevision"] != before and values(d["stage"]) == expected,
                         10, "new applied trims")
        s = d["stage"]
        assert isinstance(s["trimRevision"], str)
        return s

    def devices(page, mic, sink="", reason="initial"):
        old = current()
        page.select_option("#mc-input", mic)
        page.select_option("#mc-output", sink)
        assert page.locator("#mc-trim").is_disabled() and page.locator(BUTTON).is_disabled()
        cmd, _ = posted(page, CONTROL, lambda: show.click("set-devices", page))
        assert (cmd["action"], cmd["input"], cmd["output"]) == ("set-devices", mic, sink)
        s = changed(old["trimRevision"], zero)
        assert (s["selected"]["input"], s["selected"]["output"]) == (mic, sink)
        assert not s["liveReady"]
        for panel in (a, b):
            panel.wait_for_function("""([mic,sink])=>document.querySelector('#mc-input').value===mic &&
                document.querySelector('#mc-output').value===sink && document.querySelector('#mc-trim').value==='0'
            """, arg=[mic, sink])
        displayed(show.api()["avatar"]["voiceId"], 0)
        if reason != "initial":
            assert values(old) != zero
            results["resets"].append(reason)
        show.note("Changed virtual audio route and confirmed zero trim", reason=reason)

    def role(page, voice):
        old = current()
        if show.api()["avatar"]["voiceId"] != voice:
            page.select_option("#aimc-voice-select", voice)
            page.locator("#aimc-voice-select").blur()
        show.until(lambda s: s["avatar"]["voiceId"] == voice and not s["director"]["pendingRole"])
        db = values(old)[voice]
        displayed(voice, db)
        for panel in (a, b):
            panel.wait_for_function("v=>document.querySelector('#mc-trim').value===v", arg=f"{db:g}")
        s = current()
        assert s["trimRevision"] == old["trimRevision"] and values(s) == values(old)

    def apply(page, db):
        state = show.api()
        old, voice = state["director"]["stage"], state["avatar"]["voiceId"]
        page.select_option("#mc-trim", f"{db:g}")
        cmd, _ = posted(page, CONTROL, lambda: show.click(APPLY, page))
        assert cmd["action"] == APPLY and cmd["voiceId"] == voice
        assert cmd["trimDb"] == db and cmd["trimRevision"] == old["trimRevision"]
        s = changed(old["trimRevision"], {**values(old), voice: db})
        displayed(voice, db)
        results["applied"].append(dict(voice=voice, db=db, console=1 if page == a else 2,
                                       stored=values(s)))
        return cmd

    def reject(reason, cmd):
        old = current()
        reply = show.api("/admin/avatar/control", cmd, 400)
        assert not reply["ok"] and reply["error"]
        s = current()
        assert values(s) == values(old) and s["trimRevision"] == old["trimRevision"]
        results["rejected"].append(reason)

    def stream(page, voice, db, *, panic=False, test_busy=False):
        other = b if page == a else a
        before = current()
        assert values(before)[voice] == db and show.api()["avatar"]["voiceId"] == voice
        index = stage.evaluate("trimLog.length")
        marker = len(show.get_log())
        stage.evaluate("window.soak('arm')")
        show.note("Taking the synthetic microphone", voice=voice, db=db, panic=panic)
        cmd, _ = posted(page, CONTROL, lambda: show.click("takeover", page))
        assert cmd["action"] == "takeover"
        show.wait_mc(lambda d: d["live"] == "on" and d["stage"]["liveReady"], 12, "active LLVC")
        stage.bring_to_front()
        stage.wait_for_function("i=>trimAudible(i)", arg=index, timeout=9000)
        stage.wait_for_function("testTracks.filter(t=>t.readyState==='live').length===1")
        observed = stage.evaluate("trimLog")
        assert len(observed) == index + 1
        row = observed[index]
        assert row["trimDb"] == db and row["rate"] == 48000 and row["blockSize"] == 416, row
        assert row["peak"] > .002 and row["samples"] >= 8, row
        assert [e["voiceId"] for e in show.get_log()[marker:] if e.get("type") == "live-start"] == [voice]
        assert "LLVC" in current()["engine"]
        if test_busy:
            for panel in (a, b):
                panel.wait_for_function("""selector=>document.querySelector(selector).disabled &&
                    document.querySelector('#mc-trim').disabled""", arg=BUTTON)
            reject("while-live", dict(action=APPLY, voiceId=voice, trimDb=-1,
                                      trimRevision=before["trimRevision"]))
            assert show.api()["director"]["live"] == "on"
            assert stage.evaluate("trimLog.length") == index+1
            show.shot("busy", other)
        check_monitors()
        if panic:
            show.spin("Shift+X", other)
            state = show.until(lambda s: not s["avatar"]["enabled"] and s["director"]["mute"] == "confirmed")
            assert state["director"]["paused"] and state["director"]["live"] == "off"
        else:
            cmd, _ = posted(other, CONTROL, lambda: show.click("return", other))
            assert cmd["action"] == "return"
            show.wait_idle()
        stage.wait_for_function("""testTracks.every(t=>t.readyState==='ended') &&
            measurements.levels.at(-1)?.audible===false && !!measurements.muted.at(-1)?.zero""")
        route = check_routes(read_audio(stage, ["live"]), ["live"])
        assert route["workerSamples"] > 0 and route["peak"] == 1
        assert all(w["sessionId"] == row["sessionId"] for w in route["telemetry"])
        assert [w["reason"] for w in route["worklet"] if w["reason"] != "gap"] == ["started", "final"]
        if route.get("review"):
            results["review"].append(f'{voice} {db:g} dB · {route["review"]}')
        results["streams"].append(dict(voice=voice, stop="panic" if panic else "return", graph=route, **row))
        if panic:
            show.click("restore", other)
            show.until(lambda s: s["avatar"]["enabled"] and s["director"]["paused"])
            show.wait_mc(lambda d: d["live"] == "off" and not d["active"] and d["stage"]["rigReady"], 20)
            assert stage.evaluate("!measurements.levels.at(-1).audible")

    for page in (a, b):
        panel = page.locator("#mc-setup")
        if not panel.evaluate("p=>p.open"):
            panel.locator("summary").click()
        page.locator("#mc-trim").wait_for(state="visible")
    start = current()
    assert not start["selected"]["input"] and values(start) == zero and start["trimRevision"]
    show.click("refresh-devices", a)
    stage.wait_for_function("window.testTracks?.length && testTracks.every(t=>t.readyState==='ended')")

    def fake(s, kind):
        return next((d["id"] for d in s.get("devices", []) if d["kind"] == kind and
                     d["id"] not in ("", "default", "communications") and "fake" in d["label"].lower()), None)

    s = show.wait_mc(lambda d: fake(d["stage"], "audioinput") and fake(d["stage"], "audiooutput"),
                     9, "Chromium fake input and output")["stage"]
    mic, sink = fake(s, "audioinput"), fake(s, "audiooutput")
    devices(a, mic)
    for page in (a, b):
        options = page.locator("#mc-trim option").evaluate_all("opts=>opts.map(o=>o.value)")
        assert sorted(map(float, options)) == [i/2 for i in range(-12, 13)], options
    role(a, FEMALE)
    show.click("sound-check", a)
    show.wait_mc(lambda d: d["stage"]["liveReady"], 9, "LLVC check")
    stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
    assert not stage.evaluate("trimLog.length")

    # A pending selection on one console cannot change the other console's live route.
    old = current()
    a.select_option("#mc-trim", "4")
    assert a.input_value("#mc-trim") == "4" and b.input_value("#mc-trim") == "0"
    displayed(FEMALE, 0)
    stream(b, FEMALE, 0)
    assert current()["trimRevision"] == old["trimRevision"] and values(current()) == zero
    first = apply(a, 4)
    reject("stale", {**first, "trimDb": 1})
    for db in (-6.5, 6.5, .25):
        reject(f"invalid {db}", {**first, "trimRevision":current()["trimRevision"], "trimDb":db})
    stream(a, FEMALE, 4, test_busy=True)
    role(b, MALE)
    reject("previous role", {**first, "trimRevision":current()["trimRevision"], "trimDb":1})
    apply(b, 4.5)
    role(a, FEMALE)
    role(b, MALE)
    show.shot("male-trim", b)
    stream(b, MALE, 4.5, panic=True)
    role(a, FEMALE)
    assert values(current()) == {FEMALE:4, MALE:4.5}
    apply(a, 0)
    assert values(current()) == {FEMALE:0, MALE:4.5}
    stream(b, FEMALE, 0)
    apply(a, 4)
    devices(b, "default", reason="input")
    apply(b, 4)
    devices(a, "default", sink, "output")
    stage.wait_for_function("id=>masterMonitor.context.sinkId===id", arg=sink)
    stale = apply(a, 4)
    before = current()
    check_monitors()
    show.reload_stage()
    changed(before["trimRevision"], zero)
    results["resets"].append("reload")
    show.wait_mc(lambda d: d["stage"]["rigReady"] and d["stage"]["audioReady"], 24)
    displayed(FEMALE, 0)
    if not current()["selected"]["input"]:
        devices(a, "default")
    reject("previous projection", {**stale, "trimRevision":before["trimRevision"]})
    check_monitors()
    final = show.api()
    assert not final["records"] and not final["round"] and final["director"]["live"] == "off"
    assert not show.errors, show.errors[:3]
    show.note("Per-voice trim, handback, emergency stop and route resets verified",
              streams=len(results["streams"]), resets=results["resets"], review=results["review"])
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT / "artifacts/trim-01")
    parser.add_argument("--dist", type=Path, default=ROOT / "artifacts/e2e-static")
    parser.add_argument("--studio", type=Path, default=ROOT.parent / "langcore-live2d-studio")
    parser.add_argument("--voice-python", type=Path, default=ROOT / "artifacts/mc-onnx/Scripts/python.exe")
    parser.add_argument("--gpu", choices=("default", "software", "d3d11"), default="default")
    parser.add_argument("--inference", choices=("cpu", "auto"), default="cpu")
    args = parser.parse_args()
    if (not __debug__ or any(isinstance(p, Path) and p.drive.startswith("\\\\") for p in vars(args).values())
            or ROOT / "artifacts" not in args.out.absolute().parents or args.out.resolve() != args.out.absolute()
            or args.out.exists()):
        parser.error("Use local paths, Python checks and a new output directory under artifacts")
    args.mic_wav = mic_sample(ROOT, None)
    if not args.mic_wav:
        parser.error("Missing verified public Cantonese WAV under artifacts/voice-pilot-v1/matched")
    args.suite, args.normal = "voice", True
    args.out.mkdir(exist_ok=False)
    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
        show = Show(args, temp)
        ok = False
        try:
            show.launch(pw, with_rig=True, voice=True)
            result = exercise(show)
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
    return 3 if result["review"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
