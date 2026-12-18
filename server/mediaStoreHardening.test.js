"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const media = require("./mediaStore");
const { createTtsService, SOUNDBOARD_PRESETS, computeClipHash, DEFAULT_VOICE_ID } = require("./ttsService");
const { createAvatarBridge, TARGET_CHARACTER_ID } = require("./avatarBridge");
const buildFixturePack = require("./testing/buildFixturePack");

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-hardening-"));
  t.after(() => {
    t.mock.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const devices = ["CON", "PRN", "AUX", "NUL",
  ...Array.from({ length: 9 }, (_, i) => ["COM" + (i + 1), "LPT" + (i + 1)]).flat()];
const reserved = devices.flatMap(name => [name, name + "   ", name.toLowerCase() + ".mp4",
  name + ".backup.mp4", name + " .mp4", name + "   .extra.mp4", name + ".webm", name + ".mov", name + ".m4v"]);
const valid = ["COM0.mp4", "LPT0.mp4", "COM10.mp4", "CONSOLE.mp4", "CON_1.mp4", "video.con.mp4",
  "01_CON.mp4", "01  Opening  Video.mp4", "Award.MP4", "開場%20片.mov", "a".repeat(170) + ".mp4"];

test("device names are rejected before extension checks and after upload decoding", () => {
  for (const name of reserved) {
    assert.equal(media.isReservedWindowsDeviceName(name), true, name);
    assert.equal(media.validateExistingVideoFilename(name).ok, false, name);
    assert.equal(media.isAllowedVideoFilename(name), false, name);
    assert.match(media.sanitizeVideoFilename(name).error, /保留/);
  }
  assert.match(media.validateExistingVideoFilename("CON").error, /保留/);
  for (const name of ["%43%4f%4e.mp4", "C:\\fakepath\\AuX.mov", "C:\\fakepath\\PRN"]) {
    assert.match(media.sanitizeVideoFilename(name).error, /保留/);
  }
  assert.equal(media.sanitizeVideoFilename("C:\\fakepath\\a  b?.MP4").filename, "a b_.mp4");
  assert.equal(media.sanitizeVideoFilename(valid.at(-1)).filename, "a".repeat(140) + ".mp4");
});

test("existing filenames retain exact spelling and reject unsafe single segments", () => {
  for (const name of [...valid, "%43%4f%4e.mp4"]) {
    assert.equal(media.isReservedWindowsDeviceName(name), false);
    assert.deepEqual(media.validateExistingVideoFilename(name), { ok: true, filename: name });
    assert.equal(media.isAllowedVideoFilename(name), true);
  }
  for (const name of [undefined, null, false, 3, {}, "", " ", ".mp4", "   .mp4", ".hidden.mov",
    "x.mp4 ", "x.mp4.", "x.exe", " con.mp4", "a..b.mp4", ...[..."/\\<>:\"|?*\0\n\x7f"].map(c => "a" + c + ".mp4")]) {
    assert.equal(media.validateExistingVideoFilename(name).ok, false);
    assert.equal(media.isAllowedVideoFilename(name), false);
  }
});

test("config load, atomic save and directory scan apply identical filename rules", t => {
  const dir = temporary(t);
  const items = [...reserved, "bad?.mp4", ...valid].map(filename => ({ filename }));
  const names = rows => rows.map(row => row.filename);
  fs.writeFileSync(path.join(dir, media.MEDIA_CONFIG_FILENAME), JSON.stringify({ items }));
  assert.deepEqual(names(media.loadMediaConfig(dir).items), valid);
  assert.deepEqual(names(media.saveMediaConfigAtomic(dir, { items }).items), valid);
  // Simulate directory entries without ever opening a Windows device.
  const readdir = t.mock.method(fs, "readdirSync", () => items.map(({ filename }) => ({ name: filename, isFile: () => true })));
  const stat = t.mock.method(fs, "statSync", () => ({ size: 1, mtimeMs: 1 }));
  try {
    assert.deepEqual(names(media.scanVideoFiles(dir)).sort(), [...valid].sort());
    assert.equal(stat.mock.callCount(), valid.length);
  } finally {
    readdir.mock.restore();
    stat.mock.restore();
  }
});

const preset = SOUNDBOARD_PRESETS[0];
const cue = { clipKey: "soundboard_" + preset.id, text: preset.text, voiceId: DEFAULT_VOICE_ID };
function mp3() {
  const bytes = Buffer.alloc(144 * 25, 1);
  for (let i = 0; i < bytes.length; i += 144) bytes.writeUInt32BE(0xfff364c4, i);
  return bytes;
}
function service(t, cacheDir, synthesizeSegment) {
  const svc = createTtsService({ cacheDir, synthesizeSegment });
  t.after(() => svc.close());
  return svc;
}
function seed(dir) {
  const folder = path.join(dir, cue.voiceId);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, computeClipHash(cue.voiceId, cue.text) + ".mp3"), mp3());
}

test("legacy I/O failures are transient and healthy coverage is memoized", t => {
  const dir = temporary(t);
  seed(dir);
  const svc = service(t, dir, mp3);
  const original = fs.lstatSync;
  for (const code of ["EACCES", "EPERM", "EIO"]) {
    const mock = t.mock.method(fs, "lstatSync", (file, opts) => {
      if (file.endsWith(cue.clipKey + ".wav")) throw Object.assign(new Error(code), { code });
      return original(file, opts);
    });
    try {
      const degraded = svc.inspectCacheCoverage();
      assert.ok(degraded.ioError && Object.isFrozen(degraded));
      assert.ok(degraded.missingKeys.includes(cue.clipKey));
    } finally {
      mock.mock.restore();
    }
  }
  const healthy = svc.inspectCacheCoverage();
  assert.equal(healthy.readyTotal, 1);
  const stat = t.mock.method(fs, "lstatSync");
  try {
    assert.strictEqual(svc.inspectCacheCoverage({ edgeOnly: 0 }), healthy);
    assert.equal(stat.mock.callCount(), 0);
    assert.strictEqual(svc.inspectCacheCoverage({ edgeOnly: 1 }), svc.inspectCacheCoverage({ edgeOnly: true }));
  } finally {
    stat.mock.restore();
  }
});

test("corrupt WAV falls through to hash MP3 and invalidates coverage", t => {
  const dir = temporary(t);
  seed(dir);
  const svc = service(t, dir);
  const folder = path.join(svc.overridesDir, cue.voiceId);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, cue.clipKey + ".wav"), "broken");
  const before = svc.inspectCacheCoverage();
  assert.equal(svc.resolveCachedClip(cue).source, "cache");
  assert.notStrictEqual(svc.inspectCacheCoverage(), before);
});

test("pack misses invalidate coverage and quarantine never admits legacy audio", async t => {
  const cacheDir = temporary(t);
  await buildFixturePack({ cacheDir, edgeOnly: false });
  seed(cacheDir);
  const svc = service(t, cacheDir, mp3);
  const before = svc.inspectCacheCoverage();
  assert.equal(before.verified, true);
  assert.equal(svc.resolveCachedClip({ ...cue, text: "changed" }), null);
  assert.notStrictEqual(svc.inspectCacheCoverage(), before);
  fs.writeFileSync(svc.resolveCachedClip(cue).filePath, "broken");
  assert.equal(svc.resolveCachedClip(cue), null);
  assert.equal(svc.inspectCacheCoverage().verified, false);
});

test("partial write is removed and cleanup cannot mask rename error", async t => {
  const dir = temporary(t);
  const svc = service(t, dir, mp3);
  const write = fs.writeFileSync;
  const partial = t.mock.method(fs, "writeFileSync", file => {
    write(file, "partial");
    throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
  });
  try {
    await assert.rejects(svc.synthesizeToCache(cue), /ENOSPC/);
  } finally {
    partial.mock.restore();
  }
  assert.deepEqual(fs.readdirSync(path.join(dir, cue.voiceId)), []);
  const rename = t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("rename"), { code: "EPERM" }); });
  const cleanup = t.mock.method(fs, "rmSync", () => { throw new Error("cleanup"); });
  try {
    await assert.rejects(svc.synthesizeToCache(cue), /rename/);
    assert.equal(rename.mock.callCount(), 3);
  } finally {
    cleanup.mock.restore();
    rename.mock.restore();
  }
});

test("watch callbacks contain exceptions and close prevents late synthesis from restarting watchers", async t => {
  const watch = t.mock.method(fs, "watchFile", () => {});
  const unwatch = t.mock.method(fs, "unwatchFile", () => {});
  let streamMock = null;
  try {
    const svc = service(t, temporary(t));
    const listener = watch.mock.calls[0].arguments[2];
    const trigger = () => listener({ mtimeMs: 1 }, { mtimeMs: 0 });
    svc.setPackRefreshGuard(() => { throw new Error("busy"); });
    trigger();
    assert.ok(svc.getPackStatus().pendingRefresh);
    svc.setPackRefreshGuard(() => true);
    const notify = t.mock.fn(() => { throw new Error("listener"); });
    svc.setPackChangeHandler(notify);
    trigger();
    const { EdgeTTS } = require("node-edge-tts");
    streamMock = t.mock.method(EdgeTTS.prototype, "streamAudio", async function* () { yield mp3(); });
    const count = watch.mock.callCount();
    const pending = svc.synthesizeToCache(cue);
    svc.close();
    await pending;
    trigger();
    svc.refreshPacks();
    assert.equal(watch.mock.callCount(), count);
    assert.equal(notify.mock.callCount(), 1);
    assert.equal(svc.getPackStatus().pendingRefresh, false);
  } finally {
    if (streamMock) streamMock.mock.restore();
    unwatch.mock.restore();
    watch.mock.restore();
  }
});

test("closing during pack import suppresses late notifications and watcher registration", async t => {
  const cacheDir = temporary(t);
  await buildFixturePack({ cacheDir, edgeOnly: false });
  const source = service(t, cacheDir, mp3).resolveCachedClip(cue);
  const watch = t.mock.method(fs, "watchFile", () => {});
  const unwatch = t.mock.method(fs, "unwatchFile", () => {});
  try {
    const svc = service(t, temporary(t));
    const count = watch.mock.callCount();
    const notify = t.mock.fn();
    svc.setPackChangeHandler(notify);
    const pending = svc.importPack(path.dirname(path.dirname(source.filePath)), {
      synthetic: true, awardsSections: [], prizes: [], edgeOnly: false
    });
    svc.close();
    await pending;
    assert.equal(watch.mock.callCount(), count);
    assert.equal(notify.mock.callCount(), 0);
  } finally {
    unwatch.mock.restore();
    watch.mock.restore();
  }
});

test("NaN concurrency still runs all jobs and synthesis shares clip limits", async t => {
  const dir = temporary(t);
  const svc = service(t, dir, mp3);
  const result = await svc.prebakeDataset({ concurrency: NaN, voiceIds: [cue.voiceId] });
  assert.ok(result.totalJobs > 0);
  assert.equal(result.synthesizedCount + result.cachedCount, result.totalJobs);
  const text = "你好！[JA]こんにちは[/JA]";
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const slow = service(t, dir, ({ timeoutMs }) => {
    assert.equal(timeoutMs, 8000);
    now += 8001;
    return mp3();
  });
  await assert.rejects(slow.synthesizeToCache({ text, force: true, timeoutMs: NaN }), /逾時/);
  const large = service(t, dir, () => Buffer.alloc(9 * 1024 * 1024));
  await assert.rejects(large.synthesizeToCache({ text, force: true }), /過大/);
});

function reply(data = { ok: true }, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}
function bridge(fetchImpl, options) {
  return createAvatarBridge({ studioUrl: "http://127.0.0.1:5173", fetchImpl, ...options });
}
const active = { characterId: "other", availableCharacters: [TARGET_CHARACTER_ID], props: ["a"], expressions: ["b"] };

test("invalid Studio origins and unsafe speech URLs never issue requests", async t => {
  const fetch = t.mock.fn(() => reply(active));
  for (const studioUrl of ["https://example.org", "http://user@localhost", "http://localhost?x",
    "http://localhost#", "http://localhost/path", "http://localhost:65536", "file:///tmp", "bad"]) {
    const svc = bridge(fetch, { studioUrl });
    assert.equal((await svc.checkStatus()).online, false);
    assert.equal((await svc.perform({ text: "private" })).offline, true);
  }
  assert.equal(fetch.mock.callCount(), 0);
  const svc = bridge(fetch, { studioUrl: "https://[::1]:5173/", autoSelect: false });
  await svc.checkStatus();
  for (const audioUrl of ["//remote", "/\\remote", "https://remote/audio", "http://user@localhost", "/a\nb"]) {
    assert.deepEqual(await svc.perform({ audioUrl }), { ok: false, offline: false, error: "audioUrl 僅限本機或相對路徑" });
  }
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(svc.getCachedStatus().online, true);
  for (const audioUrl of ["/api/clip", "http://127.0.0.1:5000/audio", "https://localhost/audio"]) {
    assert.ok((await svc.perform({ audioUrl })).ok);
  }
  for (const call of fetch.mock.calls) assert.equal(call.arguments[1].redirect, "error");
});

test("empty clients stay reachable, explicit primary wins and denied selection retains observed metadata", async () => {
  let clients = [];
  const svc = bridge(url => url.endsWith("/status") ? reply({ ...active, clients, primaryClientId: 2 }) :
    reply({ error: "denied" }, 403));
  const empty = await svc.checkStatus();
  assert.ok(empty.online && !empty.clientReady);
  assert.equal(empty.connectedClients, 0);
  assert.equal(empty.characterId, null);
  assert.deepEqual(empty.props, []);
  clients = [{ primary: true, characterId: "wrong" }, { id: 2, ...active }];
  const status = await svc.checkStatus({ force: true });
  assert.ok(status.online && status.clientReady);
  assert.equal(status.connectedClients, 2);
  assert.equal(status.characterId, "other");
  assert.equal(status.lastError, "denied");
  for (const snapshot of [status, svc.getCachedStatus()]) {
    assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.props) && Object.isFrozen(snapshot.expressions));
    assert.throws(() => snapshot.props.push("x"));
  }
});

test("status 4xx clears previously verified Studio metadata", async () => {
  for (const code of [404, 403, 400]) {
    let response = reply({ clients: [active] });
    const svc = bridge(() => response, { autoSelect: false });
    assert.ok((await svc.checkStatus()).clientReady);
    response = reply({}, code);
    const health = await svc.checkStatus({ force: true });
    assert.equal(health.online, false);
    assert.equal(health.lastError, "HTTP " + code);
    assert.equal(health.clientReady, false);
    assert.equal(health.connectedClients, 0);
    assert.equal(health.characterId, null);
    assert.deepEqual([health.props, health.expressions], [[], []]);
  }
});

test("command 4xx preserves both offline and verified online health", async () => {
  for (const code of [404, 400]) {
    const svc = bridge(url => url.endsWith("/status") ? reply(active) : reply({}, code), { autoSelect: false });
    for (const online of [false, true]) {
      if (online) await svc.checkStatus();
      for (const run of [svc.perform, svc.setState]) {
        const result = await run();
        assert.equal(result.offline, false);
        assert.equal(result.status, code);
        const health = svc.getCachedStatus();
        assert.equal(health.online, online);
        assert.equal(health.characterId, online ? active.characterId : null);
        assert.equal(health.lastError, "HTTP " + code);
      }
    }
  }
});

test("offline probes respect the shorter of TTL and one second, force and reconnect bypass it", async t => {
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  for (const statusTtlMs of [250, 2500]) {
    let probes = 0;
    let reachable = false;
    const svc = bridge(url => {
      if (!url.endsWith("/status")) return reply();
      probes++;
      if (!reachable) throw new Error("ECONNREFUSED");
      return reply({ characterId: TARGET_CHARACTER_ID });
    }, { statusTtlMs });
    assert.equal((await svc.checkStatus()).online, false);
    now += Math.min(statusTtlMs, 1000) - 1;
    for (let i = 0; i < 5; i++) await svc.checkStatus();
    assert.equal(probes, 1);
    now++;
    await svc.checkStatus();
    assert.equal(probes, 2);
    await svc.checkStatus({ force: true });
    assert.equal(probes, 3);
    reachable = true;
    assert.ok((await svc.setState()).ok);
    assert.equal((await svc.checkStatus()).characterId, TARGET_CHARACTER_ID);
    assert.equal(probes, 4);
  }
});

test("offline clears metadata and command reconnect forces fresh verification and selection", async () => {
  const calls = [];
  const svc = bridge(url => {
    calls.push(url.split("/").pop());
    if (url.endsWith("/perform")) throw new Error("lost");
    return reply({ primary: active });
  });
  assert.equal((await svc.checkStatus()).characterId, TARGET_CHARACTER_ID);
  await svc.perform();
  const offline = svc.getCachedStatus();
  assert.ok(!offline.online && !offline.clientReady);
  assert.equal(offline.characterId, null);
  assert.deepEqual([offline.props, offline.expressions, offline.connectedClients], [[], [], 0]);
  await svc.setState();
  assert.ok(svc.getCachedStatus().online);
  assert.equal((await svc.checkStatus()).characterId, TARGET_CHARACTER_ID);
  await svc.checkStatus();
  assert.deepEqual(calls, ["status", "state", "perform", "state", "status", "state"]);
});

test("coalesced probes cannot overwrite newer forced probes or commands", async () => {
  for (const command of [false, true]) {
    const slow = Promise.withResolvers();
    let count = 0;
    const svc = bridge(() => ++count === 1 ? slow.promise : reply({ characterId: "fresh" }));
    const first = svc.checkStatus();
    assert.strictEqual(svc.checkStatus(), first);
    assert.equal(count, 1);
    if (command) await svc.setState();
    else await svc.checkStatus({ force: true });
    slow.reject(new Error("stale"));
    assert.ok((await first).online);
    assert.equal(svc.getCachedStatus().lastError, null);
    assert.equal(count, 2);
  }
});

test("interrupt reports each phase independently and skips reset when offline", async t => {
  for (const [first, second] of [[200, 400], [200, 503], [400, 200], [503, 200], [200, 200]]) {
    const fetch = t.mock.fn(url => reply({}, url.endsWith("/interrupt") ? first : second));
    const svc = bridge(fetch);
    const result = await svc.interrupt();
    assert.equal(result.ok, first === 200 && second === 200);
    assert.equal(result.interrupted, first === 200);
    assert.equal(result.propsCleared, first !== 503 && second === 200);
    assert.equal(Boolean(result.partial), first === 200 && second !== 200);
    assert.equal(fetch.mock.callCount(), first === 503 ? 1 : 2);
    if (first === 400 && second === 200) assert.equal(svc.getCachedStatus().online, false);
    if (!result.ok) {
      assert.equal(result.offline, first === 503 || second === 503);
      assert.equal(svc.getCachedStatus().lastError, result.error);
    }
  }
});

test("HTTP and malformed responses distinguish availability from application failures", async () => {
  const invalid = status => ({ ...reply({}, status), json() { throw new SyntaxError("HTML"); } });
  let response = reply({ clients: [] });
  const svc = bridge(() => response);
  await svc.checkStatus();
  for (response of [reply({ error: "bad" }, 400), invalid(400), reply({ ok: false, error: "bad" })]) {
    const result = await svc.perform();
    assert.equal(result.offline, false);
    assert.equal(result.status, response.status);
    assert.ok(svc.getCachedStatus().online);
  }
  response = invalid(503);
  assert.equal((await svc.setState()).error, "HTTP 503");
  assert.equal(svc.getCachedStatus().online, false);
  for (response of [invalid(200), reply({ unrelated: true })]) {
    assert.equal((await svc.checkStatus({ force: true })).online, false);
  }
});

test("fetch and body aborts normalize consistently across methods", async () => {
  for (const name of ["TimeoutError", "AbortError"]) {
    const fail = () => { throw Object.assign(new Error("aborted"), { name }); };
    for (const fetch of [fail, () => ({ ...reply(), json: fail })]) {
      const svc = bridge(fetch);
      assert.equal((await svc.checkStatus()).lastError, "連線逾時");
      for (const run of [svc.setState, svc.perform, svc.interrupt]) {
        const result = await run();
        assert.equal(result.error, "連線逾時");
        assert.equal(result.offline, true);
      }
    }
  }
});

test("deadline aborts signal-ignoring fetch and body readers", async t => {
  const stall = () => new Promise(() => {});
  // Keep the process alive while the bridge's unref'ed deadline runs.
  const guard = setTimeout(() => {}, 1500);
  t.after(() => clearTimeout(guard));
  for (const fetch of [stall, () => ({ ...reply(), json: stall })]) {
    let signal;
    const svc = bridge((url, options) => {
      signal = options.signal;
      return fetch();
    });
    assert.equal((await svc.checkStatus({ timeoutMs: 15 })).lastError, "連線逾時");
    assert.equal(signal.aborted, true);
  }
});
