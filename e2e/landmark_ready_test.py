"""The masked and body-only fixtures must not certify a face or a locked body."""

from pathlib import Path
import sys
import unittest

E2E = str(Path(__file__).resolve().parent)
if E2E not in sys.path:
    sys.path.insert(0, E2E)

from landmarks import ROOT, CASES, STANDING_TARGETS, region_sample


class RegionSample(unittest.TestCase):
    def test_project_root(self):
        self.assertEqual(ROOT, Path(__file__).resolve().parents[1])

    def test_independent_face_warning_does_not_erase_observed_hands_or_feet(self):
        row = dict(face=False, pose=True, leftHand=True, rightHand=True, leftFoot=True, rightFoot=True,
                   warning="face,low-fps,rearm:face", rearm=["face"])
        for mode in ("upper", "full"):
            body = CASES[mode][1]
            self.assertTrue(region_sample(row, body))
            self.assertTrue(region_sample(dict(row,rearm=[]), body))
            for required in body:
                self.assertFalse(region_sample({**row,required:False},body))
            for gate in (["pose"], ["frame"], ["face","pose"], ["leftHand"], ["face","frame"]):
                self.assertFalse(region_sample(dict(row,rearm=gate),body))
            for warning in ("", None, "face", "rearm:face+pose"):
                self.assertFalse(region_sample(dict(row,warning=warning),body))
            self.assertFalse(region_sample(dict(row,face=True),body))
        for mode in ("face","upper","full"):
            self.assertFalse(region_sample(row,STANDING_TARGETS[mode]))
            self.assertFalse(region_sample(dict(row,rearm=[]),STANDING_TARGETS[mode]))
            self.assertFalse(region_sample(dict(row,face=True),STANDING_TARGETS[mode]))
            self.assertTrue(region_sample(dict(row,face=True,rearm=[]),STANDING_TARGETS[mode]))


if __name__ == "__main__":
    unittest.main()
