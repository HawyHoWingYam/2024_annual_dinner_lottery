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


if __name__ == "__main__":
    unittest.main()
