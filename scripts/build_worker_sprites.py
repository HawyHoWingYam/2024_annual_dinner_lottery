import os
import pathlib
import re
import sys
import tempfile
from collections import deque

import numpy as np
from PIL import Image, ImageFilter

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
ART_DIR_ENV = os.environ.get("WORKER_ARTIFACTS_DIR", "").strip()
ART_DIR = pathlib.Path(ART_DIR_ENV) if ART_DIR_ENV else None
SHEETS_DIR = REPO_ROOT / "docs" / "character-sheets"
SRC_WORKERS_DIR = REPO_ROOT / "assets-src" / "workers"
SRC_MC_DIR = REPO_ROOT / "assets-src" / "onigiri_mc"
OUT_WORKER_DIR = REPO_ROOT / "product" / "src" / "worker"

CANVAS_W = 384
CANVAS_H = 512
TARGET_CHAR_H = 426
FOOT_BASELINE_Y = 490
SAFE_PREFIX_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")


def configure_utf8_streams() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            configure = getattr(stream, "reconfigure", None)
            if callable(configure):
                configure(encoding="utf-8", errors="backslashreplace")
        except (AttributeError, OSError, ValueError):
            pass


def resize_lanczos(im: Image.Image, size: tuple[int, int]) -> Image.Image:
    if im.size == size:
        return im.copy()
    # Pin pass order and premultiply only once across both passes.
    tw, th = size
    result = im.convert("RGBa") if im.mode == "RGBA" else im
    if result.width != tw:
        result = result.resize((tw, result.height), Image.Resampling.LANCZOS)
    if result.height != th:
        result = result.resize((tw, th), Image.Resampling.LANCZOS)
    return result.convert("RGBA") if im.mode == "RGBA" else result


def is_reparse_or_link(path: pathlib.Path) -> bool:
    try:
        return path.is_symlink() or getattr(path, "is_junction", lambda: False)()
    except OSError:
        return True  # Fail closed when the path cannot be inspected.


def ensure_local_path(path: pathlib.Path, *, root: pathlib.Path | None = None) -> pathlib.Path:
    unc = ("\\\\", "//")
    if os.fspath(path).startswith(unc) or path.drive.startswith(unc):
        raise ValueError(f"UNC path: {path}")
    absolute = path.absolute()
    if root is not None:
        root = ensure_local_path(root)
        relative = absolute.relative_to(root)
        if ".." in relative.parts:
            raise ValueError(f"Path escapes root: {path}")
        current = root
        for part in relative.parts[:-1]:
            current /= part
            if is_reparse_or_link(current):
                raise ValueError(f"Linked directory: {current}")
    if is_reparse_or_link(path):
        raise ValueError(f"Linked path: {path}")
    resolved = path.resolve(strict=False)
    if str(resolved).startswith(unc):
        raise ValueError(f"Resolved UNC path: {path}")
    if root is not None and not resolved.is_relative_to(root.resolve(strict=False)):
        raise ValueError(f"Path escapes root: {path}")
    return absolute


def save_image_atomic(img: Image.Image, dest: pathlib.Path, fmt: str, **kwargs) -> None:
    parent = ensure_local_path(dest.parent)
    dest = ensure_local_path(dest)
    parent.mkdir(parents=True, exist_ok=True)
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=parent, prefix=f".{dest.stem}-", suffix=f"{dest.suffix}.tmp", delete=False
        ) as tmp:
            tmp_path = pathlib.Path(tmp.name)
            img.save(tmp, fmt, **kwargs)
        os.replace(tmp_path, dest)
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def latest_artifact(prefix: str) -> pathlib.Path:
    if not isinstance(prefix, str) or not SAFE_PREFIX_RE.fullmatch(prefix):
        raise ValueError(f"Invalid artifact prefix: {prefix!r}")
    if ART_DIR is None or not ensure_local_path(ART_DIR).exists():
        raise FileNotFoundError(
            f"Missing committed source asset for '{prefix}'. Place PNG grids in assets-src/workers/ or set WORKER_ARTIFACTS_DIR."
        )
    matches = []
    for candidate in ART_DIR.glob(f"{prefix}_*.*"):
        ensure_local_path(candidate, root=ART_DIR)
        if candidate.is_file():
            matches.append(candidate)
    if not matches:
        raise FileNotFoundError(f"Missing generated artifact for prefix: {prefix}")
    return max(matches, key=lambda p: (p.stat().st_mtime, p.name))


def stage_raw_sources() -> None:
    for directory in (SHEETS_DIR, SRC_WORKERS_DIR, SRC_MC_DIR, OUT_WORKER_DIR):
        ensure_local_path(directory).mkdir(parents=True, exist_ok=True)

    sheet_map = {
        "onigiri_mc_sheet": SHEETS_DIR / "onigiri_mc_sheet.png",
        "staff_female_sheet": SHEETS_DIR / "staff_female_sheet.png",
        "staff_male_sheet": SHEETS_DIR / "staff_male_sheet.png",
        "parts_chroma_sheet": SRC_MC_DIR / "parts_chroma_sheet.png",
    }

    worker_grids = [
        "female_walk_grid",
        "female_put_grid",
        "female_wave_grid",
        "male_walk_grid",
        "male_put_grid",
        "male_wave_grid",
    ]
    sheet_map.update({grid: SRC_WORKERS_DIR / f"{grid}.png" for grid in worker_grids})
    for prefix, dest in sheet_map.items():
        if not ensure_local_path(dest).exists():
            with Image.open(latest_artifact(prefix)) as opened:
                save_image_atomic(opened.convert("RGB"), dest, "PNG")


def chroma_key_rgba(img_rgb: Image.Image) -> Image.Image:
    """
    Border-seeded chroma flood-fill + soft edge alpha & chroma-spill suppression.
    Protects interior whites (T-shirts, sneakers, rice balls) while cleanly removing #00FF00 background.
    """
    if img_rgb.width <= 0 or img_rgb.height <= 0:
        raise ValueError("Image dimensions must be positive")
    arr = np.array(img_rgb.convert("RGB"), dtype=np.float32)
    h, w, _ = arr.shape
    r, g, b = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]

    # Sample background green from border pixels
    border_pixels = np.concatenate([arr[0, :], arr[-1, :], arr[:, 0], arr[:, -1]], axis=0)
    bg_med = np.median(border_pixels, axis=0)

    dist_bg = np.sqrt(
        (r - bg_med[0]) ** 2 + (g - bg_med[1]) ** 2 + (b - bg_med[2]) ** 2
    )
    green_excess = g - np.maximum(r, b)
    is_green_candidate = (dist_bg < 118.0) | ((g > 115.0) & (green_excess > 34.0))

    # Flood-fill from all 4 image borders so internal greenish/light pixels are never punched out unless connected
    bg_mask = np.zeros((h, w), dtype=bool)
    q = deque()
    for x in range(w):
        if is_green_candidate[0, x]:
            bg_mask[0, x] = True
            q.append((x, 0))
        if is_green_candidate[h - 1, x]:
            bg_mask[h - 1, x] = True
            q.append((x, h - 1))
    for y in range(h):
        if is_green_candidate[y, 0] and not bg_mask[y, 0]:
            bg_mask[y, 0] = True
            q.append((0, y))
        if is_green_candidate[y, w - 1] and not bg_mask[y, w - 1]:
            bg_mask[y, w - 1] = True
            q.append((w - 1, y))

    while q:
        cx, cy = q.popleft()
        for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
            if 0 <= nx < w and 0 <= ny < h and not bg_mask[ny, nx] and is_green_candidate[ny, nx]:
                bg_mask[ny, nx] = True
                q.append((nx, ny))

    # Also clear isolated enclosed green holes (e.g. between arm and torso or between legs!)
    enclosed_green = (g > 135.0) & (green_excess > 52.0)
    bg_mask = bg_mask | enclosed_green

    alpha = np.where(bg_mask, 0.0, 255.0).astype(np.float32)

    # Soft feather & anti-aliased edge ramp on 1-2px boundary around foreground
    edge_ramp = np.clip((48.0 - green_excess) / 36.0, 0.0, 1.0)
    fg_edge = (~bg_mask) & (green_excess > 12.0)
    alpha = np.where(fg_edge, alpha * edge_ramp, alpha)

    # Suppress green chroma spill on edge pixels while preserving luminance
    spill = np.maximum(0.0, g - np.maximum(r, b))
    spill_mask = (~bg_mask) & (spill > 6.0)
    g_clean = np.where(spill_mask, np.maximum(r, b) + spill * 0.15, g)
    r_clean = np.where(spill_mask, np.clip(r + spill * 0.08, 0, 255), r)
    b_clean = np.where(spill_mask, np.clip(b + spill * 0.08, 0, 255), b)

    out = np.stack([r_clean, g_clean, b_clean, alpha], axis=-1).clip(0, 255).astype(np.uint8)
    rgba = Image.fromarray(out)

    # Light alpha cleanup to remove 1px dust specks
    a_ch = rgba.getchannel("A").filter(ImageFilter.MedianFilter(size=3))
    rgba.putalpha(a_ch)
    return rgba


def extract_grid_frames(src_png: pathlib.Path, cols: int, rows: int, out_prefix: str) -> int:
    if type(cols) is not int or cols <= 0 or type(rows) is not int or rows <= 0:
        raise ValueError("Grid dimensions must be positive integers")
    if not isinstance(out_prefix, str) or not SAFE_PREFIX_RE.fullmatch(out_prefix):
        raise ValueError(f"Invalid output prefix: {out_prefix!r}")
    src_png = ensure_local_path(src_png)
    output = ensure_local_path(OUT_WORKER_DIR)
    with Image.open(src_png) as opened:
        w, h = opened.size
        if w < cols or h < rows:
            raise ValueError("Image too small for grid")
        rgba = chroma_key_rgba(opened)
    cell_w = w / cols
    cell_h = h / rows

    count = 0
    for r_idx in range(rows):
        for c_idx in range(cols):
            count += 1
            x0 = max(0, int(round(c_idx * cell_w)))
            y0 = max(0, int(round(r_idx * cell_h)))
            x1 = min(w, int(round((c_idx + 1) * cell_w)))
            y1 = min(h, int(round((r_idx + 1) * cell_h)))

            cell = rgba.crop((x0, y0, x1, y1))
            alpha_np = np.array(cell.getchannel("A"))
            ys, xs = np.where(alpha_np > 24)
            if len(xs) == 0 or len(ys) == 0:
                raise RuntimeError(f"Empty cell ({r_idx},{c_idx}) in {src_png}")

            bx0, bx1 = int(xs.min()), int(xs.max()) + 1
            by0, by1 = int(ys.min()), int(ys.max()) + 1
            trimmed = cell.crop((bx0, by0, bx1, by1))

            tw, th = trimmed.size
            scale = TARGET_CHAR_H / float(th)
            new_w = max(1, min(CANVAS_W - 8, int(round(tw * scale))))
            new_h = TARGET_CHAR_H
            resized = resize_lanczos(trimmed, (new_w, new_h))

            canvas = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
            paste_x = (CANVAS_W - new_w) // 2
            paste_y = FOOT_BASELINE_Y - new_h
            canvas.paste(resized, (paste_x, paste_y), resized)

            out_webp = output / f"{out_prefix}-{count:02d}.webp"
            save_image_atomic(canvas, out_webp, "WEBP", quality=92, method=6)
    return count


def main() -> None:
    configure_utf8_streams()
    stage_raw_sources()
    jobs = [
        ("female_walk_grid.png", 4, 2, "female-walk"),
        ("female_put_grid.png", 3, 2, "female-put"),
        ("female_wave_grid.png", 4, 2, "female-wave"),
        ("male_walk_grid.png", 4, 2, "male-walk"),
        ("male_put_grid.png", 3, 2, "male-put"),
        ("male_wave_grid.png", 4, 2, "male-wave"),
    ]
    total = 0
    for filename, cols, rows, prefix in jobs:
        n = extract_grid_frames(SRC_WORKERS_DIR / filename, cols, rows, prefix)
        print(f"[build_worker_sprites] Built {n} aligned 384x512 WebP frames for {prefix}")
        total += n
    print(f"[build_worker_sprites] Complete! Total frames: {total}")


if __name__ == "__main__":
    main()
