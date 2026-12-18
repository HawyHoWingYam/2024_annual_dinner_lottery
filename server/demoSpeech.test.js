"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {installDemo,demoJobs,exampleShow,VERSION,checkCache,assertNonTieredEntries} = require("./testing/demoSpeech");
const fixture = require("./testing/buildFixturePack");
const {createPackStore} = require("./audioPacks");
const {timedSegments} = require("./audioFormat");
const {digest} = require("./speechPlan");
const {uniqueTakes} = require("./voiceProduction");
const {main,recordNames,namePath,build} = require("./scripts/demo_speech.cjs");

function removeTempRoot(root,expectedPrefix) {
  if (path.dirname(root)===path.resolve(os.tmpdir()) && path.basename(root).startsWith(expectedPrefix) &&
      fs.lstatSync(root,{throwIfNoEntry:false})?.isDirectory()) {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:25});
  }
}

function driveCase(file,upper) {
  return process.platform==="win32" ? file.replace(/^[a-z](?=:)/i,c=>upper ? c.toUpperCase() : c.toLowerCase()) : file;
}

function temp(t) {
  const tmp = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp,"mc-e2e-demo-unit-"));
  t.after(()=>removeTempRoot(root,"mc-e2e-demo-unit-"));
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
  const empty=isolated(t);
  fs.mkdirSync(path.join(empty.source,"audio"));
  fs.copyFileSync(path.join(source,"manifest.json"),path.join(empty.source,"manifest.json"));
  await assert.rejects(installDemo(driveCase(empty.cache,true),data,driveCase(empty.source,false)),{code:"ENOENT"});
  assert.deepEqual(fs.readdirSync(empty.cache),[".synthetic-testing"]);
  const status = await installDemo(driveCase(cache,false),data,driveCase(fs.realpathSync.native(source),true));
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

function isolated(t) {
  const dirs=temp(t);
  fs.mkdirSync(dirs.cache,{recursive:true});
  fs.mkdirSync(dirs.source);
  fs.writeFileSync(path.join(dirs.root,"synthetic.only"),"isolated");
  fs.writeFileSync(path.join(dirs.cache,".synthetic-testing"),"synthetic");
  return dirs;
}

test("rejects invalid paths before resolving and tolerates repeated cleanup",async t=>{
  const {root,cache,source}=isolated(t);
  const data=exampleShow();
  for (const bad of [null,42,"","  ","bad\0path"]) {
    assert.throws(()=>checkCache(bad),{name:"Error",message:/路徑/});
    await assert.rejects(installDemo(bad,data,source),{name:"Error",message:/路徑/});
    await assert.rejects(installDemo(cache,data,bad),{name:"Error",message:/路徑/});
  }
  assert.throws(()=>checkCache(path.resolve("mc-e2e-outside/data/audio_cache")),/隔離/);
  for (const upper of [false,true]) assert.equal(checkCache(driveCase(cache,upper)),driveCase(root,upper));
  assert.deepEqual(fs.readdirSync(cache),[".synthetic-testing"]);
  removeTempRoot(root,"mc-e2e-demo-unit-");
  removeTempRoot(root,"mc-e2e-demo-unit-");
});

test("only the trusted temp prefix may expand between cache and source",async t=>{
  const {root}=temp(t);
  const alias=path.join(root,"TEMP~1"), expanded=path.join(root,"expanded temp");
  fs.mkdirSync(expanded);
  fs.symlinkSync(expanded,alias,"junction");
  const stub=t.mock.method(os,"tmpdir",()=>alias);
  try {
    const cache=path.join(alias,"mc-e2e-alias","data","audio_cache");
    const source=path.join(alias,"mc-e2e-alias",VERSION);
    fs.mkdirSync(cache,{recursive:true});
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(alias,"mc-e2e-alias","synthetic.only"),"isolated");
    fs.writeFileSync(path.join(cache,".synthetic-testing"),"synthetic");
    fs.writeFileSync(path.join(source,"manifest.json"),"{}");
    const real=fs.realpathSync.native || fs.realpathSync;
    await assert.rejects(installDemo(real(cache),exampleShow(),source),/示範音庫標記/);
    await assert.rejects(installDemo(cache,exampleShow(),real(source)),/示範音庫標記/);
  } finally {
    stub.mock.restore();
  }
});

test("rejects redirected cache and dangling or non-directory packs without mutation",async t=>{
  const {root,cache,source}=isolated(t);
  const target=path.join(root,"target");
  fs.renameSync(cache,target);
  fs.symlinkSync(target,cache,"junction");
  const reject=()=>assert.rejects(installDemo(cache,exampleShow(),source),/實體/);
  await reject();
  assert.deepEqual(fs.readdirSync(target),[".synthetic-testing"]);
  fs.unlinkSync(cache);
  fs.renameSync(target,cache);
  const packs=path.join(cache,"packs");
  fs.symlinkSync(target,packs,"junction");
  await reject();
  assert(fs.lstatSync(packs).isSymbolicLink());
  assert(!fs.existsSync(target));
  fs.unlinkSync(packs);
  fs.writeFileSync(packs,"keep");
  await reject();
  assert.equal(fs.readFileSync(packs,"utf8"),"keep");
  assert.deepEqual(fs.readdirSync(cache).sort(),[".synthetic-testing","packs"]);
});

test("isolation markers and JSON require exact BOM-free UTF-8",async t=>{
  const {root,cache,source}=isolated(t);
  for (const [file,value] of [[path.join(root,"synthetic.only"),"isolated"],[path.join(cache,".synthetic-testing"),"synthetic"]]) {
    for (const bad of [Buffer.from([255]),"\uFEFF"+value,value+"\r\n"]) {
      fs.writeFileSync(file,bad);
      assert.throws(()=>checkCache(cache),/隔離示範標記不符/);
    }
    fs.unlinkSync(file);
    fs.symlinkSync(source,file,"junction");
    assert.throws(()=>checkCache(cache),/隔離示範標記不符/);
    fs.unlinkSync(file);
    fs.writeFileSync(file,value);
  }
  for (const bad of ["{","\uFEFF{}",Buffer.from([34,255,34])]) {
    fs.writeFileSync(path.join(source,"manifest.json"),bad);
    await assert.rejects(installDemo(cache,exampleShow(),source),{name:"Error",message:/示範音庫標記/});
  }
  assert.deepEqual(fs.readdirSync(cache),[".synthetic-testing"]);
});

test("ADR-0001 preserves proper names across all public fields and jobs",()=>{
  const {awardsSections,prizes}=exampleShow();
  const fields=awardsSections.flatMap(s=>[s.title,s.subtitle,...s.winners.flatMap(w=>[w.name,w.department,w.pronunciation])])
    .concat(prizes.map(p=>p.itemName)).filter(Boolean);
  assertNonTieredEntries(fields.map(text=>({text,spokenText:text})));
  const {entries}=demoJobs();
  assert.equal(entries.length,1580);
  assertNonTieredEntries(entries);
  for (const name of ["Grand Hyatt","Small World"]) {
    assert(fields.some(text=>text.includes(name)));
    assert(entries.some(row=>row.text.includes(name)));
  }
});

test("ADR-0001 rejects caption, speech and segment leaks before import",async t=>{
  const {cache,source}=isolated(t);
  const manifest=demoJobs();
  for (const row of manifest.entries) Object.assign(row,{ext:"wav",sha256:digest(row.takeId),
    timingSource:row.category==="award-winner"?"estimated":"measured"});
  const first=manifest.entries[0];
  for (const change of [{text:"頭獎"},{spokenText:"特等獎"},{text:"[en]FT[/en]"},{spokenText:"PRIVATE-0"},
    {segments:[{text:"，大獎、"}]},{segments:[{text:"name-1-0"}]}]) {
    manifest.entries[0]={...first,...change};
    assert.throws(()=>assertNonTieredEntries(manifest.entries),/分級/);
    fs.writeFileSync(path.join(source,"manifest.json"),JSON.stringify(manifest));
    await assert.rejects(installDemo(cache,exampleShow(),source),/分級/);
    assert.deepEqual(fs.readdirSync(cache),[".synthetic-testing"]);
  }
});
