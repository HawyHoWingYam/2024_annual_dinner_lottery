"""Cantonese acoustic viseme aligner with explicit confidence gating and zero-PII canonical output.

Implements H1 + H5 requirements:
  - Uses explicit Cantonese acoustic CTC alignment (local offline wav2vec2/MMS CTC model)
    paired with `pycantonese` Jyutping -> AIUEO viseme mapping (plus English vowel-group
    and Japanese Kana -> AIUEO mapping).
  - Embeds the exact SHA-256 of the FINAL normalized WAV in `<takeId>.segments.json`.
  - Strictly gates on acoustic alignment confidence (`--min-confidence`, default 0.65).
  - NEVER marks estimated or low-confidence timings as `"aligned"`; falls back cleanly
    to envelope-driven playback and logs non-PII diagnostics to `alignment-report.json`.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import unicodedata
import wave

import numpy as np


VALID_VISEMES = ("A", "I", "U", "E", "O", "REST")
VALID_VISEME_SET = frozenset(VALID_VISEMES)
MAX_CUE_VISEMES = 2048
MAX_AUDIO_BYTES = 16 * 1024 * 1024
ID_RE = re.compile(r"[a-f0-9]{64}")

KANA_MAP = {
    **{c: "A" for c in "あぁかがさざただなはばぱまやゃらわゎゕ"},
    **{c: "I" for c in "いぃきぎしじちぢにひびぴみりゐ"},
    **{c: "U" for c in "うぅくぐすずつづぬふぶぷむゆゅるゔ"},
    **{c: "E" for c in "えぇけげせぜてでねへべぺめれゑゖ"},
    **{c: "O" for c in "おぉこごそぞとどのほぼぽもよょろを"},
}

PAUSE_PUNCT = set("，、,.!?。！？…；;：\n")


def checked(ok: bool, message: str) -> None:
    if not ok:
        raise ValueError(message)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_bounded(path: Path, limit: int) -> bytes:
    checked(
        not path.is_symlink() and path.is_file() and 0 < path.stat().st_size <= limit,
        f"Missing, linked or oversized file: {path.name}",
    )
    return path.read_bytes()


def read_wav_info(path: Path) -> tuple[np.ndarray, int, int, str]:
    raw = read_bounded(path, MAX_AUDIO_BYTES)
    try:
        with wave.open(io.BytesIO(raw), "rb") as w:
            channels = w.getnchannels()
            sampwidth = w.getsampwidth()
            rate = w.getframerate()
            frames = w.getnframes()
            checked(
                w.getcomptype() == "NONE" and channels in (1, 2) and sampwidth == 2
                and rate > 0 and frames > 0,
                f"Expected PCM16 WAV: {path.name}",
            )
            pcm = w.readframes(frames)
            checked(len(pcm) == frames * channels * sampwidth, f"Truncated WAV: {path.name}")
    except (wave.Error, EOFError) as exc:
        raise ValueError(f"Invalid or truncated WAV: {path.name}") from exc
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    if channels == 2:
        samples = samples.reshape(-1, 2).mean(axis=1, dtype=np.float32)
    checked(len(samples) == frames and bool(np.all(np.isfinite(samples))), f"Invalid WAV samples: {path.name}")
    duration_ms = round(frames * 1000 / rate)
    return samples, rate, duration_ms, sha256_bytes(raw)


def jyutping_to_viseme(syllable: str) -> str:
    """Map a Cantonese Jyutping syllable to canonical AIUEO/REST viseme."""
    syl = re.sub(r"[0-9]+$", "", str(syllable or "").strip().lower())
    if not syl:
        return "REST"
    if syl == "m":
        return "REST"
    if syl == "ng":
        return "O"
    m = re.search(r"(aa|yu|oe|eo|[aiueo])", syl)
    if not m:
        return "REST"
    v = m.group(1)
    if v in ("aa", "a"):
        return "A"
    if v == "i":
        return "I"
    if v in ("u", "yu"):
        return "U"
    if v == "e":
        return "E"
    if v in ("o", "oe", "eo"):
        return "O"
    return "REST"


def kana_to_viseme(ch: str) -> str | None:
    code = ord(ch)
    if 0x30A1 <= code <= 0x30F6:
        ch = chr(code - 96)
    return KANA_MAP.get(ch)


def english_to_visemes(text: str) -> list[str]:
    visemes: list[str] = []
    for token in re.findall(r"[A-Za-z]+|[，、,.!?。！？…]", text):
        if token[0].isalpha():
            groups = re.findall(r"[aeiouyAEIOUY]+", token)
            if not groups:
                visemes.append("REST")
            for g in groups:
                first = g[0].upper()
                visemes.append("I" if first == "Y" else first)
        elif token in PAUSE_PUNCT:
            visemes.append("REST")
    return visemes


SINGLE_CJK = re.compile(r"^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U000323af]$")


def build_jyutping_homophone_index(vocab: dict[str, int], blank_id: int = 0,
                                   jyutping_fn=None) -> dict[str, dict[str, tuple[str, int]]]:
    index = {"exact": {}, "base": {}}
    if jyutping_fn is None:
        try:
            from pycantonese import characters_to_jyutping as jyutping_fn
        except ImportError:
            return index

    candidates = ((ch, tid) for ch, tid in vocab.items()
                  if isinstance(tid, int) and not isinstance(tid, bool) and tid >= 0
                  and tid != blank_id and isinstance(ch, str) and SINGLE_CJK.fullmatch(ch))
    for ch, tid in sorted(candidates, key=lambda kv: (kv[1], kv[0])):
        # Even space-separated characters can be merged into words by pycantonese.
        readings = jyutping_fn(ch)
        if not readings or len(readings) != 1 or readings[0][0] != ch:
            continue
        syl = (readings[0][1] or "").lower()
        if not re.fullmatch(r"[a-z]+[1-6]?", syl):
            continue
        base = re.sub(r"[0-9]+$", "", syl)
        if syl != base:
            index["exact"].setdefault(syl, (ch, int(tid)))
        index["base"].setdefault(base, (ch, int(tid)))
    return index


def resolve_oov_homophone(syllable: str, vocab: dict[str, int], homophone_index: dict | None,
                          blank_id: int = 0) -> tuple[int, str] | None:
    syl = str(syllable or "").strip().lower()
    base = re.sub(r"[0-9]+$", "", syl)
    for kind, key in (("exact", syl), ("base", base)):
        candidate = (homophone_index or {}).get(kind, {}).get(key)
        if candidate:
            ch, tid = candidate
            if tid != blank_id and vocab.get(ch) == tid:
                return int(tid), kind
    return None


def cantonese_to_visemes(text: str, jyutping_fn=None) -> list[tuple[str, str]]:
    return [(ch, viseme) for ch, viseme, _ in cantonese_to_phonetic_units(text, jyutping_fn)]


def cantonese_to_phonetic_units(text: str, jyutping_fn=None) -> list[tuple[str, str, str]]:
    """Keep each contextual reading alongside its original character and viseme."""
    if jyutping_fn is None:
        try:
            import pycantonese
            jyutping_fn = pycantonese.characters_to_jyutping
        except ImportError:
            jyutping_fn = None

    # Punctuation can swallow several readings (e.g. 三、二、一) in one
    # unpronounced word. Isolate the Cantonese runs before segmentation.
    runs = re.findall(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U000323af]+", text)
    if not runs:
        return [(ch, viseme, "") for ch, viseme in chunk_to_viseme_units("en", text)]
    if jyutping_fn is None:
        return []
    units = []
    for chars, jp in jyutping_fn(" ".join(runs)):
        if not chars.isalpha():
            continue
        syllables = re.findall(r"[a-z]+[1-6]?", (jp or "").lower())
        if len(syllables) != len(chars):
            return []
        units.extend((ch, jyutping_to_viseme(syl), syl) for ch, syl in zip(chars, syllables))
    # Never silently lose an unknown Cantonese character.
    return units if "".join(ch for ch, _, _ in units) == "".join(runs) else []


def chunk_to_viseme_units(lang: str, text: str, jyutping_fn=None) -> list[tuple[str, str]]:
    if lang == "yue":
        return cantonese_to_visemes(text, jyutping_fn=jyutping_fn)
    if lang == "en":
        # Preserve acoustic labels instead of substituting the mouth shape.
        return [(ch, english_to_visemes(ch)[0]) for ch in re.findall("[a-zA-Z]", text)]
    if lang == "ja":
        units: list[tuple[str, str]] = []
        for ch in text:
            v = kana_to_viseme(ch)
            if v:
                units.append((ch, v))
            elif ch in "んンっッ":
                units.append((ch, "REST"))
            elif ch == "ー":
                if not units or units[-1][1] == "REST":
                    return []
                units.append((ch, units[-1][1]))
            elif ch.isspace() or ch in PAUSE_PUNCT or unicodedata.category(ch).startswith("P"):
                continue
            else:
                return []
        return units
    return []


def viterbi_ctc_align(
    log_probs: np.ndarray,
    token_ids: list[int],
    blank_id: int = 0,
) -> tuple[list[tuple[int, int, float]], float]:
    """Monotonic CTC Viterbi forced alignment over frame log-probabilities.

    Returns ([(start_frame, end_frame, confidence), ...], mean_confidence).
    """
    probs = np.asarray(log_probs, dtype=np.float64)
    checked(probs.ndim == 2 and probs.shape[0] > 0, "Invalid CTC emission matrix")
    n_frames, vocab_size = probs.shape
    if not token_ids:
        return [], 0.0
    checked(all(0 <= tid < vocab_size for tid in token_ids), "Token ID out of CTC vocabulary")

    # Build blank-interleaved state sequence: [b, t0, b, t1, b, ..., t_{k-1}, b]
    states = [blank_id]
    for tid in token_ids:
        states.append(tid)
        states.append(blank_id)
    n_states = len(states)
    if n_frames < len(token_ids):
        return [], 0.0

    neg_inf = -1e18
    dp = np.full((n_frames, n_states), neg_inf, dtype=np.float64)
    back = np.zeros((n_frames, n_states), dtype=np.int32)
    dp[0, 0] = probs[0, states[0]]
    if n_states > 1:
        dp[0, 1] = probs[0, states[1]]

    for t in range(1, n_frames):
        for s in range(n_states):
            best_score = dp[t - 1, s]
            best_prev = s
            if s > 0 and dp[t - 1, s - 1] > best_score:
                best_score = dp[t - 1, s - 1]
                best_prev = s - 1
            if s > 1 and states[s] != blank_id and states[s] != states[s - 2]:
                if dp[t - 1, s - 2] > best_score:
                    best_score = dp[t - 1, s - 2]
                    best_prev = s - 2
            dp[t, s] = best_score + probs[t, states[s]]
            back[t, s] = best_prev

    end_state = n_states - 1 if dp[n_frames - 1, n_states - 1] >= dp[n_frames - 1, n_states - 2] else n_states - 2
    if dp[n_frames - 1, end_state] <= neg_inf / 2:
        return [], 0.0

    path = [0] * n_frames
    cur = end_state
    for t in range(n_frames - 1, -1, -1):
        path[t] = cur
        cur = int(back[t, cur])

    spans: list[tuple[int, int, float]] = []
    for idx in range(len(token_ids)):
        target_state = 2 * idx + 1
        frames = [t for t, st in enumerate(path) if st == target_state]
        if not frames:
            return [], 0.0
        start_f = frames[0]
        end_f = frames[-1] + 1
        frame_probs = np.exp(np.clip(probs[start_f:end_f, token_ids[idx]], -50.0, 0.0))
        conf = float(np.mean(frame_probs))
        spans.append((start_f, end_f, conf))

    mean_conf = float(np.mean([c for _, _, c in spans])) if spans else 0.0
    return spans, mean_conf


def canonicalize_aligned_segments(
    chunks: list[dict],
    raw_segments: list[dict],
    duration_ms: int,
) -> list[dict]:
    """Enforce exact H1 canonical zero-PII segment and viseme schema matching audioFormat.js."""
    checked(isinstance(raw_segments, list) and len(raw_segments) == len(chunks) and 0 < len(raw_segments) <= 256,
            "Segment count does not match languageChunks")
    last_seg_end = 0
    total_visemes = 0
    canonical = []
    for chunk, seg in zip(chunks, raw_segments):
        s_start = int(seg["startMs"])
        s_end = int(seg["endMs"])
        checked(
            seg.get("lang") == chunk["lang"]
            and seg.get("text") == chunk["text"]
            and last_seg_end <= s_start < s_end <= duration_ms,
            "Invalid canonical segment bounds",
        )
        last_seg_end = s_end
        raw_visemes = seg.get("visemes")
        checked(isinstance(raw_visemes, list) and len(raw_visemes) > 0, "Aligned segment must contain visemes")
        total_visemes += len(raw_visemes)
        checked(total_visemes <= MAX_CUE_VISEMES, "Exceeded whole-cue viseme cap")
        prev_end = s_start
        visemes = []
        for mark in raw_visemes:
            v_start = int(mark["startMs"])
            v_end = int(mark["endMs"])
            v_code = str(mark["viseme"])
            checked(
                prev_end <= v_start < v_end <= s_end and v_code in VALID_VISEME_SET,
                "Invalid viseme bounds or label",
            )
            prev_end = v_end
            # Strictly 3 canonical keys only — zero private/extra fields!
            visemes.append({"startMs": v_start, "endMs": v_end, "viseme": v_code})
        canonical.append({
            "lang": chunk["lang"],
            "text": chunk["text"],
            "startMs": s_start,
            "endMs": s_end,
            "visemes": visemes,
        })
    return canonical


class CtcCantoneseAligner:
    """Offline Cantonese CTC forced aligner (wav2vec2 / MMS CTC + pycantonese)."""

    def __init__(self, model_dir: Path, device: str = "cpu", jyutping_fn=None):
        os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
        import torch
        from transformers import AutoModelForCTC, AutoProcessor

        self.torch = torch
        self.device = device
        self.jyutping_fn = jyutping_fn
        self.processor = AutoProcessor.from_pretrained(str(model_dir.resolve()), local_files_only=True)
        self.model = AutoModelForCTC.from_pretrained(str(model_dir.resolve()), local_files_only=True).to(device)
        self.model.eval()
        self.vocab = self.processor.tokenizer.get_vocab()
        self.blank_id = int(getattr(self.processor.tokenizer, "pad_token_id", 0) or 0)
        self.homophone_index = build_jyutping_homophone_index(
            self.vocab, blank_id=self.blank_id, jyutping_fn=self.jyutping_fn)

    def align_take(self, samples: np.ndarray, rate: int, duration_ms: int, chunks: list[dict]) -> dict:
        # Resample to 16 kHz for wav2vec2/MMS CTC if needed
        if rate != 16000:
            try:
                from scipy.signal import resample_poly
                import math
                g = math.gcd(16000, rate)
                wav16 = resample_poly(samples, 16000 // g, rate // g).astype(np.float32)
            except ImportError:
                idx = np.linspace(0, len(samples) - 1, max(1, round(len(samples) * 16000 / rate)))
                wav16 = np.interp(idx, np.arange(len(samples)), samples).astype(np.float32)
        else:
            wav16 = samples

        inputs = self.processor(wav16, sampling_rate=16000, return_tensors="pt")
        with self.torch.no_grad():
            logits = self.model(inputs.input_values.to(self.device)).logits[0]
            log_probs = self.torch.nn.functional.log_softmax(logits, dim=-1).cpu().numpy()

        return self.align_emissions(log_probs, duration_ms, chunks)

    def align_emissions(self, log_probs: np.ndarray, duration_ms: int, chunks: list[dict]) -> dict:
        n_frames = log_probs.shape[0]
        ms_per_frame = duration_ms / max(1, n_frames)

        counts = {"exact": 0, "base": 0}

        def diagnostics(*, include_zero=False):
            total = sum(counts.values())
            if total:
                return {"oovSubstitutions": total, "oovMatchCounts": counts}
            return {"oovSubstitutions": 0} if include_zero else {}

        index = getattr(self, "homophone_index", None)
        all_units: list[tuple[int, str, int]] = []
        for seg_idx, chunk in enumerate(chunks):
            if chunk["lang"] == "yue":
                units = cantonese_to_phonetic_units(chunk["text"], self.jyutping_fn)
            else:
                units = [(ch, viseme, "") for ch, viseme in
                         chunk_to_viseme_units(chunk["lang"], chunk["text"], self.jyutping_fn)]
            if not units:
                return {"ok": False, "confidence": 0.0, "reason": f"no-phonetic-units:{chunk['lang']}",
                        **diagnostics()}
            for ch, viseme, syl in units:
                tid = self.vocab.get(ch.lower())
                if tid is None:
                    tid = self.vocab.get(ch)
                if tid is None or tid == self.blank_id:
                    match = None
                    if syl and index:
                        match = resolve_oov_homophone(syl, self.vocab, index, self.blank_id)
                    if match is None:
                        return {"ok": False, "confidence": 0.0, "reason": "oov-token", **diagnostics()}
                    tid, kind = match
                    counts[kind] += 1
                all_units.append((seg_idx, viseme, int(tid)))

        spans, mean_conf = viterbi_ctc_align(log_probs, [tid for _, _, tid in all_units], blank_id=self.blank_id)
        if not spans or not np.isfinite(mean_conf):
            return {"ok": False, "confidence": 0.0, "reason": "ctc-alignment-failed", **diagnostics()}

        grouped = [[] for _ in chunks]
        for (index, viseme, _), (start, end, conf) in zip(all_units, spans):
            grouped[index].append((start, end, viseme, conf))

        blank = np.argmax(log_probs, axis=1) == self.blank_id

        def ms(frame):
            return round(frame * ms_per_frame)

        def add_gap(marks, first, stop):
            # Forced blank states alone are insufficient evidence of silence.
            if ms(stop) - ms(first) >= 60 and blank[first:stop].all():
                marks.append({"startMs": ms(first), "endMs": ms(stop), "viseme": "REST"})

        segments = []
        cursor = 0
        confidence = mean_conf
        for index, (chunk, items) in enumerate(zip(chunks, grouped)):
            confidence = min(confidence, float(np.mean([item[3] for item in items])))
            start = cursor
            end = n_frames if index == len(chunks) - 1 else items[-1][1]
            marks = []
            for first, last, code, _ in items:
                add_gap(marks, cursor, first)
                if code != "REST":
                    marks.append({"startMs": ms(first), "endMs": ms(last), "viseme": code})
                cursor = last
            add_gap(marks, cursor, end)
            cursor = end
            if not any(mark["viseme"] != "REST" for mark in marks):
                return {"ok": False, "confidence": 0.0, "reason": "no-vowel-marks", **diagnostics()}
            segments.append({"lang": chunk["lang"], "text": chunk["text"],
                             "startMs": ms(start), "endMs": ms(end), "visemes": marks})
        return {"ok": True, "confidence": confidence, "segments": segments,
                **diagnostics(include_zero=True)}


def load_aligner(args: argparse.Namespace):
    if args.backend == "ctc":
        checked(args.model_dir is not None, "Supply --model-dir with local offline Cantonese CTC model")
        return CtcCantoneseAligner(args.model_dir, device=args.device)
    raise ValueError(f"Unsupported aligner backend: {args.backend}")


def _atomic_write_bytes(path: Path, raw: bytes) -> None:
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", dir=path.parent, prefix=f".{path.name}.", suffix=".tmp", delete=False
        ) as tmp:
            tmp_path = Path(tmp.name)
            tmp.write(raw)
            tmp.flush()
            os.fsync(tmp.fileno())
        tmp_path.replace(path)
        tmp_path = None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def write_sidecar(path: Path, data: dict) -> None:
    raw = json.dumps(data, ensure_ascii=False, allow_nan=False).encode("utf-8")
    _atomic_write_bytes(path, raw)


def invalidate_stale(path: Path, dry_run: bool) -> dict:
    if not path.exists():
        return {}
    data = json.loads(read_bounded(path, MAX_AUDIO_BYTES))
    segments = data.get("segments", [])
    if data.get("timingSource") != "aligned" and not any("visemes" in seg for seg in segments):
        return {}
    if dry_run:
        return {"wouldRemoveStaleSidecar": True}
    if data.get("timingSource") == "measured":
        for seg in segments:
            seg.pop("visemes", None)
        write_sidecar(path, data)
        return {"staleVisemesCleared": True}
    path.unlink()
    return {"staleSidecarRemoved": True}


def align_workspace(args: argparse.Namespace, aligner=None) -> dict:
    """Align rendered takes with strict confidence gating and exact final WAV SHA binding."""
    work = args.work.absolute()
    takes = work / "takes"
    receipts = work / "render-receipts"
    checked(
        not work.drive.startswith("\\\\")
        and work.resolve() == work
        and takes.is_dir()
        and not takes.is_symlink(),
        "Use a local prepared workspace directory",
    )
    checked(0.0 < float(args.min_confidence) <= 1.0, "--min-confidence must be in (0, 1]")
    rows = json.loads(read_bounded(work / "render.json", 64 * 1024 * 1024))
    checked(isinstance(rows, list) and len(rows) > 0, "Missing render.json entries")

    active_aligner = aligner
    if active_aligner is None:
        try:
            active_aligner = load_aligner(args)
        except Exception:
            active_aligner = None

    results = []
    aligned_count = 0
    fallback_count = 0
    total_oov_substitutions = 0

    for row in rows[:args.limit]:
        take_id = row["takeId"]
        checked(bool(ID_RE.fullmatch(take_id)), f"Invalid takeId: {take_id}")
        wav_path = takes / f"{take_id}.wav"
        if not wav_path.exists():
            results.append({"takeId": take_id, "status": "missing-wav", "confidence": 0.0})
            fallback_count += 1
            continue

        samples, rate, duration_ms, wav_sha = read_wav_info(wav_path)

        # H3: If render receipts exist, ensure WAV matches the exact final normalized receipt SHA!
        receipt_path = receipts / f"{take_id}.json"
        if receipts.is_dir():
            checked(receipt_path.is_file(), f"Missing render receipt for take {take_id}")
            rec = json.loads(read_bounded(receipt_path, 4096))
            checked(rec.get("sha256") == wav_sha, f"WAV SHA mismatch against render receipt for {take_id}")

        sidecar = wav_path.with_suffix(".segments.json")
        chunks = row.get("chunks") or [{"lang": "yue", "text": row["text"]}]
        if active_aligner is None:
            outcome = {"ok": False, "reason": "aligner-unavailable"}
        else:
            try:
                outcome = active_aligner.align_take(samples, rate, duration_ms, chunks)
            except (OSError, RuntimeError, ValueError):
                outcome = {"ok": False, "reason": "alignment-failed"}
        oov_subs = int(outcome.get("oovSubstitutions", 0))
        total_oov_substitutions += oov_subs
        diagnostics = {"oovSubstitutions": oov_subs}
        if oov_subs > 0:
            counts = outcome.get("oovMatchCounts", {})
            diagnostics["oovMatchCounts"] = {k: int(counts.get(k, 0)) for k in ("exact", "base")}
        conf = float(outcome.get("confidence", 0.0))
        if not np.isfinite(conf):
            conf = 0.0
        reason = None
        if not outcome.get("ok") or not float(args.min_confidence) <= conf <= 1:
            reason = outcome.get("reason") or "below-min-confidence"
            if reason not in ("aligner-unavailable", "alignment-failed", "below-min-confidence",
                              "oov-token", "ctc-alignment-failed", "no-vowel-marks",
                              "no-phonetic-units:ja", "no-phonetic-units:yue", "no-phonetic-units:en"):
                reason = "alignment-failed"
        else:
            try:
                canonical_segments = canonicalize_aligned_segments(chunks, outcome["segments"], duration_ms)
            except (ValueError, KeyError, TypeError, OverflowError):
                reason = "canonical-validation-failed"
        if reason:
            results.append({
                "takeId": take_id, "status": "fallback-envelope", "reason": reason,
                **(diagnostics if oov_subs else {}),
                "confidence": round(conf, 4), **invalidate_stale(sidecar, args.dry_run),
            })
            fallback_count += 1
            continue

        payload = {
            "sha256": wav_sha,
            "timingSource": "aligned",
            "segments": canonical_segments,
        }
        if not args.dry_run:
            write_sidecar(sidecar, payload)
        aligned_count += 1
        results.append({
            "takeId": take_id,
            "status": "aligned",
            **diagnostics,
            "confidence": round(conf, 4),
            "visemeCount": sum(len(s["visemes"]) for s in canonical_segments),
        })

    # Write non-PII diagnostic alignment report (no winner names or text!)
    report = {
        "format": "viseme-align-1",
        "alignerAvailable": active_aligner is not None,
        "oovSubstitutions": total_oov_substitutions,
        "minConfidence": float(args.min_confidence),
        "aligned": aligned_count,
        "fallbackEnvelope": fallback_count,
        "total": len(results),
        "takes": results,
    }
    if not args.dry_run:
        report_path = work / "alignment-report.json"
        raw = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False).encode("utf-8")
        _atomic_write_bytes(report_path, raw)
    return report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Cantonese acoustic viseme aligner with strict confidence gate")
    parser.add_argument("--work", type=Path, required=True, help="Rendered voice_pack workspace")
    parser.add_argument("--backend", default="ctc", choices=["ctc"])
    parser.add_argument("--model-dir", type=Path, help="Local offline Cantonese wav2vec2/MMS CTC model directory")
    parser.add_argument("--device", default="cpu", choices=["cpu", "cuda", "mps"])
    parser.add_argument("--min-confidence", type=float, default=0.65)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--limit", type=int)
    parser.add_argument("--require-all-aligned", action="store_true",
                        help="Exit nonzero if the aligner is unavailable or any take fails alignment")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    summary = align_workspace(args)
    print(json.dumps({k: v for k, v in summary.items() if k != "takes"}, ensure_ascii=False))
    if args.require_all_aligned and (not summary.get("alignerAvailable", False)
                                     or summary["fallbackEnvelope"] > 0
                                     or summary["aligned"] < summary["total"]):
        print("Required alignment unavailable or incomplete", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
