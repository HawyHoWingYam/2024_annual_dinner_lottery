"""Check that focus recording cannot overstate a switch in a headless rehearsal."""
import copy
from pathlib import Path
import sys
import unittest

E2E = str(Path(__file__).resolve().parent)
if E2E not in sys.path:
    sys.path.insert(0, E2E)

from console_load import ROOT, focus_checks


def samples(operator=1):
    before = {name: dict(focused=name=="stage", hidden=False, focusCount=3, blurCount=2)
              for name in ("stage", "admin", "second")}
    target = "admin" if operator==1 else "second"
    after = copy.deepcopy(before)
    after["stage"].update(focused=False, blurCount=3)
    after[target].update(focused=True, focusCount=4)
    return dict(operator=operator, before=before, after=after)


class ConsoleFocusTests(unittest.TestCase):
    def test_project_root(self):
        self.assertEqual(ROOT, Path(__file__).resolve().parents[1])

    def test_each_switch_needs_its_own_two_events_and_visible_target(self):
        attempts = [samples(1+i%2) for i in range(12)]
        self.assertEqual(focus_checks(attempts,2), dict(focusAttempts=12, focusVerified=12, unconfirmed=[]))
        attempts[0]["before"]["second"]["focused"] = True
        attempts[2]["after"]["admin"]["hidden"] = True
        attempts[3]["after"]["stage"]["blurCount"] = 2
        attempts[4]["after"]["admin"]["focusCount"] = 3
        attempts[6]["after"]["second"]["focused"] = True
        del attempts[11]["after"]["admin"]
        checks = focus_checks(attempts,2)
        self.assertEqual(checks["focusVerified"], 6)
        self.assertEqual([r["attempt"] for r in checks["unconfirmed"]], [1,3,4,5,7,12])

    def test_one_console_does_not_need_a_second_window(self):
        attempt = samples()
        for field in ("before", "after"):
            del attempt[field]["second"]
        self.assertEqual(focus_checks([attempt],1)["focusVerified"],1)
        self.assertEqual(focus_checks([attempt],2)["focusVerified"],0)
        self.assertEqual(focus_checks([],2)["focusVerified"],0)


if __name__ == "__main__":
    unittest.main()
