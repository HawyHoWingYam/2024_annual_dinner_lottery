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


def _v22_arms_dir():
    local = rig.REPO_ROOT / rig.DEFAULT_V22_ARMS_REL
    if local.is_dir():
        return local
    mounted = os.environ.get("ONIGIRI_RIG_V22_ARMS_DIR")
    return Path(mounted) if mounted and Path(mounted).is_dir() else None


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
V22_RIG_SHA = "e6f0d5ad12944b119b92d05825ae4396612c595e4bd9572da6c25bb2f56f7b9f"
V22_AVATAR_SHA = "806ade294e572439ac17918c12f16400cf5c0fb6dab25adaac6d97e4319325dc"


def _v22_rig():
    manifest = json.loads(rig.V22_PROFILE.read_text(encoding="utf-8"))
    geometry = manifest["geometry"]
    parts = {}
    for pid, pivot in geometry["pivots"].items():
        meta = manifest["armOverrides"].get(pid, {})
        bounds = meta.get("bounds", dict(x=500 if "_L" in pid else 100, y=100, w=10, h=10))
        part = dict(id=pid, pivot=pivot, bounds=bounds, meshCols=2, meshRows=2, opacity=1)
        if "gripAnchor" in meta:
            part["gripAnchor"] = meta["gripAnchor"]
        parts[pid] = part
    data = dict(schema=2, version="2.2.0", canvasWidth=864, canvasHeight=1152,
                variantGroups={}, parts=list(parts.values()), **geometry["anchors"])
    pack = dict(id="onigiri_mc", props=[dict(id=pid) for pid in parts if pid.startswith("prop_")])
    return data, pack, parts


def _v22_pack(root):
    data, pack, parts = _v22_rig()
    folder = root / rig.PACK_REL
    (folder / "parts").mkdir(parents=True)
    (root / rig.DESCRIPTOR_REL).parent.mkdir(parents=True)
    rig.write_json(folder / "rig.json", data)
    rig.write_json(root / rig.DESCRIPTOR_REL, pack)
    Image.new("RGBA", (864, 1152), "white").save(folder / "avatar.png")
    # Single visible markers at equal shoulder distances give predictable p95 values.
    markers = {}
    for _, left, right in rig.V22_PAIR_ARMS:
        markers[left], markers[right] = [700], [166]
    for pid in rig.V22_PAIRED_BOTH_ARMS:
        markers[pid] = [550, 315]
    for pid, part in parts.items():
        b = part["bounds"]
        image = Image.new("RGBA", (b["w"], b["h"]), (17, 33, 49, 0))
        if pid in markers:
            for x in markers[pid]:
                image.putpixel((x - b["x"], 572 - b["y"]), (255, 255, 255, 255))
        else:
            image.putpixel((0, 0), (32, 32, 32, 255))
        image.save(folder / "parts" / f"{pid}.png")
    manifest = json.loads(rig.V22_PROFILE.read_text(encoding="utf-8"))
    products = rig.product_fingerprints(root, mode=rig.PRODUCT_DIGEST_RGBA)
    manifest["products"] = products
    for pid, meta in manifest["armOverrides"].items():
        meta["rgbaSha256"] = products[f"parts/{pid}.png"]
        meta["fileSha256"] = rig.digest(folder / "parts" / meta["file"])
    return data, manifest


def _recompress(path):
    with Image.open(path) as image:
        copy = image.copy()
    copy.save(path, compress_level=0)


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
        self.assertEqual(rig.verify_pack(output, profile="v2")["products"], verified["products"])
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
        self.assertEqual(rig.verify_pack(out, profile="v2.1")["products"], report["products"])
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

    def test_v22_manifest_and_profile_guardrails(self):
        docs = {}
        for profile, path in rig.PROFILES.items():
            doc = docs[profile] = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(len(doc["sources"]), 35)
            self.assertEqual(len(doc["products"]), 68)
            self.assertEqual(len(doc["geometry"]["pivots"]), 65)
            self.assertEqual(len(doc["geometry"]["anchors"]), 5)
        for path in (*rig.PROFILES.values(), Path(rig.__file__)):
            self.assertNotRegex(path.read_text(encoding="utf-8"), r"(?i)[a-z]:[\\/]|[\\/]users[\\/]")
        self.assertEqual(len({d["products"]["pack.json"] for d in docs.values()}), 1)
        self.assertEqual(len({d["products"]["rig.json"] for d in docs.values()}), 3)
        previous, doc = docs["v2.1"], docs["v2.2"]
        self.assertEqual((doc["schema"], doc["profile"], doc["targetRigVersion"]), (1, "v2.2", "2.2.0"))
        self.assertEqual(doc["referenceStudio"], "29b822f")
        self.assertEqual(doc["productDigestMode"], rig.PRODUCT_DIGEST_RGBA)
        self.assertEqual(doc["toolchain"], dict(python="3.12.13", numpy="2.5.5", Pillow="12.3.0",
                                                resample="lanczos-hv-premultiplied"))
        self.assertEqual(doc["symmetryThresholds"], dict(maxPairReachDiffPx=2, maxPairedBothDiffPx=2,
                         maxIdleHeightPx=219, maxCheerHeightDiffPx=2, maxGreenLeakPx=0))
        self.assertEqual(doc["sources"], previous["sources"])
        self.assertEqual(doc["geometry"], previous["geometry"])
        products = doc["products"]
        self.assertEqual(products.keys(), previous["products"].keys())
        self.assertEqual(products["rig.json"], V22_RIG_SHA)
        self.assertEqual(products["avatar.png"], V22_AVATAR_SHA)
        overrides = doc["armOverrides"]
        self.assertEqual(len(overrides), 14)
        self.assertEqual(overrides.keys(), rig.V22_OVERRIDE_IDS)
        self.assertEqual(doc["gripAnchors"].keys(), set(rig.V22_GRIP_ARM_IDS))
        categories = [m["category"] for m in overrides.values()]
        self.assertEqual(categories.count("red-repaint"), 6)
        self.assertEqual(categories.count("yellow-calibrated"), 8)
        for pid, meta in overrides.items():
            self.assertEqual(meta["file"], f"{pid}.png")
            self.assertRegex(meta["fileSha256"], r"^[a-f0-9]{64}$")
            self.assertRegex(meta["rgbaSha256"], r"^[a-f0-9]{64}$")
            self.assertEqual(products[f"parts/{pid}.png"], meta["rgbaSha256"])
            self.assertEqual(meta["pivot"], doc["geometry"]["pivots"][pid])
            self.assertEqual(meta.get("gripAnchor"), doc["gripAnchors"].get(pid))
            if "gripAnchor" in meta:
                x, y = meta["gripAnchor"]
                b = meta["bounds"]
                self.assertTrue(b["x"] < x < b["x"] + b["w"] and b["y"] < y < b["y"] + b["h"])
        unchanged = doc["geometry"]["pivots"].keys() - overrides.keys()
        self.assertEqual(len(unchanged), 51)
        for pid in unchanged:
            key = f"parts/{pid}.png"
            self.assertEqual(products[key], previous["products"][key])

    def test_validate_rig_invariants_v22_strict_rules(self):
        data, pack, parts = _v22_rig()

        def check():
            rig.validate_rig_invariants(data, pack, profile="v2.2")

        check()
        with mock.patch.dict(data, version="2.1.0"), self.assertRaisesRegex(ValueError, "version"):
            check()
        with mock.patch.object(rig, "PART_PAD", 5), self.assertRaisesRegex(ValueError, "padding"):
            check()
        for pid in rig.V22_GRIP_ARM_IDS:
            with self.subTest(pid=pid), mock.patch.dict(parts[pid]), self.assertRaisesRegex(ValueError, "gripAnchor"):
                del parts[pid]["gripAnchor"]
                check()
        for pid in (*rig.V22_GRIP_ARM_IDS, "face_base"):
            b = parts[pid]["bounds"]
            for x, y in ((0, 1), (1, 0), (b["w"], 1), (1, b["h"]), (-1, 1)):
                with (self.subTest(pid=pid, x=x, y=y),
                      mock.patch.dict(parts[pid], gripAnchor=[b["x"] + x, b["y"] + y]),
                      self.assertRaisesRegex(ValueError, "gripAnchor")):
                    check()
        for pid, changes, reason in (("arm_L_idle", {"h": 220}, "Idle"),
                                     ("arm_R_idle", {"h": 221}, "Idle"),
                                     ("arm_R_cheer", {"h": 240}, "Cheer"),
                                     ("arm_L_idle", {"x": 601}, "shoulder"),
                                     ("arm_R_idle", {"x": 142}, "shoulder")):
            with self.subTest(pid=pid), mock.patch.dict(parts[pid]["bounds"], changes), self.assertRaisesRegex(ValueError, reason):
                check()
        for name, left, right in rig.V22_PAIR_ARMS:
            b = parts[right]["bounds"]
            with (self.subTest(pair=name), mock.patch.dict(b, w=parts[left]["bounds"]["x"] - b["x"] + 1),
                  self.assertRaisesRegex(ValueError, "horizontal separation")):
                check()
        data["parts"].append({"id": "mouth_alt_yawn"})
        with self.assertRaisesRegex(ValueError, "65 parts"):
            check()

    def test_validate_v22_arm_assets_symmetry_and_chroma_tamper_detection(self):
        data, _ = _v22_pack(self.tmp)
        parts = {p["id"]: p for p in data["parts"]}

        def validate(**kwargs):
            return rig.validate_v22_arm_assets(self.tmp, data, **kwargs)

        metrics = validate()
        self.assertEqual(metrics["greenLeakPx"], dict.fromkeys(rig.V22_ALL_ARM_IDS, 0))
        self.assertEqual(len(metrics["pairSymmetry"]), 4)
        self.assertEqual(len(metrics["pairedBothSymmetry"]), 3)
        for key in ("max_pair_reach_diff", "max_paired_both_diff"):
            for bad in (-1, float("nan"), float("inf"), True):
                with self.subTest(key=key, bad=bad), self.assertRaises(ValueError):
                    validate(**{key: bad})

        def reject(pid, reason, *markers):
            path = self.tmp / rig.PACK_REL / "parts" / f"{pid}.png"
            original = path.read_bytes()
            b = parts[pid]["bounds"]
            image = Image.new("RGBA", (b["w"], b["h"]))
            for x, color in markers:
                image.putpixel((x - b["x"], 572 - b["y"]), color)
            image.save(path)
            with self.subTest(pid=pid, reason=reason), self.assertRaisesRegex(ValueError, reason):
                validate()
            path.write_bytes(original)

        white = (255, 255, 255, 255)
        reject("arm_R_chopsticks", "arm_R_chopsticks.*green.*1", (200, (0, 255, 0, 255)))
        reject("arm_L", "visible", (700, (0, 255, 0, 24)))
        reject("arm_L", "glove", (700, (255, 180, 165, 255)))
        for name, left, _ in rig.V22_PAIR_ARMS:
            reject(left, name, (707, white))
        # A warm highlight can skew the white-pixel metric independently of the glove.
        reject("arm_L", "whiteP95", (700, white), (745, (255, 180, 165, 255)))
        for pid in rig.V22_PAIRED_BOTH_ARMS:
            reject(pid, pid, (530, white), (315, white))
            reject(pid, "missing one side", (530, white))

    def test_verify_pack_and_cli_tamper_detection(self):
        target = self.tmp / "pack"
        _, manifest = _v22_pack(target)
        profile = self.tmp / "synthetic.json"

        def save_profile():
            profile.write_text(json.dumps(manifest), encoding="utf-8")

        save_profile()
        self.enterContext(mock.patch.dict(rig.PROFILES, {"v2.2": profile}))
        folder = target / rig.PACK_REL

        def cli(expected, *flags):
            stdout, stderr = io.StringIO(), io.StringIO()
            argv = ["rig", "--profile", "v2.2", *map(str, flags)]
            with mock.patch.multiple(sys, argv=argv, stdout=stdout, stderr=stderr):
                if expected == 2:
                    with self.assertRaises(SystemExit) as exc:
                        rig._run_cli()
                    self.assertEqual(exc.exception.code, 2)
                else:
                    self.assertEqual(rig._run_cli(), expected, stderr.getvalue())
            if expected:
                self.assertTrue(stderr.getvalue())
                self.assertFalse(stdout.getvalue())
            else:
                return json.loads(stdout.getvalue())

        def snapshot():
            return {p: (p.stat().st_mtime_ns, rig.digest(p) if p.is_file() else None)
                    for p in target.rglob("*")}

        before = snapshot()
        report = rig.verify_pack(target)
        self.assertTrue(report["verified"])
        self.assertEqual(report["products"], manifest["products"])
        self.assertEqual((report["parts"], report["props"]), (65, 15))
        self.assertNotIn(str(target), json.dumps(report))
        self.assertEqual(cli(0, "--verify", target), report)
        self.assertEqual(snapshot(), before)
        arm = folder / "parts" / "arm_L.png"
        _recompress(arm)
        self.assertEqual(rig.verify_pack(target), report)
        self.assertEqual(cli(0, "--verify", target), report)
        for path in (arm, folder / "rig.json", target / rig.DESCRIPTOR_REL):
            original = path.read_bytes()
            if path == arm:
                _change_pixel(path, 1)
            else:
                path.write_text(json.dumps({**json.loads(original), "tampered": True}), encoding="utf-8")
            with self.subTest(path=path.name), self.assertRaisesRegex(ValueError, path.name):
                rig.verify_pack(target)
            cli(1, "--verify", target)
            path.write_bytes(original)
        # Exercise independent geometry and override checks even when product hashes agree.
        for field, key, value in (("pivots", "arm_L", [0, 0]), ("anchors", "headPivot", [0, 0])):
            with mock.patch.dict(manifest["geometry"][field], {key: value}), self.assertRaisesRegex(ValueError, field):
                save_profile()
                rig.verify_pack(target)
        for key, value in (("gripAnchor", [710, 530]), ("bounds", {})):
            with mock.patch.dict(manifest["armOverrides"]["arm_L"], {key: value}), self.assertRaisesRegex(ValueError, key):
                save_profile()
                rig.verify_pack(target)
        with mock.patch.dict(manifest, productDigestMode="invalid"), self.assertRaisesRegex(ValueError, "digest mode"):
            save_profile()
            rig.verify_pack(target)
        save_profile()
        with self.assertRaisesRegex(ValueError, "Unknown rig profile"):
            rig.verify_pack(target, profile="unknown")
        with self.assertRaisesRegex(ValueError, "Remote or UNC"):
            rig.verify_pack(Path("//server/share/pack"))
        for link in (target, folder / "rig.json", target / rig.DESCRIPTOR_REL, folder / "parts", arm):
            with mock.patch.object(Path, "is_symlink", lambda p: p == link), self.assertRaisesRegex(ValueError, "Symlink"):
                rig.verify_pack(target)
        cli(2)
        for flags in (("--output-root", self.tmp / "out"), ("--qa",), ("--backup-sources",),
                      ("--reference-root", target), ("--arm-overrides-dir", target)):
            cli(2, "--verify", target, *flags)

    def test_pre_padded_arm_preserves_transparent_and_partial_rgba(self):
        image = Image.new("RGBA", (2, 1), (37, 90, 122, 0))
        image.putpixel((1, 0), (253, 199, 185, 127))
        entry, padded, pos = rig.save_padded_part(
            self.tmp, image, "arm_L", "Wave", "Wave", "body", 2, 585, 479, (639.5, 571.6), 10, 12, pad=0)
        self.assertEqual(pos, (585, 479))
        self.assertEqual(entry["bounds"], dict(x=585, y=479, w=2, h=1))
        self.assertEqual(padded.tobytes(), image.tobytes())
        _, _, pixels = rig.inspect_png_asset(self.tmp / "arm_L.png", "arm_L.png", (2, 1))
        self.assertEqual(pixels, image.tobytes())

    def test_arm_override_files_security_and_tamper_guards(self):
        target = self.tmp / "pack"
        _, manifest = _v22_pack(target)
        arms = target / rig.PACK_REL / "parts"
        expected = manifest["armOverrides"]
        self.assertEqual(rig.arm_override_files(arms, expected).keys(), expected.keys())
        with self.assertRaisesRegex(ValueError, "Remote or UNC"):
            rig.arm_override_files(Path("//server/share/arms"), expected)
        arm = arms / "arm_L.png"
        _recompress(arm)
        self.assertEqual(rig.arm_override_files(arms, expected).keys(), expected.keys())
        for link in (arms, arm):
            with mock.patch.object(Path, "is_symlink", lambda p: p == link), self.assertRaisesRegex(ValueError, "Symlink"):
                rig.arm_override_files(arms, expected)
        with self.assertRaisesRegex(ValueError, "outside"):
            rig.validate_destination(arms / "output", self.tmp / "source", None, arms)
        with self.assertRaisesRegex(ValueError, "14"):
            rig.arm_override_files(arms, {})
        meta = expected["arm_L"]
        for key, value in (("file", "../arm_L.png"), ("file", "subdir\\arm_L.png"), ("file", "bad.jpg"),
                           ("bounds", dict(meta["bounds"], w=0)), ("bounds", dict(meta["bounds"], x=True)),
                           ("pivot", [0, float("nan")]), ("gripAnchor", [585, 538]), ("rgbaSha256", "x" * 64)):
            with (self.subTest(key=key, value=value), mock.patch.dict(meta, {key: value}),
                  self.assertRaisesRegex(ValueError, "Arm override check failed.*arm_L")):
                rig.arm_override_files(arms, expected)
        original = arm.read_bytes()
        arm.unlink()
        with self.assertRaisesRegex(ValueError, "missing arm_L.png"):
            rig.arm_override_files(arms, expected)
        Image.new("RGBA", (3, 3), "white").save(arm)
        with self.assertRaisesRegex(ValueError, "expected.*got"):
            rig.arm_override_files(arms, expected)
        arm.write_bytes(original)
        _change_pixel(arm, 1)
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
            rig.arm_override_files(arms, expected)
        profile = self.tmp / "synthetic.json"
        rig.write_json(profile, manifest)
        output = self.tmp / "new" / "build"
        with (mock.patch.dict(rig.PROFILES, {"v2.2": profile}),
              self.assertRaisesRegex(ValueError, "SHA-256 mismatch")):
            rig.build(self.tmp / "source", output, profile="v2.2", arm_overrides_dir=arms)
        self.assertFalse(output.parent.exists())

    def test_arm_override_changed_during_build_blocks_publication(self):
        source = self.tmp / "source"
        _, manifest = _v22_pack(source)
        arms = source / "v22_arms"
        arms.mkdir()
        for meta in manifest["armOverrides"].values():
            shutil.copyfile(source / rig.PACK_REL / "parts" / meta["file"], arms / meta["file"])
        for filename in manifest["sources"]:
            layer = source / filename
            Image.new("RGBA", (1, 1), "white").save(layer)
            manifest["sources"][filename] = rig.digest(layer)
        profile = self.tmp / "synthetic.json"
        rig.write_json(profile, manifest)

        def layers(files, staging, qa, profile_name, *, arm_overrides):
            _v22_pack(staging)
            _change_pixel(arm_overrides["arm_L"][0], 1)
            return manifest["geometry"]

        output = self.tmp / "new" / "build"
        with (mock.patch.dict(rig.PROFILES, {"v2.2": profile}),
              mock.patch.object(rig, "build_layers", layers),
              self.assertRaisesRegex(ValueError, "Arm override check failed.*arm_L")):
            rig.build(source, output, profile="v2.2")
        self.assertEqual(list(output.parent.iterdir()), [])

    def test_v22_candidate_reproducible_build_and_verify(self):
        source, arms = _source_archive(), _v22_arms_dir()
        if source is None or arms is None:
            self.skipTest("private source archive and v2.2 arms required")
        out = self.tmp / "candidate-v22"
        report = rig.build(source, out, profile="v2.2", arm_overrides_dir=arms, backup_sources=True, qa=True)
        manifest = json.loads(rig.V22_PROFILE.read_text(encoding="utf-8"))
        self.assertEqual(report["products"]["rig.json"], V22_RIG_SHA)
        self.assertEqual(report["products"]["avatar.png"], V22_AVATAR_SHA)
        self.assertEqual(report["products"], manifest["products"])
        self.assertEqual(report["geometry"], manifest["geometry"])
        self.assertTrue((out / "onigiri_mc_v22_8tile_qa.png").is_file())
        metrics = report["v22Metrics"]
        self.assertEqual(metrics["greenLeakPx"], dict.fromkeys(rig.V22_ALL_ARM_IDS, 0))
        for group in ("pairSymmetry", "pairedBothSymmetry"):
            for diffs in metrics[group].values():
                self.assertLessEqual(max(diffs.values()), 2.0)
        verified = rig.verify_pack(out)
        self.assertEqual(verified["v22Metrics"], metrics)
        result = subprocess.run([sys.executable, "-B", rig.__file__, "--profile", "v2.2", "--verify", str(out)],
                                capture_output=True, check=True)
        self.assertEqual(json.loads(result.stdout), verified)
        backup = out / "private-backup"
        restored = self.tmp / "restored"
        self.assertEqual(len(list((backup / "v22_arms").glob("*.png"))), 14)
        subprocess.run([sys.executable, "-B", "scripts/build_onigiri_mc_rig.py", "--input-root", "aimc",
                        "--profile", "v2.2", "--output-root", str(restored)], cwd=backup, check=True,
                       capture_output=True)
        self.assertEqual(rig.verify_pack(restored), verified)
        arm = out / rig.PACK_REL / "parts" / "arm_L.png"
        _recompress(arm)
        self.assertEqual(rig.verify_pack(out), verified)
        _change_pixel(arm, 1)
        with self.assertRaisesRegex(ValueError, "arm_L.png"):
            rig.verify_pack(out)
        _change_pixel(backup / "v22_arms" / "arm_L.png", 1)
        output = self.tmp / "failed" / "out"
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
            rig.build(source, output, profile="v2.2", arm_overrides_dir=backup / "v22_arms")
        self.assertFalse(output.parent.exists())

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
