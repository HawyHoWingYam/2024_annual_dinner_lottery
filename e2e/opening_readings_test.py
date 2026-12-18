"""No model or show data. The optional DSP cases use generated test tones."""
import base64
from contextlib import redirect_stderr
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import wave

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/"server/scripts"))
try:
    import opening_compare as lab
finally:
    sys.path.pop(0)

r, base, voices = lab.readings, lab.compare, lab.challenge
pilot = r.pilot


class Readings(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="mc-open-"))).resolve()
        self.enterContext(patch.object(base, "ARTIFACTS", self.root))
        self.folder = self.root/"opening-readings-03"
        self.out = self.root/"opening-lab-01"
        self.role = "male_host/lively/tense"

    def test_full_product_of_show_controls_with_identical_words(self):
        code = """
        const sp = require('./server/speechPlan');
        const labels = xs => Object.fromEntries(xs.map(x => [x.id, x.label]));
        console.log(JSON.stringify([Object.keys(sp.VOICE_PROFILES),
          labels(sp.PERSONALITIES), labels(sp.EMOTIONS)]));
        """
        result = subprocess.check_output(["node", "-e", code], cwd=ROOT)
        actors, people, emotions = json.loads(result)
        self.assertLessEqual(set(voices.ANCHORS), set(actors))
        self.assertEqual({p: x[0] for p,x in r.PERSONALITIES.items()}, people)
        self.assertEqual({e: x[0] for e,x in r.EMOTIONS.items()}, emotions)
        self.assertEqual(set(r.PERSONALITIES), set(lab.PACE))
        self.assertEqual(set(r.EMOTIONS), set(lab.DELIVERY))
        self.assertEqual(set(r.ROLES), {f"{v}/{p}/{e}" for v in voices.ANCHORS for p in people for e in emotions})
        self.assertEqual({k:len(set(v)) for k,v in r.SAMPLES.items()},
                         dict(first=6, axes=22, cross=4, all=70))
        self.assertTrue(set(r.SAMPLES["cross"]).isdisjoint(r.SAMPLES["axes"]))
        jobs = [r.job_for(token) for token in r.ROLES]
        self.assertEqual(len({pilot.prefix(j) for j in jobs}), 70)
        self.assertEqual(len({j["instruction"] for j in jobs}), 35)
        self.assertEqual({re.sub("[！？…，]", "", j["text"]) for j in jobs}, {"開獎喇邊位咁好彩呢"})
        for job in jobs:
            self.assertEqual(job["anchorSha256"], voices.ANCHORS[job["voiceId"]][1])
            self.assertEqual(job["scene"], "auto_open")
            self.assertEqual(job["prompt"], f'({job["instruction"]}){job["text"]}')
            self.assertEqual(set(job), set(pilot.JOB_FIELDS))

    def test_preview_renders_nothing_and_unknown_voices_fail(self):
        with patch.object(pilot, "emit") as emit, patch.object(pilot, "verify_assets") as prepare:
            r.main(["--out", str(self.folder), "--group", "all", "--dry-run"])
            self.assertEqual(emit.call_count, 70)
            self.assertFalse(self.folder.exists())
            prepare.assert_not_called()
        for role in ("female_lively", "x/lively/happy", "male_host/formal/unknown", "male_host/../happy"):
            with self.assertRaises(ValueError):
                r.job_for(role)
        with self.assertRaises(ValueError):
            r.render(self.folder, [self.role]*2, r.SEED, dry_run=True)
        with patch.dict(r.EMOTIONS, tense=("緊張", "緊張", r.LINE+"啊")), self.assertRaises(ValueError):
            r.job_for(self.role)

    def test_pick_override_must_be_exact_and_reproducible(self):
        seeds = lab.settings({self.role:0})
        self.assertEqual(seeds[self.role], 0)
        self.assertEqual([x for x in seeds.values() if x != r.SEED], [0])
        self.assertNotEqual(pilot.prefix(r.job_for(self.role)), pilot.prefix(r.job_for(self.role, 0)))
        for n in (-1, True, 5.5, 2147483648, "76", None):
            with self.assertRaises(ValueError):
                lab.settings({self.role:n})
            with self.assertRaises(ValueError):
                r.job_for(self.role, n)
        with redirect_stderr(io.StringIO()), patch.object(lab, "create") as create:
            for extra in (["--pick", self.role+"=1", "--pick", self.role+"=2"],
                          ["--pick", self.role+"=2", "--study", "cross"], ["--pick", "unknown=2"]):
                with self.assertRaises(SystemExit):
                    lab.main(["--recordings", str(self.folder), "--out", str(self.out), *extra])
            create.assert_not_called()

    def test_isolated_inputs_and_markers(self):
        for path in (self.root/"opening-readings-a", self.out, self.root/"a"/self.folder.name,
                     self.root.parent/"opening-readings-02", self.root/"opening-readings-01"/".."/self.folder.name):
            with self.assertRaises(ValueError):
                r.destination(path)
        self.folder.mkdir()
        (self.folder/"synthetic.only").write_bytes(b"wrong")
        with patch.object(voices, "verified_anchor") as anchor, self.assertRaises(ValueError):
            r.read_take(self.folder, self.role)
        anchor.assert_not_called()

    def test_readback_checks_wav_job_flags_and_duplicate_take(self):
        self.folder.mkdir()
        (self.folder/"synthetic.only").write_bytes(r.MARKER)
        job, anchor = r.job_for(self.role), self.root/"fake-anchor.wav"
        self.enterContext(patch.object(voices, "verified_anchor", return_value=anchor))
        work = self.folder/"takes"
        folder = work/(pilot.prefix(job)+"1"*12)
        folder.mkdir(parents=True)
        prompt = folder/"prompt.txt"
        prompt.write_bytes(job["prompt"].encode("utf-8"))
        path = folder/"raw.wav"
        with wave.open(str(path), "wb") as wav:
            wav.setparams((1, 2, 48000, 0, "NONE", ""))
            wav.writeframes(b"\0\0"*96000)
        run = dict(**job, **pilot.audio_info(path), status="ok", returnCode=0,
                   format=pilot.FORMAT, sourceZipSha256=pilot.ZIP_SHA256,
                   flags=pilot.command(job, folder, anchor), timeoutSec=r.TIMEOUT,
                   jobSha256=pilot.fingerprint(job),
                   modelSha256={k:sha for k,(_,sha) in pilot.PINS.items()})
        for change in (dict(seed=1), dict(timeoutSec=2), dict(flags=[]), dict(sha256="0"*64),
                       dict(sourceZipSha256="1"*64), dict(anchorSha256="2"*64), dict(status="running")):
            pilot.save_record(folder, {**run, **change})
            with self.assertRaises(ValueError):
                r.read_take(self.folder, self.role)
        pilot.save_record(folder, run)
        self.assertEqual(r.read_take(self.folder, self.role), (folder,run))
        prompt.write_bytes(b"wrong")
        with self.assertRaises(ValueError):
            r.read_take(self.folder, self.role)
        prompt.write_bytes(job["prompt"].encode("utf-8"))
        duplicate = work/(pilot.prefix(job)+"2"*12)
        duplicate.mkdir()
        for name in ("run.json", "prompt.txt", "raw.wav"):
            (duplicate/name).write_bytes((folder/name).read_bytes())
        with self.assertRaisesRegex(ValueError, "一份"):
            r.read_take(self.folder, self.role)

    def test_command_falls_back_to_resolved_path_across_drives(self):
        job = r.job_for(self.role)
        anchor = self.root / "fake-anchor.wav"
        with patch.object(pilot.os.path, "relpath", side_effect=ValueError("path is on mount 'D:', start on mount 'C:'")):
            flags = pilot.command(job, self.folder, anchor)
        self.assertEqual(flags[flags.index("-m") + 1], str((pilot.CPU / pilot.MODEL).resolve()))
        self.assertEqual(flags[flags.index("-mm") + 1], str((pilot.CPU / pilot.PROJECTOR).resolve()))
        self.assertEqual(flags[flags.index("--tts-speaker-file") + 1], str(anchor.resolve()))
        if os.name == "nt":
            win_flags = pilot.command(job, Path("C:/tmp-cross-drive/take"), Path("D:/repo-cross-drive/anchor.wav"))
            self.assertEqual(win_flags[win_flags.index("--tts-speaker-file") + 1], str(Path("D:/repo-cross-drive/anchor.wav").resolve()))

    def fake_comparison(self):
        def details(index):
            return dict(sha256=f"{index:064x}", lufs=-23, estimatedTruePeakDb=-6,
                        durationMs=2470, breathMs=800, answerMs=1100)

        rows, media = [], {}
        for i, role in enumerate(r.ROLES):
            old, new = details(i+1), details(i+101)
            for clip in (old, new):
                media[clip["sha256"]] = base64.b64encode(bytes([i])).decode()
            rows.append(dict(**lab.receipt(role), baseline=old, whole=dict(
                **new, seed=76, adjustment=None, sourceSha256="3"*64, anchorSha256="4"*64,
                jobSha256="5"*64, pitch={"p50Hz":197})))
        self.fake_media = media
        data = dict(line=lab.LINE, rows=rows, targetLufs=-23)
        self.enterContext(patch.object(lab, "data_for", return_value=(data,media)))
        lab.create(self.folder, self.out, lab.settings({}))
        return data, media

    def test_export_needs_unchanged_full_comparison_and_never_grants_approval(self):
        data, _ = self.fake_comparison()
        verified = lab.verified(self.out, export=True)
        self.assertEqual(len(verified["clips"]), 70)
        for row, clip in zip(data["rows"], verified["clips"], strict=True):
            self.assertEqual(clip["sha256"], row["whole"]["sha256"])
            self.assertEqual(clip["scene"], r.SCENE)
            self.assertNotIn("approved", clip)
        self.assertNotIn("clips", lab.verified(self.out))
        with self.assertRaises(ValueError):
            lab.create(self.folder, self.out, lab.settings({}))
        paths = [self.out/"metrics.json", self.out/"index.html"]
        metrics, html = [p.read_bytes() for p in paths]
        for key in (b"seed", b"sourceSha256", b"jobSha256", b"p50Hz", b"__OPENING_DATA__"):
            self.assertNotIn(key, html)
        doc = json.loads(metrics)
        self.assertEqual(lab.page(doc["data"], self.fake_media), html)
        altered = html+b" "
        for bad, page in [({"reviewStatus":"approved"},html), ({"group":"first"},html),
                          ({"seeds":{self.role:76}},html), ({"recordings":"../takes"},html),
                          ({"approved":True}, html),
                          ({"data":{**doc["data"], "line":"abc"}},html),
                          ({},altered), ({"pageSha256":lab.sha(altered)},altered)]:
            paths[0].write_bytes(base.encoded({**doc,**bad}))
            paths[1].write_bytes(page)
            with self.assertRaises(ValueError):
                lab.verified(self.out, export=True)

    def test_incomplete_study_never_becomes_candidate(self):
        with self.assertRaises(ValueError):
            lab.create(self.folder, self.out, lab.settings({}), "first")
        with self.assertRaises(ValueError):
            lab.verified(self.root/"opening-study-01", export=True)


@unittest.skipUnless(os.environ.get("ONIGIRI_HOST_PAIRS_DSP") == "1", "Optional local voice-tools check")
class OpeningAudio(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for v in base.THREADS:
            os.environ[v] = "1"
        sys.path.insert(0, str(ROOT/"server/scripts"))
        cls.addClassCleanup(sys.path.pop, 0)
        lab.whole_handoff.audio_tools()

    def tone(self, ms, hz=175):
        np = base.np
        return .12*np.sin(np.arange(ms*24)*2*np.pi*hz/24000)

    def test_two_pauses_protect_the_question_and_breath(self):
        np = base.np
        y = np.concatenate([np.zeros(100*24), self.tone(680), np.zeros(120*24),
                            self.tone(400), np.zeros(340*24), self.tone(920), np.zeros(120*24)])
        self.assertEqual(lab.find_pause(y), (100, 780, 900, 2560))
        slow, how = lab.shape(y, "calm", "tense")
        self.assertEqual(how, dict(breathMs=780, answerMs=900, adjustmentMs=280))
        self.assertEqual(lab.find_pause(slow), (100, 780, 1180, 2840))
        np.testing.assert_array_equal(np.sign(y[:780*24]), np.sign(slow[:780*24]))
        np.testing.assert_array_equal(np.sign(y[900*24:]), np.sign(slow[1180*24:]))
        fast, how = lab.shape(slow, "lively", "excited")
        self.assertEqual(how["adjustmentMs"], -170)
        # A 170 ms cut puts both edges halfway inside 20 ms analysis
        # blocks. The detected active range includes those two blocks.
        self.assertEqual(lab.find_pause(fast), (100, 780, 1000, 2680))
        np.testing.assert_array_equal(np.sign(y[900*24:]), np.sign(fast[1010*24:]))

    def test_no_shaping_when_only_the_second_pause_is_audible(self):
        np = base.np
        y = np.concatenate([self.tone(1200), np.zeros(280*24), self.tone(900)])
        self.assertIsNone(lab.find_pause(y))
        z, change = lab.shape(y, "lively", "excited")
        self.assertIsNone(change)
        self.assertIs(z, y)

    def test_no_cut_or_tonal_change_without_a_safe_gap(self):
        y = self.tone(2400)
        z, meta = lab.shape(y, "warm", "excited")
        self.assertIsNone(meta)
        self.assertIs(y, z)
        self.assertIs(lab.adjust_gap(y, 700, 765, 500), y)
        # A 200 ms breath at -42 dB is too loud to edit despite a pause.
        y[700*24:900*24] = .008
        self.assertEqual(lab.find_pause(y), (0, 700, 900, 2400))
        self.assertIs(lab.adjust_gap(y, 700, 900, 500), y)
        y[760*24:776*24] = 0
        self.assertIs(lab.adjust_gap(y, 700, 900, 500), y)
        y[760*24:860*24] = 0
        z = lab.adjust_gap(y, 700, 900, 50)
        self.assertTrue(0 < len(y)-len(z) < 100*24)
        base.np.testing.assert_array_equal(y[:760*24], z[:760*24])
        base.np.testing.assert_array_equal(y[860*24:], z[-1540*24:])

    def test_shared_gain_respects_peak_and_rejects_duplicate_performances(self):
        np = base.np
        roles = r.SAMPLES["axes"][:2]

        def tracks(folder, role, seed, bank):
            i = roles.index(role)
            quiet = np.zeros(300*24)
            old = np.concatenate([self.tone(700,140+i*20), quiet, self.tone(1400,165)])
            new = np.concatenate([self.tone(700,195), quiet, self.tone(1400,180+i*30)])
            if i == 0:
                old *= .2
                old[50*24] = .4
            return old, new, {"sourceSha256":str(i)*64}

        with patch.object(voices, "bank", return_value=[]), patch.object(lab, "sources", side_effect=tracks):
            data, media = lab.data_for(None, lab.settings({}), roles)
        self.assertEqual(len(media), 4)
        self.assertLess(data["targetLufs"], base.mix.TARGET)
        for row in data["rows"]:
            for side in ("baseline", "whole"):
                take = row[side]
                self.assertLessEqual(abs(take["lufs"]-data["targetLufs"]), .101)
                self.assertLessEqual(take["estimatedTruePeakDb"], base.mix.CEILING)
                self.assertEqual(take["answerMs"], 1000)
                self.assertGreater(take["pitch"]["voicedFrames"], 40)
                self.assertEqual(lab.sha(base64.b64decode(media[take["sha256"]])), take["sha256"])
        with patch.object(voices, "bank", return_value=[]), \
                patch.object(lab, "sources", return_value=tracks(None,roles[0],0,None)), \
                self.assertRaisesRegex(ValueError, "同一份"):
            lab.data_for(None, lab.settings({}), roles)


if __name__ == "__main__":
    unittest.main()
