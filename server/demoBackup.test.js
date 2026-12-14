"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createPackStore, audioFileName} = require("./audioPacks");
const {exampleShow, VERSION: SPEECH, VOICES} = require("./testing/demoSpeech");
const {VERSION, demoBackupJobs, preflightDemoBackup, installDemoBackup} = require("./testing/demoBackup");
const {main, build} = require("./scripts/demo_backup.cjs");
const {namePath} = require("./scripts/demo_speech.cjs");
const fixture = require("./testing/buildFixturePack");

// Structural MP3 fixtures only. No service, browser, private file or network.
function mp3(id) {
  const bytes = Buffer.alloc(144 * 25, id);
  for (let frame = 0; frame < 25; frame++) bytes.writeUInt32BE(0xfff364c4, 144 * frame);
  return bytes;
}

function isolated(t) {
  const tmp = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, "mc-e2e-backup-test-"));
  t.after(() => {
    if (path.dirname(root) === tmp && path.basename(root).startsWith("mc-e2e-backup-test-") &&
        fs.lstatSync(root).isDirectory()) fs.rmSync(root, {recursive:true, force:true});
  });
  const cache = path.join(root, "data", "audio_cache");
  const source = path.join(root, VERSION);
  const names = path.join(root, SPEECH, "names");
  fs.mkdirSync(cache, {recursive:true});
  fs.mkdirSync(names, {recursive:true});
  fs.writeFileSync(path.join(root, "synthetic.only"), "isolated");
  fs.writeFileSync(path.join(cache, ".synthetic-testing"), "synthetic");
  const byTake = new Map();
  for (const row of demoBackupJobs().entries) {
    if (row.category !== "award-winner" || byTake.has(row.takeId)) continue;
    const file = namePath(names, row.voiceId, row.spokenText);
    const bytes = mp3(byTake.size+1);
    fs.writeFileSync(file, bytes, {flag:"wx"});
    byTake.set(row.takeId, {file, bytes});
  }
  assert.equal(byTake.size, 32);
  const calls = [];
  const record = async (voiceId, text, lang) => {
    calls.push({voiceId, text, lang});
    return mp3(80 + calls.length);
  };
  return {root, cache, source, names, byTake, calls, record};
}

const expected = {
  version:"demo-backup-v1", synthetic:true, channel:"edge", roles:2,
  entries:84, assets:72, nameTakes:32, publicTakes:40
};

test("the demo 3A CLI previews a fixed set and refuses external inputs", async () => {
  const dry = {...expected, dryRun:true, publicRequests:44};
  assert.deepEqual(await main([]), dry);
  assert.deepEqual(await main(["--dry-run"]), dry);
  for (const input of [["--publicEdge", "other"], ["--out", "folder"], ["--check","--publicEdge"],
    ["--publicEdge", "--text", "hello"], ["--voice", "other"], ["--publicEdge=true"]]) {
    await assert.rejects(main(input), /只接受/);
  }
  const plan = demoBackupJobs();
  assert.equal(plan.style, "original");
  assert.equal(plan.reviewStatus, "synthetic-unreviewed");
  assert.equal(plan.entries.filter(row => row.category === "award-winner").length, 40);
  assert.deepEqual(plan.roles.map(row => row.voiceId), VOICES);
});

test("only complete, same-voice local name sources can precede a public request", async t => {
  const {source, byTake, calls, record} = isolated(t);
  const [first, second] = byTake.values();
  fs.unlinkSync(first.file);
  await assert.rejects(build(source, record), /欠缺/);
  fs.writeFileSync(first.file, second.bytes);
  await assert.rejects(build(source, record), /重複/);
  fs.writeFileSync(first.file, Buffer.from("incomplete"));
  await assert.rejects(build(source, record), /格式/);
  assert.equal(calls.length, 0);
  assert(!fs.existsSync(source));
});

test("resume only validated takes, including a bilingual welcome, and keep finished packages immutable", async t => {
  const {source, calls, record} = isolated(t);
  await assert.rejects(build(source, async (...args) => {
    if (calls.length === 3) throw new Error("offline");
    return record(...args);
  }), /offline/);
  assert(!fs.existsSync(path.join(source, "manifest.json")));
  assert.throws(() => preflightDemoBackup(source));
  const report = await build(source, record);
  assert.deepEqual(report, {...expected, created:39, reusedPublic:1});
  assert.equal(calls.length, 44);
  for (const voice of VOICES) {
    const selected = calls.filter(call => call.voiceId === voice);
    assert.equal(selected.length, 22);
    assert.deepEqual(selected.filter(call => call.lang === "ja").map(call => call.text), ["皆様、こんばんは！"]);
    assert(selected.every(call => !/測試|活動策劃部|夏田|\[JA\]/.test(call.text)));
    assert(selected.some(call => call.text.includes("屋頂打開喇") && call.text.includes("Grand Hyatt 週末體驗")));
    assert(selected.some(call => call.text.includes("補抽開始") && call.text.includes("雙人下午茶禮券")));
  }
  assert.equal(fs.readdirSync(path.join(source,"audio")).length, 72);
  await assert.rejects(build(source, record), /已存在/);
  assert.equal(calls.length, 44);
});

test("install the original-script MP3 layer in a marked fixture, retain role selection and verify all slots", async t => {
  const {root, cache, source, byTake, record} = isolated(t);
  const data = exampleShow();
  await build(source, record);
  assert.deepEqual(preflightDemoBackup(source), expected);
  const production = createPackStore(path.join(root, "unmarked"));
  await assert.rejects(production.importPack(source, {...data,edgeOnly:true}), /不可用作正式/);
  await fixture({cacheDir:cache, ...data, edgeOnly:false});
  const status = await installDemoBackup(cache, data, source);
  assert.equal(status.activeVersion, "synthetic-1");
  assert.equal(status.edgeVersion, VERSION);
  assert.equal(status.previousEdgeVersion, null);
  assert.deepEqual(status.edgeRoles.map(row => row.voiceId), VOICES);
  const store = createPackStore(cache);
  assert.deepEqual(await store.verifyPack({...data, synthetic:true, edgeOnly:true}),
    {channel:"edge", version:VERSION, assets:72, entries:84});
  for (const row of demoBackupJobs().entries) {
    const request = {...row, clipKey:row.key, edgeOnly:true, personality:"formal", emotion:"happy"};
    const clip = store.lookup(request);
    assert.equal(clip.version, VERSION);
    assert.equal(clip.source, "edge");
    assert.equal(clip.audioMime, "audio/mpeg");
    assert.equal(clip.timingSource, "estimated");
    assert.equal(store.lookup({...request,voiceId:"female_warm"}), null);
    if (row.category === "award-winner") {
      assert.deepEqual(clip.buffer, byTake.get(row.takeId).bytes);
      assert.equal(clip.spokenText, row.text);
    }
    if (row.pronunciation) {
      assert.equal(store.lookup({...request, pronunciation:""}), null);
      assert(clip.segments.every(seg => seg.text === ""));
    }
    if (row.key === "soundboard_welcome") {
      assert.deepEqual(clip.segments.map(seg => seg.lang), ["yue","ja","yue"]);
    }
  }
  await assert.rejects(installDemoBackup(cache,data,source), /已存在/);
  fs.unlinkSync(path.join(cache, ".synthetic-testing"));
  assert(createPackStore(cache).getPackStatus().error);
});

test("reject mixed roots, missing markers and changed data before selecting any backup", async t => {
  const {root, cache, source} = isolated(t);
  const data = exampleShow();
  await assert.rejects(installDemoBackup(root, data, source), /隔離/);
  await assert.rejects(installDemoBackup(cache, data, isolated(t).source), /專用/);
  await assert.rejects(installDemoBackup(cache, data, path.join(root, SPEECH)), /專用/);
  const modified = exampleShow();
  modified.awardsSections[0].winners[10].pronunciation = "";
  await assert.rejects(installDemoBackup(cache, modified, source), /虛構/);
  const changed = exampleShow();
  changed.prizes[0].itemName = "changed";
  await assert.rejects(installDemoBackup(cache, changed, source), /虛構/);
  fs.unlinkSync(path.join(cache, ".synthetic-testing"));
  await assert.rejects(installDemoBackup(cache, data, source), /標記/);
  fs.unlinkSync(path.join(root, "synthetic.only"));
  await assert.rejects(installDemoBackup(cache, data, source), /標記/);
  assert(!fs.existsSync(path.join(cache,"packs")));
});

test("preflight and installation both reject invalid provenance, altered manifests and changed bytes", async t => {
  const {source, cache, record} = isolated(t);
  await build(source, record);
  const manifest = path.join(source, "manifest.json");
  const content = fs.readFileSync(manifest);
  for (const change of [
    job => { job.synthetic = false; },
    job => { job.reviewStatus = "approved"; },
    job => { job.channel = "roles"; },
    job => { job.entries.pop(); },
    job => { job.entries[0].spokenText += "!"; },
    job => { job.entries[0].approval = ""; }
  ]) {
    const job = JSON.parse(content);
    change(job);
    fs.writeFileSync(manifest, JSON.stringify(job));
    assert.throws(() => preflightDemoBackup(source));
    await assert.rejects(installDemoBackup(cache, exampleShow(), source));
  }
  fs.writeFileSync(manifest, content);
  const first = JSON.parse(content).entries[0];
  fs.writeFileSync(path.join(source, "audio", audioFileName(first)), mp3(250));
  assert.throws(() => preflightDemoBackup(source), /摘要/);
  await assert.rejects(installDemoBackup(cache, exampleShow(), source), /摘要/);
  assert(!fs.existsSync(path.join(cache,"packs")));
});
