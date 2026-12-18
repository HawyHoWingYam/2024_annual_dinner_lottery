"""Exercise report serialization without a browser or audio hardware."""
import ast
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import lipsync
import soak


NONFINITE = (float("nan"), float("inf"), float("-inf"))


def reject_constant(token):
    raise AssertionError(f"Invalid JSON number {token}")


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.out = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.show = Mock(out=self.out, measurements={})
        self.show.args.seconds = 1

    def read_report(self, name):
        return json.loads((self.out / name).read_text(encoding="utf-8"),
                          parse_constant=reject_constant)

    def test_strict_calls(self):
        for name in ("soak.py", "lipsync.py"):
            tree = ast.parse((HERE / name).read_text(encoding="utf-8"), filename=name)
            for call in ast.walk(tree):
                if not isinstance(call, ast.Call):
                    continue
                func = ast.unparse(call.func)
                kwargs = {kw.arg: kw.value for kw in call.keywords}
                with self.subTest(file=name, line=call.lineno, function=func):
                    if func in ("json.dump", "json.dumps"):
                        self.assertIsInstance(kwargs.get("allow_nan"), ast.Constant)
                        self.assertIs(kwargs["allow_nan"].value, False)
                    elif func == "open" or func.endswith((".open", ".read_text", ".write_text")):
                        if func == "open" or func.endswith(".open"):
                            index = 1 if func in ("open", "io.open") else 0
                            mode = kwargs.get("mode")
                            if len(call.args) > index:
                                mode = call.args[index]
                            if isinstance(mode, ast.Constant) and "b" in mode.value:
                                continue
                        self.assertIsInstance(kwargs.get("encoding"), ast.Constant)
                        self.assertEqual(kwargs["encoding"].value, "utf-8")

    @patch.object(soak, "Load")
    @patch.object(soak, "run_mode")
    def test_soak_summary(self, run_mode, load):
        result = {"status": "review", "review": ["確認音量"], "errors": []}
        run_mode.return_value = result
        path = self.out / "soak.json"
        for value in NONFINITE:
            with self.subTest(value=value):
                result["stage"] = {"fps": value}
                with self.assertRaises(ValueError):
                    soak.run_soak(self.show)
                self.assertFalse(path.exists())
        result["stage"] = {"fps": 59.9}
        soak.run_soak(self.show)
        self.assertIn("確認音量".encode("utf-8"), path.read_bytes())
        self.assertEqual(self.read_report("soak.json"), dict.fromkeys(soak.MODES, result))

    def test_soak_rejects_bad_sample_and_preserves_valid_records(self):
        show = self.show
        show.browser.version = "test"
        show.change_mode.return_value = {"mode": "auto"}
        show.args.gpu, show.args.inference, show.args.normal = False, "cpu", True
        show.stage.viewport_size = {"width": 800, "height": 600}
        show.stage.evaluate.return_value = dict(ms=0, changes=[], output={}, presence=[])
        sample = self.enterContext(patch.object(soak, "sample"))
        self.enterContext(patch.object(soak, "check"))
        self.enterContext(patch.object(soak, "finish"))
        self.enterContext(patch.object(soak, "summarize", return_value={}))
        for value in NONFINITE:
            with self.subTest(value=value):
                row = {"rig": {"cameraOpens": 0}, "gpuError": None, "fps": value}
                sample.side_effect = [(row, 0)]
                result = soak.run_mode(show, "auto", 1, Mock(error=None))
                self.assertEqual(result["status"], "failed")
                self.assertTrue(any(e.startswith("ValueError") for e in result["errors"]))
                raw = (self.out / "soak-auto.jsonl").read_bytes()
                self.assertNotIn(b"\r", raw)
                records = [json.loads(line, parse_constant=reject_constant)
                           for line in raw.decode("utf-8").splitlines()]
                self.assertEqual(records[0]["run"], "auto")
                self.assertEqual(records[-1]["summary"], result)

    def run_lipsync(self, level, lag):
        self.show.stage.evaluate.return_value = {"levels": [[1, level]]}
        self.show.rig.return_value.evaluate.return_value = {"draws": []}
        self.show.get_log.return_value = []
        timing = dict(openVsSignalMs={}, pulseOpenMs={}, closeVsSilenceMs={},
                      correlationLagMs=lag, noOpening=0)
        stats = dict(name=timing, errors=[], review=[], status="ok", quiet={})
        rows = [{"lag": lag}]
        with patch.object(lipsync, "exercise_names"), patch.object(
                lipsync, "analyze", return_value=(rows, stats)):
            lipsync.run_lipsync(self.show)
        return {"summary": stats, "cues": rows}

    def test_lipsync_bad_trace(self):
        for value in NONFINITE:
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    self.run_lipsync(value, 12)
                self.assertFalse((self.out / "lipsync-trace.json").exists())
                self.assertFalse((self.out / "lipsync.json").exists())

    def test_lipsync_bad_analysis(self):
        for value in NONFINITE:
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    self.run_lipsync(0.5, value)
                self.assertEqual(self.read_report("lipsync-trace.json")["audio"]["levels"], [[1, 0.5]])
                self.assertFalse((self.out / "lipsync.json").exists())

    def test_lipsync_finite(self):
        expected = self.run_lipsync(0.5, 12)
        self.assertEqual(self.read_report("lipsync-trace.json")["audio"]["levels"], [[1, 0.5]])
        self.assertEqual(self.read_report("lipsync.json"), expected)
