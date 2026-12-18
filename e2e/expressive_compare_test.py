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


ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "server/scripts"
if (SCRIPTS / "expressive_compare.py").is_file():
    added_path = str(ROOT) not in sys.path
    if added_path:
        sys.path.insert(0, str(ROOT))
    try:
        from server.scripts import expressive_compare as compare
    finally:
        if added_path:
            sys.path.remove(str(ROOT))
else:
    compare = None  # Sparse checkouts may omit the offline audio scripts.

LINES = {
    "countdown": "大家準備好未？三、二、一，開獎！",
    "congrats": "恭喜晒！掌聲鼓勵一下各位得獎同事！",
    "bonus_hype": "嘩！多謝特別加碼！全場掌聲同歡呼聲喺邊度呀？",
}
VOICE, SCENE = "female_lively", "countdown"
ALL_LINES = {**LINES,
    "claim_remind": "請得獎嘅同事上台領獎，同我哋一齊影張靚相留念啦！",
    "void_redraw": "哎呀，得獎同事暫時唔喺現場？機會留俾下一位好運同事，準備補抽！"}


def write_json(file, data):
    file.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def demo_manifest(make_digest):
    entries = []
    for voice in compare.pilot.VOICES:
        for scene in compare.pilot.EXTRA_SCENES:
            for emotion in ("neutral","excited"):
                cue = "soundboard_"+scene
                digest = make_digest(len(entries))
                entries.append(dict(voiceId=voice, key=cue, text=ALL_LINES[scene], spokenText=ALL_LINES[scene],
                                    category="soundboard", personality="lively", emotion=emotion, ext="wav",
                                    sha256=digest, takeId=compare.sha((voice+cue+emotion).encode("utf-8"))))
    return dict(schema=1,version="demo-speech-v1",demoModel="demo-speech-v1",channel="roles",
                synthetic=True,style="edge-beats",model="edge-beats-1",entries=entries)


@unittest.skipUnless(compare, "Optional comparison scripts absent")
class PublicRoutingTests(unittest.TestCase):
    """Metadata-only coverage with no audio libraries, models or real assets."""
    def test_pinned_demo_and_labels(self):
        doc = demo_manifest(lambda i: f"{i:064x}")
        raw = compare.encoded(doc)
        with tempfile.TemporaryDirectory() as tmp, patch.object(compare,"ARTIFACTS",Path(tmp).resolve()), \
                patch.object(compare,"bounded",return_value=raw), patch.object(compare,"DEMO_SHA",compare.sha(raw)):
            pairs = compare.demo_pairs(ALL_LINES)
            self.assertEqual(len(pairs),4)
            for (voice,scene),controls in pairs.items():
                self.assertIn(voice,compare.pilot.VOICES)
                self.assertIn(scene,compare.pilot.EXTRA_SCENES)
                self.assertEqual([c["kind"] for c in controls],["rhythm","rhythm"])
                self.assertEqual([c["emotion"] for c in controls],["neutral","excited"])
                self.assertTrue(all("節奏版" in c["label"] and "原版" not in c["label"] for c in controls))
                whole = dict(kind="whole",label="試音",anchorSha256="a"*64)
                compare.check_versions(scene,[*controls,whole])
                for bad in (dict(controls[0],kind="baseline"),dict(controls[0],label="原版"),
                            dict(controls[0],emotion="excited"),dict(controls[0],personality="warm")):
                    with self.assertRaises(ValueError):
                        compare.check_versions(scene,[bad,controls[1],whole])
                with self.assertRaises(ValueError):
                    compare.check_versions(scene,[*controls,dict(whole,anchorSha256=None)])
            with patch.object(compare,"bounded",return_value=raw+b" "):
                with self.assertRaisesRegex(ValueError,"SHA-256"):
                    compare.demo_pairs(ALL_LINES)

    def test_mixed_ten_and_independent_sources(self):
        calls = []
        def run_file(path):
            voice,scene = path.parent.name.split("-")
            job = dict.fromkeys(compare.pilot.JOB_FIELDS)
            job.update(voiceId=voice,scene=scene,seed=42,anchorSha256="a"*64)
            return dict(job,sha256=compare.sha(path.parent.name.encode("utf-8")),jobSha256="b"*64)
        def core(_):
            calls.append("old")
            entries, levels = {}, {}
            for v in compare.pilot.VOICES:
                for s in LINES:
                    k = v,"soundboard_"+s
                    entries[k] = dict(text=ALL_LINES[s],takeId="c"*64)
                    levels[k] = dict(baseline={"sha256":"d"*64},trial={"sha256":"e"*64})
            return entries,levels
        def demo(_):
            calls.append("extra")
            return {(v,s):[dict(kind="rhythm"),dict(kind="rhythm")] for v in compare.pilot.VOICES
                    for s in compare.pilot.EXTRA_SCENES}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            with patch.object(compare,"ARTIFACTS",root), patch.object(compare,"read_json",side_effect=run_file), \
                    patch.object(compare,"core_pairs",side_effect=core), patch.object(compare,"demo_pairs",side_effect=demo), \
                    patch.object(compare.pilot,"checked_record",side_effect=lambda p,*a,**k:run_file(p/"run.json")):
                choices = [f"全句={root / (v+'-'+s) / 'raw.wav'}" for v in compare.pilot.VOICES for s in ALL_LINES]
                groups = compare.pilot_groups(root/"pilot",choices,ALL_LINES)
                self.assertEqual((len(groups),calls),(10,["old","extra"]))
                calls.clear()
                compare.pilot_groups(root/"missing",choices[-2:],ALL_LINES)
                self.assertEqual(calls,["extra"])
                calls.clear()
                compare.pilot_groups(root/"pilot",choices[:3],ALL_LINES)
                self.assertEqual(calls,["old"])


def tone(path, key, rate=24000, amp=.15, spike=False, stereo=False, extra=0):
    """Generate a brief sine, optionally with a large isolated peak."""
    channel = [amp * math.sin(2*math.pi*(360+key*39)*i/rate) for i in range(rate*3//5+extra)]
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
            except ModuleNotFoundError as exc:
                if (exc.name or "").split(".")[0] not in {"numpy", "pyloudnorm", "scipy", "soundfile"}:
                    raise
                raise unittest.SkipTest(f"Missing dependency for offline_audio_utils.py: {exc}") from exc

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="comparison-TEST-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "artifacts"
        self.source, self.out = self.root / "synthetic", self.root / "comparison"
        self.source.mkdir(parents=True)
        self.manifest = self.source / "groups.json"
        for mock in (patch.object(compare, "ARTIFACTS", self.root),
                     patch.object(compare.pilot, "ARTIFACTS", self.root),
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
                take = compare.sha((voice+scene).encode("utf-8"))
                jobs.append(dict(voiceId=voice, key=cue, takeId=take, text=text))
                metrics.append(dict(voiceId=voice, cue=cue,
                    baseline=dict(sha256=tone(self.source/"matched"/(take+".wav"), len(jobs)*2)),
                    trial=dict(sha256=tone(self.source/"takes"/(take+".wav"), len(jobs)*2+1))))
        write_json(self.source / "jobs.json", dict(pilot=True, entries=jobs))
        write_json(self.source / "metrics.json", metrics)

    def whole(self, voice=VOICE, scene=SCENE, seed=42, anchor=None, extra=0):
        p = compare.pilot
        job = dict(voiceId=voice, scene=scene, text=ALL_LINES[scene], instruction="測試",
                   prompt="(測試)"+ALL_LINES[scene], seed=seed, threads=3, maxTokens=96, anchorSha256=anchor,
                   modelRevision=p.REVISION, build="TEST ONLY", cliSha256="c"*64)
        work = self.source / (p.prefix(job)+"fixture")
        work.mkdir()
        (work / "prompt.txt").write_bytes(job["prompt"].encode("utf-8"))
        file = work / "raw.wav"
        tone(file, seed, 48000, stereo=True, extra=extra)
        write_json(work / "run.json", dict(**job, format=p.FORMAT, status="ok", returnCode=0,
                   jobSha256=p.fingerprint(job), modelSha256={k:h for k, (_,h) in p.PINS.items()},
                   **p.audio_info(file)))
        return file

    def test_ten_public_slots_in_one_comparison_and_selection(self):
        self.pilot()
        base = self.root / compare.DEMO
        folder = base / "audio"
        folder.mkdir(parents=True)
        def add(i):
            tmp = folder / "synthetic.wav"
            digest = tone(tmp,20+i)
            tmp.rename(folder/(digest+".wav"))
            return digest
        doc = demo_manifest(add)
        manifest = base / "manifest.json"
        write_json(manifest,doc)
        options = ["--pilot", self.source]
        for i,voice in enumerate(compare.pilot.VOICES):
            anchor = None
            for j,scene in enumerate(ALL_LINES):
                raw = self.whole(voice,scene,42+i*5+j,anchor)
                if anchor is None:
                    anchor = compare.sha(raw.read_bytes())
                options.extend(["--take","全句="+str(raw)])
        with patch.object(compare.pilot,"public_lines",return_value=ALL_LINES), \
                patch.object(compare,"DEMO_SHA",compare.sha(manifest.read_bytes())):
            result = self.invoke(*options,"--out",self.out)
            self.assertEqual((result["groups"],result["clips"]),(10,30))
            record,html,_ = self.contents()
            self.assertNotIn("approved",html)
            picks = []
            for row in record["groups"]:
                versions = row["versions"]
                if row["scene"] in compare.pilot.EXTRA_SCENES:
                    self.assertEqual([v["kind"] for v in versions],["rhythm","rhythm","whole"])
                picks.append(dict(voiceId=row["voiceId"],scene=row["scene"],sha256=versions[-1]["sha256"]))
            selection = dict(comparisonId=record["id"],picks=picks)
            chosen = compare.candidate_audio(self.out,selection)
            self.assertEqual([v["sha256"] for v in chosen["clips"]],[p["sha256"] for p in picks])
            picks[-1]["sha256"] = record["groups"][-1]["versions"][0]["sha256"]
            with self.assertRaises(ValueError):
                compare.candidate_audio(self.out,selection)
            bad = folder / (doc["entries"][0]["sha256"]+".wav")
            bad.write_bytes(b"TEST ONLY - changed audio")
            self.assertIn("摘要",self.invoke(*options,"--out",self.root/"changed",expected=1))
            self.assertFalse((self.root/"changed").exists())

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

    def test_candidate_rejects_self_declared_public_samples(self):
        self.render(self.example())
        record = self.contents()[0]
        choice = record["groups"][0]["versions"][2]
        request = dict(comparisonId=record["id"], picks=[dict(voiceId=VOICE, scene=SCENE, sha256=choice["sha256"])])
        with self.assertRaisesRegex(ValueError, "自備清單"):
            compare.candidate_audio(self.out, request)

    def test_candidate_exports_only_exact_verified_whole_takes(self):
        self.pilot()
        self.invoke("--pilot", self.source, "--take", "版本="+str(self.whole()), "--out", self.out)
        record, _, payload = self.contents()
        baseline, rhythm, whole = record["groups"][0]["versions"]
        pick = dict(voiceId=VOICE, scene=SCENE, sha256=whole["sha256"])
        request = dict(comparisonId=record["id"], picks=[pick])
        result = compare.candidate_audio(self.out, request)
        self.assertEqual(len(result["clips"]), 1)
        self.assertEqual(result["clips"][0]["audio"], payload["media"][whole["sha256"]])
        self.assertNotIn("label", result["clips"][0])
        for change in [dict(comparisonId="a"*64), dict(picks=[pick, pick]),
                       dict(picks=[dict(pick, sha256=baseline["sha256"])]),
                       dict(picks=[dict(pick, sha256=rhythm["sha256"])]),
                       dict(picks=[dict(pick, scene="congrats")]), dict(picks=[dict(pick, voiceId="male_host")])]:
            with self.assertRaises(ValueError):
                compare.candidate_audio(self.out, {**request, **change})

    @unittest.skipUnless(shutil.which("node") and (SCRIPTS.parent / "voiceCandidate.js").is_file()
                         and (SCRIPTS.parent / "node_modules/csv-parse").is_dir(),
                         "Local Node production scripts and dependencies required")
    def test_candidate_cli_python_bridge_in_disposable_checkout(self):
        # Exercise real Node -> Python -> public preset lookup with no paths
        # pointing to a user workspace or voice. Only copy the code needed.
        self.pilot()
        self.invoke("--pilot", self.source, "--take", "整句="+str(self.whole(extra=24)), "--out", self.out)
        record = self.contents()[0]
        checkout = self.root.parent
        scripts = checkout / "server/scripts"
        scripts.mkdir(parents=True)
        for name in ("expressive_compare.py", "expressive_pilot.py", "offline_audio_utils.py", "voice_pack.js"):
            shutil.copyfile(SCRIPTS / name, scripts / name)
        for name in ("voiceProduction.js", "voiceCandidate.js", "audioFormat.js", "audioPacks.js", "csvData.js",
                     "localVoiceReview.js", "speechPlan.js", "edgeScripts.js"):
            shutil.copyfile(SCRIPTS.parent / name, scripts.parent / name)
        env = dict(os.environ, NODE_PATH=str(SCRIPTS.parent / "node_modules"),
                   PYTHONPATH=str(SCRIPTS.parents[1] / "artifacts/voice-tools"), PYTHONDONTWRITEBYTECODE="1")

        def run(*args):
            return json.loads(subprocess.check_output(
                ["node", "server/scripts/voice_pack.js", *args], env=env, cwd=checkout, timeout=40))

        work, next_work = self.root / "base", self.root / "candidate"
        run("prepare", "--fixture", "--edge-beats", "--version", "TEST", "--voices", VOICE, "--out", work)
        jobs = json.loads((work / "jobs.json").read_bytes())
        rows = {row["takeId"]:row for row in jobs["entries"]}
        metrics = [dict(takeId=key, voiceId=VOICE, sha256=tone(work/"takes"/(key+".wav"), i+60))
                   for i, key in enumerate(rows)]
        write_json(work / "metrics.json", metrics)
        pick = dict(voiceId=VOICE, scene=SCENE, personality="lively", emotion="neutral",
                    sha256=record["groups"][0]["versions"][2]["sha256"])
        choice = self.root / "selection.json"
        write_json(choice, dict(schema=1, comparisonId=record["id"], baseVersion="TEST",
                                planHash=jobs["planHash"], picks=[pick]))
        result = run("candidate", "--work", work, "--comparison", self.out, "--selection", choice,
                     "--out", next_work, "--version", "TEST-NEXT", "--python", sys.executable)
        self.assertEqual(result["changed"], 1)
        self.assertEqual(result["pending"], len(rows))
        self.assertEqual(record["groups"][0]["versions"][2]["durationMs"], 600)
        ledger = json.loads((next_work / "jobs.json").read_bytes())["candidate"]
        self.assertEqual(ledger["replacements"][0]["durationMs"], 601)
        output = next_work / "takes" / (result["selected"][0]["takeId"] + ".wav")
        self.assertEqual(compare.sha(output.read_bytes()), pick["sha256"])
        self.assertTrue((next_work / "review-scoped.html").is_file())
        self.assertFalse((next_work / "approved.json").exists())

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
        data = json.dumps(dict(script=script, payload=payload)).encode("utf-8")
        subprocess.run(["node", "-e", harness], input=data, check=True, timeout=20)


if __name__ == "__main__":
    unittest.main()
