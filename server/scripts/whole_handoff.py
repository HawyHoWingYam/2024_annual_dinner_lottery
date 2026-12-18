"""Offline handovers using ONLY the six pinned demo-whole-v1 synthetic sound cards."""
import argparse
from contextlib import suppress
import base64
import errno
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[2]
ART = ROOT / "artifacts"
VERSION = "demo-whole-v1"
SOURCE = ART / VERSION
PYTHON = ART / "mc-onnx/Scripts/python.exe"
ROLES = ("female_lively", "male_host")
LINES = {
    "countdown": "大家準備好未？三、二、一，開獎！",
    "congrats": "恭喜晒！掌聲鼓勵一下各位得獎同事！",
    "bonus_hype": "嘩！多謝特別加碼！全場掌聲同歡呼聲喺邊度呀？",
}
# Pin the actual public WAV contents, not just a user-editable manifest.
# This also prevents a validly rehashed pack with swapped voices being used.
PINS = {
    (ROLES[0], "countdown"): "4e8c80758b88c230575e34bba38eb36a0cfeb8e82a24c2b01a5ee2316a53f2fb",
    (ROLES[0], "congrats"): "5469d78f4ccad09df8e090741cf9ea457d923b746974df78079105bcc93629d5",
    (ROLES[0], "bonus_hype"): "389061848075018f2ecc06baa0384d2592c1766bb9a8d9f0df8610181a4d9493",
    (ROLES[1], "countdown"): "cc5b30a872b70848aaf158bd2cc42377260d780374645b129e95ece9cc0e07d7",
    (ROLES[1], "congrats"): "2316adaedd5c992e8f54c3789e30a48491e6555a9f2cee835382d8d0d7f15b1b",
    (ROLES[1], "bonus_hype"): "79407b4562380bcc992f570f1f1ec8d6b36b59d6526464db053dab91d1e443eb",
}
BLOCK = 416
CONVERT_TIMEOUT = 300
RATE = 16000
STAGE = 48000
TRIMS = dict(zip(ROLES, (0.9, 3.3)))
# Optional listening comparison AFTER the existing voice conversion, never baked into WAVs.
FIXED_DB = {"female_lively": 4.0, "male_host": 4.5}
LIMITER = dict(threshold=-6, knee=3, ratio=14, attack=0.002, release=0.12)


def check(ok, text):
    if not ok:
        raise ValueError(text)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def _configure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            with suppress(OSError, ValueError):
                stream.reconfigure(encoding="utf-8", errors="replace")


def _drive_type(root):
    import ctypes
    return ctypes.windll.kernel32.GetDriveTypeW(root)


def _is_remote_or_unc(path: Path) -> bool:
    drive = path.drive
    letter = drive.removeprefix("\\\\?\\")
    if (os.name == "nt" and len(letter) == 2 and letter.endswith(":")
            and _drive_type(f"{letter}\\") == 4):
        return True
    return str(path).startswith(("\\\\", "//")) or drive.startswith("\\\\")


def physical(path):
    check(not _is_remote_or_unc(path) and
          not any(p.is_symlink() for p in (*reversed(path.parents), path)) and path.resolve() == path,
          "只接受本機原始目錄及檔案，請移除連結。")
    return path


def bounded(path, limit):
    physical(path)
    check(path.is_file() and 0 < path.stat().st_size <= limit, f"找不到或檔案過大 · {path.name}")
    return path.read_bytes()


def destination(path):
    path = path.absolute()
    check(path.parent == ART and re.fullmatch("whole-handoff-[a-zA-Z0-9_-]+", path.name),
          "輸出須為 artifacts/whole-handoff-新編號。")
    physical(path)
    check(not path.exists() and not path.is_symlink(), "輸出已存在，請改用另一編號。")
    return path


def validate(doc):
    whole = doc["whole"]
    check(doc["schema"] == 1 and doc["version"] == doc["demoModel"] == VERSION and
          doc["synthetic"] is True and doc["channel"] == "roles" and
          doc["reviewStatus"] == "synthetic-unreviewed" and whole["baseVersion"] == "demo-speech-v1",
          "僅限指定的隔離合成綵排音庫。")
    check(len(whole["replacements"]) == len(PINS), "必須有六張整句聲卡。")
    rows = {}
    for r in whole["replacements"]:
        key = role, scene = r["voiceId"], r["scene"]
        check(key in PINS and key not in rows and r["sha256"] == PINS[key] and
              r["engine"] == "VoxCPM2" and r["personality"] == "lively" and r["emotion"] == "excited",
              "聲卡重複、來源或聲線不符。")
        anchor = r["anchorSha256"]
        check(re.fullmatch("[0-9a-f]{64}", r["sourceSha256"]) and
              (anchor is None or re.fullmatch("[0-9a-f]{64}", anchor)), "參考摘要格式錯誤。")
        matches = [a for a in doc["entries"] if a["takeId"] == r["takeId"]]
        check(len(matches) == 1, "整句用途缺失或重複。")
        a = matches[0]
        check(a["category"] == "soundboard" and a["key"] == "soundboard_" + scene and
              a["text"] == a["spokenText"] == LINES[scene] and a["ext"] == "wav" and
              all(a[k] == r[k] for k in ("voiceId", "personality", "emotion", "sha256", "durationMs")) and
              type(a["durationMs"]) is int and 2000 <= a["durationMs"] <= 10000,
              "只接受預先核對的六句公開試音稿。")
        rows[key] = {k: r[k] for k in ("sourceSha256", "anchorSha256", "durationMs", "sha256")}
    return rows


def references(rows):
    summary = {}
    for role in ROLES:
        takes = {s: rows[role, s] for s in LINES}
        roots = {s: r["anchorSha256"] or r["sourceSha256"] for s, r in takes.items()}
        own = [s for s, r in takes.items() if not r["anchorSha256"] and
               all(root == r["sourceSha256"] for root in roots.values())]
        summary[role] = dict(roots=roots, shared=len(set(roots.values())) == 1,
                             anchorScene=own[0] if len(own) == 1 else None)
    overlap = set(summary[ROLES[0]]["roots"].values()) & set(summary[ROLES[1]]["roots"].values())
    return dict(roles=summary, distinct=not overlap)


def sources():
    manifest = bounded(SOURCE / "manifest.json", 8 * 1024 * 1024)
    check(digest(manifest).encode() == bounded(SOURCE / "synthetic.only", 64), "隔離標記與清單不符。")
    rows = validate(json.loads(manifest))
    raw = {}
    for key, sha in PINS.items():
        data = bounded(SOURCE / "audio" / (sha + ".wav"), 1024 * 1024)
        check(digest(data) == sha, "六句公開 WAV 的內容校驗失敗。")
        raw[key] = data
    return rows, raw, digest(manifest)


def stage_settings():
    # Fail on routing changes instead of silently claiming an obsolete stage preset.
    base = ROOT / "product/src/lottery"
    mc = (base / "mcAudio.js").read_text(encoding="utf-8")
    worklet = (base / "voiceWorklet.js").read_text(encoding="utf-8")
    check(mc.count("speechGain.gain.value = 1;") == 2 and "sampleRate: 48000" in mc and
          "item.source.connect(speechGain.input)" in mc and "liveInput.converted.connect(speechGain.input)" in mc and
          "speechGain.input = limiter" in mc and "limiter.connect(speechGain)" in mc and
          all(f"limiter.{key}.value = {number};" in mc for key, number in LIMITER.items()) and
          "buildPolyphaseBank" in worklet and "evalInFir" in worklet and "evalOutFir" in worklet and
          "sampleRate === 48000 || sampleRate === 44100" in worklet,
          "舞台音效設定已變，請先比對 mcAudio.js 及 voiceWorklet.js。")
    return dict(rate=STAGE, master=1, compressor=LIMITER, measuredBeforeCompressor=True)


def key_for(role, scene, source=None):
    return f"{role}-{scene}-" + ("whole" if source is None else "wet-" + source)


def other(role):
    return ROLES[1 - ROLES.index(role)]


def infer(similarity):
    """Private subprocess in mc-onnx. Input is six in-memory arrays, never paths."""
    import numpy as np
    if __package__:
        from . import live_voice as live, llvc_state
    else:
        import live_voice as live
        import llvc_state
    check(live.REFERENCE_BLOCK == BLOCK and live.RATE == RATE, "LLVC 正式預設已更改。")
    session = live.load_session(physical(live.REFERENCE_MODEL), live.REFERENCE_SHA, merge_state=True)
    timing, packets, all_signals = {}, {}, {}
    with np.load(io.BytesIO(sys.stdin.buffer.read()), allow_pickle=False) as inputs:
        for (source, scene) in PINS:
            x = inputs[key_for(source, scene)]
            check(x.dtype == np.float32 and x.ndim == 1 and 2*RATE <= len(x) <= 10*RATE,
                  "輸入取樣不符。")
            all_signals[key_for(source, scene)] = x
            # Same tail allowance as the current reference render(), always 416 per call.
            padded = np.pad(x, (0, (-len(x)) % 832 + 832))
            for role in ROLES:
                stream = live.Stream(session, live.PITCH[role], role)
                expected_dc = (-12 * (1.05 if role == ROLES[1] else 1.4)) + TRIMS[role]
                check(stream.n == BLOCK and abs(20*math.log10(stream.timbre.eq[0])-expected_dc) < 0.001,
                      "請核對最新變聲 EQ 與每段取樣數。")
                frames, costs = [], []
                for chunk in padded.reshape(-1, BLOCK):
                    start = time.perf_counter()
                    frames.append(stream.convert(chunk))
                    costs.append((time.perf_counter() - start) * 1000)
                name = key_for(role, scene, source)
                packets[name] = all_signals[name] = np.concatenate(frames)
                timing[name] = live.timings(costs, BLOCK)
    meta = dict(block=BLOCK, rate=RATE, graphSha256=live.REFERENCE_SHA, trimDb=TRIMS,
                mergedGraphSha256=llvc_state.STATE_SHA, pitch={r: live.PITCH[r] for r in ROLES}, timing=timing)
    if similarity:
        if __package__:
            from . import meanvc_engine as vc
        else:
            import meanvc_engine as vc
        encoder = vc.session(physical(vc.DEFAULT), vc.SPEAKER, 1)
        vectors = {}
        for name, samples in all_signals.items():
            v = vc.encode_reference(encoder, samples).flatten().astype(np.float64)
            vectors[name] = v / np.linalg.norm(v)
        meta["speakerSha256"] = vc.PINS[vc.SPEAKER][1]
        meta["cosines"] = {name: {ref: round(float(v @ vectors[ref]), 5)
                                  for ref in inputs_names()} for name, v in vectors.items()}
    # stdout is a private binary pipe. Never persist the voice vectors.
    out = io.BytesIO()
    np.savez(out, metadata=json.dumps(meta, allow_nan=False), **packets)
    sys.stdout.buffer.write(out.getvalue())


def inputs_names():
    return [key_for(*key) for key in PINS]


def convert(signals, similarity, timeout=CONVERT_TIMEOUT):
    check(not isinstance(timeout, bool) and isinstance(timeout, (int, float)) and
          0 < timeout <= 3600 and math.isfinite(timeout), "Invalid conversion timeout")
    buf = io.BytesIO()
    np.savez(buf, **signals)
    command = [str(physical(PYTHON)), "-B", "-X", "utf8", "-c",
               f"import whole_handoff as h; h.infer({bool(similarity)})"]
    result = subprocess.run(command, cwd=Path(__file__).parent, input=buf.getvalue(),
                            stdout=subprocess.PIPE, check=True, timeout=timeout)
    with np.load(io.BytesIO(result.stdout), allow_pickle=False) as output:
        meta = json.loads(str(output["metadata"]))
        waves = {name: output[name] for name in meta["timing"]}
    return meta, waves


def _polyphase_bank(num_phases, taps_per_phase, cutoff, beta=6.5):
    def i0(v):
        s, term, half = 1.0, 1.0, v * 0.5
        for k in range(1, 21):
            r = half / k
            term *= r * r
            s += term
            if term < 1e-15 * s:
                break
        return s

    bank = np.zeros((num_phases, taps_per_phase), dtype=np.float64)
    center = (taps_per_phase - 1) * 0.5
    half_w = (taps_per_phase + 1) * 0.5
    i0_beta = i0(beta)
    for p in range(num_phases):
        frac = p / num_phases
        for k in range(taps_per_phase):
            dist = k - center - frac
            arg = 2.0 * cutoff * dist
            sinc = 1.0 if abs(arg) < 1e-12 else math.sin(math.pi * arg) / (math.pi * arg)
            u = dist / half_w
            win = i0(beta * math.sqrt(1.0 - u * u)) / i0_beta if abs(u) < 1.0 else 0.0
            bank[p, k] = sinc * win
        s = float(np.sum(bank[p]))
        if abs(s) > 1e-12:
            bank[p] /= s
    return bank


def worklet_input(x):
    # Mirror voiceWorklet.js 48 kHz -> 16 kHz windowed-sinc polyphase FIR (72 taps, fc=6800 Hz).
    h = _polyphase_bank(1, 72, 6800.0 / STAGE)[0]
    padded = np.pad(x.astype(np.float64), (71, 0))
    n_out = len(x) // 3
    idx = (np.arange(n_out) * 3 + 2)[:, None] + 71 - np.arange(72)[None, :]
    return (padded[idx] @ h).astype(np.float32)


def worklet_output(x):
    # Mirror voiceWorklet.js 16 kHz -> 48 kHz 3-phase windowed-sinc polyphase FIR (24 taps/phase).
    bank = _polyphase_bank(3, 24, 6800.0 / RATE)
    padded = np.pad(x.astype(np.float64), (23, 0))
    n = len(x)
    idx = (np.arange(n) + 23)[:, None] - np.arange(24)[None, :]
    windows = padded[idx]
    out = np.empty((n, 3), dtype=np.float64)
    out[:, 0] = windows @ bank[2]
    out[:, 1] = windows @ bank[1]
    out[:, 2] = windows @ bank[0]
    return out.ravel().astype(np.float32)


def cosine_stats(name, role, scene, cosines):
    # Leave the entire sentence out on BOTH sides of the comparison.
    def score(voice):
        values = [cosines[name][key_for(voice, s)] for s in LINES if s != scene]
        return round(sum(values)/len(values), 5)
    same, different = score(role), score(other(role))
    return dict(target=same, opposite=different, margin=round(same-different, 5))


def level_target(rows):
    # A single target across all 18 clips, including different input voices.
    return min([-23.] + [r["lufs"] - r["estimatedTruePeakDb"] - 1.5 for r in rows])


def fixed_preview(clip):
    """Predicted level difference before compression, never a live gain command."""
    gain = FIXED_DB[clip["target"]] if clip["source"] is not None else 0.
    return dict(fixedGainDb=gain, fixedPeakDb=round(clip["estimatedTruePeakDb"]+gain, 4),
                fixedDeltaLu=round(clip["deltaLu"]+gain, 3) if clip["source"] is not None else None)


def pitch_and_onset(x):
    """Short-lag YIN on 16 kHz voiced frames. Pitch range is descriptive only."""
    energy = np.mean(x[:len(x)//80*80].reshape(-1, 80)**2, axis=1)
    on = energy > 10**(-42/10)
    sustained = np.flatnonzero(on[1:] & on[:-1])
    onset = int(sustained[0])*5 if len(sustained) else None
    # 30 ms integration plus up to 14.4 ms of context, 10 ms hop.
    n, max_lag = 480, 230
    frames = np.lib.stride_tricks.sliding_window_view(x, n + max_lag)[::160].astype(float)
    frames = frames[np.mean(frames[:, :n]**2, axis=1) > 10**(-42/10)]
    if not len(frames):
        return None, onset
    power = np.pad(np.cumsum(frames**2, axis=1), ((0, 0), (1, 0)))
    corr = np.fft.irfft(np.fft.rfft(frames, 1024) *
                        np.conj(np.fft.rfft(frames[:, :n], 1024)))[:, 1:max_lag+1]
    diff = np.maximum(0, power[:, n:n+1] + power[:, n+1:] - power[:, 1:max_lag+1] - 2*corr)
    cmnd = diff * np.arange(1, max_lag+1) / np.maximum(1e-12, np.cumsum(diff, axis=1))
    mid = cmnd[:, 1:-1]
    low = (mid < .2) & (mid <= cmnd[:, :-2]) & (mid < cmnd[:, 2:])
    low[:, :30] = False   # first eligible lag is 32 samples (500 Hz)
    idx = np.flatnonzero(low.any(axis=1))
    if len(idx) < 8:
        return None, onset
    j = np.argmax(low[idx], axis=1) + 1
    l, m, r = (cmnd[idx, j+k] for k in (-1, 0, 1))
    lag = j + 1 + .5*(l-r) / np.maximum(l+r-2*m, 1e-12)
    a, b, c = map(float, np.percentile(RATE / lag, [10, 50, 90]))
    return dict(voicedFrames=len(idx), p10Hz=round(a, 1), p50Hz=round(b, 1),
                p90Hz=round(c, 1), spanSemitones=round(12 * math.log2(c/a), 2)), onset


def audio_tools():
    global np, mix
    if __package__:
        from . import expressive_compare as comparison
    else:
        import expressive_compare as comparison
    comparison.audio_tools()
    np, mix = comparison.np, comparison.mix


def wav(x, rate):
    f = io.BytesIO()
    mix.sf.write(f, x, rate, format="WAV", subtype="FLOAT")
    return f.getvalue()


def measure(x, meter):
    check(x.ndim == 1 and np.all(np.isfinite(x)) and 0 < np.max(np.abs(x)) <= 1,
          "聲音數值超出範圍或無聲。")
    level = float(meter.integrated_loudness(x.astype(float)))
    check(math.isfinite(level), "聲音低於量度範圍。")
    f0, onset = pitch_and_onset(worklet_input(x))
    return dict(durationMs=round(len(x)*1000/STAGE, 2), onsetMs=onset, f0=f0,
                lufs=round(level, 4), estimatedTruePeakDb=round(mix.true_peak(x.astype(float)), 4))


def prepare(raw, rows):
    dry = {}
    for k, data in raw.items():
        samples, rate = mix.sf.read(io.BytesIO(data), dtype="float32")
        check(rate == 24000 and samples.ndim == 1 and len(samples) == rows[k]["durationMs"] * 24,
              "示範取樣率或長度不符。")
        # Approximate decodeAudioData's resampling before simulating the worklet.
        dry[key_for(*k)] = mix.resample_poly(samples, 2, 1).astype(np.float32)
    return dry


def collect(dry, wet, model):
    meter = mix.pyln.Meter(STAGE)
    clips, audio, originals = {}, {}, {}
    # Analyse all six dry clips first, so both timing and level references exist.
    for source in (None, *ROLES):
        for role, scene in PINS:
            name = key_for(role, scene, source)
            y = dry[name] if source is None else worklet_output(wet[name])
            stats = measure(y, meter)
            audio[name] = wav(y, STAGE)
            clip = dict(target=role, scene=scene, source=source, sha256=digest(audio[name]), **stats)
            if source is not None:
                # The same-scene target is the level reference. The input is the timing reference.
                prepared = clips[key_for(role, scene)]
                original = clips[key_for(source, scene)]
                clip["deltaLu"] = round(clip["lufs"] - prepared["lufs"], 3)
                a, b = clip["onsetMs"], original["onsetMs"]
                clip["onsetDeltaMs"] = None if a is None or b is None else a - b
                originals[name] = wav(wet[name], RATE)
                clip["wet16Sha256"] = digest(originals[name])
            if "cosines" in model:
                clip["similarity"] = cosine_stats(name, role, scene, model["cosines"])
            clips[name] = clip
    target = round(level_target(clips.values()), 4)
    for clip in clips.values():
        gain = round(target - clip["lufs"], 4)
        clip.update(matchedGainDb=gain, matchedPeakDb=round(clip["estimatedTruePeakDb"]+gain, 4))
        clip.update(fixed_preview(clip))
    return clips, target, audio, originals


def page(report, audio):
    template = Path(__file__).with_suffix(".html").read_text(encoding="utf-8")
    payload = dict(report=report, audio={name: base64.b64encode(b).decode() for name, b in audio.items()})
    encoded = json.dumps(payload, ensure_ascii=False, allow_nan=False).replace("<", "\\u003c")
    return template.replace("__WHOLE_DATA__", encoded)


def _replace_with_retry(src, dst, retries=8, delay=0.02):
    publishing = src.is_dir()
    for attempt in range(retries + 1):
        if publishing and (dst.exists() or dst.is_symlink()):
            raise FileExistsError(dst)
        try:
            os.replace(src, dst)
            return
        except OSError as error:
            transient = (isinstance(error, PermissionError) or
                         getattr(error, "winerror", None) in (5, 32) or
                         error.errno in (errno.EACCES, errno.EPERM, errno.EBUSY))
            if not transient or attempt == retries:
                raise
            time.sleep(delay)


def _atomic_write(path, data):
    temp = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False) as stream:
            temp = Path(stream.name)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        _replace_with_retry(temp, path)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def build(out, similarity):
    out = destination(out)
    stage = stage_settings()
    rows, raw, manifest = sources()
    audio_tools()
    dry = prepare(raw, rows)
    model, wet = convert({k: worklet_input(x) for k, x in dry.items()}, similarity)
    clips, target, audio, originals = collect(dry, wet, model)
    report = dict(format="whole-handoff-v1", synthetic=True, source=VERSION, manifestSha256=manifest,
                  sources={key_for(*k): v for k, v in rows.items()}, references=references(rows),
                  compensation=dict(targetsDb=FIXED_DB, comparisonOnly=True, forcedCompressor=True),
                  lines=LINES, matchedLufs=target, stage=stage, llvc=model, clips=clips)
    html = page(report, audio)
    staging = None
    try:
        staging = Path(tempfile.mkdtemp(prefix=f".{out.name}.tmp-", dir=out.parent))
        for folder, files in (("stage48", audio), ("wet16", originals)):
            (staging / folder).mkdir()
            for name, content in files.items():
                _atomic_write(staging / folder / (name + ".wav"), content)
        metrics = json.dumps(report, indent=2, ensure_ascii=False, allow_nan=False)
        _atomic_write(staging / "metrics.json", metrics.encode("utf-8"))
        _atomic_write(staging / "review.html", html.encode("utf-8"))
        if out.exists() or out.is_symlink():
            raise FileExistsError(out)
        _replace_with_retry(staging, out)
    except BaseException:
        if staging is not None:
            shutil.rmtree(staging, ignore_errors=True)
        raise
    for role in ROLES:
        ref = report["references"]["roles"][role]
        print(role, "shared:", ref["shared"], "anchor:", ref["anchorScene"])
    print(f"六句合成示範、十二段 LLVC，配平至 {target:.2f} LUFS。")
    print(out / "review.html")


if __name__ == "__main__":
    _configure_utf8_stdio()
    for env in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
        os.environ[env] = "1"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ART / "whole-handoff-02")
    parser.add_argument("--similarity", action="store_true", help="Measure synthetic timbre similarity offline")
    args = parser.parse_args()
    try:
        build(args.out, args.similarity)
    except (ValueError, TypeError, OSError, KeyError, ImportError,
            subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f"未能製作試聽頁 · {error}\n")
