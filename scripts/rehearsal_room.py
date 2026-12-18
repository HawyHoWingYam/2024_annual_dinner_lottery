"""Link existing local rehearsal assets without reading ballots, starting services or modifying inputs."""
import argparse
from contextlib import contextmanager
from hashlib import sha256
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "artifacts"
TEMPLATE = Path(__file__).with_name("rehearsal_room.html")
DEFAULTS = dict(showcase="showcase-01", comparison="expressive-compare-01",
                listening="listening-panel", gestures="pose-panel-01")
EXTRA = {**DEFAULTS, "comparison":"expressive-compare-02", "listening":"listening-whole",
         "gestures":"pose-panel-admin-01"}
REPORT = "report-live-03/index.html"
MATCH = "voice-match-01/index.html"
DELIVERY = "delivery-lab-02/index.html"
FILM_DIR = "mc-films-01"
FILMS = tuple(f"{FILM_DIR}/{title}.mp4" for title in ("handoff", "auto-first-female", "auto-first-male"))
FILM_INDEX = f"{FILM_DIR}/films.json"
EXTRA_NAME = "rehearsal-room-03.html"


DRIVE_REMOTE = 4


def _drive_type(root):
    if os.name == "nt":
        import ctypes
        get_type = ctypes.WinDLL("kernel32", winmode=0x800).GetDriveTypeW
        get_type.argtypes = [ctypes.c_wchar_p]
        get_type.restype = ctypes.c_uint
        return get_type(root)
    return None


def check_local_path(path):
    if (path.drive.startswith("\\\\") or str(path).startswith(("//", "\\\\"))
            or (path.drive and _drive_type(path.anchor) == DRIVE_REMOTE)):
        raise ValueError("請使用本機磁碟。")
    for item in (path, *path.parents):
        if item.is_symlink() or getattr(item, "is_junction", lambda: False)():
            raise ValueError("本機路徑不可包含連結。")
    if path.resolve() != path:
        raise ValueError("請指定本機絕對路徑。")


def _configure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, OSError, ValueError):
            pass


@contextmanager
def _new_file(path, verify=None):
    if path.exists() or path.is_symlink():
        raise FileExistsError(path.name)
    tmp = tempfile.NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.tmp-", delete=False)
    staged = Path(tmp.name)
    try:
        with tmp:
            yield tmp
            tmp.flush()
            os.fsync(tmp.fileno())
        if verify:
            verify(staged)
        try:
            os.link(staged, path)
        except FileExistsError:
            raise
        except OSError:
            # Some local filesystems do not support hard links.
            if path.exists() or path.is_symlink():
                raise FileExistsError(path.name) from None
            os.replace(staged, path)
    finally:
        staged.unlink(missing_ok=True)


def _atomic_write_new(path, data):
    with _new_file(path) as stream:
        stream.write(data)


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


def film_hashes(root):
    """Only three attested projection exports. No arbitrary source files or recordings."""
    check_local_path(root)
    path = root / FILM_INDEX
    if path.resolve() != path or not path.is_file() or path.stat().st_size > 2048:
        raise ValueError("欠缺合成試演影片清單。")
    saved = json.loads(path.read_text(encoding="utf-8"))
    if (not isinstance(saved, dict) or set(saved) != {"synthetic", "films"}
            or saved["synthetic"] is not True or not isinstance(saved["films"], dict)
            or set(saved["films"]) != set(FILMS) or len(set(saved["films"].values())) != len(FILMS)):
        raise ValueError("合成試演影片清單不符。")
    for name, expected in saved["films"].items():
        item = root / name
        if (item.resolve() != item or not item.is_file() or not 16 < item.stat().st_size < 128 * 1024**2
                or sha256(item.read_bytes()).hexdigest() != expected):
            raise ValueError("試演影片無法核對 " + name)
    return saved["films"]


def opening_page(folder):
    if folder is None:
        return ""
    if not isinstance(folder, str) or not re.fullmatch(r"opening-lab-[0-9]{2,6}", folder):
        raise ValueError("請指定開獎試音目錄名，例如 opening-lab-01。")
    return folder + "/index.html"


def render_html(template, folders, *, extra=False, hardware=False, audition=False, delivery=False,
                films=False, guide=True, opening=None):
    """Expand the selected local variant before checking individual assets."""
    if set(folders) != set(DEFAULTS):
        raise ValueError("欠缺綵排目錄。")
    page = opening_page(opening)
    if page and not extra:
        raise ValueError("開獎試音只適用於 --extra。")
    flags = {"opening":bool(page), "extra":extra, "hardware":extra and hardware, "audition":extra and audition,
             "delivery":extra and delivery, "guide":extra and guide,
             "automatic":extra and delivery and guide, "films":extra and films}
    def variant(match):
        on, _, off = match[2].partition("{% else %}")
        return on if flags[match[1]] else off
    # Expand the new command inside the ten-line block first. The earlier
    # 21/23-link templates remain reproducible for offline verification.
    html = re.sub(r"{% if (guide|automatic|films) %}(.*?){% endif %}", variant, template, flags=re.S)
    html = re.sub(r"{% if (extra|hardware|audition|delivery|opening) %}(.*?){% endif %}", variant, html, flags=re.S)
    html = html.replace("{{report}}", REPORT).replace("{{match}}", MATCH).replace("{{delivery}}", DELIVERY)
    html = html.replace("{{opening}}", page)
    for i, name in enumerate(FILMS):
        html = html.replace("{{film"+str(i)+"}}", name)
    for key, name in folders.items():
        html = html.replace("{{"+key+"}}", check_relative(name))
    if "{{" in html or "{%" in html:
        raise ValueError("仍有未設定的連結。")
    return html


def render(folders, root=None, *, extra=False, hardware=None, audition=None, delivery=None, films=None, guide=True,
           opening=None):
    root = (OUTPUT if root is None else root).absolute()
    check_local_path(root)
    # Optional report is decided at build time. A later report must not change
    # the expected contents of an existing file during browser verification.
    if hardware is None:
        hardware = extra and (root / REPORT).exists()
    if audition is None:
        audition = extra and (root / MATCH).exists()
    if delivery is None:
        delivery = extra and (root / DELIVERY).exists()
    if films is None:
        films = extra and (root / FILM_DIR).exists()
    if films and extra:
        film_hashes(root)
    html = render_html(TEMPLATE.read_text(encoding="utf-8"), folders, extra=extra,
                       hardware=hardware, audition=audition, delivery=delivery, films=films, guide=guide, opening=opening)
    parser = LocalLinks()
    parser.feed(html)
    parser.close()
    missing = []
    for item in sorted(parser.files):
        p = root / check_relative(item)
        if p.resolve() != p or not p.is_file() or not p.stat().st_size:
            missing.append(item)
    if missing:
        raise ValueError("請先準備本機素材，未建立新頁面。欠缺或不支援的檔案\n" + "\n".join(missing))
    return html, len(parser.files)


def main(argv=None):
    _configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--extra", action="store_true", help="Ten public lines, whole-line seats and optional equipment report")
    parser.add_argument("--opening", help="Include a specific synthetic opening-lab-NN in the extended menu")
    for key, name in DEFAULTS.items():
        parser.add_argument("--"+key, help=f"Folder under artifacts (default {name}, --extra {EXTRA[key]})")
    parser.add_argument("--name", help="New filename in artifacts (default rehearsal-room.html, --extra rehearsal-room-03.html)")
    parser.add_argument("--check", action="store_true", help="Check inputs and compare an existing named page without writing")
    args = parser.parse_args(argv)
    defaults = EXTRA if args.extra else DEFAULTS
    folders = {key:name if getattr(args,key) is None else getattr(args,key) for key,name in defaults.items()}
    if args.name is None:
        args.name = EXTRA_NAME if args.extra else "rehearsal-room.html"
    try:
        if "/" in args.name or "\\" in args.name or not args.name.startswith("rehearsal-room") or not args.name.endswith(".html"):
            raise ValueError("請指定 rehearsal-room 開頭的 HTML 檔名。")
        target = OUTPUT / check_relative(args.name)
        html, count = render(folders, extra=args.extra, opening=args.opening)
        if args.check:
            if target.exists() or target.is_symlink():
                if target.resolve() != target or not target.is_file() or target.stat().st_size > 1024*1024:
                    raise ValueError("只接受本機綵排室 HTML 檔。")
                saved = target.read_text(encoding="utf-8-sig")
                if saved != html and args.extra and not args.opening and DELIVERY not in html:
                    # The original ten-line menu predates the equipment note.
                    # Accept it only with exactly the same set of local files.
                    html, count = render(folders, extra=True, guide=False)
                if saved != html:
                    raise ValueError(f"{target.name} 跟目前的模板或 {count} 個連結不符。請用 --name 另建新入口。"
                                     "私人 ZIP 會直接由模板建立入口，原頁不受影響。")
                print(f"Checked {count} local files and existing {target.name}")
            else:
                print(f"Checked {count} local files for a new page. {target.name} has not been created.")
        else:
            if target.exists() or target.is_symlink():
                raise FileExistsError(target.name)
            _atomic_write_new(target, html.encode("utf-8"))
            print(f"Checked {count} local files, wrote {target.name}")
    except (OSError, ValueError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
