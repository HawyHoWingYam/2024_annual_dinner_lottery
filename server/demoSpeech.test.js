"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {installDemo,demoJobs,exampleShow,VERSION} = require("./testing/demoSpeech");
const fixture = require("./testing/buildFixturePack");
const {createPackStore} = require("./audioPacks");
const {timedSegments} = require("./audioFormat");
const {digest} = require("./speechPlan");
const {uniqueTakes} = require("./voiceProduction");
const {main,recordNames,namePath,build} = require("./scripts/demo_speech.cjs");

function temp(t) {
  const tmp = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp,"mc-e2e-demo-unit-"));
  t.after(()=>{
    if (path.dirname(root)===tmp && path.basename(root).startsWith("mc-e2e-demo-unit-")
        && fs.lstatSync(root).isDirectory()) fs.rmSync(root,{recursive:true,force:true});
  });
  return {root,cache:path.join(root,"data","audio_cache"),source:path.join(root,VERSION)};
}

// Entirely synthetic frames. Neither a browser nor an online engine is loaded.
function mp3() {
  const b = Buffer.alloc(144*25,1);
  for (let n=0;n<25;n++) b.writeUInt32BE(0xfff364c4,144*n);
  return b;
}
function wav(n) {
  const b = Buffer.alloc(44+2400);
  b.write("RIFF");
  b.writeUInt32LE(b.length-8,4);
  b.write("WAVEfmt ",8);
  b.writeUInt32LE(16,16);
  b.writeUInt16LE(1,20);
  b.writeUInt16LE(1,22);
  b.writeUInt32LE(24000,24);
  b.writeUInt32LE(48000,28);
  b.writeUInt16LE(2,32);
  b.writeUInt16LE(16,34);
  b.write("data",36);
  b.writeUInt32LE(2400,40);
  b.writeUInt16LE(n,44);
  return b;
}

test("recording is explicit, finite, reusable and cannot accept ad-hoc text, paths or CSV",async t=>{
  const {source} = temp(t);
  for (const args of [["names"],["--publicEdge"],["names","--publicEdge","--data","CSV"],
    ["names","--publicEdge","additional words"],["build","--publicEdge"]]) {
    await assert.rejects(main(args),/只接受/);
  }
  assert.throws(()=>namePath(source,"female_lively","unsolicited text"),/固定/);
  assert.throws(()=>namePath(source,"unknown","測試1組，小青！"),/固定/);
  const sent = new Set();
  const status = await recordNames(source,async (voice,text)=>{
    assert(["female_lively","male_host"].includes(voice));
    assert.match(text,/^(測試\d+組|活動策劃部|跨區市場營運及品牌體驗測試部)，/);
    sent.add(voice+" "+text);
    return mp3();
  });
  assert.equal(sent.size,32);
  assert.equal(status.created,32);
  assert(sent.has("male_host 測試11組，夏田！"));
  const resume = await recordNames(source,()=>assert.fail("unexpected synthesis"));
  assert.deepEqual(resume,{created:0,reused:32});
});

test("both isolation markers and the exact fixture are required before selecting a source",async t=>{
  const {root,cache,source} = temp(t);
  const data = exampleShow();
  await assert.rejects(installDemo(root,data,source),/隔離/);
  fs.mkdirSync(cache,{recursive:true});
  fs.mkdirSync(source);
  await assert.rejects(installDemo(cache,data,source),/標記/);
  fs.writeFileSync(path.join(root,"synthetic.only"),"isolated");
  await assert.rejects(installDemo(cache,data,source),/標記/);
  fs.writeFileSync(path.join(cache,".synthetic-testing"),"synthetic");
  await assert.rejects(installDemo(cache,data,path.join(root,"other")),/專用/);
  const altered = exampleShow();
  altered.awardsSections[0].winners[10].pronunciation="";
  await assert.rejects(installDemo(cache,altered,source),/虛構/);
  data.prizes[0].itemName="changed";
  await assert.rejects(installDemo(cache,data,source),/虛構/);
  fs.writeFileSync(path.join(source,"manifest.json"),JSON.stringify({...demoJobs(),synthetic:false}));
  await assert.rejects(installDemo(cache,exampleShow(),source),/標記/);
  assert.equal(fs.existsSync(path.join(cache,"packs")),false);
});

test("offline demo covers all roles and fixture slots without changing the Edge fallback or production",async t=>{
  const {root,cache,source} = temp(t);
  const data = exampleShow();
  fs.writeFileSync(path.join(root,"synthetic.only"),"isolated");
  await fixture({cacheDir:cache,...data});
  await recordNames(source,async()=>mp3());
  const folder = path.join(root,"public");
  const takes = path.join(folder,"takes");
  fs.mkdirSync(takes,{recursive:true});
  const metrics = [];
  let i=0;
  for (const row of uniqueTakes(demoJobs().entries)) {
    if (row.category==="award-winner") continue;
    const bytes=wav(++i), sha256=digest(bytes);
    const segments=timedSegments(row.spokenText,50);
    const stem=path.join(takes,row.takeId);
    fs.writeFileSync(stem+".wav",bytes);
    fs.writeFileSync(stem+".segments.json",JSON.stringify({sha256,segments,timingSource:"measured"}));
    metrics.push({sha256,takeId:row.takeId,voiceId:row.voiceId});
  }
  fs.writeFileSync(path.join(folder,"metrics.json"),JSON.stringify(metrics));
  const result=await build(source,folder,pairs=>{
    for (const [,file] of pairs) fs.writeFileSync(file,wav(++i));
  });
  assert.deepEqual(result,{version:VERSION,roles:70,entries:1580,publicTakes:770,nameTakes:32,synthetic:true});
  const production = createPackStore(path.join(root,"unmarked"));
  await assert.rejects(production.importPack(source,data),/不可用作正式/);
  const status = await installDemo(cache,data,source);
  assert.equal(status.activeVersion,VERSION);
  assert.equal(status.edgeVersion,"synthetic-1");
  const store = createPackStore(cache);
  assert.equal((await store.verifyPack({...data,synthetic:true})).assets,802);
  await assert.rejects(store.verifyPack(data),/不可用作正式/);
  const entries=demoJobs().entries;
  for (const role of status.roles) {
    const row=entries.find(r=>r.key==="soundboard_countdown" && r.voiceId===role.voiceId &&
      r.personality===role.personality && r.emotion===role.emotion);
    assert.equal(store.lookup({...row,clipKey:row.key}).audioMime,"audio/wav");
  }
  const alias=entries.find(r=>r.pronunciation);
  const reading=store.lookup({...alias,clipKey:alias.key});
  assert.equal(reading.spokenText,alias.text);
  assert.equal(reading.timingSource,"estimated");
  assert.equal(store.lookup({...alias,clipKey:alias.key,pronunciation:""}),null);
  fs.unlinkSync(path.join(cache,".synthetic-testing"));
  assert(createPackStore(cache).getPackStatus().error);
});
