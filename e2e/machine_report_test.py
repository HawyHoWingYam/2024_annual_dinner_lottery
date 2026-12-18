"""Anonymous report envelope, without any synthetic show or browser."""
from pathlib import Path
import json
import tempfile
import unittest

if __package__:
    from . import machine_report as report
else:
    import machine_report as report


def blank():
    def rows(count):
        return {mode: dict(status="missing", **dict.fromkeys(report.FIELDS))
                for mode in report.MODES[:count]}
    return dict(schema=2, cases=dict.fromkeys(report.LOCAL_SHOW, "missing"),
                soak=rows(6), tracked=rows(3),
                latency={key:dict.fromkeys(("p95","glitches","missing","browserOutput"))
                         for key in ("female_lively","male_host")},
                motion=dict(p95=None,missed=None),lipsync=dict(name=None,live=None),
                dress=dict(seconds=None,loops=None,gaps=None))


class MachineReportTest(unittest.TestCase):
    def test_pair_is_standalone_and_current_only_can_be_imported(self):
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp)
            a,b=blank(),blank()
            a["cases"]["show"]="passed"
            b["cases"]["show"]="failed"
            first=report.write_report(base/"first",a)
            source=first.with_name("machine-metrics.json")
            self.assertEqual(report.read_run(source),a)
            self.assertNotIn(report.TOKEN,first.read_text(encoding="utf-8"))
            report.main(["--run",str(source),"--against",str(source),"--out",str(base/"second")])
            html=report.write_report(base/"both",a,b).read_text(encoding="utf-8")
            raw=html.split('id="data">',1)[1].split("</script>")[0]
            self.assertEqual(json.loads(raw),[a,b])
            self.assertNotIn(tmp,html)
            self.assertEqual(report.read_run(base/"both/machine-metrics.json"),a)
            with self.assertRaises(FileExistsError):
                report.write_report(first.parent,b)
            self.assertEqual(report.read_run(source),a)

    def test_rejects_paths_unrecognized_keys_and_private_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp)
            for bad in ("</script>", True, [], {}, "C:/test/example", -1, 10**300, float("inf"), float("nan")):
                item=blank()
                item["soak"]["auto"]["seconds"]=bad
                with self.assertRaises(ValueError):
                    report.write_report(base/"never",blank(),item)
            for section in ("cases","latency","lipsync","dress"):
                item=blank()
                item[section]["extra"]="no extra keys"
                with self.assertRaises(ValueError):
                    report.validate(item)
            with self.assertRaises(ValueError):
                report.read_run(base)
            self.assertFalse((base/"never").exists())

    def test_rejects_changed_version_or_status_and_large_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            src=Path(tmp)/"test.json"
            for wrong in (True,0,"2",None,1,3):
                item=blank()
                item["schema"]=wrong
                src.write_text(json.dumps(item), encoding="utf-8")
                with self.assertRaises(ValueError):
                    report.read_run(src)
            item=blank()
            item["cases"]["draw"]="free-form"
            with self.assertRaises(ValueError):
                report.validate(item)
            src.write_bytes(b"x"*(report.LIMIT+1))
            with self.assertRaises(ValueError):
                report.read_run(src)


if __name__=="__main__":
    unittest.main()
