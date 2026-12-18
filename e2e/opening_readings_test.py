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
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import wave

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/"server/scripts"))
try:
    import delivery_lab as delivery
    import opening_compare as lab
finally:
    sys.path.pop(0)

r, base, voices = lab.readings, lab.compare, lab.challenge
pilot = r.pilot


class Readings(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="mc-open-"))).resolve()
        self.enterContext(patch.object(base, "ARTIFACTS", self.root))
        self.enterContext(patch.object(pilot, "ARTIFACTS", self.root))
        self.folder = self.root/"opening-readings-03"
        self.out = self.root/"opening-lab-01"
        self.role = "male_host/lively/tense"

    def check_recovery(self, out, build, filename, *, resume=False):
        replace = os.replace
        before = set(self.root.iterdir())

        def fail_replace(src, dest):
            self.assertEqual(Path(src).parent, dest.parent)
            stage = Path(src) if dest == out else dest.parent
            self.assertEqual(stage.parent, out.parent)
            self.assertTrue(stage.name.startswith(f".{out.name}.stage-"))
            if dest.name == target:
                raise error
            replace(src, dest)

        for target, error in [(filename, OSError("write failed")), (out.name, KeyboardInterrupt())]:
            with self.subTest(target=target), patch.object(os, "replace", fail_replace):
                with self.assertRaises(type(error)):
                    build()
                self.assertFalse(out.exists())
                self.assertEqual(set(self.root.iterdir()), before)
        build()
        if resume:
            sentinel = out/"takes"/"existing"
            sentinel.write_bytes(b"take")
            build()
            self.assertEqual(sentinel.read_bytes(), b"take")
        else:
            snapshot = {p.name:p.read_bytes() for p in out.iterdir()}
            with self.assertRaises(ValueError):
                build()
            self.assertEqual(snapshot, {p.name:p.read_bytes() for p in out.iterdir()})
        self.assertEqual(set(self.root.iterdir()), before | {out})

    def test_resume_after_second_take_failure(self):
        roles = [self.role, "male_host/lively/happy"]
        anchor = self.root/"anchor.wav"
        replace = os.replace
        second = pilot.prefix(r.job_for(roles[1]))

        def synthesize(command, *, cwd, stdout, **kwargs):
            self.assertEqual(cwd.parent.parent, folder)
            self.assertTrue(cwd.parent.name.startswith(".takes-stage-"))
            if failure == "cli" and cwd.name.startswith(second):
                stdout.write(b"failed synthesis")
                return SimpleNamespace(returncode=1)
            with wave.open(str(cwd/"raw.wav"), "wb") as wav:
                wav.setparams((1, 2, 48000, 0, "NONE", ""))
                wav.writeframes(b"\0\0"*96000)
            return SimpleNamespace(returncode=0)

        def promote(src, dest):
            if dest.parent == work and dest.name.startswith(second):
                raise failure
            replace(src, dest)

        self.enterContext(patch.object(voices, "verified_anchor", return_value=anchor))
        self.enterContext(patch.object(pilot, "verify_assets", return_value=voices.CLI_SHA))
        self.enterContext(patch.object(r, "_drive_type", return_value=3))
        emit = self.enterContext(patch.object(pilot, "emit"))
        render = self.enterContext(patch.object(pilot, "render", wraps=pilot.render))
        self.enterContext(patch.object(subprocess, "run", synthesize))
        for index, failure in enumerate(("cli", OSError("promotion"), KeyboardInterrupt())):
            with self.subTest(failure=failure):
                folder = self.root/f"opening-readings-{index:02d}"
                work = folder/"takes"
                expected = ValueError if failure == "cli" else type(failure)
                with patch.object(os, "replace", promote), self.assertRaises(expected):
                    r.render(folder, roles, r.SEED)
                first, run = r.read_take(folder, roles[0])
                self.assertEqual(list(work.iterdir()), [first])
                self.assertFalse(list(folder.glob(".takes-stage-*")))
                if failure == "cli":
                    logs = list((folder/"failed-takes").glob("*/cli.log"))
                    self.assertEqual([log.read_bytes() for log in logs], [b"failed synthesis"])

                failure = None
                render.reset_mock()
                emit.reset_mock()
                r.render(folder, roles, r.SEED)
                render.assert_called_once()
                self.assertEqual(render.call_args.args[2], r.job_for(roles[1]))
                emit.assert_any_call(dict(status="reused", take=first.name, sha256=run["sha256"]))
                self.assertEqual(r.read_take(folder, roles[0]), (first, run))
                path, new = r.read_take(folder, roles[1])
                self.assertEqual(new["flags"], pilot.command(r.job_for(roles[1]), path, anchor))
                self.assertEqual(set(work.iterdir()), {first, path})
                self.assertFalse(list(folder.glob(".takes-stage-*")))

    def test_mapped_drive_rejected_before_artifact_access(self):
        root = Path("Z:/artifacts")
        folder = root/self.folder.name
        out = root/"delivery-lab-02"
        with (patch.object(r, "_drive_type", return_value=4) as opening_drive,
              patch.object(delivery, "_drive_type", return_value=4) as delivery_drive):
            for check in (lambda: r.destination(folder), lambda: r.read_take(folder, self.role),
                          lambda: lab.path_for(root/self.out.name, "opening-lab"),
                          lambda: delivery.build(out, [], []), lambda: delivery.verified_automatic(out)):
                with self.assertRaisesRegex(ValueError, "網路磁碟機"):
                    check()
            for drive in (opening_drive, delivery_drive):
                drive.assert_called_with("Z:\\")
        for module in (r, delivery):
            with patch.object(module, "_drive_type", return_value=3):
                module._reject_remote_drive(root)
                with self.assertRaisesRegex(ValueError, "網路磁碟機"):
                    module._reject_remote_drive(r"\\server\share\artifacts")
        with patch.object(r, "_drive_type", return_value=3):
            self.assertEqual(r.destination(self.folder), self.folder)
            self.assertEqual(lab.path_for(self.out, "opening-lab"), self.out)

    def test_atomic_readings_initialization_and_resume(self):
        take = (Path("take"), dict(sha256="a"*64, durationSec=2, elapsedSec=3))
        with (patch.object(voices, "verified_anchor"), patch.object(pilot, "emit"),
              patch.object(pilot, "verify_assets", return_value=voices.CLI_SHA),
              patch.object(r, "read_take", return_value=take)):
            self.check_recovery(self.folder, lambda: r.render(self.folder, [self.role], r.SEED),
                                "synthetic.only", resume=True)
        self.assertEqual((self.folder/"synthetic.only").read_bytes(), r.MARKER)

    def test_atomic_comparison_and_study(self):
        with patch.object(lab, "create"):
            data, media = self.fake_comparison()
        seeds = lab.settings({})
        self.check_recovery(self.out, lambda: lab.create(self.folder, self.out, seeds), "metrics.json")
        self.assertEqual(lab.verified(self.out)["count"], len(r.ROLES))
        study = self.root/"opening-study-01"
        roles = r.SAMPLES["first"]
        rows = [data["rows"][list(r.ROLES).index(role)] for role in roles]
        with patch.object(lab, "data_for", return_value=(dict(data, rows=rows), media)):
            self.check_recovery(study, lambda: lab.create(self.folder, study, seeds, "first"), "metrics.json")
        self.assertEqual(json.loads((study/"metrics.json").read_bytes())["data"]["rows"], rows)
        for role, row in zip(roles, rows, strict=True):
            wav = study/(role.replace("/", "-")+".wav")
            self.assertEqual(wav.read_bytes(), base64.b64decode(media[row["whole"]["sha256"]]))
        with self.assertRaises(ValueError):
            lab.verified(study)

    def test_atomic_delivery_automatic(self):
        out = self.root/"delivery-lab-02"
        source = self.root/"expressive-challenge-01"
        scene = next(iter(voices.AUTOMATIC))
        key = ("male_host", scene)
        clip = dict(kind="whole", sha256="a"*64, durationMs=2000, sourceSha256="b"*64,
                    jobSha256="c"*64, seed=76, anchorSha256="d"*64, lufs=-23, estimatedTruePeakDb=-6)

        def match(pair, text, clips, media):
            media[clip["sha256"]] = "YQ=="
            return dict(scene=scene, text=text, versions=[{}, clip])

        def collect(folders, pairs, scenes):
            return {key:(r.LINE, [], "e"*64)} if folders else {}

        with (patch.object(delivery.base, "ART", self.root), patch.object(base, "audio_tools"),
              patch.object(delivery, "_drive_type", return_value=3),
              patch.object(base, "mix", SimpleNamespace(CEILING=-1, SR=48000), create=True),
              patch.object(base, "match_audio", match), patch.object(delivery, "collect", collect),
              patch.object(sys, "stdout", io.StringIO())):
            self.check_recovery(out, lambda: delivery.build(out, [], [], [source]), "metrics.json")
            self.assertEqual(delivery.verified_automatic(out)["clips"][0]["text"], r.LINE)
        self.assertEqual(json.loads((out/"automatic-sources.json").read_text("utf-8")), [source.name])
        for name in ("index.html", "metrics.json"):
            self.assertIn(r.LINE, (out/name).read_text("utf-8"))

    def test_atomic_file_sync_failure_and_retry_limits(self):
        dest = self.root/"test"
        for module in (r, delivery):
            with patch.object(os, "fsync", side_effect=ValueError), self.assertRaises(ValueError):
                module._write_bytes_atomic(dest, b"x")
            self.assertEqual(list(self.root.iterdir()), [])
            with patch.object(module.time, "sleep"), patch.object(os, "replace") as replace:
                replace.side_effect = [PermissionError(), None]
                module._replace_with_retry(dest, dest)
                self.assertEqual(replace.call_count, 2)
                replace.reset_mock()
                replace.side_effect = PermissionError()
                with self.assertRaises(PermissionError):
                    module._replace_with_retry(dest, dest)
                self.assertEqual(replace.call_count, 4)

    def test_concurrent_publication_preserves_winner(self):
        def populate(stage):
            (stage/"file").write_bytes(b"new")
            self.out.mkdir()
            (self.out/"file").write_bytes(b"old")

        self.assertFalse(r._publish_staged_dir(self.out, populate, allow_existing=True))
        for module in (r, delivery):
            with self.assertRaisesRegex(ValueError, "exists"):
                module._publish_staged_dir(self.out, lambda stage: None, exists_message="exists")
        self.assertEqual((self.out/"file").read_bytes(), b"old")
        self.assertEqual(list(self.root.iterdir()), [self.out])

    @unittest.skipUnless(os.name == "nt", "Windows drives")
    def test_cross_drive_outputs_rejected(self):
        other = Path("D:/" if self.root.drive.upper() == "C:" else "C:/")
        with self.assertRaises(ValueError):
            r.destination(other/self.folder.name)
        with self.assertRaises(ValueError):
            lab.create(self.folder, other/self.out.name, {})
        with patch.object(delivery.base, "ART", self.root), self.assertRaises(ValueError):
            delivery.build(other/"delivery-lab-02", [], [], [self.folder])

    def test_utf8_stdio_with_redirection(self):
        for module in (r, delivery):
            for streams in ([io.StringIO(), io.StringIO()],
                            [io.TextIOWrapper(io.BytesIO(), encoding="ascii") for _ in range(2)]):
                with patch.object(sys, "stdout", streams[0]), patch.object(sys, "stderr", streams[1]):
                    module._configure_utf8_stdio()
                    for stream in streams:
                        print(r.LINE, file=stream, end="", flush=True)
                        value = stream.getvalue() if isinstance(stream, io.StringIO) else stream.buffer.getvalue().decode()
                        self.assertEqual(value, r.LINE)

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
        lab.offline_audio_utils.audio_tools()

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
