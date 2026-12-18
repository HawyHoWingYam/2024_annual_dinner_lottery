"""A09 stress with an actual detected pose and synthesised, locally converted audio."""
import argparse
from contextlib import contextmanager
import json
import math
import os
from pathlib import Path
import sys
import tempfile
import traceback
from types import SimpleNamespace

from landmarks import CASES, probe, verify_asset
from landmarks import CHANNELS, STANDING_HASH, STANDING_TARGETS, prepare_camera, standing_picture
from programme import backend_gpu_issues, detector_history, inspect_backend, mic_sample
from soak import Load, run_mode, run_soak


ROOT = Path(__file__).resolve().parents[1]
RECALIBRATE_WARNINGS = {"recalibrate-required", "recalibraterequired"}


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


def _warning_tokens(warning):
    return [token.strip().lower() for token in (warning or "").split(",") if token.strip()]


def _row_recalibrate_required(row):
    return bool(row.get("recalibrateRequired") or row.get("recalibrate-required")) or any(
        token in RECALIBRATE_WARNINGS for token in _warning_tokens(row.get("warning"))
    )


def _finite_nonneg_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
        return None
    if isinstance(value, int):
        return int(value)
    if math.isfinite(value):
        return int(value) if value.is_integer() else value
    return None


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
    dropped_vals = (_finite_nonneg_number(s.get("dropped")) for s in rows)
    return dict(ticks=len(rows),together=sum(ok),regions=seen,required=keys,
                togetherPct=round(100*sum(ok)/len(rows),2),
                maxSpacingMs=max(b-a for a,b in zip(times,times[1:])),
                rearm=sum(bool(s.get("rearm")) for s in rows),
                recalibrateRequired=sum(_row_recalibrate_required(s) for s in rows),
                droppedFrames=max((v for v in dropped_vals if v is not None), default=0))


def soak_tracking(path):
    with path.open(encoding="utf-8") as raw:
        for line in raw:
            sample = json.loads(line)
            for key in ("stage", "close"):
                yield from sample.get(key, {}).get("tracking", [])


@contextmanager
def reporting_show(args, voice):
    from playwright.sync_api import sync_playwright
    from rehearsal import Show

    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
        show = Show(args, temp)
        ok = False
        try:
            show.launch(pw, with_rig=True, voice=voice)
            yield show
            assert not show.errors, show.errors[:4]
            ok = True
            show.note("ok")
        finally:
            try:
                show.report(ok)
                if hasattr(show, "browser"):
                    show.browser.close()
            finally:
                show.close()


def capture_backend(show, case, rows=()):
    # A closed frame must not hide the exercise failure or erase the evidence
    # we already collected. Missing renderer evidence fails qualification.
    try:
        backend = inspect_backend(show, case, rows)
    except Exception as error:
        backend = dict(detector_history(rows), telemetryError=str(error))
    show.measurements["backend"] = backend
    return backend


def run_with_telemetry(args):
    """Use the original exercise and fixture checks with the requested backend."""
    if args.suite == "landmarks":
        args.out.mkdir(exist_ok=False)
        for mode, (label, _) in CASES.items():
            with tempfile.TemporaryDirectory(prefix="mc-fixture-") as camera:
                video = Path(camera) / "detector.y4m"
                prepare_camera(video, verify_asset(label), mode)
                options = SimpleNamespace(**{**vars(args), "out": args.out / mode, "normal": True},
                                          camera_fixture=video, standing=False)
                with reporting_show(options, voice=False) as show:
                    try:
                        probe(show, mode)
                    finally:
                        try:
                            rows = show.stage.evaluate("window.trackSeries || []")
                        except Exception as error:
                            rows = []
                            show.measurements["channelsError"] = str(error)
                        capture_backend(show, args.suite, rows)
                        write_json_atomic(show.out / "channels.json", rows, exclusive=False, indent=None)
        return
    args.default_camera = False
    with reporting_show(args, voice=True) as show:
        try:
            show.extra_pages()
            if args.suite == "latency":
                from vc_latency import run_latency
                run_latency(show)
            else:
                run_soak(show)
        finally:
            backend = capture_backend(show, args.suite)
            if args.suite == "soak":
                # A failed soak can have only a subset of modes and partial logs.
                for mode in CASES:
                    result = show.measurements.get("soak", {}).get(mode)
                    if not result:
                        continue
                    try:
                        history = detector_history(soak_tracking(show.out / result["raw"]))
                        result["backend"] = {**backend, **history}
                    except (OSError, KeyError, ValueError) as error:
                        result["backend"] = dict(backend, telemetryError=str(error))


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
    history = []
    live_ticks = 0
    with (show.out / result["raw"]).open(encoding="utf-8") as raw:
        # The first read clears mode-switch samples before timed capture.
        for line in raw:
            row = json.loads(line)
            for key in ("stage", "close"):
                history.extend(row.get(key, {}).get("tracking", []))
            if row.get("t",0) > 0 and "stage" in row:
                rows.extend(row["stage"]["tracking"])
                if row.get("live") == "on":
                    live_ticks += len(row["stage"]["tracking"])
    # Preserve the measured tracking window even when audio failed first.
    # Never treat valid tracking after an audio cutoff as a successful run.
    result["concurrent"] = {"liveTicks": live_ticks, "totalTicks": len(rows)}
    backend = inspect_backend(show, "tracked_soak", history)
    result["backend"] = backend
    show.measurements["backend"] = backend
    result["errors"].extend(backend_gpu_issues(backend, show.args.inference, show.args.gpu, "tracked_soak", mode))
    assert not result["errors"] or len(rows) >= 8, result["errors"]
    stats = result["visibility"] = visibility(rows, mode)
    camera = result.get("camera") or {}
    dropped = _finite_nonneg_number(camera.get("dropped"))
    if dropped is not None and dropped > stats["droppedFrames"]:
        stats["droppedFrames"] = dropped
    camera_recalibrate_warning = any(
        token in RECALIBRATE_WARNINGS
        for warning in camera.get("warnings") or ()
        for token in _warning_tokens(warning)
    )
    assert not result["errors"], result["errors"]
    if stats["rearm"] or stats["maxSpacingMs"] > 1000 or stats["togetherPct"] < 95:
        result["review"].append("review missing or interrupted tracked regions")
        result["status"] = "review"
    if stats["recalibrateRequired"] or camera_recalibrate_warning:
        result["review"].append("review camera recalibration required")
        result["status"] = "review"
    if stats["droppedFrames"] > 0:
        result["review"].append(f"review dropped camera frames ({stats['droppedFrames']})")
        result["status"] = "review"
    assert not show.errors, show.errors[:4]
    assert not show.api()["records"]
    show.note("tracked",mode=mode,stage=result["stage"]["fps"],rig=result["rig"]["fps"],
              glitches=result["glitches"],queueDrops=result["queueDrops"],
              review=result["review"],**stats)
    return result


def main():
    configure_utf8_streams()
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
    parser.add_argument("--suite", choices=("landmarks", "soak", "latency"))
    parser.add_argument("--normal", action="store_true")
    parser.add_argument("--mic-wav", type=Path)
    args=parser.parse_args()
    if args.suite:
        if (not __debug__ or (ROOT/"artifacts").resolve() not in args.out.resolve().parents
                or args.out.absolute() != args.out.resolve()):
            parser.error("Requires normal Python checks and a local artifacts folder")
        run_with_telemetry(args)
        return 0
    mic=mic_sample(ROOT,None)
    if not __debug__ or not mic or args.seconds < 10 or (
            (ROOT/"artifacts").resolve() not in args.out.resolve().parents or args.out.absolute()!=args.out.resolve()):
        parser.error("Requires the public pilot sample, normal Python checks, at least 10 seconds and a new artifacts folder")
    picture=standing_picture(args.standing_sha)
    args.out.mkdir(exist_ok=False)
    results={}
    failures={}
    from playwright.sync_api import sync_playwright
    from rehearsal import Show

    with sync_playwright() as pw:
        for mode in [args.mode] if args.mode else STANDING_TARGETS:
            with tempfile.TemporaryDirectory(prefix="mc-fixture-") as camera, tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp:
                video=Path(camera)/"detector.y4m"
                prepare_camera(video,picture,mode,blackout=False)
                options = SimpleNamespace(**vars(args))
                options.out, options.suite, options.camera_fixture = args.out / mode, "landmarks", video
                options.normal, options.standing, options.mic_wav = True, True, mic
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
    write_json_atomic(
        args.out / "tracked.json",
        dict(role=args.role, fixture=args.standing_sha, synthetic=True, gpu=args.gpu,
             inference=args.inference, runs=results, failures=failures),
        exclusive=True,
    )
    if failures:
        return 1
    return 3 if any(r["review"] for r in results.values()) else 0


if __name__ == "__main__":
    raise SystemExit(main())
