"""Isolated structural tests only. The mock MP4 boxes are not playable video."""
import base64
import contextlib
import copy
import hashlib
import io
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch

if __package__:
    from . import pose_panel as panel
else:
    import pose_panel as panel


def box(kind, *parts):
    body = b"".join(parts)
    return struct.pack(">I4s", len(body)+8, kind) + body


def mock_movie(number, *, codec=b"avc1", width=1440, height=810, audio=False, ms=1800):
    # Minimal structural fixture. Never passed to a browser, codec or device.
    entry = bytearray(78)
    struct.pack_into(">HH", entry, 24, width, height)
    entry = box(codec, bytes(entry), box(b"avcC", b"\1" + bytes(7)))
    stsd = box(b"stsd", struct.pack(">II", 0, 1), entry)
    mdhd = box(b"mdhd", bytes(12), struct.pack(">II", 1000, ms), bytes(4))
    hdlr = box(b"hdlr", bytes(8), b"vide", bytes(12))
    track = box(b"trak", box(b"mdia", mdhd, hdlr, box(b"minf", box(b"stbl", stsd))))
    sound = box(b"trak", box(b"mdia", box(b"hdlr", bytes(8), b"soun"))) if audio else b""
    return (box(b"ftyp", b"isom", bytes(4), b"isomavc1") + box(b"moov", track, sound)
            + box(b"mdat", b"TEST ONLY", bytes([number])))


def capture_fixture():
    """Nine in-memory structural samples. No file writes, image data or recordings."""
    entries, clips = {}, {}
    for i, (layout, action) in enumerate(panel.SCENES):
        info = panel.video_info(mock_movie(i, ms=4000))
        entries[layout, action] = info
        preset, expression = panel.BUTTONS[action]
        people, slot = panel.SLOTS[layout]
        clips[layout+"-"+action] = dict(
            sha256=info["sha256"], layout=layout, slot=slot, people=people, button=preset,
            request=dict(action="set-expression", motionPreset=preset, expression=expression, props=[]),
            event=dict(mode="manual", motion=preset, expression=expression, keys=5, duration=1700,
                       parts=list(panel.BASE_PARTS)),
            visible=list(panel.BASE_PARTS))
    return entries, dict(format=panel.CONTROLS, synthetic=True, run="a"*32, clips=clips)


class CaptureSourceTest(unittest.TestCase):
    def test_only_matching_current_controls_qualify(self):
        entries, data = capture_fixture()
        source = panel.capture_source(entries, data)
        self.assertEqual(source["kind"], "admin-no-props-v2")
        self.assertEqual(source["manifestSha256"], panel.checksum(data))
        panel.require_source(source, True)
        old = panel.capture_source(entries, None)
        self.assertEqual(old["kind"], "unverified")
        with self.assertRaises(ValueError):
            panel.require_source(old, True)
        for field, value in [("format", "old"), ("synthetic", False), ("run", ""), ("clips", {})]:
            with self.subTest(field=field), self.assertRaises(ValueError):
                panel.capture_source(entries, {**data, field:value})

    def test_old_trophy_or_unexpected_state_is_rejected_at_every_step(self):
        entries, data = capture_fixture()
        for target in ("single-congrats", "ten-congrats", "next-congrats"):
            for field, nested, value in [
                    ("request", "props", ["prop_trophy"]), ("request", "motionPreset", "listening"),
                    ("event", "parts", [*panel.BASE_PARTS, "prop_trophy"]), ("event", "mode", "full"),
                    ("event", "motion", "introduce"), ("event", "expression", "starry"),
                    ("visible", None, [*panel.BASE_PARTS, "prop_trophy"]), ("people", None, 99),
                    ("slot", None, "hidden"), ("sha256", None, "b"*64)]:
                changed = copy.deepcopy(data)
                item = changed["clips"][target]
                if nested is None:
                    item[field] = value
                else:
                    item[field][nested] = value
                with self.subTest(target=target, field=field, nested=nested), self.assertRaises(ValueError):
                    panel.capture_source(entries, changed)
        entries["ten", "look"]["durationMs"] = 3999
        with self.assertRaises(ValueError):
            panel.capture_source(entries, data)


class PosePanelTest(unittest.TestCase):
    def setUp(self):
        # A test ticket can never be submitted to a normal panel.
        marker = patch.multiple(panel, PANEL="TEST-PANEL", BALLOT="TEST-BALLOT", RESULTS="TEST-RESULTS")
        marker.start()
        self.addCleanup(marker.stop)
        folder = tempfile.TemporaryDirectory(prefix="TEST-ONLY-pose-")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.clips, self.out = self.root / "mock-clips", self.root / "mock-panel"
        self.clips.mkdir()
        self.files = [self.clips / f"{layout}-{action}.mp4" for layout, action in panel.SCENES]
        for i, path in enumerate(self.files):
            path.write_bytes(mock_movie(i))
        self.counter = 0

    def prepare(self):
        self.info = panel.build(self.clips, self.out)
        self.key = panel.read_json(self.out / "panel.json")

    def vote(self, seat_number, override=None):
        seat = self.key["seats"][seat_number-1]
        answers = []
        for ident in seat["order"]:
            item = self.key["clips"][ident]
            choice = (override or {}).get((item["layout"],item["action"]), item["action"])
            answers.append(dict(id=ident, sha256=item["sha256"], choice=choice, plays=1))
        vote = dict(format=panel.BALLOT, batchId=self.key["batchId"], seat=seat_number,
                    ticket=seat["ticket"], answers=answers)
        vote["seal"] = panel.seal(vote)
        return vote

    def store(self, vote):
        self.counter += 1
        path = self.root / f"TEST-ONLY-{self.counter}.json"
        panel.write_new(path, vote)
        return path

    def test_five_independent_playlists_have_no_answer_key_or_other_seats(self):
        self.prepare()
        self.assertEqual(self.info["status"], "untested")
        self.assertFalse(list((self.out / "received").iterdir()))
        orders = set()
        for seat in self.key["seats"]:
            html = (self.out / f"seat-{seat['seat']}.html").read_text(encoding="utf-8")
            payload = json.loads(html.split('id="payload" type="application/json">',1)[1].split("</script>",1)[0])
            self.assertEqual(set(payload), {"format","batchId","ticket","seat","clips"})
            self.assertEqual(payload["batchId"], self.info["batchId"])
            self.assertEqual(payload["ticket"], seat["ticket"])
            self.assertEqual([r["id"] for r in payload["clips"]], seat["order"])
            orders.add(tuple(seat["order"]))
            for row in payload["clips"]:
                self.assertEqual(set(row), {"video","id","sha256"})
                content = base64.b64decode(row["video"], validate=True)
                self.assertEqual(hashlib.sha256(content).hexdigest(), row["sha256"])
                self.assertEqual(row["sha256"], self.key["clips"][row["id"]]["sha256"])
            for other in self.key["seats"]:
                if other["seat"] != seat["seat"]:
                    self.assertNotIn(other["ticket"], html)
            for path in self.files:
                self.assertNotIn(path.name, html)
            self.assertIn("default-src 'none'", html)
            self.assertNotIn("fetch(", html)
            self.assertIn('id="choices" disabled', html)
        self.assertEqual(len(orders), 5)

    def test_capture_origin_is_bound_to_panel_and_kept_out_of_seat_pages(self):
        with self.assertRaisesRegex(ValueError, "欠缺新版"):
            panel.build(self.clips, self.out, require_controls=True)
        self.assertFalse(self.out.exists())
        _, data = capture_fixture()
        for i, path in enumerate(self.files):
            path.write_bytes(mock_movie(i, ms=4000))
        marker = self.clips / panel.CAPTURE_FILE
        panel.write_new(marker, data)
        info = panel.build(self.clips, self.out, require_controls=True)
        self.assertEqual(info["source"]["run"], data["run"])
        for i in panel.SEATS:
            html = (self.out / f"seat-{i}.html").read_text(encoding="utf-8")
            for key in (data["run"], panel.CONTROLS, "motionPreset", "congrats_bow"):
                self.assertNotIn(key, html)
        result = panel.report(self.out, [], clips=self.clips, require_controls=True)
        self.assertEqual((result["source"], result["status"]), (info["source"], "untested"))
        with self.assertRaisesRegex(ValueError, "--clips"):
            panel.report(self.out, [], require_controls=True)
        data["run"] = "b"*32
        marker.write_text(json.dumps(data), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "錄影紀錄"):
            panel.report(self.out, [], clips=self.clips, require_controls=True)

    def test_legacy_batch_remains_separate(self):
        self.prepare()
        self.key.pop("source")
        del self.key["batchId"]
        self.key["batchId"] = panel.checksum(self.key)
        (self.out/"panel.json").write_text(json.dumps(self.key), encoding="utf-8")
        self.assertEqual(panel.report(self.out, [])["source"], {"kind":"unverified"})
        with self.assertRaisesRegex(ValueError, "欠缺新版"):
            panel.report(self.out, [], clips=self.clips, require_controls=True)

    def test_bad_container_codec_size_track_count_duplicates_and_missing_content(self):
        for payload in (mock_movie(20, audio=True), mock_movie(20, width=1280),
                        mock_movie(20, height=720), mock_movie(20, codec=b"hvc1"),
                        mock_movie(20)[:-2], b"not a movie", self.files[1].read_bytes()):
            self.files[0].write_bytes(payload)
            with self.assertRaises(ValueError):
                panel.build(self.clips, self.out)
            self.assertFalse(self.out.exists())
        self.files[0].unlink()
        with self.assertRaises(ValueError):
            panel.build(self.clips, self.out)
        self.files[0].write_bytes(mock_movie(0))
        (self.clips / "other.mp4").write_bytes(mock_movie(33))
        with self.assertRaises(ValueError):
            panel.build(self.clips, self.out)

    def test_incomplete_is_not_failure_and_four_of_five_is_per_clip(self):
        self.prepare()
        empty = panel.report(self.out, [])
        self.assertEqual(empty["label"], "未測")
        self.assertTrue(all(row["correct"] is None for row in empty["rows"]))
        paths = [self.store(self.vote(n)) for n in range(1,5)]
        partial = panel.report(self.out, paths)
        self.assertEqual((partial["status"], partial["missing"]), ("partial", [5]))
        self.assertTrue(all(row["status"] == "partial" for row in partial["rows"]))
        last = self.store(self.vote(5, {k:"unknown" for k in panel.SCENES}))
        result = panel.report(self.out, [last], clips=self.clips)
        self.assertEqual((result["status"], result["submitted"]), ("passed",5))
        self.assertEqual(len(result["rows"]),9)
        for row in result["rows"]:
            self.assertEqual((row["correct"],row["unsure"],row["status"]), (4,1,"passed"))
        self.assertEqual(panel.report(self.out, []), result)

    def test_one_weak_scene_cannot_be_hidden_by_the_other_eight(self):
        self.prepare()
        target = ("ten","look")
        files = [self.store(self.vote(i,{target:"unknown"} if i<3 else {})) for i in panel.SEATS]
        result = panel.report(self.out, files)
        self.assertEqual(result["label"], "未達標")
        failed = [r for r in result["rows"] if r["status"] == "failed"]
        self.assertEqual([(r["layout"],r["action"],r["correct"]) for r in failed], [("ten","look",3)])

    def test_same_ticket_never_counts_twice_and_changed_ballot_cannot_replace_it(self):
        self.prepare()
        first = self.store(self.vote(1))
        self.assertEqual(panel.report(self.out,[first,first])["duplicates"],1)
        self.assertEqual(panel.report(self.out,[first])["submitted"],1)
        changed = self.store(self.vote(1,{panel.SCENES[0]:"unknown"}))
        with self.assertRaisesRegex(ValueError, "不同答案"):
            panel.report(self.out,[self.store(self.vote(2)), changed])
        self.assertEqual(panel.report(self.out,[])["submitted"],1)
        self.assertEqual(panel.read_json(self.out/"received/seat-1.json"), self.vote(1))

    def test_integrity_checks_before_recording_any_seat(self):
        self.prepare()
        original = self.vote(2)
        for change in ("batch","ticket","seat","order","id","hash","missing","choice","plays","personal","seal"):
            vote = copy.deepcopy(original)
            answers = vote["answers"]
            if change=="batch":
                vote["batchId"]="0"*64
            elif change=="ticket":
                vote["ticket"]=self.key["seats"][0]["ticket"]
            elif change=="seat":
                vote["seat"]=True
            elif change=="order":
                answers.reverse()
            elif change=="id":
                answers[0]["id"]=answers[1]["id"]
            elif change=="hash":
                answers[0]["sha256"]="f"*64
            elif change=="missing":
                answers.pop()
            elif change=="choice":
                answers[0]["choice"]="other"
            elif change=="plays":
                answers[0]["plays"]=0
            elif change=="personal":
                vote["name"]="TEST ONLY"
            if change=="seal":
                answers[0]["choice"]="unknown"
            else:
                vote["seal"]=panel.seal(vote)
            with self.subTest(change=change), self.assertRaises(ValueError):
                panel.report(self.out,[self.store(self.vote(1)),self.store(vote)])
            self.assertFalse(list((self.out/"received").iterdir()))

    def test_source_and_panel_hashes_and_non_overwriting_cli(self):
        self.prepare()
        with self.assertRaises(ValueError):
            panel.build(self.clips, self.out)
        summary = self.root / "summary.json"
        args = ["report","--panel",str(self.out),"--clips",str(self.clips),"--out",str(summary)]
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(panel.main(args),0)
            self.assertEqual(panel.main(args),1)
        self.assertEqual(panel.read_json(summary)["status"],"untested")
        self.files[0].write_bytes(mock_movie(77))
        with self.assertRaisesRegex(ValueError,"來源影片"):
            panel.report(self.out,[],clips=self.clips)
        self.key["seats"][0]["order"].reverse()
        (self.out/"panel.json").write_text(json.dumps(self.key),encoding="utf-8")
        with self.assertRaisesRegex(ValueError,"批次"):
            panel.report(self.out,[])


if __name__ == "__main__":
    unittest.main()
