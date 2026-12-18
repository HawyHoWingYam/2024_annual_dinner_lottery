"""Rebuild numbered source layers into a new rehearsal directory or verify an existing rig."""
import argparse
import errno
import hashlib
import io
import json
import math
import os
import pathlib
import platform
import re
import shutil
import struct
import sys
import tempfile
import time
import zlib
from collections.abc import Sequence
from collections import deque
import numpy as np
import PIL
from PIL import Image, ImageDraw, ImageFilter

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCE_PROFILE = pathlib.Path(__file__).with_name("onigiri_mc_manifest.json")
V21_PROFILE = pathlib.Path(__file__).with_name("onigiri_mc_v21_manifest.json")
V22_PROFILE = pathlib.Path(__file__).with_name("onigiri_mc_v22_manifest.json")
PROFILES = {
    "v2": SOURCE_PROFILE,
    "v2.1": V21_PROFILE,
    "v2.2": V22_PROFILE,
}
DEFAULT_V22_ARMS_REL = pathlib.Path("artifacts/arm-repaint-v22/final")
V22_PAIR_ARMS = (
    ("wave", "arm_L", "arm_R_wave"),
    ("thumbsup", "arm_L_thumbsup", "arm_R_thumbsup"),
    ("cheer", "arm_L_cheer", "arm_R_cheer"),
    ("idle", "arm_L_idle", "arm_R_idle"),
)
V22_PAIRED_BOTH_ARMS = ("arm_both_onigiri", "arm_both_heart_hollow", "arm_both_heart_glow")
V22_GRIP_ARM_IDS = ("arm_L", "arm_L_cheer", "arm_R_cheer", "arm_R_wave")
V22_ALL_ARM_IDS = (
    "arm_L", "arm_L_idle", "arm_L_cheer", "arm_L_thumbsup", "arm_L_finger_heart", "arm_L_mini_heart",
    "arm_R", "arm_R_idle", "arm_R_cheer", "arm_R_thumbsup", "arm_R_wave", "arm_R_chopsticks",
    "arm_both_heart", "arm_both_heart_hollow", "arm_both_heart_glow", "arm_both_onigiri",
)
V22_OVERRIDE_IDS = frozenset(V22_ALL_ARM_IDS) - {"arm_R", "arm_both_heart"}
PACK_REL = pathlib.Path("public/characters/onigiri_mc")
DESCRIPTOR_REL = pathlib.Path("src/characters/onigiri_mc/pack.json")
PART_PAD = 6

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
PRODUCT_DIGEST_RAW = "raw-sha256"
PRODUCT_DIGEST_RGBA = "rgba-sha256-v1"
PRODUCT_DIGEST_MODES = {PRODUCT_DIGEST_RAW, PRODUCT_DIGEST_RGBA}

CANVAS_W = 864
CANVAS_H = 1152

# Canonical 16:9 master geometry (2720x1530) -> 864x1152 stage mapping
# Keeps generous margins on all 4 sides for ±55 deg dance arms, +42px jump, +68px hat pop, and held props.
SRC_W = 2720
SRC_H = 1530
SRC_CENTER_X = 1350.5
SRC_HAT_TOP_Y = 123.0
STAGE_SCALE = 0.44
DST_CENTER_X = 432.0
DST_HAT_TOP_Y = 264.0


DRIVE_REMOTE = 4


def _configure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8")
            except (AttributeError, OSError, ValueError):
                pass


def _win_drive_type(root: str) -> int | None:
    if os.name != "nt":
        return None
    try:
        import ctypes
        return int(ctypes.windll.kernel32.GetDriveTypeW(root))
    except (AttributeError, OSError, ValueError):
        return None


def _is_remote_path(path: pathlib.Path) -> bool:
    drive = path.drive
    if str(path).startswith(("\\\\", "//")) or drive.startswith("\\\\"):
        return True
    if not drive:
        return False
    root = drive if drive.endswith("\\") else drive + "\\"
    return _win_drive_type(root) == DRIVE_REMOTE


def _has_symlink_component(path: pathlib.Path) -> bool:
    for candidate in (path, *path.parents):
        try:
            if candidate.is_symlink() or (hasattr(candidate, "is_junction") and candidate.is_junction()):
                return True
        except OSError:
            return True
    return False


def _require_local_path(path: pathlib.Path, label: str = "path") -> pathlib.Path:
    raw = pathlib.Path(path)
    if _is_remote_path(raw):
        raise ValueError(f"Remote or UNC path not allowed for {label}")
    abs_path = raw.absolute()
    if _is_remote_path(abs_path):
        raise ValueError(f"Remote or UNC path not allowed for {label}")
    if _has_symlink_component(abs_path):
        raise ValueError(f"Symlink path not allowed for {label}")
    return abs_path


def _is_finite_number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _require_finite(value, label) -> float:
    if not _is_finite_number(value):
        raise ValueError(f"{label} must be finite")
    return float(value)


def _require_int(value, label, *, min_value=None, max_value=None) -> int:
    if (not isinstance(value, int) or isinstance(value, bool)
            or (min_value is not None and value < min_value)
            or (max_value is not None and value > max_value)):
        raise ValueError(f"Invalid integer for {label}: {value!r}")
    return value


def _require_point(pt, label) -> tuple[float, float]:
    if not isinstance(pt, Sequence) or isinstance(pt, (str, bytes, bytearray)) or len(pt) != 2:
        raise ValueError(f"{label} must be a pair of coordinates")
    return _require_finite(pt[0], label), _require_finite(pt[1], label)


def _require_opacity(value) -> None:
    if not 0 <= _require_finite(value, "opacity") <= 1:
        raise ValueError("opacity must be in [0, 1]")


def resize_lanczos(im: Image.Image, size: tuple[int, int]) -> Image.Image:
    """Pin pass order across Pillow versions and premultiply only once."""
    if not isinstance(size, (tuple, list)) or len(size) != 2:
        raise ValueError("Expected width and height")
    for dimension in size:
        _require_int(dimension, "resize dimension", min_value=1)
    if im.size == size:
        return im.copy()
    tw, th = size
    pm = im.convert("RGBa") if im.mode == "RGBA" else im
    if pm.width != tw:
        pm = pm.resize((tw, pm.height), Image.Resampling.LANCZOS)
    if pm.height != th:
        pm = pm.resize((tw, th), Image.Resampling.LANCZOS)
    return pm.convert("RGBA") if im.mode == "RGBA" else pm


def read_layer(p: pathlib.Path) -> Image.Image:
    p = _require_local_path(p, "source layer")
    with p.open("rb") as source:
        raw = source.read(8)
    if raw != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"{p} is not a real PNG file (bad signature: {raw!r})")
    im = Image.open(p)
    if im.mode != "RGBA":
        raise ValueError(f"{p} has mode {im.mode}, expected true-alpha RGBA PNG")
    arr = np.array(im)
    zero_ratio = float((arr[:, :, 3] == 0).mean())
    if zero_ratio < 0.05:
        raise ValueError(f"{p} appears opaque (alpha==0 ratio {zero_ratio:.3f}); check for fake checkerboard")
    if im.size != (SRC_W, SRC_H):
        im = resize_lanczos(im, (SRC_W, SRC_H))
    return im


def src_to_dst(sx: float, sy: float) -> tuple[float, float]:
    _require_finite(sx, "sx")
    _require_finite(sy, "sy")
    dx = DST_CENTER_X + (sx - SRC_CENTER_X) * STAGE_SCALE
    dy = DST_HAT_TOP_Y + (sy - SRC_HAT_TOP_Y) * STAGE_SCALE
    return _require_finite(dx, "dx"), _require_finite(dy, "dy")


def tight_bbox(im: Image.Image, thresh: int = 12) -> tuple[int, int, int, int] | None:
    a = np.array(im.getchannel("A"))
    ys, xs = np.where(a > thresh)
    if len(xs) == 0:
        return None
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def crop_and_scale_canvas_layer(
    im: Image.Image,
    extra_scale: float = 1.0,
    anchor_src: tuple[float, float] | None = None,
    target_src: tuple[float, float] | None = None,
    alpha_thresh: int = 12,
) -> tuple[Image.Image, int, int]:
    """Crop tight alpha bbox from 2720x1530 canvas-locked layer and map to 864x1152 stage coords."""
    if _require_finite(extra_scale, "extra_scale") <= 0:
        raise ValueError("extra_scale must be positive")
    _require_int(alpha_thresh, "alpha_thresh", min_value=0, max_value=254)
    if anchor_src is not None:
        _require_point(anchor_src, "anchor_src")
    if target_src is not None:
        _require_point(target_src, "target_src")
    bb = tight_bbox(im, alpha_thresh)
    if bb is None:
        raise ValueError("Empty alpha layer encountered")
    x0, y0, x1, y1 = bb
    crop = im.crop((x0, y0, x1, y1))
    bw, bh = x1 - x0, y1 - y0
    eff_scale = STAGE_SCALE * extra_scale
    tw = max(1, int(round(bw * eff_scale)))
    th = max(1, int(round(bh * eff_scale)))
    resized = resize_lanczos(crop, (tw, th))

    if anchor_src is not None and target_src is not None:
        ax, ay = anchor_src
        tx, ty = target_src
        dst_tx, dst_ty = src_to_dst(tx, ty)
        rel_ax = (ax - x0) * eff_scale
        rel_ay = (ay - y0) * eff_scale
        dx = int(round(dst_tx - rel_ax))
        dy = int(round(dst_ty - rel_ay))
    elif anchor_src is not None:
        ax, ay = anchor_src
        dst_ax, dst_ay = src_to_dst(ax, ay)
        rel_ax = (ax - x0) * eff_scale
        rel_ay = (ay - y0) * eff_scale
        dx = int(round(dst_ax - rel_ax))
        dy = int(round(dst_ay - rel_ay))
    else:
        dx_f, dy_f = src_to_dst(x0, y0)
        dx, dy = int(round(dx_f)), int(round(dy_f))
    return resized, dx, dy


def split_horizontal_clusters(im: Image.Image, expected_count: int, merge_gap: int = 58, thresh: int = 16) -> list[Image.Image]:
    """Split a horizontal multi-prop RGBA sheet cleanly into left-to-right cropped prop images."""
    a = np.array(im.getchannel("A")) > thresh
    col_has = a.any(axis=0)
    runs = []
    start = None
    for x, val in enumerate(col_has):
        if val and start is None:
            start = x
        elif not val and start is not None:
            runs.append((start, x))
            start = None
    if start is not None:
        runs.append((start, len(col_has)))

    merged: list[tuple[int, int]] = []
    for r0, r1 in runs:
        if merged and r0 <= merged[-1][1] + merge_gap:
            merged[-1] = (merged[-1][0], r1)
        else:
            merged.append((r0, r1))

    # Filter out tiny stray noise columns (< 30px wide)
    merged = [(x0, x1) for x0, x1 in merged if (x1 - x0) >= 30]
    if len(merged) != expected_count:
        raise RuntimeError(f"Expected {expected_count} props on sheet, found {len(merged)}: {merged}")

    out = []
    for x0, x1 in merged:
        sub = im.crop((x0, 0, x1, im.height))
        bb = tight_bbox(sub, thresh=10)
        if bb is None:
            raise RuntimeError(f"Empty prop cluster in x={x0}..{x1}")
        out.append(sub.crop(bb))
    return out


def extract_face06_micro_parts(im06: Image.Image):
    """
    Separate 06_face_eyes_brows_blush.png into:
    - brow_R, brow_L
    - blush_R, blush_L
    - eye_R_sclera (3D glossy dark button eye base, ZERO white outline!), eye_L_sclera
    - eye_R_iris, eye_L_iris (subtle warm amber bounce sheen for stencil gaze movement)
    - eye_R_highlight_main/sub, eye_L_highlight_main/sub (real extracted 3D catchlights!)
    """
    arr = np.array(im06, dtype=np.uint8)
    h, w, _ = arr.shape
    mid_x = w // 2  # 1360

    # 1. Eyebrows live cleanly above y=505
    brow_r_crop = im06.crop((1020, 410, mid_x, 505))
    brow_l_crop = im06.crop((mid_x, 410, 1700, 505))
    br_bb = tight_bbox(brow_r_crop, 14)
    bl_bb = tight_bbox(brow_l_crop, 14)
    if br_bb is None or bl_bb is None:
        raise ValueError("06_face_eyes_brows_blush.png is missing expected eyebrow pixels")
    brow_r_box = (1020 + br_bb[0], 410 + br_bb[1], 1020 + br_bb[2], 410 + br_bb[3])
    brow_l_box = (mid_x + bl_bb[0], 410 + bl_bb[1], mid_x + bl_bb[2], 410 + bl_bb[3])

    def extract_side_eye_and_blush(x_start: int, x_end: int):
        roi = arr[505:790, x_start:x_end].copy()
        r = roi[:, :, 0].astype(np.int16)
        g = roi[:, :, 1].astype(np.int16)
        b = roi[:, :, 2].astype(np.int16)
        a = roi[:, :, 3]

        # Dark glossy eye core
        dark = (a > 120) & (r < 145) & (g < 130) & (b < 120)
        ys, xs = np.where(dark)
        if len(xs) == 0:
            raise ValueError("06_face_eyes_brows_blush.png is missing expected dark eye core pixels")
        ex0, ex1 = int(xs.min()), int(xs.max())
        ey0, ey1 = int(ys.min()), int(ys.max())
        ecx = (ex0 + ex1) * 0.5
        ecy = (ey0 + ey1) * 0.5
        erx = (ex1 - ex0) * 0.5 + 3.5
        ery = (ey1 - ey0) * 0.5 + 3.5

        yy, xx = np.mgrid[0:roi.shape[0], 0:roi.shape[1]]
        ell_d = ((xx - ecx) / erx) ** 2 + ((yy - ecy) / ery) ** 2

        # Soft elliptical mask separating eye from touching blush halo
        eye_weight = np.clip((1.06 - ell_d) / 0.14, 0.0, 1.0)
        blush_weight = 1.0 - eye_weight

        # Blush image (everything outside the eye ellipse)
        blush_arr = roi.copy()
        blush_arr[:, :, 3] = np.round(blush_arr[:, :, 3].astype(np.float32) * blush_weight).astype(np.uint8)
        blush_img_full = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        blush_img_full.paste(Image.fromarray(blush_arr, "RGBA"), (x_start, 505))

        # Raw eye image (exact 3D glossy dark-espresso button eye from NB3)
        eye_arr = roi.copy()
        eye_arr[:, :, 3] = np.round(eye_arr[:, :, 3].astype(np.float32) * eye_weight).astype(np.uint8)

        # Extract bright specular catchlights inside the eye for independent jelly/gaze motion
        lum = 0.299 * r + 0.587 * g + 0.114 * b

        def find_hl_components(lum_thresh: float, min_pts: int):
            hl_mask = (ell_d < 0.88) & (eye_arr[:, :, 3] > 180) & (lum > lum_thresh) & ((r - b) < 42)
            hh, hw = hl_mask.shape
            vis = np.zeros_like(hl_mask, dtype=bool)
            comps = []
            for y in range(hh):
                for x in range(hw):
                    if hl_mask[y, x] and not vis[y, x]:
                        q = deque([(x, y)])
                        vis[y, x] = True
                        pts = []
                        while q:
                            cx, cy = q.popleft()
                            pts.append((cx, cy))
                            for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
                                if 0 <= nx < hw and 0 <= ny < hh and hl_mask[ny, nx] and not vis[ny, nx]:
                                    vis[ny, nx] = True
                                    q.append((nx, ny))
                        if len(pts) >= min_pts:
                            comps.append(pts)
            comps.sort(key=len, reverse=True)
            return comps, hh, hw

        hl_comps, hh, hw = find_hl_components(185.0, 12)
        if len(hl_comps) < 2:
            soft_comps, hh, hw = find_hl_components(148.0, 5)
            if len(soft_comps) >= 2:
                hl_comps = soft_comps

        hl_main_full = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        hl_sub_full = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        sclera_arr = eye_arr.copy()

        def paint_hl_and_clean(pts, target_full: Image.Image):
            ys_p = [p[1] for p in pts]
            xs_p = [p[0] for p in pts]
            hx0, hx1 = max(0, min(xs_p) - 2), min(hw, max(xs_p) + 3)
            hy0, hy1 = max(0, min(ys_p) - 2), min(hh, max(ys_p) + 3)
            # Soft radial catchlight patch preserving authentic NB3 anti-aliased specular glow
            patch = np.zeros((hy1 - hy0, hx1 - hx0, 4), dtype=np.uint8)
            hcx = (min(xs_p) + max(xs_p)) * 0.5
            hcy = (min(ys_p) + max(ys_p)) * 0.5
            hrad = max(2.0, math.sqrt(len(pts) / math.pi) + 2.0)
            pyy, pxx = np.mgrid[hy0:hy1, hx0:hx1]
            pd = np.sqrt((pxx - hcx) ** 2 + (pyy - hcy) ** 2) / hrad
            w_hl = np.clip(1.0 - np.maximum(0.0, pd - 0.55) / 0.45, 0.0, 1.0)
            patch[:, :, 0] = 255
            patch[:, :, 1] = 253
            patch[:, :, 2] = 248
            patch[:, :, 3] = np.round(w_hl * 248).astype(np.uint8)
            target_full.paste(Image.fromarray(patch, "RGBA"), (x_start + hx0, 505 + hy0))
            # Clean catchlight area on sclera base with matching glossy dark espresso tone
            clean_mask = pd < 1.05
            blend = np.clip(1.0 - np.maximum(0.0, pd - 0.65) / 0.4, 0.0, 1.0)
            sub_s = sclera_arr[hy0:hy1, hx0:hx1].astype(np.float32)
            base_col = np.array([34.0, 22.0, 17.0], dtype=np.float32)
            for c_i in range(3):
                sub_s[:, :, c_i] = np.where(
                    clean_mask,
                    sub_s[:, :, c_i] * (1.0 - blend) + base_col[c_i] * blend,
                    sub_s[:, :, c_i],
                )
            sclera_arr[hy0:hy1, hx0:hx1] = np.clip(sub_s, 0, 255).astype(np.uint8)

        if len(hl_comps) >= 1:
            paint_hl_and_clean(hl_comps[0], hl_main_full)
        if len(hl_comps) >= 2:
            paint_hl_and_clean(hl_comps[1], hl_sub_full)
        else:
            # Synthesize subtle secondary specular pinpoint symmetrically in lower-right eye quadrant
            sub_cx = ecx + erx * 0.28
            sub_cy = ecy + ery * 0.24
            sub_rad = max(4.0, min(erx, ery) * 0.14)
            sx0, sx1 = max(0, int(sub_cx - sub_rad - 2)), min(hw, int(sub_cx + sub_rad + 3))
            sy0, sy1 = max(0, int(sub_cy - sub_rad - 2)), min(hh, int(sub_cy + sub_rad + 3))
            if sx1 > sx0 and sy1 > sy0:
                pyy, pxx = np.mgrid[sy0:sy1, sx0:sx1]
                pd = np.sqrt((pxx - sub_cx) ** 2 + (pyy - sub_cy) ** 2) / sub_rad
                w_sub = np.clip(1.0 - np.maximum(0.0, pd - 0.45) / 0.55, 0.0, 1.0)
                patch = np.zeros((sy1 - sy0, sx1 - sx0, 4), dtype=np.uint8)
                patch[:, :, 0] = 255
                patch[:, :, 1] = 252
                patch[:, :, 2] = 245
                patch[:, :, 3] = np.round(w_sub * 225).astype(np.uint8)
                hl_sub_full.paste(Image.fromarray(patch, "RGBA"), (x_start + sx0, 505 + sy0))

        sclera_full = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        sclera_full.paste(Image.fromarray(sclera_arr, "RGBA"), (x_start, 505))

        # Subtle glossy iris core (shifts slightly with gaze inside sclera stencil!)
        iris_w = int(round(erx * 1.55))
        iris_h = int(round(ery * 1.55))
        iyy, ixx = np.mgrid[0:iris_h, 0:iris_w]
        inx = (ixx - iris_w * 0.5) / (iris_w * 0.48)
        iny = (iyy - iris_h * 0.5) / (iris_h * 0.48)
        idist = np.sqrt(inx * inx + iny * iny)
        iris_arr = np.zeros((iris_h, iris_w, 4), dtype=np.float32)
        # Soft dark pupil center + subtle warm amber lower bounce
        pupil_w = np.clip(1.0 - idist / 0.68, 0.0, 1.0) ** 1.4
        amber_w = np.clip(1.0 - np.sqrt((inx * 0.95) ** 2 + ((iny - 0.42) * 1.25) ** 2) / 0.72, 0.0, 1.0) ** 1.6
        iris_arr[:, :, 0] = 20.0 * pupil_w + 132.0 * amber_w
        iris_arr[:, :, 1] = 13.0 * pupil_w + 76.0 * amber_w
        iris_arr[:, :, 2] = 10.0 * pupil_w + 42.0 * amber_w
        iris_arr[:, :, 3] = np.clip(pupil_w * 115.0 + amber_w * 105.0, 0, 165)
        iris_full = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        iris_full.paste(
            Image.fromarray(iris_arr.astype(np.uint8), "RGBA"),
            (int(round(x_start + ecx - iris_w * 0.5)), int(round(505 + ecy - iris_h * 0.5))),
        )

        return {
            "center_src": (x_start + ecx, 505 + ecy),
            "size_src": (erx * 2.0, ery * 2.0),
            "sclera": sclera_full,
            "iris": iris_full,
            "hl_main": hl_main_full,
            "hl_sub": hl_sub_full,
            "blush": blush_img_full,
        }

    eye_r = extract_side_eye_and_blush(1000, mid_x)
    eye_l = extract_side_eye_and_blush(mid_x, 1720)

    brow_r_full = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    brow_r_full.paste(im06.crop(brow_r_box), (brow_r_box[0], brow_r_box[1]))
    brow_l_full = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    brow_l_full.paste(im06.crop(brow_l_box), (brow_l_box[0], brow_l_box[1]))

    return brow_r_full, brow_l_full, eye_r, eye_l


def split_mouth_open_cavity_and_tongue(im_open: Image.Image) -> tuple[Image.Image, Image.Image]:
    """Separate 3D open mouth into shaded dark-red cavity and independent glossy pink tongue."""
    bb = tight_bbox(im_open, 14)
    if bb is None:
        raise ValueError("08a_mouth_open.png has no visible mouth pixels")
    crop = im_open.crop(bb)
    arr = np.array(crop, dtype=np.uint8)
    r = arr[:, :, 0].astype(np.int16)
    g = arr[:, :, 1].astype(np.int16)
    b = arr[:, :, 2].astype(np.int16)
    a = arr[:, :, 3]
    h, w, _ = arr.shape

    # Tongue sits in lower 55% with brighter pink/coral luminance (r > 165, g > 78, b > 75)
    yy, _ = np.mgrid[0:h, 0:w]
    pink_score = np.clip(((r - 145) / 55.0), 0.0, 1.0) * np.clip(((g - 68) / 38.0), 0.0, 1.0)
    y_gate = np.clip((yy - h * 0.34) / (h * 0.14), 0.0, 1.0)
    tongue_w = pink_score * y_gate * (a > 40).astype(np.float32)
    tongue_mask_img = Image.fromarray(np.round(tongue_w * 255).astype(np.uint8), "L").filter(ImageFilter.GaussianBlur(1.4))
    tongue_w = np.array(tongue_mask_img, dtype=np.float32) / 255.0

    tongue_arr = arr.copy()
    tongue_arr[:, :, 3] = np.round(arr[:, :, 3].astype(np.float32) * tongue_w).astype(np.uint8)

    # Cavity: fill tongue pixels smoothly with deep shaded dark-red mouth interior so tongue motion leaves no ghost
    cav_arr = arr.copy().astype(np.float32)
    # Vertical interior gradient (darker at top, slightly warmer burgundy at bottom)
    grad = np.clip(yy / max(1.0, float(h)), 0.0, 1.0)
    fill_r = 105.0 + grad * 38.0
    fill_g = 28.0 + grad * 16.0
    fill_b = 26.0 + grad * 14.0
    cav_arr[:, :, 0] = cav_arr[:, :, 0] * (1.0 - tongue_w) + fill_r * tongue_w
    cav_arr[:, :, 1] = cav_arr[:, :, 1] * (1.0 - tongue_w) + fill_g * tongue_w
    cav_arr[:, :, 2] = cav_arr[:, :, 2] * (1.0 - tongue_w) + fill_b * tongue_w
    cav_img = Image.fromarray(np.clip(cav_arr, 0, 255).astype(np.uint8), "RGBA")
    tongue_img = Image.fromarray(tongue_arr, "RGBA")
    return cav_img, tongue_img


def measure_master_mouth_box(im_master: Image.Image) -> tuple[int, int, int, int]:
    arr = np.array(im_master)
    roi = arr[580:745, 1250:1470]
    r, g, b = roi[:, :, 0].astype(np.int16), roi[:, :, 1].astype(np.int16), roi[:, :, 2].astype(np.int16)
    mask = (r > 110) & ((r - g) > 35) & ((r - b) > 35)
    ys, xs = np.where(mask)
    if len(xs) == 0:
        return (1290, 596, 1429, 719)
    return (int(xs.min()) + 1250, int(ys.min()) + 580, int(xs.max()) + 1251, int(ys.max()) + 581)


def save_padded_part(
    parts_dir: pathlib.Path,
    part_img: Image.Image,
    part_id: str,
    name: str,
    name_zh: str,
    group: str,
    z_index: int,
    dest_x: int,
    dest_y: int,
    pivot: tuple[float, float],
    mesh_cols: int,
    mesh_rows: int,
    visible: bool = True,
    opacity: float = 1.0,
    clip_by: str | None = None,
    pose_tag: str | None = None,
    grip_anchor: tuple[float, float] | None = None,
    pad: int = PART_PAD,
):
    _require_int(dest_x, "dest_x")
    _require_int(dest_y, "dest_y")
    _require_point(pivot, "pivot")
    _require_int(pad, "pad", min_value=0)
    _require_int(mesh_cols, "mesh_cols", min_value=1)
    _require_int(mesh_rows, "mesh_rows", min_value=1)
    _require_opacity(opacity)
    if grip_anchor is not None:
        _require_point(grip_anchor, "grip_anchor")
    w, h = part_img.size
    if pad == 0:
        # Pre-padded overrides retain all channels, including RGB under zero alpha.
        padded = part_img.copy()
    else:
        padded = Image.new("RGBA", (w + pad * 2, h + pad * 2), (0, 0, 0, 0))
        padded.paste(part_img, (pad, pad), part_img)
    out_file = parts_dir / f"{part_id}.png"
    padded.save(out_file, "PNG")

    entry: dict = {
        "id": part_id,
        "name": name,
        "nameZh": name_zh,
        "group": group,
        "zIndex": z_index,
        "pivot": [round(float(pivot[0]), 1), round(float(pivot[1]), 1)],
        "meshCols": mesh_cols,
        "meshRows": mesh_rows,
        "src": f"./characters/onigiri_mc/parts/{part_id}.png",
        "bounds": {
            "x": int(dest_x - pad),
            "y": int(dest_y - pad),
            "w": int(w + pad * 2),
            "h": int(h + pad * 2),
        },
        "visible": visible,
        "opacity": opacity,
    }
    if clip_by:
        entry["clipBy"] = clip_by
    if pose_tag:
        entry["poseTag"] = pose_tag
    if grip_anchor is not None:
        entry["gripAnchor"] = [round(float(grip_anchor[0]), 1), round(float(grip_anchor[1]), 1)]
    return entry, padded, (int(dest_x - pad), int(dest_y - pad))


def expand_back_shoulder_cap(
    part_img: Image.Image,
    dest_x: int,
    dest_y: int,
    pivot: tuple[float, float],
    is_left: bool,
) -> tuple[Image.Image, int, int]:
    """Extend the tucked inner shoulder sleeve cap behind face_base so wide swings never expose a gap."""
    _require_int(dest_x, "dest_x")
    _require_int(dest_y, "dest_y")
    _require_point(pivot, "pivot")
    w, h = part_img.size
    px, py = pivot
    # Keep the shoulder cap tucked strictly inward behind the tuxedo band (y in [562, 636])
    # so zero dark pixels ever peek onto the white rice silhouette at rest.
    cap_rx = 24.0
    cap_top = max(dest_y + 2, 562)
    cap_bot = min(dest_y + h - 2, 636)
    if cap_bot - cap_top < 24:
        cap_top, cap_bot = int(round(py - 10)), int(round(py + 46))
    cap_cy = (cap_top + cap_bot) * 0.5
    cap_ry = max(14.0, (cap_bot - cap_top) * 0.5)
    cap_cx = px - 22.0 if is_left else px + 22.0

    cap_x0 = int(math.floor(cap_cx - cap_rx - 2))
    cap_x1 = int(math.ceil(cap_cx + cap_rx + 2))
    cap_y0 = int(math.floor(cap_cy - cap_ry - 2))
    cap_y1 = int(math.ceil(cap_cy + cap_ry + 2))

    new_x0 = min(dest_x, cap_x0)
    new_y0 = min(dest_y, cap_y0)
    new_x1 = max(dest_x + w, cap_x1)
    new_y1 = max(dest_y + h, cap_y1)
    new_w = new_x1 - new_x0
    new_h = new_y1 - new_y0
    _require_int(new_w, "new_w", min_value=1)
    _require_int(new_h, "new_h", min_value=1)

    # Sample median dark sleeve tone near shoulder root for seamless tuxedo color match
    arr = np.array(part_img, dtype=np.uint8)
    ly_grid, lx_grid = np.mgrid[0:h, 0:w]
    near = (
        (arr[:, :, 3] > 180)
        & ((dest_x + lx_grid - px) ** 2 + (dest_y + ly_grid - py) ** 2 < 46.0 ** 2)
    )
    lum = 0.299 * arr[:, :, 0] + 0.587 * arr[:, :, 1] + 0.114 * arr[:, :, 2]
    dark_near = near & (lum < 95)
    if dark_near.any():
        r_col = int(round(float(np.median(arr[:, :, 0][dark_near]))))
        g_col = int(round(float(np.median(arr[:, :, 1][dark_near]))))
        b_col = int(round(float(np.median(arr[:, :, 2][dark_near]))))
    else:
        r_col, g_col, b_col = 26, 28, 34

    yy, xx = np.mgrid[0:new_h, 0:new_w]
    ex = ((new_x0 + xx - cap_cx) / cap_rx) ** 2 + ((new_y0 + yy - cap_cy) / cap_ry) ** 2
    alpha = np.clip((1.0 - np.sqrt(ex)) / 0.08, 0.0, 1.0)
    cap_arr = np.zeros((new_h, new_w, 4), dtype=np.uint8)
    cap_arr[:, :, 0] = r_col
    cap_arr[:, :, 1] = g_col
    cap_arr[:, :, 2] = b_col
    cap_arr[:, :, 3] = np.round(alpha * 255.0).astype(np.uint8)

    # Composite original painted sleeve OVER the cap so zero original pixels are altered
    base = Image.fromarray(cap_arr, "RGBA")
    overlay = Image.new("RGBA", (new_w, new_h), (0, 0, 0, 0))
    overlay.paste(part_img, (dest_x - new_x0, dest_y - new_y0), part_img)
    merged = Image.alpha_composite(base, overlay)
    return merged, new_x0, new_y0


def fit_prop_to_max(im: Image.Image, max_w: int, max_h: int) -> Image.Image:
    w, h = im.size
    _require_int(max_w, "max_w", min_value=1)
    _require_int(max_h, "max_h", min_value=1)
    _require_int(w, "width", min_value=1)
    _require_int(h, "height", min_value=1)
    scale = min(max_w / w, max_h / h)
    return resize_lanczos(im, (max(1, int(round(w * scale))), max(1, int(round(h * scale)))))


def build_layers(sources: dict[str, pathlib.Path], output: pathlib.Path, qa: bool, profile_name: str = "v2",
                 *, arm_overrides: dict[str, tuple[pathlib.Path, dict]] | None = None) -> dict:
    is_v21 = profile_name == "v2.1"
    if profile_name == "v2.2" and (not arm_overrides or arm_overrides.keys() != V22_OVERRIDE_IDS):
        raise ValueError("Expected all 14 v2.2 arm overrides")
    public_dir = output / PACK_REL
    parts_dir = public_dir / "parts"
    descriptor = output / DESCRIPTOR_REL
    parts_dir.mkdir(parents=True)
    descriptor.parent.mkdir(parents=True)

    def load_rgba_png(filename: str, required: bool = True) -> Image.Image | None:
        # Historical optional variants are all required for a complete v2 copy.
        if filename not in sources:
            raise ValueError(f"Unlisted layer {filename}")
        return read_layer(sources[filename])

    im_master = load_rgba_png("00_master_front.png", required=True)
    im_body = load_rgba_png("01_body_clean.png", required=True)
    im_hat = load_rgba_png("02_hat.png", required=True)
    im_arm_r_mic = load_rgba_png("03_arm_R_mic.png", required=True)
    im_arm_l_wave = load_rgba_png("04_arm_L_wave.png", required=True)
    im_shoes = load_rgba_png("05_shoes.png", required=True)
    im_face06 = load_rgba_png("06_face_eyes_brows_blush.png", required=True)
    im_closed07 = load_rgba_png("07_face_closed_smile.png", required=True)
    im_mouth_open08a = load_rgba_png("08a_mouth_open.png", required=True)
    im_mouth_pout08b = load_rgba_png("08b_mouth_pout.png", required=True)

    # Measure key anatomical anchors in 2720x1530 source coords
    body_bb = tight_bbox(im_body)  # ~ (844, 244, 1858, 1271)
    if body_bb is None:
        raise ValueError("01_body_clean.png has empty alpha channel")

    body_cx_src = (body_bb[0] + body_bb[2]) * 0.5  # 1351
    shoulder_r_src = (882.0, 822.0)  # right tuxedo shoulder (viewer left)
    shoulder_l_src = (1822.0, 822.0)  # left tuxedo shoulder (viewer right)
    collar_y_src = 755.0

    brow_r_full, brow_l_full, eye_r_data, eye_l_data = extract_face06_micro_parts(im_face06)
    eye_r_src = eye_r_data["center_src"]
    eye_l_src = eye_l_data["center_src"]
    eye_r_w_src, eye_r_h_src = eye_r_data["size_src"]
    eye_l_w_src, eye_l_h_src = eye_l_data["size_src"]

    master_mouth_bb = measure_master_mouth_box(im_master)
    mouth_cx_src = (master_mouth_bb[0] + master_mouth_bb[2]) * 0.5
    mouth_cy_src = (master_mouth_bb[1] + master_mouth_bb[3]) * 0.5
    mouth_w_src = master_mouth_bb[2] - master_mouth_bb[0]
    mouth_h_src = master_mouth_bb[3] - master_mouth_bb[1]

    # Destination stage landmarks (864x1152)
    dst_center_x, dst_collar_y = src_to_dst(body_cx_src, collar_y_src)
    dst_eye_r = src_to_dst(*eye_r_src)
    dst_eye_l = src_to_dst(*eye_l_src)
    dst_mouth = src_to_dst(mouth_cx_src, mouth_cy_src)
    dst_sh_r = src_to_dst(*shoulder_r_src)
    dst_sh_l = src_to_dst(*shoulder_l_src)

    parts_manifest: list[dict] = []
    part_images: dict[str, tuple[int, Image.Image, tuple[int, int]]] = {}

    def add_part(
        part_img: Image.Image,
        part_id: str,
        name: str,
        name_zh: str,
        group: str,
        z_index: int,
        dest_x: int,
        dest_y: int,
        pivot: tuple[float, float],
        mesh_cols: int,
        mesh_rows: int,
        visible: bool = True,
        opacity: float = 1.0,
        clip_by: str | None = None,
        pose_tag: str | None = None,
        grip_anchor: tuple[float, float] | None = None,
        pad: int = PART_PAD,
    ):
        # Substitute at export so pose ordering, z-index and the original prop landmarks stay intact.
        if profile_name == "v2.2" and part_id in V22_OVERRIDE_IDS:
            path, meta = arm_overrides[part_id]
            bounds = meta["bounds"]
            size, pixels = _read_arm_override(path, meta)
            part_img = Image.frombytes("RGBA", size, pixels)
            dest_x, dest_y = bounds["x"], bounds["y"]
            pivot = tuple(meta["pivot"])
            grip_anchor = tuple(meta["gripAnchor"]) if "gripAnchor" in meta else None
            pad = 0
        entry, padded, pos = save_padded_part(
            parts_dir, part_img, part_id, name, name_zh, group, z_index,
            dest_x, dest_y, pivot, mesh_cols, mesh_rows,
            visible=visible, opacity=opacity, clip_by=clip_by, pose_tag=pose_tag,
            grip_anchor=grip_anchor, pad=pad,
        )
        parts_manifest.append(entry)
        part_images[part_id] = (z_index, padded, pos)
        return entry

    # === 0-1: Independent Stepping Shoes (split left/right from 05_shoes.png) ===
    shoes_mid = SRC_W // 2
    shoe_r_full = Image.new("RGBA", (SRC_W, SRC_H), (0, 0, 0, 0))
    shoe_r_full.paste(im_shoes.crop((0, 0, shoes_mid, SRC_H)), (0, 0))
    shoe_l_full = Image.new("RGBA", (SRC_W, SRC_H), (0, 0, 0, 0))
    shoe_l_full.paste(im_shoes.crop((shoes_mid, 0, SRC_W, SRC_H)), (shoes_mid, 0))

    sr_img, sr_x, sr_y = crop_and_scale_canvas_layer(shoe_r_full)
    sl_img, sl_x, sl_y = crop_and_scale_canvas_layer(shoe_l_full)
    add_part(sr_img, "shoe_R", "Right Dress Shoe", "右黑皮鞋", "body", 0, sr_x, sr_y, (sr_x + sr_img.width * 0.55, sr_y + sr_img.height * 0.25), 6, 6)
    add_part(sl_img, "shoe_L", "Left Dress Shoe", "左黑皮鞋", "body", 1, sl_x, sl_y, (sl_x + sl_img.width * 0.45, sl_y + sl_img.height * 0.25), 6, 6)

    # === 2-7: Back-tucked Swappable Left Arms (arm_L slot) ===
    arm_l_ids: list[str] = []
    al_wave_img, al_wave_x, al_wave_y = crop_and_scale_canvas_layer(im_arm_l_wave)
    al_wave_palm = (al_wave_x + al_wave_img.width * 0.72, al_wave_y + al_wave_img.height * 0.28)
    if is_v21:
        al_wave_out, al_wave_ox, al_wave_oy = expand_back_shoulder_cap(al_wave_img, al_wave_x, al_wave_y, dst_sh_l, is_left=True)
        add_part(al_wave_out, "arm_L", "Left Waving Arm", "左手擺手", "body", 2, al_wave_ox, al_wave_oy, dst_sh_l, 10, 12, visible=True, pose_tag="wave", grip_anchor=al_wave_palm)
    else:
        add_part(al_wave_img, "arm_L", "Left Waving Arm", "左手擺手", "body", 2, al_wave_x, al_wave_y, dst_sh_l, 10, 12, visible=True, pose_tag="wave")
    arm_l_ids.append("arm_L")

    optional_arm_l = [
        ("04b_arm_L_idle.png", "arm_L_idle", "Left Idle Arm", "左手待機", 3, "idle", 0, 10),
        ("04c_arm_L_cheer.png", "arm_L_cheer", "Left Cheer Fist", "左手握拳加油", 4, "cheer", 0, 0),
        ("04d_arm_L_thumbsup.png", "arm_L_thumbsup", "Left Thumbs Up", "左手比讚", 5, "thumbsup", 0, 0),
        ("04f_arm_L_finger_heart.png", "arm_L_finger_heart", "Left Finger Heart", "左手韓式比心", 6, "finger_heart", 0, 0),
        ("04f_arm_L_mini_heart.png", "arm_L_mini_heart", "Left Mini Heart", "左手托紅愛心", 7, "mini_heart", 0, 0),
    ]
    for fn, pid, nm, nm_zh, z, tag, dx_adj, dy_adj in optional_arm_l:
        im_opt = load_rgba_png(fn, required=False)
        if im_opt is not None:
            grip_pt = None
            if is_v21 and pid == "arm_L_idle":
                # Normalize 1.58x idle overhang (~0.76x anchored at left shoulder)
                img_s, px, py = crop_and_scale_canvas_layer(
                    im_opt, extra_scale=0.76, anchor_src=(1822.0, 800.0), target_src=shoulder_l_src
                )
                dx_adj, dy_adj = 0, 0
            else:
                img_s, px, py = crop_and_scale_canvas_layer(im_opt)
            if is_v21 and pid == "arm_L_cheer":
                grip_pt = (
                    (px + dx_adj - PART_PAD) + (img_s.width + PART_PAD * 2) * 0.69,
                    (py + dy_adj - PART_PAD) + (img_s.height + PART_PAD * 2) * 0.28,
                )
            if is_v21:
                img_s, px, py = expand_back_shoulder_cap(img_s, px + dx_adj, py + dy_adj, dst_sh_l, is_left=True)
                add_part(img_s, pid, nm, nm_zh, "body", z, px, py, dst_sh_l, 10, 12, visible=False, pose_tag=tag, grip_anchor=grip_pt)
            else:
                add_part(img_s, pid, nm, nm_zh, "body", z, px + dx_adj, py + dy_adj, dst_sh_l, 10, 12, visible=False, pose_tag=tag)
            arm_l_ids.append(pid)

    # === 8-12: Back-tucked Swappable Right Arms (non-mic variants sit cleanly behind tuxedo!) ===
    arm_r_ids: list[str] = ["arm_R"]
    optional_arm_r_back = [
        ("03b_arm_R_idle.png", "arm_R_idle", "Right Idle Arm", "右手待機", 8, 1.0, None, "idle", 0, -12),
        # Match arm_L_cheer height symmetrically (scale 0.73x in v2; equalized 0.688x in v2.1)
        ("03c_arm_R_cheer.png", "arm_R_cheer", "Right Cheer Fist", "右手握拳加油", 9, 0.73, (908.0, 845.0), "cheer", 4, 32),
        ("03d_arm_R_thumbsup.png", "arm_R_thumbsup", "Right Thumbs Up", "右手比讚", 10, 1.0, None, "thumbsup", 0, 0),
        ("03e_arm_R_wave.png", "arm_R_wave", "Right Waving Arm", "右手擺手", 11, 1.0, None, "wave", 0, 0),
    ]
    for fn, pid, nm, nm_zh, z, escale, anchor, tag, dx_adj, dy_adj in optional_arm_r_back:
        im_opt = load_rgba_png(fn, required=False)
        if im_opt is not None:
            grip_pt = None
            if is_v21 and pid == "arm_R_idle":
                # Normalize 1.56x idle overhang (~0.76x anchored symmetrically at right shoulder)
                img_s, px, py = crop_and_scale_canvas_layer(
                    im_opt, extra_scale=0.76, anchor_src=(882.0, 855.0), target_src=shoulder_r_src
                )
                dx_adj, dy_adj = 0, 0
            elif is_v21 and pid == "arm_R_cheer":
                # Equalize arm_R_cheer length to arm_L_cheer (224.8px vs 224.6px)
                img_s, px, py = crop_and_scale_canvas_layer(
                    im_opt, extra_scale=0.688, anchor_src=(908.0, 845.0), target_src=shoulder_r_src
                )
                dx_adj, dy_adj = 4, 34
                grip_pt = (
                    (px + dx_adj - PART_PAD) + (img_s.width + PART_PAD * 2) * 0.35,
                    (py + dy_adj - PART_PAD) + (img_s.height + PART_PAD * 2) * 0.28,
                )
            elif anchor is not None:
                img_s, px, py = crop_and_scale_canvas_layer(im_opt, extra_scale=escale, anchor_src=anchor, target_src=shoulder_r_src)
            else:
                img_s, px, py = crop_and_scale_canvas_layer(im_opt, extra_scale=escale)
            if is_v21:
                img_s, px, py = expand_back_shoulder_cap(img_s, px + dx_adj, py + dy_adj, dst_sh_r, is_left=False)
                add_part(img_s, pid, nm, nm_zh, "body", z, px, py, dst_sh_r, 10, 12, visible=False, pose_tag=tag, grip_anchor=grip_pt)
            else:
                add_part(img_s, pid, nm, nm_zh, "body", z, px + dx_adj, py + dy_adj, dst_sh_r, 10, 12, visible=False, pose_tag=tag)
            arm_r_ids.append(pid)

    # === 14: Unified 3D Rice-Ball & Nori Tuxedo Body (with bow tie & AI MC badge intact!) ===
    body_img, body_x, body_y = crop_and_scale_canvas_layer(im_body)
    add_part(body_img, "face_base", "3D Rice-Ball & Nori Tuxedo Body", "立體飯糰與海苔禮服主體", "head", 14, body_x, body_y, (dst_center_x, dst_collar_y + 18), 16, 20)

    # === 15-16: Front-overlapping Right Arms (Mic + Chopsticks sit naturally in front of right lapel!) ===
    ar_mic_img, ar_mic_x, ar_mic_y = crop_and_scale_canvas_layer(im_arm_r_mic)
    add_part(ar_mic_img, "arm_R", "Right Microphone Arm", "右手持麥克風", "body", 15, ar_mic_x, ar_mic_y, dst_sh_r, 10, 12, visible=True, pose_tag="mic")

    im_arm_r_chop = load_rgba_png("03f_arm_R_chopsticks.png", required=False)
    if im_arm_r_chop is not None:
        # Rotate clockwise 22 deg around right shoulder so pinched rice clears below eye_R and aims straight at mouth
        im_chop_rot = im_arm_r_chop.rotate(-22.0, resample=Image.Resampling.BICUBIC, center=shoulder_r_src)
        ch_img, ch_x, ch_y = crop_and_scale_canvas_layer(im_chop_rot)
        add_part(ch_img, "arm_R_chopsticks", "Right Chopsticks Arm", "右手持筷吃飯", "body", 16, ch_x, ch_y + 22, dst_sh_r, 10, 12, visible=False, pose_tag="chopsticks")
        arm_r_ids.append("arm_R_chopsticks")

    # === 17-19: Paired Both-Hands Chest Gestures (arm_both slot, front of chest!) ===
    arm_both_ids: list[str] = []
    im_both_h1 = load_rgba_png("04e_arms_both_heart_01.png", required=False)
    if im_both_h1 is not None:
        b1_img, b1_x, b1_y = crop_and_scale_canvas_layer(im_both_h1)
        add_part(b1_img, "arm_both_heart", "Both Hands Holding Heart", "雙手捧發光紅心", "body", 17, b1_x, b1_y, (dst_center_x, dst_collar_y + 70), 10, 8, visible=False, pose_tag="both_heart")
        arm_both_ids.append("arm_both_heart")

    # 04e_arms_both_heart_02 (hollow chest heart), 04e_arms_both_heart_03 (hollow + glowing heart)
    # & 04g_arms_both_onigiri (Hana-Musubi triangle) — auto-scale cleanly to match tuxedo shoulders!
    im_both_h2 = load_rgba_png("04e_arms_both_heart_02.png", required=False)
    if im_both_h2 is not None:
        h2_bb = tight_bbox(im_both_h2)
        if h2_bb is not None:
            h2_cx = (h2_bb[0] + h2_bb[2]) * 0.5
            h2_cy = (h2_bb[1] + h2_bb[3]) * 0.5
            h2_scale = 1135.0 / max(1.0, float(h2_bb[2] - h2_bb[0]))
            b2_img, b2_x, b2_y = crop_and_scale_canvas_layer(
                im_both_h2, extra_scale=h2_scale, anchor_src=(h2_cx, h2_cy), target_src=(body_cx_src, 935.0)
            )
            add_part(b2_img, "arm_both_heart_hollow", "Both Hands Hollow Heart", "雙手空心大比心", "body", 18, b2_x, b2_y, (dst_center_x, dst_collar_y + 75), 10, 8, visible=False, pose_tag="both_heart_hollow")
            arm_both_ids.append("arm_both_heart_hollow")

    im_both_h3 = load_rgba_png("04e_arms_both_heart_03.png", required=False)
    if im_both_h3 is not None:
        h3_bb = tight_bbox(im_both_h3)
        if h3_bb is not None:
            h3_cx = (h3_bb[0] + h3_bb[2]) * 0.5
            h3_cy = (h3_bb[1] + h3_bb[3]) * 0.5
            h3_scale = 1135.0 / max(1.0, float(h3_bb[2] - h3_bb[0]))
            b3_img, b3_x, b3_y = crop_and_scale_canvas_layer(
                im_both_h3, extra_scale=h3_scale, anchor_src=(h3_cx, h3_cy), target_src=(body_cx_src, 935.0)
            )
            add_part(b3_img, "arm_both_heart_glow", "Both Hands Glowing Heart", "雙手閃耀發光比心", "body", 18, b3_x, b3_y, (dst_center_x, dst_collar_y + 75), 10, 8, visible=False, pose_tag="both_heart_glow")
            arm_both_ids.append("arm_both_heart_glow")

    im_both_oni = load_rgba_png("04g_arms_both_onigiri.png", required=False)
    if im_both_oni is not None:
        on_bb = tight_bbox(im_both_oni)
        if on_bb is not None:
            on_cx = (on_bb[0] + on_bb[2]) * 0.5
            on_cy = (on_bb[1] + on_bb[3]) * 0.5
            on_scale = 1135.0 / max(1.0, float(on_bb[2] - on_bb[0]))
            bo_img, bo_x, bo_y = crop_and_scale_canvas_layer(
                im_both_oni, extra_scale=on_scale, anchor_src=(on_cx, on_cy), target_src=(body_cx_src, 956.0)
            )
            add_part(bo_img, "arm_both_onigiri", "Both Hands Onigiri Triangle", "雙手比三角飯糰", "body", 19, bo_x, bo_y, (dst_center_x, dst_collar_y + 75), 10, 8, visible=False, pose_tag="both_onigiri")
            arm_both_ids.append("arm_both_onigiri")

    # === 20-21: 3D Rosy Blush ===
    blush_r_img, blush_r_x, blush_r_y = crop_and_scale_canvas_layer(eye_r_data["blush"])
    blush_l_img, blush_l_x, blush_l_y = crop_and_scale_canvas_layer(eye_l_data["blush"])
    add_part(blush_r_img, "blush_R", "Right Cheek Blush", "右臉3D紅暈", "face", 20, blush_r_x, blush_r_y, (blush_r_x + blush_r_img.width * 0.5, blush_r_y + blush_r_img.height * 0.5), 4, 4, opacity=0.92)
    add_part(blush_l_img, "blush_L", "Left Cheek Blush", "左臉3D紅暈", "face", 21, blush_l_x, blush_l_y, (blush_l_x + blush_l_img.width * 0.5, blush_l_y + blush_l_img.height * 0.5), 4, 4, opacity=0.92)

    # === 22-33: Authentic 3D Glossy Button Eyes (NO white sclera outline!) + Stencil Catchlights ===
    er_sc_img, er_sc_x, er_sc_y = crop_and_scale_canvas_layer(eye_r_data["sclera"])
    el_sc_img, el_sc_x, el_sc_y = crop_and_scale_canvas_layer(eye_l_data["sclera"])
    add_part(er_sc_img, "eye_R_sclera", "Right 3D Glossy Eye Base", "右眼3D珠底", "face", 22, er_sc_x, er_sc_y, dst_eye_r, 8, 6)
    add_part(el_sc_img, "eye_L_sclera", "Left 3D Glossy Eye Base", "左眼3D珠底", "face", 23, el_sc_x, el_sc_y, dst_eye_l, 8, 6)

    er_ir_img, er_ir_x, er_ir_y = crop_and_scale_canvas_layer(eye_r_data["iris"])
    el_ir_img, el_ir_x, el_ir_y = crop_and_scale_canvas_layer(eye_l_data["iris"])
    add_part(er_ir_img, "eye_R_iris", "Right Eye Gloss Sheen", "右眼瞳光澤", "face", 24, er_ir_x, er_ir_y, dst_eye_r, 6, 6, clip_by="eye_R_sclera")
    add_part(el_ir_img, "eye_L_iris", "Left Eye Gloss Sheen", "左眼瞳光澤", "face", 25, el_ir_x, el_ir_y, dst_eye_l, 6, 6, clip_by="eye_L_sclera")

    if tight_bbox(eye_r_data["hl_main"]) is not None:
        hm_r_img, hm_r_x, hm_r_y = crop_and_scale_canvas_layer(eye_r_data["hl_main"])
        add_part(hm_r_img, "eye_R_highlight_main", "Right Main Catchlight", "右眼主高光", "face", 26, hm_r_x, hm_r_y, (hm_r_x + hm_r_img.width * 0.5, hm_r_y + hm_r_img.height * 0.5), 4, 4, clip_by="eye_R_sclera")
    if tight_bbox(eye_l_data["hl_main"]) is not None:
        hm_l_img, hm_l_x, hm_l_y = crop_and_scale_canvas_layer(eye_l_data["hl_main"])
        add_part(hm_l_img, "eye_L_highlight_main", "Left Main Catchlight", "左眼主高光", "face", 27, hm_l_x, hm_l_y, (hm_l_x + hm_l_img.width * 0.5, hm_l_y + hm_l_img.height * 0.5), 4, 4, clip_by="eye_L_sclera")
    if tight_bbox(eye_r_data["hl_sub"]) is not None:
        hs_r_img, hs_r_x, hs_r_y = crop_and_scale_canvas_layer(eye_r_data["hl_sub"])
        add_part(hs_r_img, "eye_R_highlight_sub", "Right Sub Catchlight", "右眼副高光", "face", 28, hs_r_x, hs_r_y, (hs_r_x + hs_r_img.width * 0.5, hs_r_y + hs_r_img.height * 0.5), 4, 4, clip_by="eye_R_sclera")
    if tight_bbox(eye_l_data["hl_sub"]) is not None:
        hs_l_img, hs_l_x, hs_l_y = crop_and_scale_canvas_layer(eye_l_data["hl_sub"])
        add_part(hs_l_img, "eye_L_highlight_sub", "Left Sub Catchlight", "左眼副高光", "face", 29, hs_l_x, hs_l_y, (hs_l_x + hs_l_img.width * 0.5, hs_l_y + hs_l_img.height * 0.5), 4, 4, clip_by="eye_L_sclera")

    # Starry glow eyes (09a_eyes_starry_glow.png) — split by midline & auto-scale to eye centers (+14% dazzling punch!)
    im_starry = load_rgba_png("09a_eyes_starry_glow.png", required=False)
    if im_starry is not None:
        for side_id, half_box, target_c, target_h, z in (
            ("eye_R_starry", (0, 0, SRC_W // 2, SRC_H), eye_r_src, eye_r_h_src * 1.15, 30),
            ("eye_L_starry", (SRC_W // 2, 0, SRC_W, SRC_H), eye_l_src, eye_l_h_src * 1.15, 31),
        ):
            sub_full = Image.new("RGBA", (SRC_W, SRC_H), (0, 0, 0, 0))
            sub_full.paste(im_starry.crop(half_box), (half_box[0], 0))
            sb = tight_bbox(sub_full)
            if sb is None:
                continue
            scx, scy = (sb[0] + sb[2]) * 0.5, (sb[1] + sb[3]) * 0.5
            s_factor = target_h / max(1.0, float(sb[3] - sb[1]))
            s_img, sx, sy = crop_and_scale_canvas_layer(sub_full, extra_scale=s_factor, anchor_src=(scx, scy), target_src=target_c)
            dst_c = dst_eye_r if side_id.startswith("eye_R") else dst_eye_l
            add_part(s_img, side_id, f"{side_id}", "發光金星星眼", "face", z, sx, sy, dst_c, 6, 6, visible=True, opacity=0.0)

    # Dramatic Alternative Eye Overlays (PartRole.EYE_ALT — mutually exclusive with normal eyes!)
    alt_eye_specs = [
        ("09b_eyes_surprised_white.png", "surprised", "Shocked White Eye", "驚訝大白眼", 32, True, 1.24),
        ("09c_eyes_cry_tears.png", "cry", "Crying Waterfall Eye", "哭哭瀑布淚眼", 34, False, 1.0),
        ("09d_eyes_heart.png", "heart", "Heart Eye", "粉紅愛心眼", 36, False, 0.96),
        ("09e_eyes_money.png", "money", "Money Dollar Eye", "金幣錢錢眼", 38, True, 1.32),
    ]
    eye_r_alt_ids: list[str] = []
    eye_l_alt_ids: list[str] = []
    for fn, mode_key, nm, nm_zh, z_base, rescale_to_eye, mult in alt_eye_specs:
        im_alt = load_rgba_png(fn, required=False)
        if im_alt is None:
            continue
        for idx, (side_prefix, half_box, target_c, target_h, dst_c) in enumerate((
            ("eye_R", (0, 0, SRC_W // 2, SRC_H), eye_r_src, eye_r_h_src * mult, dst_eye_r),
            ("eye_L", (SRC_W // 2, 0, SRC_W, SRC_H), eye_l_src, eye_l_h_src * mult, dst_eye_l),
        )):
            sub_full = Image.new("RGBA", (SRC_W, SRC_H), (0, 0, 0, 0))
            sub_full.paste(im_alt.crop(half_box), (half_box[0], 0))
            sb = tight_bbox(sub_full, 10)
            if sb is None:
                continue
            scx, scy = (sb[0] + sb[2]) * 0.5, (sb[1] + sb[3]) * 0.5
            if rescale_to_eye:
                s_factor = target_h / max(1.0, float(sb[3] - sb[1]))
                a_img, ax, ay = crop_and_scale_canvas_layer(sub_full, extra_scale=s_factor, anchor_src=(scx, scy), target_src=target_c)
            elif abs(mult - 1.0) > 1e-3:
                a_img, ax, ay = crop_and_scale_canvas_layer(sub_full, extra_scale=mult, anchor_src=(scx, scy), target_src=(scx, scy))
            else:
                a_img, ax, ay = crop_and_scale_canvas_layer(sub_full)
            part_id = f"{side_prefix}_alt_{mode_key}"
            add_part(a_img, part_id, f"{side_prefix} {nm}", nm_zh, "face", z_base + idx, ax, ay, dst_c, 8, 8, visible=False)
            if side_prefix == "eye_R":
                eye_r_alt_ids.append(part_id)
            else:
                eye_l_alt_ids.append(part_id)

    # Closed happy eyes & closed smile mouth from 07_face_closed_smile.png
    cl_r_full = Image.new("RGBA", (SRC_W, SRC_H), (0, 0, 0, 0))
    cl_r_full.paste(im_closed07.crop((1040, 500, SRC_W // 2, 635)), (1040, 500))
    cl_l_full = Image.new("RGBA", (SRC_W, SRC_H), (0, 0, 0, 0))
    cl_l_full.paste(im_closed07.crop((SRC_W // 2, 500, 1680, 635)), (SRC_W // 2, 500))
    m_cl_full = Image.new("RGBA", (SRC_W, SRC_H), (0, 0, 0, 0))
    m_cl_full.paste(im_closed07.crop((1230, 625, 1490, 740)), (1230, 625))

    clr_img, clr_x, clr_y = crop_and_scale_canvas_layer(cl_r_full)
    cll_img, cll_x, cll_y = crop_and_scale_canvas_layer(cl_l_full)
    add_part(clr_img, "eye_R_closed", "Right Happy Closed Eye", "右閉眼笑線", "face", 40, clr_x, clr_y, dst_eye_r, 8, 4, visible=True, opacity=0.0)
    add_part(cll_img, "eye_L_closed", "Left Happy Closed Eye", "左閉眼笑線", "face", 41, cll_x, cll_y, dst_eye_l, 8, 4, visible=True, opacity=0.0)

    # === 42-48: 3D Mouths (auto-scaled 08a cavity/tongue + 08b pout + 07 closed + 09f/09g alt mouths) ===
    cav_raw, tongue_raw = split_mouth_open_cavity_and_tongue(im_mouth_open08a)
    # Match exact master mouth dimensions (with slight +6% expressiveness)
    target_mw = max(1, int(round(mouth_w_src * 1.06 * STAGE_SCALE)))
    target_mh = max(1, int(round(mouth_h_src * 1.06 * STAGE_SCALE)))
    cav_img = resize_lanczos(cav_raw, (target_mw, target_mh))
    tongue_scaled_full = resize_lanczos(tongue_raw, (target_mw, target_mh))
    t_bb = tight_bbox(tongue_scaled_full, 10)
    cav_x = int(round(dst_mouth[0] - target_mw * 0.5))
    cav_y = int(round(dst_mouth[1] - target_mh * 0.5))
    add_part(cav_img, "mouth_cavity", "3D Mouth Cavity", "3D立體口腔", "face", 42, cav_x, cav_y, dst_mouth, 8, 6)
    if t_bb is not None:
        t_crop = tongue_scaled_full.crop(t_bb)
        add_part(t_crop, "mouth_tongue", "3D Mouth Tongue", "3D粉紅小舌頭", "face", 43, cav_x + t_bb[0], cav_y + t_bb[1], (cav_x + (t_bb[0] + t_bb[2]) * 0.5, cav_y + (t_bb[1] + t_bb[3]) * 0.5), 6, 4, clip_by="mouth_cavity")

    pout_img, pout_x, pout_y = crop_and_scale_canvas_layer(im_mouth_pout08b)
    add_part(pout_img, "mouth_pout", "3D O-Vowel / Surprised Mouth", "3D驚訝圓唇", "face", 44, pout_x, pout_y, dst_mouth, 8, 6)

    mcl_img, mcl_x, mcl_y = crop_and_scale_canvas_layer(m_cl_full)
    add_part(mcl_img, "mouth_closed", "3D Closed Happy Smile", "3D閉嘴微笑線", "face", 45, mcl_x, mcl_y, dst_mouth, 8, 4)

    mouth_alt_ids: list[str] = []
    im_cry_m = load_rgba_png("09f_mouth_cry_wavy.png", required=False)
    if im_cry_m is not None:
        cm_img, cm_x, cm_y = crop_and_scale_canvas_layer(im_cry_m)
        add_part(cm_img, "mouth_alt_cry_wavy", "3D Wavy Crying Mouth", "3D委屈波浪哭嘴", "face", 46, cm_x, cm_y, dst_mouth, 8, 6, visible=False)
        mouth_alt_ids.append("mouth_alt_cry_wavy")

    im_drool_m = load_rgba_png("09g_mouth_feast_drool.png", required=False)
    if im_drool_m is not None:
        dm_img, dm_x, dm_y = crop_and_scale_canvas_layer(im_drool_m)
        add_part(dm_img, "mouth_alt_feast_drool", "3D Foodie Drool Mouth", "3D吃貨流口水嘴", "face", 47, dm_x, dm_y, dst_mouth, 8, 6, visible=False)
        mouth_alt_ids.append("mouth_alt_feast_drool")

    # === 48-49: 3D Eyebrows ===
    br_img, br_x, br_y = crop_and_scale_canvas_layer(brow_r_full)
    bl_img, bl_x, bl_y = crop_and_scale_canvas_layer(brow_l_full)
    add_part(br_img, "brow_R", "Right 3D Eyebrow", "右3D眉毛", "face", 48, br_x, br_y, (br_x + br_img.width * 0.5, br_y + br_img.height * 0.5), 8, 2)
    add_part(bl_img, "brow_L", "Left 3D Eyebrow", "左3D眉毛", "face", 49, bl_x, bl_y, (bl_x + bl_img.width * 0.5, bl_y + bl_img.height * 0.5), 8, 2)

    # === 50: Alive Detachable Top Hat ===
    hat_img, hat_x, hat_y = crop_and_scale_canvas_layer(im_hat)
    add_part(hat_img, "headdress_top_hat", "Onigiri Badge Top Hat", "活體黑金禮帽", "accessory", 50, hat_x, hat_y, (hat_x + hat_img.width * 0.48, hat_y + hat_img.height * 0.85), 8, 8)

    # === 51-65: All 15 3D Interactive Stage Props ===
    props_pack_specs: list[dict] = []

    # Anchors on 864x1152 canvas
    hand_l_palm = (al_wave_x + al_wave_img.width * 0.72, al_wave_y + al_wave_img.height * 0.28)
    hand_l_fist = (dst_sh_l[0] + 102, dst_sh_l[1] - 66)
    hand_r_fist = (dst_sh_r[0] - 105, dst_sh_r[1] - 66)
    forehead_center = (dst_center_x, (src_to_dst(body_cx_src, 385.0))[1])
    eyes_mid = ((dst_eye_r[0] + dst_eye_l[0]) * 0.5, (dst_eye_r[1] + dst_eye_l[1]) * 0.5)
    head_float_pos = (dst_center_x + 178, dst_eye_l[1] - 58)

    def register_prop(
        crop_im: Image.Image,
        prop_id: str,
        icon: str,
        attach: str,
        en: str,
        zh_cn: str,
        zh_tw: str,
        ja: str,
        ko: str,
        keywords: str,
        max_w: int,
        max_h: int,
        center_xy: tuple[float, float],
        z_index: int,
        pivot_rel: tuple[float, float] = (0.5, 0.5),
        rotate_deg: float = 0.0,
        auto_arm_l: str | None = None,
        auto_arm_r: str | None = None,
        hides_parts: list[str] | None = None,
    ):
        im_work = crop_im
        if abs(rotate_deg) > 0.1:
            im_work = im_work.rotate(rotate_deg, resample=Image.Resampling.BICUBIC, expand=True)
        fitted = fit_prop_to_max(im_work, max_w, max_h)
        px = int(round(center_xy[0] - fitted.width * 0.5))
        py = int(round(center_xy[1] - fitted.height * 0.5))
        # Clamp safely within canvas margins
        px = max(8, min(CANVAS_W - fitted.width - 8, px))
        py = max(8, min(CANVAS_H - fitted.height - 8, py))
        piv = (px + fitted.width * pivot_rel[0], py + fitted.height * pivot_rel[1])
        add_part(fitted, prop_id, en, zh_tw, "accessory", z_index, px, py, piv, 6, 6, visible=False)
        spec: dict = {
            "id": prop_id,
            "icon": icon,
            "attach": attach,
            "label": {"zh-CN": zh_cn, "zh-TW": zh_tw, "en": en, "ja": ja, "ko": ko},
            "keywords": keywords,
        }
        if auto_arm_l:
            spec["autoArmL"] = auto_arm_l
        if auto_arm_r:
            spec["autoArmR"] = auto_arm_r
        if hides_parts:
            spec["hidesParts"] = hides_parts
        props_pack_specs.append(spec)

    im_10a = load_rgba_png("10a_props_lottery_cheer.png", required=False)
    if im_10a is not None:
        p10a = split_horizontal_clusters(im_10a, 4)
        register_prop(
            p10a[0], "prop_golden_onigiri", "🍙", "hand_L",
            "Golden Onigiri", "金箔好运饭团", "金箔好運飯糰", "金箔おむすび", "금박 주먹밥",
            "金饭团 开奖 好运 golden onigiri prize",
            142, 142, (hand_l_palm[0] - 8, hand_l_palm[1] - 46), 52, (0.5, 0.78), auto_arm_l="arm_L",
        )
        register_prop(
            p10a[1], "prop_trophy", "🏆", "hand_L",
            "Gold Award Trophy", "迷你金奖杯", "迷你金獎盃", "ミニ金トロフィー", "미니 황금 트로피",
            "奖杯 颁奖 大奖 trophy award grand",
            148, 152, (hand_l_palm[0] - 8, hand_l_palm[1] - 54), 53, (0.5, 0.85), auto_arm_l="arm_L",
        )
        register_prop(
            p10a[2], "prop_void_sweat", "💧", "head_float",
            "Redraw Sweat Drop", "补抽蓝汗滴", "補抽藍汗滴", "再抽選あせ", "재추첨 땀방울",
            "汗滴 补抽 缺席 尴尬 sweat redraw void",
            60, 85, (head_float_pos[0] + 2, head_float_pos[1] + 34), 54, (0.5, 0.5),
        )
        register_prop(
            p10a[3], "prop_matsuri_fan", "🪭", "hand_L",
            "Matsuri Cheer Fan", "祭典应援扇", "祭典應援扇", "祭りうちわ", "축제 응원 부채",
            "应援 扇子 祭典 蓄力 matsuri fan cheer",
            156, 198, (hand_l_fist[0] + 18, hand_l_fist[1] - 66), 55, (0.45, 0.88), rotate_deg=-16.0, auto_arm_l="arm_L_cheer",
        )

    im_10b = load_rgba_png("10b_props_ganbatte_feast.png", required=False)
    if im_10b is not None:
        p10b = split_horizontal_clusters(im_10b, 4)
        register_prop(
            p10b[0], "prop_cheer_glowstick", "✨", "hand_L",
            "Crossed Cheer Lightsticks", "双支应援棒", "雙支應援棒", "ペンライト2本", "응원봉 세트",
            "应援棒 荧光棒 加油 打call glowstick lightstick cheer",
            155, 178, (hand_l_fist[0] + 14, hand_l_fist[1] - 52), 56, (0.5, 0.78), auto_arm_l="arm_L_cheer",
        )
        register_prop(
            p10b[1], "prop_headband_ganbatte", "🎌", "head",
            "Ganbatte Headband", "必胜加油头带", "必勝加油頭帶", "必勝ハチマキ", "필승 머리띠",
            "头带 必胜 加油 应援 headband ganbatte cheer",
            215, 118, (forehead_center[0] + 10, forehead_center[1] - 48), 57, (0.5, 0.55), hides_parts=["headdress_top_hat"],
        )
        register_prop(
            p10b[2], "prop_feast_rice_chopsticks", "🍚", "hand_L",
            "Feast Rice Bowl", "开饭热气饭碗", "開飯熱氣飯碗", "ほかほかご飯", "따끈한 밥그릇",
            "开饭 吃饭 饭碗 筷子 美味 feast rice bowl dinner",
            174, 166, (hand_l_palm[0] - 14, hand_l_palm[1] - 40), 58, (0.5, 0.78), auto_arm_l="arm_L",
        )
        register_prop(
            p10b[3], "prop_hana_onigiri_snack", "🍙", "hand_L",
            "Hana-Musubi Onigiri", "华御结招牌饭团", "華御結招牌飯糰", "華御結おむすび", "하나무스비 주먹밥",
            "华御结 饭团 吃货 美味 hana musubi onigiri snack eat",
            144, 144, (hand_l_palm[0] - 8, hand_l_palm[1] - 46), 59, (0.5, 0.78), auto_arm_l="arm_L",
        )

    im_10c = load_rgba_png("10c_props_full_party.png", required=False)
    if im_10c is not None:
        p10c = split_horizontal_clusters(im_10c, 4, merge_gap=110)
        register_prop(
            p10c[0], "prop_full_tea_cup", "🍵", "hand_L",
            "Cozy Matcha Tea", "吃饱热抹茶杯", "吃飽熱抹茶杯", "ほっこり抹茶", "따뜻한 말차잔",
            "吃饱 抹茶 茶杯 满足 full satisfied tea matcha",
            124, 150, (hand_l_palm[0] - 10, hand_l_palm[1] - 38), 60, (0.5, 0.78), auto_arm_l="arm_L",
        )
        register_prop(
            p10c[1], "prop_party_popper", "🎉", "hand_L",
            "Party Popper", "派对庆祝拉炮", "派對慶祝拉炮", "クラッカー", "파티 폭죽",
            "拉炮 彩带 庆祝 玩得开心 派对 party popper celebrate",
            162, 168, (hand_l_fist[0] + 18, hand_l_fist[1] - 58), 61, (0.28, 0.82), auto_arm_l="arm_L_cheer",
        )
        register_prop(
            p10c[2], "prop_party_shades", "🕶️", "head",
            "Cool Party Shades", "酷炫派对墨镜", "酷炫派對墨鏡", "パーティーサングラス", "파티 선글라스",
            "墨镜 耍酷 玩得开心 跳舞 shades sunglasses cool party",
            246, 102, (eyes_mid[0], eyes_mid[1] - 2), 62, (0.5, 0.5),
        )
        register_prop(
            p10c[3], "prop_floating_hearts_notes", "💕", "head_float",
            "Floating Hearts & Notes", "飘浮爱心与音符", "飄浮愛心與音符", "ハートと音符", "하트와 음표",
            "爱心 音符 开心 跳舞 比心 hearts notes music vibes",
            140, 140, (head_float_pos[0] + 66, head_float_pos[1] - 48), 63, (0.5, 0.5),
        )

    im_10d = load_rgba_png("10d_props_split_extras.png", required=False)
    if im_10d is not None:
        p10d = split_horizontal_clusters(im_10d, 3)
        register_prop(
            p10d[0], "prop_glowstick_R", "🔴", "hand_R",
            "Right Red Lightstick", "右手红应援棒", "右手紅應援棒", "右手赤ペンライト", "오른손 빨간 응원봉",
            "右手 红棒 应援 打call 跳舞 glowstick red right",
            92, 198, (hand_r_fist[0] + 10, hand_r_fist[1] - 102), 64, (0.5, 0.85), rotate_deg=14.0, auto_arm_r="arm_R_cheer",
        )
        register_prop(
            p10d[1], "prop_glowstick_L", "🟡", "hand_L",
            "Left Gold Lightstick", "左手金应援棒", "左手金應援棒", "左手金ペンライト", "왼손 금색 응원봉",
            "左手 金棒 应援 打call 跳舞 glowstick gold left",
            92, 198, (hand_l_fist[0] - 8, hand_l_fist[1] - 100), 65, (0.5, 0.85), rotate_deg=-14.0, auto_arm_l="arm_L_cheer",
        )
        register_prop(
            p10d[2], "prop_feast_bowl_plain", "🍚", "hand_L",
            "Eating Rice Bowl", "吃饭端碗（配筷子）", "吃飯端碗（配筷子）", "ごはん茶碗", "식사용 밥그릇",
            "吃饭 端碗 筷子 开吃 eating bowl chopsticks",
            182, 170, (hand_l_palm[0] - 6, hand_l_palm[1] - 30), 66, (0.5, 0.78), auto_arm_l="arm_L", auto_arm_r="arm_R_chopsticks",
        )

    variant_groups = {
        "arm_R": {"defaultPartId": "arm_R", "partIds": arm_r_ids},
        "arm_L": {"defaultPartId": "arm_L", "partIds": arm_l_ids},
        "arm_both": {"defaultPartId": "", "exclusiveWith": ["arm_R", "arm_L"], "partIds": arm_both_ids},
        "eye_R_alt": {"defaultPartId": "", "partIds": eye_r_alt_ids},
        "eye_L_alt": {"defaultPartId": "", "partIds": eye_l_alt_ids},
        "mouth_alt": {"defaultPartId": "", "partIds": mouth_alt_ids},
    }

    rig_manifest = {
        "schema": 2,
        "modelName": "hyakunousha-onigiri-mc-3d-v2",
        "version": {"v2": "2.0.0", "v2.1": "2.1.0", "v2.2": "2.2.0"}[profile_name],
        "canvasWidth": CANVAS_W,
        "canvasHeight": CANVAS_H,
        "headPivot": [round(float(dst_center_x), 1), round(float(dst_collar_y + 10), 1)],
        "neckPivot": [round(float(dst_center_x), 1), round(float(dst_collar_y + 38), 1)],
        "eyeLCenter": [round(float(dst_eye_l[0]), 1), round(float(dst_eye_l[1]), 1)],
        "eyeRCenter": [round(float(dst_eye_r[0]), 1), round(float(dst_eye_r[1]), 1)],
        "mouthCenter": [round(float(dst_mouth[0]), 1), round(float(dst_mouth[1]), 1)],
        "bust": False,
        "necklessMascot": True,
        "variantGroups": variant_groups,
        "parts": parts_manifest,
    }
    write_json(public_dir / "rig.json", rig_manifest)

    pack_json = {
        "schema": 1,
        "id": "onigiri_mc",
        "order": 0,
        "accent": "#C99848",
        "assetBase": "./characters/onigiri_mc",
        "rig": "rig.json",
        "avatar": {
            "candidates": ["avatar.png", "parts/face_base.png"],
            "badgeStyle": "portrait",
        },
        "render": {
            "bangsShadow": {"alpha": 0.0, "offsetY": 0.0},
            "eyeGaze": {
                "irisX": 4.5,
                "irisUpY": 3.5,
                "irisDownY": 3.5,
                "pupilX": 5.0,
                "pupilUpY": 4.0,
                "pupilDownY": 4.0,
                "highlightMainX": 3.8,
                "highlightMainY": 3.0,
                "highlightSubX": 2.4,
                "highlightSubY": 2.0,
            },
        },
        "props": props_pack_specs,
        "license": "Proprietary - Hyakunousha Annual Dinner Original Asset",
        "i18n": {
            "zh-CN": {
                "name": "饭团司仪 AI MC",
                "studioTitle": "百农社 AI MC Studio",
                "tagline": "华御结年会 3D 饭团吉祥物 v2 · 像素锁定全表情・全姿势・满血动捕",
                "featureHint": "3D 五官、活体可脱礼帽、Q 弹律动跳舞、15 件年会美食道具与 Face+Hand+Pose 离线动捕",
                "keywords": "饭团 华御结 百农社 司仪 onigiri mc host dance mocap",
            },
            "zh-TW": {
                "name": "飯糰司儀 AI MC",
                "studioTitle": "百農社 AI MC Studio",
                "tagline": "華御結年會 3D 飯糰吉祥物 v2 · 像素鎖定全表情・全姿勢・滿血動捕",
                "featureHint": "3D 五官、活體可脫禮帽、Q 彈律動跳舞、15 件年會美食道具與 Face+Hand+Pose 離線動捕",
                "keywords": "飯糰 華御結 百農社 司儀 onigiri mc host dance mocap",
            },
            "en": {
                "name": "Onigiri AI MC",
                "studioTitle": "Hyakunousha AI MC Studio",
                "tagline": "3D Rice-Ball Gala Host v2 · Full Poses, Props & Offline Mocap",
                "featureHint": "3D NB3 facial rig, alive detachable hat, Q-elastic dance physics & 15 gala props",
                "keywords": "onigiri riceball mc host hyakunousha hana-musubi dance mocap",
            },
            "ja": {
                "name": "おむすび司会 AI MC",
                "studioTitle": "百農社 AI MC Studio",
                "tagline": "華御結 忘年会 3Dおむすび司会 v2・全身モーション＆15種小道具",
                "featureHint": "3D表情切替・動くシルクハット・ぷにぷにダンス変形＆オフライン顔手姿勢トラッキング",
                "keywords": "おむすび おにぎり 司会 百農社 華御結 onigiri mc",
            },
            "ko": {
                "name": "주먹밥 사회자 AI MC",
                "studioTitle": "백농사 AI MC Studio",
                "tagline": "하나무스비 연례 만찬 3D 주먹밥 호스트 v2 · 전신 모캡",
                "featureHint": "3D 표정 전환, 움직이는 중절모, 댄스 물리 효과 및 15종 소품",
                "keywords": "주먹밥 오니기리 사회자 호스트 onigiri mc",
            },
        },
    }
    write_json(descriptor, pack_json)

    def render_pose(active_ids: set[str]) -> Image.Image:
        comp = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
        layers = [part_images[pid] for pid in sorted(active_ids) if pid in part_images]
        for _, im_l, pos in sorted(layers, key=lambda item: item[0]):
            comp.alpha_composite(im_l, dest=pos)
        return comp

    # Default avatar.png (matching 00_master_front!)
    base_face = {
        "blush_R", "blush_L", "eye_R_sclera", "eye_L_sclera", "eye_R_iris", "eye_L_iris",
        "eye_R_highlight_main", "eye_L_highlight_main", "eye_R_highlight_sub", "eye_L_highlight_sub",
        "mouth_cavity", "mouth_tongue", "brow_R", "brow_L",
    }
    base_body = {"shoe_R", "shoe_L", "face_base", "headdress_top_hat"}
    avatar_comp = render_pose(base_body | base_face | {"arm_R", "arm_L"})
    avatar_comp.save(public_dir / "avatar.png", "PNG")

    if qa:
        scenarios = [
            ("1. Default Host (Mic+Wave)", base_body | base_face | {"arm_R", "arm_L"}),
            ("2. Hollow Heart + Heart Eyes", base_body | {"blush_R", "blush_L", "brow_R", "brow_L", "eye_R_alt_heart", "eye_L_alt_heart", "mouth_cavity", "mouth_tongue", "arm_both_heart_hollow", "prop_floating_hearts_notes"}),
            ("3. Onigiri Sign + Starry", base_body | {"blush_R", "blush_L", "brow_R", "brow_L", "eye_R_starry", "eye_L_starry", "mouth_cavity", "mouth_tongue", "arm_both_onigiri"}),
            ("4. Shocked White + Sweat", base_body | {"blush_R", "blush_L", "brow_R", "brow_L", "eye_R_alt_surprised", "eye_L_alt_surprised", "mouth_pout", "arm_R_idle", "arm_L_idle", "prop_void_sweat"}),
            ("5. Cry Waterfall + Wavy", base_body | {"blush_R", "blush_L", "brow_R", "brow_L", "eye_R_alt_cry", "eye_L_alt_cry", "mouth_alt_cry_wavy", "arm_R_idle", "arm_L_idle"}),
            ("6. Money Eyes + Dual Glowsticks", (base_body - {"headdress_top_hat"}) | {"blush_R", "blush_L", "brow_R", "brow_L", "eye_R_alt_money", "eye_L_alt_money", "mouth_cavity", "mouth_tongue", "arm_R_cheer", "arm_L_cheer", "prop_glowstick_R", "prop_glowstick_L", "prop_headband_ganbatte"}),
            ("7. Eating Bowl + Chopsticks", base_body | (base_face - {"mouth_cavity", "mouth_tongue"}) | {"mouth_alt_feast_drool", "arm_R_chopsticks", "arm_L", "prop_feast_bowl_plain"}),
            ("8. Party Shades + Finger Heart", base_body | {"blush_R", "blush_L", "brow_R", "brow_L", "eye_R_closed", "eye_L_closed", "mouth_closed", "arm_R_thumbsup", "arm_L_finger_heart", "prop_party_shades"}),
        ]
        tw, th = 432, 480
        qa = Image.new("RGB", (tw * 4, th * 2), (20, 24, 34))
        draw = ImageDraw.Draw(qa)
        for idx, (title, pids) in enumerate(scenarios):
            r, c = divmod(idx, 4)
            comp = resize_lanczos(render_pose(pids).crop((0, 120, CANVAS_W, 1080)), (tw, th))
            bg_col = (24, 28, 38, 255) if idx % 2 == 0 else (243, 234, 215, 255)
            bg = Image.new("RGBA", (tw, th), bg_col)
            bg.alpha_composite(comp)
            qa.paste(bg.convert("RGB"), (c * tw, r * th))
            draw.rectangle([c * tw, r * th, c * tw + tw - 1, r * th + 24], fill=(12, 16, 24))
            draw.text((c * tw + 6, r * th + 5), title, fill=(255, 224, 130))
        qa_name = f"onigiri_mc_{profile_name.replace('.', '')}_8tile_qa.png"
        qa.save(output / qa_name, "PNG")

    return {
        "sourceSize": [SRC_W, SRC_H],
        "stageSize": [CANVAS_W, CANVAS_H],
        "stageScale": STAGE_SCALE,
        "sourceCenterX": SRC_CENTER_X,
        "sourceHatTopY": SRC_HAT_TOP_Y,
        "stageCenterX": DST_CENTER_X,
        "stageHatTopY": DST_HAT_TOP_Y,
        "sourceShoulderL": shoulder_l_src,
        "sourceShoulderR": shoulder_r_src,
        "sourceCollarY": collar_y_src,
        "sourceEyeL": eye_l_src,
        "sourceEyeR": eye_r_src,
        "sourceMouth": [mouth_cx_src, mouth_cy_src],
        "pivots": {part["id"]: part["pivot"] for part in parts_manifest},
        "anchors": {key: rig_manifest[key] for key in
                    ("headPivot", "neckPivot", "mouthCenter", "eyeLCenter", "eyeRCenter")},
    }


def write_json(path: pathlib.Path, value: dict) -> None:
    with path.open("x", encoding="utf-8", newline="\n") as file:
        json.dump(value, file, ensure_ascii=False, indent=2, allow_nan=False)
        file.flush()
        os.fsync(file.fileno())


def digest(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def input_files(root: pathlib.Path, expected: dict[str, str]) -> dict[str, pathlib.Path]:
    """Prefer a private layered master, but never silently substitute a changed file."""
    root = _require_local_path(root, "input root").resolve(strict=True)
    layers = _require_local_path(root / "layers", "layers")
    if len(expected) != 35:
        raise ValueError("Expected exactly 35 source hashes for v2")
    found = {}
    problems = []
    for name, expected_hash in expected.items():
        if pathlib.Path(name).name != name or not name.endswith(".png"):
            raise ValueError("Invalid layer name in source profile")
        src = _require_local_path(layers / name, "source layer")
        if not src.exists():
            src = _require_local_path(root / name, "source layer")
        if not src.resolve().is_relative_to(root) or not src.is_file():
            problems.append(f"missing {name}")
        elif digest(src) != expected_hash:
            problems.append(f"SHA-256 mismatch {name}")
        else:
            found[name] = src
    if problems:
        raise ValueError("Source check failed: " + ", ".join(problems))
    return found


def validate_png_bytes(raw: bytes, label: str) -> None:
    if not raw.startswith(PNG_SIGNATURE):
        raise ValueError(f"Invalid PNG signature for {label}")
    offset = len(PNG_SIGNATURE)
    while offset < len(raw):
        if offset + 12 > len(raw):
            raise ValueError(f"Truncated PNG chunk in {label}")
        length, kind = struct.unpack_from(">I4s", raw, offset)
        end = offset + 8 + length
        if end + 4 > len(raw):
            raise ValueError(f"Truncated {kind!r} in {label}")
        crc, = struct.unpack_from(">I", raw, end)
        if zlib.crc32(raw[offset + 4:end]) & 0xFFFFFFFF != crc:
            raise ValueError(f"Bad {kind!r} CRC in {label}")
        offset = end + 4
        if kind == b"IEND":
            if length or offset != len(raw):
                raise ValueError(f"Invalid IEND or trailing bytes in {label}")
            return
    raise ValueError(f"Missing IEND in {label}")


def inspect_png_asset(path: pathlib.Path, label: str, expected_size: tuple[int, int] | None = None
                      ) -> tuple[bytes, tuple[int, int], bytes]:
    path = _require_local_path(path, label)
    try:
        raw = path.read_bytes()
    except OSError as err:
        raise ValueError(f"Cannot read {label}: {err.strerror}") from err
    validate_png_bytes(raw, label)
    try:
        with Image.open(io.BytesIO(raw)) as im:
            if im.format != "PNG" or im.mode != "RGBA":
                raise ValueError("expected an RGBA PNG")
            size = im.size
            if expected_size is not None and size != expected_size:
                raise ValueError(f"expected {expected_size}, got {size}")
            rgba_bytes = im.tobytes()
            if not np.frombuffer(rgba_bytes, dtype=np.uint8)[3::4].any():
                raise ValueError("empty alpha")
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError) as err:
        raise ValueError(f"Invalid PNG {label}: {err}") from err
    return raw, size, rgba_bytes


def png_rgba_digest(size: tuple[int, int], rgba_bytes: bytes) -> str:
    return hashlib.sha256(f"RGBA:{size[0]}x{size[1]}\n".encode("ascii") + rgba_bytes).hexdigest()


def _dimensions(data: dict, width: str, height: str, label: str) -> tuple[int, int]:
    if not isinstance(data, dict) or any(type(data.get(k)) is not int or data[k] <= 0 for k in (width, height)):
        raise ValueError(f"Invalid dimensions for {label}")
    return data[width], data[height]


def _validate_ids(rig: dict, pack: dict) -> set[str]:
    if not isinstance(rig, dict) or type(rig.get("schema")) is not int or rig["schema"] != 2:
        raise ValueError("Expected rig.json schema 2")
    if not isinstance(pack, dict) or pack.get("id") != "onigiri_mc":
        raise ValueError("Expected pack.json id onigiri_mc")

    def ids(entries, count):
        if not isinstance(entries, list) or len(entries) != count:
            raise ValueError("Incomplete v2 pack, expected 65 parts and 15 props")
        names = {p["id"] for p in entries if isinstance(p, dict) and isinstance(p.get("id"), str)}
        if len(names) != count or "" in names:
            raise ValueError("Missing or duplicate part or prop id")
        return names

    parts = ids(rig.get("parts"), 65)
    if not ids(pack.get("props"), 15) <= parts:
        raise ValueError("Pack props missing from the rig")
    return parts


def _rects_overlap(a: dict, b: dict) -> bool:
    return (a["x"] < b["x"] + b["w"] and b["x"] < a["x"] + a["w"]
            and a["y"] < b["y"] + b["h"] and b["y"] < a["y"] + a["h"])


def _canvas_point(point, label):
    x, y = _require_point(point, label)
    if not (0 <= x <= CANVAS_W and 0 <= y <= CANVAS_H):
        raise ValueError(f"{label} outside canvas")
    return x, y


def _check_grip(point, bounds, name):
    gx, gy = _canvas_point(point, f"{name}.gripAnchor")
    x, y = bounds["x"], bounds["y"]
    if not (x < gx < x + bounds["w"] and y < gy < y + bounds["h"]):
        raise ValueError(f"{name}.gripAnchor must be strictly inside bounds")


def _read_arm_override(path: pathlib.Path, meta: dict) -> tuple[tuple[int, int], bytes]:
    # fileSha256 records the original encoding. Only decoded pixels and size are pinned for ingestion.
    size = _dimensions(meta["bounds"], "w", "h", meta["file"])
    _, size, pixels = inspect_png_asset(path, meta["file"], expected_size=size)
    if png_rgba_digest(size, pixels) != meta["rgbaSha256"]:
        raise ValueError("RGBA SHA-256 mismatch")
    return size, pixels


def arm_override_files(root: pathlib.Path, expected: dict[str, dict]) -> dict[str, tuple[pathlib.Path, dict]]:
    root = _require_local_path(root, "arm overrides root").resolve(strict=True)
    if not isinstance(expected, dict) or len(expected) != 14:
        raise ValueError("Expected exactly 14 arm overrides")
    found = {}
    problems = []
    for pid, meta in expected.items():
        try:
            if not isinstance(meta, dict):
                raise ValueError("invalid metadata")
            filename = meta.get("file")
            if (not isinstance(filename, str) or not filename.endswith(".png")
                    or pathlib.Path(filename).name != filename or any(c in filename for c in "\\/:")):
                raise ValueError("invalid PNG filename")
            bounds = meta.get("bounds")
            _dimensions(bounds, "w", "h", pid)
            for axis in ("x", "y"):
                _require_int(bounds.get(axis), f"{pid}.{axis}")
            _require_point(meta.get("pivot"), f"{pid}.pivot")
            if "gripAnchor" in meta:
                _check_grip(meta["gripAnchor"], bounds, pid)
            sha = meta.get("rgbaSha256")
            if not isinstance(sha, str) or not re.fullmatch("[0-9a-f]{64}", sha):
                raise ValueError("invalid RGBA SHA-256")
            src = _require_local_path(root / filename, f"arm override {pid}")
            if not src.resolve().is_relative_to(root) or not src.is_file():
                raise ValueError(f"missing {filename}")
            _read_arm_override(src, meta)
            found[pid] = src, meta
        except (OSError, ValueError) as err:
            problems.append(f"{pid}: {err}")
    if problems:
        raise ValueError("Arm override check failed: " + ", ".join(problems))
    return found


def validate_rig_invariants(rig_manifest: dict, pack_json: dict, *, profile: str = "v2") -> None:
    ids = _validate_ids(rig_manifest, pack_json)
    if _dimensions(rig_manifest, "canvasWidth", "canvasHeight", "canvas") != (CANVAS_W, CANVAS_H):
        raise ValueError("Unexpected canvas size")
    for key in ("headPivot", "neckPivot", "eyeLCenter", "eyeRCenter", "mouthCenter"):
        _canvas_point(rig_manifest.get(key), key)

    def require_id(name):
        if not isinstance(name, str) or name not in ids:
            raise ValueError(f"Unknown part {name!r}")
        return name

    parts = {part["id"]: part for part in rig_manifest["parts"]}
    for name, part in parts.items():
        bounds = part.get("bounds")
        _dimensions(bounds, "w", "h", name)
        for axis in ("x", "y"):
            _require_int(bounds.get(axis), f"{name}.{axis}")
        _require_point(part.get("pivot"), f"{name}.pivot")
        _require_opacity(part.get("opacity"))
        for key in ("meshCols", "meshRows"):
            _require_int(part.get(key), f"{name}.{key}", min_value=1)
        if "clipBy" in part:
            require_id(part["clipBy"])
        if "gripAnchor" in part:
            if profile == "v2.2":
                _check_grip(part["gripAnchor"], bounds, name)
            else:
                _canvas_point(part["gripAnchor"], f"{name}.gripAnchor")

    groups = rig_manifest.get("variantGroups")
    if not isinstance(groups, dict):
        raise ValueError("Invalid variantGroups")
    seen = set()
    for key, group in groups.items():
        if not isinstance(group, dict) or not isinstance(group.get("partIds"), list):
            raise ValueError(f"Invalid variant group {key}")
        for name in group["partIds"]:
            require_id(name)
            if name in seen:
                raise ValueError(f"Duplicate variant membership for {name}")
            seen.add(name)
        default = group.get("defaultPartId", "")
        if default != "" and default not in group["partIds"]:
            raise ValueError(f"Invalid default for {key}")

    def box(name):
        return parts[require_id(name)]["bounds"]

    pairs = [("eye_R_sclera", "eye_L_sclera"), ("brow_R", "brow_L"),
             ("shoe_R", "shoe_L"), ("blush_R", "blush_L"),
             ("arm_R_cheer", "arm_L_cheer"), ("arm_R_idle", "arm_L_idle")]
    if profile == "v2.2":
        pairs.extend([("arm_R_wave", "arm_L"), ("arm_R_thumbsup", "arm_L_thumbsup")])
    for right, left in pairs:
        r, l = box(right), box(left)
        if _rects_overlap(r, l) or r["x"] + r["w"] > l["x"]:
            raise ValueError(f"Invalid horizontal separation of {right} and {left}")

    for prop in pack_json["props"]:
        name = prop["id"]
        b = box(name)
        if not (0 <= b["x"] <= CANVAS_W - b["w"] and 0 <= b["y"] <= CANVAS_H - b["h"]):
            raise ValueError(f"{name} outside canvas")
        for key in ("autoArmL", "autoArmR"):
            if key in prop:
                require_id(prop[key])
        hidden = prop.get("hidesParts", [])
        if not isinstance(hidden, list):
            raise ValueError(f"Invalid hidesParts for {name}")
        for other in hidden:
            require_id(other)
        if prop.get("attach") in ("hand_L", "hand_R"):
            for face in ("eye_R_sclera", "eye_L_sclera", "mouth_cavity"):
                if _rects_overlap(b, box(face)):
                    raise ValueError(f"{name} overlaps {face}")

    if profile == "v2.1":
        if rig_manifest.get("version") != "2.1.0" or PART_PAD != 6:
            raise ValueError("Unexpected v2.1 version or padding")
        for name in ("arm_L", "arm_L_cheer", "arm_R_cheer"):
            b = box(name)
            gx, gy = _require_point(parts[name].get("gripAnchor"), f"{name}.gripAnchor")
            if not (b["x"] <= gx <= b["x"] + b["w"] and b["y"] <= gy <= b["y"] + b["h"]):
                raise ValueError(f"{name}.gripAnchor outside bounds")
    elif profile == "v2.2":
        if rig_manifest.get("version") != "2.2.0" or PART_PAD != 6:
            raise ValueError("Unexpected v2.2 version or padding")
        for name in V22_GRIP_ARM_IDS:
            if "gripAnchor" not in parts[require_id(name)]:
                raise ValueError(f"Missing {name}.gripAnchor")
        right = box("arm_R_idle")
        if box("arm_L_idle")["x"] > 600 or right["x"] + right["w"] < 265:
            raise ValueError("Idle shoulder caps must tuck behind the body")

    if profile in ("v2.1", "v2.2"):
        if max(box("arm_L_idle")["h"], box("arm_R_idle")["h"]) >= 220:
            raise ValueError("Idle arms are not normalized")
        if abs(box("arm_L_cheer")["h"] - box("arm_R_cheer")["h"]) > 2:
            raise ValueError("Cheer arms differ in height")


def validate_v22_arm_assets(root: pathlib.Path, rig_manifest: dict, *, max_pair_reach_diff: float = 2.0,
                            max_paired_both_diff: float = 2.0) -> dict:
    for label, limit in (("max_pair_reach_diff", max_pair_reach_diff),
                         ("max_paired_both_diff", max_paired_both_diff)):
        if _require_finite(limit, label) < 0:
            raise ValueError(f"{label} must be nonnegative")
    parts = {part["id"]: part for part in rig_manifest["parts"]}
    missing = set(V22_ALL_ARM_IDS) - parts.keys()
    if missing:
        raise ValueError(f"Missing arms: {', '.join(sorted(missing))}")
    sh_l = _require_point(parts["arm_L"].get("pivot"), "arm_L.pivot")
    sh_r = _require_point(parts["arm_R"].get("pivot"), "arm_R.pivot")
    paired = {pid for _, left, right in V22_PAIR_ARMS for pid in (left, right)}
    reaches, pairs, both, leaks = {}, {}, {}, {}
    for pid in V22_ALL_ARM_IDS:
        part = parts[pid]
        bounds = part.get("bounds")
        rel = f"parts/{pid}.png"
        size = _dimensions(bounds, "w", "h", pid)
        _, _, pixels = inspect_png_asset(root / PACK_REL / rel, rel, expected_size=size)
        rgba = np.frombuffer(pixels, dtype=np.uint8).reshape(size[1], size[0], 4)
        ys, xs = np.nonzero(rgba[:, :, 3] > 24)
        if not xs.size:
            raise ValueError(f"{pid} has no visible pixels")
        r, g, b = rgba[ys, xs, :3].astype(np.int16).T
        leaks[pid] = int((g - np.maximum(r, b) > 15).sum())
        if leaks[pid]:
            raise ValueError(f"{pid} green chroma leak: {leaks[pid]} pixels")
        rx, ry = bounds["x"] + xs, bounds["y"] + ys
        if pid in paired:
            px, py = _require_point(part.get("pivot"), f"{pid}.pivot")
            dists = np.hypot(rx - px, ry - py)
            sat = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)
            white = (r > 180) & (g > 170) & (b > 160) & (dists > 55)
            glove = white & (sat < 55)
            if not white.any() or not glove.any():
                raise ValueError(f"{pid} missing white or glove pixels")
            reaches[pid] = {key: float(np.percentile(dists[mask], 95))
                            for key, mask in (("whiteP95DiffPx", white), ("gloveP95DiffPx", glove))}
        elif pid in V22_PAIRED_BOTH_ARMS:
            lm = rx >= CANVAS_W // 2
            rm = ~lm
            if not lm.any() or not rm.any():
                raise ValueError(f"{pid} missing one side of chest gesture")
            dl = np.hypot(rx[lm] - sh_l[0], ry[lm] - sh_l[1])
            dr = np.hypot(rx[rm] - sh_r[0], ry[rm] - sh_r[1])
            diff = abs(float(np.percentile(dl, 95)) - float(np.percentile(dr, 95)))
            if diff > max_paired_both_diff:
                raise ValueError(f"{pid} reach difference {diff}px exceeds {max_paired_both_diff}px")
            both[pid] = {"lrDiffPx": diff}
    for name, left, right in V22_PAIR_ARMS:
        pairs[name] = {}
        for key, value in reaches[left].items():
            diff = abs(value - reaches[right][key])
            if diff > max_pair_reach_diff:
                raise ValueError(f"{name} {key} {diff}px exceeds {max_pair_reach_diff}px")
            pairs[name][key] = diff
    return {"pairSymmetry": pairs, "pairedBothSymmetry": both, "greenLeakPx": leaks}


def _read_pack(root: pathlib.Path) -> tuple[dict, dict]:
    rig = _require_local_path(root / PACK_REL / "rig.json", "rig.json")
    pack = _require_local_path(root / DESCRIPTOR_REL, "pack.json")
    return json.loads(rig.read_text(encoding="utf-8")), json.loads(pack.read_text(encoding="utf-8"))


def _product_metadata(root: pathlib.Path) -> tuple[dict[str, str], dict[str, tuple[int, int]]]:
    folder = root / PACK_REL
    rig, pack = _read_pack(root)
    parts = _validate_ids(rig, pack)
    if {p.stem for p in _require_local_path(folder / "parts", "parts").glob("*.png")} != parts:
        raise ValueError("Layer files do not correspond to the rig")
    sizes = {"avatar.png": _dimensions(rig, "canvasWidth", "canvasHeight", "avatar.png")}
    for part in sorted(rig["parts"], key=lambda p: p["id"]):
        rel = f"parts/{part['id']}.png"
        bounds = part.get("bounds")
        sizes[rel] = _dimensions(bounds, "w", "h", rel)
        for axis in ("x", "y"):
            if axis in bounds:
                _require_int(bounds[axis], f"{rel}.{axis}")
        for key in ("pivot", "gripAnchor"):
            if key in part:
                _require_point(part[key], f"{rel}.{key}")
    result = {}
    for key, data in (("rig.json", rig), ("pack.json", pack)):
        normalized = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
        result[key] = hashlib.sha256(normalized.encode("utf-8")).hexdigest()
    return result, sizes


def product_fingerprints(root: pathlib.Path, *, mode: str = PRODUCT_DIGEST_RAW) -> dict[str, str]:
    if not isinstance(mode, str) or mode not in PRODUCT_DIGEST_MODES:
        raise ValueError(f"Unknown product digest mode {mode!r}")
    result, sizes = _product_metadata(root)
    for rel, expected_size in sizes.items():
        raw, size, pixels = inspect_png_asset(root / PACK_REL / rel, rel, expected_size)
        result[rel] = hashlib.sha256(raw).hexdigest() if mode == PRODUCT_DIGEST_RAW else png_rgba_digest(size, pixels)
    return result


def compare_png_rgba(expected_root: pathlib.Path, actual_root: pathlib.Path, what: str, *,
                     max_abs_diff: int = 0) -> dict[str, int]:
    _require_int(max_abs_diff, "max_abs_diff", min_value=0, max_value=255)
    expected, sizes = _product_metadata(expected_root)
    actual, actual_sizes = _product_metadata(actual_root)
    compare(expected, actual, what)
    if sizes.keys() != actual_sizes.keys():
        raise ValueError(f"{what} mismatch: {sorted(sizes.keys() ^ actual_sizes.keys())}")
    differences = {}
    problems = []
    for rel, size in sizes.items():
        try:
            _, _, left = inspect_png_asset(expected_root / PACK_REL / rel, rel, size)
            _, _, right = inspect_png_asset(actual_root / PACK_REL / rel, rel, size)
        except ValueError as err:
            problems.append(str(err))
            continue
        delta = np.frombuffer(left, dtype=np.uint8).astype(np.int16) - np.frombuffer(right, dtype=np.uint8)
        differences[rel] = int(np.abs(delta).max())
        if differences[rel] > max_abs_diff:
            problems.append(f"{rel} max_abs_diff={differences[rel]}")
    if problems:
        raise ValueError(f"{what} mismatch: {', '.join(problems)}")
    return differences


def compare(expected: dict[str, str], actual: dict[str, str], what: str) -> None:
    changed = [k for k in sorted(expected.keys() | actual.keys()) if expected.get(k) != actual.get(k)]
    if changed:
        raise ValueError(f"{what} mismatch: {', '.join(changed)}")


def validate_destination(output: pathlib.Path, source: pathlib.Path, reference: pathlib.Path | None,
                         arm_overrides_dir: pathlib.Path | None = None) -> None:
    output = _require_local_path(output, "output")
    source = _require_local_path(source, "source")
    if reference is not None:
        reference = _require_local_path(reference, "reference")
    out = output.resolve()
    if output.exists() or output.is_symlink():
        raise ValueError("Output must be a new directory. Existing directories are never reused.")
    protected = [source, REPO_ROOT / "aimc", REPO_ROOT.parent / "langcore-live2d-studio"]
    if arm_overrides_dir is not None:
        protected.append(_require_local_path(arm_overrides_dir, "arm overrides root"))
    if reference:
        protected.append(reference)
    if any(out.is_relative_to(path.resolve()) for path in protected):
        raise ValueError("Output must be outside the original artwork and reference Studio")
    if any((p / DESCRIPTOR_REL).exists() for p in out.parents):
        raise ValueError("Output must be isolated from the installed character pack")


def _retry_locked(operation, source, target):
    for attempt in range(5):
        try:
            return operation(source, target)
        except OSError as exc:
            locked = getattr(exc, "winerror", None) in (5, 32) or exc.errno in (errno.EACCES, errno.EBUSY)
            if not locked or attempt == 4:
                raise
            time.sleep(0.05 * (attempt + 1))


def _publish_dir_exclusive(staging, out, exists_msg):
    def publish(source, target):
        if target.exists() or target.is_symlink():
            raise ValueError(exists_msg)
        try:
            os.rename(source, target)
        except OSError as exc:
            if isinstance(exc, (FileExistsError, IsADirectoryError)) or exc.errno == errno.ENOTEMPTY:
                raise ValueError(exists_msg) from exc
            raise

    _retry_locked(publish, staging, out)


def _load_profile(profile: str) -> tuple[dict, str]:
    if profile not in PROFILES:
        raise ValueError(f"Unknown rig profile {profile!r}; expected one of {', '.join(sorted(PROFILES))}")
    manifest_data = json.loads(PROFILES[profile].read_text(encoding="utf-8"))
    digest_mode = manifest_data.get("productDigestMode", PRODUCT_DIGEST_RAW)
    if not isinstance(digest_mode, str) or digest_mode not in PRODUCT_DIGEST_MODES:
        raise ValueError(f"Unknown product digest mode {digest_mode!r}")
    return manifest_data, digest_mode


def verify_pack(target: pathlib.Path, *, profile: str = "v2.2") -> dict:
    """Verify an existing pack against the pinned profile without consulting private sources."""
    manifest, mode = _load_profile(profile)
    target = _require_local_path(target, "verify target").resolve(strict=True)
    rig, pack = _read_pack(target)
    validate_rig_invariants(rig, pack, profile=profile)
    parts = {p["id"]: p for p in rig["parts"]}
    geometry = manifest["geometry"]
    compare(geometry["pivots"], {pid: p["pivot"] for pid, p in parts.items()}, "Rig pivots")
    compare(geometry["anchors"], {key: rig[key] for key in
            ("headPivot", "neckPivot", "mouthCenter", "eyeLCenter", "eyeRCenter")}, "Rig anchors")
    products = product_fingerprints(target, mode=mode)
    compare(manifest["products"], products, "Character pack")
    report = {"verified": True, "profile": profile, "productDigestMode": mode, "products": products,
              "parts": len(parts), "props": len(pack["props"])}
    if profile == "v2.2":
        overrides = manifest["armOverrides"]
        if overrides.keys() != V22_OVERRIDE_IDS:
            raise ValueError("Expected all 14 v2.2 arm overrides")
        for pid, meta in overrides.items():
            for key in ("bounds", "gripAnchor"):
                if parts[pid].get(key) != meta.get(key):
                    raise ValueError(f"{pid} {key} mismatch")
        report["v22Metrics"] = validate_v22_arm_assets(target, rig)
    return report


def build(source: pathlib.Path, output: pathlib.Path, reference: pathlib.Path | None = None,
          *, backup_sources: bool = False, qa: bool = False, profile: str = "v2",
          arm_overrides_dir: pathlib.Path | None = None) -> dict:
    manifest_data, digest_mode = _load_profile(profile)
    profile_path = PROFILES[profile]
    if profile == "v2.2" and arm_overrides_dir is None:
        source = _require_local_path(source, "source")
        arm_overrides_dir = next((p for p in (source / "v22_arms", source.parent / "v22_arms")
                                  if p.exists()), REPO_ROOT / DEFAULT_V22_ARMS_REL)
    validate_destination(output, source, reference, arm_overrides_dir=arm_overrides_dir)
    override_files = None
    if profile == "v2.2":
        override_files = arm_override_files(arm_overrides_dir, manifest_data["armOverrides"])
    files = input_files(source, manifest_data["sources"])
    if reference:
        compare(manifest_data["products"], product_fingerprints(reference, mode=digest_mode), "Reference Studio")
    output.parent.mkdir(parents=True, exist_ok=True)
    staging = None
    published = False
    try:
        staging = pathlib.Path(tempfile.mkdtemp(prefix=f".{output.name}.staging-", dir=str(output.parent)))
        if backup_sources:
            backup = staging / "private-backup"
            (backup / "aimc").mkdir(parents=True)
            (backup / "scripts").mkdir()
            for name, src in files.items():
                shutil.copyfile(src, backup / "aimc" / name)
            kit_files = {SOURCE_PROFILE, profile_path, pathlib.Path(__file__), SOURCE_PROFILE.with_name("requirements-rig.txt")}
            for src in sorted(kit_files):
                if src.exists():
                    shutil.copyfile(src, backup / "scripts" / src.name)
            files = input_files(backup / "aimc", manifest_data["sources"])
            if override_files is not None:
                arm_overrides_dir = backup / "v22_arms"
                arm_overrides_dir.mkdir()
                for src, meta in override_files.values():
                    shutil.copyfile(src, arm_overrides_dir / meta["file"])
                override_files = arm_override_files(arm_overrides_dir, manifest_data["armOverrides"])
        if override_files is not None:
            geometry = build_layers(files, staging, qa, profile_name=profile, arm_overrides=override_files)
        else:
            geometry = build_layers(files, staging, qa, profile_name=profile)
        geometry = json.loads(json.dumps(geometry, allow_nan=False))
        if geometry != manifest_data["geometry"]:
            raise ValueError("Source anchors or exported part pivots differ from the reference")
        rig_doc, pack_doc = _read_pack(staging)
        validate_rig_invariants(rig_doc, pack_doc, profile=profile)
        if profile == "v2.2":
            v22_metrics = validate_v22_arm_assets(staging, rig_doc)
        products = product_fingerprints(staging, mode=digest_mode)
        expected = manifest_data["products"]
        png_verification = digest_mode
        if digest_mode == PRODUCT_DIGEST_RAW and reference is not None and products != expected:
            if products.keys() != expected.keys() or any(
                products[k] != expected[k] for k in products if not k.endswith(".png")
            ):
                compare(expected, products, "Rebuilt character")
            # Only the manifest-verified reference can stand in for platform-specific PNG bytes.
            compare_png_rgba(reference, staging, "Rebuilt character", max_abs_diff=0)
            png_verification = "rgba-exact-vs-reference"
        else:
            compare(expected, products, "Rebuilt character")
        compare(manifest_data["sources"], {name: digest(src) for name, src in files.items()}, "Input after rebuild")
        report = {
            "schema": 1,
            "profile": profile,
            "verified": True,
            "productDigestMode": digest_mode,
            "pngVerification": png_verification,
            "referenceStudio": manifest_data["referenceStudio"],
            "referenceChecked": bool(reference),
            "toolchain": {"python": platform.python_version(), "numpy": np.__version__, "Pillow": PIL.__version__},
            "scriptSha256": digest(pathlib.Path(__file__)),
            "sources": manifest_data["sources"],
            "products": products,
            "geometry": geometry,
        }
        if profile == "v2.2":
            arm_override_files(arm_overrides_dir, manifest_data["armOverrides"])
            report["v22Metrics"] = v22_metrics
        if backup_sources:
            write_json(staging / "private-backup" / "source-pivots.json", geometry)
        write_json(staging / "verified-rig.json", report)
        _publish_dir_exclusive(staging, output,
                               "Output must be a new directory. Existing directories are never reused.")
        published = True
    except BaseException:
        if staging is not None and not published:
            shutil.rmtree(staging, ignore_errors=True)
        raise
    return report


def main() -> int:
    _configure_utf8_stdio()
    try:
        return _run_cli()
    except KeyboardInterrupt:
        return 130


def _run_cli() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input-root", type=pathlib.Path, default=REPO_ROOT / "aimc",
                        help="Directory containing numbered PNG layers, optionally inside layers/")
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--output-root", type=pathlib.Path,
                        help="New isolated directory. Never point at the live Studio.")
    action.add_argument("--verify", type=pathlib.Path, help="Read-only verification of an existing pack root")
    parser.add_argument("--arm-overrides-dir", type=pathlib.Path, help="Directory of 14 v2.2 arm PNGs")
    parser.add_argument("--reference-root", type=pathlib.Path, help="Read-only Studio checkout to compare")
    parser.add_argument("--profile", choices=sorted(PROFILES), default="v2",
                        help="Rig profile for build or verification (default: v2)")
    parser.add_argument("--backup-sources", action="store_true", help="Include a private offline rebuild kit")
    parser.add_argument("--qa", action="store_true", help="Also render a contact sheet inside the output")
    args = parser.parse_args()
    if args.verify is not None and (args.backup_sources or args.qa or args.reference_root or args.arm_overrides_dir):
        parser.error("--verify cannot be combined with --backup-sources, --qa, --reference-root or --arm-overrides-dir")
    try:
        if args.verify is not None:
            summary = verify_pack(args.verify, profile=args.profile)
            print(json.dumps(summary, allow_nan=False))
            return 0
        build(args.input_root, args.output_root, args.reference_root,
              backup_sources=args.backup_sources, qa=args.qa, profile=args.profile,
              arm_overrides_dir=args.arm_overrides_dir)
    except (OSError, ValueError, KeyError, TypeError, OverflowError, RecursionError) as err:
        if args.verify is not None:
            detail = err.strerror if isinstance(err, OSError) else str(err)
            print(f"Verification failed. {detail}", file=sys.stderr)
            return 1
        print(f"Rebuild failed. Do not deploy this directory. {err}", file=sys.stderr)
        return 1
    print(f"Verified 35 source layers, 65 parts, 15 props, avatar, rig and pack (profile {args.profile}). See verified-rig.json.")
    return 0


if __name__ == "__main__":
    _configure_utf8_stdio()
    raise SystemExit(main())
