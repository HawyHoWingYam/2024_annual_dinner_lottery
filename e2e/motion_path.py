"""Synthetic detector outputs to actual Studio WebGL. No camera or model accuracy measurement."""

import argparse
import json
import math
from pathlib import Path
import tempfile
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright
from landmarks import CAPTURE
from programme import programme_output
from rehearsal import ROOT, Show


TARGET = 200
# stageAppearance.armTravel caps the visible palm and microphone independently.
ARM_UP = {"L": .68, "R": .32}
MODES = {
    "face": ("blinkL", "blinkR", "yawPos", "yawNeg", "limbs"),
    "upper": ("blinkL", "blinkR", "armL", "armR", "feet", "maskedL"),
    "full": ("blinkL", "blinkR", "yawPos", "yawNeg", "armL", "armR", "stepL", "stepR", "rise"),
}
GUARDS = {"limbs", "feet", "maskedL"}
SCRIPT = Path(__file__).with_suffix(".js").read_text(encoding="utf-8")


def install(show, rig):
    """Serve a test-only module on the isolated origin. Original worker imports stay intact."""
    origin = f"http://127.0.0.1:{show.studio_port}"
    endpoint = origin + "/__mc_motion_probe.mjs"
    assert rig.url.startswith(origin + "/") and not rig.evaluate("captureLog.length")

    def serve_probe(route):
        query = parse_qs(urlsplit(route.request.url).query)
        source = SCRIPT
        if query:
            entry, = query["entry"]
            assert entry.partition("?")[0] == origin + "/src/engine/stageInference.worker.ts"
            source = ('import {FullBodyMocapTracker} from "/src/engine/fullBodyMocap.ts";\n'
                      f'import {json.dumps(entry)};\n' + SCRIPT + '\ninstallModels(FullBodyMocapTracker);\n')
        route.fulfill(content_type="text/javascript", headers={"Cache-Control": "no-store"}, body=source)

    show.ctx.route(endpoint + "*", serve_probe)
    rig.evaluate("async url => (await import(url)).observe()", endpoint)
    rig.wait_for_function("motionPath.frames.length>=3")
    show.stage.evaluate(CAPTURE)


def direction(name, base, frame):
    """First observable movement uses *both* rendered parameters and the deformed mesh or opacity."""
    side = name[-1]
    other = "R" if side == "L" else "L"
    if name.startswith("blink"):
        return (frame["eye"+side] < .5 and frame["white"+side]["opacity"] < .8
                and frame["eye"+other] > .8 and frame["white"+other]["opacity"] > .8)
    if name.startswith("yaw"):
        sign = 1 if name == "yawPos" else -1
        dx = sum(frame["white"+s]["x"] - base["white"+s]["x"] for s in "LR") / 2
        return frame["yaw"]*sign >= 4 and dx*sign >= 1
    if name.startswith("arm"):
        part = "left" if side == "L" else "right"
        # Y points down in the source canvas. Measure an equal fraction of travel.
        delta = (frame[part]["angle"] - base[part]["angle"] + 180) % 360 - 180
        strength = frame["arm"+side] / ARM_UP[side]
        return (strength >= .2 and delta * (-1 if side == "L" else 1) >= 1.5
                and frame[part]["opacity"] > .8 and abs(frame["arm"+other]) < .1)
    if name.startswith("step"):
        part = "foot"+side
        return (frame["leg"+side] >= .2 and base[part]["y"] - frame[part]["y"] >= 5
                and frame[part]["opacity"] > .8 and frame["leg"+other] < .1)
    if name == "rise":
        return frame["body"] >= .2 and all(base["foot"+s]["y"]-frame["foot"+s]["y"] >= 4
                                           and frame["leg"+s] < .1 for s in "LR")
    raise ValueError(name)


def strongest(name, frames):
    """Require a sustained response on the requested side, not a single noisy frame."""
    side = name[-1]
    if name.startswith("blink"):
        return all(f["white"+side]["opacity"] < .15 for f in frames)
    if name.startswith("arm"):
        return all(f["arm"+side] > .95 * ARM_UP[side] for f in frames)
    if name.startswith("step"):
        return all(f["leg"+side] > .7 for f in frames)
    if name.startswith("yaw"):
        return all(abs(f["yaw"]) > 12 for f in frames)
    return all(f["body"] > .6 for f in frames)


def distribution(values):
    if not values:
        return {"count": 0}
    values = sorted(values)
    return {"count": len(values), "p50": values[math.ceil(len(values)*.5)-1],
            "p95": values[math.ceil(len(values)*.95)-1], "max": values[-1]}


def shoulder_steps(rig):
    """Two rises with fixed ankles. Hold the first, interrupt the second."""
    rig.evaluate("""async () => {
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        const mark = (name, label) => {
            const id = motionPath.trigger(name);
            motionPath.pulses[id].shoulders = label;
            return id;
        };
        mark('rise', 'first');
        await wait(950);
        mark('rest', 'rest');
        await wait(650);
        const id = mark('rise', 'second');
        const until = performance.now() + 750;
        while (performance.now() < until &&
               motionPath.frames.filter(f => f.id === id && f.legR >= .10 && f.body > .2).length < 4)
            await wait(16);
        mark('blank', 'lost');
        await wait(520);
        mark('rise', 'return');
        await wait(700);
        mark('rest', 'done');
        await wait(500);
        // Close the upper-only interval before the set-mode POST. Frames
        // captured during the switch may legitimately include both ankles.
        motionPath.trigger('rest');
    }""")


def shoulder_results(trace, errors):
    # Separate from the timed landmark pulses. These are short visual accents,
    # never positive detections of a foot or estimates of ankle response time.
    pulses = [p for p in trace["pulses"] if "shoulders" in p]
    if [p["shoulders"] for p in pulses] != ["first", "rest", "second", "lost", "return", "done"]:
        errors.append([0, "missing upper-body shoulder sequence"])
        return []
    results = []
    for pulse in pulses:
        label, ident = pulse["shoulders"], pulse["id"]
        draws = [f for f in trace["frames"] if f["id"] == ident]
        poses = [s for s in trace["samples"] if s["id"] == ident and s["detector"] == "pose"]
        if (not poses or len(draws) < 3 or any(p["pose"] != (label != "lost") for p in poses)
                or any(p.get("leg"+side) is not None for p in poses for side in "LR")):
            errors.append([ident, "missing shoulder input or measured ankles in upper mode"])
            continue
        if any(f["mouth"] > .02 or max(f["legL"], f["legR"]) > .35 for f in draws):
            errors.append([ident, "upper step exceeded its range or affected the mouth"])
        if label in ("first", "second"):
            side, other = ("L","R") if label == "first" else ("R","L")
            base = next((f for f in reversed(trace["frames"]) if f["at"] < pulse["at"]), None)
            if not base:
                errors.append([ident, "missing posture before shoulder rise"])
                continue
            def lift(frame, leg):
                return base["foot"+leg]["y"] - frame["foot"+leg]["y"]
            visible = [f for f in draws if f["at"] >= poses[0]["received"] and f["leg"+side] >= .10
                       and f["body"] > .15 and f["foot"+side]["opacity"] > .8
                       and lift(f, side) - lift(f, other) > 1.5]
            if len(visible) < 2 or any(f["leg"+other] > .04 for f in draws):
                errors.append([ident, "missing shoulder step or lifted the wrong shoe"])
            results.append(dict(side=side, id=ident, visible=len(visible),
                                peak=max(f["leg"+side] for f in draws)))
        if label != "second":
            tail = [f for f in draws if f["at"] - pulse["at"] >= (650 if label == "first" else 350)]
            if len(tail) < 3 or any(max(f["legL"], f["legR"]) > .025 for f in tail):
                errors.append([ident, "repeated or held shoe on steady, missing or returning pose"])
        if label in ("first", "return") and draws[-1]["body"] <= .6:
            errors.append([ident, "shoulders did not remain raised"])
        if label == "return" and any(max(f["legL"], f["legR"]) > .025 for f in draws):
            errors.append([ident, "pose re-entry replayed the last step"])
    if any(s["mode"] == "upper" and (s.get("leftFoot") or s.get("rightFoot")) for s in trace["tracking"]):
        errors.append([0, "upper step reported as a tracked ankle"])
    return results


def analyse(trace):
    frames = trace["frames"]
    rows, errors = [], []
    marks = {(m["id"], m["detector"]): m["at"] for m in trace["marks"]}
    if not trace["configurations"] or not all(c["mirror"] for c in trace["configurations"]):
        errors.append([0, "missing mirrored tracking configuration"])
    for pulse in trace["pulses"]:
        if "mode" not in pulse:
            continue
        mode, name, ident = pulse["mode"], pulse["name"], pulse["id"]
        row = dict(mode=mode, signal=name, round=pulse["round"], id=ident)
        rows.append(row)
        base = next((f for f in reversed(frames) if f["at"] < pulse["at"]), None)
        draws = [f for f in frames if f["id"] == ident]
        model = [s for s in trace["samples"] if s["id"] == ident]
        row["draws"] = len(draws)
        expected = {"face"} if mode == "face" else {"face", "hand", "pose"}
        if (not base or len(draws) < 5 or {s["detector"] for s in model} != expected or
                not all((ident, d) in marks for d in expected)):
            errors.append([ident, "missing baseline, detector result or WebGL frames"])
            continue
        if not all(base[l]["x"] > base[r]["x"] for l, r in
                   (("left","right"), ("whiteL","whiteR"), ("footL","footR"))):
            errors.append([ident, "rig side orientation"])
        if any(f["mouth"] > .02 for f in draws):
            errors.append([ident, "synthetic jaw escaped external audio control"])
        if mode != "full" and (any(f["legL"] > .02 or f["legR"] > .02 for f in draws) or
                               any(s.get("legL") is not None or s.get("legR") is not None for s in model)):
            errors.append([ident, "non-shoulder input moved the feet outside full-body mode"])
        if mode == "face" and any(abs(f["armL"]) > .16 or abs(f["armR"]) > .16 for f in draws):
            errors.append([ident, "face-only arm takeover"])
        if name in GUARDS:
            if name == "maskedL":
                inhibited = (any((s.get("armL") or 0) > .65 for s in model) and
                             all("L" not in (s.get("hands") or []) for s in model) and
                             all(abs(f["armL"]) < .1 for f in draws))
                if not inhibited:
                    errors.append([ident, "wrist moved through absent hand or input was missing"])
            continue
        detector = "face" if name.startswith(("blink", "yaw")) else "pose"
        source = next(s for s in model if s["detector"] == detector)
        if name.startswith("arm"):
            if not any(s.get("hands") == [name[-1]] for s in model):
                errors.append([ident, "wrong single-hand label"])
        first = next((f for f in draws if f["at"] >= source["received"] and direction(name, base, f)), None)
        if first is None:
            errors.append([ident, "no matching movement"])
            continue
        for key, start in (("signalMs", pulse["at"]), ("frameMs", source["at"]),
                           ("modelMs", marks[ident, detector]), ("replyMs", source["received"])):
            row[key] = round(first["at"] - start, 2)
        tail = draws[-3:]
        if not all(direction(name, base, f) for f in tail) or not strongest(name, tail):
            errors.append([ident, "weak movement or incorrect side at end of hold"])

    times = {key: distribution([r[key] for r in rows if key in r])
             for key in ("signalMs", "frameMs", "modelMs", "replyMs")}
    by_mode = {mode: distribution([r["signalMs"] for r in rows if "signalMs" in r and r["mode"] == mode])
               for mode in MODES}
    expected = sum(r["signal"] not in GUARDS for r in rows)
    missing = expected - times["signalMs"]["count"]
    target = not missing and bool(expected) and times["signalMs"]["p95"] <= TARGET
    return dict(times=times, byMode=by_mode, targetMs=TARGET, meetsTarget=target,
                shoulderSteps=shoulder_results(trace, errors),
                expected=expected, missed=missing, errors=errors, pulses=rows)


def dropout(show, rig):
    show.note("Synthetic empty detector outputs, late return, manual rearm and release")
    rig.evaluate("motionPath.trigger('blank')")
    show.stage.wait_for_function("""()=>{const s=trackSeries.at(-1);return s?.mode==='full' &&
        !s.face && !s.pose && s.rearm.includes('face') && s.rearm.includes('pose') && s.frameAgeMs<250}""")
    rig.evaluate("motionPath.trigger('return')")
    show.stage.wait_for_function("""()=>{const s=trackSeries.at(-1);return s.face && s.pose &&
        s.leftHand && s.leftFoot && s.rearm.includes('face') && s.rearm.includes('pose')}""")
    show.stage.wait_for_timeout(500)
    assert rig.evaluate("""()=>{const f=motionPath.frames.at(-1);
        return f.armL<.1 && f.legL<.1 && f.eyeL>.8 && f.mouth<.02}""")
    d = show.api()["director"]
    assert d["mode"] == "full" and d["live"] == "off" and d["stage"]["cameraActive"] and not d["pendingMode"]
    setup = show.admin.locator("#mc-setup")
    if not setup.evaluate("e=>e.open"):
        setup.locator("summary").click()
    show.click("reconnect-camera")
    show.stage.wait_for_function("""()=>{const s=trackSeries.at(-1);return s.face && s.pose && !s.rearm.length}""")
    rig.wait_for_function("""()=>{const f=motionPath.frames.at(-1);
        return f.armL>.65 && f.legL>.65 && f.eyeL<.15 && f.mouth<.02}""")
    assert rig.evaluate("captureLog.length===1 && cameraTracks[0].readyState==='live'")
    show.shot("manual-rearm")
    show.click("stop-camera")
    rig.wait_for_function("cameraTracks.every(t=>t.readyState==='ended')")
    show.wait_mc(lambda d: d["mode"] == "full" and not d["stage"]["cameraActive"])
    rig.wait_for_function("""()=>{const f=motionPath.frames.at(-1);
        return f.armL<.1 && f.legL<.1 && f.eyeL>.8}""")
    assert rig.evaluate("captureLog.length===1")
    assert not show.get_log("media") and not show.get_log("levels")


def inspect_backend(show, rig, tracking):
    embed_url = show.stage.evaluate("() => document.querySelector('#avatarIframe')?.src || ''")
    gl_info = rig.evaluate("""() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      if (!gl) return { renderer: null, vendor: null };
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return {
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)
      };
    }""")
    delegates = {}
    for row in tracking or []:
        if isinstance(row.get("delegates"), dict):
            delegates.update(row["delegates"])
    stage_state = show.api()["director"]["stage"]
    if isinstance(stage_state.get("delegates"), dict):
        delegates.update(stage_state["delegates"])
    return {
        "requestedGpu": show.args.gpu,
        "requestedInference": show.args.inference,
        "embedUrl": embed_url,
        "cpuOverrideInUrl": "inference=cpu" in embed_url,
        "webglRenderer": gl_info.get("renderer"),
        "webglVendor": gl_info.get("vendor"),
        "delegates": delegates or None,
    }


def exercise(show):
    assert show.args.suite == "modes" and not show.args.default_camera
    assert (show.temp / "synthetic.only").read_text() == "isolated"
    assert not show.api()["records"] and not show.api()["round"]
    show.note("Injected detector outputs only. No MediaPipe recognition or physical latency measurement.")
    rig = show.rig()
    install(show, rig)
    # A second CSS mirror would reverse the operator's observed direction
    # even when the character's local geometry is correct.
    upright = """selector=>{
        const el=document.querySelector(selector);
        if (!el?.getBoundingClientRect().width) return false;
        for (let p=el;p;p=p.parentElement) {
          const css=getComputedStyle(p);
          if (css.visibility==='hidden' || css.display==='none' || +css.opacity===0 ||
              (css.transform!=='none' && new DOMMatrixReadOnly(css.transform).a<=0)) return false;
        }
        return true;
    }"""
    try:
        for mode, names in MODES.items():
            show.note("Synthetic landmark mapping", mode=mode, rounds=show.args.rounds)
            show.change_mode(mode, "admin")
            show.stage.wait_for_function("""mode=>{const s=trackSeries.at(-1);
                return s?.mode===mode && !s.rearm.length && s.face &&
                (mode==='face' || s.pose && s.leftHand && s.rightHand) &&
                (mode!=='full' || s.leftFoot && s.rightFoot)}""", arg=mode)
            assert rig.evaluate("captureLog.length===1 && cameraTracks[0].readyState==='live'")
            show.stage.wait_for_function(upright, arg="#avatarIframe")
            rig.wait_for_function(upright, arg="canvas")
            rig.evaluate("args=>motionPath.run(...args)", [mode, names, show.args.rounds])
            if mode == "upper":
                shoulder_steps(rig)
            d = show.api()["director"]
            assert d["mode"] == mode and d["live"] == "off" and not d["pendingMode"]
            assert show.stage.evaluate("!trackSeries.some(s=>s.rearm.length)")
        dropout(show, rig)
    finally:
        trace = rig.evaluate("motionPath.finish()")
        trace["tracking"] = show.stage.evaluate("trackSeries")
        (show.out / "motion-trace.json").write_text(json.dumps(trace, separators=(",", ":")), encoding="utf-8")
        results = analyse(trace)
        results["scope"] = ("Synthetic landmarks and blendshapes in fake-camera workers. Signal, frame, "
                            "model output and worker reply to first matching completed WebGL render call. "
                            "Excludes recognition, camera hardware, display latency and physical motion.")
        backend = inspect_backend(show, rig, trace["tracking"])
        results["backend"] = backend
        show.measurements["backend"] = backend
        if show.args.inference == "auto":
            if backend["cpuOverrideInUrl"]:
                results["errors"].append([0, "expected auto inference without inference=cpu in embed URL"])
            renderer = str(backend.get("webglRenderer") or "").strip()
            if show.args.gpu != "software":
                if not renderer:
                    results["errors"].append([0, "missing WebGL renderer info under GPU auto inference"])
                elif "swiftshader" in renderer.lower():
                    results["errors"].append([0, f"unexpected software WebGL fallback: {renderer}"])
            if isinstance(backend.get("delegates"), dict):
                cpu_detectors = [k for k, v in backend["delegates"].items() if str(v).upper() == "CPU"]
                if cpu_detectors:
                    results["errors"].append([0, "MediaPipe detector fell back to CPU: " + ",".join(sorted(cpu_detectors))])
        show.measurements["motion"] = results
        show.note("Software response", targetMs=TARGET, stats=results["times"], missed=results["missed"],
                  byMode=results["byMode"], backend=backend, failures=results["errors"])
    assert not results["errors"], results["errors"]
    assert results["meetsTarget"], results["times"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--dist", type=Path, default=ROOT / "artifacts/e2e-static")
    parser.add_argument("--studio", type=Path, default=ROOT.parent / "langcore-live2d-studio")
    parser.add_argument("--rounds", type=int, choices=range(1, 6), default=2)
    parser.add_argument("--gpu", choices=("default", "software", "d3d11"), default="default")
    parser.add_argument("--inference", choices=("cpu", "auto"), default="cpu")
    args = parser.parse_args()
    output = args.out.absolute()
    if (not __debug__ or output != output.resolve() or output.exists() or
            not (output.parent == ROOT / "artifacts" or programme_output(output, ROOT / "artifacts", "motion_path"))):
        parser.error("Use a new folder under artifacts with checks enabled")
    args.out.mkdir(exist_ok=False)
    args.suite, args.normal = "modes", True
    args.default_camera, args.mic_wav = False, None
    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
        show = Show(args, temp)
        ok = False
        try:
            show.launch(pw, with_rig=True, voice=False)
            exercise(show)
            assert not show.errors, show.errors[:3]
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
