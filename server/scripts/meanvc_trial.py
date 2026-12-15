"""Compare two synthetic MeanVC2 timbres locally. Never opens devices, URLs or event data."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import time

import numpy as np

if __package__:
    from . import expressive_pilot as pilot, meanvc_engine as vc
else:
    import expressive_pilot as pilot
    import meanvc_engine as vc

ARTIFACTS = vc.ROOT / "artifacts"
# Only the original public synthetic clips. Sources cannot be pointed at a
# microphone recording, and the reference voice must be a local AI design.
SOURCES = {
    ("female_lively", "countdown"): "fad0f3edb0d9388685b899d83cdd4738455afa54f2b8efa360f374f2faef7840",
    ("female_lively", "congrats"): "0659b6e61f4a48a02fb14dbed1f6051164134812a51b6dc5d0b1f0808abfed6c",
    ("female_lively", "bonus_hype"): "1dbd0a1e65c11d74fc8ef37eca4fafda66df8a7348b32d9c24c726f7a783160a",
    ("male_host", "countdown"): "2583296bc44516ee7d491e7ce9fbaa0dc741b4435e2a34b03b98efbcf583285d",
    ("male_host", "congrats"): "dde04330f9c6007c40650c978d3f83c0dff865ca2f69a5fb4bc394520985885e",
    ("male_host", "bonus_hype"): "a8af95929637ff6a77d8699009fea15d7c6fbde7f2a4f236a21b13442df15131",
}


def local(path):
    path = Path(os.path.abspath(path))
    if path.drive.startswith("\\\\") or ARTIFACTS not in path.parents or path != path.resolve():
        raise ValueError("Use a local path strictly below artifacts")
    return path


def resample(pcm, rate):
    """Small rational FIR for 24/48 kHz synthetic references, delay compensated."""
    if rate not in (16000, 24000, 32000, 44100, 48000):
        raise ValueError("Unsupported input sample rate")
    x = np.asarray(pcm, np.float32)
    if x.ndim != 1 or not np.isfinite(x).all() or not 0.2 <= x.size/rate <= 30:
        raise ValueError("Invalid synthetic input")
    if rate == vc.RATE:
        return x
    ratio = vc.RATE / rate
    # Windowed low-pass at 95% of the output Nyquist frequency. Interpolate
    # in fixed batches instead of expanding 44.1 kHz by a factor of 160.
    radius = 48
    pad = np.pad(x, radius)
    result = np.empty(round(x.size * ratio), np.float32)
    taps = np.arange(-radius, radius+1)
    for i in range(0, result.size, 2048):
        pos = np.arange(i, min(i+2048, result.size)) / ratio
        nearest = np.rint(pos).astype(int)
        idx = nearest[:, None] + taps
        delta = idx - pos[:, None]
        kernel = np.sinc(delta * (.95*ratio)) * np.maximum(0, .5+.5*np.cos(np.pi*delta/(radius+1)))
        result[i:i+len(pos)] = (kernel * pad[idx+radius]).sum(axis=1) / kernel.sum(axis=1)
    return result


def read(path, sha):
    import soundfile as sf
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 16*1024*1024 or vc.digest(path) != sha:
        raise ValueError("Synthetic file changed")
    with sf.SoundFile(path) as f:
        if f.format not in ("WAV", "WAVEX") or f.channels != 1 or not 0 < f.frames <= 30*f.samplerate:
            raise ValueError("Use a mono WAV")
        return resample(f.read(dtype="float32"), f.samplerate)


def public_sources(folder, cases):
    folder = local(folder)
    wanted = {key: sha for key, sha in SOURCES.items() if key[1] in cases}
    # Do not read a file addressed by unverified JSON.
    jobs = json.loads((folder/"jobs.json").read_bytes())
    if jobs.get("pilot") is not True:
        raise ValueError("Expected the six-line public pilot")
    sources = {}
    for row in jobs["entries"]:
        key = (row["voiceId"], row["key"].removeprefix("soundboard_"))
        if key in wanted:
            ident = row["takeId"]
            if len(ident) != 64 or set(ident) - set("0123456789abcdef") or key in sources:
                raise ValueError("Unexpected public identifier")
            sources[key] = read(local(folder/"matched"/(ident+".wav")), wanted[key])
    if sources.keys() != wanted.keys() or not wanted:
        raise ValueError("Missing audition clips")
    return sources


def save(path, data):
    with path.open("x", encoding="utf8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False, allow_nan=False)


def prepare(anchors, dst, models, threads, provider="cpu"):
    lines = pilot.public_lines()
    verified = {}
    for role in vc.ROLES:
        folder = local(anchors[role])
        record = pilot.checked_record(folder, lines, role)
        verified[role] = (record, read(folder / "raw.wav", record["sha256"]))
    if len({rec["sha256"] for rec, _ in verified.values()}) != len(vc.ROLES):
        raise ValueError("Each role requires its own reference")
    profiles = {}
    speaker = vc.session(models, vc.SPEAKER, threads, provider=provider)
    for role, (rec, x) in verified.items():
        vector = vc.encode_reference(speaker, x)
        raw = vector.astype("<f4").tobytes()
        with (dst/(role+".f32")).open("xb") as f:
            f.write(raw)
        profiles[role] = {"vectorSha256": hashlib.sha256(raw).hexdigest(), "origin": pilot.FORMAT,
                          "scene": rec["scene"], "sourceSha256": rec["sha256"]}
        print("Prepared synthetic voice",role,rec["scene"],flush=True)
    save(dst/"anchors.json", dict(format=vc.VOICE_FORMAT, revision=vc.REVISION, synthetic=True, voices=profiles))


def envelope_ms(wave):
    # 10ms sustained speech at -42dBFS. This is an alignment aid, not
    # a measurement of microphone, sound card or browser latency.
    rms = np.sqrt(np.mean(wave[:(len(wave)//80)*80].reshape(-1,80)**2,axis=1))
    on = rms > 10**(-42/20)
    candidates = np.flatnonzero(on[1:] & on[:-1])
    return int(candidates[0]) * 5 if len(candidates) else None


def trial(x, stream):
    n = stream.n
    padded = np.pad(x,(n*4,n*10 + (-len(x))%n))
    results, times = [], []
    for block in padded.reshape(-1,n):
        start = time.perf_counter()
        results.append(stream.convert(block))
        times.append((time.perf_counter()-start)*1000)
    audio = np.concatenate(results)
    hw = n*1000/vc.RATE
    first = envelope_ms(padded)
    converted = envelope_ms(audio)
    cost = np.asarray(times[4:-6])
    lag = max_lag = 0.0
    for ms in cost:
        lag = max(0.0, lag + float(ms) - hw)
        max_lag = max(max_lag, lag)
    metrics = dict(frames=len(cost), frameMs=hw, meanMs=float(cost.mean()),
                   p50Ms=float(np.percentile(cost,50)),
                   p95Ms=float(np.percentile(cost,95)), maxMs=float(cost.max()),
                   slowerThanFrame=int((cost>hw).sum()), rtf=float(cost.mean()/hw),
                   maxLagMs=float(max_lag), finalLagMs=float(lag),
                   firstWetMs=converted,
                   onsetDeltaMs=None if first is None or converted is None else converted-first,
                   outputPeak=float(np.max(np.abs(audio))),
                   tailRms=float(np.sqrt(np.mean(audio[-n*2:]**2))))
    return audio, {k:round(v,6) if isinstance(v,float) else v for k,v in metrics.items()}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--models", type=Path, default=vc.DEFAULT)
    parser.add_argument("--source", type=Path, default=ARTIFACTS/"voice-pilot-v1")
    parser.add_argument("--scene", action="append", choices=tuple(pilot.SCENES))
    parser.add_argument("--female", type=Path, help="Female AI-designed raw.wav folder")
    parser.add_argument("--male", type=Path, help="Male AI-designed raw.wav folder")
    parser.add_argument("--prepared", type=Path, help="Existing synthetic anchors.json folder")
    parser.add_argument("--prepare-only", action="store_true")
    parser.add_argument("--provider", choices=tuple(vc.PROVIDERS), default="cpu")
    parser.add_argument("--warmup", type=int, default=4)
    parser.add_argument("--threads", type=int, choices=range(1,5), default=1)
    parser.add_argument("--steps", type=int, choices=(1,2,3), default=2)
    parser.add_argument("--single-lane",action="store_true")
    args=parser.parse_args()
    if args.prepared:
        if args.female or args.male or args.prepare_only:
            parser.error("Choose either --prepared or fresh --male and --female")
    elif not args.female or not args.male:
        parser.error("--female and --male are required for new voice designs")
    out=local(args.out)
    out.mkdir(parents=True,exist_ok=False)
    folder=local(args.models)
    if not args.prepared:
        prepare(dict(zip(vc.ROLES,(args.female,args.male))),out,folder,args.threads,provider=args.provider)
        if args.prepare_only:
            return
    anchors=vc.load_anchors(local(args.prepared) if args.prepared else out)
    sources=public_sources(args.source, args.scene or tuple(pilot.SCENES))
    vram_baseline = vc.query_gpu_used_mb() if args.provider == "cuda" else None
    models=vc.Models(folder,args.threads,provider=args.provider)
    vc.warmup(models, next(iter(anchors.values())), steps=args.steps, dual=not args.single_lane, blocks=args.warmup)
    rows=[]
    import soundfile as sf
    for (source,scene), clip in sources.items():
        for target, speaker in anchors.items():
            engine=vc.Voice(models,speaker,args.steps,dual=not args.single_lane)
            audio,result=trial(clip,engine)
            path=out/f"{source}-{scene}-to-{target}.wav"
            sf.write(path,audio,vc.RATE,subtype="PCM_16")
            rows.append(dict(input=source,scene=scene,target=target,sha256=vc.digest(path),**result))
            print(path.name, result,flush=True)
    save(out/"trial.json",dict(synthetic=True, revision=vc.REVISION,
         provider=args.provider, activeProviders=models.active_providers, warmupBlocks=args.warmup,
         vramMb=vc.query_vram_mb(baseline_used_mb=vram_baseline) if args.provider == "cuda" else None,
         steps=args.steps, threads=args.threads, dual=not args.single_lane, rows=rows))


if __name__=="__main__":
    main()
