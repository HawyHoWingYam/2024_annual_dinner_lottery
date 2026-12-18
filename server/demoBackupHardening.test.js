"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createPackStore, reviewToken, audioFileName} = require("./audioPacks");
const {timedSegments} = require("./audioFormat");
const {digest} = require("./speechPlan");
const {exampleShow} = require("./testing/demoSpeech");
const fixture = require("./testing/buildFixturePack");
const {VERSION, physical, sourceFolder, preflightDemoBackup, installDemoBackup,
  demoBackupJobs, packageInfo, assertNonTieredEntries} = require("./testing/demoBackup");
const {resolveStudioUrl, parseStudioOrigin, boundedMs, createAvatarBridge} = require("./avatarBridge");

const invalid = [null, 42, "", "  ", "bad\0path"];
const live = [path.join(__dirname, "cache"), path.join(__dirname, "data", "audio_cache")];
const link = (target, file) => fs.symlinkSync(target, file, "junction");
const absent = file => assert.equal(fs.lstatSync(file, {throwIfNoEntry:false}), undefined);
const drive = (file, upper) => process.platform === "win32"
  ? file.replace(/^[a-z]:/i, s => upper ? s.toUpperCase() : s.toLowerCase()) : file;

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mc-e2e-hardening-"));
  t.after(() => {
    t.mock.reset();
    fs.rmSync(root, {recursive:true, force:true, maxRetries:5, retryDelay:25});
  });
  return root;
}

function sandbox(t) {
  const root = temp(t);
  const cache = path.join(root, "data", "audio_cache");
  const source = path.join(root, VERSION);
  const audio = path.join(source, "audio");
  const manifest = path.join(source, "manifest.json");
  const mark = path.join(root, "synthetic.only");
  const marker = path.join(cache, ".synthetic-testing");
  fs.mkdirSync(cache, {recursive:true});
  fs.writeFileSync(mark, "isolated");
  fs.writeFileSync(marker, "synthetic");
  return {root, cache, source, audio, manifest, mark, marker, packs:path.join(cache, "packs")};
}

// One structural MPEG stream per take, shared by duplicate entries.
function populate({audio, manifest}) {
  fs.mkdirSync(audio, {recursive:true});
  const jobs = demoBackupJobs();
  const takes = new Map();
  for (const row of jobs.entries) {
    if (!takes.has(row.takeId)) {
      const bytes = Buffer.alloc(25 * 144, takes.size + 1);
      for (let i = 0; i < bytes.length; i += 144) bytes.writeUInt32BE(0xfff364c4, i);
      const meta = {sha256:digest(bytes), ext:"mp3", durationMs:packageInfo(bytes).durationMs,
        timingSource:"estimated"};
      fs.writeFileSync(path.join(audio, audioFileName(meta)), bytes);
      takes.set(row.takeId, meta);
    }
    Object.assign(row, takes.get(row.takeId));
    row.segments = timedSegments(row.spokenText, row.durationMs);
    row.approval = reviewToken(row);
  }
  fs.writeFileSync(manifest, JSON.stringify(jobs));
  return jobs;
}

test("reject invalid paths and live destinations before writing", async () => {
  for (const value of invalid) {
    for (const check of [physical, sourceFolder, preflightDemoBackup]) {
      assert.throws(() => check(value), /示範路徑無效/);
    }
    await assert.rejects(installDemoBackup(value, exampleShow()), /示範路徑無效/);
  }
  for (const value of live) await assert.rejects(installDemoBackup(value, exampleShow()), /隔離/);
  for (const cacheDir of [...invalid, ...live, os.tmpdir(), path.dirname(os.tmpdir())]) {
    await assert.rejects(fixture({cacheDir}), /restricted/);
  }
});

test("ancestor and cache junctions cannot redirect either writer to a live-like directory", async t => {
  const outside = temp(t);
  const decoy = path.join(outside, "cache");
  fs.mkdirSync(decoy);
  const state = path.join(decoy, "state.json");
  const bytes = Buffer.from('{"live":true}');
  fs.writeFileSync(state, bytes);
  const mtime = fs.statSync(state, {bigint:true}).mtimeNs;
  const trusted = temp(t);
  const mock = t.mock.method(os, "tmpdir", () => trusted);
  try {
    const box = sandbox(t);
    populate(box);
    fs.unlinkSync(box.marker);
    fs.rmdirSync(box.cache);
    link(decoy, box.cache);
    assert.throws(() => physical(box.cache), /實體/);
    await assert.rejects(installDemoBackup(box.cache, exampleShow(), box.source), /實體/);
    for (const cacheDir of [box.cache, path.join(box.cache, "nested", "cache")]) {
      await assert.rejects(fixture({cacheDir}), /restricted/);
    }
    assert.deepEqual(fs.readdirSync(decoy), ["state.json"]);
    assert.deepEqual(fs.readFileSync(state), bytes);
    assert.equal(fs.statSync(state, {bigint:true}).mtimeNs, mtime);
  } finally {
    mock.mock.restore();
  }
});

test("reject dangling packs, ordinary files and redirected source directories", async t => {
  const box = sandbox(t);
  const {cache, source, audio, packs} = box;
  const target = temp(t);
  const install = () => installDemoBackup(cache, exampleShow(), source);
  for (const dest of [path.join(target, "missing"), target, null]) {
    if (dest) link(dest, packs);
    else fs.writeFileSync(packs, "file");
    await assert.rejects(install(), /實體/);
    await assert.rejects(fixture({cacheDir:cache}), /restricted/);
    fs.unlinkSync(packs);
  }
  populate(box);
  for (const dir of [source, audio]) {
    fs.renameSync(dir, dir + "-real");
    link(dir + "-real", dir);
    assert.throws(() => preflightDemoBackup(source), /實體/);
    await assert.rejects(install(), /實體/);
    fs.unlinkSync(dir);
    fs.renameSync(dir + "-real", dir);
  }
  absent(packs);
});

test("markers and manifest require regular files, strict UTF-8 and no BOM or CRLF", async t => {
  const box = sandbox(t);
  populate(box);
  const {cache, source, mark, marker, manifest, packs} = box;
  for (const file of [mark, marker, manifest]) {
    const original = fs.readFileSync(file, "utf8");
    const error = file === manifest ? /虛構備播/ : /標記/;
    const corrupt = file === manifest
      ? Buffer.concat([Buffer.from('{"extra":"'), Buffer.from([0xff]), Buffer.from('",' + original.slice(1))])
      : Buffer.from([0xff]);
    for (const value of [null, corrupt, "\uFEFF" + original, original + "\r\n", "{"]) {
      fs.unlinkSync(file);
      if (value === null) link(temp(t), file);
      else fs.writeFileSync(file, value);
      if (file !== marker) assert.throws(() => preflightDemoBackup(source), error);
      await assert.rejects(installDemoBackup(cache, exampleShow(), source), error);
      if (file === marker) await assert.rejects(fixture({cacheDir:cache}));
      absent(packs);
    }
    fs.writeFileSync(file, original);
  }
});

test("ADR-0001 checks captions, spoken lines and split segments before manifest integrity", async t => {
  assertNonTieredEntries(demoBackupJobs().entries);
  assertNonTieredEntries([{text:"Grand Hyatt", spokenText:"Small World", segments:[{text:"，Small World /"}]}]);
  const box = sandbox(t);
  const jobs = populate(box);
  for (const change of [{text:"頭獎"}, {spokenText:"特等獎"}, {text:"[EN]FT[/EN]"},
    {spokenText:"PRIVATE-0"}, {segments:[{text:"、NAME-1-2，"}]}, {segments:[{text:"/ FT |"}]}]) {
    const copy = structuredClone(jobs);
    Object.assign(copy.entries[0], change);
    fs.writeFileSync(box.manifest, JSON.stringify(copy));
    assert.throws(() => preflightDemoBackup(box.source), /分級或內部識別/);
    await assert.rejects(installDemoBackup(box.cache, exampleShow(), box.source), /分級或內部識別/);
  }
  absent(box.packs);
});

test("failed imports remove only newly created empty packs and clean tone staging", async t => {
  const box = sandbox(t);
  populate(box);
  const mkdir = fs.promises.mkdir;
  const mock = t.mock.method(fs.promises, "mkdir", async (dir, options) => {
    const result = await mkdir(dir, options);
    if (dir === box.packs) throw new Error("forced import failure");
    return result;
  });
  try {
    for (const run of [() => installDemoBackup(box.cache, exampleShow(), box.source),
      () => fixture({cacheDir:box.cache, ...exampleShow()})]) {
      await assert.rejects(run(), /forced import failure/);
      assert.deepEqual(fs.readdirSync(box.cache), [".synthetic-testing"]);
      fs.mkdirSync(box.packs);
      await assert.rejects(run(), /forced import failure/);
      assert.deepEqual(fs.readdirSync(box.packs), []);
      fs.rmdirSync(box.packs);
    }
  } finally {
    mock.mock.restore();
  }
});

test("trusted TEMP alias works in both directions with mixed drive case and verified installs", async t => {
  const parent = temp(t);
  const expanded = path.join(parent, "Temporary Folder");
  const alias = path.join(parent, "TEMP~1");
  fs.mkdirSync(expanded);
  link(expanded, alias);
  const mock = t.mock.method(os, "tmpdir", () => alias);
  try {
    for (const reverse of [false, true]) {
      const box = sandbox(t);
      populate(box);
      const longRoot = fs.realpathSync.native(box.root);
      const cache = drive(reverse ? box.cache : path.join(longRoot, "data", "audio_cache"), false);
      const source = drive(reverse ? path.join(longRoot, VERSION) : box.source, true);
      const data = exampleShow();
      assert.equal(preflightDemoBackup(source).assets, 72);
      assert.equal((await installDemoBackup(cache, data, source)).edgeVersion, VERSION);
      const verified = await createPackStore(cache).verifyPack({...data, synthetic:true, edgeOnly:true});
      assert.equal(verified.assets, 72);
      const cacheDir = drive(path.join(reverse ? longRoot : box.root, "nested", "fixture"), reverse);
      await fixture({cacheDir, ...data});
      assert.equal(fs.readdirSync(cacheDir).some(name => name.startsWith(".tone-")), false);
    }
  } finally {
    mock.mock.restore();
  }
});

test("studio environment accepts only clean loopback origins and bounds finite positive timeouts", t => {
  const saved = process.env.LIVE2D_STUDIO_URL;
  t.after(() => {
    if (saved === undefined) delete process.env.LIVE2D_STUDIO_URL;
    else process.env.LIVE2D_STUDIO_URL = saved;
  });
  delete process.env.LIVE2D_STUDIO_URL;
  for (const value of [undefined, null, "", "   "]) {
    assert.equal(resolveStudioUrl(value), "http://127.0.0.1:5173");
  }
  process.env.LIVE2D_STUDIO_URL = "  http://localhost:5180/  ";
  assert.equal(resolveStudioUrl(), "http://localhost:5180");
  assert.equal(parseStudioOrigin(process.env.LIVE2D_STUDIO_URL), null);
  assert.equal(resolveStudioUrl("http://[::1]:5173"), "http://[::1]:5173");
  for (const raw of ["https://evil.example", "http://127.0.0.1:5173/api", "http://127.0.0.1:0",
    "http://user:pass@127.0.0.1:5173", "http://127.0.0.1:5173\r\n", "http://localhost?x", "\t", 123]) {
    assert.equal(resolveStudioUrl(raw), null);
    assert.equal(parseStudioOrigin(raw), null);
  }
  for (const value of [0, -1, NaN, Infinity, "100", null]) assert.equal(boundedMs(value, 42), 42);
  assert.equal(boundedMs(0.25, 42), 1);
  assert.equal(boundedMs(100, 42), 100);
  assert.equal(boundedMs(60001, 42), 60000);
});

test("invalid studio stays offline without fetching", async t => {
  const fetchImpl = t.mock.fn();
  const bridge = createAvatarBridge({studioUrl:"https://evil.example", fetchImpl});
  assert.equal(bridge.studioUrl, null);
  const health = await bridge.checkStatus({force:true});
  assert.equal(health.online, false);
  assert.ok(health.lastError);
  const result = await bridge.perform({text:"hello", audioBuffer:Buffer.from("mp3")});
  assert.equal(result.ok, false);
  assert.equal(result.offline, true);
  assert.equal(fetchImpl.mock.callCount(), 0);
});
