import json
import math
import pathlib
from collections import deque
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
LIVE2D_ROOT = REPO_ROOT.parent / "langcore-live2d-studio"
SRC_SHEET = REPO_ROOT / "assets-src" / "onigiri_mc" / "parts_chroma_sheet.png"
SCRATCH_DIR = pathlib.Path(r"C:\Users\hawy.ho.HYAKUNOUSHA\.gemini\antigravity\brain\444c1e1f-fedb-4a0b-8994-f888c2f2165b\scratch")

PACK_PUBLIC_DIR = LIVE2D_ROOT / "public" / "characters" / "onigiri_mc"
PARTS_OUT_DIR = PACK_PUBLIC_DIR / "parts"
PACK_JSON_PATH = LIVE2D_ROOT / "src" / "characters" / "onigiri_mc" / "pack.json"

CANVAS_W = 864
CANVAS_H = 1152


def chroma_key_rgba(img_rgb: Image.Image) -> Image.Image:
    arr = np.array(img_rgb.convert("RGB"), dtype=np.float32)
    h, w, _ = arr.shape
    r, g, b = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]

    border_pixels = np.concatenate([arr[0, :], arr[-1, :], arr[:, 0], arr[:, -1]], axis=0)
    bg_med = np.median(border_pixels, axis=0)
    dist_bg = np.sqrt((r - bg_med[0]) ** 2 + (g - bg_med[1]) ** 2 + (b - bg_med[2]) ** 2)
    green_excess = g - np.maximum(r, b)
    is_green_candidate = (dist_bg < 118.0) | ((g > 115.0) & (green_excess > 34.0))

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

    enclosed_green = (g > 135.0) & (green_excess > 52.0)
    bg_mask = bg_mask | enclosed_green
    alpha = np.where(bg_mask, 0.0, 255.0).astype(np.float32)

    edge_ramp = np.clip((48.0 - green_excess) / 36.0, 0.0, 1.0)
    fg_edge = (~bg_mask) & (green_excess > 12.0)
    alpha = np.where(fg_edge, alpha * edge_ramp, alpha)

    spill = np.maximum(0.0, g - np.maximum(r, b))
    spill_mask = (~bg_mask) & (spill > 6.0)
    g_clean = np.where(spill_mask, np.maximum(r, b) + spill * 0.15, g)
    r_clean = np.where(spill_mask, np.clip(r + spill * 0.08, 0, 255), r)
    b_clean = np.where(spill_mask, np.clip(b + spill * 0.08, 0, 255), b)

    out = np.stack([r_clean, g_clean, b_clean, alpha], axis=-1).clip(0, 255).astype(np.uint8)
    rgba = Image.fromarray(out, mode="RGBA")
    rgba.putalpha(rgba.getchannel("A").filter(ImageFilter.MedianFilter(size=3)))
    return rgba


def find_components(rgba: Image.Image, min_area: int = 200):
    alpha = np.array(rgba.getchannel("A")) > 24
    h, w = alpha.shape
    vis = np.zeros_like(alpha, dtype=bool)
    comps = []
    for y in range(0, h, 2):
        for x in range(0, w, 2):
            if alpha[y, x] and not vis[y, x]:
                q = deque([(x, y)])
                vis[y, x] = True
                minx = maxx = x
                miny = maxy = y
                area = 0
                while q:
                    cx, cy = q.popleft()
                    area += 1
                    minx = min(minx, cx)
                    maxx = max(maxx, cx)
                    miny = min(miny, cy)
                    maxy = max(maxy, cy)
                    for nx, ny in ((cx - 2, cy), (cx + 2, cy), (cx, cy - 2), (cx, cy + 2)):
                        if 0 <= nx < w and 0 <= ny < h and alpha[ny, nx] and not vis[ny, nx]:
                            vis[ny, nx] = True
                            q.append((nx, ny))
                if area * 4 >= min_area:
                    bx0 = max(0, minx - 4)
                    by0 = max(0, miny - 4)
                    bx1 = min(w, maxx + 6)
                    by1 = min(h, maxy + 6)
                    crop = rgba.crop((bx0, by0, bx1, by1))
                    # Tighten bbox to exact alpha > 16
                    ca = np.array(crop.getchannel("A"))
                    ys, xs = np.where(ca > 16)
                    if len(xs) > 0:
                        tx0, tx1 = int(xs.min()), int(xs.max()) + 1
                        ty0, ty1 = int(ys.min()), int(ys.max()) + 1
                        comps.append({
                            "area": area * 4,
                            "bbox": (bx0 + tx0, by0 + ty0, bx0 + tx1, by0 + ty1),
                            "cx": (bx0 + (tx0 + tx1) / 2.0) / w,
                            "cy": (by0 + (ty0 + ty1) / 2.0) / h,
                            "img": crop.crop((tx0, ty0, tx1, ty1)),
                        })
    comps.sort(key=lambda c: c["area"], reverse=True)
    return comps


def save_padded_part(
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
    pad: int = 3,
):
    w, h = part_img.size
    padded = Image.new("RGBA", (w + pad * 2, h + pad * 2), (0, 0, 0, 0))
    padded.paste(part_img, (pad, pad), part_img)
    out_file = PARTS_OUT_DIR / f"{part_id}.png"
    padded.save(out_file, "PNG")

    entry = {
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
    return entry, padded, (int(dest_x - pad), int(dest_y - pad))


def ss_canvas(w: int, h: int, scale: int = 4):
    im = Image.new("RGBA", (w * scale, h * scale), (0, 0, 0, 0))
    return im, ImageDraw.Draw(im), scale


def ss_finish(im: Image.Image, w: int, h: int) -> Image.Image:
    return im.resize((w, h), Image.Resampling.LANCZOS)


def make_blush(w: int = 92, h: int = 52) -> Image.Image:
    arr = np.zeros((h, w, 4), dtype=np.float32)
    yy, xx = np.mgrid[0:h, 0:w]
    nx = (xx - w * 0.5) / (w * 0.46)
    ny = (yy - h * 0.5) / (h * 0.44)
    d = np.sqrt(nx * nx + ny * ny)
    soft = np.clip(1.0 - d, 0.0, 1.0) ** 1.65
    arr[:, :, 0] = 255.0
    arr[:, :, 1] = 126.0
    arr[:, :, 2] = 132.0
    arr[:, :, 3] = soft * 150.0
    base = Image.fromarray(arr.astype(np.uint8), "RGBA")

    ov, dr, s = ss_canvas(w, h)
    for idx in (-1, 0, 1):
        cx = w * 0.5 + idx * 14
        dr.line(
            [(int((cx - 4) * s), int((h * 0.64) * s)), (int((cx + 5) * s), int((h * 0.36) * s))],
            fill=(238, 95, 106, 145),
            width=int(2.6 * s),
        )
    ov_sm = ss_finish(ov, w, h)
    return Image.alpha_composite(base, ov_sm)


def make_eye_sclera(w: int = 82, h: int = 90) -> Image.Image:
    im, dr, s = ss_canvas(w, h)
    # Subtle soft outer rim + pure crisp eye mask area matching 3D mascot eyes
    dr.rounded_rectangle(
        [int(4 * s), int(4 * s), int((w - 4) * s), int((h - 4) * s)],
        radius=int(37 * s),
        fill=(252, 249, 246, 255),
        outline=(54, 38, 28, 235),
        width=int(2.4 * s),
    )
    return ss_finish(im, w, h)


def make_eye_iris(w: int = 76, h: int = 84) -> Image.Image:
    im, dr, s = ss_canvas(w, h)
    # Rich dark espresso 3D glossy iris
    dr.ellipse(
        [int(2 * s), int(2 * s), int((w - 2) * s), int((h - 2) * s)],
        fill=(44, 28, 22, 255),
    )
    # Warm golden-amber lower bounce light crescent
    dr.ellipse(
        [int(11 * s), int(26 * s), int((w - 11) * s), int((h - 5) * s)],
        fill=(96, 58, 36, 235),
    )
    # Deep pupil center
    dr.ellipse(
        [int(13 * s), int(12 * s), int((w - 13) * s), int((h - 18) * s)],
        fill=(26, 17, 14, 255),
    )
    return ss_finish(im, w, h)


def make_highlight(diam: int, alpha: int = 255) -> Image.Image:
    im, dr, s = ss_canvas(diam, diam)
    dr.ellipse([int(1 * s), int(1 * s), int((diam - 1) * s), int((diam - 1) * s)], fill=(255, 255, 255, alpha))
    return ss_finish(im, diam, diam)


def make_starry(size: int = 44) -> Image.Image:
    im, dr, s = ss_canvas(size, size)
    cx = cy = size * 0.5 * s
    outer = size * 0.44 * s
    inner = size * 0.14 * s
    pts = []
    for i in range(8):
        ang = i * math.pi / 4.0 - math.pi / 2.0
        rad = outer if i % 2 == 0 else inner
        pts.append((cx + math.cos(ang) * rad, cy + math.sin(ang) * rad))
    dr.polygon(pts, fill=(255, 234, 138, 250))
    dr.ellipse([cx - inner * 0.7, cy - inner * 0.7, cx + inner * 0.7, cy + inner * 0.7], fill=(255, 255, 255, 255))
    return ss_finish(im, size, size)


def make_closed_eye_arc(w: int = 88, h: int = 46, is_left: bool = True) -> Image.Image:
    im, dr, s = ss_canvas(w, h)
    # Cheerful thick 3D mascot happy/wink arc (^ shape)
    bbox = [int(8 * s), int(8 * s), int((w - 8) * s), int((h * 1.55) * s)]
    dr.arc(bbox, start=198, end=342, fill=(44, 29, 22, 255), width=int(9.5 * s))
    return ss_finish(im, w, h)


def make_brow(w: int = 58, h: int = 28, is_left: bool = True) -> Image.Image:
    im, dr, s = ss_canvas(w, h)
    bbox = [int(5 * s), int(5 * s), int((w - 5) * s), int((h * 1.7) * s)]
    start_a, end_a = (202, 336) if is_left else (204, 338)
    dr.arc(bbox, start=start_a, end=end_a, fill=(42, 30, 24, 255), width=int(9.0 * s))
    return ss_finish(im, w, h)


def make_mouth_cavity(w: int = 98, h: int = 80) -> Image.Image:
    im, dr, s = ss_canvas(w, h)
    # Happy rounded D-shape open mouth matching aimc_參考02.jpg
    pts = [
        (10 * s, 16 * s),
        ((w - 10) * s, 16 * s),
        ((w - 8) * s, 38 * s),
        ((w * 0.78) * s, (h - 8) * s),
        ((w * 0.50) * s, (h - 4) * s),
        ((w * 0.22) * s, (h - 8) * s),
        (8 * s, 38 * s),
    ]
    dr.polygon(pts, fill=(134, 48, 44, 255))
    dr.pieslice([8 * s, 6 * s, (w - 8) * s, (h - 4) * s], start=0, end=180, fill=(134, 48, 44, 255))
    dr.rounded_rectangle([9 * s, 12 * s, (w - 9) * s, 40 * s], radius=int(12 * s), fill=(134, 48, 44, 255))
    return ss_finish(im, w, h)


def make_mouth_tongue(w: int = 82, h: int = 54) -> Image.Image:
    im, dr, s = ss_canvas(w, h)
    dr.ellipse([4 * s, 6 * s, (w - 4) * s, (h + 18) * s], fill=(242, 134, 122, 255))
    return ss_finish(im, w, h)


def make_mouth_teeth(w: int = 64, h: int = 18) -> Image.Image:
    im, dr, s = ss_canvas(w, h)
    dr.rounded_rectangle([4 * s, 2 * s, (w - 4) * s, (h - 3) * s], radius=int(6 * s), fill=(255, 252, 247, 245))
    return ss_finish(im, w, h)


def make_mouth_pout(w: int = 48, h: int = 58) -> Image.Image:
    im, dr, s = ss_canvas(w, h)
    dr.ellipse([6 * s, 5 * s, (w - 6) * s, (h - 5) * s], fill=(136, 50, 46, 255), outline=(78, 28, 25, 240), width=int(2.5 * s))
    dr.ellipse([12 * s, 24 * s, (w - 12) * s, (h - 8) * s], fill=(235, 126, 116, 235))
    return ss_finish(im, w, h)


def make_mouth_closed(w: int = 68, h: int = 30) -> Image.Image:
    im, dr, s = ss_canvas(w, h)
    dr.arc([6 * s, -8 * s, (w - 6) * s, (h - 5) * s], start=18, end=162, fill=(58, 36, 28, 255), width=int(6.5 * s))
    return ss_finish(im, w, h)


def make_sweat_prop(w: int = 88, h: int = 116) -> Image.Image:
    im, dr, s = ss_canvas(w, h)
    cx = w * 0.5 * s
    top_y = 8 * s
    bot_cy = h * 0.65 * s
    r = w * 0.32 * s
    dr.polygon([(cx, top_y), (cx - r * 0.94, bot_cy - r * 0.25), (cx + r * 0.94, bot_cy - r * 0.25)], fill=(96, 195, 255, 242))
    dr.ellipse([cx - r, bot_cy - r, cx + r, bot_cy + r], fill=(96, 195, 255, 242))
    dr.ellipse([cx - r * 0.55, bot_cy - r * 0.35, cx - r * 0.15, bot_cy + r * 0.25], fill=(225, 248, 255, 220))
    return ss_finish(im, w, h)


def split_riceball_and_tuxedo(torso_rgba: Image.Image) -> tuple[Image.Image, Image.Image, int]:
    """
    Separates the 3D faceless rice-ball + tuxedo torso into:
    1) face_base: upper white rice-ball PLUS a 150px rice-grain lower overlap cushion so tilting never reveals a gap.
    2) jacket_torso: lower black-and-gold nori tuxedo + white 2-button shirt + 'AI MC' badge.
    Returns (face_img, jacket_img, jacket_offset_y).
    """
    w, h = torso_rgba.size
    arr = np.array(torso_rgba, dtype=np.uint8)
    r, g, b, a = arr[:, :, 0].astype(np.int16), arr[:, :, 1].astype(np.int16), arr[:, :, 2].astype(np.int16), arr[:, :, 3]

    # Detect where the tuxedo / dark collar starts (~50% down the torso)
    collar_start_y = int(h * 0.48)
    for y in range(int(h * 0.40), int(h * 0.65)):
        dark_cnt = ((a[y] > 40) & (r[y] < 100) & (g[y] < 100) & (b[y] < 100)).sum()
        if dark_cnt > w * 0.14:
            collar_start_y = max(0, y - 8)
            break

    # 1. Build jacket_torso from collar_start_y..h:
    # Keep dark tuxedo, gold trim, nameplate, AND central white dress-shirt V-zone between tuxedo lapels!
    j_arr = arr[collar_start_y:h].copy()
    jh, jw, _ = j_arr.shape
    jr, jg, jb, ja = j_arr[:, :, 0].astype(np.int16), j_arr[:, :, 1].astype(np.int16), j_arr[:, :, 2].astype(np.int16), j_arr[:, :, 3]
    is_non_rice = (jr < 178) | (jg < 175) | (jb < 165) | ((jr - jb) > 26)

    jacket_mask = np.zeros((jh, jw), dtype=bool)
    for y in range(jh):
        xs = np.where((ja[y] > 32) & is_non_rice[y])[0]
        if len(xs) >= 2:
            # Everything horizontally spanned between outer left lapel/hem and outer right lapel/hem belongs to tuxedo+shirt!
            x_min, x_max = int(xs.min()), int(xs.max())
            jacket_mask[y, x_min : x_max + 1] = ja[y, x_min : x_max + 1] > 24

    j_alpha = np.where(jacket_mask, ja, 0).astype(np.uint8)
    j_alpha_img = Image.fromarray(j_alpha, "L").filter(ImageFilter.GaussianBlur(radius=0.8))
    jacket_rgba = Image.fromarray(j_arr, "RGBA")
    jacket_rgba.putalpha(j_alpha_img)

    # 2. Build face_base covering 0 .. min(h, collar_start_y + 165):
    # Fill the lower cushion region (where tuxedo was) with real rice-grain texture mirrored from upper rice ball!
    face_h = min(h, collar_start_y + 165)
    f_arr = arr[0:face_h].copy()
    donor_band = arr[max(40, collar_start_y - 145) : collar_start_y - 5].copy()
    dh = donor_band.shape[0]
    for y in range(collar_start_y - 4, face_h):
        dy = (y - (collar_start_y - 4)) % dh
        donor_row = donor_band[dh - 1 - dy]
        # Replace tuxedo pixels inside the silhouette with white rice-grain texture, tapering alpha gently near bottom
        taper = 1.0 - max(0.0, (y - (collar_start_y + 95)) / 72.0)
        row_mask = f_arr[y, :, 3] > 24
        # Sample central rice texture horizontally
        f_arr[y, row_mask, 0:3] = donor_row[row_mask, 0:3]
        f_arr[y, row_mask, 3] = np.clip(f_arr[y, row_mask, 3] * taper, 0, 255).astype(np.uint8)

    face_rgba = Image.fromarray(f_arr, "RGBA")
    return face_rgba, jacket_rgba, collar_start_y


def main() -> None:
    if not SRC_SHEET.exists():
        raise FileNotFoundError(f"Missing {SRC_SHEET} - run build_worker_sprites.py first")

    PARTS_OUT_DIR.mkdir(parents=True, exist_ok=True)
    PACK_JSON_PATH.parent.mkdir(parents=True, exist_ok=True)
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)

    sheet_rgba = chroma_key_rgba(Image.open(SRC_SHEET))
    comps = find_components(sheet_rgba)
    if len(comps) < 9:
        raise RuntimeError(f"Expected 9 components on parts_chroma_sheet, got {len(comps)}")

    # Classify components deterministically by normalized center coordinates
    torso_comp = comps[0]  # Largest center piece
    others = comps[1:9]

    hat_comp = min(others, key=lambda c: (c["cx"] - 0.20) ** 2 + (c["cy"] - 0.20) ** 2)
    bowtie_comp = min(others, key=lambda c: (c["cx"] - 0.81) ** 2 + (c["cy"] - 0.21) ** 2)
    arm_r_comp = min(others, key=lambda c: (c["cx"] - 0.17) ** 2 + (c["cy"] - 0.52) ** 2)
    arm_l_comp = min(others, key=lambda c: (c["cx"] - 0.83) ** 2 + (c["cy"] - 0.50) ** 2)
    shoes = sorted([c for c in others if c["cx"] < 0.40 and c["cy"] > 0.72], key=lambda c: c["cx"])
    props_br = sorted([c for c in others if c["cx"] > 0.65 and c["cy"] > 0.68], key=lambda c: c["cx"])

    shoe_r_comp, shoe_l_comp = shoes[0], shoes[1]
    golden_onigiri_comp, matsuri_fan_comp = props_br[0], props_br[1]

    # Scale torso cleanly onto 864x1152 stage canvas with generous side margins so arms never clip!
    scale = 0.90
    tw = int(round(torso_comp["img"].width * scale))
    th = int(round(torso_comp["img"].height * scale))
    torso_scaled = torso_comp["img"].resize((tw, th), Image.Resampling.LANCZOS)
    torso_x = (CANVAS_W - tw) // 2 - 12
    torso_y = 300

    # Detect exact shirt neckline Y on the unified un-split 3D rice-ball + tuxedo body (ZERO horizontal seam!)
    t_arr = np.array(torso_scaled, dtype=np.uint8)
    tr, tg, tb, ta = (
        t_arr[:, :, 0].astype(np.int16),
        t_arr[:, :, 1].astype(np.int16),
        t_arr[:, :, 2].astype(np.int16),
        t_arr[:, :, 3],
    )
    collar_rel_y = int(th * 0.51)
    for y in range(int(th * 0.42), int(th * 0.68)):
        dark_cnt = ((ta[y] > 40) & (tr[y] < 95) & (tg[y] < 95) & (tb[y] < 95)).sum()
        if dark_cnt > tw * 0.14:
            collar_rel_y = y
            break
    # Find where the white shirt V starts along the center column below collar_rel_y
    mid_x = tw // 2
    shirt_v_rel_y = collar_rel_y + 28
    for y in range(collar_rel_y, min(th, collar_rel_y + 95)):
        if ta[y, mid_x] > 180 and tr[y, mid_x] > 200 and tg[y, mid_x] > 200 and tb[y, mid_x] > 200:
            shirt_v_rel_y = y
            break
    collar_y = torso_y + collar_rel_y
    bowtie_center_y = torso_y + shirt_v_rel_y - 2

    def scale_img(im: Image.Image, factor: float = scale) -> Image.Image:
        return im.resize(
            (max(1, int(round(im.width * factor))), max(1, int(round(im.height * factor)))),
            Image.Resampling.LANCZOS,
        )

    shoe_r_img = scale_img(shoe_r_comp["img"], 0.90)
    shoe_l_img = scale_img(shoe_l_comp["img"], 0.90)
    arm_r_img = scale_img(arm_r_comp["img"], 0.88)
    arm_l_img = scale_img(arm_l_comp["img"], 0.86)
    bowtie_img = scale_img(bowtie_comp["img"], 0.78)
    hat_img = scale_img(hat_comp["img"], 0.88)
    gold_onigiri_img = scale_img(golden_onigiri_comp["img"], 0.84)
    fan_img = scale_img(matsuri_fan_comp["img"], 0.84)
    sweat_img = scale_img(make_sweat_prop(), 0.86)

    # Clean old parts dir before writing
    for old_png in PARTS_OUT_DIR.glob("*.png"):
        old_png.unlink()

    # Facial coordinates aligned harmoniously on the unified white rice-ball face
    center_x = torso_x + tw // 2
    eye_r_cx, eye_l_cx = center_x - 58, center_x + 58
    eye_cy = torso_y + int(collar_rel_y * 0.62)
    mouth_cx, mouth_cy = center_x, eye_cy + 48

    parts_manifest = []
    composite_layers = []

    def add_part(*args, **kwargs):
        entry, padded, pos = save_padded_part(*args, **kwargs)
        parts_manifest.append(entry)
        pid = entry["id"]
        is_hidden_expr = pid in (
            "eye_R_closed",
            "eye_L_closed",
            "eye_R_starry",
            "eye_L_starry",
            "mouth_pout",
            "mouth_cavity",
            "mouth_tongue",
            "mouth_teeth",
        )
        if entry["visible"] and entry["opacity"] > 0.05 and not is_hidden_expr:
            composite_layers.append((entry["zIndex"], padded, pos))
        return entry

    # 0-1: Shoes
    torso_bot_y = torso_y + th
    add_part(shoe_r_img, "shoe_R", "Right Dress Shoe", "右黑皮鞋", "body", 0, center_x - 76 - shoe_r_img.width // 2, torso_bot_y - 20, (center_x - 76, torso_bot_y - 8), 4, 4)
    add_part(shoe_l_img, "shoe_L", "Left Dress Shoe", "左黑皮鞋", "body", 1, center_x + 76 - shoe_l_img.width // 2, torso_bot_y - 20, (center_x + 76, torso_bot_y - 8), 4, 4)

    # 2: Left waving arm (aligned flush with tuxedo shoulder trim and well inside 864px right border!)
    arm_l_x = torso_x + tw - 48
    arm_l_y = collar_y - 38
    add_part(arm_l_img, "arm_L", "Left Waving Gloved Arm", "左手揮手白手套", "body", 2, arm_l_x, arm_l_y, (arm_l_x + 24, arm_l_y + int(arm_l_img.height * 0.72)), 8, 10)

    # 3: Unified 3D Rice-Ball & Nori Tuxedo Body (100% seam-free continuous 3D surface!)
    add_part(torso_scaled, "face_base", "3D Rice-Ball & Nori Tuxedo Body", "立體飯糰與海苔禮服主體", "head", 3, torso_x, torso_y, (center_x, collar_y + 24), 14, 18)

    # 4: Gold Bow Tie seated cleanly at the top V-neckline of the white shirt
    add_part(bowtie_img, "collar_bowtie", "Gold Bow Tie", "金色領結", "body", 4, center_x - bowtie_img.width // 2, bowtie_center_y - bowtie_img.height // 2, (center_x, bowtie_center_y), 6, 6)

    # 5: Right Microphone Arm (held proudly at right tuxedo shoulder, well inside 0px left border!)
    arm_r_x = max(8, torso_x - arm_r_img.width + 92)
    arm_r_y = collar_y - 54
    add_part(arm_r_img, "arm_R", "Right Microphone Arm", "右手持麥克風", "body", 5, arm_r_x, arm_r_y, (arm_r_x + arm_r_img.width - 34, arm_r_y + int(arm_r_img.height * 0.74)), 8, 10)

    # 6-7: Rosy Blush
    blush_img = scale_img(make_blush(), 0.82)
    add_part(blush_img, "blush_R", "Right Cheek Blush", "右臉紅暈", "face", 6, eye_r_cx - 48 - blush_img.width // 2, eye_cy + 36 - blush_img.height // 2, (eye_r_cx - 48, eye_cy + 36), 4, 4, opacity=0.82)
    add_part(blush_img, "blush_L", "Left Cheek Blush", "左臉紅暈", "face", 7, eye_l_cx + 48 - blush_img.width // 2, eye_cy + 36 - blush_img.height // 2, (eye_l_cx + 48, eye_cy + 36), 4, 4, opacity=0.82)

    # 8-19: Eyes + Hardware Stencil Irises, Highlights, Starry & Closed Wink Arcs
    sclera_img = scale_img(make_eye_sclera(), 0.80)
    iris_img = scale_img(make_eye_iris(), 0.80)
    hl_main = make_highlight(19, 255)
    hl_sub = make_highlight(10, 235)
    starry_img = make_starry(34)
    closed_r = scale_img(make_closed_eye_arc(is_left=False), 0.80)
    closed_l = scale_img(make_closed_eye_arc(is_left=True), 0.80)

    add_part(sclera_img, "eye_R_sclera", "Right Eye Sclera", "右眼底框", "face", 9, eye_r_cx - sclera_img.width // 2, eye_cy - sclera_img.height // 2, (eye_r_cx, eye_cy), 8, 4)
    add_part(sclera_img, "eye_L_sclera", "Left Eye Sclera", "左眼底框", "face", 10, eye_l_cx - sclera_img.width // 2, eye_cy - sclera_img.height // 2, (eye_l_cx, eye_cy), 8, 4)

    add_part(iris_img, "eye_R_iris", "Right Glossy Iris", "右眼瞳", "face", 11, eye_r_cx - iris_img.width // 2, eye_cy - iris_img.height // 2 + 2, (eye_r_cx, eye_cy), 6, 6, clip_by="eye_R_sclera")
    add_part(iris_img, "eye_L_iris", "Left Glossy Iris", "左眼瞳", "face", 12, eye_l_cx - iris_img.width // 2, eye_cy - iris_img.height // 2 + 2, (eye_l_cx, eye_cy), 6, 6, clip_by="eye_L_sclera")

    add_part(hl_main, "eye_R_highlight_main", "Right Main Catchlight", "右眼主高光", "face", 13, eye_r_cx - 17, eye_cy - 20, (eye_r_cx - 8, eye_cy - 11), 4, 4, clip_by="eye_R_sclera")
    add_part(hl_main, "eye_L_highlight_main", "Left Main Catchlight", "左眼主高光", "face", 14, eye_l_cx - 17, eye_cy - 20, (eye_l_cx - 8, eye_cy - 11), 4, 4, clip_by="eye_L_sclera")

    add_part(hl_sub, "eye_R_highlight_sub", "Right Sub Catchlight", "右眼副高光", "face", 15, eye_r_cx + 8, eye_cy + 10, (eye_r_cx + 13, eye_cy + 15), 4, 4, clip_by="eye_R_sclera")
    add_part(hl_sub, "eye_L_highlight_sub", "Left Sub Catchlight", "左眼副高光", "face", 16, eye_l_cx + 8, eye_cy + 10, (eye_l_cx + 13, eye_cy + 15), 4, 4, clip_by="eye_L_sclera")

    add_part(starry_img, "eye_R_starry", "Right Starry Sparkle", "右眼星芒", "face", 17, eye_r_cx - starry_img.width // 2, eye_cy - starry_img.height // 2, (eye_r_cx, eye_cy), 4, 4, opacity=0.0, clip_by="eye_R_sclera")
    add_part(starry_img, "eye_L_starry", "Left Starry Sparkle", "左眼星芒", "face", 18, eye_l_cx - starry_img.width // 2, eye_cy - starry_img.height // 2, (eye_l_cx, eye_cy), 4, 4, opacity=0.0, clip_by="eye_L_sclera")

    add_part(closed_r, "eye_R_closed", "Right Happy Closed Eye", "右閉眼笑線", "face", 19, eye_r_cx - closed_r.width // 2, eye_cy - closed_r.height // 2, (eye_r_cx, eye_cy), 8, 4, opacity=0.0)
    add_part(closed_l, "eye_L_closed", "Left Happy Closed Eye", "左閉眼笑線", "face", 20, eye_l_cx - closed_l.width // 2, eye_cy - closed_l.height // 2, (eye_l_cx, eye_cy), 8, 4, opacity=0.0)

    # 21-25: 5-Layer Stencil AIUEO Mouth
    cavity_img = scale_img(make_mouth_cavity(), 0.78)
    tongue_img = scale_img(make_mouth_tongue(), 0.78)
    teeth_img = scale_img(make_mouth_teeth(), 0.78)
    pout_img = scale_img(make_mouth_pout(), 0.78)
    mclosed_img = scale_img(make_mouth_closed(), 0.82)

    add_part(cavity_img, "mouth_cavity", "Mouth Cavity", "口腔內壁", "face", 21, mouth_cx - cavity_img.width // 2, mouth_cy - cavity_img.height // 2 + 4, (mouth_cx, mouth_cy), 8, 6)
    add_part(tongue_img, "mouth_tongue", "Mouth Tongue", "粉紅小舌頭", "face", 22, mouth_cx - tongue_img.width // 2, mouth_cy - 1, (mouth_cx, mouth_cy + 13), 6, 4, clip_by="mouth_cavity")
    add_part(teeth_img, "mouth_teeth", "Upper Teeth", "上排牙齒", "face", 23, mouth_cx - teeth_img.width // 2, mouth_cy - cavity_img.height // 2 + 9, (mouth_cx, mouth_cy - 13), 6, 2, clip_by="mouth_cavity")
    add_part(pout_img, "mouth_pout", "O-Vowel / Surprised Mouth", "圓唇嘟嘴", "face", 24, mouth_cx - pout_img.width // 2, mouth_cy - pout_img.height // 2 + 3, (mouth_cx, mouth_cy), 8, 6)
    add_part(mclosed_img, "mouth_closed", "Closed Happy Smile", "閉嘴微笑線", "face", 25, mouth_cx - mclosed_img.width // 2, mouth_cy - mclosed_img.height // 2, (mouth_cx, mouth_cy), 8, 4)

    # 26-27: Eyebrows
    brow_r = scale_img(make_brow(is_left=False), 0.80)
    brow_l = scale_img(make_brow(is_left=True), 0.80)
    add_part(brow_r, "brow_R", "Right Eyebrow", "右眉", "face", 26, eye_r_cx - brow_r.width // 2, eye_cy - 56, (eye_r_cx, eye_cy - 44), 8, 2)
    add_part(brow_l, "brow_L", "Left Eyebrow", "左眉", "face", 27, eye_l_cx - brow_l.width // 2, eye_cy - 56, (eye_l_cx, eye_cy - 44), 8, 2)

    # 28: Tilted Black Bowler/Top Hat with Gold Band & Onigiri Badge
    hat_x = center_x + 48 - hat_img.width // 2
    hat_y = torso_y - int(hat_img.height * 0.56)
    add_part(hat_img, "headdress_top_hat", "Onigiri Badge Top Hat", "飯糰徽章黑金禮帽", "accessory", 28, hat_x, hat_y, (center_x + 36, torso_y + 14), 8, 8)

    # 29-31: Three Annual Dinner Toggleable Stage Props (kept well within 864px width!)
    add_part(gold_onigiri_img, "prop_golden_onigiri", "Golden Foil Onigiri", "金箔好運飯糰", "accessory", 29, min(CANVAS_W - gold_onigiri_img.width - 14, arm_l_x + 40), collar_y - 68, (arm_l_x + 90, collar_y), 6, 6, visible=False)
    add_part(fan_img, "prop_matsuri_fan", "Matsuri Cheer Fan", "祭典應援扇", "accessory", 30, min(CANVAS_W - fan_img.width - 14, arm_l_x + 38), collar_y - 110, (arm_l_x + 88, collar_y - 10), 6, 6, visible=False)
    add_part(sweat_img, "prop_void_sweat", "Redraw Sweat Drop", "補抽汗滴", "accessory", 31, center_x + 128, torso_y + 38, (center_x + 150, torso_y + 62), 4, 4, visible=False)

    rig_manifest = {
        "schema": 2,
        "modelName": "hyakunousha-onigiri-mc-3d",
        "version": "1.1.0",
        "canvasWidth": CANVAS_W,
        "canvasHeight": CANVAS_H,
        "headPivot": [float(center_x), float(collar_y + 12)],
        "neckPivot": [float(center_x), float(collar_y + 40)],
        "eyeLCenter": [float(eye_l_cx), float(eye_cy)],
        "eyeRCenter": [float(eye_r_cx), float(eye_cy)],
        "mouthCenter": [float(mouth_cx), float(mouth_cy)],
        "bust": False,
        "parts": parts_manifest,
    }
    (PACK_PUBLIC_DIR / "rig.json").write_text(json.dumps(rig_manifest, ensure_ascii=False, indent=2), encoding="utf-8")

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
            "bangsShadow": {
                "alpha": 0.0,
                "offsetY": 0.0,
            }
        },
        "props": [
            {
                "id": "prop_golden_onigiri",
                "icon": "🍙",
                "attach": "hand_L",
                "label": {
                    "zh-CN": "金箔好运饭团",
                    "zh-TW": "金箔好運飯糰",
                    "en": "Golden Onigiri",
                    "ja": "金箔おむすび",
                },
                "keywords": "金饭团 开奖 好运 golden onigiri prize",
            },
            {
                "id": "prop_matsuri_fan",
                "icon": "🪭",
                "attach": "hand_L",
                "label": {
                    "zh-CN": "祭典应援扇",
                    "zh-TW": "祭典應援扇",
                    "en": "Matsuri Fan",
                    "ja": "祭りうちわ",
                },
                "keywords": "应援 扇子 祭典 蓄力 matsuri fan cheer",
            },
            {
                "id": "prop_void_sweat",
                "icon": "💧",
                "attach": "head_float",
                "label": {
                    "zh-CN": "补抽汗滴",
                    "zh-TW": "補抽汗滴",
                    "en": "Redraw Sweat",
                    "ja": "再抽選あせ",
                },
                "keywords": "汗滴 补抽 缺席 sweat redraw void",
            },
        ],
        "license": "Proprietary - Hyakunousha Annual Dinner Original Asset",
        "i18n": {
            "zh-CN": {
                "name": "饭团司仪 AI MC",
                "studioTitle": "百农社 AI MC Studio",
                "tagline": "华御结年会 3D 饭团吉祥物主持 · 32 层零颈部撕裂绑定",
                "featureHint": "硬件遮罩眼神与 AIUEO 口型、黑金礼帽弹跳与三件年会道具",
                "keywords": "饭团 华御结 百农社 司仪 onigiri mc host",
            },
            "zh-TW": {
                "name": "飯糰司儀 AI MC",
                "studioTitle": "百農社 AI MC Studio",
                "tagline": "華御結年會 3D 飯糰吉祥物主持 · 32 層零頸部撕裂綁定",
                "featureHint": "硬體遮罩眼神與 AIUEO 口型、黑金禮帽彈跳與三件年會道具",
                "keywords": "飯糰 華御結 百農社 司儀 onigiri mc host",
            },
            "en": {
                "name": "Onigiri AI MC",
                "studioTitle": "Hyakunousha AI MC Studio",
                "tagline": "3D Rice-Ball Gala Host Mascot · 32-Part Rig",
                "featureHint": "Stencil eyes & AIUEO lip-sync, bouncy bowler hat & 3 gala props",
                "keywords": "onigiri riceball mc host hyakunousha hana-musubi",
            },
            "ja": {
                "name": "おむすび司会 AI MC",
                "studioTitle": "百農社 AI MC Studio",
                "tagline": "華御結 忘年会・新年会 3Dおむすび司会マスコット",
                "featureHint": "ステンシル瞳＆AIUEOリップシンク・シルクハット物理＆小道具3種",
                "keywords": "おむすび おにぎり 司会 百農社 華御結 onigiri mc",
            },
        },
    }
    PACK_JSON_PATH.write_text(json.dumps(pack_json, ensure_ascii=False, indent=2), encoding="utf-8")

    # Render composite avatar.png + dual-background QA preview (#12151C dark & #F3EAD7 stage cream)
    comp = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    for _, img_layer, pos in sorted(composite_layers, key=lambda x: x[0]):
        comp.alpha_composite(img_layer, dest=pos)
    # Also draw closed smile on static avatar preview
    comp.save(PACK_PUBLIC_DIR / "avatar.png", "PNG")

    qa = Image.new("RGB", (CANVAS_W * 2, CANVAS_H), (18, 21, 28))
    dark_bg = Image.new("RGBA", (CANVAS_W, CANVAS_H), (18, 21, 28, 255))
    dark_bg.alpha_composite(comp)
    cream_bg = Image.new("RGBA", (CANVAS_W, CANVAS_H), (243, 234, 215, 255))
    cream_bg.alpha_composite(comp)
    qa.paste(dark_bg.convert("RGB"), (0, 0))
    qa.paste(cream_bg.convert("RGB"), (CANVAS_W, 0))
    qa.resize((864, 576), Image.Resampling.LANCZOS).save(SCRATCH_DIR / "onigiri_mc_composite_check.png", "PNG")
    print(f"[build_onigiri_mc_rig] Successfully generated {len(parts_manifest)} parts into {PACK_PUBLIC_DIR}")


if __name__ == "__main__":
    main()
