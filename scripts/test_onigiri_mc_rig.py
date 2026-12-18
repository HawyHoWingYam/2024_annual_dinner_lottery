"""Run from the repository root with python -B scripts/test_onigiri_mc_rig.py."""
import errno
import io
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np
from PIL import Image

if __package__:
    from . import build_onigiri_mc_rig as rig
else:
    import build_onigiri_mc_rig as rig


def _source_archive():
    local = rig.REPO_ROOT / "aimc"
    if local.exists():
        return local
    mounted = os.environ.get("ONIGIRI_RIG_SOURCE_DIR")
    return Path(mounted) if mounted and Path(mounted).exists() else None


def _synthetic_pack(root):
    folder = root / rig.PACK_REL
    (folder / "parts").mkdir(parents=True)
    descriptor = root / rig.DESCRIPTOR_REL
    descriptor.parent.mkdir(parents=True)
    parts = [{"id": f"p{i}", "bounds": {"w": 8, "h": 6}} for i in range(65)]
    data = {"schema": 2, "canvasWidth": 64, "canvasHeight": 64, "parts": parts}
    pack = {"id": "onigiri_mc", "props": [{"id": p["id"]} for p in parts[:15]]}
    (folder / "rig.json").write_text(json.dumps(data), encoding="utf-8")
    descriptor.write_text(json.dumps(pack), encoding="utf-8")
    for part in parts:
        Image.new("RGBA", (8, 6), "white").save(folder / "parts" / f"{part['id']}.png")
    Image.new("RGBA", (64, 64), "white").save(folder / "avatar.png", compress_level=9)
    return folder


def _change_pixel(path, delta):
    with Image.open(path) as image:
        edited = image.copy()
    red, green, blue, alpha = edited.getpixel((0, 0))
    edited.putpixel((0, 0), (red ^ delta, green, blue, alpha))
    edited.save(path)



PAIRS = (("eye_R_sclera", "eye_L_sclera"), ("brow_R", "brow_L"), ("shoe_R", "shoe_L"),
         ("blush_R", "blush_L"), ("arm_R_cheer", "arm_L_cheer"), ("arm_R_idle", "arm_L_idle"))
V21_RIG_SHA = "51a0c41a1ea16c144dd1430171c50d9324091395c9c57f91308bed1cf9f70d69"


def _full_rig():
    names = [name for pair in PAIRS for name in pair] + ["mouth_cavity", "arm_L"]
    names += [f"p{i}" for i in range(65 - len(names))]
    parts = {}
    for i, name in enumerate(names):
        x = 100 if i % 2 == 0 else 500
        y = 20 * (i % 50)
        part = dict(id=name, bounds=dict(x=x, y=y, w=10, h=10), pivot=[x, y],
                    meshCols=2, meshRows=2, opacity=1)
        if name in ("arm_L", "arm_L_cheer", "arm_R_cheer"):
            part["gripAnchor"] = [x + 5, y + 5]
        parts[name] = part
    data = dict(schema=2, version="2.1.0", canvasWidth=864, canvasHeight=1152,
                headPivot=[400, 200], neckPivot=[400, 300], eyeLCenter=[505, 25],
                eyeRCenter=[105, 5], mouthCenter=[105, 245], parts=list(parts.values()),
                variantGroups={"left": dict(partIds=["arm_L"], defaultPartId="arm_L"),
                               "right": dict(partIds=["arm_R_cheer"])})
    pack = dict(id="onigiri_mc", props=[dict(id=f"p{i}", attach="hand_L") for i in range(15)])
    return data, pack, parts


class RehearsalBuild(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="rig-test-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def test_configure_utf8_stdio_guards_both_streams(self):
        for error in (None, OSError, ValueError, AttributeError):
            out, err = mock.Mock(), mock.Mock()
            out.reconfigure.side_effect = err.reconfigure.side_effect = error
            with mock.patch.multiple(sys, stdout=out, stderr=err):
                rig._configure_utf8_stdio()
            for stream in (out, err):
                stream.reconfigure.assert_called_once_with(encoding="utf-8")
        with mock.patch.multiple(sys, stdout=io.StringIO(), stderr=io.StringIO()):
            rig._configure_utf8_stdio()
        with mock.patch.object(rig, "_run_cli", side_effect=KeyboardInterrupt), mock.patch.object(
                rig, "_configure_utf8_stdio"):
            self.assertEqual(rig.main(), 130)

    def test_remote_unc_and_symlink_paths_are_rejected(self):
        source = self.tmp / "source"
        source.mkdir()
        out = self.tmp / "output"
        expected = {f"{i}.png": "" for i in range(35)}

        def rejected(path, message):
            for fn, args in ((rig.validate_destination, (path, source, None)),
                             (rig.validate_destination, (out, path, None)),
                             (rig.validate_destination, (out, source, path)),
                             (rig.input_files, (path, expected)), (rig.read_layer, (path,)),
                             (rig.inspect_png_asset, (path, "asset"))):
                with self.subTest(fn=fn.__name__, path=path), self.assertRaisesRegex(ValueError, message):
                    fn(*args)

        rejected(Path(r"\\server\share\file.png"), "Remote or UNC")
        with mock.patch.object(rig, "_win_drive_type", return_value=4):
            if os.name == "nt":
                rejected(out, "Remote or UNC")
            else:
                self.assertTrue(rig._is_remote_path(rig.pathlib.PureWindowsPath("Z:/out")))
        if os.name == "nt":
            with mock.patch("ctypes.windll.kernel32.GetDriveTypeW", return_value=4):
                rejected(out, "Remote or UNC")

        target = source / "original.png"
        target.write_bytes(b"test")
        leaf = source / "0.png"
        link = self.tmp / "link"

        def check_links():
            rejected(leaf, "Symlink")
            rejected(link / "original.png", "Symlink")
            with self.assertRaisesRegex(ValueError, "Symlink"):
                rig.input_files(source, expected)

        try:
            leaf.symlink_to(target)
            link.symlink_to(source, target_is_directory=True)
        except OSError:
            # Windows may require Developer Mode to create symlinks.
            with mock.patch.object(Path, "is_symlink", lambda p: p in (leaf, link)):
                check_links()
        else:
            check_links()

    def test_atomic_staging_cleans_up_on_base_exception_and_retries_windows_lock(self):
        out = self.tmp / "nested" / "output"
        source = self.tmp / "source"
        manifest = json.loads(rig.SOURCE_PROFILE.read_text(encoding="utf-8"))

        def layers(files, staging, qa, profile_name):
            data, pack, _ = _full_rig()
            for rel, doc in ((rig.PACK_REL / "rig.json", data), (rig.DESCRIPTOR_REL, pack)):
                (staging / rel).parent.mkdir(parents=True)
                rig.write_json(staging / rel, doc)
            return manifest["geometry"]

        with (mock.patch.object(rig, "input_files", return_value={}),
              mock.patch.object(rig, "build_layers", layers),
              mock.patch.object(rig, "product_fingerprints", return_value=manifest["products"]),
              mock.patch.object(rig, "compare")):
            for obj, method in ((rig, "build_layers"), (os, "fsync"), (os, "rename")):
                with self.subTest(method=method), mock.patch.object(obj, method, side_effect=KeyboardInterrupt):
                    with self.assertRaises(KeyboardInterrupt):
                        rig.build(source, out)
                    self.assertEqual(list(out.parent.iterdir()), [])
            rename = os.rename
            locked = PermissionError("locked")
            locked.winerror = 5

            def retry(src, dst):
                if operation.call_count == 1:
                    raise locked
                return rename(src, dst)

            with mock.patch.object(os, "rename", side_effect=retry) as operation:
                rig.build(source, out)
                self.assertEqual(operation.call_count, 2)
            self.assertTrue((out / "verified-rig.json").is_file())
            self.assertEqual(list(out.parent.iterdir()), [out])

    def test_publish_rechecks_destination_after_lock(self):
        staging = self.tmp / "staging"
        staging.mkdir()
        out = self.tmp / "out"

        def competing_publish(src, dst):
            dst.mkdir()
            raise PermissionError(errno.EACCES, "locked")

        with mock.patch.object(os, "rename", side_effect=competing_publish) as rename:
            with self.assertRaisesRegex(ValueError, "occupied"):
                rig._publish_dir_exclusive(staging, out, "occupied")
            rename.assert_called_once_with(staging, out)
        self.assertTrue(staging.is_dir())
        self.assertTrue(out.is_dir())

    def test_finite_numeric_and_geometry_guards(self):
        image = Image.new("RGBA", (8, 6), "white")
        args = dict(parts_dir=self.tmp, part_img=image, part_id="test", name="", name_zh="",
                    group="", z_index=1, dest_x=0, dest_y=0, pivot=(1, 1), mesh_cols=1, mesh_rows=1)

        def rejects(fn, *values, **kwargs):
            with self.subTest(fn=fn.__name__, values=values, kwargs=kwargs), self.assertRaises(ValueError):
                fn(*values, **kwargs)

        invalid = (float("nan"), float("inf"), -float("inf"), True)
        for value in invalid:
            rejects(rig.src_to_dst, value, 0)
            rejects(rig.src_to_dst, 0, value)
            rejects(rig.crop_and_scale_canvas_layer, image, extra_scale=value)
            rejects(rig.crop_and_scale_canvas_layer, image, anchor_src=(value, 0))
            rejects(rig.crop_and_scale_canvas_layer, image, target_src=(0, value))
            rejects(rig.expand_back_shoulder_cap, image, 0, 0, (0, value), True)
            for key in ("pivot", "grip_anchor"):
                rejects(rig.save_padded_part, **dict(args, **{key: (value, 0)}))
        for value in (*invalid, -1, 1.5):
            for key in ("pad", "mesh_cols", "mesh_rows", "opacity"):
                rejects(rig.save_padded_part, **dict(args, **{key: value}))
        for key in ("dest_x", "dest_y"):
            rejects(rig.save_padded_part, **dict(args, **{key: True}))
        rejects(rig.expand_back_shoulder_cap, image, False, 0, (1, 1), True)
        for value in (*invalid, 0, -1, 1.5):
            rejects(rig.resize_lanczos, image, (value, 1))
            rejects(rig.fit_prop_to_max, image, 1, value)
        rejects(rig.fit_prop_to_max, Image.new("RGBA", (0, 1)), 1, 1)
        rejects(rig.crop_and_scale_canvas_layer, image, extra_scale=0)
        for value in (*invalid, -1, 255, 1.0):
            rejects(rig.crop_and_scale_canvas_layer, image, alpha_thresh=value)
        for value in (*invalid, -1, 256, 1.0):
            rejects(rig.compare_png_rgba, self.tmp, self.tmp, "test", max_abs_diff=value)
        with self.assertRaisesRegex(ValueError, "missing expected dark eye core pixels"):
            rig.extract_face06_micro_parts(Image.new("RGBA", (rig.SRC_W, rig.SRC_H), "white"))

    def test_optional_numeric_metadata(self):
        folder = self.tmp / rig.PACK_REL
        (folder / "parts").mkdir(parents=True)
        descriptor = self.tmp / rig.DESCRIPTOR_REL
        descriptor.parent.mkdir(parents=True)
        data, pack, parts = _full_rig()
        for name in parts:
            (folder / "parts" / f"{name}.png").touch()
        path = folder / "rig.json"
        rig.write_json(path, data)
        rig.write_json(descriptor, pack)
        rig._product_metadata(self.tmp)
        original = path.read_bytes()
        for key, value in (("x", True), ("y", 1.5), ("w", 0), ("pivot", [0, False]),
                           ("gripAnchor", [0, float("inf")]), ("pivot", [1])):
            data = json.loads(original)
            part = data["parts"][0]
            target = part["bounds"] if key in ("x", "y", "w") else part
            target[key] = value
            path.write_text(json.dumps(data), encoding="utf-8")
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                rig._product_metadata(self.tmp)

    def test_validate_rig_invariants_catches_overlaps_and_bad_grip_anchors(self):
        data, pack, _ = _full_rig()
        rig.validate_rig_invariants(data, pack, profile="v2.1")
        for case in ("prop-face", "eyes", "missing", "outside", "nan", "groups", "canvas",
                     "clip", "arm", "hidden", "landmark", "mesh", "opacity", "idle", "cheer"):
            data, pack, parts = _full_rig()
            arm = parts["arm_L_cheer"]
            if case in ("prop-face", "eyes"):
                name = "p0" if case == "prop-face" else "eye_R_sclera"
                parts[name]["bounds"] = parts["eye_L_sclera"]["bounds"].copy()
            elif case == "missing":
                del arm["gripAnchor"]
            elif case == "outside":
                arm["gripAnchor"] = [10, 10]
            elif case == "nan":
                arm["gripAnchor"][0] = float("nan")
            elif case == "groups":
                data["variantGroups"]["right"]["partIds"].append("arm_L")
            elif case == "canvas":
                parts["p0"]["bounds"]["x"] = 860
            elif case == "clip":
                arm["clipBy"] = "unknown"
            elif case == "arm":
                pack["props"][0]["autoArmL"] = "unknown"
            elif case == "hidden":
                pack["props"][0]["hidesParts"] = ["unknown"]
            elif case == "landmark":
                data["headPivot"] = [-1, 0]
            elif case == "mesh":
                arm["meshRows"] = True
            elif case == "opacity":
                arm["opacity"] = 1.1
            elif case == "idle":
                parts["arm_L_idle"]["bounds"]["h"] = 220
            elif case == "cheer":
                arm["bounds"]["h"] += 3
            with self.subTest(case=case), self.assertRaises(ValueError):
                rig.validate_rig_invariants(data, pack, profile="v2.1")

    def test_existing_original_and_installed_locations_are_refused(self):
        source = self.tmp / "aimc"
        source.mkdir()
        reference = self.tmp / "independent-studio"
        reference.mkdir()
        record = self.tmp / "untouched.txt"
        record.write_text("keep", encoding="utf-8")
        for out in (source, source / "layers", self.tmp, reference / "copy", record):
            with self.subTest(out=out), self.assertRaises(ValueError):
                rig.build(source, out, reference)
        self.assertEqual(record.read_text(encoding="utf-8"), "keep")
        self.assertFalse((source / "layers").exists())
        self.assertFalse((reference / "copy").exists())

    def test_missing_and_changed_inputs_fail_before_output_creation(self):
        output = self.tmp / "out"
        source = self.tmp / "source"
        source.mkdir()
        (source / "00_master_front.png").write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch 00_master_front.*missing 01_body_clean"):
            rig.build(source, output)
        self.assertFalse(output.exists())

    def test_independent_private_kit(self):
        source = _source_archive()
        if source is None:
            self.skipTest("private source archive not mounted")
        output = self.tmp / "first"
        verified = rig.build(source, output, backup_sources=True)
        backup = output / "private-backup"
        again = self.tmp / "restored"
        subprocess.run([sys.executable, "-B", "scripts/build_onigiri_mc_rig.py", "--input-root", "aimc",
                        "--output-root", str(again), "--reference-root", str(output)],
                       cwd=backup, check=True, capture_output=True)
        restored = json.loads((again / "verified-rig.json").read_text(encoding="utf-8"))
        for key in ["sources", "products", "geometry", "scriptSha256"]:
            self.assertEqual(verified[key], restored[key])
        self.assertEqual(len(restored["sources"]), 35)
        self.assertEqual(len(restored["products"]), 68)
        self.assertEqual(len(restored["geometry"]["pivots"]), 65)
        # A changed destination file must be caught by the independent check.
        avatar = again / rig.PACK_REL / "avatar.png"
        avatar.write_bytes(avatar.read_bytes() + b"changed")
        with self.assertRaisesRegex(ValueError, "avatar.png"):
            rig.compare(verified["products"], rig.product_fingerprints(again), "Restored copy")

    def test_v21_candidate_manifest_and_profile_guardrails(self):
        v2 = json.loads(rig.SOURCE_PROFILE.read_text(encoding="utf-8"))
        v21 = json.loads(rig.V21_PROFILE.read_text(encoding="utf-8"))
        self.assertEqual(v21["productDigestMode"], "rgba-sha256-v1")
        self.assertEqual(rig.PART_PAD, 6)
        self.assertEqual(v21["products"]["rig.json"], V21_RIG_SHA)
        self.assertEqual(v21["profile"], "v2.1")
        self.assertEqual(v21["sources"], v2["sources"])
        self.assertEqual(len(v21["sources"]), 35)
        self.assertEqual(len(v21["products"]), 68)
        self.assertEqual(len(v21["geometry"]["pivots"]), 65)
        self.assertNotEqual(v21["products"]["rig.json"], v2["products"]["rig.json"])
        with self.assertRaisesRegex(ValueError, "Unknown rig profile"):
            rig.build(self.tmp, self.tmp / "bad-profile", profile="v99")

    def test_v21_candidate_arm_normalization_build(self):
        source = _source_archive()
        if source is None:
            self.skipTest("private source archive not mounted")
        out = self.tmp / "candidate-v21"
        report = rig.build(source, out, profile="v2.1")
        self.assertEqual(report["profile"], "v2.1")
        self.assertEqual(len(report["sources"]), 35)
        self.assertEqual(len(report["products"]), 68)
        self.assertEqual(len(report["geometry"]["pivots"]), 65)
        rig_json = json.loads((out / rig.PACK_REL / "rig.json").read_text(encoding="utf-8"))
        pack_json = json.loads((out / rig.DESCRIPTOR_REL).read_text(encoding="utf-8"))
        self.assertEqual(rig_json["schema"], 2)
        self.assertEqual(rig_json["version"], "2.1.0")
        self.assertEqual(pack_json["id"], "onigiri_mc")
        parts = {p["id"]: p for p in rig_json["parts"]}
        # Idle arms normalized (~0.76x fixing 1.58x overhang)
        self.assertLess(parts["arm_L_idle"]["bounds"]["h"], 220)
        self.assertLess(parts["arm_R_idle"]["bounds"]["h"], 220)
        # Cheer arms equalized in length
        self.assertLessEqual(abs(parts["arm_L_cheer"]["bounds"]["h"] - parts["arm_R_cheer"]["bounds"]["h"]), 2)
        # Back-tucked shoulder caps expanded inward behind tuxedo
        self.assertLessEqual(parts["arm_L_idle"]["bounds"]["x"], 600)
        self.assertGreaterEqual(parts["arm_R_idle"]["bounds"]["x"] + parts["arm_R_idle"]["bounds"]["w"], 265)
        # Explicit gripAnchor preserved for hand-prop arms
        for arm_id in ("arm_L", "arm_L_cheer", "arm_R_cheer"):
            self.assertIn("gripAnchor", parts[arm_id])
            self.assertEqual(len(parts[arm_id]["gripAnchor"]), 2)

        self.assertEqual(report["productDigestMode"], "rgba-sha256-v1")
        self.assertEqual(report["pngVerification"], "rgba-sha256-v1")
        avatar = out / rig.PACK_REL / "avatar.png"
        with Image.open(avatar) as image:
            original = image.copy()
        original.save(avatar, compress_level=1)
        rebuilt = self.tmp / "rebuilt"
        subprocess.run([sys.executable, "-B", rig.__file__, "--profile", "v2.1",
                        "--input-root", str(source), "--output-root", str(rebuilt),
                        "--reference-root", str(out)], check=True)
        verified = json.loads((rebuilt / "verified-rig.json").read_text(encoding="utf-8"))
        self.assertTrue(verified["referenceChecked"])
        self.assertEqual(verified["products"], report["products"])
        compressed = avatar.read_bytes()
        _change_pixel(avatar, 1)
        with self.assertRaisesRegex(ValueError, "avatar.png"):
            rig.build(source, self.tmp / "edited", out, profile="v2.1")
        avatar.write_bytes(compressed + b"changed")
        with self.assertRaisesRegex(ValueError, "avatar.png"):
            rig.build(source, self.tmp / "appended", out, profile="v2.1")

    def test_v21_cheer_grip_anchor_matches_padded_v2_bounds(self):
        source = _source_archive()
        if source is None:
            self.skipTest("private source archive not mounted")

        def build_parts(profile):
            out = self.tmp / profile
            report = rig.build(source, out, profile=profile)
            if profile == "v2.1":
                self.assertEqual(report["products"]["rig.json"], V21_RIG_SHA)
            data = json.loads((out / rig.PACK_REL / "rig.json").read_text(encoding="utf-8"))
            pack = json.loads((out / rig.DESCRIPTOR_REL).read_text(encoding="utf-8"))
            rig.validate_rig_invariants(data, pack, profile=profile)
            parts = {part["id"]: part for part in data["parts"]}
            for right, left in PAIRS:
                a, b = parts[right]["bounds"], parts[left]["bounds"]
                self.assertLessEqual(a["x"] + a["w"], b["x"])
                self.assertFalse(rig._rects_overlap(a, b))
            for prop in pack["props"]:
                if prop.get("attach") in ("hand_L", "hand_R"):
                    for face in ("eye_R_sclera", "eye_L_sclera", "mouth_cavity"):
                        self.assertFalse(rig._rects_overlap(parts[prop["id"]]["bounds"], parts[face]["bounds"]))
            return parts

        left = build_parts("v2")["arm_L_cheer"]
        self.assertNotIn("gripAnchor", left)
        bounds = left["bounds"]
        candidate = build_parts("v2.1")
        for name, expected in (("arm_L_cheer", [719.2, 480.4]), ("arm_R_cheer", [145.5, 481.4]),
                               ("arm_L", [730.1, 535.3])):
            part = candidate[name]
            self.assertEqual(part["gripAnchor"], expected)
            x, y = part["gripAnchor"]
            b = part["bounds"]
            self.assertTrue(b["x"] <= x <= b["x"] + b["w"] and 0 <= x <= 864)
            self.assertTrue(b["y"] <= y <= b["y"] + b["h"] and 0 <= y <= 1152)
        gx, gy = candidate["arm_L_cheer"]["gripAnchor"]
        self.assertAlmostEqual(gx, bounds["x"] + bounds["w"] * 0.69, delta=0.2)
        self.assertAlmostEqual(gy, bounds["y"] + bounds["h"] * 0.28, delta=0.2)
        self.assertEqual([gx, gy], [719.2, 480.4])

        # Use the padded crop before the shoulder cap extends the exported bounds.
        manifest = json.loads(rig.V21_PROFILE.read_text(encoding="utf-8"))
        files = rig.input_files(source, manifest["sources"])
        image, px, py = rig.crop_and_scale_canvas_layer(
            rig.read_layer(files["03c_arm_R_cheer.png"]), extra_scale=0.688,
            anchor_src=(908.0, 845.0), target_src=(882.0, 822.0),
        )
        pad = 6
        gx, gy = candidate["arm_R_cheer"]["gripAnchor"]
        self.assertAlmostEqual(gx, px + 4 - pad + (image.width + 2 * pad) * 0.35, delta=0.1)
        self.assertAlmostEqual(gy, py + 34 - pad + (image.height + 2 * pad) * 0.28, delta=0.1)

    def test_resize_lanczos_uses_deterministic_hv_pass_order(self):
        pixels = np.random.default_rng(42).integers(256, size=(101, 29, 4), dtype=np.uint8)
        image = Image.fromarray(pixels)
        horizontal = image.convert("RGBa").resize((17, 101), Image.Resampling.LANCZOS)
        expected = horizontal.resize((17, 23), Image.Resampling.LANCZOS).convert("RGBA")
        actual = rig.resize_lanczos(image, (17, 23))
        np.testing.assert_array_equal(np.asarray(expected), np.asarray(actual))

    def test_rgba_digest_mode_ignores_png_recompression_and_catches_tampering(self):
        folder = _synthetic_pack(self.tmp)
        avatar = folder / "avatar.png"
        layer = folder / "parts/p0.png"
        rig_path = folder / "rig.json"
        pack_path = self.tmp / rig.DESCRIPTOR_REL

        def fingerprints():
            return rig.product_fingerprints(self.tmp, mode=rig.PRODUCT_DIGEST_RGBA)

        raw = rig.product_fingerprints(self.tmp)
        expected = fingerprints()
        Image.new("RGBA", (64, 64), "white").save(avatar, compress_level=1)
        self.assertNotEqual(raw["avatar.png"], rig.product_fingerprints(self.tmp)["avatar.png"])
        self.assertEqual(expected, fingerprints())
        data = json.loads(rig_path.read_text(encoding="utf-8"))
        rig_path.write_text(json.dumps(data, indent=4, sort_keys=True), encoding="utf-8")
        self.assertEqual(expected, fingerprints())
        rig_path.write_text(json.dumps(dict(data, version="changed")), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "rig.json"):
            rig.compare(expected, fingerprints(), "Pack")
        rig_path.write_text(json.dumps(data), encoding="utf-8")
        original = avatar.read_bytes()
        _change_pixel(avatar, 1)
        with self.assertRaisesRegex(ValueError, "avatar.png"):
            rig.compare(expected, fingerprints(), "Pack")
        for bad in (original + b"changed", original[:-1] + bytes([original[-1] ^ 1]),
                    original[:-12], original[:-2], original[1:]):
            avatar.write_bytes(bad)
            with self.assertRaisesRegex(ValueError, "avatar.png"):
                fingerprints()
        for path, mode, size, color in ((avatar, "RGBA", (63, 64), "white"),
                                        (layer, "RGBA", (8, 7), "white"),
                                        (layer, "RGB", (8, 6), "white"),
                                        (layer, "RGBA", (8, 6), 0)):
            saved = original if path == avatar else path.read_bytes()
            Image.new(mode, size, color).save(path)
            with self.assertRaisesRegex(ValueError, path.name):
                fingerprints()
            path.write_bytes(saved)
        with self.assertRaises(ValueError):
            rig.product_fingerprints(self.tmp, mode="unknown")
        for path, key, value in ((rig_path, "schema", 3), (pack_path, "id", "other"),
                                 (rig_path, "canvasWidth", True)):
            saved = path.read_bytes()
            changed = json.loads(saved)
            changed[key] = value
            path.write_text(json.dumps(changed), encoding="utf-8")
            with self.assertRaises(ValueError):
                fingerprints()
            path.write_bytes(saved)

    def test_compare_png_rgba_strict_and_tolerant_bounds(self):
        expected = self.tmp / "expected"
        actual = self.tmp / "actual"
        _synthetic_pack(expected)
        shutil.copytree(expected, actual)
        avatar = actual / rig.PACK_REL / "avatar.png"
        Image.new("RGBA", (64, 64), "white").save(avatar, compress_level=1)

        def compare(limit=0):
            return rig.compare_png_rgba(expected, actual, "Pack", max_abs_diff=limit)

        self.assertEqual(list(compare().values()), [0] * 66)
        with self.assertRaises(ValueError):
            compare(-1)
        _change_pixel(avatar, 1)
        with self.assertRaisesRegex(ValueError, "avatar.png"):
            compare()
        self.assertEqual(compare(2)["avatar.png"], 1)
        _change_pixel(avatar, 2)
        with self.assertRaisesRegex(ValueError, "avatar.png"):
            compare(2)
        path = actual / rig.DESCRIPTOR_REL
        data = json.loads(path.read_text(encoding="utf-8"))
        path.write_text(json.dumps(dict(data, version="changed")), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "pack.json"):
            compare(255)


if __name__ == "__main__":
    unittest.main()
