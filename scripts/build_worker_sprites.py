import os
import pathlib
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


def latest_artifact(prefix: str) -> pathlib.Path:
    if ART_DIR is None or not ART_DIR.exists():
        raise FileNotFoundError(
            f"Missing committed source asset for '{prefix}'. Place PNG grids in assets-src/workers/ or set WORKER_ARTIFACTS_DIR."
        )
    matches = sorted(ART_DIR.glob(f"{prefix}_*.*"), key=lambda p: p.stat().st_mtime)
    if not matches:
        raise FileNotFoundError(f"Missing generated artifact for prefix: {prefix}")
    return matches[-1]


def stage_raw_sources() -> None:
    SHEETS_DIR.mkdir(parents=True, exist_ok=True)
    SRC_WORKERS_DIR.mkdir(parents=True, exist_ok=True)
    SRC_MC_DIR.mkdir(parents=True, exist_ok=True)
    OUT_WORKER_DIR.mkdir(parents=True, exist_ok=True)

    sheet_map = {
        "onigiri_mc_sheet": SHEETS_DIR / "onigiri_mc_sheet.png",
        "staff_female_sheet": SHEETS_DIR / "staff_female_sheet.png",
        "staff_male_sheet": SHEETS_DIR / "staff_male_sheet.png",
    }
    for prefix, dest in sheet_map.items():
        if not dest.exists():
            src = latest_artifact(prefix)
            Image.open(src).convert("RGB").save(dest, "PNG")

    mc_chroma_dest = SRC_MC_DIR / "parts_chroma_sheet.png"
    if not mc_chroma_dest.exists():
        Image.open(latest_artifact("parts_chroma_sheet")).convert("RGB").save(mc_chroma_dest, "PNG")

    worker_grids = [
        "female_walk_grid",
        "female_put_grid",
        "female_wave_grid",
        "male_walk_grid",
        "male_put_grid",
        "male_wave_grid",
    ]
    for grid in worker_grids:
        dest = SRC_WORKERS_DIR / f"{grid}.png"
        if not dest.exists():
            Image.open(latest_artifact(grid)).convert("RGB").save(dest, "PNG")


def chroma_key_rgba(img_rgb: Image.Image) -> Image.Image:
    """
    Border-seeded chroma flood-fill + soft edge alpha & chroma-spill suppression.
    Protects interior whites (T-shirts, sneakers, rice balls) while cleanly removing #00FF00 background.
    """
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
    rgba = Image.fromarray(out, mode="RGBA")

    # Light alpha cleanup to remove 1px dust specks
    a_ch = rgba.getchannel("A").filter(ImageFilter.MedianFilter(size=3))
    rgba.putalpha(a_ch)
    return rgba


def extract_grid_frames(src_png: pathlib.Path, cols: int, rows: int, out_prefix: str) -> int:
    img = Image.open(src_png).convert("RGB")
    rgba = chroma_key_rgba(img)
    w, h = rgba.size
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
            resized = trimmed.resize((new_w, new_h), Image.Resampling.LANCZOS)

            canvas = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
            paste_x = (CANVAS_W - new_w) // 2
            paste_y = FOOT_BASELINE_Y - new_h
            canvas.paste(resized, (paste_x, paste_y), resized)

            out_webp = OUT_WORKER_DIR / f"{out_prefix}-{count:02d}.webp"
            canvas.save(out_webp, "WEBP", quality=92, method=6)
    return count


def main() -> None:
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
