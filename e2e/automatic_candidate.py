"""Exercise the actual mixed public selection bridge in a disposable fixture only."""
import argparse
import hashlib
import re
import json
import math
import struct
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ART = ROOT / "artifacts"


def run(*args):
    raw = subprocess.check_output(["node", "server/scripts/voice_pack.js", *args],
                                  cwd=ROOT, timeout=240)
    return json.loads(raw)


def read(file):
    assert file.is_file() and file.resolve() == file
    return json.loads(file.read_bytes())


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def tone(file, index):
    # Deliberately different from any intelligible recording. All unchanged
    # takes, including four fictitious names, must stay byte-identical.
    block = struct.pack("<240h", *(round((1100+index*5)*math.sin(2*math.pi*i/60)) for i in range(240)))
    with wave.open(str(file), "wb") as stream:
        stream.setparams((1, 2, 24000, 0, "NONE", "PCM"))
        stream.writeframes(block*60)


def exercise(folder, expected, opening=None):
    work, out = folder/"base", folder/"next"
    run("prepare", "--fixture", "--edge-beats", "--version", "TEMP-BASE",
        "--personalities", "lively,playful,warm,calm,formal" if opening else "lively",
        "--emotions", "neutral,happy,excited,surprised,tense,touched,playful" if opening else "excited",
        "--out", work)
    jobs = read(work/"jobs.json")
    assert jobs["fixture"] is True
    unique = {r["takeId"]:r for r in jobs["entries"]}
    metrics = []
    for index, (key, row) in enumerate(unique.items()):
        path = work/"takes"/(key+".wav")
        tone(path, index)
        metrics.append(dict(takeId=key, voiceId=row["voiceId"], sha256=digest(path)))
    (work/"metrics.json").write_text(json.dumps(metrics), encoding="utf-8")
    picks = []
    for group in ("whole", "automatic"):
        records = expected[group]["replacements"]
        assert len(records) == 10
        for record in records:
            pick = {k:record[k] for k in ("voiceId","scene","sha256")}
            pick.update(personality="lively", emotion="excited")
            if group == "automatic":
                pick.update(useCount=1)
            picks.append(pick)
    args = []
    choices = dict(schema=2, baseVersion=jobs["version"], planHash=jobs["planHash"],
                   comparisonId=expected["whole"]["comparisonId"], automaticId=expected["automatic"]["comparisonId"])
    if opening:
        doc = read(opening/"metrics.json")
        assert doc["synthetic"] is True and doc["reviewStatus"] == "synthetic-unreviewed"
        assert doc["pageSha256"] == digest(opening/"index.html")
        choices.update(schema=3, openingId=doc["pageSha256"])
        args = ["--opening-comparison", opening]
        picks = [p for p in picks if p["scene"] != "auto_open"]
        for row in doc["data"]["rows"]:
            choice = {k:row[k] for k in ("voiceId", "personality", "emotion")}
            picks.append({**choice, "from":"opening", "scene":"auto_open", "useCount":1,
                          "sha256":row["whole"]["sha256"]})
    selection = folder/"TEST-ONLY.json"
    selection.write_text(json.dumps(dict(choices, picks=picks)), encoding="utf-8")
    made = run("candidate", "--work", work, "--selection", selection, "--version", "TEMP-NEXT",
               "--comparison", ART/"expressive-compare-02", "--automatic-comparison", ART/"delivery-lab-02",
               *args, "--out", out, "--python", sys.executable)
    assert made["changed"] == (88 if opening else 20) and made["pending"] == len(unique)
    assert (out/"review-scoped.html").is_file() and not (out/"approved.json").exists()
    current = read(out/"jobs.json")
    assert current["fixture"] is True and current["entries"] == jobs["entries"]
    chosen = {r["takeId"]:r for r in current["candidate"]["replacements"]}
    fields = ("voiceId","personality","emotion","scene","sha256")
    assert {tuple(r[k] for k in fields) for r in chosen.values()} == {tuple(r[k] for k in fields) for r in picks}
    assert sum(r.get("from")=="opening" for r in chosen.values()) == (70 if opening else 0)
    names = 0
    for original in metrics:
        key = original["takeId"]
        dest = out/"takes"/(key+".wav")
        assert digest(work/"takes"/dest.name) == original["sha256"]
        if unique[key]["category"] == "award-winner":
            names += 1
            assert key not in chosen
        assert digest(dest) == chosen.get(key, original)["sha256"]
    assert names == 4
    coverage = run("coverage", "--work", out, "--fixture")
    assert coverage["sourceChecked"] and coverage["totals"]["approved"] == coverage["totals"]["unavailable"] == 0
    assert coverage["totals"]["pending"] == len(unique)
    return dict(testOnly=True, changed=len(chosen), pending=len(unique), namesRetained=names, approved=0)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--opening", type=Path, help="Also check all 70 performances of the opening")
    args = parser.parse_args()
    opening = args.opening.absolute() if args.opening else None
    if opening and (opening.parent != ART or opening.resolve() != opening or
                    not re.fullmatch("opening-lab-[0-9]{2,6}", opening.name)):
        parser.error("Only a local opening comparison is supported")
    if not __debug__ or ART.resolve() != ART:
        raise SystemExit("Use unchanged synthetic inputs and enable assertions.")
    subprocess.run(["node", "server/scripts/demo_whole.cjs", "--check", "--auto"], check=True,
                   cwd=ROOT, stdout=subprocess.DEVNULL, timeout=180)
    expected = read(ART/"demo-whole-v3/manifest.json")
    assert expected["synthetic"] is True and expected["reviewStatus"] == "synthetic-unreviewed"
    with tempfile.TemporaryDirectory(dir=ART, prefix="TEMP-MIX-") as temp:
        result = exercise(Path(temp), expected, opening)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
