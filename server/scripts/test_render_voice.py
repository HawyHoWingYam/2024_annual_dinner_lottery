"""Disposable synthetic rendering jobs. Never import VoxCPM or use any real model."""
import argparse
import contextlib
import errno
import io
import sys
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import MagicMock, patch
import wave

if __package__:
    from . import render_voice as render
else:
    import render_voice as render


load_real_engine = render.load_engine


class FakeEngine:
    rate = 16000

    @staticmethod
    def synthesize(text, instruction, key, ref=None):
        token = render.sha((text+instruction+key).encode())
        return bytes.fromhex(token)*200

    concatenate = staticmethod(b"".join)

    @staticmethod
    def write_wav(file, signal):
        with file.open("xb") as stream, wave.open(stream,"wb") as wav:
            wav.setparams((1,2,16000,0,"NONE",""))
            wav.writeframes(signal)


class RenderVoiceTest(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory(prefix="TEST-render-"))
        self.root = Path(tmp).resolve()
        self.work = self.root/"work"
        self.work.mkdir()
        (self.work/"takes").mkdir()
        self.config = self.root/"config.json"
        self.config.write_bytes(b'{"fixture":true}')
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.engine = self.enterContext(patch.object(render,"load_engine",return_value=FakeEngine()))
        self.rows = []
        for voice in ("female_lively","male_host"):
            self.rows.append(dict(takeId=render.sha(voice.encode()), voiceId=voice, personality="warm", emotion="happy",
                                  instruction="香港粵語，測試",text="你好 Test",
                                  chunks=[dict(lang="yue",text="你好"),dict(lang="en",text="Test")]))
        (self.work/"jobs.json").write_bytes(b'{"fixture":true}')
        (self.work/"render.json").write_bytes(json.dumps(self.rows).encode())
        self.marker = self.work/"render-origin.json"
        render.write_json(self.marker,dict(format="voice-render-1",renderId="a"*32,model="fixture",batch=None,
            jobsSha256=render.sha((self.work/"jobs.json").read_bytes()),
            renderSha256=render.sha((self.work/"render.json").read_bytes())))

    def invoke(self, **kwargs):
        args = dict(work=self.work,model_dir=self.root,dry_run=False,seed=42,split_languages=False,
                    limit=None,anchors_only=False,device="cpu")
        render.run(argparse.Namespace(**{**args,**kwargs}))

    def files(self, index):
        take = self.rows[index]["takeId"]
        return self.work/"takes"/(take+".wav"), self.work/"render-receipts"/(take+".json")

    def test_atomic_json_lock_retries_and_cleanup(self):
        path = self.root/"replace.json"
        original = os.replace
        errors = [PermissionError(errno.EACCES, "busy"), OSError(errno.EBUSY, "busy")]
        for code in (5, 32):
            error = OSError("locked")
            error.winerror = code
            errors.append(error)

        def replace(src, dst):
            if errors:
                raise errors.pop(0)
            original(src, dst)

        with patch.object(os, "replace", replace), patch.object(render.time, "sleep") as sleep:
            render.write_json_atomic(path, {"ok": True})
            self.assertEqual(sleep.call_count, 4)
        with patch.object(os, "replace", side_effect=PermissionError()), patch.object(render.time, "sleep"):
            with self.assertRaises(PermissionError):
                render.write_json_atomic(path, {})
        self.assertEqual(json.loads(path.read_bytes()), {"ok": True})
        self.assertFalse(list(self.root.glob("*.tmp")))

    def test_exclusive_json_publication(self):
        path = self.root/"new.json"
        with self.assertRaises(ValueError):
            render.write_json(path, [float("nan")])
        self.assertFalse(path.exists())
        with patch.object(render, "_publish_exclusive", wraps=render._publish_exclusive) as publish:
            render.write_json(path, [1])
            publish.assert_called_once()
        with self.assertRaises(FileExistsError):
            render.write_json(path, [2])
        self.assertEqual(path.read_bytes(), b"[1]")
        self.assertFalse(list(self.root.glob("*.tmp")))
        link = self.root/"dangling.json"
        try:
            link.symlink_to(self.root/"absent")
        except OSError:
            # Creating symlinks can require Developer Mode on Windows.
            with patch.object(Path, "is_symlink", return_value=True):
                with self.assertRaises(FileExistsError):
                    render.write_json(link, {})
        else:
            with self.assertRaises(FileExistsError):
                render.write_json(link, {})

    def fake_modules(self):
        modules = {key: MagicMock() for key in ("numpy", "soundfile", "voxcpm")}
        self.enterContext(patch.dict(sys.modules, modules))
        self.enterContext(patch.dict(os.environ))
        self.args = argparse.Namespace(model_dir=self.root, device="cpu")
        factory = modules["voxcpm"].VoxCPM.from_pretrained
        factory.return_value.tts_model.sample_rate = 16000
        return factory, modules["soundfile"]

    def test_wav_publication_and_cleanup(self):
        _, sf = self.fake_modules()
        engine = load_real_engine(self.args)
        path = self.root/"test.wav"

        @contextlib.contextmanager
        def soundfile(tmp, **options):
            self.assertEqual(options["subtype"], "PCM_16")
            self.assertEqual(tmp.parent, path.parent)
            self.assertFalse(path.exists())
            with tmp.open("wb") as out:
                yield out
                if out.tell() == 1:
                    raise OSError("interrupted")

        sf.SoundFile.side_effect = soundfile
        with self.assertRaises(OSError):
            engine.write_wav(path, b"x")
        self.assertFalse(path.exists())
        engine.write_wav(path, b"audio")
        with self.assertRaises(FileExistsError):
            engine.write_wav(path, b"other")
        self.assertEqual(path.read_bytes(), b"audio")
        self.assertFalse(list(self.root.glob("*.tmp")))

    def test_offline_model_paths(self):
        for value in ("https://example.invalid/model", r"\\host\share", self.root/"missing", self.work):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "Offline"):
                self.invoke(model_dir=value)

    def test_offline_dependencies_and_private_generation(self):
        factory, _ = self.fake_modules()
        for name in ("numpy", "soundfile", "voxcpm"):
            with patch.dict(sys.modules, {name: None}), self.assertRaisesRegex(RuntimeError, name):
                load_real_engine(self.args)
        factory.side_effect = FileNotFoundError()
        with self.assertRaisesRegex(RuntimeError, "local assets"):
            load_real_engine(self.args)
        factory.side_effect = None
        engine = load_real_engine(self.args)
        self.assertTrue(factory.call_args.kwargs["local_files_only"])
        for key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY"):
            self.assertEqual(os.environ[key], "1")
        self.assertIn("MODELSCOPE_CACHE", os.environ)
        def fail_generation(**kwargs):
            print(kwargs["text"])
            print(kwargs["text"], file=sys.stderr)
            raise RuntimeError(kwargs["text"])

        factory.return_value.generate.side_effect = fail_generation
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            with self.assertRaises(RuntimeError) as caught:
                engine.synthesize("PRIVATE", "instruction", "key")
        self.assertNotIn("PRIVATE", str(caught.exception) + output.getvalue())

    def test_malformed_plan_and_origin(self):
        for value in ([None], [{}], [{**self.rows[0], "chunks": [None]}], [{**self.rows[0], "voiceId": []}]):
            render.write_json_atomic(self.work/"render.json", value)
            with self.assertRaises(ValueError):
                render.plan(self.work)
        for value in ([], {}, {"format": "voice-render-1", "renderId": 1, "batch": None}):
            render.write_json_atomic(self.marker, value)
            with self.assertRaises(ValueError):
                render.origin(self.work)

    def test_seeded_whole_and_split_resume(self):
        for split in (False, True):
            outputs = []
            for seed in (1, 2):
                work = self.root/f"fixture-{split}-{seed}"
                shutil.copytree(self.work, work)
                opts = dict(work=work, seed=seed, split_languages=split)
                with patch.object(FakeEngine, "synthesize", wraps=FakeEngine.synthesize) as synth:
                    self.invoke(**opts)
                    keys = [call.args[2] for call in synth.call_args_list]
                    expected = [f"{row['voiceId']}:{seed}" for row in self.rows]
                    for row in self.rows:
                        take = row["takeId"]
                        expected.extend([f"{take}:0:{seed}", f"{take}:1:{seed}"] if split else [f"{take}:{seed}"])
                    self.assertEqual(keys, expected)
                    wav = work/"takes"/self.files(0)[0].name
                    outputs.append(wav.read_bytes())
                    synth.reset_mock()
                    self.invoke(**opts)
                    synth.assert_not_called()
                    self.assertEqual(outputs[-1], wav.read_bytes())
            self.assertNotEqual(*outputs)

    def test_reject_tampered_segments(self):
        self.invoke(split_languages=True)
        path = self.files(0)[0].with_suffix(".segments.json")
        for value in ({"sha256": "wrong"}, [], None):
            render.write_json_atomic(path, value)
            with self.assertRaisesRegex(ValueError, "Unverified"):
                self.invoke(split_languages=True)

    def test_resume_interrupted_receipt_directory_creation(self):
        receipts = self.work/"render-receipts"
        mkdir = Path.mkdir

        def interrupt(path, *args, **kwargs):
            if path == receipts:
                raise KeyboardInterrupt
            mkdir(path, *args, **kwargs)

        with patch.object(Path, "mkdir", interrupt), self.assertRaises(KeyboardInterrupt):
            self.invoke()
        self.assertTrue(render.origin(self.work)["batch"])
        self.assertFalse(receipts.exists())
        self.invoke()
        for index in range(len(self.rows)):
            for path in self.files(index):
                self.assertTrue(path.is_file())

    def test_missing_receipts_with_existing_output(self):
        self.invoke(anchors_only=True)
        wav, proof = self.files(0)
        proof.parent.rmdir()
        for path in (wav, wav.with_suffix(".segments.json")):
            FakeEngine.write_wav(path, b"ab")
            with self.assertRaisesRegex(ValueError, "Unverified"):
                self.invoke()
            self.assertFalse(proof.parent.exists())
            path.unlink()

    def test_receipts_without_batch(self):
        receipts = self.work/"render-receipts"
        receipts.mkdir()
        with self.assertRaisesRegex(ValueError, "Incomplete rendering batch"):
            self.invoke()
        receipts.rmdir()
        receipts.touch()
        with self.assertRaisesRegex(ValueError, "Incomplete rendering batch"):
            self.invoke()
        self.engine.assert_not_called()

    def assert_no_take_outputs(self):
        for directory in ("takes", "render-receipts"):
            self.assertEqual(list((self.work/directory).iterdir()), [])
        self.assertEqual(list(self.work.rglob("*.tmp")), [])

    def test_receipt_failure_rolls_back_measured_take(self):
        self.invoke(anchors_only=True, split_languages=True)
        wav, proof = self.files(0)
        sidecar = wav.with_suffix(".segments.json")
        publish = render._publish_exclusive

        def fail_receipt(tmp, target):
            if target == proof:
                self.assertTrue(wav.is_file() and sidecar.is_file())
                if isinstance(error, KeyboardInterrupt):
                    publish(tmp, target)
                raise error
            publish(tmp, target)

        for error in (KeyboardInterrupt(), OSError("disk full")):
            with patch.object(render, "_publish_exclusive", fail_receipt), self.assertRaises(type(error)):
                self.invoke(split_languages=True)
            self.assert_no_take_outputs()
        self.invoke(split_languages=True)
        self.assertTrue(all(path.is_file() for path in (wav, sidecar, proof)))

    def test_rollback_preserves_competing_receipt(self):
        self.invoke(anchors_only=True)
        wav, proof = self.files(0)
        publish = render._publish_exclusive

        def compete(tmp, target):
            if target == proof:
                target.write_bytes(b"other")
            publish(tmp, target)

        with patch.object(render, "_publish_exclusive", compete), self.assertRaises(FileExistsError):
            self.invoke()
        self.assertFalse(wav.exists())
        self.assertEqual(proof.read_bytes(), b"other")
        self.assertFalse(list(self.work.rglob("*.tmp")))

    def test_changed_anchor_before_publication(self):
        self.invoke(anchors_only=True, split_languages=True)
        ref = self.work/"anchors/female_lively.wav"
        original = ref.read_bytes()
        write = FakeEngine.write_wav

        def tamper(path, signal):
            write(path, signal)
            ref.write_bytes((self.work/"anchors/male_host.wav").read_bytes())

        with patch.object(FakeEngine, "write_wav", side_effect=tamper), \
                patch.object(render, "_publish_exclusive") as publish:
            with self.assertRaisesRegex(ValueError, "reference changed"):
                self.invoke(split_languages=True)
            publish.assert_not_called()
        self.assert_no_take_outputs()
        ref.write_bytes(original)
        self.invoke(split_languages=True)

    def test_interrupt_low_level_writers(self):
        _, sf = self.fake_modules()
        engine = load_real_engine(self.args)
        with patch.object(json, "dump", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            render.write_json(self.root/"new.json", {})
        sf.SoundFile.side_effect = KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt):
            engine.write_wav(self.root/"new.wav", b"audio")
        self.assertFalse(list(self.root.glob("*.tmp")))
        self.assertFalse((self.root/"new.json").exists())
        self.assertFalse((self.root/"new.wav").exists())

    def test_invalid_wav_payloads(self):
        def recording(channels=1, width=2, rate=16000, samples=b"abcd"):
            stream = io.BytesIO()
            with wave.open(stream, "wb") as wav:
                wav.setparams((channels, width, rate, 0, "NONE", ""))
                wav.writeframes(samples)
            return stream.getvalue()

        path = self.root/"test.wav"
        floats = recording(width=4, samples=b"\x00\x00\xc0\x7f")
        for name, data in {
            "garbage": b"not audio", "header": recording()[:18],
            "truncated": recording()[:-2], "partial sample": recording(samples=b"abc"),
            "empty": recording(samples=b""), "silent": recording(samples=bytes(8)),
            "stereo": recording(channels=2), "8-bit": recording(width=1),
            "24-bit": recording(width=3, samples=b"abc"),
            "float": floats[:20] + b"\x03\x00" + floats[22:],
            "low rate": recording(rate=7999), "high rate": recording(rate=96001),
        }.items():
            path.write_bytes(data)
            with self.subTest(name=name), self.assertRaises(ValueError):
                render.audio_sha(path)
        for rate in (8000, 16000, 44100, 96000):
            path.write_bytes(recording(rate=rate))
            self.assertEqual(render.audio_sha(path), render.sha(path.read_bytes()))

    def test_invalid_existing_anchor_before_claim(self):
        ref = self.work/"anchors/female_lively.wav"
        ref.parent.mkdir()
        FakeEngine.write_wav(ref, b"abcd")
        ref.write_bytes(ref.read_bytes()[:-2])
        with patch.object(FakeEngine, "synthesize") as synth, self.assertRaises(ValueError):
            self.invoke()
        synth.assert_not_called()
        self.assertIsNone(render.origin(self.work)["batch"])
        self.assertFalse((self.work/"render-receipts").exists())

    def test_failed_anchor_write_and_retry(self):
        def partial(path, signal):
            path.write_bytes(b"partial")
            if error:
                raise error

        for error in (KeyboardInterrupt(), OSError("disk full"), None):
            with patch.object(FakeEngine, "write_wav", side_effect=partial), \
                    self.assertRaises(type(error) if error else ValueError):
                self.invoke()
            self.assertEqual(list((self.work/"anchors").iterdir()), [])
            self.assertIsNone(render.origin(self.work)["batch"])
        self.invoke()
        self.assertTrue(self.files(1)[1].is_file())

    def test_corrupt_staged_take(self):
        self.invoke(anchors_only=True)
        with patch.object(FakeEngine, "write_wav", side_effect=lambda path, signal: path.write_bytes(b"bad")), \
                self.assertRaises(ValueError):
            self.invoke()
        self.assert_no_take_outputs()
        self.invoke()
        self.assertTrue(self.files(1)[1].is_file())

    def test_retry_failed_origin_claim(self):
        with patch.object(render, "write_json_atomic", side_effect=PermissionError()):
            with self.assertRaises(PermissionError):
                self.invoke()
        self.assertFalse((self.work/"render-receipts").exists())
        self.invoke()
        self.assertTrue(self.files(0)[1].exists())

    @unittest.skipUnless(shutil.which("node"), "Node required")
    def test_node_soundboard_prebake(self):
        script = r"""
const assert = require("node:assert/strict");
const fs = require("node:fs");
const api = require("./prebake_tts");
const { SOUNDBOARD_PRESETS } = require("../speechPlan");
const report = process.argv[1] + "/report.json";
const lock = code => Object.assign(new Error("PRIVATE"), {code});
async function check() {
  for (const args of [["--bad"], ["--voices", "unknown"], ["--concurrency", "0"],
                      ["--timeout-ms", "1.5"], ["--cache"]]) assert.throws(() => api.parseArgs(args));
  const opts = api.parseArgs(["--voices", "male_host,male_host", "--concurrency", "1", "--report", report]);
  assert.deepEqual(opts.voiceIds, ["male_host"]);
  assert.equal(SOUNDBOARD_PRESETS.length, 6);
  for (const p of SOUNDBOARD_PRESETS) api.validateExternalTtsPreset(p);
  const first = SOUNDBOARD_PRESETS[0];
  for (const text of ["FT Grand Prize", "Guest PT ticketNo", "Winner PRIVATE"])
    assert.throws(() => api.validateExternalTtsPreset({...first, text}));
  assert.throws(() => api.validateExternalTtsPreset({...first, clipKey: "award"}));
  let tries = 0;
  const delays = [];
  api.writeFileAtomicSync(report, "old", {
    sleepMs: ms => delays.push(ms),
    renameSync(src, dst) {
      if (++tries < 3) throw lock(tries === 1 ? "EPERM" : "EBUSY");
      fs.renameSync(src, dst);
    }
  });
  assert.deepEqual(delays, [20, 40]);
  assert.throws(() => api.writeFileAtomicSync(report, "bad", {
    retries: 0, renameSync() { throw lock("EACCES"); }
  }));
  assert.equal(fs.readFileSync(report, "utf8"), "old");
  const cache = new Set(), logs = [];
  let calls = 0, closed = 0, disconnected = false;
  const tts = {
    resolveCachedClip: job => cache.has(job.clipKey),
    async synthesizeToCache(job) {
      calls++;
      if (disconnected) throw lock("ENOTFOUND");
      if (calls === 1) throw lock("EBUSY");
      assert(SOUNDBOARD_PRESETS.some(p => job.clipKey === "soundboard_" + p.id && job.text === p.text));
      cache.add(job.clipKey);
    },
    close() { closed++; }
  };
  const run = extra => api.runPrebake({...opts, ...extra}, {tts, log: msg => logs.push(msg)});
  assert.equal((await run({dryRun: true})).missingCount, 6);
  const offline = await run({offline: true});
  assert(!offline.ok && logs.some(line => /Offline.*cache/.test(line)));
  assert.equal(calls, 0);
  assert.equal((await run()).synthesizedCount, 6);
  assert.equal(calls, 7);
  calls = 0;
  const cached = await run();
  assert.equal(cached.cachedCount, 6);
  assert.equal(calls, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(report)), cached);
  cache.clear();
  cache.add("soundboard_welcome");
  disconnected = true;
  const failed = await run();
  assert(failed.offlineDetected && !failed.ok);
  assert.equal(failed.cachedCount, 1);
  assert.equal(calls, 1);
  assert.equal(closed, 5);
  assert(!logs.join("").includes("PRIVATE"));
  assert(!fs.readFileSync(report, "utf8").includes("PRIVATE"));
  assert(!fs.readdirSync(process.argv[1]).some(name => name.includes(".tmp-")));
}
check().catch(err => { console.error(err); process.exitCode = 1; });
"""
        result = subprocess.run(["node", "-e", script, str(self.root)], cwd=Path(__file__).parent,
                                capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", "replace"))

    def test_incremental_resume_and_locked_settings(self):
        self.invoke(dry_run=True)
        self.engine.assert_not_called()
        self.invoke(anchors_only=True)
        self.assertFalse(self.files(0)[0].exists())
        self.invoke(limit=1)
        wav, proof = self.files(0)
        before = wav.read_bytes(),proof.read_bytes(),self.marker.read_bytes()
        self.assertFalse(self.files(1)[0].exists())
        receipt = json.loads(before[1])
        self.assertEqual(receipt["sha256"],render.sha(before[0]))
        self.assertEqual(receipt["batchSha256"],render.sha(before[2]))
        self.assertEqual(receipt["textSha256"],render.sha(self.rows[0]["text"].encode()))
        self.assertNotIn("text",receipt)
        self.engine.reset_mock()
        self.invoke(dry_run=True)
        for change in (dict(seed=44),dict(split_languages=True)):
            with self.assertRaises(ValueError):
                self.invoke(**change)
        old = self.config.read_bytes()
        self.config.write_bytes(b"{}")
        with self.assertRaises(ValueError):
            self.invoke()
        with self.assertRaises(ValueError):
            self.invoke(dry_run=True)
        self.config.write_bytes(old)
        self.engine.assert_not_called()
        self.invoke()
        self.invoke()
        self.engine.assert_called_once()
        self.assertTrue(self.files(1)[1].is_file())
        self.assertEqual((wav.read_bytes(),proof.read_bytes(),self.marker.read_bytes()),before)

    def test_split_timing_and_swapped_audio_or_references(self):
        self.invoke(split_languages=True)
        wav, proof = self.files(0)
        old = wav.read_bytes()
        timing = json.loads(wav.with_suffix(".segments.json").read_bytes())
        self.assertEqual([s["lang"] for s in timing["segments"]],["yue","en"])
        self.assertEqual(timing["sha256"],render.sha(old))
        self.engine.reset_mock()
        for a,b in ((wav,self.files(1)[0]), (proof,self.files(1)[1]),
                    (self.work/"anchors/female_lively.wav",self.work/"anchors/male_host.wav")):
            original = a.read_bytes()
            a.write_bytes(b.read_bytes())
            with self.assertRaises(ValueError):
                self.invoke(split_languages=True)
            a.write_bytes(original)
        proof.unlink()
        with self.assertRaises(ValueError):
            self.invoke(split_languages=True)
        self.engine.assert_not_called()
        self.assertEqual(wav.read_bytes(),old)

    def test_missing_batch_is_not_an_old_workspace(self):
        self.invoke(limit=1)
        self.marker.unlink()
        self.engine.reset_mock()
        with self.assertRaises(ValueError):
            self.invoke(dry_run=True)
        with self.assertRaises(ValueError):
            self.invoke()
        self.engine.assert_not_called()

    def test_changed_plan_or_untracked_existing_audio_before_model(self):
        for name in ("jobs.json","render.json"):
            path = self.work/name
            original = path.read_bytes()
            path.write_bytes(original+b" ")
            with self.assertRaises(ValueError):
                self.invoke()
            path.write_bytes(original)
        wav,_ = self.files(0)
        wav.write_bytes(b"test placeholder")
        with self.assertRaises(ValueError):
            self.invoke()
        self.assertEqual(wav.read_bytes(),b"test placeholder")
        self.engine.assert_not_called()

    def test_legacy_plan_never_becomes_silently_verified(self):
        self.marker.unlink()
        self.invoke(dry_run=True)
        with self.assertRaisesRegex(ValueError,"Legacy"):
            self.invoke()
        self.engine.assert_not_called()

    @unittest.skipUnless(os.environ.get("ONIGIRI_RENDER_BRIDGE_TEST")=="1" and shutil.which("node"),
                         "Optional local cross-language fixture")
    def test_node_prepare_python_receipts_node_coverage(self):
        cli = Path(__file__).with_name("voice_pack.js")
        def node(*args):
            result = subprocess.run(["node",str(cli),*args],capture_output=True,check=True,timeout=30)
            return json.loads(result.stdout)
        work = self.root/"node-fixture"
        node("prepare","--fixture","--version","test-only","--model","fixture-v1","--out",str(work))
        self.invoke(work=work,limit=2)
        check = lambda:node("coverage","--work",str(work))
        self.assertEqual(check()["totals"]["sourceMatched"],2)
        self.invoke(work=work)
        report = check()
        self.assertEqual(report["totals"]["sourceMatched"],report["uniqueTakes"])
        self.assertEqual(report["totals"]["approved"],0)
        jobs = json.loads((work/"render.json").read_bytes())
        female, male = [work/"takes"/(r["takeId"]+".wav") for r in jobs
                        if r["text"] == jobs[0]["text"]]
        left,right = female.read_bytes(),male.read_bytes()
        female.write_bytes(right)
        male.write_bytes(left)
        self.assertEqual([i["reason"] for i in check()["issues"]],["wrong-voice","wrong-voice"])


if __name__=="__main__":
    unittest.main()
