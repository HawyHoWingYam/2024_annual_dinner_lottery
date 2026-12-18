"""Offline production helper for the VoxCPM2 Python API. No downloads or playback."""

import argparse
import errno
import hashlib
import io
import secrets
import wave
import tempfile
import time
from contextlib import redirect_stderr, redirect_stdout, suppress
import json
import os
import re
from pathlib import Path
from types import SimpleNamespace


ANCHORS = {
    "female_lively": "香港粵語，成年女聲，清澈明亮，親切有笑意，口齒清晰",
    "female_warm": "香港粵語，成年女聲，溫潤中音，大方親切，口齒清晰",
    "male_host": "香港粵語，成年男聲，清楚爽朗，中低音，親切自然",
}
ANCHOR_LINE = "大家好呀！今晚一齊食餐好嘅，仲有禮物等緊大家。準備好未？"
ID = re.compile("[a-f0-9]{64}")


def checked(ok, message):
    if not ok:
        raise ValueError(message)


def read(path, limit):
    checked(not path.is_symlink() and path.is_file() and 0 < path.stat().st_size <= limit,
            "Missing, linked or oversized production file")
    return path.read_bytes()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def verify_wav_bytes(data: bytes):
    try:
        with wave.open(io.BytesIO(data), "rb") as wav:
            channels, width, rate, count, compression, _ = wav.getparams()
            checked(compression == "NONE" and channels == 1 and width == 2
                    and 8000 <= rate <= 96000 and count > 0, "Invalid WAV format")
            frames = wav.readframes(count)
            checked(len(frames) == count * channels * width and wav.readframes(1) == b"",
                    "Invalid WAV payload length")
            checked(any(frames), "Silent WAV")
    except (wave.Error, EOFError, RuntimeError) as exc:
        raise ValueError("Malformed WAV") from exc


def audio_sha(path):
    data = read(path, 16 * 1024**2)
    verify_wav_bytes(data)
    return sha(data)


def _replace_with_retry(src: Path, dst: Path, retries: int = 8, delay: float = 0.02):
    try:
        for attempt in range(retries + 1):
            try:
                return os.replace(src, dst)
            except OSError as exc:
                transient = (isinstance(exc, PermissionError) or getattr(exc, "winerror", None) in (5, 32)
                             or exc.errno in (errno.EACCES, errno.EPERM, errno.EBUSY))
                if not transient or attempt == retries:
                    raise
                time.sleep(delay * (attempt + 1))
    finally:
        src.unlink(missing_ok=True)


def _require_absent(dst):
    if dst.exists() or dst.is_symlink():
        raise FileExistsError(dst)


def _staged_path(parent, stem):
    path = parent / f"{stem}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    _require_absent(path)
    return path


def _publish_exclusive(tmp: Path, dst: Path):
    try:
        _require_absent(dst)
        try:
            os.link(tmp, dst)
        except OSError as exc:
            if exc.errno not in (errno.EPERM, errno.ENOSYS, errno.EXDEV, errno.EOPNOTSUPP):
                raise
            _require_absent(dst)
            _replace_with_retry(tmp, dst)
    finally:
        tmp.unlink(missing_ok=True)


def _write_json(path, record, publish):
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", newline="\n",
                                         dir=path.parent, suffix=".tmp", delete=False) as out:
            tmp = Path(out.name)
            json.dump(record, out, ensure_ascii=False, allow_nan=False)
            out.flush()
            os.fsync(out.fileno())
        publish(tmp, path)
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def write_json(path, record):
    _require_absent(path)
    _write_json(path, record, _publish_exclusive)


def write_json_atomic(path, record):
    _write_json(path, record, _replace_with_retry)


def plan(work):
    rows = json.loads(read(work/"render.json", 64 * 1024**2))
    checked(isinstance(rows, list) and rows, "Missing rendering jobs")
    seen = set()
    for row in rows:
        checked(isinstance(row, dict) and all(isinstance(row.get(k), str) for k in
                ("takeId", "voiceId", "personality", "emotion", "instruction", "text"))
                and ID.fullmatch(row["takeId"]) and row["takeId"] not in seen
                and row["voiceId"] in ANCHORS and row["text"].strip()
                and isinstance(row.get("chunks"), list)
                and all(isinstance(c, dict) and isinstance(c.get("text"), str)
                        and c.get("lang") in ("yue", "ja", "en") for c in row["chunks"]),
                "Invalid rendering job")
        seen.add(row["takeId"])
    return rows


def origin(work):
    """Check the pair produced by prepare, without parsing the underlying roster."""
    doc = json.loads(read(work/"render-origin.json", 32768))
    checked(isinstance(doc, dict) and "batch" in doc and isinstance(doc.get("batch"), (dict, type(None)))
            and isinstance(doc.get("renderId"), str) and doc.get("format") == "voice-render-1" and re.fullmatch("[0-9a-f]{32}", doc["renderId"])
            and doc.get("jobsSha256") == sha(read(work/"jobs.json", 64 * 1024**2))
            and doc.get("renderSha256") == sha(read(work/"render.json", 64 * 1024**2)),
            "Work or rendering plan changed. Prepare a new workspace.")
    return doc


def anchors_for(work, voices):
    values = {v:audio_sha(work/"anchors"/(v+".wav")) for v in voices}
    checked(len(set(values.values())) == len(values), "Voices require distinct reference recordings")
    return values


def receipt(batch_sha, row, anchor_sha, wav_sha):
    return dict(format="voice-take-1", batchSha256=batch_sha, takeId=row["takeId"],
                voiceId=row["voiceId"], personality=row["personality"], emotion=row["emotion"],
                textSha256=sha(row["text"].encode()), instructionSha256=sha(row["instruction"].encode()),
                anchorSha256=anchor_sha, sha256=wav_sha)


def pending_rows(work, rows, batch):
    """Never treat an interrupted write or an unrelated recording as a completed take."""
    receipts = work/"render-receipts"
    if batch is None:
        checked(not receipts.exists() and not receipts.is_symlink(), "Incomplete rendering batch")
    elif receipts.exists() or receipts.is_symlink():
        checked(receipts.is_dir() and not receipts.is_symlink(), "Incomplete rendering batch")
    batch_sha = sha(read(work/"render-origin.json", 32768))
    pending = []
    for row in rows:
        file = work/"takes"/(row["takeId"]+".wav")
        proof = receipts/(row["takeId"]+".json")
        sidecar = file.with_suffix(".segments.json")
        checked(not sidecar.is_symlink() and not file.with_suffix(".mp3").exists() and not file.is_symlink() and not proof.is_symlink(),
                "Use an independent workspace for external audio")
        if not file.exists() and not proof.exists() and not sidecar.exists():
            pending.append(row)
            continue
        try:
            wav_sha = audio_sha(file)
            valid = batch and json.loads(read(proof, 4096)) == receipt(
                batch_sha, row, batch["anchors"][row["voiceId"]], wav_sha)
            if valid and sidecar.exists():
                metadata = json.loads(read(sidecar, 16 * 1024**2))
                valid = isinstance(metadata, dict) and metadata.get("sha256") == wav_sha
        except (ValueError, OSError, KeyError, TypeError):
            valid = False
        checked(valid, "Unverified or changed WAV. Check the original take and its receipt: "+row["takeId"])
    return pending


REMOTE_PATH_RE = re.compile(r"^(?:[\\/]{2}|[a-zA-Z][\w+.-]+:)")


def local_model_dir(value):
    checked(value and not REMOTE_PATH_RE.match(str(value)), "Offline --model-dir requires a local path, not URL or UNC")
    directory = Path(value)
    checked(directory.is_dir(), "Offline --model-dir directory does not exist")
    checked((directory/"config.json").is_file(), "Offline --model-dir is missing config.json")
    return directory.resolve()


def load_engine(args):
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
                      MODELSCOPE_CACHE=os.environ.get("MODELSCOPE_CACHE", ""))
    directory = local_model_dir(args.model_dir)
    try:
        import numpy as np
        import soundfile as sf
        from voxcpm import VoxCPM
    except (ImportError, OSError) as exc:
        package = getattr(exc, "name", None) or "numpy, soundfile or voxcpm"
        raise RuntimeError(f"Install or repair the offline Python dependency: {package}") from None

    try:
        model = VoxCPM.from_pretrained(str(directory), device=args.device, optimize=False,
                                       local_files_only=True, load_denoiser=False)
        rate = model.tts_model.sample_rate
    except Exception:
        raise RuntimeError("Offline VoxCPM load failed. Check local assets in --model-dir, package version and device.") from None

    def synthesize(text, instruction, key, ref=None):
        seed = int(hashlib.sha256(key.encode()).hexdigest()[:7], 16)
        try:
            # Some model versions echo the prompt in progress or error output.
            with open(os.devnull, "w", encoding="utf-8") as sink, redirect_stdout(sink), redirect_stderr(sink):
                audio = model.generate(
                    text=f"({instruction}){text}",
                    reference_wav_path=str(ref) if ref else None,
                    cfg_value=2.0, inference_timesteps=10, normalize=False, denoise=False, seed=seed,
                )
        except Exception:
            raise RuntimeError("Offline VoxCPM generation failed. Check local assets and device.") from None
        signal = np.asarray(audio, dtype=np.float32).reshape(-1)
        if len(signal) < 0.08 * rate or len(signal) > 120 * rate or not np.all(np.isfinite(signal)):
            raise ValueError("Check generated duration or samples")
        peak = np.max(np.abs(signal))
        if peak < 0.0001:
            raise ValueError("Empty recording")
        return signal * min(1.0, 0.95 / peak)

    def write_wav(file, signal):
        _require_absent(file)
        tmp = None
        try:
            with tempfile.NamedTemporaryFile(dir=file.parent, suffix=".tmp", delete=False) as out:
                tmp = Path(out.name)
            with sf.SoundFile(tmp, mode="w", samplerate=rate, channels=1, subtype="PCM_16", format="WAV") as target:
                target.write(signal)
            _publish_exclusive(tmp, file)
        finally:
            if tmp is not None:
                tmp.unlink(missing_ok=True)

    return SimpleNamespace(rate=rate, synthesize=synthesize, write_wav=write_wav, concatenate=np.concatenate)


def run(args):
    work = args.work.absolute()
    takes, anchors, receipts = work/"takes", work/"anchors", work/"render-receipts"
    checked(not work.drive.startswith("\\\\") and work.resolve() == work and takes.is_dir() and
            all(not p.is_symlink() and p.resolve() == p for p in (takes, anchors, receipts)),
            "Use a local, newly prepared work directory")
    checked(0 <= args.seed <= 2147483647 and (args.limit is None or args.limit >= 0), "Invalid seed or limit")
    rows = plan(work)
    voices = sorted({row["voiceId"] for row in rows})
    if not (work/"render-origin.json").is_file():
        checked(not receipts.exists(), "Rendering batch is missing its origin record")
        checked(args.dry_run, "Legacy workspace. Keep it for review and prepare a new version before rendering.")
        print(f"{len(rows)} legacy takes, no rendering receipts. Prepare a new version before rendering.")
        return
    doc = origin(work)
    batch = doc["batch"]
    if batch is not None:
        checked(batch and batch.get("anchors") == anchors_for(work, voices),
                "Voice references changed. Prepare a new workspace.")
    pending = pending_rows(work, rows, batch)
    print(f"{len(rows)} takes, {len(pending)} pending, {len(voices)} voices")
    if args.dry_run and not args.model_dir:
        return
    checked(args.model_dir, "Supply --model-dir with already downloaded VoxCPM2 assets")
    # A locally cached model snapshot may link to its own configuration blob.
    config = (local_model_dir(args.model_dir)/"config.json").resolve()
    settings = dict(seed=args.seed, splitLanguages=args.split_languages,
                    configSha256=sha(read(config, 4*1024**2)))
    if batch is not None:
        checked(all(batch.get(k) == v for k,v in settings.items()), "Model configuration, seed or language mode changed")
        if not args.dry_run:
            receipts.mkdir(exist_ok=True)
        if args.anchors_only or not pending:
            return
    if args.dry_run:
        return
    engine = load_engine(args)
    rate, synthesize, write_wav = engine.rate, engine.synthesize, engine.write_wav
    anchors.mkdir(exist_ok=True)
    for voice in voices:
        ref = anchors / (voice + ".wav")
        checked(not ref.is_symlink(), "Invalid reference audio")
        if ref.exists():
            checked(ref.is_file(), "Invalid reference audio")
            audio_sha(ref)
        else:
            staged_ref = _staged_path(anchors, voice)
            try:
                write_wav(staged_ref, synthesize(ANCHOR_LINE, ANCHORS[voice], f"{voice}:{args.seed}"))
                audio_sha(staged_ref)
                _publish_exclusive(staged_ref, ref)
            finally:
                staged_ref.unlink(missing_ok=True)
    if batch is None:
        # A committed batch with no takes can safely recreate its receipt directory.
        batch_data = dict(**settings, anchors=anchors_for(work, voices))
        batch = doc["batch"] = batch_data
        write_json_atomic(work/"render-origin.json", doc)
        receipts.mkdir(exist_ok=True)
    if args.anchors_only:
        return

    batch_sha = sha(read(work/"render-origin.json",32768))
    for row in pending[:args.limit]:
        ref = anchors / (row["voiceId"] + ".wav")
        anchor_sha = batch["anchors"][row["voiceId"]]
        checked(audio_sha(ref) == anchor_sha, "Voice reference changed during rendering")
        file = takes / (row["takeId"] + ".wav")
        chunks = row["chunks"]
        # A single performance preserves Cantonese prosody. Optional individual
        # calls provide measured language boundaries at the cost of natural joins.
        measured = args.split_languages and len(chunks) > 1 and all(
            any(c.isalnum() for c in block["text"]) for block in chunks
        )
        proof = receipts / (row["takeId"] + ".json")
        sidecar = file.with_suffix(".segments.json")
        _require_absent(file)
        _require_absent(proof)
        if measured:
            _require_absent(sidecar)
        if measured:
            signals, segments, samples = [], [], 0
            for index, chunk in enumerate(chunks):
                language = {"yue": "香港粵語", "en": "English", "ja": "日本語"}[chunk["lang"]]
                instruction = row["instruction"].replace("香港粵語", language, 1)
                signal = synthesize(chunk["text"], instruction, f"{row['takeId']}:{index}:{args.seed}", ref)
                start = round(1000 * samples / rate)
                samples += len(signal)
                segments.append({**chunk, "startMs": start, "endMs": max(start + 1, round(1000 * samples / rate))})
                signals.append(signal)
            signal = engine.concatenate(signals)
        else:
            signal = synthesize(row["text"], row["instruction"], f"{row['takeId']}:{args.seed}", ref)

        staged, published = [], []

        def stage(target):
            tmp = _staged_path(target.parent, row["takeId"][:12])
            staged.append((tmp, target))
            return tmp

        try:
            staged_wav = stage(file)
            write_wav(staged_wav, signal)
            wav_sha = audio_sha(staged_wav)
            checked(audio_sha(ref) == anchor_sha, "Voice reference changed during rendering")
            if measured:
                write_json(stage(sidecar), dict(sha256=wav_sha, timingSource="measured", segments=segments))
            write_json(stage(proof), receipt(batch_sha, row, anchor_sha, wav_sha))
            for tmp, target in staged:
                # A signal can arrive after link/rename but before the call returns.
                # Record identity first so rollback never removes a competing file.
                published.append((target, tmp.stat()))
                _publish_exclusive(tmp, target)
        except BaseException:
            for target, source in reversed(published):
                with suppress(OSError):
                    if os.path.samestat(source, target.lstat()):
                        target.unlink(missing_ok=True)
            raise
        finally:
            for tmp, _ in staged:
                tmp.unlink(missing_ok=True)
        print("Completed", row["takeId"][:12])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--model-dir")
    parser.add_argument("--device", default="cpu", choices=["cpu", "cuda", "mps"])
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--anchors-only", action="store_true")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--split-languages", action="store_true")
    parser.add_argument("--limit", type=int)
    try:
        run(parser.parse_args())
    except (ValueError, RuntimeError) as exc:
        parser.exit(1, f"{exc}\n")
