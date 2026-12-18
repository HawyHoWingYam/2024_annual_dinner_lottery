"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {setTimeout: wait} = require("node:timers/promises");
const {
  buildAwardWinnerKey, buildAwardWinnerScript, createTtsService, sanitizeDepartment,
  sanitizeNonTieredText, computeClipHash, digest, SOUNDBOARD_PRESETS
} = require("./ttsService");
const {audioInfo, timedSegments, validateSegments} = require("./audioFormat");
const {createPackStore, prepareJobs, validateManifest, reviewScopes, reviewToken} = require("./audioPacks");
const {loadShow, roleChoices, uniqueTakes, readTake} = require("./voiceProduction");
const cli = require("./scripts/voice_pack");

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-pack-"));
  t.after(() => {
    t.mock.reset();
    fs.rmSync(root, {force:true, recursive:true});
  });
  return name => path.join(root, name);
}

// Synthetic binary fixtures. No speech, real show data, network, or audio device.
function wav(sample = 1) {
  const bytes = Buffer.alloc(44 + 16000);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(16000, 40);
  bytes.writeInt16LE(sample, 300);
  return bytes;
}
function mp3() {
  const bytes = Buffer.alloc(144 * 25, 1);
  for (let i = 0; i < 25; i++) bytes.writeUInt32BE(0xfff364c4, i*144);
  return bytes;
}
function load(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }
function save(file, data) { fs.writeFileSync(file, JSON.stringify(data)); }

const base = {fixture:true};
const fixture = () => loadShow(base);
const roles = [{voiceId:"female_lively"}, {voiceId:"female_lively", personality:"warm", emotion:"excited"}];

async function prepared(file, version = "v1", edge = false, voices = "female_lively") {
  const work = file("work-" + version);
  const pack = file("pack-" + version);
  const receipt = file("receipt-" + version + ".json");
  const cache = file("cache");
  await cli(["prepare", "--out", work, "--version", version, "--fixture", "--voices", voices,
    ...(edge ? ["--edge","--cache",cache] : ["--model","trial-1","--personalities","lively,warm"])]);
  const jobs = load(path.join(work, "jobs.json"));
  const takes = uniqueTakes(jobs.entries);
  const approved = [], scopes = {}, expected = reviewScopes(jobs.entries);
  let i = 0;
  for (const entry of takes) {
    const target = path.join(work, "takes", entry.takeId + (edge ? ".mp3" : ".wav"));
    if (!fs.existsSync(target)) fs.writeFileSync(target, edge ? mp3() : wav(++i));
    const token=readTake(work, entry).token;
    approved.push(token);
    scopes[token]=expected.get(entry.takeId);
  }
  save(receipt, {schema:2,approved,scopes});
  const build = () => cli(["build", "--work", work, "--review", receipt, "--out", pack, "--fixture"]);
  return {pack, jobs, work, takes, receipt, build, cache};
}

test("sanitizer removes internal fields while preserving names and public merchandise", () => {
  const text = sanitizeNonTieredText("FT PT Guest tier=Grand pool:small ticketNo:DEMO-97 一等獎 頭獎 大家好");
  assert.doesNotMatch(text, /\b(?:FT|PT|Guest|tier|Grand|pool|small|ticketNo|DEMO)\b|等獎|頭獎/i);
  assert.match(text, /大家好/);
  for (const proper of ["Grand Hyatt", "Small World", "Large Bag", "Medium Roast"]) {
    assert.equal(sanitizeNonTieredText(proper), proper);
  }
  assert.equal(sanitizeDepartment("Guest"), "");
  assert.equal(buildAwardWinnerScript({name:"Small Guest", department:"PT"}), "恭喜，Small Guest！");
});

test("stable IDs, duplicate checks, independent performance and one neutral name per voice", () => {
  const data = fixture();
  const settings = {version:"one", model:"local-v2", roles};
  const jobs = prepareJobs(data, settings);
  assert.equal(jobs.entries.filter(r => r.category === "award-winner").length, 2);
  const pair = jobs.entries.filter(r => r.key === "soundboard_countdown");
  assert.equal(pair.length, 2);
  assert.notEqual(pair[0].takeId, pair[1].takeId);
  assert.match(pair[1].instruction, /興奮/);
  assert.equal(jobs.entries.find(r => r.category === "lottery-open").spokenText, "開獎喇！邊位咁好彩呢？");
  const winner = data.awardsSections[0].winners[1];
  const key = buildAwardWinnerKey("demo", 1, winner);
  data.awardsSections[0].winners.reverse();
  assert.equal(prepareJobs(data, settings).planHash, jobs.planHash);
  assert.equal(buildAwardWinnerKey("demo", 0, winner), key);
  winner.pronunciation = "測試二";
  assert.notEqual(prepareJobs(data, settings).planHash, jobs.planHash);
  data.awardsSections[0].winners.push(winner);
  assert.throws(() => prepareJobs(data, settings), /重複/);
  assert.throws(() => prepareJobs(data, {...settings,version:"../outside"}));
  assert.throws(() => prepareJobs(data, {...settings,roles:[{voiceId:"toString"}]}));
});

test("audio containers, language spans and sidecar bounds are verified", () => {
  assert.equal(audioInfo(wav(), "wav").durationMs, 1000);
  assert.equal(audioInfo(mp3(), "mp3").durationMs, 600);
  for (const bytes of [wav().subarray(0,-1), wav(0), Buffer.alloc(0), mp3()]) {
    assert.throws(() => audioInfo(bytes, "wav"));
  }
  assert.throws(() => audioInfo(mp3().subarray(1), "mp3"));
  assert.throws(() => audioInfo(wav(), "../wav"));
  const line = "多謝 Demo Team 支持！[JA]ありがとう！[/JA]開獎喇！";
  const segments = timedSegments(line, 1977);
  assert.deepEqual(segments.map(s=>s.lang), ["yue","en","yue","ja","yue"]);
  assert.equal(segments.at(-1).endMs, 1977);
  assert.deepEqual(validateSegments(line, segments, 1977), segments);
  segments[1].startMs--;
  assert.throws(() => validateSegments(line, segments, 1977));
});

test("no personal data synthesis on network and no stale name-only override", async t => {
  const file = temporary(t);
  const service = createTtsService({cacheDir:file("cache")});
  t.after(() => service.close());
  const text = "示範部，測試甲！";
  const req = {text, clipKey:"award_winner_old", voiceId:"male_host"};
  fs.mkdirSync(path.join(service.overridesDir,"male_host"), {recursive:true});
  fs.writeFileSync(path.join(service.overridesDir,"male_host", req.clipKey+".wav"), wav());
  assert.equal(service.resolveCachedClip(req), null);
  await assert.rejects(service.synthesizeToCache(req), /網上 Edge/);
  await assert.rejects(service.synthesizeToCache({...req, clipKey:"soundboard_welcome"}), /網上 Edge/);
  fs.mkdirSync(path.join(service.cacheDir,"male_host"));
  fs.writeFileSync(path.join(service.cacheDir,"male_host", computeClipHash("male_host", text)+".mp3"), mp3());
  assert.equal(service.resolveCachedClip(req).verified, false);
  assert.equal(service.resolveCachedClip({...req, edgeOnly:true}), null);
  assert.equal(service.resolveCachedClip({...req, winner:{name:"測試甲", pronunciation:"示範"}}), null);
});

test("repeat admin polling has no audio reads, lstat or readdir", t => {
  const file = temporary(t);
  const svc = createTtsService({cacheDir:file("cache"), synthesizeSegment:async()=>mp3()});
  const data = fixture();
  const original = svc.inspectCacheCoverage(data);
  for (const name of ["lstatSync", "readFileSync", "readdirSync"]) {
    const method = t.mock.method(fs, name);
    try {
      for (let n=0;n<30;n++) assert.strictEqual(svc.inspectCacheCoverage(data), original);
      assert.equal(method.mock.callCount(),0);
    } finally {
      method.mock.restore();
    }
  }
  svc.invalidateIndex();
  assert.notStrictEqual(svc.inspectCacheCoverage(data),original);
});

test("rehearsal validates spoken text and approvals, changed timing or audio need a fresh receipt", async t => {
  const file = temporary(t);
  const job = await prepared(file);
  const {work, takes, build, pack} = job;
  const page = await cli(["review","--work",work]);
  assert.equal(page.cards, takes.length);
  const html = fs.readFileSync(path.join(work,"review.html"), "utf8");
  assert.match(html, /SHA-256/);
  const script = html.match(/<script>([^]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
  const prefix = path.join(work, "takes", takes[0].takeId);
  const src = fs.readFileSync(prefix+".wav");
  fs.writeFileSync(prefix+".wav", wav(1234));
  await assert.rejects(build(), /未核准/);
  assert.equal(fs.existsSync(pack), false);
  fs.writeFileSync(prefix+".wav",src);
  save(prefix+".segments.json", {timingSource:"aligned",sha256:digest(src),segments:timedSegments(takes[0].spokenText,999)});
  await assert.rejects(build(), /未核准/);
  fs.unlinkSync(prefix+".segments.json");
  const result = await build();
  assert.equal(result.version,"v1");
  await assert.rejects(build(), /已存在/);
});

test("scope hashes survive reordering, reject changed use receipts and allow deployed legacy schema 1",async t=>{
  const file=temporary(t);
  const job=await prepared(file);
  const scopes=reviewScopes(job.jobs.entries);
  assert.deepEqual(scopes,reviewScopes([...job.jobs.entries].reverse()));
  const current=load(job.receipt);
  save(job.receipt,{schema:1,approved:current.approved});
  await assert.rejects(job.build(),/使用位置未核准/);
  save(job.receipt,current);
  await job.build();
  const manifest=load(path.join(job.pack,"manifest.json"));
  assert.equal(Object.keys(manifest.reviewScopes).length,job.takes.length);
  manifest.reviewScopes[manifest.entries[0].takeId]="missing";
  assert.throws(()=>validateManifest(manifest,fixture()),/用途/);
  delete manifest.reviewScopes;
  assert.equal(validateManifest(manifest,fixture()).size,job.takes.length);
});

test("legacy manifests without review scopes still reject shared recordings across voices", async t => {
  const job = await prepared(temporary(t), "v1", false, "female_lively,male_host");
  await job.build();
  const data = fixture();
  const manifest = load(path.join(job.pack, "manifest.json"));
  const scopes = manifest.reviewScopes;
  delete manifest.reviewScopes;
  assert.equal(validateManifest(manifest, data).size, job.takes.length);
  const cue = voice => manifest.entries.find(row => row.voiceId === voice &&
    row.key === "soundboard_countdown" && row.personality === "lively");
  const source = cue("female_lively"), copy = cue("male_host");
  for (const field of ["sha256", "ext", "durationMs", "timingSource", "segments"]) {
    copy[field] = source[field];
  }
  copy.approval = reviewToken(copy);
  assert.throws(() => validateManifest(manifest, data), /跨聲線/);
  manifest.synthetic = true;
  const testing = {...data, synthetic:true};
  assert.equal(validateManifest(manifest, testing).size, job.takes.length);
  manifest.reviewScopes = scopes;
  assert.throws(() => validateManifest(manifest, testing), /跨聲線/);
});

test("expanding 8 to 70 roles preserves the 116 existing use scopes, including shared synthetic names",()=>{
  const data=fixture();
  data.awardsSections[0].winners=Array.from({length:14},(_,i)=>({
    winnerId:"demo-"+i,name:"測試"+i,department:"合成資料"
  }));
  data.prizes.push({prizeId:"demo-2",itemName:"測試獎品二"});
  function scopeFor(version,personalities,emotions) {
    const roles=roleChoices({personalities,emotions});
    const jobs=prepareJobs(data,{version,roles,style:"edge-beats"});
    return reviewScopes(jobs.entries);
  }
  const subset=scopeFor("eight","lively,warm","neutral,happy");
  const full=scopeFor("seventy","lively,playful,warm,calm,formal","neutral,happy,excited,surprised,tense,touched,playful");
  assert.equal(subset.size,116);
  assert.equal(full.size,798);
  for (const [takeId,scope] of subset) assert.equal(full.get(takeId),scope);
});

test("validated local import/export, explicit rollback, reordering and changed readings", async t => {
  const file = temporary(t);
  const one = await prepared(file);
  const two = await prepared(file,"v2");
  await one.build();
  await two.build();
  const svc = createTtsService({cacheDir:one.cache, synthesizeSegment:async()=>mp3()});
  const data = fixture();
  const opts = {...data,fixture:true};
  assert.equal((await svc.importPack(one.pack,opts)).activeVersion,"v1");
  assert.equal(svc.inspectCacheCoverage(opts).allReady, true);
  assert.equal(svc.inspectCacheCoverage({...opts,emotion:"excited"}).readyAwards,2);
  const cue = one.takes.find(t => t.key==="soundboard_countdown" && t.personality==="lively");
  const req = {clipKey:cue.key, text:cue.text};
  assert.equal(svc.resolveCachedClip(req).version, "v1");
  assert.equal(svc.resolveCachedClip({...req, personality:"formal"}), null);
  assert.equal(svc.resolveCachedClip({...req, voiceId:"male_host"}), null);
  assert.equal(svc.resolveCachedClip({...req, edgeOnly:true}), null);
  await assert.rejects(svc.synthesizeToCache({...req,emotion:"excited"}), /缺句/);
  const winner = data.awardsSections[0].winners[1];
  const nameReq = {clipKey:buildAwardWinnerKey("demo",1,winner), text:buildAwardWinnerScript(winner), winner};
  const name = svc.resolveCachedClip({...nameReq, emotion:"excited"});
  assert.equal(name.verified,true);
  assert.equal(name.spokenText, nameReq.text);
  assert.ok(!JSON.stringify(name.segments).includes(winner.pronunciation));
  assert.equal(svc.resolveCachedClip({...nameReq,winner:{...winner,pronunciation:""}}),null);
  assert.equal(svc.resolveCachedClip({...nameReq,text:"其他名字"}),null);
  data.awardsSections[0].winners.reverse();
  assert.equal((await svc.importPack(two.pack,opts)).previousVersion,"v1");
  assert.equal((await svc.exportPack(file("backup"),opts)).version,"v2");
  assert.equal((await svc.verifyPack(opts)).version,"v2");
  winner.pronunciation = "新讀音";
  await assert.rejects(svc.rollbackPack(opts),/讀音/);
  assert.equal(svc.getPackStatus().activeVersion,"v2");
  winner.pronunciation = "測試一";
  assert.equal((await svc.rollbackPack(opts)).activeVersion,"v1");
  fs.writeFileSync(name.filePath,wav(1234));
  assert.equal(svc.resolveCachedClip(nameReq),null);
  assert.equal(svc.inspectCacheCoverage(opts).allReady,false);
});

function lockFile(t, target, code = "EBUSY", failures = Infinity, method = "readFileSync") {
  const original = fs[method];
  let attempts = 0;
  const spy = t.mock.method(fs, method, (file, ...args) => {
    if (file === target && ++attempts <= failures) throw Object.assign(new Error(code), {code});
    return original(file, ...args);
  });
  let restored = false;
  return () => {
    if (!restored) {
      restored = true;
      spy.mock.restore();
    }
    return attempts;
  };
}

async function installedRoles(t) {
  const file = temporary(t);
  const job = await prepared(file);
  await job.build();
  const store = createPackStore(job.cache);
  const data = fixture();
  const cue = job.takes.find(row => row.key === "soundboard_countdown" && row.personality === "lively");
  const req = {clipKey:cue.key, text:cue.text, voiceId:"female_lively"};
  await store.importPack(job.pack, data);
  return {file, store, data, req, cache:job.cache, pointer:path.join(store.root, "roles.json")};
}

test("brief clip locks retry once during playback and inspection", async t => {
  const {store, req} = await installedRoles(t);
  const {filePath} = store.lookup(req);
  const unlockRead = lockFile(t, filePath, "EBUSY", 1);
  try {
    assert.ok(store.lookup(req).verified);
  } finally {
    unlockRead();
  }
  assert.equal(unlockRead(), 2);
  const unlockScan = lockFile(t, filePath, "EBUSY", 1);
  try {
    assert.equal(store.inspectAudio(false).counts.corruptFiles, 0);
  } finally {
    unlockScan();
  }
  assert.equal(unlockScan(), 2);
  assert.equal(store.getPackStatus().error, null);
});

test("locked clips block legacy playback without quarantine, missing clips stay quarantined", async t => {
  const {store, cache, req} = await installedRoles(t);
  const {filePath, buffer} = store.lookup(req);
  const svc = createTtsService({cacheDir:cache, synthesizeSegment:async()=>mp3()});
  t.after(() => svc.close());
  fs.mkdirSync(path.join(cache, req.voiceId), {recursive:true});
  fs.writeFileSync(path.join(cache, req.voiceId, computeClipHash(req.voiceId, req.text)+".mp3"), mp3());
  for (const code of ["EBUSY", "EPERM", "EACCES", "EMFILE"]) {
    const unlock = lockFile(t, filePath, code);
    try {
      assert.equal(store.lookup(req), null);
      assert.ok(store.handles(req));
      assert.ok(store.lookup(req, false));
      assert.equal(store.getPackStatus().error, null);
      assert.equal(svc.resolveCachedClip(req), null);
    } finally {
      unlock();
    }
    assert.equal(unlock(), 6);
    assert.ok(store.lookup(req).verified);
    assert.ok(svc.resolveCachedClip(req).verified);
  }
  fs.unlinkSync(filePath);
  assert.equal(store.lookup(req), null);
  fs.writeFileSync(filePath, buffer);
  assert.equal(store.lookup(req, false), null);
  assert.ok(store.getPackStatus().error);
  store.refreshPacks();
  assert.ok(store.lookup(req).verified);
});

test("refresh retries metadata locks, retains verified packs and fails closed on cold start", async t => {
  const {store, cache, req, pointer} = await installedRoles(t);
  for (const target of [pointer, path.join(store.root, "roles-v1", "manifest.json")]) {
    const release = lockFile(t, target, "EBUSY", 1);
    try {
      assert.equal(store.refreshPacks().error, null);
    } finally {
      release();
    }
    assert.equal(release(), 2);
  }
  let cold;
  const unlock = lockFile(t, pointer, "EBUSY", Infinity, "lstatSync");
  try {
    cold = createPackStore(cache);
    assert.ok(cold.handles(req));
    assert.equal(cold.lookup(req), null);
    assert.match(cold.getPackStatus().error, /鎖定/);
    fs.writeFileSync(path.join(store.root, "edge.json"), "{");
    assert.throws(() => store.refreshPacks(), {code:"EBUSY"});
    assert.ok(store.getPackStatus().edgeError);
    assert.equal(store.getPackStatus().rolesError, null);
    assert.equal(store.lookup(req).version, "v1");
  } finally {
    unlock();
  }
  assert.equal(unlock(), 6);
  fs.unlinkSync(path.join(store.root, "edge.json"));
  assert.equal(cold.refreshPacks().error, null);
  assert.ok(cold.lookup(req).verified);
});

test("imports preserve unreadable rollback pointers until explicit recovery", async t => {
  const {file, store, data, pointer} = await installedRoles(t);
  const two = await prepared(file, "v2"), three = await prepared(file, "v3");
  await two.build();
  await three.build();
  await store.importPack(two.pack, data);
  const original = fs.readFileSync(pointer);
  const refs = load(pointer);
  assert.equal(refs.active.version, "v2");
  assert.equal(refs.previous.version, "v1");
  const target = path.join(store.root, "roles-v3");
  const recover = {...data, recoverPointer:true};
  const unlock = lockFile(t, pointer);
  try {
    await assert.rejects(store.importPack(three.pack, recover), {code:"EBUSY"});
  } finally {
    unlock();
  }
  assert.equal(unlock(), 3);
  assert.deepEqual(fs.readFileSync(pointer), original);
  assert.equal(fs.existsSync(target), false);

  refs.active.version = "../invalid";
  for (const contents of [JSON.stringify(refs), null, "{"]) {
    if (contents === null) fs.unlinkSync(pointer);
    else fs.writeFileSync(pointer, contents);
    await assert.rejects(store.importPack(three.pack, data), /音庫指標無法讀取/);
    await assert.rejects(store.importPack(three.pack, {...recover, fixture:true}), /獨立排練快取/);
    if (contents === null) assert.equal(fs.existsSync(pointer), false);
    else assert.deepEqual(fs.readFileSync(pointer), Buffer.from(contents));
    assert.equal(fs.existsSync(target), false);
  }
  const result = await store.importPack(three.pack, recover);
  assert.equal(result.activeVersion, "v3");
  assert.equal(result.error, null);
});

test("ordinary import keeps the previous reference when only the active manifest is corrupt", async t => {
  const {file, store, data, pointer} = await installedRoles(t);
  const two = await prepared(file, "v2"), three = await prepared(file, "v3");
  await two.build();
  await three.build();
  await store.importPack(two.pack, data);
  fs.writeFileSync(path.join(store.root, "roles-v2", "manifest.json"), "{");
  const result = await store.importPack(three.pack, data);
  assert.equal(result.activeVersion, "v3");
  assert.equal(result.previousVersion, "v1");
  assert.equal(load(pointer).previous.version, "v1");
});

test("Windows locks retry both staged directory and pointer renames", async t => {
  const {file, store, data, pointer} = await installedRoles(t);
  const job = await prepared(file, "v2");
  await job.build();
  const target = path.join(store.root, "roles-v2");
  const rename = fs.promises.rename;
  let staged = 0, switched = 0;
  const spy = t.mock.method(fs.promises, "rename", async (src, dest) => {
    if (dest === target && ++staged === 1) throw Object.assign(new Error(), {code:"EACCES"});
    if (dest === pointer && ++switched <= 2) {
      throw Object.assign(new Error(), {code:switched === 1 ? "EBUSY" : "EPERM"});
    }
    return rename(src, dest);
  });
  try {
    assert.equal((await store.importPack(job.pack, data)).activeVersion, "v2");
    assert.equal(staged, 2);
    assert.equal(switched, 3);
    assert.equal(load(pointer).active.version, "v2");
  } finally {
    spy.mock.restore();
  }
});

test("failed pointer switches remove only newly staged versions and allow immediate retry", async t => {
  const file = temporary(t);
  const store = createPackStore(file("cache"));
  const data = fixture();
  const pointer = path.join(store.root, "roles.json");
  const rename = fs.promises.rename;
  function blockPointer() {
    let attempts = 0;
    const spy = t.mock.method(fs.promises, "rename", async (src, dest) => {
      if (dest !== pointer) return rename(src, dest);
      attempts++;
      throw Object.assign(new Error("locked"), {code:"EPERM"});
    });
    let restored = false;
    return () => {
      if (!restored) {
        restored = true;
        spy.mock.restore();
      }
      return attempts;
    };
  }
  for (const version of ["v1", "v2"]) {
    const job = await prepared(file, version);
    await job.build();
    const cue = job.takes.find(row => row.key === "soundboard_countdown" && row.personality === "lively");
    const req = {clipKey:cue.key, text:cue.text};
    const prior = fs.existsSync(pointer) ? fs.readFileSync(pointer) : null;
    const unblock = blockPointer();
    try {
      await assert.rejects(store.importPack(job.pack, data), {code:"EPERM"});
    } finally {
      unblock();
    }
    assert.equal(unblock(), 4);
    assert.deepEqual(fs.readdirSync(store.root).sort(), prior ? ["roles-v1", "roles.json"] : []);
    if (prior) {
      assert.deepEqual(fs.readFileSync(pointer), prior);
      assert.equal(store.lookup(req).version, "v1");
    }
    assert.equal((await store.importPack(job.pack, data)).activeVersion, version);
    await assert.rejects(store.importPack(job.pack, data), /已存在/);
    assert.equal(store.lookup(req).version, version);
  }
  const unblock = blockPointer();
  try {
    await assert.rejects(store.rollbackPack(data), {code:"EPERM"});
  } finally {
    unblock();
  }
  assert.equal(unblock(), 4);
  assert.deepEqual(fs.readdirSync(store.root).sort(), ["roles-v1", "roles-v2", "roles.json"]);
  assert.equal(load(pointer).active.version, "v2");
});

test("a refresh error after pointer commit keeps the newly installed directory", async t => {
  const job = await prepared(temporary(t));
  await job.build();
  const store = createPackStore(job.cache);
  const unlock = lockFile(t, path.join(store.root, "roles-v1", "manifest.json"));
  try {
    await assert.rejects(store.importPack(job.pack, fixture()), {code:"EBUSY"});
  } finally {
    unlock();
  }
  assert.equal(unlock(), 3);
  assert.equal(store.refreshPacks().activeVersion, "v1");
});

test("stale or damaged role pack never falls back to a legacy file", async t => {
  const file = temporary(t);
  const job = await prepared(file);
  await job.build();
  const data = fixture();
  const svc = createTtsService({cacheDir:job.cache, synthesizeSegment:async()=>mp3()});
  const manifest = load(path.join(job.pack, "manifest.json"));
  const row = manifest.entries[0];
  const sha = row.sha256;
  row.sha256 = "../x";
  assert.throws(()=>validateManifest(manifest,data));
  row.sha256 = sha;
  row.approval = "stale";
  assert.throws(()=>validateManifest(manifest,data), /核准/);
  const filename = path.join(job.pack,"audio",sha+".wav");
  const saved = fs.readFileSync(filename);
  fs.writeFileSync(filename,wav(101));
  await assert.rejects(svc.importPack(job.pack,data), /摘要/);
  assert.equal(svc.getPackStatus().activeVersion,null);
  fs.writeFileSync(filename,saved);
  await svc.importPack(job.pack,data);
  fs.mkdirSync(path.join(job.cache,row.voiceId));
  fs.writeFileSync(path.join(job.cache,row.voiceId,computeClipHash(row.voiceId,row.text)+".mp3"),mp3());
  save(path.join(job.cache,"packs","roles.json"), {active:{version:"../x", hash:sha}});
  assert.ok(svc.refreshPacks().error);
  assert.equal(svc.resolveCachedClip({clipKey:row.key,text:row.text}), null);
});

test("Edge requires approved exact readings and fresh source hashes, independent of role packs", async t => {
  const file = temporary(t);
  const job = await prepared(file, "e1", true);
  await job.build();
  await cli(["install","--edge","--fixture","--cache",job.cache,"--pack",job.pack]);
  const svc = createTtsService({cacheDir:job.cache, synthesizeSegment:async()=>mp3()});
  const opts = {...fixture(), edgeOnly:true};
  const row = job.takes.find(t=>t.pronunciation);
  const req = {clipKey:row.key, text:row.text, edgeOnly:true};
  assert.equal(svc.inspectCacheCoverage(opts).verified,true);
  assert.equal(svc.resolveCachedClip(req), null);
  assert.equal(svc.resolveCachedClip({...req,pronunciation:row.pronunciation}).source,"edge");
  assert.equal(svc.resolveCachedClip({...req,pronunciation:row.pronunciation,edgeOnly:false}),null);
  const missing = {...opts, awardsSections: structuredClone(opts.awardsSections)};
  missing.awardsSections[0].winners[1].pronunciation = "另一讀音";
  assert.equal(svc.inspectCacheCoverage(missing).allReady,false);
  assert.equal((await cli(["verify","--fixture","--edge","--cache",job.cache])).version,"e1");
});

test("running service defers CLI import until the active segment finishes", async t => {
  const file = temporary(t);
  const job = await prepared(file);
  await job.build();
  fs.mkdirSync(job.cache);
  const svc = createTtsService({cacheDir:job.cache});
  t.after(() => svc.close());
  assert.equal(svc.getPackStatus().activeVersion,null);
  let busy = true;
  const changes = [];
  svc.setPackChangeHandler(() => changes.push(svc.getPackStatus().activeVersion));
  svc.setPackRefreshGuard(()=> !busy);
  await cli(["install","--fixture","--cache",job.cache,"--pack",job.pack]);
  for (let i=0; i<160 && !svc.getPackStatus().pendingRefresh; i++) await wait(50);
  assert.equal(svc.getPackStatus().pendingRefresh, true);
  assert.equal(svc.getPackStatus().activeVersion,null);
  assert.deepEqual(changes, []);
  busy = false;
  for (let i=0; i<160 && !svc.getPackStatus().activeVersion; i++) await wait(50);
  assert.equal(svc.getPackStatus().activeVersion,"v1");
  assert.ok(changes.length >= 1 && changes.every(v => v === "v1"), `unexpected pack changes: ${JSON.stringify(changes)}`);
});

test("fixture CLI refuses custom event CSV neighbours and linked caches before writing anything", async t => {
  const file = temporary(t);
  const job = await prepared(file);
  await job.build();
  for (const csv of ["prizes.csv","participants.csv","pool_quotas.csv","awards.csv"]) {
    const dir = file("event-" + csv);
    const cache = path.join(dir,"audio_cache");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir,csv),"not a real CSV");
    await assert.rejects(cli(["install","--fixture","--pack",job.pack,"--cache",cache]), /獨立排練快取/);
    await assert.rejects(cli(["rollback","--fixture","--edge","--cache",cache]), /獨立排練快取/);
    assert.deepEqual(fs.readdirSync(dir), [csv]);
  }
  fs.mkdirSync(file("other"));
  fs.symlinkSync(file("other"),job.cache,"junction");
  await assert.rejects(cli(["install","--fixture","--pack",job.pack,"--cache",job.cache]), /獨立排練快取/);
  assert.deepEqual(fs.readdirSync(file("other")), []);
});

test("fixture CLI keeps standalone install and rollback, rejects event imports both ways even with matching scripts", async t => {
  const file = temporary(t);
  const one = await prepared(file);
  const two = await prepared(file,"v2");
  await one.build();
  await two.build();
  const args = ["--fixture","--cache",one.cache];
  await cli(["install",...args,"--pack",one.pack]);
  await cli(["install",...args,"--pack",two.pack]);
  assert.equal((await cli(["rollback",...args])).activeVersion,"v1");
  assert.equal((await cli(["verify",...args])).version,"v1");

  // Exercise the event path solely with matching, fictional fixture CSVs.
  const dir = file("custom");
  fs.mkdirSync(dir);
  const {prizes,awardsSections:[section]} = fixture();
  fs.writeFileSync(path.join(dir,"prizes.csv"),"prize_id,label,item_name,tier,count,draw_count\n" +
    [prizes[0].prizeId,"Demo",prizes[0].itemName,"Small",1,1].join(","));
  fs.writeFileSync(path.join(dir,"awards.csv"),"section_id,section_title,subtitle,name,department,winner_id,pronunciation\n" +
    section.winners.map(w=>[section.sectionId,section.title,section.subtitle,w.name,w.department,w.winnerId,w.pronunciation].join(",")).join("\n"));
  const cache = file("standalone");
  const event = ["--data",dir,"--cache",cache];
  await assert.rejects(cli(["install",...event,"--pack",one.pack]), /獨立排練快取/);
  assert.equal(fs.existsSync(cache),false);
  const manifestFile = path.join(two.pack,"manifest.json");
  const manifest = load(manifestFile);
  delete manifest.fixture; // Legacy event package with no explicit fixture flag.
  save(manifestFile,manifest);
  await assert.rejects(cli(["install","--fixture","--cache",cache,"--pack",two.pack]), /獨立排練快取/);
  assert.equal((await cli(["install",...event,"--pack",two.pack])).activeVersion,"v2");
  const pointer = path.join(cache,"packs","roles.json");
  const before = fs.readFileSync(pointer);
  await assert.rejects(cli(["install","--fixture","--cache",cache,"--pack",one.pack]), /獨立排練快取/);
  assert.equal(fs.existsSync(path.join(cache,"packs","roles-v1")),false);
  assert.deepEqual(fs.readFileSync(pointer),before);
  // Simulate an old mixed cache. Neither rollback path may cross purposes.
  const mixed = ["--cache",file("mixed")];
  await cli(["install","--fixture",...mixed,"--pack",one.pack]);
  await cli(["install","--data",dir,...mixed,"--pack",two.pack]);
  await assert.rejects(cli(["rollback","--data",dir,...mixed]), /獨立排練快取/);
  await assert.rejects(cli(["rollback","--fixture",...mixed]), /獨立排練快取/);
  assert.equal((await cli(["status",...mixed])).activeVersion,"v2");
});

test("fixture writers recheck the destination under the channel lock and reject stale event revisions", async t => {
  const {createPackStore} = require("./audioPacks");
  const file = temporary(t);
  const one = await prepared(file), two = await prepared(file,"v2");
  await one.build();
  await two.build();
  const cache = file("isolated");
  const stale = createPackStore(cache);
  const event = createPackStore(cache);
  const suite = {...fixture(),fixture:true};
  const real = {...fixture(),fixture:false};
  const target = path.join(two.pack,"manifest.json");
  save(target,{...load(target),fixture:false});
  await event.importPack(two.pack,real);
  const pointer = path.join(cache,"packs","roles.json");
  const before = fs.readFileSync(pointer);
  assert.equal(stale.getPackStatus().activeVersion,null);
  await assert.rejects(stale.importPack(one.pack,suite),/獨立排練快取/);
  await assert.rejects(stale.rollbackPack(suite),/獨立排練快取/);
  await assert.rejects(stale.exportPack(file("wrong-purpose"),suite),/獨立排練快取/);
  assert.equal(fs.existsSync(file("wrong-purpose")),false);
  assert.equal(fs.existsSync(path.join(cache,"packs","roles-v1")),false);
  assert.deepEqual(fs.readFileSync(pointer),before);
  assert.equal((await event.verifyPack(real)).version,"v2");
});

test("fixture CLI checks the other channel and an earlier event revision before touching a standalone cache", async t => {
  const file = temporary(t);
  const one = await prepared(file);
  const two = await prepared(file,"v2");
  const backup = await prepared(file,"e1",true);
  for (const job of [one,two,backup]) await job.build();
  const {createPackStore} = require("./audioPacks");
  for (const [job,edgeOnly] of [[two,false],[backup,true]]) {
    const source = path.join(job.pack,"manifest.json");
    save(source,{...load(source),fixture:false});
    const cache = file("old-" + job.jobs.version);
    const store = createPackStore(cache);
    await store.importPack(job.pack,{...fixture(),edgeOnly});
    if (!edgeOnly) await store.importPack(one.pack,fixture());
    const before = store.getPackStatus();
    await assert.rejects(cli(["install","--fixture","--cache",cache,"--pack",one.pack]), /獨立排練快取/);
    await assert.rejects(cli(["rollback","--fixture","--cache",cache]), /獨立排練快取/);
    assert.deepEqual(store.refreshPacks(), before);
  }
});

test("six-pair blind audition only uses the exact three public scripts", async t => {
  const file = temporary(t);
  const cache = file("baseline");
  const work = file("pilot");
  const {phrases} = require("./scripts/pilot_edge");
  for (const voice of ["female_lively","male_host"]) {
    fs.mkdirSync(path.join(cache,voice),{recursive:true});
    for (const preset of SOUNDBOARD_PRESETS.filter(p => Object.hasOwn(phrases,p.id))) {
      assert.equal(phrases[preset.id].map(p=>p[0]).join(""),preset.text);
      fs.writeFileSync(path.join(cache,voice,computeClipHash(voice,preset.text)+".mp3"),mp3());
    }
  }
  const result = await cli(["prepare","--pilot","--version","pilot","--model","test","--out",work,"--cache",cache]);
  assert.equal(result.copied,6);
  for (const row of load(path.join(work,"render.json"))) {
    fs.writeFileSync(path.join(work,"takes",row.takeId+".wav"),wav());
  }
  assert.equal((await cli(["review","--work",work])).cards,6);
  assert.match(fs.readFileSync(path.join(work,"review.html"),"utf8"), /pilot-ratings\.json/);
  await assert.rejects(cli(["build","--work",work,"--out",file("pack"),"--review",file("receipt"),"--fixture"]), /試音/);
});

test("isolated synthetic helper supports same display name with distinct IDs for both channels", async t => {
  const file = temporary(t);
  const buildFixturePack = require("./testing/buildFixturePack");
  const args = {
    cacheDir:file("cache"), awardsSections:[{sectionId:"demo",title:"測試",winners:[
      {name:"示範",department:"測試組",winnerId:"one"},
      {name:"示範",department:"測試組",winnerId:"two",pronunciation:"試範"}
    ]}]
  };
  await buildFixturePack(args);
  await buildFixturePack({...args,edgeOnly:false});
  const svc = createTtsService({cacheDir:args.cacheDir, synthesizeSegment:async()=>mp3()});
  const preset = SOUNDBOARD_PRESETS[0];
  for (const edgeOnly of [true,false]) {
    assert.equal(svc.inspectCacheCoverage({...args,edgeOnly}).verified,true);
    const clip = svc.resolveCachedClip({clipKey:"soundboard_"+preset.id,text:preset.text,edgeOnly});
    assert.equal(clip.durationMs,1728);
    await assert.rejects(svc.exportPack(file("outside"),{...args,edgeOnly}),/測試音庫/);
  }
});

test("opt-in beat production rebuilds phrases from public constants and never sends names, CSV, or aliases", async t => {
  const file = temporary(t);
  const render = require("./scripts/edge_beats");
  const work = file("beats");
  const calls = [];
  const fake = async (...args) => { calls.push(args); return mp3(); };
  const result = await cli(["prepare","--fixture","--out",work,"--version","beats1","--edge-beats"]);
  assert.equal(result.entries,26);
  await assert.rejects(render({work},fake), /publicEdge/);
  assert.deepEqual(await render({work,dryRun:true},fake),{
    publicTakes:22, uniquePhrases:48, missingLocalNames:4
  });
  assert.equal(calls.length,0);
  const source = path.join(work,"jobs.json");
  const jobs = load(source);
  const original = jobs.entries[0].spokenText;
  jobs.entries[0].spokenText = "私密資料";
  save(source,jobs);
  await assert.rejects(render({work,publicEdge:true},fake), /公開句/);
  assert.equal(calls.length,0);
  jobs.entries[0].spokenText = original;
  save(source,jobs);
  await render({work,publicEdge:true},fake);
  assert.equal(calls.length,48);
  assert.doesNotMatch(JSON.stringify(calls), /測試|示範|Demo|私密|延長保養/);
  assert.equal(calls.filter(c=>c[4]==="ja").length,2);
  const pilot = calls.find(c=>c[1]==="三、二、一，");
  assert.deepEqual(pilot.slice(2), ["-7%","+5Hz","yue"]);
  const rows = load(path.join(work,"phrases.json"));
  assert.equal(rows.length,22);
  assert.equal(rows.filter(r=>r.parts.some(p=>p.lang==="ja")).length,2);
});

test("prize and award CSV loader skips participant data and uses only matching corrected cached reading", async t => {
  const file = temporary(t);
  const data = file("data");
  const work = file("beats");
  const cache = file("cache");
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data,"prizes.csv"),"prize_id,label,item_name,tier,count,draw_count\nP1,測試,Sample,Small,1,1\n");
  fs.writeFileSync(path.join(data,"awards.csv"),
    "section_id,section_title,name,department,winner_id,pronunciation\nD,示範,測試甲,示範部,A01,測試乙\n");
  const voiceId = "female_lively";
  fs.mkdirSync(path.join(cache,voiceId),{recursive:true});
  fs.writeFileSync(path.join(cache,voiceId,computeClipHash(voiceId,"示範部，測試甲！")+".mp3"),mp3());
  const args = ["prepare","--data",data,"--cache",cache,"--edge-beats","--version","demo","--voices",voiceId];
  assert.equal((await cli([...args,"--out",work])).copied,0);
  fs.writeFileSync(path.join(cache,voiceId,computeClipHash(voiceId,"示範部，測試乙！")+".mp3"),mp3());
  assert.equal((await cli([...args,"--out",file("second")])).copied,1);
});

test("H1 canonicalized zero-PII visemes preserve legacy tokens and reject tampered timings or private fields", async t => {
  const { MAX_CUE_VISEMES } = require("./audioFormat");
  const { reviewToken, verifyEntry } = require("./audioPacks");
  const line = "多謝 Demo Team 支持！[JA]ありがとう！[/JA]開獎喇！";
  const legacy = timedSegments(line, 2000);
  const validatedLegacy = validateSegments(line, legacy, 2000);
  // Byte-equivalent legacy serialization: NO empty visemes arrays injected!
  assert.equal(JSON.stringify(validatedLegacy), JSON.stringify(legacy));
  assert.equal(validatedLegacy.every(s => !Object.hasOwn(s, "visemes")), true);

  // Valid clip-relative monotonic non-overlapping visemes across mixed languages
  const withVisemes = legacy.map(seg => {
    const mid = Math.floor((seg.startMs + seg.endMs) / 2);
    return {
      ...seg,
      visemes: [
        { startMs: seg.startMs, endMs: mid, viseme: "A" },
        { startMs: mid, endMs: seg.endMs, viseme: "REST" }
      ]
    };
  });
  const canonical = validateSegments(line, withVisemes, 2000);
  assert.deepEqual(canonical, withVisemes);

  // Reject tampered viseme timings, invalid enum, empty array, extra nested/top-level properties, whole-cue overflow
  const first = legacy[0];
  const badCases = [
    [{ ...first, visemes: [] }, ...legacy.slice(1)],
    [{ ...first, visemes: [{ startMs: first.startMs - 1, endMs: first.endMs, viseme: "A" }] }, ...legacy.slice(1)],
    [{ ...first, visemes: [{ startMs: first.startMs, endMs: first.endMs + 1, viseme: "A" }] }, ...legacy.slice(1)],
    [{ ...first, visemes: [{ startMs: first.startMs + 10, endMs: first.startMs + 10, viseme: "A" }] }, ...legacy.slice(1)],
    [{ ...first, visemes: [{ startMs: first.startMs + 10.5, endMs: first.endMs, viseme: "A" }] }, ...legacy.slice(1)],
    [{ ...first, visemes: [
      { startMs: first.startMs, endMs: first.startMs + 30, viseme: "A" },
      { startMs: first.startMs + 20, endMs: first.startMs + 50, viseme: "I" }
    ] }, ...legacy.slice(1)],
    [{ ...first, visemes: [{ startMs: first.startMs, endMs: first.endMs, viseme: "X" }] }, ...legacy.slice(1)],
    [{ ...first, visemes: [{ startMs: first.startMs, endMs: first.endMs, viseme: "A", jyutping: "secret" }] }, ...legacy.slice(1)],
    [{ ...first, pronunciation: "secret", visemes: [{ startMs: first.startMs, endMs: first.endMs, viseme: "A" }] }, ...legacy.slice(1)],
    [{ ...first, extraField: 1 }, ...legacy.slice(1)]
  ];
  for (const bad of badCases) {
    assert.throws(() => validateSegments(line, bad, 2000));
  }

  // Whole-cue viseme cap enforcement
  const denseSpan = { lang: "yue", text: "你好", startMs: 0, endMs: 5000 };
  const tooMany = Array.from({ length: MAX_CUE_VISEMES + 1 }, (_, i) => ({ startMs: i * 2, endMs: i * 2 + 1, viseme: "A" }));
  assert.throws(() => validateSegments("你好", [{ ...denseSpan, visemes: tooMany }], 5000));

  // End-to-end aligned visemes on name cue with pronunciation alias + verifyEntry returns canonicalized segments
  const file = temporary(t);
  const work = file("viseme-work");
  const pack = file("viseme-pack");
  const receipt = file("viseme-receipt.json");
  const cache = file("viseme-cache");
  await cli(["prepare", "--out", work, "--version", "vis1", "--fixture", "--style", "colloquial",
    "--voices", "female_lively", "--model", "viseme-v1"]);
  const jobs = load(path.join(work, "jobs.json"));
  const takes = uniqueTakes(jobs.entries);
  const approved = [], scopes = {}, expectedScopes = reviewScopes(jobs.entries);
  let i = 0;
  for (const entry of takes) {
    const bytes = wav(++i);
    const prefix = path.join(work, "takes", entry.takeId);
    fs.writeFileSync(prefix + ".wav", bytes);
    if (entry.category === "award-winner") {
      const baseSegs = timedSegments(entry.spokenText, 1000);
      const visSegs = baseSegs.map(s => ({
        ...s,
        visemes: [
          { startMs: s.startMs, endMs: Math.min(s.endMs, s.startMs + 20), viseme: "I" },
          { startMs: Math.min(s.endMs, s.startMs + 20), endMs: s.endMs, viseme: "O" }
        ]
      }));
      save(prefix + ".segments.json", { sha256: digest(bytes), timingSource: "aligned", segments: visSegs });
    }
    const token = readTake(work, entry).token;
    approved.push(token);
    scopes[token] = expectedScopes.get(entry.takeId);
  }
  save(receipt, { schema: 2, approved, scopes });
  await cli(["build", "--work", work, "--review", receipt, "--out", pack, "--fixture"]);

  const svc = createTtsService({ cacheDir: cache, synthesizeSegment: async () => mp3() });
  const data = fixture();
  await svc.importPack(pack, { ...data, fixture: true });

  // Winner with pronunciation alias keeps canonical visemes while stripping private reading text
  const winner = data.awardsSections[0].winners[1];
  const nameClip = svc.resolveCachedClip({
    clipKey: buildAwardWinnerKey("demo", 1, winner),
    text: buildAwardWinnerScript(winner),
    winner
  });
  assert.equal(nameClip.verified, true);
  assert.equal(nameClip.timingSource, "aligned");
  assert.equal(nameClip.spokenText, buildAwardWinnerScript(winner));
  assert.ok(!JSON.stringify(nameClip.segments).includes(winner.pronunciation));
  assert.ok(nameClip.segments.every(s => s.text === "" && Array.isArray(s.visemes) && s.visemes.length === 2));

  // Mutating returned clip segments must never mutate stored pack entries
  nameClip.segments[0].visemes[0].viseme = "REST";
  const again = svc.resolveCachedClip({
    clipKey: buildAwardWinnerKey("demo", 1, winner),
    text: buildAwardWinnerScript(winner),
    winner
  });
  assert.equal(again.segments[0].visemes[0].viseme, "I");

  // Colloquial opening cue returns reviewed choreography metadata & has NO empty visemes array
  const openCue = takes.find(row => row.category === "lottery-open");
  const openClip = svc.resolveCachedClip({ clipKey: openCue.key, text: openCue.text });
  assert.equal(openClip.choreography.scene, "colloquial_open");
  assert.equal(openClip.choreography.motionPreset, "roof_open_hype");
  assert.equal(openClip.segments.every(s => !Object.hasOwn(s, "visemes")), true);

  // Tampering choreography metadata in manifest fails verification
  const manifest = load(path.join(pack, "manifest.json"));
  const openEntry = manifest.entries.find(e => e.category === "lottery-open");
  const validSegs = verifyEntry(openEntry);
  assert.deepEqual(validSegs, openEntry.segments);
  assert.equal(openEntry.approval, reviewToken({ ...openEntry, segments: validSegs }));
  openEntry.choreography = { scene: "hacked", motionPreset: "greet_wave", fallbackPreset: "greet_wave", expression: "happy", props: [] };
  assert.throws(() => verifyEntry(openEntry), /編排/);
});

test("read-only Edge verification hashes shared takes once and detects missing or damaged MP3s", async t => {
  const job = await prepared(temporary(t), "e1", true);
  await job.build();
  const store = require("./audioPacks").createPackStore(job.cache);
  await store.importPack(job.pack, {...fixture(), edgeOnly:true});
  const audio = path.join(job.cache, "packs", "edge-e1", "audio");
  const [name] = fs.readdirSync(audio);
  const file = path.join(audio, name);
  const bytes = fs.readFileSync(file);
  const spy = t.mock.method(fs, "readFileSync");
  try {
    const {counts} = store.inspectAudio(true);
    assert.ok(job.jobs.entries.length > counts.uniqueFiles);
    assert.equal(counts.verifiedFiles, counts.uniqueFiles);
    assert.equal(spy.mock.calls.filter(call => call.arguments[0] === file).length, 1);
    bytes[100] ^= 1;
    fs.writeFileSync(file, bytes);
    assert.equal(store.inspectAudio(true).counts.corruptFiles, 1);
    fs.unlinkSync(file);
    assert.equal(store.inspectAudio(true).counts.missingFiles, 1);
    fs.mkdirSync(file);
    assert.equal(store.inspectAudio(true).counts.corruptFiles, 1);
  } finally {
    spy.mock.restore();
  }
});
