"""Run from the repository root with python -B scripts/test_onigiri_mc_rig.py."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import build_onigiri_mc_rig as rig


class RehearsalBuild(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="rig-test-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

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
        source = rig.REPO_ROOT / "aimc"
        if not source.exists():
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
        self.assertEqual(v21["profile"], "v2.1")
        self.assertEqual(v21["sources"], v2["sources"])
        self.assertEqual(len(v21["sources"]), 35)
        self.assertEqual(len(v21["products"]), 68)
        self.assertEqual(len(v21["geometry"]["pivots"]), 65)
        self.assertNotEqual(v21["products"]["rig.json"], v2["products"]["rig.json"])
        with self.assertRaisesRegex(ValueError, "Unknown rig profile"):
            rig.build(self.tmp, self.tmp / "bad-profile", profile="v99")

    def test_v21_candidate_arm_normalization_build(self):
        source = rig.REPO_ROOT / "aimc"
        if not source.exists():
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


if __name__ == "__main__":
    unittest.main()
