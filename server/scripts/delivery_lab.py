"""Build an offline two-way listening comparison from verified synthetic jobs only."""
import argparse
import json
import os
from pathlib import Path
import re
import wave

if __package__:
    from . import cosy_pilot as cosy, expressive_challenge as challenge, expressive_compare as compare
    from . import whole_handoff as base
else:
    import cosy_pilot as cosy
    import expressive_challenge as challenge
    import expressive_compare as compare
    import whole_handoff as base


FORMAT = "delivery-lab-v1"
TEMPLATE = Path(__file__).with_suffix(".html")


def synthetic_pairs(folder):
    batch = cosy.load_verified(folder)
    for item in batch["clips"]:
        voice, scene = item["voiceId"], item["scene"]
        ref = base.PINS[voice, scene]
        controls = [
            compare.take("whole", "VoxCPM2", base.SOURCE / "audio" / (ref+".wav"), ref),
            compare.take("whole", "CosyVoice 3 · 實驗版，未通過核音", folder/item["path"], item["sha256"],
                         style=item["style"], seed=item["seed"], anchorSha256=item["anchorSha256"])]
        yield (voice,scene), (base.LINES[scene], controls, batch["id"])


def challenge_pairs(folder):
    batch = challenge.load_verified(folder)
    for item in batch["groups"]:
        scene = item["scene"]
        first, last = item["versions"]
        label = "VoxCPM2 · 保留原日語" if scene == "welcome" else "VoxCPM2"
        if batch["options"].get("respell") and scene in ("welcome","award"):
            label += " · 讀音調整"
        controls = [
            compare.take("baseline", "Edge · 原節奏" if scene == "welcome" else "Edge · 原稿",
                         folder/first["path"], first["sha256"]),
            compare.take("whole", label, folder/last["path"], last["sha256"],
                         seed=item["seed"], anchorSha256=item["anchorSha256"])]
        yield (item["voiceId"],scene), (item["text"], controls, batch["id"])


def collect(paths, read, scenes):
    if not paths:
        return {}
    selected, batches = {}, set()
    for folder in paths:
        seen = set()
        for key, entry in read(folder.absolute()):
            compare.require(entry[2] not in batches, "不可重複提供同一批次")
            compare.require(key not in seen, "批次內的試音重複")
            seen.add(key)
            if key in selected:
                print("Replace", *key, "from", folder.name)
            selected[key] = entry
        compare.require(seen, "找不到試音")
        batches.update(selected[k][2] for k in seen)
    expected = [(v,s) for v in base.ROLES for s in scenes]
    compare.require(set(selected) == set(expected), "須備齊指定的六組試音")
    return {k:selected[k] for k in expected}


def page(report, media):
    template = TEMPLATE.read_text(encoding="utf-8")
    compare.require(template.count("{{PAYLOAD}}") == 1, "請核對試音室模板")
    payload = json.dumps(dict(report=report, audio=media), ensure_ascii=False, allow_nan=False,
                         separators=(",",":")).replace("<", r"\u003c")
    return template.replace("{{PAYLOAD}}", payload).encode("utf-8")


def build(out, models, challenges):
    out = base.physical(out.absolute())
    compare.require(out.parent==base.ART and re.fullmatch("delivery-lab-[a-zA-Z0-9_-]+", out.name)
                    and not out.exists(), "請指定 artifacts/delivery-lab-新編號")
    compare.require(models or challenges, "請提供 --cosy 或 --challenge 已完成的試音批次")
    for key in compare.THREADS:
        os.environ[key] = "1"
    compare.audio_tools()
    items = collect(models, synthetic_pairs, base.LINES)
    items.update(collect(challenges, challenge_pairs, challenge.SCENES))
    groups, media = [], {}
    for key, (text, clips, source) in items.items():
        group = compare.match_audio(key, text, clips, media)
        groups.append(dict(**group, sourceId=source))
    report = dict(format=FORMAT, synthetic=True, reviewStatus="synthetic-unreviewed",
                  ceilingDbTP=compare.mix.CEILING, sampleRate=compare.mix.SR, groups=groups)
    html = page(report, media)
    report["pageSha256"] = compare.sha(html)
    out.mkdir()
    with (out/"index.html").open("xb") as f:
        f.write(html)
    with (out/"metrics.json").open("x", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2, allow_nan=False)
    print(out.name, len(groups), "pairs", len(media), "files", report["pageSha256"][:12])


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--cosy", nargs="+", action="extend", type=Path, help="CosyVoice batches, last take per line wins")
    p.add_argument("--challenge", nargs="+", action="extend", type=Path, help="Extended batches, last take per line wins")
    p.add_argument("--out", required=True, type=Path)
    args = p.parse_args(argv)
    try:
        build(args.out, args.cosy, args.challenge)
    except (ValueError, OSError, KeyError, TypeError, RuntimeError, wave.Error, EOFError, ImportError) as exc:
        p.error(str(exc))


if __name__ == "__main__":
    main()
