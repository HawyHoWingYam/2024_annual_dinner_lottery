"""Synthetic worker sprite tests and read-only rig compatibility checks."""

import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import numpy as np
from PIL import Image, ImageDraw

if __package__:
    from . import build_worker_sprites as sprites
else:
    import build_worker_sprites as sprites


class SpriteHardeningTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.out = self.root / "output"
        self.art = self.root / "art"
        self.art.mkdir()
        self.enterContext(patch.multiple(
            sprites, ART_DIR=self.art, OUT_WORKER_DIR=self.out,
            SHEETS_DIR=self.root / "sheets", SRC_WORKERS_DIR=self.root / "workers",
            SRC_MC_DIR=self.root / "mc",
        ))

    def assert_no_temps(self):
        self.assertEqual(list(self.root.rglob("*.tmp")), [])

    def test_resize_lanczos_hv_determinism_on_tall_sprite(self):
        pixels = np.random.default_rng(42).integers(256, size=(311, 137, 4), dtype=np.uint8)
        sprite = Image.fromarray(pixels)
        lanczos = Image.Resampling.LANCZOS
        horizontal = sprite.convert("RGBa").resize((188, 311), lanczos)
        expected = horizontal.resize((188, 426), lanczos).convert("RGBA")
        actual = sprites.resize_lanczos(sprite, (188, 426))
        np.testing.assert_array_equal(np.asarray(actual), np.asarray(expected))
        copy = sprites.resize_lanczos(sprite, sprite.size)
        self.assertIsNot(copy, sprite)
        self.assertEqual(copy.tobytes(), sprite.tobytes())
        rgb = sprite.convert("RGB")
        expected_rgb = rgb.resize((100, 311), lanczos).resize((100, 200), lanczos)
        self.assertEqual(sprites.resize_lanczos(rgb, (100, 200)), expected_rgb)

    def test_chroma_key_preserves_interior_white_and_clears_green_screen_and_holes(self):
        img = Image.new("RGB", (64, 80), "#00ff00")
        draw = ImageDraw.Draw(img)
        draw.rectangle((10, 10, 53, 69), fill="white", outline="#202020", width=3)
        draw.rectangle((16, 25, 25, 49), fill="#00ff00", outline="black", width=2)
        draw.line((10, 20, 10, 50), fill=(80, 104, 80))
        result = sprites.chroma_key_rgba(img)
        self.assertEqual(result.getpixel((0, 0))[3], 0)
        self.assertEqual(result.getpixel((20, 35))[3], 0)
        self.assertEqual(result.getpixel((36, 35)), (255, 255, 255, 255))
        r, g, b, alpha = result.getpixel((10, 35))
        self.assertLess(g - max(r, b), 24)
        self.assertTrue(0 < alpha < 255)
        for size in ((0, 1), (1, 0)):
            with self.assertRaises(ValueError):
                sprites.chroma_key_rgba(Image.new("RGB", size))

    def test_extract_grid_frames_atomic_webp_output_and_failure_cleanup(self):
        src = self.root / "grid.png"
        grid = Image.new("RGB", (96, 128), "#00ff00")
        draw = ImageDraw.Draw(grid)
        for x in (0, 48):
            for y in (0, 64):
                draw.rectangle((x + 12, y + 8, x + 35, y + 55), fill="white")
        grid.save(src)
        self.assertEqual(sprites.extract_grid_frames(src, 2, 2, "test-walk"), 4)
        paths = [self.out / f"test-walk-{i:02d}.webp" for i in range(1, 5)]
        self.assertCountEqual(self.out.iterdir(), paths)
        for path in paths:
            with Image.open(path) as frame:
                self.assertEqual(frame.format, "WEBP")
                self.assertEqual(frame.size, (384, 512))
                self.assertEqual(frame.mode, "RGBA")
                bounds = frame.getchannel("A").getbbox()
                self.assertIsNotNone(bounds)
                self.assertEqual(bounds[3], sprites.FOOT_BASELINE_Y)
        self.assert_no_temps()

        def interrupted_save(image, stream, fmt, **kwargs):
            stream.write(b"partial")
            raise OSError("interrupted")

        original = paths[0].read_bytes()
        with patch.object(Image.Image, "save", interrupted_save), self.assertRaisesRegex(
            OSError, "interrupted"
        ):
            sprites.extract_grid_frames(src, 2, 2, "test-walk")
        self.assertEqual(paths[0].read_bytes(), original)
        self.assert_no_temps()
        Image.new("RGB", grid.size, "#00ff00").save(src)
        with self.assertRaises(RuntimeError):
            sprites.extract_grid_frames(src, 2, 2, "empty")
        Image.new("RGB", (1, 1)).save(src)
        with self.assertRaises(ValueError):
            sprites.extract_grid_frames(src, 2, 2, "tiny")

    def test_path_guards_reject_unc_symlinks_junctions_and_bad_prefixes(self):
        src = self.art / "walk_new.png"
        old = self.art / "walk_old.png"
        for path, timestamp in ((src, 1700000100), (old, 1700000000)):
            path.touch()
            os.utime(path, (timestamp, timestamp))
        (self.art / "walk_dir.png").mkdir()
        self.assertEqual(sprites.latest_artifact("walk"), src)
        for missing in (None, self.root / "absent"):
            with patch.object(sprites, "ART_DIR", missing), self.assertRaises(FileNotFoundError):
                sprites.latest_artifact("walk")
        for prefix in ("../evil", "", "a/b", "a" * 65, None):
            with self.subTest(prefix=prefix):
                with self.assertRaises(ValueError):
                    sprites.latest_artifact(prefix)
                with self.assertRaises(ValueError):
                    sprites.extract_grid_frames(src, 1, 1, prefix)
        for bad in (0, -1, True, 2.0):
            for cols, rows in ((bad, 1), (1, bad)):
                with self.assertRaises(ValueError):
                    sprites.extract_grid_frames(src, cols, rows, "walk")

        for unc in (Path(r"\\server\share\x.png"), Path("//server/share/x.png")):
            with self.assertRaises(ValueError):
                sprites.ensure_local_path(unc)
            with self.assertRaises(ValueError):
                sprites.extract_grid_frames(unc, 1, 1, "walk")
            with patch.object(sprites, "ART_DIR", unc), self.assertRaises(ValueError):
                sprites.latest_artifact("walk")
            with patch.object(Path, "resolve", return_value=unc), self.assertRaises(ValueError):
                sprites.ensure_local_path(src)
        for outside in (self.out, self.art / ".." / "output"):
            with self.assertRaises(ValueError):
                sprites.ensure_local_path(outside, root=self.art)
        for method in ("is_symlink", "is_junction"):
            with patch.object(Path, method, lambda p: p == self.art, create=True):
                with self.assertRaises(ValueError):
                    sprites.latest_artifact("walk")
                with self.assertRaises(ValueError):
                    sprites.ensure_local_path(src, root=self.root)
                with self.assertRaises(ValueError):
                    sprites.ensure_local_path(src, root=self.art)
            with patch.object(Path, method, lambda p: p == src, create=True):
                with self.assertRaises(ValueError):
                    sprites.ensure_local_path(src)
                with self.assertRaises(ValueError):
                    sprites.latest_artifact("walk")
                with self.assertRaises(ValueError):
                    sprites.extract_grid_frames(src, 1, 1, "walk")
            with patch.object(Path, method, lambda p: p == self.out, create=True):
                with self.assertRaises(ValueError):
                    sprites.extract_grid_frames(src, 1, 1, "walk")
                with self.assertRaises(ValueError):
                    sprites.save_image_atomic(Image.new("RGB", (1, 1)), self.out / "x.png", "PNG")
                self.assertFalse(self.out.exists())

    def test_stage_raw_sources_uses_atomic_png_writes_and_respects_existing(self):
        expected = [sprites.SHEETS_DIR / f"{name}_sheet.png"
                    for name in ("onigiri_mc", "staff_female", "staff_male")]
        expected.append(sprites.SRC_MC_DIR / "parts_chroma_sheet.png")
        expected.extend(sprites.SRC_WORKERS_DIR / f"{person}_{action}_grid.png"
                        for person in ("female", "male") for action in ("walk", "put", "wave"))
        for i, dest in enumerate(expected):
            Image.new("RGBA", (3, 4), (i, 20, 30, 255)).save(self.art / f"{dest.stem}_1.png")
        with patch.object(os, "replace", side_effect=OSError("publish failed")):
            with self.assertRaisesRegex(OSError, "publish failed"):
                sprites.stage_raw_sources()
        self.assertFalse(expected[0].exists())
        self.assert_no_temps()
        sprites.stage_raw_sources()
        for i, dest in enumerate(expected):
            with Image.open(dest) as staged:
                self.assertEqual((staged.format, staged.mode), ("PNG", "RGB"))
                self.assertEqual(staged.getpixel((0, 0)), (i, 20, 30))
        before = [(p.read_bytes(), p.stat().st_mtime_ns) for p in expected]
        with patch.object(sprites, "ART_DIR", None):
            sprites.stage_raw_sources()
        self.assertEqual(before, [(p.read_bytes(), p.stat().st_mtime_ns) for p in expected])
        self.assert_no_temps()

    def test_utf8_stdio_and_read_only_rig_manifest_invariants(self):
        for error in (AttributeError, OSError, ValueError):
            failing = Mock()
            failing.reconfigure.side_effect = error
            working = Mock()
            with patch.multiple(sys, stdout=failing, stderr=working):
                sprites.configure_utf8_streams()
            working.reconfigure.assert_called_once_with(encoding="utf-8", errors="backslashreplace")
        with patch.multiple(sys, stdout=io.StringIO(), stderr=io.StringIO()):
            sprites.configure_utf8_streams()

        scripts = Path(__file__).resolve().parent
        v2 = json.loads((scripts / "onigiri_mc_manifest.json").read_text(encoding="utf-8"))
        v21 = json.loads((scripts / "onigiri_mc_v21_manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(v2.get("profile", "v2"), "v2")
        self.assertEqual(v21["profile"], "v2.1")
        self.assertEqual(v21["productDigestMode"], "rgba-sha256-v1")
        self.assertEqual(len(v2["sources"]), 35)
        self.assertEqual(v2["sources"], v21["sources"])
        self.assertEqual(len(v2["products"]), 68)
        self.assertEqual(v2["products"].keys(), v21["products"].keys())
        self.assertEqual(len(v21["geometry"]["pivots"]), 65)
        self.assertNotEqual(v2["products"]["rig.json"], v21["products"]["rig.json"])
        self.assertEqual(v2["products"]["pack.json"], v21["products"]["pack.json"])

        result = subprocess.run(
            [sys.executable, "-B", str(scripts / "build_onigiri_mc_rig.py"), "--help"],
            env=dict(os.environ, PYTHONIOENCODING="cp1252", PYTHONUTF8="0"),
            stdin=subprocess.DEVNULL, capture_output=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(b"--help", result.stdout)

    def test_v22_read_only_manifest_and_cli_hardening(self):
        scripts = Path(__file__).resolve().parent
        builder = scripts / "build_onigiri_mc_rig.py"
        manifests = [scripts / f"onigiri_mc{suffix}_manifest.json" for suffix in ("", "_v21", "_v22")]
        before = {p: p.read_bytes() for p in [builder, *manifests]}
        for path, raw in before.items():
            with self.subTest(file=path.name):
                self.assertNotRegex(raw.decode("utf-8"), r"(?i)[a-z]:[\\/]|[\\/](?:users|home)[\\/]|%username%")
        docs = [json.loads(before[path]) for path in manifests]
        for profile, doc in zip(("v2", "v2.1", "v2.2"), docs):
            self.assertEqual(doc.get("profile", "v2"), profile)
            self.assertEqual(len(doc["sources"]), 35)
            self.assertEqual(doc["sources"], docs[0]["sources"])
            self.assertEqual(len(doc["products"]), 68)
            self.assertEqual(doc["products"].keys(), docs[0]["products"].keys())
            self.assertEqual(doc["products"]["pack.json"], docs[0]["products"]["pack.json"])
            pivots = doc["geometry"]["pivots"]
            self.assertEqual(len(pivots), 65)
            self.assertEqual(sum(pid.startswith("prop_") for pid in pivots), 15)
            self.assertNotIn("mouth_alt_yawn", pivots)
            self.assertEqual(len(doc["geometry"]["anchors"]), 5)
        self.assertEqual(len({doc["products"]["rig.json"] for doc in docs}), 3)
        v22 = docs[-1]
        self.assertEqual(v22["geometry"], docs[1]["geometry"])
        arms = v22["armOverrides"]
        self.assertEqual(len(arms), 14)
        self.assertEqual(set(v22["gripAnchors"]), {"arm_L", "arm_L_cheer", "arm_R_cheer", "arm_R_wave"})
        boxes = {pid: meta["bounds"] for pid, meta in arms.items()}
        for pid, meta in arms.items():
            self.assertEqual(meta["file"], f"{pid}.png")
            self.assertEqual(meta["rgbaSha256"], v22["products"][f"parts/{pid}.png"])
            self.assertEqual(meta.get("gripAnchor"), v22["gripAnchors"].get(pid))
        for pid, (x, y) in v22["gripAnchors"].items():
            b = boxes[pid]
            self.assertTrue(b["x"] < x < b["x"] + b["w"] and b["y"] < y < b["y"] + b["h"])
        self.assertLess(max(boxes[f"arm_{side}_idle"]["h"] for side in "LR"), 220)
        self.assertLessEqual(abs(boxes["arm_L_cheer"]["h"] - boxes["arm_R_cheer"]["h"]), 2)
        for pose in ("wave", "thumbsup", "cheer", "idle"):
            right = boxes[f"arm_R_{pose}"]
            left = boxes["arm_L" if pose == "wave" else f"arm_L_{pose}"]
            self.assertLessEqual(right["x"] + right["w"], left["x"])

        def cli(*args):
            return subprocess.run([sys.executable, "-B", str(builder), *args],
                                  env=dict(os.environ, PYTHONIOENCODING="cp1252", PYTHONUTF8="0"),
                                  stdin=subprocess.DEVNULL, capture_output=True, timeout=30)

        result = cli("--help")
        self.assertEqual(result.returncode, 0, result.stderr)
        for flag in (b"--verify", b"--arm-overrides-dir", b"v2.2"):
            self.assertIn(flag, result.stdout)
        missing = self.root / "未建立"
        for profile in ("v2", "v2.1", "v2.2"):
            result = cli("--profile", profile, "--verify", str(missing))
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn(b"Verification failed", result.stderr)
            self.assertNotIn(b"Traceback", result.stderr)
            self.assertNotIn(str(self.root).encode("utf-8"), result.stderr)
            self.assertFalse(result.stdout)
        self.assertFalse(missing.exists())
        self.assertEqual(before, {p: p.read_bytes() for p in before})


if __name__ == "__main__":
    unittest.main()
