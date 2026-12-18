"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const {EdgeTTS} = require("node-edge-tts");
const {MAX_AUDIO_BYTES} = require("./audioFormat");
const {createTtsService, computeClipHash, SOUNDBOARD_PRESETS, estimateAudioDurationMs} = require("./ttsService");

const voiceId = "male_host";
const {text} = SOUNDBOARD_PRESETS.find(p => p.id === "countdown");
const cue = {voiceId, text, clipKey:"soundboard_countdown"};
const hash = computeClipHash(voiceId, text) + ".mp3";
const fake = () => Buffer.alloc(6000, 0x55);

function mp3() {
  const bytes = Buffer.alloc(144 * 25, 1);
  for (let i = 0; i < bytes.length; i += 144) bytes.writeUInt32BE(0xfff364c4, i);
  return bytes;
}

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tts-hardening-"));
  const cacheDir = path.join(root, "cache");
  const svc = createTtsService({cacheDir, synthesizeSegment:fake, ...options});
  t.after(() => {
    t.mock.reset();
    svc.close();
    fs.rmSync(root, {recursive:true, force:true});
  });
  const file = path.join(cacheDir, voiceId, hash);
  const override = path.join(cacheDir, "overrides", voiceId, cue.clipKey + ".mp3");
  return {svc, root, cacheDir, file, override};
}

function put(file, data) {
  fs.mkdirSync(path.dirname(file), {recursive:true});
  fs.writeFileSync(file, data);
}

function missing(svc) {
  assert.equal(svc.resolveCachedClip(cue), null);
  assert.equal(svc.inspectCacheCoverage({voiceId}).readyTotal, 0);
}

test("offline cache and override hits, misses, forced synthesis and prebakes never call TTS", async t => {
  let calls = 0;
  const {svc, file, override} = fixture(t, {offline:true, synthesizeSegment:() => { calls++; return fake(); }});
  await assert.rejects(svc.synthesizeToCache(cue), /離線播放/);
  put(file, mp3());
  assert.equal((await svc.synthesizeToCache(cue)).source, "cache");
  put(override, mp3());
  assert.equal((await svc.synthesizeToCache(cue)).source, "override");
  await assert.rejects(svc.synthesizeToCache({...cue, force:true}), /離線播放/);
  for (const force of [false, true]) {
    const result = await svc.prebakeDataset({voiceIds:[voiceId], force});
    assert.equal(result.cachedCount, force ? 0 : 1);
    assert.ok(result.failedCount > 0);
    for (const failure of result.failures) assert.match(failure.error, /離線播放/);
  }
  assert.equal(calls, 0);
});

for (const mode of ["timeout", "close", "Edge timeout"]) {
  test(mode + " cancels stalled synthesis without publishing", async t => {
    let signal, returned = 0;
    const hang = () => new Promise(() => {});
    const edge = mode === "Edge timeout";
    const stream = edge && t.mock.method(EdgeTTS.prototype, "streamAudio", () => ({
      [Symbol.asyncIterator]() { return this; },
      next:hang,
      return() { returned++; return hang(); }
    }));
    try {
      const {svc, root} = fixture(t, {synthesizeSegment:edge ? undefined : args => {
        signal = args.signal;
        return hang();
      }});
      const started = Date.now();
      const pending = svc.synthesizeToCache({...cue, timeoutMs:40});
      if (mode === "close") svc.close();
      await assert.rejects(pending, mode === "close" ? /關閉/ : /逾時/);
      assert.ok(Date.now() - started < 1500);
      if (edge) assert.equal(returned, 1);
      else assert.equal(signal.aborted, true);
      assert.deepEqual(fs.readdirSync(root), []);
    } finally {
      if (edge) stream.mock.restore();
    }
  });
}

test("Edge accepts only presets, releases oversized streams and publishes valid frames", async t => {
  const {svc, root} = fixture(t, {synthesizeSegment:undefined});
  let calls = 0, released = 0;
  const stream = t.mock.method(EdgeTTS.prototype, "streamAudio", async function* () {
    calls++;
    try { yield calls === 1 ? Buffer.alloc(MAX_AUDIO_BYTES + 1) : mp3(); }
    finally { released++; }
  });
  try {
    await assert.rejects(svc.synthesizeToCache({...cue, text:"private"}), /網上 Edge/);
    assert.equal(calls, 0);
    await assert.rejects(svc.synthesizeToCache(cue), /過大/);
    assert.equal(released, 1);
    assert.deepEqual(fs.readdirSync(root), []);
    await svc.synthesizeToCache(cue);
    assert.deepEqual(svc.resolveCachedClip(cue).buffer, mp3());
  } finally {
    stream.mock.restore();
  }
});

test("extreme timeout values are bounded before dispatch", async t => {
  let seen;
  const {svc} = fixture(t, {synthesizeSegment:args => { seen = args.timeoutMs; return fake(); }});
  for (const [timeoutMs, limit] of [[999999999, 60000], [NaN, 8000], [-5, 8000]]) {
    await svc.synthesizeToCache({...cue, force:true, timeoutMs});
    assert.ok(seen <= limit && seen > limit - 1000);
  }
});

const id3 = Buffer.alloc(32);
id3.write("ID3");
id3[3] = 4;
id3[5] = 16;
id3[9] = 12;

test("invalid synthesizer results never reach disk", async t => {
  let output;
  const {svc, root} = fixture(t, {synthesizeSegment:() => output});
  for (output of [null, "str", Buffer.alloc(0), Buffer.alloc(15, 1), Buffer.alloc(6000),
    Buffer.alloc(MAX_AUDIO_BYTES + 1, 1), id3]) {
    await assert.rejects(svc.synthesizeToCache(cue), /音檔/);
    assert.deepEqual(fs.readdirSync(root), []);
  }
});

for (const level of ["root", "voice", "overrides", "override voice", "leaf"]) {
  test("directory junction at " + level + " cannot redirect cache access", async t => {
    const {root, cacheDir, file, override, svc} = fixture(t);
    const outside = path.join(root, "outside");
    const link = {root:cacheDir, voice:path.dirname(file), overrides:svc.overridesDir,
      "override voice":path.dirname(override), leaf:file}[level];
    const candidate = level.startsWith("override") ? override : file;
    const target = path.join(outside, path.relative(link, candidate) || "sentinel");
    put(target, mp3());
    fs.mkdirSync(path.dirname(link), {recursive:true});
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    missing(svc);
    if (level !== "override voice") await assert.rejects(svc.synthesizeToCache(cue));
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.deepEqual(fs.readFileSync(target), mp3());
    assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)]);
  });
}

test("traversal and file symlinks cannot reuse a cached cue", async t => {
  const {svc, file, root} = fixture(t);
  put(file, mp3());
  for (const bad of ["../x", "x\\y", "x/y", "x\0", "x\n", ".."]) {
    for (const key of ["voiceId", "clipKey"]) {
      const req = {...cue, [key]:bad};
      assert.equal(svc.resolveCachedClip(req), null);
      await assert.rejects(svc.synthesizeToCache(req));
    }
  }
  const target = path.join(root, "outside.mp3");
  fs.renameSync(file, target);
  try { fs.symlinkSync(target, file, "file"); }
  catch (err) {
    if (process.platform === "win32" && err.code === "EPERM") return t.diagnostic("File symlink privilege unavailable");
    throw err;
  }
  missing(svc);
  await assert.rejects(svc.synthesizeToCache(cue));
  assert.deepEqual(fs.readFileSync(target), mp3());
});

for (const location of ["file", "override"]) {
  test(location + " corruption is excluded from playback and readiness", t => {
    for (const synthesizeSegment of [fake, undefined]) {
      const f = fixture(t, {synthesizeSegment});
      const poison = [Buffer.alloc(0), Buffer.from("bad"), Buffer.alloc(6000), Buffer.from("<html>poison</html>"), id3];
      if (!synthesizeSegment) poison.push(fake());
      for (const bytes of poison) {
        put(f[location], bytes);
        missing(f.svc);
      }
      put(f[location], mp3());
      f.svc.invalidateIndex();
      assert.deepEqual(f.svc.resolveCachedClip(cue).buffer, mp3());
      assert.equal(f.svc.inspectCacheCoverage({voiceId}).readyTotal, 1);
    }
  });
}

test("partial reads verify both the temporary file and the published clip", async t => {
  const {svc} = fixture(t, {synthesizeSegment:mp3});
  const read = fs.readSync;
  const partialRead = t.mock.method(fs, "readSync", (fd, bytes, offset, length, position) =>
    read(fd, bytes, offset, Math.min(length, 257), position));
  try {
    assert.deepEqual((await svc.synthesizeToCache(cue)).buffer, mp3());
    assert.deepEqual(svc.resolveCachedClip(cue).buffer, mp3());
  } finally {
    partialRead.mock.restore();
  }
});

test("a busy temporary file during cleanup preserves the rename error", async t => {
  const {svc} = fixture(t);
  const primary = Object.assign(new Error("rename failed"), {code:"EIO"});
  const rename = t.mock.method(fs, "renameSync", () => { throw primary; });
  const remove = fs.rmSync;
  let cleanup;
  try {
    cleanup = t.mock.method(fs, "rmSync", (file, options) => {
      if (file.includes(".tmp-")) throw Object.assign(new Error("cleanup failed"), {code:"EBUSY"});
      return remove(file, options);
    });
    await assert.rejects(svc.synthesizeToCache(cue), err => err === primary);
    assert.equal(cleanup.mock.callCount(), 1);
  } finally {
    cleanup?.mock.restore();
    rename.mock.restore();
  }
});

test("short and same-size corrupt writes preserve the previous clip", async t => {
  const {svc, file} = fixture(t);
  put(file, mp3());
  const write = fs.writeFileSync;
  for (const length of [5999, 6000]) {
    const mock = t.mock.method(fs, "writeFileSync", (temp, bytes, options) => {
      assert.match(temp, /\.tmp-/);
      assert.deepEqual(options, {flag:"wx", flush:true});
      write(temp, Buffer.alloc(length, 42), options);
    });
    try {
      await assert.rejects(svc.synthesizeToCache({...cue, force:true}), /驗證/);
    } finally {
      mock.mock.restore();
    }
    assert.deepEqual(fs.readFileSync(file), mp3());
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [hash]);
  }
});

for (const mode of ["transient", "persistent", "shutdown"]) {
  test(mode + " rename locks leave no temporary files", async t => {
    const {svc, file} = fixture(t);
    const rename = fs.renameSync;
    let calls = 0;
    const lockedRename = t.mock.method(fs, "renameSync", (...args) => {
      calls++;
      if (mode === "shutdown") svc.close();
      if (mode === "transient" && calls === 4) return rename(...args);
      const code = ["EBUSY", "EPERM", "EACCES", "EBUSY"][calls - 1];
      throw Object.assign(new Error("locked"), {code});
    });
    try {
      if (mode === "transient") assert.deepEqual((await svc.synthesizeToCache(cue)).buffer, fake());
      else await assert.rejects(svc.synthesizeToCache(cue), mode === "shutdown" ? /關閉/ : /locked/);
      assert.equal(calls, mode === "shutdown" ? 1 : 4);
      assert.deepEqual(fs.readdirSync(path.dirname(file)), mode === "transient" ? [hash] : []);
    } finally {
      lockedRename.mock.restore();
    }
  });
}

test("duration rejects ID3-only data and bounds RIFF scanning", () => {
  assert.equal(estimateAudioDurationMs(id3), 0);
  const bad = Buffer.from(id3);
  bad[8] = 128;
  assert.equal(estimateAudioDurationMs(bad), 0);
  const wav = Buffer.alloc(12 + 4097 * 8);
  wav.write("RIFF");
  wav.write("WAVE", 8);
  wav.write("data", wav.length - 8);
  assert.equal(estimateAudioDurationMs(wav), Math.round((wav.length - 44) / 48));
  wav[0] |= 128;
  assert.equal(estimateAudioDurationMs(wav), Math.round(wav.length / 6));
});
