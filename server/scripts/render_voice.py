"""Offline production helper for the VoxCPM2 Python API. No downloads or playback."""

import argparse
import hashlib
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


def audio_sha(path):
    return sha(read(path, 16 * 1024**2))


def write_json(path, record):
    with path.open("x", encoding="utf-8", newline="\n") as out:
        json.dump(record, out, ensure_ascii=False, allow_nan=False)


def plan(work):
    rows = json.loads(read(work/"render.json", 64 * 1024**2))
    checked(isinstance(rows, list) and rows, "Missing rendering jobs")
    seen = set()
    for row in rows:
        if (not ID.fullmatch(row["takeId"]) or row["takeId"] in seen
                or row["voiceId"] not in ANCHORS or not row["text"].strip()):
            raise ValueError("Invalid rendering job")
        seen.add(row["takeId"])
    return rows


def origin(work):
    """Check the pair produced by prepare, without parsing the underlying roster."""
    doc = json.loads(read(work/"render-origin.json", 32768))
    checked(doc["format"] == "voice-render-1" and re.fullmatch("[0-9a-f]{32}", doc["renderId"])
            and doc["jobsSha256"] == sha(read(work/"jobs.json", 64 * 1024**2))
            and doc["renderSha256"] == sha(read(work/"render.json", 64 * 1024**2)),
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
    checked(receipts.is_dir() if batch else not receipts.exists(), "Incomplete rendering batch")
    batch_sha = sha(read(work/"render-origin.json", 32768))
    pending = []
    for row in rows:
        file = work/"takes"/(row["takeId"]+".wav")
        proof = receipts/(row["takeId"]+".json")
        checked(not file.with_suffix(".mp3").exists() and not file.is_symlink() and not proof.is_symlink(),
                "Use an independent workspace for external audio")
        if not file.exists() and not proof.exists() and not file.with_suffix(".segments.json").exists():
            pending.append(row)
            continue
        try:
            valid = batch and json.loads(read(proof,4096)) == receipt(
                batch_sha, row, batch["anchors"][row["voiceId"]], audio_sha(file))
        except (ValueError, OSError):
            valid = False
        checked(valid, "Unverified or changed WAV. Check the original take and its receipt: "+row["takeId"])
    return pending


def load_engine(args):
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
    import numpy as np
    import soundfile as sf
    from voxcpm import VoxCPM

    model = VoxCPM.from_pretrained(str(args.model_dir.resolve()), device=args.device, optimize=False,
                                   local_files_only=True, load_denoiser=False)
    rate = model.tts_model.sample_rate

    def synthesize(text, instruction, key, ref=None):
        seed = int(hashlib.sha256(key.encode()).hexdigest()[:7], 16)
        audio = model.generate(
            text=f"({instruction}){text}",
            reference_wav_path=str(ref) if ref else None,
            cfg_value=2.0, inference_timesteps=10, normalize=False, denoise=False, seed=seed,
        )
        signal = np.asarray(audio, dtype=np.float32).reshape(-1)
        if len(signal) < 0.08 * rate or len(signal) > 120 * rate or not np.all(np.isfinite(signal)):
            raise ValueError("Check generated duration or samples")
        peak = np.max(np.abs(signal))
        if peak < 0.0001:
            raise ValueError("Empty recording")
        return signal * min(1.0, 0.95 / peak)

    def write_wav(file, signal):
        with sf.SoundFile(file, mode="x", samplerate=rate, channels=1, subtype="PCM_16", format="WAV") as target:
            target.write(signal)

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
        checked(batch and batch["anchors"] == anchors_for(work, voices),
                "Voice references changed. Prepare a new workspace.")
    pending = pending_rows(work, rows, batch)
    print(f"{len(rows)} takes, {len(pending)} pending, {len(voices)} voices")
    if args.dry_run and not args.model_dir:
        return
    checked(args.model_dir, "Supply --model-dir with already downloaded VoxCPM2 assets")
    # A locally cached model snapshot may link to its own configuration blob.
    config = (args.model_dir/"config.json").resolve()
    settings = dict(seed=args.seed, splitLanguages=args.split_languages,
                    configSha256=sha(read(config, 4*1024**2)))
    if batch is not None:
        checked(all(batch[k] == v for k,v in settings.items()), "Model configuration, seed or language mode changed")
        if args.anchors_only or not pending:
            return
    if args.dry_run:
        return
    engine = load_engine(args)
    rate, synthesize, write_wav = engine.rate, engine.synthesize, engine.write_wav
    anchors.mkdir(exist_ok=True)
    for voice in voices:
        ref = anchors / (voice + ".wav")
        if ref.exists():
            if not ref.is_file() or ref.is_symlink():
                raise ValueError("Invalid reference audio")
        else:
            write_wav(ref, synthesize(ANCHOR_LINE, ANCHORS[voice], voice + str(args.seed)))
    if batch is None:
        # Claim this new batch once, before creating any take. A competing
        # renderer cannot replace an existing active ledger or individual files.
        receipts.mkdir()
        batch = doc["batch"] = dict(**settings, anchors=anchors_for(work, voices))
        tmp = receipts/"origin.tmp"
        write_json(tmp, doc)
        tmp.replace(work/"render-origin.json")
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
        if measured:
            signals, segments, samples = [], [], 0
            for index, chunk in enumerate(chunks):
                language = {"yue": "香港粵語", "en": "English", "ja": "日本語"}[chunk["lang"]]
                instruction = row["instruction"].replace("香港粵語", language, 1)
                signal = synthesize(chunk["text"], instruction, row["takeId"] + str(index), ref)
                start = round(1000 * samples / rate)
                samples += len(signal)
                segments.append({**chunk, "startMs": start, "endMs": round(1000 * samples / rate)})
                signals.append(signal)
            write_wav(file, engine.concatenate(signals))
            metadata = {"sha256": hashlib.sha256(file.read_bytes()).hexdigest(),
                        "timingSource": "measured", "segments": segments}
            write_json(file.with_suffix(".segments.json"), metadata)
        else:
            write_wav(file, synthesize(row["text"], row["instruction"], row["takeId"], ref))
        checked(audio_sha(ref) == anchor_sha, "Voice reference changed during rendering")
        write_json(receipts/(row["takeId"]+".json"), receipt(batch_sha,row,anchor_sha,audio_sha(file)))
        print("Completed", row["takeId"][:12])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--model-dir", type=Path)
    parser.add_argument("--device", default="cpu", choices=["cpu", "cuda", "mps"])
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--anchors-only", action="store_true")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--split-languages", action="store_true")
    parser.add_argument("--limit", type=int)
    run(parser.parse_args())
