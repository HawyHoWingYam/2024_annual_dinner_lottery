"use strict";

const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {spawnSync} = require("node:child_process");
const {timedSegments} = require("./audioFormat");
const {reviewScopes} = require("./audioPacks");
const {readTake, uniqueTakes} = require("./voiceProduction");
const cliPath = require.resolve("./scripts/voice_pack");
const cli = require(cliPath);

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vp-"));
  t.after(() => {
    t.mock.reset();
    fs.rmSync(root, {force: true, recursive: true});
  });
  return root;
}

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const load = file => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

function treeSnapshot(dir) {
  if (!fs.existsSync(dir)) return null;
  const rows = [];
  function visit(relative) {
    const file = path.join(dir, relative);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) {
      rows.push([relative, "link", stat.size, hash(fs.readlinkSync(file))]);
    } else if (stat.isDirectory()) {
      rows.push([relative, "dir", stat.size, null]);
      for (const name of fs.readdirSync(file)) visit(path.join(relative, name));
    } else {
      rows.push([relative, "file", stat.size, hash(fs.readFileSync(file))]);
    }
  }
  visit("");
  return rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

async function unchanged(cache, action) {
  const before = treeSnapshot(cache);
  try {
    return await action();
  } finally {
    assert.deepEqual(treeSnapshot(cache), before);
  }
}

function subprocess(args, error) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {encoding: "utf8", windowsHide: true});
  assert.ifError(result.error);
  assert.equal(result.status, error ? 1 : 0, result.stderr);
  if (error) return assert.match(result.stderr, error);
  return JSON.parse(result.stdout);
}

function wav() {
  const bytes = Buffer.alloc(16044);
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
  bytes.writeInt16LE(1, 300);
  return bytes;
}

function mp3() {
  const bytes = Buffer.alloc(144 * 25, 1);
  for (let i = 0; i < 25; i++) bytes.writeUInt32BE(0xfff364c4, i * 144);
  return bytes;
}

const roles = {channel: "roles", version: "v1", flags: [], ext: "wav"};
const edge = {channel: "edge", version: "e1", flags: ["--edge"], ext: "mp3"};
const status = cache => ["status", "--cache", cache];
const verify = (cache, spec) => ["verify", ...spec.flags, "--fixture", "--cache", cache];
const install = (cache, spec, pack) => ["install", ...spec.flags, "--fixture", "--cache", cache, "--pack", pack];
const installed = (cache, spec) => path.join(cache, "packs", spec.channel + "-" + spec.version);

async function prepare(root, spec, aligned = false) {
  const work = path.join(root, "work-" + spec.version);
  const pack = path.join(root, "pack-" + spec.version);
  const receipt = path.join(work, "receipt.json");
  const source = spec === edge ? ["--edge", "--cache", path.join(root, "source")] : ["--model", "trial-1"];
  await cli(["prepare", "--fixture", "--out", work, "--version", spec.version, "--voices", "female_lively", ...source]);
  const {entries} = load(path.join(work, "jobs.json"));
  const takes = uniqueTakes(entries);
  const expected = reviewScopes(entries);
  const approved = [], scopes = {};
  const bytes = spec === edge ? mp3() : wav();
  const selected = aligned && takes.find(row => timedSegments(row.spokenText, 1000).length > 1);
  if (aligned) assert.ok(selected, "need multiple segments for the overlap case");
  let sidecar;
  for (const row of takes) {
    const prefix = path.join(work, "takes", row.takeId);
    fs.writeFileSync(prefix + "." + spec.ext, bytes);
    if (row === selected) {
      sidecar = prefix + ".segments.json";
      save(sidecar, {sha256: hash(bytes), timingSource: "aligned", segments: timedSegments(row.spokenText, 1000)});
    }
    const {token} = readTake(work, row);
    approved.push(token);
    scopes[token] = expected.get(row.takeId);
  }
  save(receipt, {schema: 2, approved, scopes});
  const build = () => cli(["build", "--fixture", "--work", work, "--review", receipt, "--out", pack]);
  return {work, pack, receipt, build, sidecar, selected};
}

async function both(root) {
  const cache = path.join(root, "cache");
  for (const spec of [roles, edge]) {
    const job = await prepare(root, spec);
    await job.build();
    await cli(install(cache, spec, job.pack));
  }
  return cache;
}

function audio(folder, spec) {
  const dir = path.join(folder, "audio");
  return path.join(dir, fs.readdirSync(dir).find(name => name.endsWith("." + spec.ext)));
}

function flip(file) {
  const bytes = fs.readFileSync(file);
  bytes[300] ^= 1;
  fs.writeFileSync(file, bytes);
}

test("status leaves a nonexistent cache absent", async t => {
  const cache = path.join(temporary(t), "absent");
  const result = await unchanged(cache, () => cli(status(cache)));
  assert.equal(result.activeVersion, null);
  assert.equal(result.edgeVersion, null);
  assert.equal(result.error, null);
  assert.equal(treeSnapshot(cache), null);
});

test("status and both verifies preserve every cache entry in process and as CLI commands", async t => {
  const cache = await both(temporary(t));
  for (const args of [status(cache), verify(cache, roles), verify(cache, edge)]) {
    const result = await unchanged(cache, () => cli(args));
    if (args[0] === "status") {
      assert.equal(result.activeVersion, "v1");
      assert.equal(result.edgeVersion, "e1");
      assert.equal(result.error, null);
    } else {
      assert.equal(result.version, args.includes("--edge") ? "e1" : "v1");
    }
    assert.deepEqual(await unchanged(cache, () => subprocess(args)), result);
  }
});

for (const spec of [roles, edge]) {
  test(spec.channel + " install rejects altered audio before publishing a pack or pointer", async t => {
    const root = temporary(t);
    const cache = path.join(root, "cache");
    const packs = path.join(cache, "packs");
    fs.mkdirSync(packs, {recursive: true});
    const job = await prepare(root, spec);
    await job.build();
    flip(audio(job.pack, spec));
    await assert.rejects(cli(install(cache, spec, job.pack)), /摘要/);
    assert.deepEqual(fs.readdirSync(packs), []);
  });

  test(spec.channel + " verification detects changed, truncated and missing audio in isolation", async t => {
    const cache = await both(temporary(t));
    const file = audio(installed(cache, spec), spec);
    const args = verify(cache, spec);
    const other = spec === roles ? edge : roles;
    flip(file);
    await unchanged(cache, () => assert.rejects(cli(args), /摘要/));
    await unchanged(cache, () => subprocess(args, /摘要/));
    await unchanged(cache, () => cli(status(cache)));
    const healthy = await unchanged(cache, () => cli(verify(cache, other)));
    assert.equal(healthy.version, other.version);
    fs.truncateSync(file, 8);
    await unchanged(cache, () => assert.rejects(cli(args)));
    fs.unlinkSync(file);
    await unchanged(cache, () => assert.rejects(cli(args)));
  });
}

async function failsClosed(cache, spec, otherInstalled = false) {
  const result = await unchanged(cache, () => cli(status(cache)));
  assert.equal(result[spec === roles ? "activeVersion" : "edgeVersion"], null);
  assert.ok(result[spec.channel + "Error"]);
  assert.ok(result.error);
  if (otherInstalled) {
    const other = spec === roles ? edge : roles;
    assert.equal(result[other === roles ? "activeVersion" : "edgeVersion"], other.version);
    assert.equal(result[other.channel + "Error"], null);
  }
  await unchanged(cache, () => assert.rejects(cli(verify(cache, spec)), /未啟用/));
}

test("review, coverage and build validate aligned timing and bind approval to the sidecar", async t => {
  const root = temporary(t);
  const cache = path.join(root, "cache");
  const {work, pack, receipt, build, sidecar, selected} = await prepare(root, roles, true);
  const valid = load(sidecar);
  const review = ["review", "--work", work, "--fixture"];
  const coverage = ["coverage", "--work", work, "--fixture", "--review", receipt];
  const invalid = [
    ["wrong digest", data => { data.sha256 = "0".repeat(64); }],
    ["estimated timing", data => { data.timingSource = "estimated"; }],
    ["out of bounds", data => { data.segments.at(-1).endMs = 1001; }],
    ["overlap", data => { data.segments[1].startMs--; }],
    ["malformed JSON", null]
  ];
  for (const [label, change] of invalid) {
    if (change) {
      const data = structuredClone(valid);
      change(data);
      save(sidecar, data);
    } else {
      fs.writeFileSync(sidecar, "{corrupt");
    }
    await assert.rejects(cli(review), /時間軸/, label);
    const report = await cli(coverage);
    assert.deepEqual(report.unavailableTakeIds, [selected.takeId], label);
    assert.equal(report.issues.find(issue => issue.takeId === selected.takeId).reason, "timing", label);
    await assert.rejects(build(), /時間軸/, label);
    assert.equal(fs.existsSync(pack), false, label);
  }
  fs.unlinkSync(sidecar);
  await assert.rejects(build(), /未核准/);
  assert.equal(fs.existsSync(pack), false);
  save(sidecar, valid);
  assert.ok((await cli(review)).cards > 0);
  assert.deepEqual((await cli(coverage)).issues, []);
  await build();
  await cli(install(cache, roles, pack));
  assert.equal((await unchanged(cache, () => cli(verify(cache, roles)))).version, "v1");

  const file = path.join(installed(cache, roles), "manifest.json");
  const manifest = load(file);
  const aligned = manifest.entries.find(entry => entry.timingSource === "aligned");
  aligned.segments[0].endMs--;
  save(file, manifest);
  await failsClosed(cache, roles);
});

for (const spec of [roles, edge]) {
  test(spec.channel + " rejects malformed, traversing, hash-mismatched and missing pointers", async t => {
    const cache = await both(temporary(t));
    const pointer = path.join(cache, "packs", spec.channel + ".json");
    const original = load(pointer);
    fs.writeFileSync(pointer, "{corrupt");
    await failsClosed(cache, spec, true);
    save(pointer, {...original, active: {...original.active, version: "../outside"}});
    await failsClosed(cache, spec, true);
    save(pointer, {...original, active: {...original.active, hash: "0".repeat(64)}});
    await failsClosed(cache, spec, true);
    fs.unlinkSync(pointer);
    assert.ok(fs.existsSync(installed(cache, spec)));
    await failsClosed(cache, spec, true);
  });
}

test("active.json cannot activate roles with an absent pack or corrupt roles pointer", async t => {
  const root = temporary(t);
  const cache = path.join(root, "cache");
  const packs = path.join(cache, "packs");
  const job = await prepare(root, roles);
  await job.build();
  fs.mkdirSync(packs, {recursive: true});
  const forged = path.join(packs, "active.json");
  save(forged, {active: {version: "v1", hash: hash(fs.readFileSync(path.join(job.pack, "manifest.json")))}});
  assert.equal((await unchanged(cache, () => cli(status(cache)))).activeVersion, null);
  await unchanged(cache, () => assert.rejects(cli(verify(cache, roles)), /未啟用/));
  await cli(install(cache, roles, job.pack));
  const pointer = path.join(packs, "roles.json");
  fs.copyFileSync(pointer, forged);
  fs.writeFileSync(pointer, "{corrupt");
  await failsClosed(cache, roles);
});

test("install refuses junctions at the pack and fixture cache roots", async t => {
  const root = temporary(t);
  const job = await prepare(root, roles);
  await job.build();
  const packLink = path.join(root, "pack-link");
  const cacheLink = path.join(root, "cache-link");
  const cache = path.join(root, "cache");
  fs.symlinkSync(job.pack, packLink, "junction");
  await unchanged(cache, () => assert.rejects(cli(install(cache, roles, packLink)), /實體資料夾/));
  fs.mkdirSync(cache);
  fs.symlinkSync(cache, cacheLink, "junction");
  await unchanged(cache, () => assert.rejects(cli(install(cacheLink, roles, job.pack)), /獨立排練快取/));
  assert.deepEqual(fs.readdirSync(cache), []);
});

for (const folder of ["audio", "roles-v1"]) {
  test("installed " + folder + " junction disables roles even with intact contents", async t => {
    const root = temporary(t);
    const cache = path.join(root, "cache");
    const job = await prepare(root, roles);
    await job.build();
    await cli(install(cache, roles, job.pack));
    const pack = installed(cache, roles);
    const link = folder === "audio" ? path.join(pack, folder) : pack;
    const target = path.join(root, "moved");
    fs.renameSync(link, target);
    fs.symlinkSync(target, link, "junction");
    await unchanged(target, () => failsClosed(cache, roles));
  });
}

test("invalid commands, flags and fixture/event mismatches leave the cache untouched", async t => {
  const root = temporary(t);
  const cache = path.join(root, "cache");
  const data = path.join(root, "event");
  const job = await prepare(root, roles);
  await job.build();
  const args = install(cache, roles, job.pack);
  for (const [command, error] of [
    [["unknown", "--cache", cache], /<command>/],
    [["status"], /欠缺 --cache/],
    [["install", "--fixture", "--pack", job.pack], /欠缺 --cache/],
    [["install", "--fixture", "--cache", cache], /欠缺 --pack/],
    [[...verify(cache, roles), "--strict"], /--strict/],
    [[...args, "--require-render-origin"], /--require-render-origin/],
    [[...status(cache), "--public-only"], /--public-only/],
    [["install", "--cache", cache, "--pack", job.pack, "--data", data], /來源與 --fixture 或 --data 不符/],
    [[...args, "--data", data], /其中一項/]
  ]) {
    await unchanged(cache, () => assert.rejects(cli(command), error));
  }
});
