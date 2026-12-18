"""Offline comparison of CosyVoice 3 INT8 and the six fixed, synthetic Cantonese demo lines."""
import argparse
import errno
from array import array
import hashlib
import importlib.util
import io
import json
import math
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
import wave

if __package__:
    from . import offline_audio_utils as h
else:
    import offline_audio_utils as h

MODEL = h.ART / "cosy3-int8"
REPOSITORY = "moonbox-dev/Fun-CosyVoice3-0.5B-2512-ONNX"
REVISION = "a5117fc99f951945b756191b7400727a48ba8392"
FORMAT = "cosy3-pilot-v1"
FILES = {
    "campplus.onnx": "a6ac6a63997761ae2997373e2ee1c47040854b4b759ea41ec48e4e42df0f4d73",
    "decoder.onnx": "a99aae751f62ca4ea4049072803b3fd53fcca7515a343e79d69db9bfcce1a74a",
    "decoder.onnx.data": "d172d87715458394b4612beaa51b5cfda2938e0a119c3a76fe3c8f8b5277484f",
    "f0_predictor.npz": "019d7d5485142cba4f8ccdc80353cbf520178733e654fb1b97ca00b502959a6f",
    "flow_encoder.onnx": "db70cb6b93374a7a3cef40a1e81a2448ea9376e86d90465404277680d89abab6",
    "flow_estimator.onnx": "0c63855946752ec002d1da83a8586420bf0140bf3b0e4d502174b86a43602cfb",
    "flow_noise.npy": "1d0e8fbe97963e2e09e2ab444f6bd4c366d99127451894a79e3d6597f72af144",
    "hift.onnx": "539b2813b28cbd89366f7971b0bb8a5223e1ba50cef31d4cdfc7b4d804ea6f5f",
    "lm_head.onnx": "b2a2a452902c629aa97acbe77b916b65b8ff9099aa167ad918a814126df912e6",
    "mel80_24k.npy": "4f1aed49678ece722a2b52398f9b3fb5af0b9198a467672f8ab2f2f2c812d643",
    "pipeline.py": "4e50186a8f9acc82bdcad4f5cee7b53028d0d3a88992abf153ea4a8268c49fe4",
    "speech_embed.onnx": "ec4fa58e761a8ae62e359cc9dc849d55a3a33d4670bcf29436ea61cebe525f9b",
    "speech_tokenizer_v3.onnx": "23236a74175dbdda47afc66dbadd5bcb41303c467a57c261cb8539ad9db9208d",
    "text_embed.onnx": "f4adfc639d511dcf7528793877d6f2aee5d86f98548bd55ac014d2833a0e21b8",
    "tokenizer.json": "caa0dadcb8c40c79a3244aaf290492e298a49c5c25e0db16cad12f2f8ff639c5",
    "whisper_mel128.npy": "364239f8b5656333ee20fe4a550e72045ca5bbf4106195d523a5f1b2f956e24f"
}
MOOD = {
    "countdown":"请用广东话表达，先期待地发问，倒数逐步加重语气，最后兴奋地宣布。",
    "congrats":"请用广东话表达，带着微笑，开心真诚地祝贺大家。",
    "bonus_hype":"请用广东话表达，先惊喜地道谢，再兴奋地向台下提问。",
}
STYLES = ("directed", "cantonese", "reference", "hk")
# Keep the user-facing Traditional Chinese transcript intact. Give the
# Cantonese instruction a normalized reading in the model's script.
READINGS = {
    "countdown": "大家准备好未？三！二！一！开奖！",
    "congrats": "恭喜晒！掌声鼓励一下各位得奖同事！",
    "bonus_hype": "哇！多谢特别加码！全场掌声同欢呼声喺边度呀？",
}


def _configure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8")
            except (AttributeError, OSError, ValueError):
                pass


DRIVE_REMOTE = 4


def _win_drive_type(root: str):
    if os.name != "nt":
        return None
    try:
        import ctypes
        return int(ctypes.windll.kernel32.GetDriveTypeW(root))
    except (AttributeError, OSError, ValueError):
        return None


def _is_remote_path(path: Path) -> bool:
    raw = str(path)
    drive = path.drive
    if raw.startswith("\\\\") or raw.startswith("//") or drive.startswith("\\\\"):
        return True
    if not drive:
        return False
    root = drive if drive.endswith("\\") else drive + "\\"
    return _win_drive_type(root) == DRIVE_REMOTE


def _has_symlink_component(path: Path) -> bool:
    for candidate in (path, *path.parents):
        try:
            if candidate.is_symlink():
                return True
        except OSError:
            return True
    return False


def _retry_locked(operation, source, target):
    for attempt in range(5):
        try:
            return operation(source, target)
        except OSError as exc:
            transient = (getattr(exc, "winerror", None) in (5, 32)
                         or exc.errno in (errno.EACCES, errno.EBUSY))
            if not transient or attempt == 4:
                raise
            time.sleep(.05 * (attempt + 1))


def _publish_dir_exclusive(staging, out, exists_msg):
    def rename_new(source, target):
        h.check(not target.exists() and not target.is_symlink(), exists_msg)
        os.rename(source, target)

    try:
        _retry_locked(rename_new, staging, out)
    except OSError as exc:
        if isinstance(exc, (FileExistsError, IsADirectoryError)) or exc.errno == errno.ENOTEMPTY:
            raise ValueError(exists_msg) from exc
        raise


def _write_synced(path, data):
    with path.open("xb") as handle:
        handle.write(data)
        handle.flush()
        os.fsync(handle.fileno())


def reference(voice, scene):
    # Keep the same synthetic speaker but never feed the evaluation line back to the model.
    first = "congrats" if voice == h.ROLES[0] else "countdown"
    return first if scene != first else ("countdown" if first == "congrats" else "congrats")


def _require_local(path, message="Use a local non-symlink path"):
    raw = Path(path)
    h.check(not _is_remote_path(raw), message)
    path = raw.absolute()
    h.check(not _is_remote_path(path) and not _has_symlink_component(path), message)
    return path


def check_models():
    _require_local(MODEL)
    for name, expected in FILES.items():
        path = _require_local(MODEL / name)
        h.check(path.resolve() == path and path.is_file(), f"Missing local CosyVoice file {name}")
        with path.open("rb") as f:
            h.check(hashlib.file_digest(f, "sha256").hexdigest() == expected, f"Changed CosyVoice file {name}")


def engine(threads):
    # Only import the verified pipeline from this pinned distribution.
    check_models()
    spec = importlib.util.spec_from_file_location("cosy3_local", MODEL / "pipeline.py")
    pipeline = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(pipeline)

    class Directed(pipeline.CosyVoice3):
        instruction = None

        def lm(self, text_ids, prompt_ids, prompt_tokens, rng):
            # Match CosyVoice frontend_instruct2. Preserve the reference for
            # the flow model only. The language model gets no speech tokens.
            if self.instruction:
                prompt_ids = self.ids("You are a helpful assistant. " + self.instruction + "<|endofprompt|>")
                prompt_tokens = []
            return super().lm(text_ids, prompt_ids, prompt_tokens, rng)

    return Directed(str(MODEL), provider="cpu", threads=threads)


def destination(path):
    h.check(not _is_remote_path(h.ART), "Use a local output folder")
    path = h.physical(_require_local(path))
    h.check(path.parent == h.ART and
            re.fullmatch("cosy3-demo-[a-zA-Z0-9_-]+", path.name), "Use artifacts/cosy3-demo-<run>")
    return path


def line(voice, scene, style, seed):
    anchor = reference(voice, scene)
    hint = {"directed":MOOD[scene], "cantonese":"请用广东话表达。",
            "reference":None, "hk":"请用广东话表达。"}[style]
    record = dict(voiceId=voice, scene=scene, anchor=anchor, anchorSha256=h.PINS[voice, anchor],
                  text=h.LINES[scene], referenceSha256=h.PINS[voice, scene], style=style, seed=seed,
                  instruction=hint, path=f"{voice}-{scene}.wav")
    if style == "hk":
        record["reading"] = READINGS[scene]
    return record


def examine(data):
    with wave.open(io.BytesIO(data), "rb") as wav:
        frames = wav.getnframes()
        h.check((wav.getsampwidth(), wav.getframerate(), wav.getnchannels()) == (2, 24000, 1)
                and 10800 <= frames <= 480000, "Invalid or incomplete synthetic speech")
        samples = array("h", wav.readframes(frames))
        if sys.byteorder == "big":
            samples.byteswap()
        h.check(len(samples) == frames and max(samples) - min(samples) > 160,
                "Incomplete or silent synthetic speech")
    return dict(sha256=h.digest(data), durationMs=round(frames/24))


def valid_seconds(seconds):
    return type(seconds) in (float, int) and seconds >= 0 and (type(seconds) is int or math.isfinite(seconds))


def load_verified(folder):
    return _verify_folder(destination(folder))


def _verify_folder(folder: Path):
    doc = json.loads(h.bounded(folder/"manifest.json", 32768))
    h.check(isinstance(doc, dict) and set(doc) == {"format","synthetic","model","revision","source",
            "threads","loadSec","clips","id"} and type(doc["threads"]) is int and doc["threads"] in (2,3,4)
            and valid_seconds(doc["loadSec"]) and isinstance(doc["clips"], list), "Unexpected CosyVoice manifest")
    body = {key:v for key,v in doc.items() if key != "id"}
    h.check(doc["id"] == h.digest(json.dumps(body, sort_keys=True, allow_nan=False).encode())
            and doc["synthetic"] is True and doc["format"] == FORMAT and doc["model"] == REPOSITORY
            and doc["revision"] == REVISION and doc["source"] == h.sources()[2], "Unverified CosyVoice source")
    remaining = set(h.PINS)
    for rec in doc["clips"]:
        voice, scene = rec["voiceId"], rec["scene"]
        h.check((voice, scene) in remaining and rec["style"] in STYLES and type(rec["seed"]) is int and
                0 <= rec["seed"] <= 2147483647, "Duplicate or unknown synthetic line")
        remaining.remove((voice, scene))
        expected = line(voice, scene, rec["style"], rec["seed"])
        data = h.bounded(folder/expected["path"], 1024*1024)
        h.check(rec == {**expected, **examine(data), "seconds":rec["seconds"]} and
                valid_seconds(rec["seconds"]), "Unexpected CosyVoice job or audio")
    h.check(len(remaining) < len(h.PINS), "Empty selection")
    return doc


def render(args):
    out = destination(args.out)
    h.check(not out.exists(), "Choose a new output folder")
    _, sources, manifest = h.sources()
    jobs = [line(v,s,args.style,args.seed) for v,s in h.PINS
            if (not args.voice or v == args.voice) and (not args.scene or s == args.scene)]
    h.check(0 <= args.seed <= 2147483647 and jobs, "Check the seed and selection")
    if args.dry_run:
        print(json.dumps(jobs, ensure_ascii=False))
        return
    for k in ("OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "OMP_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
        os.environ[k] = "1"
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    extra = _require_local(h.ART / "cosy3-deps")
    if extra.is_dir():
        sys.path.append(str(extra))
    import numpy as np
    import soundfile as sf
    start = time.perf_counter()
    model = engine(args.threads)
    doc = dict(format=FORMAT, synthetic=True, model=REPOSITORY, revision=REVISION, source=manifest,
               threads=args.threads, loadSec=round(time.perf_counter()-start, 3), clips=[])
    h.check(valid_seconds(doc["loadSec"]), "Invalid model load timing")
    out.parent.mkdir(parents=True, exist_ok=True)
    staging = None
    published = False
    try:
        staging = Path(tempfile.mkdtemp(prefix=f".{out.name}.staging-", dir=str(out.parent)))
        for item in jobs:
            voice, prompt = item["voiceId"], item["anchor"]
            x, rate = sf.read(io.BytesIO(sources[voice, prompt]), dtype="float32")
            h.check(x.size > 0 and bool(np.isfinite(x).all()) and rate > 0, "Invalid anchor audio")
            start = time.perf_counter()
            model.instruction = item["instruction"]
            print("Rendering", voice, item["scene"], args.style, flush=True)
            y, sr = model(item.get("reading", item["text"]), x, rate, h.LINES[prompt], seed=args.seed)
            elapsed = round(time.perf_counter()-start, 3)
            y = np.asarray(y)
            h.check(sr == 24000 and y.ndim == 1 and y.size > 0 and bool(np.isfinite(y).all()), "Invalid synthesis")
            peak = float(np.max(np.abs(y)))
            h.check(math.isfinite(peak) and peak > .005, "Invalid synthesis")
            h.check(valid_seconds(elapsed), "Invalid synthesis timing")
            scale = max(1.0, peak / .97)
            scaled = y / scale
            h.check(math.isfinite(scale) and bool(np.isfinite(scaled).all()), "Invalid synthesis")
            f = io.BytesIO()
            sf.write(f, scaled, sr, format="WAV", subtype="PCM_16")
            audio = f.getvalue()
            rec = dict(**item, **examine(audio), seconds=elapsed)
            _write_synced(staging / item["path"], audio)
            print(item["path"], rec["durationMs"], "ms in", elapsed, "s", flush=True)
            doc["clips"].append(rec)
        doc["id"] = h.digest(json.dumps(doc, sort_keys=True, allow_nan=False).encode())
        manifest_bytes = json.dumps(doc, ensure_ascii=False, indent=2, allow_nan=False).encode("utf-8")
        _write_synced(staging / "manifest.json", manifest_bytes)
        _verify_folder(staging)
        _publish_dir_exclusive(staging, out, "Choose a new output folder")
        published = True
    except BaseException:
        if staging is not None and not published:
            shutil.rmtree(staging, ignore_errors=True)
        raise
    print("Verified", len(load_verified(out)["clips"]), "lines")


def main(argv=None):
    _configure_utf8_stdio()
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out", default=h.ART / "cosy3-demo-01", type=Path)
    p.add_argument("--voice", choices=h.ROLES)
    p.add_argument("--scene", choices=h.LINES)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--threads", type=int, choices=(2,3,4), default=3)
    p.add_argument("--style", choices=STYLES, default="directed")
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args(argv)
    try:
        render(args)
    except (KeyError, TypeError, ValueError, OSError, RuntimeError, wave.Error, EOFError, ImportError) as e:
        p.error(str(e))


if __name__ == "__main__":
    _configure_utf8_stdio()
    main()
