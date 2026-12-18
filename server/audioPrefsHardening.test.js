"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { Duplex } = require("node:stream");
const { once } = require("node:events");
const express = require("express");
const { audioInfo, languageChunks, timedSegments, validateSegments, MAX_AUDIO_BYTES } = require("./audioFormat");
const { preferences, FILE, decode, clampVolume } = require("./mcPreferences");
const eventBackup = require("./scripts/eventBackup.cjs");
const { writeFileAtomic } = require("./help");
const { normalizeSfxName, resolveSfxFile, readVerifiedSfxFile, listSfxFiles, verifySfxCatalog,
  SFX_CATALOG, createSfxRouter } = require("./sfxStore");

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prefs-"));
  t.after(() => {
    t.mock.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function riff(...chunks) {
  const buf = Buffer.concat([Buffer.from("RIFF    WAVE"), ...chunks]);
  buf.writeUInt32LE(buf.length - 8, 4);
  return buf;
}

function chunk(id, payload) {
  const buf = Buffer.concat([Buffer.from(id), Buffer.alloc(4), payload]);
  buf.writeUInt32LE(payload.length, 4);
  return buf;
}

function format(rate = 8000, channels = 1) {
  const buf = Buffer.alloc(16);
  buf.writeUInt16LE(1);
  buf.writeUInt16LE(channels, 2);
  buf.writeUInt32LE(rate, 4);
  buf.writeUInt32LE(rate * channels * 2, 8);
  buf.writeUInt16LE(channels * 2, 12);
  buf.writeUInt16LE(16, 14);
  return chunk("fmt ", buf);
}

const fmt = format();
const data = chunk("data", Buffer.alloc(320, 1));
const wav = riff(fmt, data);
const frame = Buffer.alloc(417);
frame.set([0xff, 0xfb, 0x90, 0]);
const mp3 = Buffer.concat([frame, frame]);

function rejectsAudio(bytes, ext = "wav") {
  assert.throws(() => audioInfo(bytes, ext), err => err.constructor === Error);
}

test("audio input types, limits and short headers produce controlled format errors", () => {
  for (const ext of ["wav", "mp3"]) {
    for (const value of [null, {}, "audio", new Uint8Array(4), Buffer.alloc(MAX_AUDIO_BYTES + 1)]) {
      rejectsAudio(value, ext);
    }
    for (let n = 0; n < 12; n++) rejectsAudio((ext === "wav" ? wav : mp3).subarray(0, n), ext);
  }
  for (const ext of [null, ["wav"], "ogg", "WAV"]) rejectsAudio(wav, ext);
});

test("WAV bounds, ordering, alignment, padding and chunk budget", () => {
  const odd = chunk("JUNK", Buffer.alloc(1));
  for (const bytes of [wav.subarray(0, -1), riff(data, fmt), riff(fmt, fmt, data), riff(fmt, data, data),
    riff(fmt, data, odd), riff(fmt, data, Buffer.alloc(3)), riff(fmt, chunk("data", Buffer.alloc(0))),
    riff(fmt, chunk("data", Buffer.alloc(3, 1)), Buffer.alloc(1)), riff(data), riff(fmt, fmt),
    riff(fmt, data, Buffer.alloc(4095 * 8))]) rejectsAudio(bytes);
  assert.equal(audioInfo(riff(fmt, odd, Buffer.alloc(1), data), "wav").durationMs, 20);
  assert.equal(audioInfo(riff(fmt, data, Buffer.alloc(4094 * 8)), "wav").rate, 8000);
});

test("WAV PCM fields, silence and duration diagnostics", () => {
  for (const offset of [0, 4, 8, 20, 28, 32, 34]) {
    const bad = Buffer.from(wav);
    bad[offset] ^= 128;
    rejectsAudio(bad);
  }
  for (const f of [format(7999), format(96001), format(8000, 0), format(8000, 3)]) rejectsAudio(riff(f, data));
  assert.equal(audioInfo(riff(format(96000, 2), data), "wav").channels, 2);
  const pcm = (size, fill = 1) => audioInfo(riff(fmt, chunk("data", Buffer.alloc(size, fill))), "wav");
  assert.throws(() => pcm(320, 0), /靜音/);
  assert.throws(() => pcm(2), /音檔格式錯誤或不完整/);
  assert.equal(pcm(1920000).durationMs, 120000);
  assert.throws(() => pcm(1920016), /請將過長的對白分段/);
});

test("MP3 frames require valid sync, version, layer, bitrate and consistent rate and channels", () => {
  assert.deepEqual(audioInfo(mp3, "mp3"), { durationMs: 52, rate: 44100, channels: 2, audioMime: "audio/mpeg" });
  for (const [index, byte] of [[0, 0], [1, 0xeb], [1, 0xfd], [2, 0], [2, 0xf0], [2, 0x9c],
    [419, 0x94], [420, 0xc0]]) {
    const bad = Buffer.from(mp3);
    bad[index] = byte;
    rejectsAudio(bad, "mp3");
  }
  for (const b of [frame, mp3.subarray(0, -1), Buffer.concat([mp3, Buffer.alloc(1)])]) rejectsAudio(b, "mp3");
});

test("ID3 versions, syncsafe size, footer and overlapping tags", () => {
  const tag = Buffer.alloc(128);
  tag.write("TAG");
  const header = (v, flags = 0, size = 0) => Buffer.from([73,68,51,v,0,flags,0,0,0,size]);
  for (const v of [2, 3, 4]) assert.equal(audioInfo(Buffer.concat([header(v), mp3, tag]), "mp3").rate, 44100);
  const footer = header(4, 16);
  footer.write("3DI");
  assert.ok(audioInfo(Buffer.concat([header(4, 16), footer, mp3]), "mp3"));
  for (const parts of [[header(3)], [header(3, 0, 127), tag], [header(3, 0, 128), mp3],
    [header(5), mp3], [header(3, 16), mp3], [header(4, 16), Buffer.alloc(10), mp3]]) {
    rejectsAudio(Buffer.concat(parts), "mp3");
  }
});

test("high-bit aliases cannot stand in for WAV or MP3 tags", () => {
  function alias(bytes, offset, length) {
    const copy = Buffer.from(bytes);
    for (let i = offset; i < offset + length; i++) copy[i] |= 0x80;
    return copy;
  }
  for (const offset of [0, 8, 12, 36]) rejectsAudio(alias(wav, offset, 4));
  const header = Buffer.from([73, 68, 51, 4, 0, 16, 0, 0, 0, 0]);
  const footer = Buffer.from(header);
  footer.write("3DI");
  const tag = Buffer.alloc(128);
  tag.write("TAG");
  const tagged = Buffer.concat([header, footer, mp3, tag]);
  assert.equal(audioInfo(tagged, "mp3").rate, 44100);
  for (const offset of [0, 10, tagged.length - 128]) rejectsAudio(alias(tagged, offset, 3), "mp3");
  rejectsAudio(tagged.subarray(0, 19), "mp3");
});

const dangerous = ["__proto__", "constructor", "prototype"];
test("timing floors valid fractions and rejects invalid or overflowing ranges", () => {
  const text = "你好 Hello";
  for (const bad of [NaN, Infinity, -Infinity, -1, null, "10", {}, Number.MAX_VALUE]) {
    assert.deepEqual(timedSegments(text, bad), []);
    assert.deepEqual(timedSegments(text, 20, bad), []);
  }
  for (const bad of [null, undefined, {}, 2]) {
    assert.deepEqual(languageChunks(bad), []);
    assert.deepEqual(timedSegments(bad, 10), []);
    assert.throws(() => validateSegments(bad, timedSegments(text, 10), 10));
  }
  assert.deepEqual(timedSegments(text, 1), []);
  assert.deepEqual(timedSegments(text, 2, Number.MAX_SAFE_INTEGER), []);
  const spans = timedSegments(text, 20.8, 3.9);
  assert.deepEqual(spans, timedSegments(text, 20, 3));
  assert.equal(spans.length, 2);
  for (const { startMs, endMs } of spans) {
    assert.ok(Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) && startMs >= 0 && startMs < endMs);
  }
});

test("segments and visemes require own fields, safe duration and no hidden extra keys", () => {
  const seg = timedSegments("Hi", 10)[0];
  const mark = { startMs: 0, endMs: 10, viseme: "A" };
  for (const n of [NaN, Infinity, 0, -1, 10.5, 2 ** 53]) assert.throws(() => validateSegments("Hi", [seg], n));
  for (const key of dangerous) {
    const inject = obj => Object.defineProperty({ ...obj }, key, { value: {} });
    assert.throws(() => validateSegments("Hi", [inject(seg)], 10));
    assert.throws(() => validateSegments("Hi", [{ ...seg, visemes: [inject(mark)] }], 10));
  }
  for (const invalid of [Array(1), [Object.create(seg)], [{ ...seg, visemes: [Object.create(mark)] }]]) {
    assert.throws(() => validateSegments("Hi", invalid, 10));
  }
});

const avatar = { enabled: true, voiceId: "female_lively", slotOverride: null,
  awardPresenterMode: "aimc", lotteryVoiceMuted: false };
const muted = { ...avatar, enabled: false };
const director = { mode: "auto", personality: "lively", emotion: "neutral" };
const json = patch => JSON.stringify({ schema: 1, ...avatar, ...director, ...patch });
const invalidFields = [{ enabled: 1 }, { lotteryVoiceMuted: 0 }, { mode: "bad" }, { voiceId: "__proto__" },
  { personality: "bad" }, { emotion: "bad" }, { slotOverride: {} }, { slotOverride: "bad" },
  { awardPresenterMode: "bad" }, { sfxMuted: null }, { sfxMuted: 0 },
  ...[NaN, Infinity, -Infinity, "0.5", null].map(sfxVolume => ({ sfxVolume }))];

test("strict preference schema, BOM, byte budget and volume normalization", () => {
  const raw = "\uFEFF" + json({ sfxMuted: true, sfxVolume: 0.756 });
  for (const input of [raw, Buffer.from(raw)]) {
    assert.equal(decode(input).sfxVolume, 0.76);
    assert.equal(decode(input).sfxMuted, true);
  }
  for (const key of [...dangerous, "other"]) assert.throws(() => decode(json({ [key]: {} })));
  for (const fields of [...invalidFields, { schema: NaN }, { schema: "1" }, { enabled: undefined },
    { sfxVolume: -0.1 }, { sfxVolume: 1.2 }]) assert.throws(() => decode(json(fields)));
  for (const bad of [null, {}, Buffer.alloc(65537), " ".repeat(65536) + json(),
    json({ sfxVolume: 123 }).replace("123", "1e999")]) assert.throws(() => decode(bad));
  for (const v of [NaN, Infinity, -Infinity, "1", null]) assert.throws(() => clampVolume(v), /Invalid MC volume/);
  assert.deepEqual([-1, 0.123, 2].map(clampVolume), [0, 0.12, 1]);
});

const legacy = { ...muted, mode: "live", slotOverride: "corner-left", awardPresenterMode: "video",
  lotteryVoiceMuted: true, sfxMuted: true, sfxVolume: 0.42 };

test("schema 1 live settings migrate only the mode, retaining the stop and validating all fields", () => {
  const { mode, sfxMuted, sfxVolume, ...savedAvatar } = legacy;
  assert.deepEqual(decode(json(legacy)), {
    ...director, mode: "manual", sfxMuted, sfxVolume, avatar: { ...savedAvatar, mode: "manual" }
  });
  for (const patch of [...invalidFields, { schema: 2 }, { voiceId: undefined }, { sfxVolume: 1.1 }, { other: true }]) {
    assert.throws(() => decode(json({ mode, ...patch })), /Invalid MC settings/);
  }
});

test("live migration writes atomically once after startup, deferring unchanged disabled settings", t => {
  const dir = temp(t), file = path.join(dir, FILE);
  for (const [enabled, change] of [[true, {}], [false, { enabled: true }], [false, { lotteryVoiceMuted: false }]]) {
    const original = json({ ...legacy, enabled });
    fs.writeFileSync(file, original);
    const writeAtomic = t.mock.fn(writeFileAtomic);
    const p = preferences(dir, { writeAtomic });
    assert.equal(p.warning(), "");
    assert.equal(p.initial.mode, "manual");
    assert.equal(p.initial.avatar.enabled, enabled);
    p.remember(p.initial.avatar, p.initial);
    if (!enabled) p.remember(p.initial.avatar, p.initial);
    assert.equal(writeAtomic.mock.callCount(), 0);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    const next = { ...p.initial.avatar, ...change };
    p.remember(next, p.initial);
    p.remember(next, p.initial);
    assert.equal(writeAtomic.mock.callCount(), 1);
    assert.equal(p.warning(), "");
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...JSON.parse(original), ...change, mode: "manual" });
  }
});

test("event backup accepts legacy live settings without rewriting them", t => {
  const data = temp(t), cache = temp(t);
  for (const name of ["participants.csv", "prizes.csv", "pool_quotas.csv"]) {
    fs.copyFileSync(path.join(__dirname, "data", name), path.join(data, name));
  }
  const file = path.join(cache, FILE);
  fs.writeFileSync(file, json(legacy));
  assert.equal(eventBackup.status({ data, cache }).initial, true);
  assert.equal(fs.readFileSync(file, "utf8"), json(legacy));
});

test("unverified settings stay muted and byte-identical until explicit restore", t => {
  const dir = temp(t), file = path.join(dir, FILE);
  for (const bad of ["", "{", '{"schema":1', "[]", "null", json({ mode: "bad" }), json({ constructor: 1 })]) {
    fs.writeFileSync(file, bad);
    const p = preferences(dir);
    assert.deepEqual(p.initial, { avatar: { enabled: false } });
    assert.match(p.warning(), /靜音/);
    p.remember(muted, director);
    p.remember(muted, { ...director, mode: "manual" });
    assert.equal(fs.readFileSync(file, "utf8"), bad);
    p.remember(avatar, director);
    assert.equal(p.warning(), "");
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), JSON.parse(json()));
    assert.equal(preferences(dir).initial.avatar.enabled, true);
  }
  assert.equal(preferences(dir, { readOptional() { throw Error(); } }).initial.avatar.enabled, false);
});

test("remember preserves good settings on invalid input, clamps finite volumes and omits undefined", t => {
  const dir = temp(t), file = path.join(dir, FILE);
  fs.writeFileSync(file, json());
  const p = preferences(dir);
  p.remember(avatar, director);
  p.remember(null, null);
  assert.ok(p.warning());
  for (const patch of invalidFields) {
    p.remember({ ...muted, ...patch }, { ...director, ...patch });
    assert.match(p.warning(), /未能保存/);
    assert.equal(fs.readFileSync(file, "utf8"), json());
  }
  p.remember(muted, { ...director, sfxMuted: false, sfxVolume: 2 });
  assert.equal(preferences(dir).initial.sfxVolume, 1);
  p.remember(avatar, { ...director, sfxMuted: undefined, sfxVolume: undefined });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), JSON.parse(json()));
});

test("atomic write retries only transient Windows errors and failed writes remain retryable", t => {
  const dir = temp(t);
  for (const code of ["EBUSY", "EPERM", "EACCES", "EEXIST", "ENOSPC"]) {
    let attempts = 0, locked = true;
    const p = preferences(dir, { retryDelayMs: 0, writeAtomic() {
      attempts++;
      if (locked || attempts === 5) throw Object.assign(Error(), { code });
    } });
    p.remember(avatar, director);
    assert.equal(attempts, 0);
    p.remember(muted, director);
    assert.equal(attempts, code === "ENOSPC" ? 1 : 4);
    assert.ok(p.warning());
    locked = false;
    p.remember(muted, director);
    assert.equal(attempts, code === "ENOSPC" ? 2 : 6);
    assert.equal(p.warning(), "");
  }
});

test("preferences reject junctions and both stores reject file symlinks when permitted", t => {
  const linked = temp(t), outside = temp(t);
  const junction = path.join(linked, FILE);
  fs.symlinkSync(outside, junction, "junction");
  const settings = preferences(linked);
  assert.equal(settings.initial.avatar.enabled, false);
  assert.match(settings.warning(), /靜音/);
  settings.remember(muted, director);
  settings.remember(avatar, director);
  assert.match(settings.warning(), /未能保存/);
  assert.ok(fs.lstatSync(junction).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(outside), []);

  const dir = temp(t), file = path.join(dir, FILE), target = path.join(dir, "settings");
  fs.writeFileSync(target, json());
  try {
    fs.symlinkSync(target, file, "file");
  } catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code)) return;
    throw error;
  }
  const p = preferences(dir);
  assert.equal(p.initial.avatar.enabled, false);
  p.remember(muted, director);
  p.remember(avatar, director);
  assert.match(p.warning(), /未能保存/);
  assert.ok(fs.lstatSync(file).isSymbolicLink());
  assert.equal(fs.readFileSync(target, "utf8"), json());
  fs.writeFileSync(path.join(dir, "ok.wav"), wav);
  fs.symlinkSync(path.join(dir, "ok.wav"), path.join(dir, "link.wav"), "file");
  assert.equal(resolveSfxFile("link", dir).status, 404);
});

test("settings link guard runs before reading and on every retry", t => {
  let link = true, writes = 0, reads = 0;
  const p = preferences(temp(t), {
    lstatSync: () => ({ isSymbolicLink: () => link, isFile: () => true }),
    readOptional() { reads++; return json(); },
    writeAtomic() { writes++; link = true; throw Object.assign(Error(), { code: "EBUSY" }); },
    retryDelayMs: 0
  });
  assert.equal(reads, 0);
  assert.equal(p.initial.avatar.enabled, false);
  link = false;
  p.remember(muted, director);
  p.remember(avatar, director);
  assert.equal(writes, 1);
  assert.ok(p.warning());
});

test("SFX device names, invalid roots, magic bytes and full catalog verification", t => {
  for (const id of ["con", "nul.wav", "NUL.mp3", "aux.mp3", "com1.wav", "lpt1", "PRN", "a.wav\n"]) {
    assert.equal(normalizeSfxName(id), null);
  }
  for (const dir of [null, 1, {}, " "]) {
    assert.deepEqual(listSfxFiles(dir), []);
    assert.equal(resolveSfxFile("ok", dir).status, 404);
  }
  const dir = temp(t);
  for (const [ext, bytes] of Object.entries({ wav, mp3, ogg: "OggS" })) {
    fs.writeFileSync(path.join(dir, "evil." + ext), "<script>alert(1)</script>");
    fs.writeFileSync(path.join(dir, "ok." + ext), bytes);
    assert.equal(resolveSfxFile("evil." + ext, dir).status, 404);
    assert.ok(resolveSfxFile("ok." + ext, dir).ok);
  }
  assert.equal(listSfxFiles(dir).length, 3);
  const result = verifySfxCatalog();
  assert.ok(Object.isFrozen(SFX_CATALOG) && result.ok);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.items.map(i => i.filename), SFX_CATALOG);
  for (const name of SFX_CATALOG) fs.writeFileSync(path.join(dir, name), wav.subarray(0, 12));
  assert.equal(verifySfxCatalog(dir).errors.length, SFX_CATALOG.length);
});

test("SFX reads check descriptor identity, bounded length, magic and close on failure", t => {
  const dir = temp(t);
  const file = path.join(dir, "ok.wav");
  fs.writeFileSync(file, wav);
  const open = t.mock.method(fs, "openSync");
  const close = t.mock.method(fs, "closeSync");
  const read = t.mock.method(fs, "readSync");
  let stat;
  try {
    const meta = resolveSfxFile("ok", dir);
    assert.ok(meta.ok && !Object.hasOwn(meta, "buffer"));
    assert.equal(read.mock.calls[0].arguments[3], 12);
    const result = readVerifiedSfxFile("ok", dir);
    assert.deepEqual(result.buffer, wav);
    assert.equal(open.mock.callCount(), 2);
    assert.equal(close.mock.callCount(), 2);
    const original = fs.fstatSync;
    stat = t.mock.method(fs, "fstatSync");
    stat.mock.mockImplementationOnce(fd => {
      const value = original(fd);
      value.ino += 1024;
      return value;
    });
    assert.equal(readVerifiedSfxFile("ok", dir).status, 404);
    read.mock.mockImplementationOnce(() => 0);
    assert.equal(readVerifiedSfxFile("ok", dir).status, 404);
    read.mock.mockImplementationOnce(() => { throw Error("private path"); });
    assert.deepEqual(readVerifiedSfxFile("ok", dir), { ok: false, status: 404, error: "找不到指定音效檔" });
    assert.equal(close.mock.callCount(), 5);
    fs.writeFileSync(file, "<html>spoof</html>");
    assert.equal(readVerifiedSfxFile("ok", dir).status, 404);
    assert.deepEqual(result.buffer, wav);
  } finally {
    stat?.mock.restore();
    read.mock.restore();
    close.mock.restore();
    open.mock.restore();
  }
});

test("mixed-case SFX retain disk spelling and ambiguous fallback fails closed", t => {
  const dir = temp(t), name = "Mixed_Chime.WAV";
  fs.writeFileSync(path.join(dir, name), wav);
  assert.equal(normalizeSfxName(name), name);
  assert.equal(normalizeSfxName("Roof_Open"), "Roof_Open.wav");
  assert.deepEqual(listSfxFiles(dir), [{ filename: name, id: "Mixed_Chime", mime: "audio/wav",
    size: wav.length, url: "/api/sfx/" + name }]);
  for (const input of [name, "mixed_chime.wav", "Mixed_Chime"]) {
    assert.equal(resolveSfxFile(input, dir).filename, name);
    assert.equal(readVerifiedSfxFile(input, dir).filename, name);
  }
  // Simulate a case-sensitive directory even on Windows.
  const readdir = t.mock.method(fs, "readdirSync", () => [name, "MIXED_CHIME.wav"]);
  try {
    assert.equal(resolveSfxFile(name, dir).filename, name);
    assert.equal(readVerifiedSfxFile("mixed_chime.wav", dir).status, 404);
  } finally {
    readdir.mock.restore();
  }
});

function sfxApp(t) {
  const dir = temp(t), outside = temp(t);
  fs.writeFileSync(path.join(dir, "ok.wav"), wav);
  fs.writeFileSync(path.join(dir, "Mixed_Chime.WAV"), wav);
  fs.writeFileSync(path.join(dir, "fake.wav"), "<html>spoof</html>");
  fs.symlinkSync(outside, path.join(dir, "evil.wav"), "junction");
  const root = path.join(temp(t), "linked");
  fs.symlinkSync(dir, root, "junction");
  assert.equal(resolveSfxFile("ok", root).status, 404);
  assert.deepEqual(listSfxFiles(root), []);
  assert.equal(resolveSfxFile("evil", dir).status, 404);
  const app = express();
  app.use("/linked", createSfxRouter({ sfxDir: root }));
  app.use(createSfxRouter({ sfxDir: dir }));
  return app;
}

const routes = [["/", 200], ["/ok.wav", 200], ["/bad.txt", 400], ["/missing", 404],
  ["/fake.wav", 404], ["/evil.wav", 404], ["/linked/ok.wav", 404], ["/mixed_chime.wav", 200],
  ["/ok.wav", 206, "bytes=0-15"], ["/ok.wav", 416, "bytes=99999-"],
  ["/ok.wav", 416, "bytes=5-3"], ["/ok.wav", 416, "bytes=0-1,4-5"],
  ["/%ff", 400], ["/foo/bar", 404]];

function checkResponse(url, expected, status, header, body) {
  assert.equal(status, expected, url);
  assert.equal(header("x-content-type-options"), "nosniff");
  if (expected === 416) assert.equal(header("content-range"), "bytes */" + wav.length);
  if (expected === 206 || (expected === 200 && url !== "/")) {
    assert.ok(header("etag"));
    assert.equal(header("accept-ranges"), "bytes");
    assert.equal(header("cache-control"), "public, max-age=3600");
    assert.equal(header("content-type"), "audio/wav");
    if (expected === 206) {
      assert.equal(header("content-range"), "bytes 0-15/" + wav.length);
      assert.equal(Number(header("content-length")), 16);
      assert.deepEqual(body, wav.subarray(0, 16));
    } else {
      assert.deepEqual(body, wav);
    }
  } else {
    assert.equal(header("cache-control"), "no-store");
    assert.match(header("content-type"), /^application\/json/);
    const parsed = JSON.parse(body);
    assert.equal(parsed.ok, expected === 200);
    assert.doesNotMatch(body.toString(), /private path|stack|<html>/);
    if (url === "/") assert.deepEqual(parsed.items.map(i => i.filename), ["Mixed_Chime.WAV", "ok.wav"]);
  }
}

test("Express responses reject junctions and spoofing and verify byte ranges in process", async t => {
  const app = sfxApp(t);
  for (const [url, expected, range] of routes) {
    const chunks = [];
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) { chunks.push(chunk); done(); }
    });
    const req = Object.assign(new http.IncomingMessage(socket), { method: "GET", url });
    if (range) req.headers.range = range;
    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    const finished = once(res, "finish");
    app(req, res);
    await finished;
    const raw = Buffer.concat(chunks);
    checkResponse(url, expected, res.statusCode, key => res.getHeader(key), raw.subarray(raw.indexOf("\r\n\r\n") + 4));
    socket.destroy();
  }
});

test("HTTP SFX list, audio, invalid names, missing files, spoofing, junctions and byte ranges", async t => {
  const server = sfxApp(t).listen(0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  for (const [url, expected, range] of routes) {
    const response = await fetch("http://127.0.0.1:" + server.address().port + url, { headers: range ? { Range: range } : {} });
    checkResponse(url, expected, response.status, key => response.headers.get(key), Buffer.from(await response.arrayBuffer()));
  }
});
