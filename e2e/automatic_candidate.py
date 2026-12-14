"""Exercise the actual mixed public selection bridge in a disposable fixture only."""
import hashlib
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


def exercise(folder, expected):
    work, out = folder/"base", folder/"next"
    run("prepare", "--fixture", "--edge-beats", "--version", "TEMP-BASE",
        "--personalities", "lively", "--emotions", "excited", "--out", work)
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
    selection = folder/"TEST-ONLY.json"
    selection.write_text(json.dumps(dict(schema=2, baseVersion=jobs["version"], planHash=jobs["planHash"],
                                          comparisonId=expected["whole"]["comparisonId"],
                                          automaticId=expected["automatic"]["comparisonId"], picks=picks)),
                         encoding="utf-8")
    made = run("candidate", "--work", work, "--selection", selection, "--version", "TEMP-NEXT",
               "--comparison", ART/"expressive-compare-02", "--automatic-comparison", ART/"delivery-lab-02",
               "--out", out, "--python", sys.executable)
    assert made["changed"] == 20 and made["pending"] == len(unique)
    assert (out/"review-scoped.html").is_file() and not (out/"approved.json").exists()
    current = read(out/"jobs.json")
    assert current["fixture"] is True and current["entries"] == jobs["entries"]
    chosen = {r["takeId"]:r for r in current["candidate"]["replacements"]}
    assert {(r["voiceId"],r["scene"],r["sha256"]) for r in chosen.values()} == {
        (r["voiceId"],r["scene"],r["sha256"]) for r in picks}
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
    if not __debug__ or ART.resolve() != ART or len(sys.argv) != 1:
        raise SystemExit("Use unchanged synthetic inputs and enable assertions.")
    subprocess.run(["node", "server/scripts/demo_whole.cjs", "--check", "--auto"], check=True,
                   cwd=ROOT, stdout=subprocess.DEVNULL, timeout=180)
    expected = read(ART/"demo-whole-v3/manifest.json")
    assert expected["synthetic"] is True and expected["reviewStatus"] == "synthetic-unreviewed"
    with tempfile.TemporaryDirectory(dir=ART, prefix="TEMP-MIX-") as temp:
        result = exercise(Path(temp), expected)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
