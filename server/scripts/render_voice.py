"""Offline production helper for the VoxCPM2 Python API. No downloads or playback."""

import argparse
import hashlib
import json
import os
import re
from pathlib import Path


ANCHORS = {
    "female_lively": "香港粵語，成年女聲，清澈明亮，親切有笑意，口齒清晰",
    "female_warm": "香港粵語，成年女聲，溫潤中音，大方親切，口齒清晰",
    "male_host": "香港粵語，成年男聲，清楚爽朗，中低音，親切自然",
}
ANCHOR_LINE = "大家好呀！今晚一齊食餐好嘅，仲有禮物等緊大家。準備好未？"


def plan(work):
    rows = json.loads((work / "render.json").read_text(encoding="utf-8"))
    for row in rows:
        if (not re.fullmatch("[a-f0-9]{64}", row["takeId"])
                or row["voiceId"] not in ANCHORS or not row["text"].strip()):
            raise ValueError("Invalid rendering job")
    return rows


def run(args):
    rows = plan(args.work)
    takes = args.work / "takes"
    anchors = args.work / "anchors"
    voices = sorted({row["voiceId"] for row in rows})
    if takes.is_symlink() or anchors.is_symlink() or not takes.is_dir():
        raise ValueError("Use a local, newly prepared work directory")
    pending = [row for row in rows if not any(
        (takes / (row["takeId"] + ext)).exists() for ext in [".wav", ".mp3"])]
    print(f"{len(rows)} takes, {len(pending)} pending, {len(voices)} voices")
    if args.dry_run:
        return
    if not args.model_dir or not (args.model_dir / "config.json").is_file():
        raise ValueError("Supply --model-dir with already downloaded VoxCPM2 assets")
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

    anchors.mkdir(exist_ok=True)
    for voice in voices:
        ref = anchors / (voice + ".wav")
        if ref.exists():
            if not ref.is_file() or ref.is_symlink():
                raise ValueError("Invalid reference audio")
        else:
            write_wav(ref, synthesize(ANCHOR_LINE, ANCHORS[voice], voice + str(args.seed)))
    if args.anchors_only:
        return

    for row in pending[:args.limit]:
        ref = anchors / (row["voiceId"] + ".wav")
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
            write_wav(file, np.concatenate(signals))
            metadata = {"sha256": hashlib.sha256(file.read_bytes()).hexdigest(),
                        "timingSource": "measured", "segments": segments}
            with file.with_suffix(".segments.json").open("x", encoding="utf-8") as out:
                json.dump(metadata, out, ensure_ascii=False)
        else:
            write_wav(file, synthesize(row["text"], row["instruction"], row["takeId"], ref))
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
