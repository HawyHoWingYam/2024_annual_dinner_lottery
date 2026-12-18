"""Match synthetic performances of one public opening for private A/B listening.

The source proof is rebuilt from the two pinned voice references and individually
verified raw takes. This tool never reads an event, changes a pack or votes.
"""
import argparse
import base64
import io
import json
import os
from pathlib import Path
import re

if __package__:
    from . import opening_readings as readings, offline_audio_utils
else:
    import opening_readings as readings
    import offline_audio_utils

compare, challenge = readings.compare, readings.challenge
require, sha = compare.require, compare.sha
ROLE, SCENE, LINE = readings.ROLES, readings.SCENE, readings.LINE
FORMAT = "opening-comparison-1"
TEMPLATE = Path(__file__).with_name("opening_listen.html")
LIMIT = 48*1024*1024
# Target separation and four relative gains (dB). The two halves of the
# question are intentional: 邊位 is the invitation, 好彩 the payoff.
# Never convolve, pitch-shift, stretch a syllable, or paste another speaker.
DELIVERY = {
    "neutral":   (270,    0,  0,  .4,   0),
    "happy":     (190,   .5,  0, 1.1,  .3),
    "excited":   (170,  1.1,  0, 2.1,  .4),
    "surprised": (370,  1.6, .7, -.3,  .7),
    "tense":     (540, -2.2, -1, 1.0, -1.4),
    "touched":   (390,  -.8,  0,  .6, -1.9),
    "playful":   (290,   .5,1.6, -.3,  .6),
}
PACE = {"lively": -20, "warm": 10, "calm": 70, "formal": 25, "playful": 45}


def receipt(role):
    v, p, e = ROLE[role]
    return dict(voiceId=v, personality=p, emotion=e)


def find_pause(y):
    """Estimate the break after the three-syllable call, before the six-syllable question."""
    np = compare.np
    # Work at 24 kHz. Index intervals by clock time, including quiet lead-in.
    blocks = np.pad(y, (0, (-len(y)) % 480)).reshape(-1, 480)
    active = (np.mean(blocks**2, axis=1) >= .015**2)
    spans = []
    for k in np.flatnonzero(active).tolist():
        if spans and k - spans[-1][1] < 4:
            spans[-1][1] = k+1
        else:
            spans.append([k, k+1])
    spans = [s for s in spans if s[1]-s[0] >= 3]
    if len(spans) < 2:
        return None
    first, last = spans[0][0], spans[-1][1]
    total = sum(b-a for a, b in spans)
    above = 0
    choices = []
    for (a, b), (c, _) in zip(spans, spans[1:]):
        above += b-a
        # A held 邊位 can create a second, longer pause. Use the actual
        # speaking time on each side, not the longest silence alone.
        # With a connected 「開獎喇邊位」 the only silence belongs to
        # the second phrase. Never manufacture a first-phrase boundary.
        if (1/6 <= above/total <= .50 and c-b >= 5 and b-first >= 15 and 26.5 <= c-first <= 87
                and c-first <= (last-first)*.66 and last-c >= 40):
            confidence = abs(above/total-1/3) - min(15, c-b)*.005
            choices.append((confidence, b, c))
    if not choices:
        return None
    _, b, c = min(choices)
    return first*20, b*20, c*20, last*20


def adjust_gap(y, a, b, target):
    """Only edit at a verified quiet centre. Keep both releases and breaths."""
    np = compare.np
    start, end = (a+28)*24, (b-28)*24
    chunk = 120  # 5 ms
    central = y[start:end]
    n = len(central)//chunk
    if n < 4:
        return y
    rms = np.mean(central[:n*chunk].reshape(n, chunk)**2, axis=1)
    # Don't cut into sibilants. If there's no clean gap, retain the take.
    quiet = np.flatnonzero(rms < 10**(-55/10))
    if len(quiet) == 0:
        return y
    runs = np.split(quiet, np.flatnonzero(np.diff(quiet)>1)+1)
    longest = max(runs, key=len)
    if len(longest) < 4:
        return y
    delta_ms = max(-170, min(280, round(.75*(target-(b-a)))))
    delta = max(delta_ms*24, -(len(longest)-3)*chunk)
    if abs(delta) < chunk:
        return y
    centre = start + (int(longest[0])*2+len(longest))*chunk//2
    cut = max(0, -delta)
    left = centre - cut//2
    right = left + cut
    # Two very short fades strictly inside the low-energy region.
    fade = np.linspace(1, 0, chunk)
    return np.concatenate((y[:left-chunk], y[left-chunk:left]*fade, np.zeros(max(0,delta)),
                           y[right:right+chunk]*fade[::-1], y[right+chunk:]))


def shape(y, personality, emotion):
    np = compare.np
    spans = find_pause(y)
    if not spans:
        return y, None
    start, breath, answer, end = spans
    target, call, who, lucky, tail = DELIVERY[emotion]
    duration = end-answer
    # The original Cantonese lexical tone is retained. These points specify
    # a smooth gain curve, not F0 or a second synthesizer pass.
    x = [start, (start+breath)/2, breath, answer, answer+.26*duration,
         answer+.68*duration, end]
    db = np.interp(np.arange(len(y))/24, x, [call, call, 0, who, who, lucky, tail])
    z = adjust_gap(y*10**(db/20), breath, answer, target+PACE[personality])
    return z, dict(breathMs=breath, answerMs=answer, adjustmentMs=round((len(z)-len(y))/24))


def sources(folder, role, seed, bank):
    who = receipt(role)
    _, key, category, expected = challenge.AUTOMATIC[SCENE]
    entries = [r for r in bank if r["key"] == key and all(r[k] == v for k,v in who.items())]
    require(len(entries) == 1, "缺少唯一的同稿示範 · "+role)
    base = entries[0]
    require(base["spokenText"] == expected == LINE and base["category"] == category
            and base["ext"] == "wav" and compare.HEX.fullmatch(base["sha256"]),
            "對照稿與開獎稿不符")
    original = compare.ARTIFACTS / challenge.SPEECH / "audio" / (base["sha256"]+".wav")
    path, record = readings.read_take(folder, role, seed)
    previous = compare.take("rhythm", "原節奏版", original, base["sha256"])
    take = compare.take("whole", "AI 全句版", path/"raw.wav", record["sha256"])
    y, _ = compare.decode(previous)
    require(abs(len(y)/24-base["durationMs"]) <= 1, "對照稿長度不同")
    z, _ = compare.decode(take)
    processed, change = shape(z, who["personality"], who["emotion"])
    meta = dict(sourceSha256=record["sha256"], anchorSha256=record["anchorSha256"],
                jobSha256=record["jobSha256"], seed=seed, adjustment=change)
    return y, processed, meta


def encode_take(y, target, media):
    np, mix = compare.np, compare.mix
    lufs = float(mix.METER.integrated_loudness(y))
    require(np.isfinite(lufs), "配平前訊號無效")
    y = y*10**((target-lufs)/20)
    out = io.BytesIO()
    compare.sf.write(out, y, mix.SR, format="WAV", subtype="PCM_16")
    data = out.getvalue()
    info = compare.measure(data, target)
    wav = np.frombuffer(challenge.decode(data, "wav", 24000), dtype="<i2")/32768
    pause = find_pause(wav)
    f0, onset = offline_audio_utils.pitch_and_onset(mix.resample_poly(wav, 2, 3))
    info.update(breathMs=pause[1] if pause else None, answerMs=pause[2] if pause else None,
                onsetMs=onset, pitch=f0)
    media[info["sha256"]] = base64.b64encode(data).decode("ascii")
    return info


def settings(raw):
    require(type(raw) is dict and raw.keys() <= ROLE.keys() and
            all(type(n) is int and 0 <= n <= 2147483647 for n in raw.values()), "角色或 seed 有誤")
    return {role: raw.get(role, readings.SEED) for role in ROLE}


def data_for(folder, seeds, roles):
    for variable in compare.THREADS:
        os.environ[variable] = "1"
    offline_audio_utils.audio_tools()
    mix = compare.mix
    require(mix.SR == 24000 and len(roles) > 0 and len(roles) == len(set(roles)), "配搭或取樣率有誤")
    bank = challenge.bank(challenge.SPEECH)
    pairs = [(role, *sources(folder, role, seeds[role], bank)) for role in roles]
    # Keep one gain reference for *all* selectable emotions and both voices.
    # Only reduce the shared target if a take would run out of peak headroom.
    target = mix.TARGET
    for _, baseline, whole, _ in pairs:
        for samples in [baseline, whole]:
            loudness = float(mix.METER.integrated_loudness(samples))
            target = min(target, loudness + mix.CEILING - .02 - mix.true_peak(samples))
    require(-32 <= target <= -22.9, "無法在保留峰值下配平")
    media, rows = {}, []
    for role, baseline, whole, proof in pairs:
        old = encode_take(baseline, target, media)
        new = encode_take(whole, target, media)
        rows.append(dict(**receipt(role), baseline=old, whole=dict(**new, **proof)))
    h = {row["whole"]["sha256"] for row in rows}
    require(len(h) == len(rows) and h.isdisjoint(row["baseline"]["sha256"] for row in rows)
            and len({row["whole"]["sourceSha256"] for row in rows}) == len(rows),
            "同一份全句不可用於多個演法或代替對照")
    require(sum(map(len, media.values())) <= LIMIT-1024*1024, "本批音檔過大")
    return dict(schema=1, synthetic=True, line=LINE, targetLufs=round(target,4),
                voices=[dict(id="female_lively", label="女聲"), dict(id="male_host", label="男聲")],
                personalities=[dict(id=k, label=v[0]) for k,v in readings.PERSONALITIES.items()],
                emotions=[dict(id=k, label=v[0]) for k,v in readings.EMOTIONS.items()], rows=rows), media


def path_for(name, prefix, *, create=False):
    readings._reject_remote_drive(name)
    folder = compare.local(name)
    require(folder.parent == compare.ARTIFACTS and re.fullmatch(prefix+r"-[0-9]{2,6}", folder.name),
            f"請用獨立本機目錄，例如 artifacts/{prefix}-01")
    if create:
        require(not folder.exists(), "請保留舊版並使用新輸出目錄")
    return folder


def page(data, media):
    raw = TEMPLATE.read_text(encoding="utf8")
    require(raw.count("__OPENING_DATA__") == 1, "頁面模板不符")
    # The listening UI has no need for seeds, proof or speaker analysis.
    keys = ("sha256", "lufs", "estimatedTruePeakDb", "durationMs", "breathMs", "answerMs")
    rows = [{**{k: row[k] for k in ("voiceId", "personality", "emotion")},
             **{side: {k: row[side][k] for k in keys} for side in ("baseline", "whole")}}
            for row in data["rows"]]
    # Reveal the actual treatment only after each test, including a zero
    # pause change or no shaping. Keep the model and analysis records private.
    for row, source in zip(rows, data["rows"], strict=True):
        row["whole"]["adjustment"] = source["whole"]["adjustment"]
    blob = json.dumps({**data, "rows": rows, "media": media}, ensure_ascii=False, sort_keys=True,
                      allow_nan=False, separators=(",", ":")).replace("<", r"\u003c")
    html = raw.replace("__OPENING_DATA__", blob).encode("utf8")
    require(len(html) <= LIMIT, "本批音檔過大")
    return html


def create(folder, out, seeds, group=None):
    preview = group is not None
    out = path_for(out, "opening-study" if preview else "opening-lab", create=True)
    roles = readings.SAMPLES[group] if preview else list(ROLE)
    data, media = data_for(folder, seeds, roles)
    html = None if preview else page(data, media)
    report = dict(format=FORMAT, synthetic=True, reviewStatus="synthetic-unreviewed",
                  reference=challenge.MANIFESTS[challenge.SPEECH],
                  recordings=folder.name, group=group, seeds={r:seeds[r] for r in roles}, data=data,
                  pageSha256=sha(html) if html else None)
    metrics_bytes = compare.encoded(report)
    if preview:
        files = {role.replace("/", "-")+".wav": base64.b64decode(media[row["whole"]["sha256"]], validate=True)
                 for role, row in zip(roles, data["rows"], strict=True)}
    else:
        files = {"index.html": html}
    files["metrics.json"] = metrics_bytes

    def populate(stage):
        for name, payload in files.items():
            readings._write_bytes_atomic(stage / name, payload)

    readings._publish_staged_dir(out, populate, exists_message="請保留舊版並使用新輸出目錄")
    return dict(rows=len(roles), targetLufs=data["targetLufs"], pageSha256=report["pageSha256"],
                unknownPauses=["/".join([r["voiceId"],r["personality"],r["emotion"]])
                               for r in data["rows"] if r["whole"]["answerMs"] is None])


def verified(out, *, export=False):
    out = path_for(out, "opening-lab")
    metrics = compare.bounded(out/"metrics.json", 1024*1024)
    receipt = json.loads(metrics)
    require(type(receipt) is dict and set(receipt) == {
                "format","synthetic","reviewStatus","reference","recordings","group","seeds","data","pageSha256"}
            and metrics == compare.encoded(receipt)
            and receipt["format"] == FORMAT and receipt["synthetic"] is True
            and receipt["group"] is None and receipt["reviewStatus"] == "synthetic-unreviewed"
            and receipt["reference"] == challenge.MANIFESTS[challenge.SPEECH]
            and set(receipt["seeds"]) == set(ROLE), "需要完整未核音的合成開獎試音批次")
    seeds = settings(receipt["seeds"])
    require(re.fullmatch("opening-readings-[0-9]{2,6}", receipt["recordings"]), "來源目錄不符")
    source = readings.destination(compare.ARTIFACTS/receipt["recordings"])
    html = compare.bounded(out/"index.html", LIMIT)
    require(sha(html) == receipt["pageSha256"], "試音頁已變更")
    data, media = data_for(source, seeds, list(ROLE))
    require(compare.encoded(data) == compare.encoded(receipt["data"]) and page(data,media) == html,
            "試音與原始製作批次不符")
    result = dict(comparisonId=sha(html), batchSha256=sha(metrics), count=len(ROLE))
    if export:
        clips = []
        for row in data["rows"]:
            voice = {k:row[k] for k in ("voiceId", "personality", "emotion")}
            new = row["whole"]
            clip = {k:new[k] for k in ("sha256", "durationMs", "lufs", "estimatedTruePeakDb",
                                      "sourceSha256", "jobSha256", "anchorSha256", "seed")}
            clips.append(dict(**voice, **clip, text=LINE, scene=SCENE,
                              batchSha256=result["batchSha256"], audio=media[new["sha256"]]))
        result["clips"] = clips
    return result


def main(argv=None):
    readings._configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--recordings", type=Path)
    action.add_argument("--verify", type=Path)
    action.add_argument("--export", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--study", choices=("first", "axes", "cross"), help="Preview WAVs only, no candidate")
    parser.add_argument("--pick", action="append", metavar="VOICE/PERSONALITY/EMOTION=SEED")
    args = parser.parse_args(argv)
    try:
        if args.recordings:
            require(args.out, "需要 --out")
            picks = {}
            for v in args.pick or []:
                role, value = v.split("=")
                require(role in ROLE and role not in picks and re.fullmatch(r"[0-9]{1,10}", value)
                        and (not args.study or role in readings.SAMPLES[args.study]), "指定種子不符或重複")
                picks[role] = int(value)
            result = create(readings.destination(args.recordings), args.out, settings(picks), args.study)
        else:
            require(not args.out and not args.pick and not args.study, "覆核只接受完整比較頁")
            result = verified(args.verify or args.export, export=bool(args.export))
        print(json.dumps(result, ensure_ascii=False, allow_nan=False))
    except (OSError, KeyError, ValueError, TypeError, RuntimeError, ImportError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
