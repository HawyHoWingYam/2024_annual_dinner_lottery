"""Link existing local rehearsal assets without reading ballots, starting services or modifying inputs."""
import argparse
from html.parser import HTMLParser
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "artifacts"
TEMPLATE = Path(__file__).with_name("rehearsal_room.html")
DEFAULTS = dict(showcase="showcase-01", comparison="expressive-compare-01",
                listening="listening-panel", gestures="pose-panel-01")


class LocalLinks(HTMLParser):
    def __init__(self):
        super().__init__()
        self.files = set()

    def handle_starttag(self, tag, attrs):
        for key, value in attrs:
            if key in {"href", "src", "poster"} and value and not value.startswith("#"):
                self.files.add(value)


def check_relative(name):
    if not isinstance(name, str) or not all(
            re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", part) and not part.endswith(".")
            for part in name.split("/")):
        raise ValueError("請用 artifacts 內以英數、底線或連字號命名的相對路徑。")
    return name


def render(folders, root=None):
    if set(folders) != set(DEFAULTS):
        raise ValueError("欠缺綵排目錄。")
    html = TEMPLATE.read_text(encoding="utf-8")
    for key, name in folders.items():
        html = html.replace("{{"+key+"}}", check_relative(name))
    if "{{" in html:
        raise ValueError("仍有未設定的連結。")
    parser = LocalLinks()
    parser.feed(html)
    parser.close()
    root = (OUTPUT if root is None else root).absolute()
    missing = []
    for item in sorted(parser.files):
        p = root / check_relative(item)
        if p.resolve() != p or not p.is_file() or not p.stat().st_size:
            missing.append(item)
    if missing:
        raise ValueError("請先準備本機素材，未建立新頁面。欠缺或不支援的檔案\n" + "\n".join(missing))
    return html, len(parser.files)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    for key, name in DEFAULTS.items():
        parser.add_argument("--"+key, default=name, help="Folder under artifacts (default %(default)s)")
    parser.add_argument("--name", default="rehearsal-room.html", help="New filename in artifacts")
    parser.add_argument("--check", action="store_true", help="Check linked files without writing")
    args = parser.parse_args(argv)
    try:
        if "/" in args.name or not args.name.startswith("rehearsal-room") or not args.name.endswith(".html"):
            raise ValueError("請指定 rehearsal-room 開頭的 HTML 檔名。")
        target = OUTPUT / check_relative(args.name)
        html, count = render({key:getattr(args,key) for key in DEFAULTS})
        if not args.check:
            with target.open("x", encoding="utf-8", newline="\n") as f:
                f.write(html)
        print(f"Checked {count} local files" + ("" if args.check else f", wrote {target.name}"))
    except (OSError, ValueError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
