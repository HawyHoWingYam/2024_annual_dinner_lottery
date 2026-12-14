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
  EXTRA_VERSION,EXTRA_SOURCE,checkTen,inventoryExtra,preflightDemoExtra,installDemoExtra}=require("./testing/demoWhole");
const {main,compose,composeExtra}=require("./scripts/demo_whole.cjs");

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

function setup(extra=false) {
  const base=demoJobs();
  for (const r of base.entries) {
    Object.assign(r,{ext:"wav",sha256:digest("TEST ONLY "+r.takeId),durationMs:800,
      timingSource:r.category==="award-winner"?"estimated":"measured",segments:timedSegments(r.spokenText,800)});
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
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"mc-e2e-whole-test-"));
  t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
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
