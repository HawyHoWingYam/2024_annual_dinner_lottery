"""Only disposable synthesized tones. No pilot audio, synthesis engine or browser."""
import base64
import contextlib
import hashlib
import io
import json
import math
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import wave


SCRIPTS = Path(__file__).resolve().parents[1] / "server/scripts"
sys.path.insert(0, str(SCRIPTS))
if (SCRIPTS / "expressive_compare.py").is_file():
    import expressive_compare as compare
else:
    compare = None  # Sparse checkouts may omit the offline audio scripts.

LINES = {
    "countdown": "大家準備好未？三、二、一，開獎！",
    "congrats": "恭喜晒！掌聲鼓勵一下各位得獎同事！",
    "bonus_hype": "嘩！多謝特別加碼！全場掌聲同歡呼聲喺邊度呀？",
}
VOICE, SCENE = "female_lively", "countdown"


def write_json(file, data):
    file.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def tone(path, key, rate=24000, amp=.15, spike=False, stereo=False):
    """Generate a brief sine, optionally with a large isolated peak."""
    channel = [amp * math.sin(2*math.pi*(360+key*39)*i/rate) for i in range(rate*3//5)]
    if spike:
        channel[len(channel)//2] = .94
    if stereo:
        compare.sf.write(path, compare.np.column_stack((channel, channel)), rate, subtype="FLOAT")
    else:
        with wave.open(str(path), "wb") as wav:
            wav.setparams((1, 2, rate, 0, "NONE", "PCM"))
            wav.writeframes(struct.pack("<" + "h"*len(channel), *(int(v*32767) for v in channel)))
    return hashlib.sha256(path.read_bytes()).hexdigest()


@unittest.skipUnless(compare, "Optional comparison scripts absent")
class ComparisonTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with patch.dict(os.environ, {key:"1" for key in compare.THREADS}):
            try:
                compare.audio_tools()
            except ImportError as exc:
                raise unittest.SkipTest(f"Offline pilot_mix dependencies are absent: {exc}") from exc

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="comparison-TEST-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "artifacts"
        self.source, self.out = self.root / "synthetic", self.root / "comparison"
        self.source.mkdir(parents=True)
        self.manifest = self.source / "groups.json"
        for mock in (patch.object(compare, "ARTIFACTS", self.root),
                     patch.object(compare.pilot, "public_lines", return_value=LINES)):
            mock.start()
            self.addCleanup(mock.stop)

    def invoke(self, *args, expected=0):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            result = compare.main(list(map(str, args)))
        self.assertEqual(result, expected, err.getvalue())
        return json.loads(out.getvalue()) if expected == 0 else err.getvalue()

    def example(self, spike=False):
        clips = []
        for i, kind in enumerate(("baseline", "rhythm", "whole", "whole")):
            file = self.source / f"clip{i}.wav"
            digest = tone(file, i, rate=(24000, 16000, 48000, 44100)[i], stereo=i == 2,
                          amp=.006 if spike and i == 0 else .08 + .05*i, spike=spike and i == 0)
            clips.append(dict(label="版本 " + str(i), file=file.name, kind=kind, sha256=digest))
        return dict(schema=1, synthetic=True,
                    groups=[dict(voiceId=VOICE, scene=SCENE, text=LINES[SCENE], clips=clips)])

    def render(self, config, expected=0):
        write_json(self.manifest, config)
        return self.invoke("--manifest", self.manifest, "--out", self.out, expected=expected)

    def contents(self):
        record = json.loads((self.out / "metrics.json").read_bytes())
        html = (self.out / "review.html").read_text(encoding="utf-8")
        payload = json.loads(html.split('type="application/json">', 1)[1].split("</script>", 1)[0])
        return record, html, payload

    def test_matched_embedded_audio_remeasured_without_sources(self):
        config = self.example()
        config["groups"][0]["clips"][0]["label"] = "</script><img src=x>"
        result = self.render(config)
        self.assertEqual((result["groups"], result["clips"]), (1, 4))
        record, html, payload = self.contents()
        self.assertNotIn("</script><img", html)
        self.assertNotIn(str(self.source), html)
        self.assertNotIn("fetch(", html)
        self.assertIn("default-src 'none'", html)
        self.assertNotIn("approved", html)
        self.assertEqual(record["id"], result["id"])
        rows = record["groups"][0]["versions"]
        self.assertEqual([r["sourceRate"] for r in rows], [24000, 16000, 48000, 44100])
        self.assertEqual(rows[2]["sourceChannels"], 2)
        for row, clip in zip(rows, config["groups"][0]["clips"]):
            self.assertEqual(row["sourceSha256"], clip["sha256"])
            self.assertAlmostEqual(row["lufs"], -23, delta=.1)
            self.assertLessEqual(row["estimatedTruePeakDb"], -1.5)
            body = base64.b64decode(payload["media"][row["sha256"]])
            self.assertEqual(hashlib.sha256(body).hexdigest(), row["sha256"])
            with wave.open(io.BytesIO(body), "rb") as wav:
                self.assertEqual(wav.getparams()[:4], (1, 2, 24000, 14400))
        self.render(config, expected=1)
        self.assertEqual(self.contents()[1], html)
        self.source.rename(self.root / "moved")
        self.assertTrue(self.invoke("--verify", self.out)["verified"])
        changed = self.out / "review.html"
        changed.write_bytes(changed.read_bytes() + b" ")
        self.assertIn("雜湊", self.invoke("--verify", self.out, expected=1))

    def test_high_crest_factor_attenuates_every_version_equally(self):
        self.render(self.example(spike=True))
        group = self.contents()[0]["groups"][0]
        self.assertLess(group["attenuationDb"], -1)
        self.assertAlmostEqual(group["matchedLufs"], -23 + group["attenuationDb"], places=3)
        for row in group["versions"]:
            self.assertAlmostEqual(row["lufs"], group["matchedLufs"], delta=.1)
            self.assertLessEqual(row["estimatedTruePeakDb"], -1.5)

    def test_wrong_scope_altered_audio_silence_and_duplicates_fail_before_output(self):
        config = self.example()
        config["synthetic"] = False
        self.render(config, expected=1)
        config["synthetic"] = True
        group = config["groups"][0]
        group["text"] = LINES["congrats"]
        self.render(config, expected=1)
        group["text"] = LINES[SCENE]
        clip = group["clips"][0]
        for path in ("../outside.wav", "https://example.invalid/file.wav", "bad.exe"):
            clip["file"] = path
            self.render(config, expected=1)
        clip["file"] = "clip0.wav"
        clip["sha256"] = "0"*64
        self.assertIn("摘要", self.render(config, expected=1))
        clip["sha256"] = tone(self.source / "clip0.wav", 0, amp=0)
        self.assertIn("無聲", self.render(config, expected=1))
        other = group["clips"][1]
        clip.update(file=other["file"], sha256=other["sha256"])
        self.assertIn("重複", self.render(config, expected=1))
        self.assertFalse(self.out.exists())

    def pilot(self):
        jobs, metrics = [], []
        for child in ("matched", "takes"):
            (self.source / child).mkdir()
        for voice in compare.pilot.VOICES:
            for scene, text in LINES.items():
                cue = "soundboard_" + scene
                take = compare.sha((voice+scene).encode())
                jobs.append(dict(voiceId=voice, key=cue, takeId=take, text=text))
                metrics.append(dict(voiceId=voice, cue=cue,
                    baseline=dict(sha256=tone(self.source/"matched"/(take+".wav"), len(jobs)*2)),
                    trial=dict(sha256=tone(self.source/"takes"/(take+".wav"), len(jobs)*2+1))))
        write_json(self.source / "jobs.json", dict(pilot=True, entries=jobs))
        write_json(self.source / "metrics.json", metrics)

    def whole(self, voice=VOICE, scene=SCENE, seed=42, anchor=None):
        p = compare.pilot
        job = dict(voiceId=voice, scene=scene, text=LINES[scene], instruction="測試",
                   prompt="(測試)"+LINES[scene], seed=seed, threads=3, maxTokens=96, anchorSha256=anchor,
                   modelRevision=p.REVISION, build="TEST ONLY", cliSha256="c"*64)
        work = self.source / (p.prefix(job)+"fixture")
        work.mkdir()
        (work / "prompt.txt").write_bytes(job["prompt"].encode())
        file = work / "raw.wav"
        tone(file, seed, 48000, stereo=True)
        write_json(work / "run.json", dict(**job, format=p.FORMAT, status="ok", returnCode=0,
                   jobSha256=p.fingerprint(job), modelSha256={k:h for k, (_,h) in p.PINS.items()},
                   **p.audio_info(file)))
        return file

    def test_direct_take_mode_matches_unconditional_and_anchored_runs_by_voice_and_text(self):
        self.pilot()
        first = self.whole()
        second = self.whole(seed=43, anchor=compare.sha(first.read_bytes()))
        other = self.whole("male_host", "congrats", 44)
        options = ["--pilot", self.source, "--take", "一="+str(first),
                   "--take", "二="+str(second), "--take", "三="+str(other), "--out", self.out]
        result = self.invoke(*options)
        self.assertEqual((result["groups"], result["clips"]), (2, 7))
        a,b = self.contents()[0]["groups"]
        self.assertEqual(a["versions"][3]["anchorSha256"], compare.sha(first.read_bytes()))
        self.assertEqual((b["scene"], b["voiceId"]), ("congrats", "male_host"))
        first.write_bytes(second.read_bytes())
        self.assertIn("WAV", self.invoke(*options[:-1], self.root/"bad", expected=1))

    @unittest.skipUnless(shutil.which("node"), "Node.js required for the mock page")
    def test_blind_scoring_and_local_note_export_with_no_browser_or_audio(self):
        self.render(self.example())
        _, page, payload = self.contents()
        script = page.split("<script>", 1)[1].split("</script>", 1)[0]
        harness = r"""
const vm = require('node:vm'), assert = require('node:assert/strict');
const {script, payload} = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const nodes = {};
function element(tag) {
  const parts = {};
  return {tag,children:[],classList:{add(){},remove(){}},
    append(...items){this.children.push(...items);for(const el of items)if(el.id)nodes[el.id]=el;},
    replaceChildren(){this.children=[];},setAttribute(k,v){this[k]=v;},
    querySelector(selector){return parts[selector] ||= element(selector);},
    querySelectorAll(tag){return this.children.filter(c=>c.tag===tag);},
    click(){if(this.onclick)this.onclick();}
  };
}
let active, saved;
class SilentMock {
  currentTime=0;
  async resume(){}
  async decodeAudioData(raw){ assert.equal(Buffer.from(raw).subarray(0,4).toString(),'RIFF');return {duration:.6}; }
  createBufferSource(){return {connect(){},disconnect(){},stop(){},start(){active=this;}};}
}
const doc = {getElementById:id=>nodes[id] ||= element(id),createElement:element};
doc.getElementById('payload').textContent=JSON.stringify(payload);
vm.runInNewContext(script,{document:doc,crypto:require('node:crypto').webcrypto,atob,
  AudioContext:SilentMock,requestAnimationFrame(){},addEventListener(){},setTimeout(){},
  Blob,URL:{createObjectURL(blob){saved=blob;return 'blob:test';}}});
(async()=>{
  const card=nodes.clip0, axis=card.querySelectorAll('fieldset')[0];
  assert.equal(card.querySelector('.name').textContent,'版本 A');
  assert(axis.disabled && nodes.save.disabled);
  await card.querySelector('.play').onclick();
  nodes.stop.click();
  assert.equal(active.onended,null);
  assert(axis.disabled);
  await card.querySelector('.play').onclick();
  active.onended();
  assert(!axis.disabled);
  axis.children[1].children[2].click();
  const note=card.children.at(-1).children[0];
  note.value='TEST ONLY';note.oninput();
  nodes.save.click();
  const notes=JSON.parse(await saved.text()), record=notes.groups[0].clips[0];
  assert.equal(record.label,undefined);
  assert.equal(record.scores.intonation,3);
  assert.equal(record.completePlays,1);
  assert.equal(record.note,'TEST ONLY');
  assert.equal(notes.groups[0].clips[1].completePlays,0);
  assert.equal(notes.comparisonId,payload.report.id);
  assert.equal(record.scoredAfterReveal,false);
  nodes.reveal.click();
  axis.children[1].children[3].click();
  nodes.reveal.click();
  nodes.save.click();
  const revised=JSON.parse(await saved.text()).groups[0];
  assert(revised.labelsSeen && revised.clips[0].scoredAfterReveal);
  assert.equal(revised.clips[0].scores.intonation,4);
  assert.equal(revised.clips[0].sha256,record.sha256);
})().catch(err=>{console.error(err);process.exitCode=1;});
"""
        data = json.dumps(dict(script=script, payload=payload)).encode()
        subprocess.run(["node", "-e", harness], input=data, check=True, timeout=10)


if __name__ == "__main__":
    unittest.main()
