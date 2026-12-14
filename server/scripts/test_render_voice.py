"""Disposable synthetic rendering jobs. Never import VoxCPM or use any real model."""
import argparse
import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import wave

if __package__:
    from . import render_voice as render
else:
    import render_voice as render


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
