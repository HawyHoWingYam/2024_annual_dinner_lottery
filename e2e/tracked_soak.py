"""A09 stress with an actual detected pose and synthesised, locally converted audio."""
import argparse
import json
from pathlib import Path
import tempfile
import traceback
from types import SimpleNamespace
from urllib.request import urlopen

from playwright.sync_api import sync_playwright

from landmarks import CHANNELS, STANDING_HASH, STANDING_TARGETS, prepare_camera, standing_picture
from programme import mic_sample
from rehearsal import ROOT, Show
from soak import Load, run_mode


def visibility(rows, mode):
    """Assess every tracking report within the timed interval, including misses."""
    keys = STANDING_TARGETS[mode]
    ok = [all(s.get(k) is True for k in keys) for s in rows]
    seen = {k:sum(s.get(k) is True for s in rows) for k in CHANNELS}
    assert len(rows) >= 8 and sum(ok) >= 3, (len(rows), seen)
    assert not any(seen[k] for k in CHANNELS if k not in keys), seen
    timestamps = [s["ms"] for s in rows]
    assert timestamps == sorted(timestamps), "Non-monotonic tracking clock"
    times = [timestamps[0], *(t for t,valid in zip(timestamps,ok) if valid), timestamps[-1]]
    return dict(ticks=len(rows),together=sum(ok),regions=seen,required=keys,
                togetherPct=round(100*sum(ok)/len(rows),2),
                maxSpacingMs=max(b-a for a,b in zip(times,times[1:])),
                rearm=sum(bool(s.get("rearm")) for s in rows))


def inspect_backend(show, rows):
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
    delegates = {}
    for row in rows or []:
        if isinstance(row.get("delegates"), dict):
            delegates.update(row["delegates"])
    stage_state = show.api()["director"]["stage"]
    if isinstance(stage_state.get("delegates"), dict):
        delegates.update(stage_state["delegates"])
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
    return {
        "requestedGpu": show.args.gpu,
        "requestedInference": show.args.inference,
        "embedUrl": embed_url,
        "cpuOverrideInUrl": "inference=cpu" in embed_url,
        "webglRenderer": gl_info.get("renderer"),
        "webglVendor": gl_info.get("vendor"),
        "delegates": delegates or None,
        "voice": voice_health,
    }


def measure(show, mode):
    assert not show.api()["records"]
    show.extra_pages()
    show.fake_mic()
    show.control("set-role",voiceId=show.args.role,personality="lively")
    assert show.api()["avatar"]["voiceId"] == show.args.role
    load = Load(show)
    try:
        result = run_mode(show, mode, show.args.seconds, load)
    finally:
        load.gpu.close()
    show.measurements["tracked"] = result
    rows = []
    live_ticks = 0
    with (show.out / result["raw"]).open(encoding="utf-8") as raw:
        # The first read clears mode-switch samples before timed capture.
        for line in raw:
            row = json.loads(line)
            if row.get("t",0) > 0 and "stage" in row:
                rows.extend(row["stage"]["tracking"])
                if row.get("live") == "on":
                    live_ticks += len(row["stage"]["tracking"])
    # Preserve the measured tracking window even when audio failed first.
    # Never treat valid tracking after an audio cutoff as a successful run.
    result["concurrent"] = {"liveTicks": live_ticks, "totalTicks": len(rows)}
    backend = inspect_backend(show, rows)
    result["backend"] = backend
    show.measurements["backend"] = backend
    if show.args.inference == "auto":
        if backend["cpuOverrideInUrl"]:
            result["errors"].append("expected auto inference without inference=cpu in embed URL")
        renderer = str(backend.get("webglRenderer") or "").strip()
        if show.args.gpu != "software":
            if not renderer:
                result["errors"].append("missing WebGL renderer info under GPU auto inference")
            elif "swiftshader" in renderer.lower():
                result["errors"].append(f"unexpected software WebGL fallback: {renderer}")
        if isinstance(backend.get("delegates"), dict):
            cpu_detectors = [k for k, v in backend["delegates"].items() if str(v).upper() == "CPU"]
            if cpu_detectors:
                result["errors"].append("MediaPipe detector fell back to CPU: " + ",".join(sorted(cpu_detectors)))
    assert not result["errors"] or len(rows) >= 8, result["errors"]
    stats = result["visibility"] = visibility(rows,mode)
    assert not result["errors"], result["errors"]
    if stats["rearm"] or stats["maxSpacingMs"] > 1000 or stats["togetherPct"] < 95:
        result["review"].append("review missing or interrupted tracked regions")
        result["status"] = "review"
    assert not show.errors, show.errors[:4]
    assert not show.api()["records"]
    show.note("tracked",mode=mode,stage=result["stage"]["fps"],rig=result["rig"]["fps"],
              glitches=result["glitches"],queueDrops=result["queueDrops"],
              review=result["review"],**stats)
    return result


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out",type=Path,required=True)
    parser.add_argument("--dist",type=Path,default=ROOT/"artifacts/e2e-static")
    parser.add_argument("--studio",type=Path,default=ROOT.parent/"langcore-live2d-studio")
    parser.add_argument("--voice-python",type=Path,default=ROOT/"artifacts/mc-onnx/Scripts/python.exe")
    parser.add_argument("--role",choices=["male_host","female_lively"],default="female_lively")
    parser.add_argument("--mode",choices=tuple(STANDING_TARGETS))
    parser.add_argument("--seconds",type=int,default=300)
    parser.add_argument("--trace-converter", action="store_true", help="Trace neural conversion durations, no samples")
    parser.add_argument("--standing-sha",default=STANDING_HASH)
    parser.add_argument("--gpu", choices=("default", "software", "d3d11"), default="default")
    parser.add_argument("--inference", choices=("cpu", "auto"), default="cpu")
    args=parser.parse_args()
    mic=mic_sample(ROOT,None)
    if not __debug__ or not mic or args.seconds < 10 or (
            (ROOT/"artifacts").resolve() not in args.out.resolve().parents or args.out.absolute()!=args.out.resolve()):
        parser.error("Requires the public pilot sample, normal Python checks, at least 10 seconds and a new artifacts folder")
    picture=standing_picture(args.standing_sha)
    args.out.mkdir(exist_ok=False)
    results={}
    failures={}
    with sync_playwright() as pw:
        for mode in [args.mode] if args.mode else STANDING_TARGETS:
            with tempfile.TemporaryDirectory(prefix="mc-fixture-") as camera, tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp:
                video=Path(camera)/"detector.y4m"
                prepare_camera(video,picture,mode,blackout=False)
                options=SimpleNamespace(**{**vars(args),"out":args.out/mode},suite="landmarks",
                    camera_fixture=video,normal=True,standing=True,mic_wav=mic)
                show,ok=Show(options,temp),False
                try:
                    show.launch(pw,with_rig=True,voice=True)
                    results[mode]=measure(show,mode)
                    ok=True
                except Exception as failure:
                    # Each mode has its own disposable browser, server, voice
                    # stream and camera. Record the failure before continuing.
                    failures[mode] = type(failure).__name__
                    if "tracked" in show.measurements:
                        results[mode] = show.measurements["tracked"]
                    traceback.print_exc()
                finally:
                    try:
                        show.report(ok)
                        if hasattr(show,"browser"):
                            show.browser.close()
                    finally:
                        show.close()
    with (args.out/"tracked.json").open("x",encoding="utf-8") as f:
        json.dump(dict(role=args.role,fixture=args.standing_sha,synthetic=True,
                       gpu=args.gpu,inference=args.inference,runs=results,failures=failures),f,indent=2)
    if failures:
        return 1
    return 3 if any(r["review"] for r in results.values()) else 0


if __name__ == "__main__":
    raise SystemExit(main())
