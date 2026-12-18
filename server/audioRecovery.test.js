"use strict";

// Temporary structural MP3 fixtures only. No renderer, web server or real data.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const {digest} = require("./speechPlan");
const {timedSegments} = require("./audioFormat");
const {createPackStore, prepareJobs, audioFileName, reviewToken, reviewScopes} = require("./audioPacks");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "synthetic-audio-recovery-"));
  t.after(() => {
    t.mock.reset();
    fs.rmSync(root, {recursive:true, force:true});
  });
  const cache = path.join(root, "cache");
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, ".synthetic-testing"), "synthetic");
  const data = {synthetic:true, awardsSections:[{sectionId:"only", title:"示範",
    winners:[{winnerId:"TEST", name:"試音", pronunciation:"試驗", department:"演練組"}]}]};
  const store = createPackStore(cache);
  function pack(version, channel="roles") {
    const job = prepareJobs(data, {version, channel, style:"original", model:"synthetic-test",
      roles:[{voiceId:"female_lively"}]});
    const source = path.join(root, "test-" + channel + "-" + version);
    const dir = path.join(source,"audio");
    fs.mkdirSync(dir,{recursive:true});
    job.synthetic = true;
    job.reviewScopes = Object.fromEntries(reviewScopes(job.entries));
    for (const [i,r] of job.entries.entries()) {
      const bytes = Buffer.alloc(144 * 25, i+1);
      for (let n=0; n<25; n++) bytes.writeUInt32BE(0xfff364c4, 144*n);
      Object.assign(r,{sha256:digest(bytes), durationMs:600, ext:"mp3",
        segments:timedSegments(r.spokenText,600), timingSource:"estimated"});
      r.approval = reviewToken(r); // Test-only integrity token for synthetic binary data.
      fs.writeFileSync(path.join(dir, audioFileName(r)), bytes);
    }
    fs.writeFileSync(path.join(source, "manifest.json"), JSON.stringify(job));
    const name = job.entries.find(r=>r.category==="award-winner");
    const req = {clipKey:name.key, text:name.text, pronunciation:name.pronunciation,
      voiceId:name.voiceId, edgeOnly:channel==="edge"};
    const folder = path.join(store.root, channel+"-"+version);
    return {source, req, folder, file:path.join(folder, "audio", audioFileName(name)),
      install:()=>store.importPack(source, {...data, edgeOnly:req.edgeOnly})};
  }
  return {cache, store, data, pack, lock:path.join(store.root, ".change-roles")};
}

for (const failed of ["roles", "edge"]) {
  test("identical MP3 remains available in the other pack after " + failed + " fails", async t=>{
    const {store,pack} = fixture(t);
    const roles = pack("one"), edge = pack("one","edge");
    await roles.install();
    await edge.install();
    assert.equal(path.basename(roles.file),path.basename(edge.file));
    const [bad,good] = failed==="roles" ? [roles,edge] : [edge,roles];
    fs.writeFileSync(bad.file,"TEST ONLY damaged");
    assert.equal(store.lookup(bad.req),null);
    assert.equal(store.lookup(bad.req,false),null);
    assert.ok(store.lookup(good.req,false));
    assert.equal(store.lookup(good.req).verified,true);
    assert.equal(store.lookup(good.req).spokenText,good.req.text);
    const status=store.getPackStatus();
    assert.ok(status.error && status[failed+"Error"]);
    assert.equal(status[(failed==="roles" ? "edge" : "roles")+"Error"],null);
  });
}

for (const channel of ["roles","edge"]) {
  test("rollback revalidates old " + channel + " even if selected index is unavailable", async t=>{
    const {pack,cache,data} = fixture(t);
    const first=pack("one",channel), second=pack("two",channel);
    const edgeOnly=channel==="edge";
    await first.install();
    await second.install();
    if (edgeOnly) fs.renameSync(path.join(second.folder,"audio"),path.join(second.folder,"intact"));
    else fs.writeFileSync(path.join(second.folder,"manifest.json"),"TEST ONLY broken");
    const service=createPackStore(cache);
    const previous = edgeOnly ? "previousEdgeVersion" : "previousVersion";
    assert.equal(service.getPackStatus()[previous],"one");
    assert.equal(service.lookup(first.req),null);
    const opts={...data,edgeOnly};
    const changed=structuredClone(opts);
    changed.awardsSections[0].winners[0].pronunciation="試三";
    await assert.rejects(service.rollbackPack(changed),/讀音/);
    const healthy=fs.readFileSync(first.file);
    fs.writeFileSync(first.file,"TEST ONLY changed");
    await assert.rejects(service.rollbackPack(opts),/摘要/);
    assert.equal(service.getPackStatus()[previous],"one");
    fs.writeFileSync(first.file,healthy);
    const restored=await service.rollbackPack(opts);
    assert.equal(restored[previous],null);
    assert.equal(restored.error,null);
    assert.equal(createPackStore(cache).lookup(first.req).version,"one");
    assert.ok(fs.existsSync(second.folder));
  });
}

test("replacing a corrupt active index preserves the last backup", async t=>{
  const {store,pack,data} = fixture(t);
  const first=pack("one"), second=pack("two");
  await first.install();
  await second.install();
  fs.writeFileSync(path.join(second.folder,"manifest.json"),"TEST ONLY corrupt");
  const replaced=await pack("three").install();
  assert.equal(replaced.previousVersion,"one");
  assert.equal((await store.rollbackPack(data)).activeVersion,"one");
});

function interrupt({cache,data,lock}, source) {
  // Exit after locking and before staging. Only this dedicated child exits.
  const code = [
    "const [modulePath,cache,source,data]=process.argv.slice(1);",
    "const {createPackStore}=require(modulePath);",
    "require('node:fs').promises.mkdtemp=()=>process.exit(74);",
    "createPackStore(cache).importPack(source,JSON.parse(data));"
  ].join("\n");
  const result=spawnSync(process.execPath,["-e",code,require.resolve("./audioPacks"),cache,source,JSON.stringify(data)],
    {encoding:"utf8",windowsHide:true,timeout:4000});
  assert.equal(result.status,74,result.stderr || result.error?.message);
  const files=fs.readdirSync(lock);
  assert.equal(files.length,1);
  assert.match(files[0],new RegExp("-"+result.pid+"-[a-f0-9]{24}$"));
  return files[0];
}

test("OS-confirmed dead local process can be recovered during the next install", async t=>{
  const env=fixture(t);
  const first=env.pack("one"), second=env.pack("two");
  await first.install();
  interrupt(env,second.source);
  assert.equal(createPackStore(env.cache).lookup(first.req).version,"one");
  const result=await second.install();
  assert.equal(result.activeVersion,"two");
  assert.equal(result.previousVersion,"one");
  assert.equal(fs.existsSync(env.lock),false);
});

test("a delayed contender cannot remove a new lock after both saw the same dead owner", async t=>{
  const env=fixture(t);
  const job=env.pack("two");
  const old=interrupt(env,job.source);
  const newer=old.replace(/-\d+-[a-f0-9]{24}$/, "-"+process.pid+"-"+"a".repeat(24));
  const rmdir=fs.promises.rmdir;
  // Schedule a winner immediately before the delayed contender's first rmdir.
  const rmdirMock = t.mock.method(fs.promises,"rmdir",async dir=>{
    if (dir===path.join(env.lock,old)) {
      fs.rmdirSync(dir);
      fs.rmdirSync(env.lock);
      fs.mkdirSync(env.lock);
      fs.mkdirSync(path.join(env.lock,newer));
    }
    return rmdir(dir);
  });
  try {
    await assert.rejects(job.install(),/audio-recovery/);
    assert.deepEqual(fs.readdirSync(env.lock),[newer]);
    await assert.rejects(job.install(),/仍在執行/);
    assert.deepEqual(fs.readdirSync(env.lock),[newer]);
    assert.ok(!fs.existsSync(job.folder));
  } finally {
    rmdirMock.mock.restore();
  }
});

test("unknown host, permission errors and legacy empty locks require manual recovery", async t=>{
  const env=fixture(t);
  const job=env.pack("two");
  const original=interrupt(env,job.source);
  const probe=t.mock.method(process,"kill",()=>{
    throw Object.assign(new Error("TEST ONLY"),{code:"EPERM"});
  });
  try {
    await assert.rejects(job.install(),/audio-recovery/);
    assert.deepEqual(fs.readdirSync(env.lock),[original]);
    const foreign=original.replace(/^owner-v1-./, ch=>ch.endsWith("0") ? "owner-v1-1" : "owner-v1-0");
    fs.renameSync(path.join(env.lock,original),path.join(env.lock,foreign));
    await assert.rejects(job.install(),/audio-recovery/);
    assert.deepEqual(fs.readdirSync(env.lock),[foreign]);
    fs.rmdirSync(path.join(env.lock,foreign));
    await assert.rejects(job.install(),/audio-recovery/);
    assert.ok(fs.existsSync(env.lock));
    assert.equal(probe.mock.callCount(),1);
  } finally {
    probe.mock.restore();
  }
});
