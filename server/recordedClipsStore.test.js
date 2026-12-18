"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { Readable, PassThrough } = require("node:stream");
const {
  ClipStoreError, createRecordedClipsStore, validateClipAudio, validateSafeClipFilename,
  validateUploadOriginalName, makeServerClipFilename, sanitizeDisplayLabel, clipIdForFilename,
  buildClipUrl, parseClipByteRange, buildClipResponseHeaders, DEFAULT_MAX_FILE_BYTES
} = require("./recordedClipsStore");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recorded-clips-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

function setup(t, options = {}) {
  return createRecordedClipsStore({ dataDir: tempDir(t), ...options });
}

function upload(store, streamOrBuffer, originalName = "voice.wav", options = {}) {
  return store.saveUpload({ originalName, streamOrBuffer, ...options });
}

function rejects(promise, code, status = 400) {
  return assert.rejects(promise, err => {
    assert.ok(err instanceof ClipStoreError);
    assert.equal(err.name, "ClipStoreError");
    assert.equal(err.code, code);
    assert.equal(err.status, status);
    return true;
  });
}

function entries(store) {
  return fs.readdirSync(store.clipsDir).sort();
}

function change(bytes, offset, value) {
  const copy = Buffer.from(bytes);
  copy[offset] = value;
  return copy;
}

function chunk(id, data) {
  const header = Buffer.alloc(8);
  header.write(id);
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
}

function riff(...chunks) {
  const header = Buffer.from("RIFF....WAVE");
  const bytes = Buffer.concat([header, ...chunks]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  return bytes;
}

function wav({ rate = 8000, channels = 1, frames = 800, bits = 16, tag = 1, extended = false } = {}) {
  const format = Buffer.alloc(extended ? 40 : 16);
  const align = channels * bits / 8;
  format.writeUInt16LE(extended ? 0xfffe : tag);
  format.writeUInt16LE(channels, 2);
  format.writeUInt32LE(rate, 4);
  format.writeUInt32LE(rate * align, 8);
  format.writeUInt16LE(align, 12);
  format.writeUInt16LE(bits, 14);
  if (extended) {
    format.writeUInt16LE(22, 16);
    format.writeUInt16LE(bits, 18);
    format.writeUInt32LE(tag, 24);
    Buffer.from("00001000800000aa00389b71", "hex").copy(format, 28);
  }
  return riff(chunk("fmt ", format), chunk("data", Buffer.alloc(align * frames)));
}

function mp3({ version = 1, frames = 2, id3 = 0, footer = false, tag = false } = {}) {
  // MPEG1 128 kbps stereo 44100 Hz, MPEG2/2.5 8 kbps mono 16000/8000 Hz.
  const frame = Buffer.alloc(version === 1 ? 417 : version === 2 ? 36 : 72);
  frame.write(version === 1 ? "fffb9000" : version === 2 ? "fff318c0" : "ffe318c0", "hex");
  const parts = Array(frames).fill(frame);
  if (id3) {
    const header = Buffer.from([73, 68, 51, id3, 0, footer ? 16 : 0, 0, 0, 1, 0]);
    const prefix = [header, Buffer.alloc(128)];
    if (footer) prefix.push(Buffer.from("3DI"), header.subarray(3));
    parts.unshift(...prefix);
  }
  if (tag) parts.push(Buffer.from("TAG"), Buffer.alloc(125));
  return Buffer.concat(parts);
}

function page(seq, flags, granule, packets, serial = 123) {
  const sizes = [];
  for (const packet of packets) {
    let left = packet.length;
    while (left >= 255) {
      sizes.push(255);
      left -= 255;
    }
    sizes.push(left);
  }
  const header = Buffer.alloc(27);
  header.write("OggS");
  header[5] = flags;
  header.writeBigInt64LE(BigInt(granule), 6);
  header.writeUInt32LE(serial, 14);
  header.writeUInt32LE(seq, 18);
  header[26] = sizes.length;
  return Buffer.concat([header, Buffer.from(sizes), ...packets]);
}

function identification(opus, rate, channels) {
  const head = Buffer.alloc(opus ? 19 : 30);
  if (opus) {
    head.write("OpusHead");
    head[8] = 1;
    head[9] = channels;
    head.writeUInt16LE(312, 10);
    head.writeUInt32LE(rate, 12);
  } else {
    head.write("\x01vorbis");
    head[11] = channels;
    head.writeUInt32LE(rate, 12);
    head[28] = 0xb8;
    head[29] = 1;
  }
  return head;
}

function ogg({ opus = false, rate = 44100, channels = 2, granule = opus ? 48312 : rate } = {}) {
  return Buffer.concat([
    page(0, 2, 0, [identification(opus, rate, channels)]),
    page(1, 0, 0, [Buffer.from(opus ? "OpusTags" : "\x03vorbis")]),
    page(2, 4, granule, [Buffer.from([0, 1])])
  ]);
}

test("requires explicit local dataDir, valid limits and a predicate", () => {
  assert.throws(() => createRecordedClipsStore(), TypeError);
  for (const dataDir of [null, 1, "", "   ", "a\0b", "//host/share", "\\\\host\\share", "\\/share"]) {
    assert.throws(() => createRecordedClipsStore({ dataDir }), TypeError);
  }
  for (const key of ["maxFileBytes", "maxTotalBytes", "maxDurationSec"]) {
    for (const value of [NaN, Infinity, 0, -1, "1"]) {
      assert.throws(() => createRecordedClipsStore({ dataDir: ".", [key]: value }), TypeError);
    }
  }
  assert.throws(() => createRecordedClipsStore({ dataDir: ".", isProtected: true }), TypeError);
});

test("construction and all lookups leave missing data and clip directories missing", async t => {
  const dataDir = path.join(tempDir(t), "missing");
  const store = createRecordedClipsStore({ dataDir });
  assert.equal(store.dataDir, dataDir);
  assert.equal(store.clipsDir, path.join(dataDir, "recorded_clips"));
  assert.deepEqual(store.limits, { maxFileBytes: 20971520, maxTotalBytes: 209715200, maxDurationSec: 120 });
  for (const missing of [dataDir, store.clipsDir]) {
    assert.deepEqual(store.list(), []);
    assert.equal(store.getClip("bad"), null);
    assert.equal(store.getClip(clipIdForFilename("a.wav")), null);
    assert.equal(store.resolveFileForServing("a.wav").code, "NOT_FOUND");
    assert.equal(store.resolveFileForServing("a:b.wav").status, 400);
    await rejects(store.deleteClip(clipIdForFilename("a.wav")), "NOT_FOUND", 404);
    assert.equal(fs.existsSync(missing), false);
    if (missing === dataDir) fs.mkdirSync(dataDir);
  }
});

const formats = [
  ["silent.wav", wav(), "audio/wav", "pcm", 100, 8000, 1],
  ["odd.wav", wav({ frames: 801, bits: 8 }), "audio/wav", "pcm", 100, 8000, 1],
  ["raw.mp3", mp3(), "audio/mpeg", "mp3", 52, 44100, 2],
  ["tags.mp3", mp3({ id3: 4, footer: true, tag: true }), "audio/mpeg", "mp3", 52, 44100, 2],
  ["mono.mp3", mp3({ version: 2.5, id3: 3 }), "audio/mpeg", "mp3", 144, 8000, 1],
  ["low.mp3", mp3({ version: 2, id3: 2, tag: true }), "audio/mpeg", "mp3", 72, 16000, 1],
  ["音 樂.ogg", ogg(), "audio/ogg", "vorbis", 1000, 44100, 2],
  ["opus.ogg", ogg({ opus: true }), "audio/ogg", "opus", 1000, 44100, 2],
  ["unknown-rate.ogg", ogg({ opus: true, rate: 0 }), "audio/ogg", "opus", 1000, 48000, 2]
];

function verifyClip(store, clip, fixture) {
  const [name, bytes, mime, codec, durationMs, sampleRate, channels] = fixture;
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  const { filename } = clip;
  const version = hash.slice(0, 12);
  const filePath = fs.realpathSync.native(path.join(store.clipsDir, filename));
  assert.ok(Object.isFrozen(clip));
  assert.deepEqual(clip, {
    id: "clip_" + crypto.createHash("sha256").update("recorded-clip-v1:" + filename).digest("hex").slice(0, 16),
    filename, label: path.parse(name).name, mime, ext: path.extname(name), sizeBytes: bytes.length,
    durationMs, durationSec: durationMs / 1000, sampleRate, channels, codec, etag: '"' + hash + '"', version,
    url: "/api/recorded-clips/files/" + encodeURIComponent(filename) + "?v=" + version,
    mtimeMs: Number(fs.statSync(filePath, { bigint: true }).mtimeMs)
  });
  assert.deepEqual(store.getClip(clip.id), clip);
  assert.deepEqual(store.resolveFileForServing(filename), {
    ok: true, status: 200, filePath, mime, sizeBytes: bytes.length, etag: clip.etag, clip
  });
  assert.deepEqual(fs.readFileSync(filePath), bytes);
}

test("pre-dropped clips sort by filename and expose verified metadata only", t => {
  const store = setup(t);
  fs.mkdirSync(store.clipsDir);
  for (const [name, bytes] of [...formats, [".gitkeep", ""], [".hidden.wav", wav()], ["old.tmp", wav()]]) {
    fs.writeFileSync(path.join(store.clipsDir, name), bytes);
  }
  const clips = store.list();
  assert.deepEqual(clips.map(c => c.filename), formats.map(f => f[0]).sort());
  for (const fixture of formats) verifyClip(store, clips.find(c => c.filename === fixture[0]), fixture);
  assert.equal(store.resolveFileForServing("RAW.mp3").code, "NOT_FOUND");
  assert.equal(store.resolveFileForServing("UNKNOW~1.ogg").code, "NOT_FOUND");
});

test("buffer and chunked stream uploads round trip every format, including Unicode labels", async t => {
  const store = setup(t);
  for (const fixture of formats) {
    const [name, bytes] = fixture;
    for (const source of [bytes, Readable.from([bytes.subarray(0, 3), bytes.subarray(3)])]) {
      const clip = await upload(store, source, name);
      assert.match(clip.filename, /^[a-z0-9-]{1,40}-[a-f0-9]{12}\.(wav|mp3|ogg)$/);
      if (name.startsWith("音")) assert.match(clip.filename, /^clip-/);
      verifyClip(store, clip, fixture);
      assert.deepEqual(await store.deleteClip(clip.id), { ok: true, id: clip.id, filename: clip.filename, clip });
      assert.deepEqual(entries(store), []);
    }
  }
});

test("labels, ASCII slugs, versioned local URLs and label fallback after reopening", async t => {
  assert.equal(sanitizeDisplayLabel("\u200b\0\u2066"), "Recorded Clip");
  assert.equal(sanitizeDisplayLabel("🎵".repeat(90)), "🎵".repeat(80));
  assert.match(makeServerClipFilename(" COM1 ", ".wav"), /^clip-[a-f0-9]{12}\.wav$/);
  assert.match(makeServerClipFilename("A".repeat(100), ".wav"), /^a{40}-[a-f0-9]{12}\.wav$/);
  assert.equal(buildClipUrl("a b.wav"), "/api/recorded-clips/files/a%20b.wav");
  assert.equal(buildClipUrl("a.wav", "1/2", "clips///"), "/clips/a.wav?v=1%2F2");
  assert.equal(buildClipUrl("a.wav", null, "//example.com"), "/example.com/a.wav");
  assert.throws(() => buildClipUrl("a.wav", "", "/\\example.com"), TypeError);
  const store = setup(t, { urlPrefix: "/custom/" });
  const clip = await upload(store, new Uint8Array(wav()), "My Show.wav", { label: "  早\u202e安  \u200b  🎵\0 " });
  assert.equal(clip.label, "早安 🎵");
  assert.match(clip.url, /^\/custom\/my-show-/);
  const reopened = createRecordedClipsStore({ dataDir: store.dataDir });
  assert.equal(reopened.getClip(clip.id).label, "my-show");
});

function invalidAudio(bytes, ext) {
  const result = validateClipAudio(bytes, ext);
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(result.code, "INVALID_AUDIO");
}

test("WAV validates full RIFF structure, padding, alignment, codecs and extensible GUID", () => {
  for (const extended of [false, true]) {
    for (const bits of [8, 16, 24, 32]) {
      assert.equal(validateClipAudio(wav({ bits, extended, channels: 2, rate: 96000 }), ".WAV").codec, "pcm");
    }
    assert.equal(validateClipAudio(wav({ tag: 3, bits: 32, extended }), ".wav").codec, "float");
  }
  const good = wav();
  const fmt = good.subarray(12, 36);
  const data = good.subarray(36);
  const junk = chunk("JUNK", Buffer.alloc(3));
  assert.ok(validateClipAudio(riff(junk, fmt, data), ".wav").ok);
  for (const bad of [
    wav({ frames: 0 }), wav({ frames: 1 }), wav({ tag: 3 }), wav({ tag: 2 }),
    change(wav({ extended: true }), 59, 0), change(wav({ extended: true }), 36, 0),
    change(good, 28, 1), change(good, 32, 3), change(good, 34, 12),
    riff(data, fmt), riff(fmt, fmt, data), riff(fmt, data, data), riff(junk, data),
    riff(fmt, junk), riff(fmt, chunk("data", Buffer.alloc(3))), riff(fmt, data, junk.subarray(0, -1)),
    riff(fmt, data, Buffer.alloc(1)), riff(fmt, data, ...Array(4095).fill(junk))
  ]) invalidAudio(bad, ".wav");
});

test("MP3 rejects invalid ID3 tags, frame fields, discontinuities and truncation", () => {
  const raw = mp3();
  const tagged = mp3({ id3: 4, footer: true });
  for (const bad of [
    mp3({ frames: 1 }), raw.subarray(1), raw.subarray(0, -1),
    change(raw, 1, 0xeb), change(raw, 1, 0xfd), change(raw, 2, 0), change(raw, 2, 0xf0),
    change(raw, 2, 0x9c), change(raw, 420, 0xc0), change(raw, 419, 0x94),
    change(tagged, 3, 5), change(tagged, 4, 255), change(tagged, 5, 1), change(tagged, 6, 128),
    change(tagged, 138, 0), change(tagged, 147, 1), tagged.subarray(0, 148),
    mp3({ id3: 3, footer: true }), mp3({ frames: 0, tag: true })
  ]) invalidAudio(bad, ".mp3");
});

test("Ogg checks lacing, continuation, serial, sequence, BOS, EOS, monotonic granules and codec headers", () => {
  const head = identification(false, 8000, 1);
  const first = page(0, 2, 0, [head]);
  const tags = Buffer.from("\x03vorbis");
  const middle = page(1, 0, 0, [tags]);
  const last = page(2, 4, 8000, [Buffer.alloc(1)]);
  const join = (a = first, b = middle, c = last) => Buffer.concat([a, b, c]);
  const large = page(1, 0, -1, [Buffer.concat([tags, Buffer.alloc(248)])]);
  // A packet ending on a 255-byte segment needs its terminating lace on the next page.
  const split = Buffer.concat([change(large.subarray(0, 28), 26, 1), large.subarray(29)]);
  const continuation = page(2, 5, 8000, [Buffer.alloc(0), Buffer.alloc(1)]);
  assert.equal(validateClipAudio(join(first, split, continuation), ".ogg").durationMs, 1000);
  for (const bad of [
    change(join(), 4, 1), change(join(), 5, 10), change(join(), 5, 0), change(join(), 18, 1),
    change(join(), 26, 255), change(join(), 27, 254), join().subarray(0, -1),
    join(first, change(middle, 5, 2)), join(first, change(middle, 5, 4)),
    join(first, change(middle, 14, 124)), join(first, change(middle, 18, 2)),
    join(first, middle, change(last, 5, 0)), join(first, middle, continuation), join(first, split),
    join(first, page(1, 0, -2, [tags])), join(first, page(1, 0, 8001, [tags])),
    join(first, page(1, 0, 0, [Buffer.from("OpusTags")])), join(first, middle, Buffer.alloc(0)),
    change(join(), 35, 1), change(join(), 56, 0x55), change(join(), 56, 0x68), change(join(), 57, 0),
    change(ogg({ opus: true }), 36, 0), change(ogg({ opus: true }), 36, 16),
    change(ogg({ opus: true }), 46, 1), change(ogg({ opus: true }), 75, 0),
    ogg({ granule: 0 }), ogg({ opus: true, granule: 312 }), ogg({ opus: true, granule: 311 })
  ]) invalidAudio(bad, ".ogg");
});

test("invalid audio, format mismatches and polyglots fail upload and disk inspection", async t => {
  const store = setup(t);
  const theora = ogg();
  theora.write("\x80theora", 28, "latin1");
  const cases = [
    [wav(), ".mp3"], [mp3(), ".wav"], [ogg(), ".mp3"], [theora, ".ogg"],
    [Buffer.from("89504e470d0a1a0a", "hex"), ".wav"], [Buffer.from("text"), ".wav"]
  ];
  for (const opts of [{ channels: 0 }, { channels: 3 }, { rate: 4000 }, { rate: 192000 }]) {
    cases.push([wav(opts), ".wav"], [ogg(opts), ".ogg"], [ogg({ opus: true, ...opts }), ".ogg"]);
  }
  for (const [name, bytes] of formats) cases.push([Buffer.concat([bytes, Buffer.from("tail")]), path.extname(name)]);
  for (const [i, [bytes, ext]] of cases.entries()) {
    const name = "bad" + i + ext;
    await rejects(upload(store, bytes, name), "INVALID_AUDIO");
    fs.writeFileSync(path.join(store.clipsDir, name), bytes);
    assert.equal(store.resolveFileForServing(name).code, "INVALID_FILE");
  }
  invalidAudio(new Uint8Array(2), ".wav");
  assert.equal(validateClipAudio(wav(), ".aac").code, "UNSUPPORTED_FORMAT");
  await rejects(upload(store, wav(), "voice.aac"), "UNSUPPORTED_FORMAT");
  for (const source of [Buffer.alloc(0), Readable.from([])]) await rejects(upload(store, source), "EMPTY_UPLOAD");
  assert.deepEqual(store.list(), []);
  assert.equal(entries(store).length, cases.length);
});

test("120 second ceiling includes exact boundary and rejects huge granules without overflow", async t => {
  const store = setup(t);
  const huge = 0x7fffffffffffffffn;
  assert.equal(validateClipAudio(ogg({ granule: 120 * 44100 }), ".ogg").durationMs, 120000);
  assert.equal(validateClipAudio(ogg({ granule: huge }), ".ogg").details.durationMs,
    String((huge * 1000n + 22050n) / 44100n));
  const cases = [
    ["long.wav", wav({ bits: 8, frames: 8000 * 121 })],
    ["long.mp3", mp3({ version: 2.5, frames: 1681 })],
    ["long.ogg", ogg({ granule: 121 * 44100 })],
    ["opus.ogg", ogg({ opus: true, granule: 121 * 48000 + 312 })],
    ["huge.ogg", ogg({ granule: huge })], ["huge-opus.ogg", ogg({ opus: true, granule: huge })]
  ];
  for (const [name, bytes] of cases) {
    assert.ok(bytes.length < DEFAULT_MAX_FILE_BYTES);
    await rejects(upload(store, bytes, name), "DURATION_EXCEEDED");
    fs.writeFileSync(path.join(store.clipsDir, name), bytes);
    assert.equal(store.resolveFileForServing(name).code, "INVALID_FILE");
  }
  assert.deepEqual(store.list(), []);
  assert.equal(entries(store).length, cases.length);
  const short = setup(t, { maxDurationSec: 0.099 });
  await assert.rejects(upload(short, wav()), { code: "DURATION_EXCEEDED", details: { durationMs: 100, maxDurationMs: 99 } });
});

test("uppercase extensions normalize on upload and preserve exact disk names for serving", async t => {
  const store = setup(t);
  fs.mkdirSync(store.clipsDir);
  for (const [filename, bytes, ext, pattern] of [
    ["INTRO.WAV", wav(), ".wav", /^intro-[a-f0-9]{12}\.wav$/],
    ["SPEECH.MP3", mp3(), ".mp3", /^speech-[a-f0-9]{12}\.mp3$/],
    ["CLIP.OGG", ogg(), ".ogg", /^clip-[a-f0-9]{12}\.ogg$/]
  ]) {
    assert.deepEqual(validateSafeClipFilename(filename), { ok: true, filename, ext });
    fs.writeFileSync(path.join(store.clipsDir, filename), bytes);
    const scanned = store.list().find(clip => clip.filename === filename);
    assert.equal(scanned.ext, ext);
    const served = store.resolveFileForServing(filename);
    assert.equal(served.status, 200);
    assert.deepEqual(served.clip, scanned);
    const mismatch = store.resolveFileForServing(filename.toLowerCase());
    assert.equal(mismatch.status, 404);
    assert.equal(mismatch.code, "NOT_FOUND");
    const saved = await upload(store, bytes, filename);
    assert.equal(saved.ext, ext);
    assert.match(saved.filename, pattern);
  }
});

test("rejects traversal, illegal characters, reserved devices and unsupported extensions before disk access", async t => {
  const store = setup(t);
  const names = [
    undefined, null, 123, "", " ", " .wav", ".wav", ".hidden.wav", "x.wav ", "x.wav.", "x.tmp",
    "../a.wav", "..\\a.wav", "a/b.wav", "a\\b.wav", "a..b.wav", "\0.wav", "clip.wav:hidden",
    "foo:bar.mp3", "CON.wav", "PRN.mp3", "AUX.ogg", "NUL.wav", "CON .wav", " con.extra.wav",
    "x".repeat(197) + ".wav", "x.mp4", "x", "\ud800.wav",
    ...Array.from('<>"|?*\x01\x7f', c => "a" + c + ".wav")
  ];
  for (let i = 1; i <= 9; i++) names.push("COM" + i + ".wav", "lpt" + i + ".ogg");
  for (const name of names) {
    const checked = validateSafeClipFilename(name);
    assert.equal(checked.ok, false, String(name));
    assert.deepEqual(validateUploadOriginalName(name), checked);
    assert.deepEqual(store.resolveFileForServing(name), { ...checked, status: 400 });
    await rejects(store.saveUpload({ originalName: name, streamOrBuffer: wav() }), checked.code);
  }
  assert.equal(fs.existsSync(store.clipsDir), false);
});

test("hardlinks, fake audio directories, empty and oversized files stay inaccessible", t => {
  const store = setup(t, { maxFileBytes: wav().length });
  const outside = path.join(store.dataDir, "original.wav");
  fs.writeFileSync(outside, wav());
  fs.mkdirSync(store.clipsDir);
  fs.linkSync(outside, path.join(store.clipsDir, "link.wav"));
  fs.mkdirSync(path.join(store.clipsDir, "folder.wav"));
  fs.writeFileSync(path.join(store.clipsDir, "empty.wav"), "");
  fs.writeFileSync(path.join(store.clipsDir, "big.wav"), wav({ frames: 801 }));
  for (const name of entries(store)) {
    const result = store.resolveFileForServing(name);
    assert.equal(result.status, 404);
    assert.equal(result.code, "INVALID_FILE");
  }
  assert.deepEqual(store.list(), []);
});

test("file symlinks are excluded even when they point at valid audio", t => {
  const store = setup(t);
  fs.mkdirSync(store.clipsDir);
  const outside = path.join(store.dataDir, "other.wav");
  fs.writeFileSync(outside, wav());
  try {
    fs.symlinkSync(outside, path.join(store.clipsDir, "link.wav"), "file");
  } catch (err) {
    if (process.platform === "win32" && err.code === "EPERM") return t.skip("Windows file symlink privilege unavailable");
    throw err;
  }
  assert.deepEqual(store.list(), []);
  assert.equal(store.resolveFileForServing("link.wav").code, "INVALID_FILE");
});

test("a symlink reported after directory enumeration is rejected before following its target", async t => {
  const store = setup(t);
  const clip = await upload(store, wav());
  const lstat = fs.lstatSync;
  const realpath = fs.realpathSync.native;
  const followed = [];
  t.mock.method(fs, "lstatSync", (target, options) => {
    const stat = lstat(target, options);
    if (path.basename(target) === clip.filename) stat.isSymbolicLink = () => true;
    return stat;
  });
  t.mock.method(fs.realpathSync, "native", target => {
    if (path.basename(target) === clip.filename) followed.push(target);
    return realpath(target);
  });
  assert.deepEqual(store.list(), []);
  assert.equal(store.resolveFileForServing(clip.filename).code, "INVALID_FILE");
  assert.deepEqual(followed, []);
});

test("junction or symlink at the clips root cannot redirect reads or mutations", async t => {
  const store = setup(t);
  const other = tempDir(t);
  fs.writeFileSync(path.join(other, "a.wav"), wav());
  fs.symlinkSync(other, store.clipsDir, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(store.list(), []);
  assert.equal(store.resolveFileForServing("a.wav").code, "NOT_FOUND");
  await rejects(upload(store, wav()), "INVALID_STORE_DIR", 500);
  await rejects(store.deleteClip(clipIdForFilename("a.wav")), "NOT_FOUND", 404);
  assert.deepEqual(fs.readdirSync(other), ["a.wav"]);
  assert.ok(fs.lstatSync(store.clipsDir).isSymbolicLink());
});

test("in-place edits change the version, and corrupt replacements become invisible", async t => {
  const store = setup(t);
  const clip = await upload(store, wav());
  const file = path.join(store.clipsDir, clip.filename);
  fs.writeFileSync(file, change(wav(), 50, 1));
  const edited = store.getClip(clip.id);
  assert.notEqual(edited.etag, clip.etag);
  assert.notEqual(edited.url, clip.url);
  fs.writeFileSync(file, change(wav(), 0, 0));
  assert.equal(store.getClip(clip.id), null);
  assert.equal(store.resolveFileForServing(clip.filename).code, "INVALID_FILE");
});

test("inspection rejects mismatched descriptor identity and reads at most one byte past the initial size", async t => {
  const store = setup(t);
  const clip = await upload(store, wav());
  const { filename, sizeBytes } = clip;
  const fstat = fs.fstatSync;
  const mismatch = t.mock.method(fs, "fstatSync", (fd, options) => {
    const stat = fstat(fd, options);
    stat.ino += 1n;
    return stat;
  });
  assert.equal(store.resolveFileForServing(filename).code, "INVALID_FILE");
  mismatch.mock.restore();

  const read = fs.readSync;
  let requested = 0;
  const growth = t.mock.method(fs, "readSync", (fd, bytes, offset, length, position) => {
    requested = Math.max(requested, position + length);
    if (position === sizeBytes) {
      bytes[offset] = 1;
      return 1;
    }
    return read(fd, bytes, offset, Math.min(length, 100), position);
  });
  assert.equal(store.resolveFileForServing(filename).code, "INVALID_FILE");
  assert.equal(requested, sizeBytes + 1);
  growth.mock.restore();
  assert.deepEqual(store.getClip(clip.id), clip);
});

function failOnce(t, method, code) {
  const mock = t.mock.method(fs, method);
  mock.mock.mockImplementationOnce(() => { throw Object.assign(new Error("simulated failure"), { code }); });
  return mock.mock;
}

test("temporary file ownership and cleanup survive I/O failures, including initial descriptor inspection", async t => {
  const store = setup(t);
  for (const method of ["fstatSync", "writeSync", "readSync", "renameSync"]) {
    const fault = failOnce(t, method, "EIO");
    await rejects(upload(store, wav()), "WRITE_FAILED", 500);
    fault.restore();
    assert.deepEqual(entries(store), []);
  }
  const uuid = "00000000-0000-0000-0000-000000000000";
  t.mock.method(crypto, "randomUUID", () => uuid);
  const existing = path.join(store.clipsDir, ".upload-" + process.pid + "-" + uuid + ".tmp");
  fs.writeFileSync(existing, "owned by another upload");
  await rejects(upload(store, wav()), "WRITE_FAILED", 500);
  assert.equal(fs.readFileSync(existing, "utf8"), "owned by another upload");
});

test("transient Windows locks retry publish, failed upload cleanup and deletion", async t => {
  const store = setup(t);
  const rename = failOnce(t, "renameSync", "EPERM");
  const clip = await upload(store, wav());
  assert.equal(rename.callCount(), 2);
  const cleanup = failOnce(t, "unlinkSync", "EBUSY");
  await rejects(upload(store, Buffer.from("invalid")), "INVALID_AUDIO");
  assert.equal(cleanup.callCount(), 2);
  assert.deepEqual(entries(store), [clip.filename]);
  cleanup.restore();
  const deletion = failOnce(t, "unlinkSync", "EACCES");
  await store.deleteClip(clip.id);
  assert.equal(deletion.callCount(), 2);
  assert.deepEqual(entries(store), []);
});

test("bounds actual streamed bytes at 20 MiB and stops the source early", async t => {
  const store = setup(t);
  const chunk = Buffer.alloc(1024 * 1024);
  let sent = 0;
  const stream = new Readable({
    read() { this.push(++sent <= 50 ? chunk : null); }
  });
  await rejects(upload(store, stream), "FILE_TOO_LARGE", 413);
  assert.ok(sent >= 21 && sent < 50);
  assert.ok(stream.destroyed);
  assert.deepEqual(entries(store), []);
});

test("per-call limits can only tighten store limits and invalid inputs are rejected", async t => {
  const bytes = wav();
  const store = setup(t, { maxFileBytes: bytes.length });
  assert.equal(validateClipAudio(bytes, ".wav", { maxFileBytes: 5 }).status, 413);
  for (const maxBytes of [0, -1, NaN, "12", Infinity]) {
    await rejects(upload(store, bytes, "a.wav", { maxBytes }), "INVALID_INPUT");
  }
  for (const bad of [null, "string", {}, Readable.from([{}])]) await rejects(upload(store, bad), "INVALID_INPUT");
  await rejects(upload(store, Readable.from([bytes]), "a.wav", { maxBytes: bytes.length - 1 }), "FILE_TOO_LARGE", 413);
  await rejects(upload(store, wav({ frames: 801 }), "a.wav", { maxBytes: 1e7 }), "FILE_TOO_LARGE", 413);
  assert.deepEqual(entries(store), []);
  assert.equal((await upload(store, bytes, "a.wav", { maxBytes: bytes.length })).sizeBytes, bytes.length);
});

test("stream errors, aborts and premature close remove partial files", async t => {
  const store = setup(t);
  for (const event of ["error", "aborted", "close"]) {
    const stream = new PassThrough();
    const result = upload(store, stream);
    stream.write(wav());
    await new Promise(resolve => setImmediate(resolve));
    assert.match(entries(store)[0], /^\.upload-.*\.tmp$/);
    assert.deepEqual(store.list(), []);
    if (event === "close") stream.destroy();
    else stream.emit(event, new Error("interrupted"));
    if (event === "error") await rejects(result, "UPLOAD_STREAM_ERROR");
    else await rejects(result, "UPLOAD_ABORTED", 499);
    assert.deepEqual(entries(store), []);
  }
});

test("queued streams pause immediately and early failures never poison later uploads", async t => {
  const store = setup(t);
  const hold = new PassThrough();
  const first = upload(store, hold);
  const error = new PassThrough();
  const aborted = new PassThrough();
  error.resume();
  const second = upload(store, error);
  const third = upload(store, aborted);
  const silentClose = new PassThrough({ emitClose: false });
  const closed = upload(store, silentClose);
  silentClose.destroy();
  assert.ok(error.isPaused());
  error.emit("error", new Error("early"));
  aborted.emit("aborted");
  const fourth = upload(store, Readable.from([wav()]));
  hold.end("bad");
  await rejects(first, "INVALID_AUDIO");
  await rejects(second, "UPLOAD_STREAM_ERROR");
  await rejects(third, "UPLOAD_ABORTED", 499);
  await rejects(closed, "UPLOAD_ABORTED", 499);
  const saved = await fourth;
  assert.deepEqual(entries(store), [saved.filename]);
});

test("quota scan tolerates a file disappearing between enumeration and lstat", async t => {
  const bytes = wav();
  const store = setup(t, { maxTotalBytes: bytes.length });
  fs.mkdirSync(store.clipsDir);
  fs.writeFileSync(path.join(store.clipsDir, "vanishing.wav"), bytes);
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (target, options) => {
    if (path.basename(target) === "vanishing.wav") fs.unlinkSync(target);
    return lstat(target, options);
  });
  const saved = await upload(store, bytes);
  assert.deepEqual(entries(store), [saved.filename]);
});

test("quota counts unrecognized regular files but excludes .gitkeep and temp files", async t => {
  const store = setup(t, { maxTotalBytes: wav().length + 3 });
  fs.mkdirSync(store.clipsDir);
  for (const name of ["other", "old.tmp", ".gitkeep"]) fs.writeFileSync(path.join(store.clipsDir, name), "abc");
  await rejects(upload(store, Readable.from([wav(), Buffer.from("x")])), "TOTAL_QUOTA_EXCEEDED", 413);
  const clip = await upload(store, wav());
  await rejects(upload(store, wav()), "TOTAL_QUOTA_EXCEEDED", 413);
  assert.deepEqual(entries(store), [".gitkeep", "old.tmp", "other", clip.filename].sort());
});

test("parallel streams cannot oversubscribe quota", async t => {
  const bytes = wav();
  const store = setup(t, { maxTotalBytes: 3 * bytes.length });
  const results = await Promise.allSettled(Array.from({ length: 10 }, () =>
    upload(store, Readable.from([bytes.subarray(0, 40), bytes.subarray(40)]))));
  assert.deepEqual(results.map(result => result.status),
    [...Array(3).fill("fulfilled"), ...Array(7).fill("rejected")]);
  for (const { reason } of results.slice(3)) {
    assert.equal(reason.status, 413);
    assert.equal(reason.code, "TOTAL_QUOTA_EXCEEDED");
  }
  assert.equal(store.list().reduce((sum, c) => sum + c.sizeBytes, 0), store.limits.maxTotalBytes);
  assert.equal(entries(store).length, 3);
});

test("uploads and deletes share FIFO ordering even across an async protection check", async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const store = setup(t, {
    maxTotalBytes: wav().length,
    isProtected() {
      entered.resolve();
      return release.promise;
    }
  });
  const first = await upload(store, wav());
  const deletion = store.deleteClip(first.id);
  const next = upload(store, Readable.from([wav()]));
  await entered.promise;
  assert.deepEqual(entries(store), [first.filename]);
  release.resolve(false);
  await deletion;
  const second = await next;
  assert.deepEqual(entries(store), [second.filename]);
  const bad = upload(store, wav());
  const remove = store.deleteClip(second.id);
  await rejects(bad, "TOTAL_QUOTA_EXCEEDED", 413);
  await remove;
  assert.deepEqual(entries(store), []);
});

test("sync and async protection refuse deletion until released, with stable ID errors", async t => {
  for (const asyncCheck of [false, true]) {
    let protectedId;
    const check = clip => clip.id === protectedId;
    const store = setup(t, { isProtected: asyncCheck ? async clip => check(clip) : check });
    const clip = await upload(store, wav());
    protectedId = clip.id;
    await rejects(store.deleteClip(clip.id), "CLIP_PROTECTED", 409);
    assert.deepEqual(store.getClip(clip.id), clip);
    protectedId = null;
    await store.deleteClip(clip.id);
    await rejects(store.deleteClip(clip.id), "NOT_FOUND", 404);
    for (const id of [null, "clip_0123456789ABCDEF", clip.filename, "clip_123", 12]) {
      await rejects(store.deleteClip(id), "INVALID_CLIP_ID");
    }
    assert.deepEqual(entries(store), []);
  }
});

test("replacement during protection check cannot be deleted under a previous decision", async t => {
  const store = setup(t, {
    async isProtected(clip) {
      const target = path.join(store.clipsDir, clip.filename);
      fs.renameSync(target, target + ".old");
      fs.writeFileSync(target, wav());
      return false;
    }
  });
  const clip = await upload(store, wav());
  await rejects(store.deleteClip(clip.id), "NOT_FOUND", 404);
  assert.deepEqual(entries(store), [clip.filename, clip.filename + ".old"]);
});

test("rehearsal mutations are isolated from production even before production exists", async t => {
  const base = tempDir(t);
  const prod = createRecordedClipsStore({ dataDir: path.join(base, "prod") });
  const rehearsal = createRecordedClipsStore({ dataDir: path.join(base, "rehearsal") });
  const practice = await upload(rehearsal, wav());
  assert.equal(prod.getClip(practice.id), null);
  assert.equal(prod.resolveFileForServing(practice.filename).status, 404);
  assert.equal(fs.existsSync(prod.dataDir), false);
  const live = await upload(prod, mp3(), "live.mp3");
  assert.equal(rehearsal.getClip(live.id), null);
  await rejects(rehearsal.deleteClip(live.id), "NOT_FOUND", 404);
  await rehearsal.deleteClip(practice.id);
  assert.deepEqual(prod.list(), [live]);
  assert.deepEqual(rehearsal.list(), []);
});

test("single byte ranges support suffix, open, clamped, full and unsatisfiable requests", () => {
  assert.deepEqual(parseClipByteRange(null, 9), {
    ok: true, status: 200, partial: false, start: 0, end: 8, length: 9, contentRange: null
  });
  for (const [range, start, end] of [
    ["bytes=1-4", 1, 4], ["bytes=-2", 7, 8], ["bytes=5-", 5, 8],
    ["BYTES=0-90", 0, 8], ["bytes=-50", 0, 8], ["bytes=8-8", 8, 8]
  ]) {
    assert.deepEqual(parseClipByteRange(range, 9), {
      ok: true, status: 206, partial: true, start, end, length: end - start + 1,
      contentRange: "bytes " + start + "-" + end + "/9"
    });
  }
  for (const range of ["bytes=-0", "bytes=-", "bytes=9-", "bytes=5-4", "bytes=1-2,4-5",
    "bytes=0-999999999999999999", "items=0-1", 3]) {
    const result = parseClipByteRange(range, 9);
    assert.equal(result.status, 416);
    assert.equal(result.contentRange, "bytes */9");
  }
  for (const size of [0, NaN, -1, 1.5]) assert.equal(parseClipByteRange("bytes=0-", size).contentRange, "bytes */0");
});

test("response headers enforce nosniff, byte ranges and no caching", () => {
  const base = { "X-Content-Type-Options": "nosniff", "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
  assert.deepEqual(buildClipResponseHeaders(), base);
  assert.deepEqual(buildClipResponseHeaders({ contentLength: -1, etag: "x\r\ny" }), base);
  assert.deepEqual(buildClipResponseHeaders({
    contentType: "audio/mpeg", contentLength: 2, contentRange: "bytes 0-1/99", etag: '"abc"'
  }), { ...base, "Content-Type": "audio/mpeg", "Content-Length": "2", "Content-Range": "bytes 0-1/99", ETag: '"abc"' });
});
