"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const cli = require("./scripts/voice_pack");
const beats = require("./scripts/edge_beats");
const {digest} = require("./speechPlan");
const {readTake,uniqueTakes} = require("./voiceProduction");

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"public-beats-"));
  t.after(()=>{
    t.mock.reset();
    fs.rmSync(dir, {recursive:true, force:true});
  });
  return name=>path.join(dir,name);
}
function mp3() {
  const bytes=Buffer.alloc(144*25,1);
  for (let i=0; i<25; i++) bytes.writeUInt32BE(0xfff364c4,i*144);
  return bytes;
}
function read(file) { return JSON.parse(fs.readFileSync(file,"utf8")); }
function write(file,value) { fs.writeFileSync(file,JSON.stringify(value)); }

// No render engine in the Node suite. The Python test can also produce these
// receipts through the real CLI contract using its temporary fake engine.
function directFixture(work, moodAnchor=false) {
  const marker=path.join(work,"render-origin.json");
  const jobs=read(path.join(work,"jobs.json"));
  const rows=read(path.join(work,"render.json"));
  const anchors=path.join(work,"anchors"),receipts=path.join(work,"render-receipts");
  const audio=row=>path.join(work,"takes",row.takeId+".wav");
  const receipt=row=>path.join(receipts,row.takeId+".json");
  function wav(id) {
    const buf=Buffer.alloc(8044);
    buf.write("RIFF",0); buf.writeUInt32LE(buf.length-8,4); buf.write("WAVEfmt ",8);
    buf.writeUInt32LE(16,16); buf.writeUInt16LE(1,20); buf.writeUInt16LE(1,22);
    buf.writeUInt32LE(16000,24); buf.writeUInt32LE(32000,28);
    buf.writeUInt16LE(2,32); buf.writeUInt16LE(16,34);
    buf.write("data",36); buf.writeUInt32LE(buf.length-44,40);
    Buffer.from(digest(id),"hex").copy(buf,44);
    return buf;
  }
  fs.mkdirSync(anchors);
  fs.mkdirSync(receipts);
  const batch={seed:42,splitLanguages:false,configSha256:digest("fixture"),anchors:{}};
  for (const voice of new Set(rows.map(row=>row.voiceId))) {
    const bytes=wav(voice);
    fs.writeFileSync(path.join(anchors,voice+".wav"),bytes);
    batch.anchors[voice]=digest(bytes);
  }
  if (moodAnchor) {
    const {voiceId,emotion}=rows[0];
    const bytes=wav("mood");
    fs.writeFileSync(path.join(anchors,voiceId+"."+emotion+".wav"),bytes);
    batch.anchors[voiceId+":"+emotion]=digest(bytes);
  }
  write(marker,{...read(marker),batch});
  const batchSha256=digest(fs.readFileSync(marker));
  for (const row of rows) {
    const {takeId,voiceId,personality,emotion}=row;
    const bytes=wav(takeId);
    fs.writeFileSync(audio(row),bytes);
    write(receipt(row),{format:"voice-take-1",batchSha256,takeId,voiceId,personality,emotion,
      textSha256:digest(row.text),instructionSha256:digest(row.instruction),
      anchorSha256:batch.anchors[voiceId+":"+emotion] ?? batch.anchors[voiceId],sha256:digest(bytes)});
  }
  return {jobs,marker,anchors,rows,audio,receipt};
}

function approveAll(work,file) {
  const {entries}=read(path.join(work,"jobs.json"));
  const scopes=require("./audioPacks").reviewScopes(entries);
  const pairs=uniqueTakes(entries).map(row=>[readTake(work,row).token,scopes.get(row.takeId)]);
  write(file,{schema:2,approved:pairs.map(([token])=>token),scopes:Object.fromEntries(pairs)});
}

test("GPU proof survives build, install and verify and rejects invalid levels or batch metadata",async t=>{
  const file=temporary(t),work=file("work"),pack=file("pack"),approval=file("approval.json");
  await cli(["prepare","--fixture","--version","gpu","--model","gpu-test","--out",work]);
  const {marker,rows,audio,receipt}=directFixture(work);
  const origin=read(marker), {batch}=origin;
  const gpu={backend:"hk-qwen3-tts",sampleRate:24000,channels:1,targetLufs:-16,truePeakLimitDbtp:-1,
    anchorTextSha256:{[rows[0].voiceId]:digest("reference")}};
  Object.assign(batch,gpu);
  write(marker,{...origin,batch:{...batch,privateNote:"discard"}});
  const batchSha256=digest(fs.readFileSync(marker));
  for (const row of rows) {
    const bytes=Buffer.concat([fs.readFileSync(audio(row)),Buffer.alloc(4000)]);
    bytes.writeUInt32LE(bytes.length-8,4);
    bytes.writeUInt32LE(24000,24);
    bytes.writeUInt32LE(48000,28);
    bytes.writeUInt32LE(bytes.length-44,40);
    fs.writeFileSync(audio(row),bytes);
    write(receipt(row),{...read(receipt(row)),batchSha256,sha256:digest(bytes),
      lufsAfter:-16,truePeakDbtp:-1,privateNote:"discard"});
  }
  const args=["--work",work,"--require-render-origin"];
  assert.equal((await cli(["coverage",...args])).renderOriginVerified,true);
  assert.equal((await cli(["review",...args])).cards,rows.length);
  approveAll(work,approval);
  await cli(["build",...args,"--fixture","--review",approval,"--out",pack]);
  const manifest=read(path.join(pack,"manifest.json"));
  const {batch:ignored,...header}=origin;
  assert.deepEqual(manifest.renderProvenance,{...header,...batch,batchSha256});
  assert(!Object.hasOwn(manifest,"renderId"));
  for (const entry of manifest.entries) {
    const {anchorSha256,textSha256,instructionSha256}=read(receipt(entry));
    assert.deepEqual(entry.renderProof,{batchSha256,anchorSha256,textSha256,instructionSha256,lufsAfter:-16,truePeakDbtp:-1});
  }
  const cache=["--fixture","--cache",file("cache")];
  await cli(["install","--pack",pack,...cache]);
  await cli(["verify",...cache]);
  const first=receipt(rows[0]),valid=read(first);
  for (const change of [{truePeakDbtp:-0.9},{lufsAfter:undefined}]) {
    write(first,{...valid,...change});
    assert.equal((await cli(["coverage",...args])).issues[0].reason,"origin-mismatch");
  }
  for (const change of [{channels:2},{anchorTextSha256:{unknown:digest("x")}},
    {anchorTextSha256:{[rows[0].voiceId]:"bad"}},{backend:"unknown-backend"},{targetLufs:-31},{truePeakLimitDbtp:1},{sampleRate:0}]) {
    write(marker,{...origin,batch:{...batch,...change}});
    await assert.rejects(cli(["coverage",...args]),/整句製作來源/);
  }
});

test("required origins reject null batches and stripped work, even orphan anchors block legacy mode",async t=>{
  const file=temporary(t),work=file("manual"),record=file("review.json");
  await cli(["prepare","--fixture","--version","manual","--model","external","--out",work]);
  write(record,{});
  const build=["build","--work",work,"--fixture","--review",record,"--out",file("pack")];
  for (const stripped of [false,true]) {
    if (stripped) {
      const name=path.join(work,"jobs.json"),jobs=read(name);
      delete jobs.renderId;
      write(name,jobs);
      fs.unlinkSync(path.join(work,"render-origin.json"));
    }
    for (const args of [build,["coverage","--work",work],["review","--work",work]]) {
      await assert.rejects(cli([...args,"--require-render-origin"]),/render-origin.json.*batch/);
    }
  }
  fs.mkdirSync(path.join(work,"anchors"));
  await assert.rejects(cli(["coverage","--work",work]),/整句製作來源/);
  await assert.rejects(cli(build),/整句製作來源/);
});

test("atomic publication retries locks, preserves existing destinations and cleans failed writes",t=>{
  const {writeFileAtomicSync,renameWithRetrySync}=require("./voiceProduction");
  const file=temporary(t),dst=file("target"),delays=[];
  const fail=code=>{throw Object.assign(new Error(code),{code});};
  const locks=["EPERM","EBUSY"];
  renameWithRetrySync("a","b",{sleepMs:ms=>delays.push(ms),renameSync:()=>{if (locks.length) fail(locks.shift());}});
  assert.deepEqual(delays,[20,40]);
  writeFileAtomicSync(dst,"old",{exclusive:true,linkSync:()=>fail("ENOSYS")});
  assert.throws(()=>writeFileAtomicSync(dst,"new",{exclusive:true}),{code:"EEXIST"});
  assert.throws(()=>writeFileAtomicSync(dst,"new",{renameSync:()=>fail("EACCES"),retries:1,sleepMs:()=>{}}),{code:"EACCES"});
  assert.equal(fs.readFileSync(dst,"utf8"),"old");
  assert.deepEqual(fs.readdirSync(file(".")),["target"]);
});

async function liveWork(t) {
  const file=temporary(t),work=file("work"),data=file("data"),record=file("approved.json");
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data,"prizes.csv"),"prize_id,label,item_name,tier,count,draw_count\nA,示範,試聽甲,Small,1,1\n");
  fs.writeFileSync(path.join(data,"awards.csv"),"section_id,section_title,name,winner_id\nD,示範,試音甲,one\n");
  await cli(["prepare","--data",data,"--model","external","--version","test","--out",work]);
  return {file,work,data,record};
}

test("live direct audio requires receipts despite approvals, counterfeit metrics and reset or stripped origins",async t=>{
  const {file,work,data,record}=await liveWork(t);
  const args=["--work",work,"--data",data],jobsFile=path.join(work,"jobs.json");
  const jobs=read(jobsFile),takes=uniqueTakes(jobs.entries);
  const marker=path.join(work,"render-origin.json"),initial=read(marker);
  const clip=row=>path.join(work,"takes",row.takeId+".mp3");
  fs.writeFileSync(clip(takes[0]),mp3());
  const partial=await cli(["coverage",...args]);
  assert.equal(partial.issues[0].reason,"origin-missing");
  assert(partial.issues.slice(1).every(i=>i.reason==="missing"));
  async function blocked() {
    approveAll(work,record);
    const report=await cli(["coverage",...args,"--review",record]);
    assert.equal(report.issues.length,takes.length);
    assert(report.issues.every(i=>i.reason==="origin-missing"));
    await assert.rejects(cli(["review",...args]),{issue:"origin-missing"});
    await assert.rejects(cli(["build",...args,"--review",record,"--out",file("blocked")]),{issue:"origin-missing"});
  }
  for (const row of takes) fs.writeFileSync(clip(row),mp3());
  await blocked();
  for (const row of takes) fs.unlinkSync(clip(row));
  const {rows,audio,receipt}=directFixture(work);
  const metrics=rows.map(({takeId,voiceId})=>({takeId,voiceId,sha256:digest(fs.readFileSync(audio({takeId})))}));
  write(path.join(work,"metrics.json"),metrics);
  const first=receipt(rows[0]);
  write(first,{...read(first),sha256:digest("different")});
  assert.equal((await cli(["coverage",...args])).issues[0].reason,"wrong-take");
  fs.unlinkSync(first);
  assert.equal((await cli(["coverage",...args])).issues[0].reason,"origin-missing");
  fs.renameSync(path.join(work,"render-receipts"),file("receipts"));
  write(marker,initial);
  await blocked();
  fs.renameSync(path.join(work,"anchors"),file("anchors"));
  fs.unlinkSync(marker);
  delete jobs.renderId;
  write(jobsFile,{...jobs,origins:metrics});
  await blocked();
});

test("CPU batches replace injected workspace provenance with compact verified proofs",async t=>{
  const {file,work,data,record}=await liveWork(t);
  const jobsFile=path.join(work,"jobs.json"),jobs=read(jobsFile),marker=path.join(work,"render-origin.json");
  jobs.renderProvenance={forged:true};
  jobs.entries[0].renderProof={forged:true};
  write(jobsFile,jobs);
  write(marker,{...read(marker),jobsSha256:digest(JSON.stringify(jobs))});
  const {receipt}=directFixture(work);
  approveAll(work,record);
  await cli(["build","--work",work,"--data",data,"--review",record,"--out",file("pack")]);
  const manifest=read(file("pack/manifest.json")),{batch,...header}=read(marker);
  const batchSha256=digest(fs.readFileSync(marker));
  assert.deepEqual(manifest.renderProvenance,{...header,...batch,batchSha256});
  for (const entry of manifest.entries) {
    const {anchorSha256,textSha256,instructionSha256}=read(receipt(entry));
    assert.deepEqual(entry.renderProof,{batchSha256,anchorSha256,textSha256,instructionSha256});
  }
});

test("strict real-data coverage distinguishes readiness from CLI errors and review publishes exclusively",async t=>{
  const {file,work,data,record}=await liveWork(t);
  const run=args=>require("node:child_process").spawnSync(process.execPath,
    [require.resolve("./scripts/voice_pack"),...args],{encoding:"utf8"});
  const base=["coverage","--work",work],plain=run(base);
  assert.equal(plain.status,0);
  assert.equal(JSON.parse(plain.stdout).sourceChecked,false);
  assert.equal(JSON.parse(plain.stdout).sourceUnchecked,true);
  for (const command of ["coverage","review"]) {
    await assert.rejects(cli([command,"--work",work,"--data",file("missing")]),/--data/);
  }
  for (const command of ["review","build","status","prepare"]) {
    const result=run([command,"--strict"]);
    assert.equal(result.status,1);
    assert.match(result.stderr,/--strict/);
  }
  await assert.rejects(cli(["status","--require-render-origin"]),/--require-render-origin/);
  assert.equal(run([...base,"--strict","--data",file("missing")]).status,1);
  const args=[...base,"--strict","--data",data];
  for (const reason of ["unavailable","pending"]) {
    await assert.rejects(cli(args),err=>err.exitCode===2 && err.report.totals[reason]>0 &&
      err.strictFailures.includes(reason==="pending" ? "unapproved" : "unavailable"));
    const result=run(args);
    assert.equal(result.status,2);
    assert(JSON.parse(result.stdout).totals[reason]>0);
    assert.doesNotMatch(result.stdout+result.stderr,/試音甲|試聽甲/);
    if (reason==="unavailable") directFixture(work);
  }
  const review=["review","--work",work,"--data",data];
  const failure=t.mock.method(fs,"linkSync",()=>{throw Object.assign(new Error("link failure"),{code:"EIO"});});
  try {
    await assert.rejects(cli(review),{code:"EIO"});
  } finally {
    failure.mock.restore();
  }
  assert(!fs.existsSync(path.join(work,"review.html")));
  assert(!fs.readdirSync(work).some(name=>name.includes(".tmp-")));
  assert.equal((await cli(["review","--work",work,"--out",file("unchecked.html")])).sourceWarning,"live-data-not-supplied");
  const checked=await cli(review);
  assert.equal(checked.sourceChecked,true);
  assert.equal(checked.sourceWarning,null);
  const html=path.join(work,"review.html"),before=fs.readFileSync(html);
  await assert.rejects(cli(review),{code:"EEXIST"});
  assert.deepEqual(fs.readFileSync(html),before);
  assert(!fs.readdirSync(work).some(name=>name.includes(".tmp-")));
  approveAll(work,record);
  const result=run([...args,"--review",record]);
  assert.equal(result.status,0,result.stderr);
  const {totals}=JSON.parse(result.stdout);
  assert.equal(totals.approved,totals.takes);
  const missing=run([...base,"--strict","--review",record]);
  assert.equal(missing.status,2);
  assert.equal(JSON.parse(missing.stdout).sourceWarning,"live-data-not-supplied");
  assert.equal(JSON.parse(missing.stdout).totals.approved,totals.takes);
  const approved=read(record);
  write(record,{...approved,flags:[{token:approved.approved[0],decision:"rejected"}]});
  const flagged=run([...args,"--review",record]);
  assert.equal(flagged.status,2);
  assert.equal(JSON.parse(flagged.stdout).totals.flagged,1);
  fs.appendFileSync(path.join(data,"awards.csv"),"D,示範,試音乙,two\n");
  assert.equal(run(args).status,1);
});

test("mood-specific receipts must match the selected reference",async t=>{
  const work=temporary(t)("render");
  await cli(["prepare","--fixture","--version","test","--emotions","neutral,happy",
    "--model","local-fixture","--out",work]);
  const {rows,receipt,marker}=directFixture(work,true);
  const coverage=()=>cli(["coverage","--work",work]);
  assert.equal((await coverage()).totals.sourceMatched,rows.length);
  const first=rows[0], proof=receipt(first);
  write(proof,{...read(proof),anchorSha256:read(marker).batch.anchors[first.voiceId]});
  assert.deepEqual((await coverage()).issues.map(i=>i.reason),["origin-mismatch"]);
});

test("direct renderer checks each take against its original role, language plan and batch",async t=>{
  const file=temporary(t),work=file("render"),other=file("second");
  const prepare=out=>cli(["prepare","--fixture","--version","test","--emotions","neutral,happy",
    "--model","local-fixture","--out",out]);
  await prepare(work);
  await prepare(other);
  const {jobs,rows,audio,receipt,marker,anchors}=directFixture(work);
  const second=directFixture(other);
  assert.notEqual(jobs.renderId,second.jobs.renderId);
  const coverage=()=>cli(["coverage","--work",work]);
  const initial=await coverage();
  assert.equal(initial.totals.sourceMatched,rows.length);
  assert.equal(initial.totals.approved,0);
  assert.equal(initial.roles.length,4);
  assert(initial.roles.every(r=>r.readyForReview));
  // Each voice's two name cues are indexed once, then covered by both moods.
  assert.deepEqual(initial.layers.filter(r=>r.layer==="names").map(r=>r.takes),[2,2]);
  assert.equal(initial.roles.reduce((n,r)=>n+r.cues,0),initial.totalCues+4);
  const first=rows[0],otherVoice=rows.find(r=>r.voiceId!==first.voiceId);
  const sameVoice=rows.find(r=>r.voiceId===first.voiceId && r.emotion!==first.emotion);
  const original=fs.readFileSync(audio(first)),proof=read(receipt(first));
  for (const [source,why] of [[otherVoice,"wrong-voice"],[sameVoice,"wrong-take"]]) {
    fs.copyFileSync(audio(source),audio(first));
    assert.deepEqual((await coverage()).issues.map(i=>i.reason),[why]);
    await assert.rejects(cli(["review","--work",work]),/聲線|原始 WAV/);
    assert(!fs.existsSync(path.join(work,"review.html")));
  }
  fs.writeFileSync(audio(first),original);
  for (const update of [{anchorSha256:digest("other")},{personality:"calm"},{emotion:"touched"},
    {textSha256:digest("changed")},{instructionSha256:digest("changed")},read(second.receipt(first))]) {
    write(receipt(first),{...proof,...update});
    assert.deepEqual((await coverage()).issues.map(i=>i.reason),["origin-mismatch"]);
  }
  fs.unlinkSync(receipt(first));
  assert.equal((await coverage()).issues[0].reason,"origin-missing");
  await assert.rejects(cli(["review","--work",work]),/製作紀錄/);
  write(receipt(first),proof);
  const plan=path.join(work,"render.json");
  for (const [target,replacement] of [[plan,Buffer.from("[]")],[marker,fs.readFileSync(second.marker)],
    [path.join(anchors,first.voiceId+".wav"),original]]) {
    const saved=fs.readFileSync(target);
    fs.writeFileSync(target,replacement);
    await assert.rejects(coverage(),/整句製作來源/);
    fs.writeFileSync(target,saved);
  }
  assert.equal((await coverage()).totals.unavailable,0);
  assert.equal((await cli(["review","--work",work])).cards,rows.length);
  const pending=file("pending.json");
  write(pending,{schema:2,approved:[],scopes:{}});
  await assert.rejects(cli(["build","--fixture","--work",work,"--review",pending,"--out",file("pack")]),/未核准/);
  assert(!fs.existsSync(file("pack")));
});

test("direct renderer keeps unrendered manual and legacy work eligible for review without claiming provenance",async t=>{
  const file=temporary(t),work=file("manual");
  await cli(["prepare","--fixture","--version","local","--model","external","--out",work]);
  const jobs=read(path.join(work,"jobs.json"));
  const rows=uniqueTakes(jobs.entries);
  rows.forEach((row,i)=>{
    const clip=mp3();
    clip[10]=i;
    fs.writeFileSync(path.join(work,"takes",row.takeId+".mp3"),clip);
  });
  const coverage=()=>cli(["coverage","--work",work]);
  for (const legacy of [false,true]) {
    if (legacy) {
      fs.unlinkSync(path.join(work,"render-origin.json"));
      await assert.rejects(coverage(),/整句製作來源/);
      delete jobs.renderId;
      write(path.join(work,"jobs.json"),jobs);
    }
    const report=await coverage();
    assert.equal(report.totals.sourceMatched,0);
    assert.equal(report.totals.unavailable,0);
    assert.equal(report.totals.pending,rows.length);
  }
});

test("offline public beat reuse preserves intended role settings, without a single fallback synthesis",async t=>{
  const file=temporary(t);
  const prep=["prepare","--fixture","--version","offline","--edge-beats","--out"];
  const reuse=file("reference"), work=file("work");
  await cli([...prep,reuse]);
  await beats({work:reuse,publicEdge:true},async()=>mp3());
  await cli([...prep,work,"--personalities","lively,warm","--emotions","neutral,happy"]);
  const never=async()=>assert.fail("No network or synthesis allowed");
  const total=await beats({work,reuse,dryRun:true},never);
  assert.deepEqual(total,{publicTakes:88,uniquePhrases:192,missingLocalNames:4,
    localFiles:1,adaptedPhrases:144,networkCalls:0});
  assert.equal(fs.existsSync(path.join(work,"phrases.json")),false);
  assert.deepEqual(await beats({work,reuse},never),total);
  const all=read(path.join(work,"phrases.json"));
  assert.equal(all.length,88);
  assert.doesNotMatch(JSON.stringify(all),/測試|示範|Demo Team/);
  assert.ok(all.some(line=>line.personality==="warm" &&
    line.parts.some(p=>p.rate!==p.sourceRate && p.pitch!==p.sourcePitch)));
  await assert.rejects(beats({work,reuse,publicEdge:true},never),/不可連線/);
  await assert.rejects(beats({work:reuse,reuse:work},never),/直接合成/);
});

test("offline mode never crosses voices or accepts changed files",async t=>{
  const file=temporary(t), reuse=file("base"), work=file("male");
  const prep=["prepare","--fixture","--version","offline","--edge-beats","--out"];
  await cli([...prep,reuse,"--voices","female_lively"]);
  await beats({work:reuse,publicEdge:true},async()=>mp3());
  await cli([...prep,work,"--voices","male_host"]);
  await assert.rejects(beats({work,reuse}),/相同聲線/);
  const eligible=file("female");
  await cli([...prep,eligible,"--voices","female_lively"]);
  fs.writeFileSync(path.join(reuse,"phrases",digest(mp3())+".mp3"),Buffer.alloc(144,0));
  await assert.rejects(beats({work:eligible,reuse}),/已變更/);
  assert.equal(fs.existsSync(path.join(eligible,"phrases.json")),false);
});

test("private inline HTML stays inside ignored local work, and rejected items block building",async t=>{
  const file=temporary(t), work=file("work");
  await cli(["prepare","--fixture","--version","local","--edge-beats","--out",work]);
  const entries=uniqueTakes(read(path.join(work,"jobs.json")).entries);
  for (const row of entries) {
    const audio=mp3();
    if (row.voiceId==="male_host") audio[8]=2;
    fs.writeFileSync(path.join(work,"takes",row.takeId+".mp3"),audio);
  }
  await assert.rejects(cli(["review","--work",work,"--inline-local"]));
  await cli(["review","--work",work]);
  const html=fs.readFileSync(path.join(work,"review.html"),"utf8");
  assert.match(html,/SHA-256/);
  assert.match(html,/default-src 'none'/);
  assert.match(html,/本機暫存/);
  assert.ok(!html.includes(mp3().toString("base64")));
  const tokens=entries.map(e=>readTake(work,e).token);
  const receipt=file("test-tokens.json");
  write(receipt,{approved:tokens,flags:[{token:tokens[0],decision:"correction"}]});
  await assert.rejects(cli(["build","--fixture","--work",work,"--review",receipt,"--out",file("pack")]),/未核准/);
  assert.equal(fs.existsSync(file("pack")),false);
});

test("coverage checks selected roles, shared uses, missing files and stale source scripts",async t=>{
  const file=temporary(t), work=file("work"), data=file("data");
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data,"prizes.csv"),"prize_id,label,item_name,tier,count,draw_count\nA,示範,試聽甲,Small,1,1\nB,示範,試聽乙,Small,1,1\n");
  const award=path.join(data,"awards.csv");
  fs.writeFileSync(award,"section_id,section_title,name,winner_id\nD,示範,試音甲,one\n");
  await cli(["prepare","--data",data,"--edge-beats","--version","coverage","--voices","male_host","--out",work]);
  const args=["coverage","--data",data,"--work",work,"--voices","male_host","--personalities","lively,formal"];
  let status=await cli(args);
  assert.equal(status.sourceChecked,true);
  assert.equal(status.sharedTakes,4);
  assert.equal(status.roles[0].cues,16);
  assert.equal(status.roles[0].unavailable,12);
  assert.equal(status.roles[1].prepared,false);
  assert.equal(status.roles[1].readyForReview,false);
  assert.doesNotMatch(JSON.stringify(status),/試音|示範|試聽/);
  const jobs=read(path.join(work,"jobs.json"));
  for(const t of uniqueTakes(jobs.entries)) fs.writeFileSync(path.join(work,"takes",t.takeId+".mp3"),mp3());
  status=await cli(args);
  assert.equal(status.roles[0].readyForReview,true);
  assert.equal(status.roles[0].pending,12);
  assert.equal(status.roles[0].approved,0);
  await cli(["review","--data",data,"--work",work]);
  const html=fs.readFileSync(path.join(work,"review.html"),"utf8");
  assert.match(html,/查看所有原稿/);
  assert.match(html,/查詢本批支援的角色組合/);
  fs.writeFileSync(award,"section_id,section_title,name,winner_id\nD,示範,試音乙,one\n");
  await assert.rejects(cli(args),/變更/);
  await assert.rejects(cli(["review","--data",data,"--work",work,"--out",file("stale.html")]),/變更/);
});

test("public-only jobs never include a name, embed waves, receive approvals or import show data",async t=>{
  const file=temporary(t), work=file("work");
  const args=["prepare","--fixture","--public-only","--edge-beats","--out",work,"--version","public"];
  await assert.rejects(cli([...args,"--cache",file("cache")]));
  await assert.rejects(cli([...args,"--data",file("data")]));
  const plan=await cli(args);
  assert.equal(plan.takes,22);
  const jobs=read(path.join(work,"jobs.json"));
  for (const row of jobs.entries) {
    assert.notEqual(row.category,"award-winner");
    fs.writeFileSync(path.join(work,"takes",row.takeId+".mp3"),mp3());
  }
  await assert.rejects(cli(["review","--work",work]),/公開/);
  await assert.rejects(cli(["review","--work",work,"--public-preview","--out",file("outside.html")]));
  await cli(["review","--work",work,"--public-preview"]);
  const html=fs.readFileSync(path.join(work,"review.html"),"utf8");
  assert.equal((html.match(/takes\/[0-9a-f]{64}\.mp3/g)||[]).length,22);
  assert.doesNotMatch(html,/approved\.json|base64|測試甲|測試乙/);
  assert.doesNotThrow(()=>new Function(html.match(/<script>([^]*)<\/script>/)[1]));
  await assert.rejects(cli(["build","--fixture","--work",work,"--review",file("none"),"--out",file("pack")]),/試音/);
  jobs.entries[0].spokenText="未核對文字";
  write(path.join(work,"jobs.json"),jobs);
  await assert.rejects(cli(["review","--work",work,"--public-preview","--out",path.join(work,"alt.html")]),/變更/);
});

test("local clause shaping differentiates coincident pauses without changing requested Cantonese pitch",async t=>{
  const file=temporary(t), reuse=file("base"), work=file("delivery");
  const prep=["prepare","--edge-beats","--fixture","--public-only","--voices","female_lively","--version","beats","--out"];
  await cli([...prep,reuse]);
  await beats({work:reuse,publicEdge:true},async()=>mp3());
  await cli([...prep,work,"--personalities","lively,playful","--emotions","neutral,happy"]);
  await assert.rejects(beats({work,publicEdge:true,delivery:true}));
  await beats({work,reuse,delivery:true});
  const lines=read(path.join(work,"phrases.json"));
  const first=lines.find(l=>l.personality==="lively" && l.emotion==="happy");
  const second=lines.find(l=>l.personality==="playful" && l.emotion==="neutral");
  assert.deepEqual(first.parts.map(p=>p.pitch),second.parts.map(p=>p.pitch));
  assert.ok(first.parts.every(p=>p.tempoChange===undefined));
  assert.ok(second.parts[0].tempoChange<0 && second.parts.at(-1).tempoChange>0);
  assert.ok(second.parts.at(-1).emphasisDb>0);
});

function testReview(cards,roles,env={}) {
  const render = require("./localVoiceReview");
  const html = render(cards,{roles,channel:"roles",version:"test",session:"test",inline:!!env.AudioContext});
  const nodes = {};
  for(const [,id] of html.matchAll(/id="([^"]+)"/g)){
    nodes[id] = {value:"",options:[],append(o){this.options.push(o);},replaceChildren(){this.options=[];}};
  }
  let saved;
  vm.runInNewContext(html.match(/<script>([^]*)<\/script>/)[1],{
    ...env, document:{getElementById:id=>nodes[id]}, window:{addEventListener(){}},
    Option:class {constructor(label,value){this.value=value;}},
    localStorage:{setItem(_,v){saved=v;},getItem(){return saved;}}
  });
  return {nodes, saved:()=>JSON.parse(saved)};
}

test("local review filters the full role, shares only that voice's names and resumes in scope",()=>{
  const roles = [
    {voiceId:"female_lively",personality:"lively",emotion:"happy"},
    {voiceId:"male_host",personality:"warm",emotion:"neutral"},
    {voiceId:"male_host",personality:"warm",emotion:"happy"}
  ];
  const cards = [0,1,2,0,1].map((r,i)=>({
    ...roles[r], voice:roles[r].voiceId, category:i>=3 ? "award-winner" : "soundboard",
    text:"測試",spoken:"測試",uses:[{number:i,text:"測試"},{number:i+1,text:"共用位置"}],
    trials:[{token:String(i),file:"takes/"+i+".wav",ext:"wav",segments:[],durationMs:1000}]
  }));
  const {nodes,saved}=testReview(cards,roles);
  nodes.inspectVoice.value="male_host";
  nodes.inspectTrait.value="formal";
  nodes.inspectMood.onchange();
  assert.equal(nodes.onlyRole.disabled,true);
  nodes.inspectTrait.value="warm";
  nodes.inspectTrait.onchange();
  nodes.onlyRole.onclick();
  assert.deepEqual(nodes.choices.options.map(o=>o.value),[2,4]);
  assert.equal(nodes.approve.disabled,true);
  nodes.nextPending.onclick();
  assert.equal(nodes.choices.value,"4");
  nodes.comment.value="請核對讀音";
  nodes.correct.onclick();
  nodes.stash.onclick();
  assert.deepEqual(saved().approved,[]);
  nodes.clearRole.onclick();
  assert.equal(nodes.choices.options.length,5);
  nodes.restore.onclick();
  assert.equal(nodes.choices.value,"4");
  assert.equal(nodes.state.textContent,"待更正");
  assert.equal(nodes.voice.disabled,true);
  nodes.nextPending.onclick();
  assert.equal(nodes.choices.value,"2");
  nodes.search.value="共用位置";
  nodes.search.oninput();
  assert.equal(nodes.choices.options.length,2);
  nodes.search.value="沒有這句";
  nodes.search.oninput();
  assert.equal(nodes.detail.hidden,true);
  nodes.loadFiles.onchange({target:{files:[
    {name:"2.wav",webkitRelativePath:"takes/2.wav"},
    {name:"3.wav",webkitRelativePath:"wrong/3.wav"}
  ]}});
  assert.match(nodes.loaded.textContent,/1 \/ 5/);
  assert.equal(nodes.approve.disabled,true);
});

test("changing a shared script renews only affected uses, preserves stable reordering and reports no private text",async t=>{
  const {reviewScopes}=require("./audioPacks");
  const file=temporary(t), data=file("data"), receipt=file("synthetic-test.json");
  fs.mkdirSync(data);
  const lines=["A,示例,測試甲,Small,1,1","B,示例,測試乙,Small,1,1"];
  function source(rows) {
    fs.writeFileSync(path.join(data,"prizes.csv"),"prize_id,label,item_name,tier,count,draw_count\n"+rows.join("\n")+"\n");
  }
  async function fresh(version) {
    const work=file(version);
    await cli(["prepare","--version",version,"--out",work,"--data",data,"--edge-beats","--voices","male_host"]);
    const jobs=read(path.join(work,"jobs.json")),takes=uniqueTakes(jobs.entries);
    for(const row of takes) fs.writeFileSync(path.join(work,"takes",row.takeId+".mp3"),mp3());
    return {work,jobs,takes};
  }
  source(lines);
  const original=await fresh("original");
  const scopes=reviewScopes(original.jobs.entries);
  const checks=original.takes.map(r=>readTake(original.work,r).token);
  const scopesByToken=Object.fromEntries(original.takes.map((r,i)=>[checks[i],scopes.get(r.takeId)]));
  const first=original.takes[0].takeId;
  const history=[{action:"heard",takeId:first,listenMs:600},{action:"correction",takeId:first,decisionMs:453},
    {action:"heard",takeId:first,listenMs:600},{action:"approved",takeId:first,decisionMs:308}];
  write(receipt,{schema:2,approved:checks,scopes:scopesByToken,history});
  const args=["coverage","--work",original.work,"--data",data,"--review",receipt];
  source([...lines].reverse());
  const report=await cli(args);
  assert.equal(report.totals.approved,checks.length);
  assert.equal(report.totals.plays,2);
  assert.equal(report.totals.listenMs,1200);
  assert.equal(report.totals.decisionMs,761);
  assert.equal(report.totals.reworkRate,1);
  assert.equal(report.totals.storedBytes,mp3().length);
  assert.equal(report.totals.audioBytes,mp3().length*checks.length);
  assert.equal(report.layers[0].voiceId,"male_host");
  source([lines[0],"B,示例,更新後的測試乙,Small,1,1"]);
  await assert.rejects(cli(args),/已變更/);
  for (const [version,rows] of [["edited",[lines[0],"B,示例,更新後的測試乙,Small,1,1"]],
      ["added",[...lines,"C,示例,測試丙,Small,1,1"]]]) {
    source(rows);
    const {work}=await fresh(version);
    const coverage=await cli(["coverage","--work",work,"--data",data,"--review",receipt]);
    assert.equal(coverage.issues.length,4);
    assert(coverage.issues.every(i=>i.reason==="scope-changed"&&i.positions.length===rows.length));
    assert.equal(coverage.totals.approved,checks.length-4);
    assert.equal(coverage.totals.pending,4);
    assert.doesNotMatch(JSON.stringify(coverage),/示例|測試甲|測試乙|測試丙/);
    await assert.rejects(cli(["build","--work",work,"--data",data,"--review",receipt,"--out",file("bad")]),/使用位置未核准/);
    assert(!fs.existsSync(file("bad")));
  }
});

test("a known wrong speaker with the entire sidecar moved cannot enter a review or build",async t=>{
  const file=temporary(t), work=file("voices");
  await cli(["prepare","--version","voices","--fixture","--edge-beats","--out",work]);
  const jobs=read(path.join(work,"jobs.json")), takes=uniqueTakes(jobs.entries);
  const clips=new Map();
  const metrics=takes.map((row,i)=>{
    const bytes=mp3();
    bytes[10]=i+10;
    const pathBase=path.join(work,"takes",row.takeId);
    fs.writeFileSync(pathBase+".mp3",bytes);
    const {metadata}=readTake(work,row);
    const timing={segments:metadata.segments,sha256:metadata.sha256,timingSource:"measured"};
    write(pathBase+".segments.json",timing);
    clips.set(row.takeId,{bytes,timing,pathBase});
    return {takeId:row.takeId,voiceId:row.voiceId,sha256:metadata.sha256};
  });
  write(path.join(work,"metrics.json"),metrics);
  const coverage=()=>cli(["coverage","--work",work]);
  assert.equal((await coverage()).issues.length,0);
  const scopes=require("./audioPacks").reviewScopes(jobs.entries);
  const tokens=takes.map(row=>readTake(work,row).token);
  const receipt=file("synthetic-test.json");
  write(receipt,{schema:2,approved:tokens,
    scopes:Object.fromEntries(tokens.map((token,i)=>[token,scopes.get(takes[i].takeId)]))});
  const [a,b]=takes.filter(r=>r.key==="soundboard_countdown").map(r=>clips.get(r.takeId));
  function swap(dst,src) {
    fs.writeFileSync(dst.pathBase+".mp3",src.bytes);
    write(dst.pathBase+".segments.json",src.timing);
  }
  swap(b,a);
  assert.equal((await coverage()).totals.unavailable,1);
  swap(a,b);
  const swapped=await coverage();
  assert.equal(swapped.totals.unavailable,2);
  assert(swapped.issues.every(i=>i.reason==="wrong-voice"));
  await assert.rejects(cli(["review","--work",work]),/已知聲線/);
  assert(!fs.existsSync(path.join(work,"review.html")));
  await assert.rejects(cli(["build","--fixture","--work",work,"--review",receipt,"--out",file("bad")]),/已知聲線/);
  assert(!fs.existsSync(file("bad")));
  swap(a,a);
  swap(b,b);
  const sameVoice=clips.get(takes.find(r=>r.key==="soundboard_congrats").takeId);
  swap(a,{bytes:sameVoice.bytes,timing:{...a.timing,sha256:digest(sameVoice.bytes)}});
  assert.equal((await coverage()).issues[0].reason,"wrong-take");
  // A new, unknown recording is visible as a replacement, never auto-approved.
  const fresh=mp3();
  fresh[10]=250;
  swap(a,{bytes:fresh,timing:{...a.timing,sha256:digest(fresh)}});
  assert.equal((await coverage()).issues[0].reason,"replacement");
  write(a.pathBase+".segments.json",a.timing);
  assert.equal((await coverage()).issues[0].reason,"timing");
  fs.writeFileSync(a.pathBase+".mp3",Buffer.from("damaged"));
  assert.equal((await coverage()).issues[0].reason,"invalid-audio");
  fs.writeFileSync(a.pathBase+".wav",Buffer.from("extra"));
  assert.equal((await coverage()).issues[0].reason,"duplicate-format");
});

test("legacy Edge work can check exact local cache references, flag missing files and block swapped speakers",async t=>{
  const {computeClipHash}=require("./speechPlan");
  const {prepareJobs}=require("./audioPacks");
  const {loadShow,roleChoices}=require("./voiceProduction");
  const file=temporary(t), work=file("legacy"), cache=file("cache");
  const jobs=prepareJobs(loadShow({fixture:true}),{version:"legacy",channel:"edge",roles:roleChoices({})});
  const takes=uniqueTakes(jobs.entries), references=[];
  for (const [i,row] of takes.entries()) {
    const dir=path.join(cache,row.voiceId);
    fs.mkdirSync(dir,{recursive:true});
    const name=path.join(dir,computeClipHash(row.voiceId,row.spokenText)+".mp3");
    const bytes=mp3();
    bytes[10]=i+1;
    fs.writeFileSync(name,bytes);
    references.push(name);
  }
  await cli(["prepare","--fixture","--edge","--cache",cache,"--version","legacy","--out",work]);
  const jobFile=path.join(work,"jobs.json"), legacy=read(jobFile);
  assert.equal(legacy.origins.length,takes.length);
  const check=(...args)=>cli(["coverage","--work",work,...args]);
  assert.equal((await check()).totals.sourceMatched,takes.length);
  delete legacy.origins; // Simulate a work directory created before the source ledger.
  write(jobFile,legacy);
  assert.equal((await check()).missingSourceTakeIds.length,takes.length);
  assert.equal((await check("--cache",cache)).totals.sourceMatched,takes.length);
  const firstSource=fs.readFileSync(references[0]);
  fs.unlinkSync(references[0]);
  const missing=await check("--cache",cache);
  assert.deepEqual(missing.missingSourceTakeIds,[takes[0].takeId]);
  assert.equal(missing.totals.unavailable,0);
  const html=file("missing-source.html");
  await cli(["review","--work",work,"--cache",cache,"--out",html]);
  assert.match(fs.readFileSync(html,"utf8"),/"unverified":true/);
  fs.writeFileSync(references[0],firstSource);
  const winner=takes.find(row=>row.category==="award-winner");
  const [a,b]=takes.filter(row=>row.key===winner.key);
  const name=row=>path.join(work,"takes",row.takeId+".mp3");
  const first=fs.readFileSync(name(a));
  fs.copyFileSync(name(b),name(a));
  fs.writeFileSync(name(b),first);
  const report=await check("--cache",cache);
  assert.equal(report.totals.unavailable,2);
  assert(report.issues.every(i=>i.reason==="wrong-voice"));
  await assert.rejects(cli(["review","--work",work,"--cache",cache]),/已知聲線/);
  assert.equal(fs.existsSync(path.join(work,"review.html")),false);
});

test("a complete listen and scope check approve one test clip only, keeping filters, history and renewals",async()=>{
  const role={voiceId:"male_host",personality:"warm",emotion:"neutral"};
  const bytes=Buffer.from("SYNTHETIC TEST ONLY");
  const cards=["soundboard","award-winner","soundboard"].map((category,i)=>({
    ...role,category,voice:role.voiceId,takeId:"test-"+i,scopeHash:digest("scope-"+i),
    text:"測試",spoken:"測試",uses:[{number:1,text:"測試"},{number:2,text:"另一用途"}],
    trials:[{token:"t"+i,audio:bytes.toString("base64"),sha256:digest(bytes),durationMs:1000,
      segments:[],timingSource:"estimated",ext:"wav",file:"takes/"+i+".wav"}]
  }));
  let active;
  class SyntheticAudio {
    currentTime=0;
    async resume() {}
    async decodeAudioData() {return {};}
    createBufferSource() {
      const ctx=this;
      return {connect(){},stop(){},start(){active=this;ctx.currentTime+=0.2;}};
    }
  }
  const {nodes,saved}=testReview(cards,[role],{
    crypto:require("node:crypto").webcrypto,atob,AudioContext:SyntheticAudio,confirm:()=>true
  });
  nodes.category.value="soundboard";
  nodes.decision.value="pending";
  nodes.search.value="測試";
  nodes.category.onchange();
  await nodes.play.onclick();
  assert.equal(nodes.approveNext.disabled,true);
  assert(active,nodes.msg.textContent);
  active.onended();
  assert.equal(nodes.approveNext.disabled,true);
  nodes.confirmUse.checked=true;
  nodes.confirmUse.onchange();
  assert.equal(nodes.approveNext.disabled,false);
  nodes.stash.onclick();
  assert.deepEqual(saved().approved,[]);
  await nodes.approveNext.onclick();
  assert.equal(nodes.choices.value,"2");
  assert.equal(nodes.search.value,"測試");
  assert.equal(nodes.approveNext.disabled,true);
  assert.equal(nodes.stop.disabled,false);
  nodes.stop.onclick();
  nodes.stash.onclick();
  const record=saved();
  assert.equal(record.schema,2);
  assert.deepEqual(record.approved,["t0"]);
  assert.deepEqual(record.scopes,{t0:cards[0].scopeHash});
  assert.equal(record.filters.category,"soundboard");
  assert.equal(record.filters.decision,"pending");
  assert.equal(record.filters.search,undefined);
  assert.deepEqual(record.history.map(h=>h.action),["heard","approved","stopped"]);
  assert.deepEqual(record.history.map(h=>h.listenMs),[1000,0,200]);
  nodes.restore.onclick();
  assert.equal(nodes.choices.value,"2");
  assert.equal(nodes.category.value,"soundboard");
  assert.equal(nodes.search.value,"");
  // Unscoped legacy receipts (or later script changes) never renew approval.
  for(const older of [{schema:1},{schema:2,scopes:{t0:digest("changed")}}]) {
    const prior={...older,approved:["t0"],cursor:"t0",flags:[{token:"t1",decision:"rejected"}]};
    await nodes.resume.onchange({target:{files:[{text:async()=>JSON.stringify(prior)}]}});
    nodes.stash.onclick();
    assert.deepEqual(saved().approved,[]);
    assert.deepEqual(saved().renew,["t0"]);
    assert.equal(saved().flags[0].decision,"rejected");
    assert.equal(nodes.confirmWrap.hidden,false);
    assert.equal(nodes.approveNext.disabled,true);
  }
});

test("C1 exact --role-matrix and --style colloquial avoid Cartesian blowup and enforce 24 kHz mono provenance", async t => {
  const { RECOMMENDED_ROLE_PAIRS } = require("./voiceProduction");
  const file = temporary(t);
  const matrixPath = file("roles-8.json");
  const roles8 = ["female_lively", "male_host"].flatMap(voiceId =>
    RECOMMENDED_ROLE_PAIRS.map(pair => ({ voiceId, ...pair }))
  );
  assert.equal(roles8.length, 8);
  write(matrixPath, { roles: roles8 });

  const work = file("colloquial-8");
  // Cannot combine --role-matrix with --voices / --personalities / --emotions
  await assert.rejects(cli(["prepare", "--fixture", "--version", "bad", "--model", "m1",
    "--role-matrix", matrixPath, "--voices", "female_lively", "--out", file("bad1")]), /--role-matrix/);
  // Cannot combine --style colloquial with --edge or --original
  await assert.rejects(cli(["prepare", "--fixture", "--version", "bad", "--model", "m1",
    "--style", "colloquial", "--original", "--out", file("bad2")]), /混用/);

  const prep = await cli(["prepare", "--fixture", "--version", "col8", "--model", "cosy-v1",
    "--role-matrix", matrixPath, "--style", "colloquial", "--out", work]);
  const jobs = read(path.join(work, "jobs.json"));
  assert.equal(jobs.roles.length, 8); // Exact 8 roles, NOT 2x3x4=24 Cartesian!
  assert.equal(jobs.style, "colloquial");
  assert.ok(jobs.roles.some(r => r.voiceId === "female_lively" && r.personality === "lively" && r.emotion === "neutral"));
  assert.ok(jobs.roles.some(r => r.voiceId === "male_host" && r.personality === "playful" && r.emotion === "playful"));
  assert.ok(jobs.entries.some(e => e.category === "lottery-open" && e.choreography?.scene === "colloquial_open"));
  assert.equal(prep.entries, jobs.entries.length);

  // Coverage also accepts --role-matrix cleanly
  const cov = await cli(["coverage", "--work", work, "--fixture", "--role-matrix", matrixPath]);
  assert.equal(cov.roles.length, 8);
  assert.equal(cov.roles.every(r => r.prepared), true);

  // String tuple syntax and duplicate rejection
  const dupMatrix = file("dup.json");
  write(dupMatrix, ["female_lively/lively/neutral", "female_lively/lively/neutral"]);
  await assert.rejects(cli(["prepare", "--fixture", "--version", "dup", "--model", "m1",
    "--role-matrix", dupMatrix, "--out", file("bad3")]), /重複/);

  // Production 24 kHz mono PCM16 enforcement when batch.sampleRate === 24000
  const work24 = file("prod24");
  await cli(["prepare", "--fixture", "--version", "p24", "--model", "gpu-v1",
    "--voices", "female_lively", "--style", "colloquial", "--out", work24]);
  const rows24 = read(path.join(work24, "render.json"));
  const marker24 = path.join(work24, "render-origin.json");
  const anchors24 = path.join(work24, "anchors");
  const receipts24 = path.join(work24, "render-receipts");
  fs.mkdirSync(anchors24);
  fs.mkdirSync(receipts24);
  function makeWav(rate, channels, seedStr) {
    const frames = Math.round(rate * 0.25);
    const dataBytes = frames * channels * 2;
    const buf = Buffer.alloc(44 + dataBytes);
    buf.write("RIFF", 0); buf.writeUInt32LE(buf.length - 8, 4); buf.write("WAVEfmt ", 8);
    buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(channels, 22);
    buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * channels * 2, 28);
    buf.writeUInt16LE(channels * 2, 32); buf.writeUInt16LE(16, 34);
    buf.write("data", 36); buf.writeUInt32LE(dataBytes, 40);
    Buffer.from(digest(seedStr), "hex").copy(buf, 44);
    return buf;
  }
  const anchorBytes = makeWav(24000, 1, "anchor-f");
  fs.writeFileSync(path.join(anchors24, "female_lively.wav"), anchorBytes);
  const batch24 = { seed: 42, splitLanguages: false, configSha256: digest("cfg"), sampleRate: 24000,
    anchors: { female_lively: digest(anchorBytes) } };
  write(marker24, { ...read(marker24), batch: batch24 });
  const batchSha256 = digest(fs.readFileSync(marker24));
  for (const row of rows24) {
    const bytes = makeWav(24000, 1, row.takeId);
    fs.writeFileSync(path.join(work24, "takes", row.takeId + ".wav"), bytes);
    write(path.join(receipts24, row.takeId + ".json"), {
      format: "voice-take-1", batchSha256, takeId: row.takeId, voiceId: row.voiceId,
      personality: row.personality, emotion: row.emotion,
      textSha256: digest(row.text), instructionSha256: digest(row.instruction),
      anchorSha256: batch24.anchors[row.voiceId], sha256: digest(bytes)
    });
  }
  assert.equal((await cli(["coverage", "--work", work24])).totals.unavailable, 0);

  // Swap take 0 to 16 kHz (even with matching receipt SHA) -> rejected by 24 kHz mono batch enforcement!
  const wrongRate = makeWav(16000, 1, "wrong-rate");
  fs.writeFileSync(path.join(work24, "takes", rows24[0].takeId + ".wav"), wrongRate);
  write(path.join(receipts24, rows24[0].takeId + ".json"), {
    format: "voice-take-1", batchSha256, takeId: rows24[0].takeId, voiceId: rows24[0].voiceId,
    personality: rows24[0].personality, emotion: rows24[0].emotion,
    textSha256: digest(rows24[0].text), instructionSha256: digest(rows24[0].instruction),
    anchorSha256: batch24.anchors[rows24[0].voiceId], sha256: digest(wrongRate)
  });
  const badCov = await cli(["coverage", "--work", work24]);
  assert.equal(badCov.totals.unavailable, 1);
  assert.equal(badCov.issues[0].reason, "invalid-audio");
});

test("--role-matrix requires lively/neutral for each voice", t => {
  const { loadRoleMatrix } = require("./voiceProduction");
  const file = temporary(t)("missing-default.json");
  write(file, { roles: [
    { voiceId: "female_lively", personality: "lively", emotion: "neutral" },
    { voiceId: "male_host", personality: "playful", emotion: "playful" }
  ] });
  assert.throws(() => loadRoleMatrix(file), /male_host\/lively\/neutral/);
});
