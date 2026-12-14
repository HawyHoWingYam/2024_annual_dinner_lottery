"""Make an anonymous, offline, side-by-side report from two programme runs."""
import argparse
import json
import math
from pathlib import Path

if __package__:
    from .machine_metrics import build_metrics
    from .programme import LOCAL_SHOW
else:
    from machine_metrics import build_metrics
    from programme import LOCAL_SHOW

TEMPLATE = Path(__file__).with_suffix(".html")
TOKEN = "__MC_ANONYMOUS_ROWS__"
STATUS = ("passed", "review", "failed", "blocked", "missing")
MODES = ("face", "upper", "full", "live", "manual", "auto")
FIELDS = ("seconds", "stageFps", "rigFps", "p95", "p99", "max", "cpu95", "rss95",
          "glitches", "drops", "togetherPct", "maxSpacingMs", "gpu95", "gapMs")
LIMIT = 65536


def validate(report):
    """Only known keys, statuses and finite measurements may enter the HTML."""
    def keys(obj, names):
        if type(obj) is not dict or set(obj) != set(names):
            raise ValueError("報告結構與本次測試版本不同。")

    def row(obj, names, status=False):
        keys(obj, (*names, "status") if status else names)
        if status and obj["status"] not in STATUS:
            raise ValueError("不支援的測試狀態。")
        for name in names:
            n = obj[name]
            if n is not None and (type(n) not in (float, int) or not 0 <= n <= 1e9 or not math.isfinite(n)):
                raise ValueError("量測欄位只接受有效數字或空值。")

    keys(report, ("schema", "cases", "soak", "tracked", "latency", "motion", "lipsync", "dress"))
    if type(report["schema"]) is not int or report["schema"] != 2:
        raise ValueError("不支援的報告版本。")
    keys(report["cases"], LOCAL_SHOW)
    if any(x not in STATUS for x in report["cases"].values()):
        raise ValueError("測試清單含不明狀態。")
    for kind, modes in [("soak", MODES), ("tracked", MODES[:3])]:
        keys(report[kind], modes)
        for item in report[kind].values():
            row(item, FIELDS, status=True)
    keys(report["latency"], ("female_lively", "male_host"))
    for item in report["latency"].values():
        row(item, ("p95", "glitches", "missing", "browserOutput"))
    row(report["motion"], ("p95", "missed"))
    row(report["lipsync"], ("name", "live"))
    row(report["dress"], ("seconds", "loops", "gaps"))
    return report


def read_run(path):
    path = Path(path)
    if path.is_file():
        if path.suffix != ".json" or path.stat().st_size > LIMIT:
            raise ValueError("請選擇匿名量測 JSON。")
        return validate(json.loads(path.read_bytes()))
    if not (path / "programme.json").is_file():
        raise ValueError("請先完成 programme.py 綵排，再指定有 programme.json 的輸出目錄。")
    return validate(build_metrics(path))


def write_report(folder, current, reference=None):
    current = validate(current)
    if reference is not None:
        validate(reference)
    source = TEMPLATE.read_text(encoding="utf-8")
    if source.count(TOKEN) != 1:
        raise ValueError("請核對報告模板版本。")
    payload = json.dumps([current, reference], allow_nan=False, separators=(",", ":"))
    html = source.replace(TOKEN, payload.replace("<", "\\u003c"))
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=False)
    with (folder / "machine-metrics.json").open("x", encoding="utf-8") as out:
        json.dump(current, out, indent=2, allow_nan=False)
        out.write("\n")
    with (folder / "index.html").open("x", encoding="utf-8") as out:
        out.write(html)
    return folder / "index.html"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", type=Path, required=True, help="Programme directory or anonymous metrics")
    parser.add_argument("--against", type=Path, help="Optional reference directory or anonymous metrics")
    parser.add_argument("--out", type=Path, required=True, help="New local output folder")
    args = parser.parse_args(argv)
    try:
        current = read_run(args.run)
        base = read_run(args.against) if args.against else None
        page = write_report(args.out, current, base)
    except (OSError, ValueError, TypeError, KeyError, RecursionError) as exc:
        parser.error(str(exc))
    print(page)
    print({s: list(current["cases"].values()).count(s) for s in STATUS})


if __name__ == "__main__":
    main()
