"use strict";

// No folders of real recordings, Python, workspaces or user data. All mock
// audio is an in-memory PCM header with a unique nonzero test sample.
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {digest}=require("./speechPlan");
const {timedSegments}=require("./audioFormat");
const {reviewToken,validateManifest}=require("./audioPacks");
const {exampleShow,demoJobs}=require("./testing/demoSpeech");
const {VERSION,SOURCE,checkSix,inventory,preflightDemoWhole,installDemoWhole,
  EXTRA_VERSION,EXTRA_SOURCE,checkTen,inventoryExtra,preflightDemoExtra,installDemoExtra,
  AUTO_VERSION,automaticUses,inventoryAutomatic,preflightDemoAutomatic,installDemoAutomatic}=require("./testing/demoWhole");
const {main,compose,composeExtra,composeAutomatic}=require("./scripts/demo_whole.cjs");

function removeTempRoot(root,expectedPrefix) {
  if (path.dirname(root)===path.resolve(os.tmpdir()) && path.basename(root).startsWith(expectedPrefix) &&
      fs.lstatSync(root,{throwIfNoEntry:false})?.isDirectory()) {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:25});
  }
}

function driveCase(file,upper) {
  return process.platform==="win32" ? file.replace(/^[a-z](?=:)/i,c=>upper ? c.toUpperCase() : c.toLowerCase()) : file;
}

function tempRoot(t) {
  const prefix="mc-e2e-whole-test-";
  const root=fs.mkdtempSync(path.join(path.resolve(os.tmpdir()),prefix));
  t.after(()=>removeTempRoot(root,prefix));
  return root;
}

function mockAudio(n) {
  const b=Buffer.alloc(44+24000);
  b.write("RIFF"); b.writeUInt32LE(b.length-8,4);
  b.write("WAVEfmt ",8); b.writeUInt32LE(16,16);
  b.writeUInt16LE(1,20); b.writeUInt16LE(1,22);
  b.writeUInt32LE(24000,24); b.writeUInt32LE(48000,28);
  b.writeUInt16LE(2,32); b.writeUInt16LE(16,34);
  b.write("data",36); b.writeUInt32LE(b.length-44,40);
  b.writeInt16LE(n,44);
  return b;
}

function setup(extra=false,audio) {
  const base=demoJobs(), hashes=new Map();
  for (const r of base.entries) {
    Object.assign(r,{ext:"wav",sha256:digest("TEST ONLY "+r.takeId),durationMs:800,
      timingSource:r.category==="award-winner"?"estimated":"measured",segments:timedSegments(r.spokenText,800)});
    if (audio) {
      if (!hashes.has(r.takeId)) {
        const bytes=mockAudio(1000+hashes.size);
        hashes.set(r.takeId,digest(bytes));
        audio.set(hashes.get(r.takeId),bytes);
      }
      r.sha256=hashes.get(r.takeId);
      r.durationMs=500;
      r.segments=timedSegments(r.spokenText,500);
    }
    r.approval=reviewToken(r);
  }
  const baseBytes=Buffer.from(JSON.stringify(base));
  const comparisonId=digest(extra ? "TEST extra comparison" : "TEST comparison");
  const choices={schema:1,comparisonId,baseVersion:"unrelated-test-work",planHash:digest("unrelated"),picks:[]};
  const clips=[];
  const scenes=["countdown","congrats","bonus_hype"];
  if (extra) scenes.push("claim_remind","void_redraw");
  for (const voiceId of ["male_host","female_lively"]) for (const scene of scenes) {
    const row=base.entries.find(r=>r.key==="soundboard_"+scene && r.voiceId===voiceId &&
      r.personality==="lively" && r.emotion==="excited");
    const bytes=mockAudio(500+clips.length);
    const sha256=digest(bytes);
    choices.picks.push({voiceId,scene,personality:"lively",emotion:"excited",sha256});
    clips.push({voiceId,scene,sha256,sourceSha256:digest("raw "+sha256),jobSha256:digest("job "+sha256),
      durationMs:500,seed:42,anchorSha256:null,lufs:-23,estimatedTruePeakDb:-4,
      text:row.spokenText,audio:bytes.toString("base64")});
  }
  if (extra) for (const clip of clips) {
    const reference=clip.voiceId==="male_host" ? "countdown" : "congrats";
    if (clip.scene!==reference) {
      clip.anchorSha256=clips.find(c=>c.voiceId===clip.voiceId && c.scene===reference).sourceSha256;
    }
  }
  return {base,baseBytes,choices,reply:{comparisonId,clips}};
}

function automaticSource() {
  const {baseBytes, choices, reply} = setup(true);
  const v2=composeExtra(baseBytes,choices,"offline",()=>reply).manifest;
  const payload={comparisonId:digest("automatic-page"),clips:[]};
  for (const {scene,row} of automaticUses(v2.entries).values()) {
    const bytes=mockAudio(800+payload.clips.length);
    const anchor=reply.clips.find(p=>p.voiceId===row.voiceId && p.anchorSha256===null);
    const sha256=digest(bytes);
    payload.clips.push({scene,voiceId:row.voiceId,text:row.spokenText,seed:76,anchorSha256:anchor.sourceSha256,
      sha256,audio:bytes.toString("base64"),durationMs:500,lufs:-23,estimatedTruePeakDb:-3,
      sourceSha256:digest("raw "+sha256),jobSha256:digest("job "+sha256),batchSha256:digest("fixture "+scene)});
  }
  return {v2,bytes:Buffer.from(JSON.stringify(v2)),payload,baseBytes};
}

test("the ten automatic takes are shared only across the 32 intended draw and award keys",()=>{
  const {v2,bytes,payload,baseBytes}=automaticSource();
  const {manifest,takes,selected}=composeAutomatic(bytes,payload,baseBytes);
  assert.equal(manifest.automatic.comparison,"delivery-lab-02");
  assert.equal(manifest.version,"demo-whole-v3");
  assert.equal(manifest.version,AUTO_VERSION);
  assert.equal(manifest.roles.length,70);
  assert.equal(manifest.entries.length,1580);
  assert.equal(takes.size,802);
  assert.equal(selected.size,10);
  assert.equal(manifest.automatic.comparisonId,payload.comparisonId);
  assert.equal(manifest.automatic.baseManifestSha256,digest(bytes));
  assert.deepEqual(manifest.whole,v2.whole);
  assert.equal(manifest.reviewStatus,"synthetic-unreviewed");
  assert.throws(()=>inventoryExtra(manifest));
  assert.throws(()=>validateManifest(manifest,exampleShow()),/不可用作正式/);
  const counts=new Map();
  for (const [i,row] of manifest.entries.entries()) {
    const old=v2.entries[i];
    const intended=["female_lively","male_host"].includes(row.voiceId) &&
      row.personality==="lively" && row.emotion==="excited" && /^(award_cover_|lottery_)/.test(row.key);
    if (!intended) {
      assert.deepEqual(row,old);
      continue;
    }
    assert.equal(row.takeId,old.takeId);
    assert.equal(row.spokenText,old.spokenText);
    assert.equal(row.text,old.text);
    assert.notEqual(row.sha256,old.sha256);
    assert.equal(row.approval,reviewToken(row));
    assert.deepEqual(row.segments,timedSegments(old.spokenText,500));
    assert.equal(row.timingSource,"estimated");
    assert.equal(row.sha256,digest(selected.get(row.takeId).bytes));
    counts.set(row.sha256,(counts.get(row.sha256)||0)+1);
  }
  assert.deepEqual([...counts.values()].sort(),[3,3,3,3,3,3,3,3,4,4]);
});

test("automatic rehearsal rejects the wrong speaker, group, script, audio and unsafe level",()=>{
  const {bytes,payload,baseBytes}=automaticSource();
  for (const change of [
    p=>p.clips.pop(),
    p=>p.clips[1]=p.clips[0],
    p=>p.clips[0].text="限定專用獎項，不可共用",
    p=>p.clips[0].scene="auto_other",
    p=>p.clips[0].audio=p.clips[1].audio,
    p=>p.clips[0].anchorSha256=p.clips.at(-1).anchorSha256,
    p=>p.clips[0].durationMs=2000,
    p=>p.clips[0].estimatedTruePeakDb=0
  ]) {
    const changed=structuredClone(payload);
    change(changed);
    assert.throws(()=>composeAutomatic(bytes,changed,baseBytes));
  }
  const {manifest}=composeAutomatic(bytes,payload,baseBytes);
  for (const change of [
    a=>a.replacements[0].keys.pop(),
    a=>a.replacements[0].voiceId="unknown",
    a=>a.replacements[0].jobSha256=a.replacements[1].jobSha256,
    a=>a.replacements[0].previousSha256=a.replacements[0].sha256,
    a=>a.comparisonId=null
  ]) {
    const broken=structuredClone(manifest);
    change(broken.automatic);
    assert.throws(()=>inventoryAutomatic(broken));
  }
});

test("a resealed exchange of two names or timings in the ten-line baseline cannot enter v3",()=>{
  const {v2,baseBytes,payload,bytes}=automaticSource();
  assert.throws(()=>composeAutomatic(bytes,payload,Buffer.from("different")),/原粵語示範來源/);
  const names=v2.entries.filter(r=>r.category==="award-winner" && r.voiceId==="female_lively");
  const one=names[0], two=names.find(r=>r.takeId!==one.takeId);
  assert.ok(one && two);
  for (const row of names) {
    if (![one.takeId,two.takeId].includes(row.takeId)) continue;
    row.sha256=digest("TEST ONLY "+(row.takeId===one.takeId ? two.takeId : one.takeId));
    row.approval=reviewToken(row);
  }
  assert.doesNotThrow(()=>inventoryExtra(v2));
  assert.throws(()=>composeAutomatic(Buffer.from(JSON.stringify(v2)),payload,baseBytes),/讀名或時間軸/);
  const altered=JSON.parse(bytes);
  for (const row of altered.entries.filter(r=>r.takeId===one.takeId)) {
    row.durationMs+=10;
    row.segments=timedSegments(row.spokenText,row.durationMs);
    row.approval=reviewToken(row);
  }
  assert.doesNotThrow(()=>inventoryExtra(altered));
  assert.throws(()=>composeAutomatic(Buffer.from(JSON.stringify(altered)),payload,baseBytes),/讀名或時間軸/);
});

test("automatic packaging does not take an event, arbitrary source folder, incompatible edition or destination",async()=>{
  for (const argv of [["build","--auto"],["build","--auto","--comparison","artifacts/delivery-lab-03"],
    ["build","--auto","--comparison","artifacts/delivery-lab-02","--python","https://invalid.test"],
    ["build","--auto","--extra"], ["--check","--auto","--data","a"],
    ["build","--auto","--selection","anything"],["build","--auto","--python","https://invalid.test/example"],
    ["build","--auto","--out","elsewhere"],["--auto","--check"]]) {
    await assert.rejects(main(argv),/demo_whole\.cjs build/);
  }
});

test("only the six public whole lines change, every other mapping and name keeps its original timing",()=>{
  const {base,baseBytes,choices,reply}=setup();
  const {manifest,takes,selected}=compose(baseBytes,choices,"offline-test",(folder,request,python)=>{
    assert.equal(path.basename(folder),"expressive-compare-01");
    assert.equal(python,"offline-test");
    assert.deepEqual(request,{comparisonId:choices.comparisonId,
      picks:choices.picks.map(({voiceId,scene,sha256})=>({voiceId,scene,sha256}))});
    return reply;
  });
  assert.equal(manifest.version,"demo-whole-v1");
  assert.equal(manifest.demoModel,VERSION);
  assert.equal(manifest.synthetic,true);
  assert.equal(manifest.reviewStatus,"synthetic-unreviewed");
  assert.equal(manifest.whole.baseManifestSha256,digest(baseBytes));
  assert.equal(manifest.whole.comparisonId,choices.comparisonId);
  assert.equal(manifest.whole.replacements.length,6);
  assert.equal(manifest.roles.length,70);
  assert.equal(manifest.entries.length,1580);
  assert.equal(takes.size,802);
  assert.equal(selected.size,6);
  assert.equal(JSON.stringify(manifest).includes(choices.baseVersion),false);
  assert.equal(JSON.stringify(manifest).includes(choices.planHash),false);
  assert.throws(()=>validateManifest(manifest,exampleShow()),/不可用作正式/);
  let changed=0;
  for (const [i,r] of manifest.entries.entries()) {
    const old=base.entries[i];
    if (old.sha256===r.sha256) {
      assert.deepEqual(r,old);
      continue;
    }
    changed++;
    const chosen=choices.picks.find(p=>r.key==="soundboard_"+p.scene && p.voiceId===r.voiceId);
    assert.equal(r.personality,chosen.personality);
    assert.equal(r.emotion,chosen.emotion);
    assert.equal(r.takeId,old.takeId);
    assert.equal(r.sha256,chosen.sha256);
    assert.equal(r.durationMs,500);
    assert.equal(r.timingSource,"estimated");
    assert.deepEqual(r.segments,timedSegments(old.spokenText,500));
    assert.equal(r.approval,reviewToken(r));
    assert.notEqual(r.approval,old.approval);
  }
  assert.equal(changed,6);
  assert.deepEqual(JSON.parse(baseBytes),base);
  manifest.whole.replacements[0].voiceId="wrong-voice";
  assert.throws(()=>inventory(manifest,true),/六段/);
});

test("an extra, missing, reused, different scene or role selection is never accepted",()=>{
  const {choices}=setup();
  const picks=choices.picks;
  for (const bad of [picks.slice(1),[...picks,picks[0]],...[
    {scene:"welcome"},{emotion:"neutral"},{voiceId:"female_warm"},
    {personality:"warm"},{sha256:picks[1].sha256},{...picks[1],sha256:picks[0].sha256}
  ].map(extra=>[{...picks[0],...extra},...picks.slice(1)])]) {
    assert.throws(()=>checkSix(bad),/六段/);
  }
});

test("v2 changes only ten public takes and keeps all other audio, timing and approvals",()=>{
  const {base,baseBytes,choices,reply}=setup(true);
  assert.equal(path.basename(SOURCE),"demo-whole-v1");
  assert.equal(EXTRA_VERSION,"demo-whole-v2");
  assert.equal(EXTRA_SOURCE,path.join(path.dirname(SOURCE),EXTRA_VERSION));
  const {manifest,takes,selected}=composeExtra(baseBytes,choices,"offline-test",(folder,request,python)=>{
    assert.equal(folder,path.join(path.dirname(SOURCE),"expressive-compare-02"));
    assert.equal(python,"offline-test");
    assert.deepEqual(request,{comparisonId:choices.comparisonId,
      picks:choices.picks.map(({voiceId,scene,sha256})=>({voiceId,scene,sha256}))});
    return reply;
  });
  assert.equal(manifest.version,EXTRA_VERSION);
  assert.equal(manifest.demoModel,EXTRA_VERSION);
  assert.equal(manifest.reviewStatus,"synthetic-unreviewed");
  assert.equal(manifest.whole.comparison,"expressive-compare-02");
  assert.equal(manifest.whole.selection,"voice-picks-02.json");
  assert.equal(manifest.whole.baseManifestSha256,digest(baseBytes));
  assert.equal(manifest.whole.comparisonId,choices.comparisonId);
  assert.equal(manifest.whole.replacements.length,10);
  assert.equal(manifest.roles.length,70);
  assert.equal(manifest.entries.length,1580);
  assert.equal(takes.size,802);
  assert.equal(selected.size,10);
  assert.throws(()=>validateManifest(manifest,exampleShow()),/不可用作正式/);
  assert.throws(()=>inventory(manifest,true),/虛構/);
  let changed=0;
  for (const [i,row] of manifest.entries.entries()) {
    const old=base.entries[i];
    const clip=reply.clips.find(c=>row.key==="soundboard_"+c.scene && row.voiceId===c.voiceId &&
      row.personality==="lively" && row.emotion==="excited");
    if (!clip) {
      assert.deepEqual(row,old);
      continue;
    }
    changed++;
    const receipt=manifest.whole.replacements.find(p=>p.takeId===row.takeId);
    assert.equal(receipt.previousSha256,old.sha256);
    assert.equal(receipt.sourceSha256,clip.sourceSha256);
    assert.equal(receipt.anchorSha256,clip.anchorSha256);
    assert.equal(row.takeId,old.takeId);
    assert.equal(row.sha256,clip.sha256);
    assert.equal(row.durationMs,clip.durationMs);
    assert.equal(row.timingSource,"estimated");
    assert.deepEqual(row.segments,timedSegments(old.spokenText,clip.durationMs));
    assert.equal(row.approval,reviewToken(row));
    assert.notEqual(row.approval,old.approval);
  }
  assert.equal(changed,10);
  assert.deepEqual(JSON.parse(baseBytes),base);
  const claim=manifest.whole.replacements.find(r=>r.scene==="claim_remind");
  const voice=manifest.whole.replacements.find(r=>r.voiceId!==claim.voiceId && r.anchorSha256===null);
  const saved=claim.anchorSha256;
  claim.anchorSha256=voice.sourceSha256;
  assert.throws(()=>inventoryExtra(manifest),/同聲線/);
  claim.anchorSha256=saved;
  manifest.whole.selection="voice-picks-01.json";
  assert.throws(()=>inventoryExtra(manifest),/來源/);
  manifest.whole.selection="voice-picks-02.json";
  claim.durationMs++;
  assert.throws(()=>inventoryExtra(manifest),/時序/);
});

test("the six and ten line selections, manifests and composers cannot be interchanged",()=>{
  const {baseBytes,choices,reply}=setup();
  const ten=setup(true).choices;
  assert.throws(()=>checkSix(ten.picks),/六段/);
  assert.throws(()=>checkTen(choices.picks),/十段/);
  assert.throws(()=>compose(baseBytes,ten,"",assert.fail),/六段/);
  assert.throws(()=>composeExtra(baseBytes,choices,"",assert.fail),/十段/);
  assert.throws(()=>inventoryExtra(compose(baseBytes,choices,"",()=>reply).manifest),/虛構/);
  const rest=ten.picks.slice(0,-1), last=ten.picks.at(-1);
  for (const bad of [rest,[...ten.picks,last],...[
    {scene:"claim_remind"},{personality:"warm"},{emotion:"neutral"},{voiceId:"male_host"},
    {sha256:rest[0].sha256},{scene:"welcome"}
  ].map(fields=>[...rest,{...last,...fields}])]) assert.throws(()=>checkTen(bad),/十段/);
});

test("both new whole lines require a verified same-voice unanchored source from the original scenes",()=>{
  const {baseBytes,choices,reply}=setup(true);
  const clip=reply.clips.find(c=>c.scene==="void_redraw");
  const other=reply.clips.find(c=>c.voiceId!==clip.voiceId && c.anchorSha256===null);
  const chained=reply.clips.find(c=>c.voiceId===clip.voiceId && c.scene==="bonus_hype");
  for (const anchor of [other.sourceSha256,chained.sourceSha256,digest("external"),null]) {
    clip.anchorSha256=anchor;
    assert.throws(()=>composeExtra(baseBytes,choices,"",()=>reply),/同聲線|試音來源/);
  }
});

test("rejects an unmarked base before loading and rejects a mismatched verified response",()=>{
  const {base,baseBytes,choices,reply}=setup();
  delete base.synthetic;
  assert.throws(()=>compose(Buffer.from(JSON.stringify(base)),choices,"",assert.fail),/虛構/);
  reply.clips[0].voiceId="female_lively";
  assert.throws(()=>compose(baseBytes,choices,"",()=>reply),/聲線/);
});

test("installer requires both local markers, the fixed fixture, and a sealed whole package",async t=>{
  const root=tempRoot(t);
  const cache=path.join(root,"data","audio_cache"), source=path.join(root,VERSION);
  fs.mkdirSync(cache,{recursive:true});
  fs.mkdirSync(path.join(source,"audio"),{recursive:true});
  fs.writeFileSync(path.join(root,"synthetic.only"),"isolated");
  await assert.rejects(installDemoWhole(cache,exampleShow(),source),/標記/);
  fs.writeFileSync(path.join(cache,".synthetic-testing"),"synthetic");
  await assert.rejects(installDemoWhole(cache,{...exampleShow(),prizes:[]},source),/虛構名單/);
  await assert.rejects(installDemoWhole(cache,exampleShow(),path.join(root,"other")),/指定/);
  fs.writeFileSync(path.join(source,"manifest.json"),"{}");
  fs.writeFileSync(path.join(source,"synthetic.only"),"TEST ONLY wrong digest");
  assert.throws(()=>preflightDemoWhole(source),/索引/);
  await assert.rejects(installDemoWhole(cache,exampleShow(),source),/索引/);
  const second=path.join(root,EXTRA_VERSION);
  fs.mkdirSync(path.join(second,"audio"),{recursive:true});
  fs.writeFileSync(path.join(second,"manifest.json"),"{}");
  fs.writeFileSync(path.join(second,"synthetic.only"),"TEST ONLY wrong digest");
  assert.throws(()=>preflightDemoWhole(second),/指定/);
  assert.throws(()=>preflightDemoExtra(source),/指定/);
  await assert.rejects(installDemoWhole(cache,exampleShow(),second),/指定/);
  await assert.rejects(installDemoExtra(cache,exampleShow(),source),/指定/);
  await assert.rejects(installDemoExtra(cache,{...exampleShow(),prizes:[]},second),/虛構名單/);
  assert.throws(()=>preflightDemoExtra(second),/索引/);
  await assert.rejects(installDemoExtra(cache,exampleShow(),second),/索引/);
  assert.ok(!fs.existsSync(path.join(cache,"packs")));
});

test("CLI does not accept data, production jobs, arbitrary paths or network options",async()=>{
  for (const args of [[],["build"],["build","--comparison","not-demo","--selection","other.json"],
    ["build","--work","unrelated"],["--check","--data","other"],["build","--publicEdge"]]) {
    await assert.rejects(main(args));
  }
});

test("CLI requires explicit --extra, matching fixed inputs, and no extra check flags",async()=>{
  const root=path.dirname(SOURCE);
  const args=(a,b)=>["build","--comparison",path.join(root,"expressive-compare-"+a),
    "--selection",path.join(root,"voice-picks-"+b+".json")];
  for (const argv of [args("02","02"),[...args("01","01"),"--extra"],[...args("01","02"),"--extra"],
    ["--extra",...args("02","01")],["--extra","--extra","--check"],["--check","--extra","--data","other"],
    ["build","--extra"],["--extra"]]) {
    await assert.rejects(main(argv),/demo_whole\.cjs build/);
  }
});

const editions=[
  [VERSION,preflightDemoWhole,installDemoWhole,m=>inventory(m,true)],
  [EXTRA_VERSION,preflightDemoExtra,installDemoExtra,inventoryExtra],
  [AUTO_VERSION,preflightDemoAutomatic,installDemoAutomatic,inventoryAutomatic]
];

function isolated(t) {
  const root=tempRoot(t), cache=path.join(root,"data","audio_cache");
  fs.mkdirSync(cache,{recursive:true});
  fs.writeFileSync(path.join(root,"synthetic.only"),"isolated");
  fs.writeFileSync(path.join(cache,".synthetic-testing"),"synthetic");
  return {root,cache};
}

test("all whole editions reject invalid paths, foreign roots and junctions",async t=>{
  const {root,cache}=isolated(t), foreign=isolated(t), data=exampleShow();
  for (const [version,preflight,install] of editions) {
    const source=path.join(root,version);
    for (const bad of [null,42,"","  ","bad\0path"]) {
      const invalid={name:"Error",message:/路徑/};
      assert.throws(()=>preflight(bad),invalid);
      await assert.rejects(install(cache,data,bad),invalid);
      await assert.rejects(install(bad,data,source),invalid);
    }
    const other=path.join(foreign.root,version);
    fs.mkdirSync(other);
    await assert.rejects(install(cache,data,other),/指定/);
    for (const link of [source,path.join(source,"audio")]) {
      fs.symlinkSync(other,link,"junction");
      assert.throws(()=>preflight(source),/實體/);
      await assert.rejects(install(cache,data,source),/實體/);
      fs.unlinkSync(link);
      fs.mkdirSync(link);
    }
    assert.deepEqual(fs.readdirSync(other),[]);
    assert.deepEqual(fs.readdirSync(cache),[".synthetic-testing"]);
  }
});

test("all whole editions reject malformed sealed JSON and inexact digest bytes",async t=>{
  const {root,cache}=isolated(t);
  for (const [version,preflight,install] of editions) {
    const source=path.join(root,version), marker=path.join(source,"synthetic.only");
    fs.mkdirSync(path.join(source,"audio"),{recursive:true});
    const reject=async()=>{
      const error={name:"Error",message:/全句示範索引已改動/};
      assert.throws(()=>preflight(source),error);
      await assert.rejects(install(cache,exampleShow(),source),error);
      assert.deepEqual(fs.readdirSync(cache),[".synthetic-testing"]);
    };
    for (const bytes of [Buffer.from([34,255,34]),Buffer.from("\uFEFF{}"),Buffer.from("{")]) {
      fs.writeFileSync(path.join(source,"manifest.json"),bytes);
      fs.writeFileSync(marker,digest(bytes));
      await reject();
    }
    fs.writeFileSync(path.join(source,"manifest.json"),"{}");
    fs.unlinkSync(marker);
    await reject();
    fs.symlinkSync(cache,marker,"junction");
    await reject();
    fs.unlinkSync(marker);
    const hash=digest("{}"), highBit=Buffer.from(hash);
    highBit[0]|=128;
    for (const bad of [hash+"\r\n",highBit,hash.toUpperCase(),"z".repeat(64)]) {
      fs.writeFileSync(marker,bad);
      await reject();
    }
  }
});

function packageFor(version,audio) {
  const extra=version!==VERSION;
  const {baseBytes,choices,reply}=setup(extra,audio);
  const build=extra ? composeExtra : compose;
  const {manifest}=build(baseBytes,choices,"offline",()=>reply);
  for (const clip of reply.clips) audio.set(clip.sha256,Buffer.from(clip.audio,"base64"));
  if (version!==AUTO_VERSION) return manifest;
  const {payload}=automaticSource();
  for (const clip of payload.clips) audio.set(clip.sha256,Buffer.from(clip.audio,"base64"));
  return composeAutomatic(Buffer.from(JSON.stringify(manifest)),payload,baseBytes).manifest;
}

for (const [version,preflight,install,validate] of editions) {
  test(version+" enforces ADR-0001, cleans failed staging and accepts mixed drive case",async t=>{
    const {root,cache}=isolated(t), audio=new Map();
    const source=driveCase(path.join(fs.realpathSync.native(root),version),true);
    const folder=path.join(source,"audio");
    fs.mkdirSync(folder,{recursive:true});
    const manifest=packageFor(version,audio);
    const first=manifest.entries[0];
    for (const change of [{spokenText:"頭獎"},{text:"大獎"},{segments:[{text:"，FT，"}]},
      {text:"PRIVATE-0"},{segments:[{text:"NAME-2-1"}]}]) {
      manifest.entries[0]={...first,...change};
      assert.throws(()=>validate(manifest),/分級/);
    }
    manifest.entries[0]=first;
    const bytes=Buffer.from(JSON.stringify(manifest));
    fs.writeFileSync(path.join(source,"manifest.json"),bytes);
    fs.writeFileSync(path.join(source,"synthetic.only"),digest(bytes));
    const target=driveCase(cache,false);
    await assert.rejects(install(target,exampleShow(),source),{code:"ENOENT"});
    assert.deepEqual(fs.readdirSync(cache),[".synthetic-testing"]);
    for (const row of validate(manifest).values()) {
      fs.writeFileSync(path.join(folder,row.sha256+".wav"),audio.get(row.sha256));
    }
    assert.equal(preflight(driveCase(source,false)).assets,802);
    assert.equal((await install(target,exampleShow(),source)).activeVersion,version);
  });
}
