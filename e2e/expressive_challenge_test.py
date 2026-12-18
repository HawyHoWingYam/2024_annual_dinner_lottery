"""Small, synthetic-only tests. No installed audio tools, real assets or inference."""
import argparse
import contextlib
import io
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch
import wave

SCRIPTS = Path(__file__).resolve().parents[1]/"server/scripts"
sys.path.insert(0, str(SCRIPTS))
try:
    if all((SCRIPTS/f"expressive_{name}.py").is_file() for name in ("pilot","compare","challenge")):
        import expressive_challenge as challenge
    else:
        challenge = None  # Some sparse checkouts exclude offline audio scripts.
finally:
    sys.path.pop(0)


def dummy_wav(marker, ms=600, rate=24000):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as stream:
        stream.setparams((1,2,rate,0,"NONE","not compressed"))
        # Distinct, non-speech binary fixtures, never played.
        stream.writeframes(struct.pack("<hh",marker,-marker)*(ms*rate//2000))
    return buf.getvalue()


@unittest.skipUnless(challenge, "Optional offline challenge scripts absent")
class ChallengeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="a06-test-only-")
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.out = self.base/"expressive-challenge-TEST-ONLY"
        self.stdout, self.stderr = io.StringIO(), io.StringIO()
        self.enterContext(contextlib.redirect_stdout(self.stdout))
        self.enterContext(contextlib.redirect_stderr(self.stderr))
        self.enterContext(patch.dict(os.environ))
        self.enterContext(patch.object(challenge.compare, "ARTIFACTS", self.base))
        self.enterContext(patch.object(challenge.pilot, "ARTIFACTS", self.base))
        self.enterContext(patch.object(challenge.pilot, "CPU", self.base/"fake-cpu"))
        self.enterContext(patch.dict(challenge.MANIFESTS))
        self.enterContext(patch.dict(challenge.ANCHORS))
        self.model = self.enterContext(patch.object(challenge.pilot,"verify_assets",return_value=challenge.CLI_SHA))
        self.audio = self.enterContext(patch.object(challenge.compare,"audio_tools"))
        self.render = self.enterContext(patch.object(challenge.pilot,"render",side_effect=self.fake_render))
        # Only exercise the real PCM decoder. No MP3 library or resampler is loaded.
        read = challenge.decode
        def fake_decode(raw, ext, rate):
            if rate == 48000:
                return raw[44:44+(len(raw)-44)//2]
            return read(raw,"wav",rate)
        self.enterContext(patch.object(challenge,"decode",side_effect=fake_decode))
        self.fixtures()

    def record(self, args, job, marker):
        pilot = challenge.pilot
        folder = args.out/(pilot.prefix(job)+"0123456789ab")
        folder.mkdir(parents=True)
        (folder/"prompt.txt").write_bytes(job["prompt"].encode())
        (folder/"raw.wav").write_bytes(dummy_wav(marker, 600, 48000))
        info = pilot.audio_info(folder/"raw.wav")
        run = dict(**job, **info, jobSha256=pilot.fingerprint(job), format=pilot.FORMAT,
                   flags=pilot.command(job,folder,args.anchor), status="ok", returnCode=0,
                   modelSha256={k:v[1] for k,v in pilot.PINS.items()}, sourceZipSha256=pilot.ZIP_SHA256,
                   timeoutSec=args.timeout)
        (folder/"run.json").write_bytes(json.dumps(run).encode())
        return folder.name, info["sha256"]

    def fake_render(self, args, lines, job):
        self.assertEqual(job["text"], lines[job["scene"]])
        self.record(args, job, 500+self.render.call_count)
        return True

    def fixtures(self):
        for i, (voice, scene) in enumerate(zip(challenge.ANCHORS, challenge.ROOT_TEXT)):
            text = challenge.ROOT_TEXT[scene]
            job = dict(voiceId=voice, scene=scene, text=text, prompt="(TEST)"+text, instruction="TEST",
                       seed=42, threads=3, maxTokens=96, anchorSha256=None, modelRevision=challenge.pilot.REVISION,
                       build="b13171", cliSha256=challenge.CLI_SHA)
            args = argparse.Namespace(out=self.base/"expressive-pilot", anchor=None, timeout=60)
            challenge.ANCHORS[voice] = self.record(args,job,100+i)
        for version in challenge.MANIFESTS:
            bank = self.base/version
            (bank/"audio").mkdir(parents=True)
            entries = []
            for voice in challenge.ANCHORS:
                for scene, (v,key,category,script) in challenge.SCRIPTS.items():
                    if version != v:
                        continue
                    welcome = scene == "welcome"
                    duration = 1800 if welcome else 600
                    ext = "wav" if version == challenge.SPEECH else "mp3"
                    raw = dummy_wav((200 if ext=="wav" else 300)+len(entries),duration)
                    digest = challenge.sha(raw)
                    (bank/"audio"/(digest+"."+ext)).write_bytes(raw)
                    segments = [dict(lang="yue", text=challenge.OPEN, startMs=50, endMs=600),
                                dict(lang="ja", text=challenge.JA, startMs=700, endMs=1000),
                                dict(lang="yue", text=challenge.CLOSE, startMs=1140, endMs=1700)] if welcome else []
                    emotion = "excited" if scene in challenge.AUTOMATIC else "neutral"
                    entries.append(dict(voiceId=voice, key=key, category=category, personality="lively", emotion=emotion,
                                        spokenText=script, ext=ext, sha256=digest, durationMs=duration,
                                        timingSource="measured" if welcome else "estimated", segments=segments))
            data = dict(synthetic=True, schema=1, version=version, demoModel=version, entries=entries,
                        channel="roles" if version==challenge.SPEECH else "edge")
            raw = json.dumps(data).encode()
            challenge.MANIFESTS[version] = challenge.sha(raw)
            (bank/"manifest.json").write_bytes(raw)

    def test_automatic_cues_use_only_the_selected_public_line_and_its_excited_control(self):
        for scene, (_,key,category,line) in challenge.AUTOMATIC.items():
            with self.subTest(scene=scene):
                pairs = challenge.prepare(challenge.options(scene=scene))
                self.assertEqual([p[1]["voiceId"] for p in pairs], list(challenge.ANCHORS))
                for s, row, _, _, jobs in pairs:
                    self.assertEqual((s,row["key"],row["category"],row["emotion"]),
                                     (scene,key,category,"excited"))
                    self.assertEqual([j["text"] for j in jobs], [line])
                    self.assertNotIn("下午茶", jobs[0]["text"])
                    self.assertEqual(jobs[0]["anchorSha256"],challenge.ANCHORS[row["voiceId"]][1])
        with self.assertRaises(ValueError):
            challenge.options(scene="auto_multi",respell=True)
        self.assertEqual(self.invoke("--scene","auto_cover","--respell"),0,self.stderr.getvalue())
        doc = challenge.load_verified(self.out)
        self.assertEqual(len(doc["groups"]),2)
        for group in doc["groups"]:
            self.assertIn("頒獎",group["spokenText"])
            self.assertIn("班獎",group["versions"][1]["parts"][0]["text"])

    def invoke(self, *options):
        return challenge.main(["--out",str(self.out),*options])

    def test_preflight_is_read_only_and_uses_fixed_prompts(self):
        self.assertEqual(self.invoke("--dry-run"),0,self.stderr.getvalue())
        self.assertFalse(self.out.exists())
        self.model.assert_not_called()
        self.audio.assert_not_called()
        self.render.assert_not_called()
        rows = list(map(json.loads,self.stdout.getvalue().splitlines()))
        self.assertEqual(len(rows),6)
        self.assertEqual(sum(len(r["jobs"]) for r in rows),8)
        for r in rows:
            for job in r["jobs"]:
                self.assertEqual(job["anchorSha256"],challenge.ANCHORS[r["voiceId"]][1])
                self.assertNotIn(challenge.JA,job["prompt"])
                if r["scene"] == "award":
                    self.assertIn("Grand Hyatt 限定紀念！Small World",job["text"])
        for bad in ("--text","--anchor","--instruction","--input"):
            with self.assertRaises(SystemExit):
                self.invoke(bad,"untrusted")

    def test_fixed_pronunciation_only_changes_the_two_public_prompts(self):
        self.assertEqual(self.invoke("--respell"),0,self.stderr.getvalue())
        doc = challenge.load_verified(self.out)
        for group in doc["groups"]:
            scene = group["scene"]
            parts = group["versions"][1]["parts"]
            self.assertEqual(group["spokenText"],challenge.SCENES[scene][3])
            if scene == "award":
                self.assertIn("頒獎",group["text"])
                self.assertEqual(parts[0]["text"],group["text"].replace("頒獎","班獎"))
            if scene == "welcome":
                self.assertIn("晚上好",group["text"])
                self.assertEqual(parts[0]["text"],challenge.OPEN.replace("晚上好","晚尚好"))
                self.assertEqual(parts[1]["kind"],"retained")
            if scene == "department":
                self.assertEqual(group["text"],parts[0]["text"])
        with self.assertRaises(ValueError):
            challenge.options(scene="department",respell=True)
        with self.assertRaises(ValueError):
            challenge.options(respell="other")

    def test_pairs_and_exact_japanese_copy(self):
        self.assertEqual(self.invoke(),0,self.stderr.getvalue())
        self.assertEqual(self.render.call_count,8)
        self.model.assert_called_once()
        doc = challenge.load_verified(self.out)
        self.assertEqual(self.render.call_count,8)
        self.model.assert_called_once()
        self.assertEqual(len(doc["groups"]),6)
        self.assertIs(doc["normalized"],False)
        self.assertEqual(doc["reviewStatus"],"synthetic-unreviewed")
        for g in doc["groups"]:
            first, second = g["versions"]
            self.assertEqual([first["kind"],second["kind"]],["baseline","whole"])
            self.assertNotEqual(first["sha256"],second["sha256"])
            for clip in (first,second):
                raw = (self.out/clip["path"]).read_bytes()
                self.assertEqual(challenge.sha(raw),clip["sha256"])
                self.assertEqual(struct.unpack_from("<HHIIHH",raw,20),(1,1,24000,48000,2,16))
            if g["scene"]=="welcome":
                self.assertNotIn("[JA]",g["text"])
                self.assertIn("[JA]",g["spokenText"])
                left,ja,right = second["parts"]
                self.assertEqual((ja["lang"],ja["kind"]),("ja","retained"))
                self.assertEqual(ja["startFrame"]-left["endFrame"],2400)
                self.assertEqual(right["startFrame"]-ja["endFrame"],3360)
                self.assertNotEqual(ja["sourceStartFrame"],ja["startFrame"])
                baseline = (self.out/first["path"]).read_bytes()[44:]
                a = baseline[2*ja["sourceStartFrame"]:2*ja["sourceEndFrame"]]
                b = raw[44+2*ja["startFrame"]:44+2*ja["endFrame"]]
                self.assertEqual(a,b)
                self.assertEqual(ja["pcmSha256"],challenge.sha(b))

    def test_single_pair_no_overwrite_or_substitution(self):
        self.assertEqual(self.invoke("--voice","male_host","--scene","department","--seed","77"),0,self.stderr.getvalue())
        doc = challenge.load_verified(self.out)
        g, = doc["groups"]
        self.assertEqual((g["voiceId"],g["scene"],g["seed"]),("male_host","department",77))
        manifest = self.out/"manifest.json"
        before = manifest.read_bytes()
        self.assertEqual(self.invoke(),1)
        self.assertEqual(before,manifest.read_bytes())
        self.render.assert_called_once()
        baseline, generated = g["versions"]
        # Recomputing a public manifest hash alone cannot authorise a swapped clip.
        (self.out/generated["path"]).write_bytes((self.out/baseline["path"]).read_bytes())
        generated["sha256"] = baseline["sha256"]
        del doc["id"]
        doc["id"] = challenge.pilot.fingerprint(doc)
        manifest.write_bytes(json.dumps(doc).encode())
        with self.assertRaises(ValueError):
            challenge.load_verified(self.out)

    def test_bad_sources_rejected_before_model(self):
        rows = challenge.bank(challenge.SPEECH)
        for bad in (dict(timingSource="estimated"), dict(segments=[]), dict(spokenText="not the fixture"),
                    dict(sha256="0"*64), dict(key="other")):
            with self.subTest(bad=bad), self.assertRaises((ValueError,OSError)):
                challenge.source([{**rows[0], **bad}],"female_lively","welcome")
        with self.assertRaisesRegex(ValueError,"唯一"):
            challenge.source(rows+rows,"female_lively","welcome")
        with patch.dict(challenge.ANCHORS, {"female_lively":challenge.ANCHORS["male_host"]}):
            self.assertEqual(self.invoke("--voice","female_lively"),1)
        (self.base/challenge.BACKUP/"manifest.json").write_bytes(b"{}")
        self.assertEqual(self.invoke(),1)
        self.assertFalse(self.out.exists())
        self.model.assert_not_called()

    def test_repeated_welcome_open_and_close_are_rejected(self):
        def identical(args, lines, job):
            self.record(args, job, 782)
            return True
        self.render.side_effect = identical
        self.assertEqual(self.invoke("--voice","female_lively","--scene","welcome"), 1)
        self.assertEqual(self.render.call_count, 2)
        self.assertFalse((self.out/"manifest.json").exists())

    def test_failure_keeps_diagnostics_without_result_and_blocks_other_paths(self):
        for path in (self.base/"not-allowed", self.out/"extra", self.base.parent/self.out.name):
            with self.assertRaises(ValueError):
                challenge.destination(path)
        self.render.side_effect = lambda *args:False
        self.assertEqual(self.invoke(),1)
        self.assertTrue((self.out/"takes").is_dir())
        self.assertFalse((self.out/"manifest.json").exists())
        self.assertEqual(self.invoke(),1)
        self.render.assert_called_once()


if __name__ == "__main__":
    unittest.main()
