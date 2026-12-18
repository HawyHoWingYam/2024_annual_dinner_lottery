"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Readable } = require("node:stream");

const RECORDED_CLIPS_SUBDIR = "recorded_clips";
const CLIP_MIME_BY_EXT = Object.freeze({
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg"
});
const ALLOWED_CLIP_EXTENSIONS = new Set(Object.keys(CLIP_MIME_BY_EXT));
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const DEFAULT_MAX_DURATION_SEC = 120;
const MIN_SAMPLE_RATE = 8000;
const MAX_SAMPLE_RATE = 96000;
const MIN_CHANNELS = 1;
const MAX_CHANNELS = 2;
const DEFAULT_URL_PREFIX = "/api/recorded-clips/files";

class ClipStoreError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "ClipStoreError";
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function positive(value) {
  return Number.isFinite(value) && value > 0;
}

function isReservedWindowsDeviceName(name) {
  return typeof name === "string" &&
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name.split(".", 1)[0].replace(/ +$/, ""));
}

function validateSafeClipFilename(name) {
  if (typeof name !== "string" || !name.trim() || name.length > 200 || !name.isWellFormed() ||
      /[\x00-\x1f\x7f\\/<>:"|?*]/.test(name) || name.includes("..") || path.basename(name) !== name ||
      name.startsWith(".") || /[. ]$|\.tmp$/i.test(name) ||
      isReservedWindowsDeviceName(name) || isReservedWindowsDeviceName(name.trim())) {
    return { ok: false, code: "INVALID_FILENAME", error: "Unsafe clip filename" };
  }
  const ext = path.extname(name).toLowerCase();
  if (!ALLOWED_CLIP_EXTENSIONS.has(ext)) {
    return { ok: false, code: "UNSUPPORTED_FORMAT", error: "Expected .wav, .mp3 or .ogg" };
  }
  if (!name.slice(0, -ext.length).trim()) {
    return { ok: false, code: "INVALID_FILENAME", error: "Missing clip name" };
  }
  return { ok: true, filename: name, ext };
}

function validateUploadOriginalName(originalName) {
  const checked = validateSafeClipFilename(originalName);
  if (!checked.ok) return checked;
  return { ok: true, stem: originalName.slice(0, -checked.ext.length), ext: checked.ext };
}

function sanitizeDisplayLabel(rawLabel, fallback = "Recorded Clip") {
  const clean = value => Array.from(String(value ?? "")
    .replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim())
    .slice(0, 80).join("").trim();
  return clean(rawLabel) || clean(fallback) || "Recorded Clip";
}

function makeServerClipFilename(stem, ext) {
  let slug = stem.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-/, "")
    .slice(0, 40).replace(/-$/, "");
  if (!slug || isReservedWindowsDeviceName(slug)) slug = "clip";
  const result = slug + "-" + crypto.randomBytes(6).toString("hex") + ext;
  if (!ALLOWED_CLIP_EXTENSIONS.has(ext) || !validateSafeClipFilename(result).ok) {
    throw new ClipStoreError(400, "INVALID_FILENAME", "Invalid generated filename");
  }
  return result;
}

function clipIdForFilename(filename) {
  return "clip_" + crypto.createHash("sha256").update("recorded-clip-v1:" + filename).digest("hex").slice(0, 16);
}

function validId(id) {
  return typeof id === "string" && /^clip_[a-f0-9]{16}$/.test(id);
}

function normalizeUrlPrefix(urlPrefix) {
  const prefix = String(urlPrefix).trim().replace(/^\/+|\/+$/g, "");
  if (/[\\?#\x00-\x1f]/.test(prefix) || prefix.split("/").includes("..")) {
    throw new TypeError("Expected a local URL prefix");
  }
  return prefix ? "/" + prefix : "";
}

function buildClipUrl(filename, version, urlPrefix = DEFAULT_URL_PREFIX) {
  return normalizeUrlPrefix(urlPrefix) + "/" + encodeURIComponent(filename) +
    (version == null ? "" : "?v=" + encodeURIComponent(version));
}

function parseClipByteRange(rangeHeader, totalSize) {
  const validSize = Number.isSafeInteger(totalSize) && totalSize >= 0;
  const invalid = { ok: false, status: 416, contentRange: "bytes */" + (validSize ? totalSize : 0),
    error: "Invalid byte range" };
  if (!validSize) return invalid;
  const last = totalSize - 1;
  if (rangeHeader == null || (typeof rangeHeader === "string" && !rangeHeader.trim())) {
    return { ok: true, partial: false, status: 200, start: 0, end: last, length: totalSize, contentRange: null };
  }
  const match = typeof rangeHeader === "string" && /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || !totalSize) return invalid;
  const [, left, right] = match;
  const first = Number(left);
  const second = Number(right);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(second)) return invalid;
  const start = left ? first : Math.max(0, totalSize - second);
  const end = left && right ? Math.min(second, last) : last;
  if (start > end) return invalid;
  return { ok: true, partial: true, status: 206, start, end, length: end - start + 1,
    contentRange: "bytes " + start + "-" + end + "/" + totalSize };
}

function buildClipResponseHeaders({ contentType, contentLength, contentRange, etag } = {}) {
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store"
  };
  if (Number.isSafeInteger(contentLength) && contentLength >= 0) headers["Content-Length"] = String(contentLength);
  for (const [key, value] of [["Content-Type", contentType], ["Content-Range", contentRange], ["ETag", etag]]) {
    if (typeof value === "string" && value.trim() && !/[\r\n\0]/.test(value)) headers[key] = value;
  }
  return headers;
}

// Audio parsers check each length before reading the corresponding fields.
function check(condition) {
  if (!condition) throw new ClipStoreError(400, "INVALID_AUDIO", "Invalid or incomplete audio");
}

function magic(bytes, offset, text) {
  return bytes.toString("latin1", offset, offset + text.length) === text;
}

function checkParameters(sampleRate, channels) {
  check(sampleRate >= MIN_SAMPLE_RATE && sampleRate <= MAX_SAMPLE_RATE &&
    channels >= MIN_CHANNELS && channels <= MAX_CHANNELS);
}

function wavInfo(bytes) {
  check(bytes.length >= 44 && magic(bytes, 0, "RIFF") && magic(bytes, 8, "WAVE") &&
    bytes.readUInt32LE(4) + 8 === bytes.length);
  let offset = 12, chunks = 0, codec, sampleRate, channels, blockAlign, frames;
  while (offset < bytes.length) {
    check(++chunks <= 4096 && offset + 8 <= bytes.length);
    const id = bytes.toString("latin1", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    offset += 8;
    const next = offset + length + length % 2;
    check(next <= bytes.length);
    if (id === "fmt ") {
      check(!codec && length >= 16);
      let tag = bytes.readUInt16LE(offset);
      channels = bytes.readUInt16LE(offset + 2);
      sampleRate = bytes.readUInt32LE(offset + 4);
      checkParameters(sampleRate, channels);
      blockAlign = bytes.readUInt16LE(offset + 12);
      const bits = bytes.readUInt16LE(offset + 14);
      if (tag === 0xfffe) {
        check(length >= 40 && bytes.readUInt16LE(offset + 16) >= 22 &&
          bytes.readUInt16LE(offset + 16) + 18 <= length);
        // KSDATAFORMAT_SUBTYPE_PCM and IEEE_FLOAT differ only in Data1.
        check(bytes.toString("hex", offset + 28, offset + 40) === "00001000800000aa00389b71");
        tag = bytes.readUInt32LE(offset + 24);
      }
      check((tag === 1 && [8, 16, 24, 32].includes(bits)) || (tag === 3 && bits === 32));
      check(blockAlign === channels * bits / 8 && bytes.readUInt32LE(offset + 8) === sampleRate * blockAlign);
      codec = tag === 1 ? "pcm" : "float";
    } else if (id === "data") {
      check(codec && !frames && length > 0 && length % blockAlign === 0);
      frames = length / blockAlign;
    }
    offset = next;
  }
  check(offset === bytes.length && frames > 0);
  return { codec, sampleRate, channels, durationMs: Math.round(frames * 1000 / sampleRate) };
}

function skipId3(bytes) {
  if (!magic(bytes, 0, "ID3")) return 0;
  const version = bytes[3];
  check(bytes.length > 10 && [2, 3, 4].includes(version) && bytes[4] !== 255);
  check(!(bytes[5] & (version === 2 ? 63 : version === 3 ? 31 : 15)));
  let size = 0;
  for (const n of bytes.subarray(6, 10)) {
    check(n < 128);
    size = size * 128 + n;
  }
  let offset = size + 10;
  if (bytes[5] & 16) {
    check(offset + 10 <= bytes.length && magic(bytes, offset, "3DI") &&
      bytes.subarray(offset + 3, offset + 10).equals(bytes.subarray(3, 10)));
    offset += 10;
  }
  return offset;
}

const MPEG1_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function mp3Info(bytes) {
  let offset = skipId3(bytes);
  let end = bytes.length;
  if (end - offset >= 128 && magic(bytes, end - 128, "TAG")) end -= 128;
  let sampleRate, channels, count = 0, samples = 0;
  while (offset < end) {
    check(++count <= 200000 && offset + 4 <= end);
    const header = bytes.readUInt32BE(offset);
    const version = (header >>> 19) & 3;
    const v1 = version === 3;
    check((header >>> 21) === 0x7ff && version !== 1 && ((header >>> 17) & 3) === 1);
    const kbps = (v1 ? MPEG1_KBPS : MPEG2_KBPS)[(header >>> 12) & 15];
    const rate = [44100, 48000, 32000][(header >>> 10) & 3] / (v1 ? 1 : version === 2 ? 2 : 4);
    const frameChannels = ((header >>> 6) & 3) === 3 ? 1 : 2;
    checkParameters(rate, frameChannels);
    check(kbps && (count === 1 || (rate === sampleRate && channels === frameChannels)));
    sampleRate = rate;
    channels = frameChannels;
    const length = Math.floor((v1 ? 144000 : 72000) * kbps / rate) + ((header >>> 9) & 1);
    check(length >= 4 && offset + length <= end);
    samples += v1 ? 1152 : 576;
    offset += length;
  }
  check(count >= 2 && offset === end);
  return { codec: "mp3", sampleRate, channels, durationMs: Math.round(samples * 1000 / sampleRate) };
}

function oggIdentification(packet, length) {
  if (length === 30 && magic(packet, 0, "\x01vorbis")) {
    const channels = packet[11];
    const sampleRate = packet.readUInt32LE(12);
    const small = packet[28] & 15;
    const large = packet[28] >> 4;
    checkParameters(sampleRate, channels);
    check(packet.readUInt32LE(7) === 0 && small >= 6 && small <= large && large <= 13 && (packet[29] & 1));
    return { codec: "vorbis", sampleRate, channels, granuleRate: sampleRate, preSkip: 0, comment: "\x03vorbis" };
  }
  check(length >= 19 && magic(packet, 0, "OpusHead") && packet[8] >= 1 && packet[8] < 16);
  const channels = packet[9];
  const preSkip = packet.readUInt16LE(10);
  const sampleRate = packet.readUInt32LE(12) || 48000;
  checkParameters(sampleRate, channels);
  check(packet[18] === 0 ? length === 19 : length >= 21 + channels);
  return { codec: "opus", sampleRate, channels, granuleRate: 48000, preSkip, comment: "OpusTags" };
}

function durationExceeded(durationMs, maxDurationMs) {
  throw new ClipStoreError(400, "DURATION_EXCEEDED", "Clip exceeds duration limit", { durationMs, maxDurationMs });
}

function oggInfo(bytes, maxDurationMs) {
  let offset = 0, page = 0, serial, eos = false, maxGranule = -1n;
  // Count entire packets, retaining only the prefix needed to interpret the first two.
  const prefix = Buffer.alloc(30);
  let packets = 0, length = 0, info;
  while (offset < bytes.length) {
    check(!eos && page < 65536 && offset + 27 <= bytes.length &&
      magic(bytes, offset, "OggS") && bytes[offset + 4] === 0);
    const flags = bytes[offset + 5];
    check(!(flags & ~7) && Boolean(flags & 2) === (page === 0) && Boolean(flags & 1) === (length > 0));
    eos = Boolean(flags & 4);
    const granule = bytes.readBigInt64LE(offset + 6);
    check(granule === -1n || (granule >= 0n && granule >= maxGranule));
    if (granule !== -1n) maxGranule = granule;
    const stream = bytes.readUInt32LE(offset + 14);
    if (!page) serial = stream;
    check(serial === stream && bytes.readUInt32LE(offset + 18) === page);
    page++;

    const segments = bytes[offset + 26];
    const table = offset + 27;
    offset = table + segments;
    check(offset <= bytes.length);
    for (let i = 0; i < segments; i++) {
      const size = bytes[table + i];
      check(offset + size <= bytes.length);
      if (packets < 2 && length < prefix.length) {
        bytes.copy(prefix, length, offset, offset + Math.min(size, prefix.length - length));
      }
      length += size;
      offset += size;
      if (size < 255) {
        if (!packets) info = oggIdentification(prefix, length);
        if (packets === 1) check(length >= info.comment.length && magic(prefix, 0, info.comment));
        packets++;
        length = 0;
      }
    }
  }
  check(eos && !length && packets >= 2 && maxGranule > 0n);
  const { codec, sampleRate, channels, granuleRate, preSkip } = info;
  const samples = maxGranule - BigInt(preSkip);
  check(samples > 0n);
  const rate = BigInt(granuleRate);
  if (Number.isFinite(maxDurationMs) && samples * 1000n > BigInt(maxDurationMs) * rate) {
    const ms = (samples * 1000n + rate / 2n) / rate;
    durationExceeded(ms > BigInt(Number.MAX_SAFE_INTEGER) ? String(ms) : Number(ms), maxDurationMs);
  }
  return { codec, sampleRate, channels, durationMs: Math.round(Number(samples) * 1000 / granuleRate) };
}

function validateClipAudio(buffer, ext, {
  maxFileBytes = DEFAULT_MAX_FILE_BYTES, maxDurationSec = DEFAULT_MAX_DURATION_SEC
} = {}) {
  try {
    check(Buffer.isBuffer(buffer));
    if (!buffer.length) throw new ClipStoreError(400, "EMPTY_UPLOAD", "Empty upload");
    if (!positive(maxFileBytes) || !positive(maxDurationSec)) {
      throw new ClipStoreError(400, "INVALID_INPUT", "Invalid clip limits");
    }
    if (buffer.length > maxFileBytes) throw new ClipStoreError(413, "FILE_TOO_LARGE", "Clip exceeds byte limit");
    ext = typeof ext === "string" ? ext.toLowerCase() : "";
    if (!ALLOWED_CLIP_EXTENSIONS.has(ext)) {
      throw new ClipStoreError(400, "UNSUPPORTED_FORMAT", "Unsupported clip format");
    }
    const maxDurationMs = Math.round(maxDurationSec * 1000);
    const info = ext === ".wav" ? wavInfo(buffer) : ext === ".mp3" ? mp3Info(buffer) : oggInfo(buffer, maxDurationMs);
    check(Number.isInteger(info.durationMs) && info.durationMs > 0);
    if (info.durationMs > maxDurationMs) durationExceeded(info.durationMs, maxDurationMs);
    return { ok: true, mime: CLIP_MIME_BY_EXT[ext], ext, ...info, durationSec: info.durationMs / 1000 };
  } catch (err) {
    if (!(err instanceof ClipStoreError)) throw err;
    return { ok: false, code: err.code, status: err.status, error: err.message, details: err.details };
  }
}

const unc = /^[\\/]{2}/;

function samePath(a, b) {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function resolveCanonicalClipsDir(clipsDir) {
  try {
    const stat = fs.lstatSync(clipsDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const real = fs.realpathSync.native(clipsDir);
    const parent = fs.realpathSync.native(path.dirname(clipsDir));
    if (unc.test(real) || unc.test(parent) || !samePath(path.dirname(real), parent) ||
        !samePath(path.basename(real), RECORDED_CLIPS_SUBDIR)) return null;
    return real;
  } catch {
    return null;
  }
}

function ensureClipsDir(clipsDir) {
  try {
    if (!fs.lstatSync(clipsDir, { throwIfNoEntry: false })) fs.mkdirSync(clipsDir, { recursive: true });
    const root = resolveCanonicalClipsDir(clipsDir);
    if (root) return root;
  } catch {
    // Keep local paths out of the upload error.
  }
  throw new ClipStoreError(500, "INVALID_STORE_DIR", "Unavailable clip directory");
}

function sameFile(a, b) {
  return !a.ino || !b.ino || (a.dev === b.dev && a.ino === b.ino);
}

function checkFile(root, filename, expected) {
  const target = path.join(root, filename);
  const stat = fs.lstatSync(target, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n || (expected && !sameFile(stat, expected))) {
    throw new ClipStoreError(404, "INVALID_FILE", "Unsafe or replaced clip");
  }
  const filePath = fs.realpathSync.native(target);
  if (unc.test(filePath) || !samePath(path.dirname(filePath), root) ||
      !samePath(path.relative(root, filePath), filename)) {
    throw new ClipStoreError(404, "INVALID_FILE", "Clip outside store");
  }
  return { stat, filePath };
}

function readVerifiedFile(root, filename, maxBytes, expected) {
  const { stat, filePath } = checkFile(root, filename, expected);
  if (stat.size <= 0n || stat.size > BigInt(Math.floor(maxBytes)) || (expected && expected.size !== stat.size)) {
    throw new ClipStoreError(404, "INVALID_FILE", "Invalid clip size");
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.size !== stat.size || !sameFile(stat, opened)) {
      throw new ClipStoreError(404, "INVALID_FILE", "Clip changed while opening");
    }
    const size = Number(opened.size);
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!read) break;
      offset += read;
    }
    if (offset !== size) throw new ClipStoreError(404, "INVALID_FILE", "Clip changed while reading");
    return { buffer: bytes.subarray(0, size), filePath, stat: opened };
  } finally {
    fs.closeSync(fd);
  }
}

function usedBytes(root) {
  let total = 0;
  for (const name of fs.readdirSync(root)) {
    if (name === ".gitkeep" || name.endsWith(".tmp")) continue;
    const stat = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    if (stat && stat.isFile() && !stat.isSymbolicLink()) total += stat.size;
  }
  return total;
}

async function retryFileOperation(operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      return operation();
    } catch (err) {
      if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(err.code)) throw err;
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

// Install listeners synchronously, even if another upload owns the queue.
// A synchronous write per chunk keeps pending file writes bounded and lets
// an aborted event terminate the upload even when no more data will arrive.
function watchUpload(stream) {
  let failure, rejectRead, onData, onEnd;
  function fail(err) {
    failure ??= err;
    stream.pause();
    rejectRead?.(failure);
  }
  const onError = () => fail(new ClipStoreError(400, "UPLOAD_STREAM_ERROR", "Upload stream failed"));
  const onAbort = () => fail(new ClipStoreError(499, "UPLOAD_ABORTED", "Upload aborted"));
  const onClose = () => { if (!stream.readableEnded) onAbort(); };
  stream.on("error", onError);
  stream.on("aborted", onAbort);
  stream.on("close", onClose);
  stream.pause();
  function checkState() {
    if (stream.errored) onError();
    else if (stream.aborted || stream.destroyed || stream.readableEnded) onAbort();
    if (failure) throw failure;
  }

  return {
    checkState,
    checkFailure() { if (failure) throw failure; },
    read(write) {
      return new Promise((resolve, reject) => {
        if (failure) return reject(failure);
        rejectRead = reject;
        onData = chunk => {
          if (failure) return;
          try {
            write(chunk);
          } catch (err) {
            fail(err);
          }
        };
        onEnd = resolve;
        stream.once("end", onEnd);
        stream.on("data", onData);
        stream.resume();
      });
    },
    dispose() {
      if (onData) stream.off("data", onData);
      if (onEnd) stream.off("end", onEnd);
      stream.off("aborted", onAbort);
      stream.off("close", onClose);
      if (!stream.readableEnded && !stream.destroyed) stream.destroy();
      // destroy() may set closed before emitting its error on the next tick.
      const detach = () => stream.off("error", onError);
      if (stream.destroyed && !stream.closed) stream.once("close", detach);
      else process.nextTick(detach);
    }
  };
}

function quotaExceeded() {
  return new ClipStoreError(413, "TOTAL_QUOTA_EXCEEDED", "Recorded clip quota exceeded");
}

function writeFailed() {
  return new ClipStoreError(500, "WRITE_FAILED", "Could not update recorded clips");
}

function createRecordedClipsStore({
  dataDir,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  maxDurationSec = DEFAULT_MAX_DURATION_SEC,
  isProtected = () => false,
  urlPrefix = DEFAULT_URL_PREFIX
} = {}) {
  if (typeof dataDir !== "string" || !dataDir.trim() || dataDir.includes("\0") || unc.test(dataDir)) {
    throw new TypeError("Expected a local dataDir");
  }
  if (![maxFileBytes, maxTotalBytes, maxDurationSec].every(positive) || typeof isProtected !== "function") {
    throw new TypeError("Expected positive clip limits and an isProtected function");
  }
  const resolvedDataDir = path.resolve(dataDir);
  const clipsDir = path.join(resolvedDataDir, RECORDED_CLIPS_SUBDIR);
  const limits = Object.freeze({ maxFileBytes, maxTotalBytes, maxDurationSec });
  const labelsByFilename = new Map();
  const prefix = normalizeUrlPrefix(urlPrefix);
  let queue = Promise.resolve();

  function enqueueMutation(task) {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  }

  function makeClip(filename, label, buffer, stat, audio) {
    const hash = crypto.createHash("sha256").update(buffer).digest("hex");
    const version = hash.slice(0, 12);
    const { mime, ext, durationMs, durationSec, sampleRate, channels, codec } = audio;
    return Object.freeze({
      id: clipIdForFilename(filename), filename, label, mime, ext, sizeBytes: buffer.length,
      durationMs, durationSec, sampleRate, channels, codec, etag: '"' + hash + '"', version,
      url: buildClipUrl(filename, version, prefix), mtimeMs: Number(stat.mtimeMs)
    });
  }

  function inspectClipFile(root, filename) {
    const invalid = { ok: false, status: 404, code: "INVALID_FILE", error: "Invalid clip file" };
    const checked = validateSafeClipFilename(filename);
    if (!checked.ok) return invalid;
    try {
      const { buffer, filePath, stat } = readVerifiedFile(root, filename, maxFileBytes);
      const audio = validateClipAudio(buffer, checked.ext, limits);
      if (!audio.ok) return invalid;
      const stem = filename.slice(0, -checked.ext.length).replace(/-[a-f0-9]{12}$/, "");
      const label = labelsByFilename.get(filename) ?? sanitizeDisplayLabel(stem);
      const clip = makeClip(filename, label, buffer, stat, audio);
      return { ok: true, status: 200, filePath, mime: clip.mime, sizeBytes: clip.sizeBytes, etag: clip.etag, clip };
    } catch {
      return invalid;
    }
  }

  function list() {
    const root = resolveCanonicalClipsDir(clipsDir);
    if (!root) return [];
    const clips = [];
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
        const result = inspectClipFile(root, entry.name);
        if (result.ok) clips.push(result.clip);
      }
    } catch {
      return [];
    }
    return clips.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
  }

  function getClip(id) {
    if (!validId(id)) return null;
    return list().find(clip => clip.id === id) ?? null;
  }

  function resolveFileForServing(filename) {
    const checked = validateSafeClipFilename(filename);
    if (!checked.ok) return { ...checked, status: 400 };
    const root = resolveCanonicalClipsDir(clipsDir);
    try {
      if (root && fs.readdirSync(root).includes(filename)) return inspectClipFile(root, filename);
    } catch {
      // Treat inaccessible directories as missing.
    }
    return { ok: false, status: 404, code: "NOT_FOUND", error: "Clip not found" };
  }

  async function publish(name, source, watcher, limit, label) {
    watcher?.checkState();
    const root = ensureClipsDir(clipsDir);
    const total = usedBytes(root);
    if (total >= maxTotalBytes) throw quotaExceeded();
    const tmpName = ".upload-" + process.pid + "-" + crypto.randomUUID() + ".tmp";
    const tmpPath = path.join(root, tmpName);
    const filename = makeServerClipFilename(name.stem, name.ext);
    const finalPath = path.join(root, filename);
    let fd, created, published = false, received = 0;
    function write(chunk) {
      if (typeof chunk === "string") chunk = Buffer.from(chunk);
      if (!(chunk instanceof Uint8Array)) throw new ClipStoreError(400, "INVALID_INPUT", "Expected byte chunks");
      received += chunk.byteLength;
      if (received > limit) throw new ClipStoreError(413, "FILE_TOO_LARGE", "Clip exceeds byte limit");
      if (total + received > maxTotalBytes) throw quotaExceeded();
      let offset = 0;
      while (offset < chunk.byteLength) {
        const written = fs.writeSync(fd, chunk, offset, chunk.byteLength - offset);
        if (!written) throw writeFailed();
        offset += written;
      }
    }

    try {
      fd = fs.openSync(tmpPath, "wx", 0o600);
      created = fs.fstatSync(fd, { bigint: true });
      if (watcher) {
        await watcher.read(write);
        watcher.checkFailure();
      } else {
        write(source);
      }
      if (!received) throw new ClipStoreError(400, "EMPTY_UPLOAD", "Empty upload");
      fs.closeSync(fd);
      fd = undefined;
      const expected = { ...created, size: BigInt(received) };
      const { buffer, stat } = readVerifiedFile(root, tmpName, limit, expected);
      const audio = validateClipAudio(buffer, name.ext, { maxFileBytes: limit, maxDurationSec });
      if (!audio.ok) throw new ClipStoreError(audio.status, audio.code, audio.error, audio.details);
      const clip = makeClip(filename, label, buffer, stat, audio);
      await retryFileOperation(() => {
        watcher?.checkFailure();
        if (resolveCanonicalClipsDir(clipsDir) !== root || fs.lstatSync(finalPath, { throwIfNoEntry: false })) {
          throw writeFailed();
        }
        const current = checkFile(root, tmpName, stat).stat;
        if (current.size !== stat.size || current.mtimeNs !== stat.mtimeNs) throw writeFailed();
        fs.renameSync(tmpPath, finalPath);
        published = true;
      });
      labelsByFilename.set(filename, label);
      return clip;
    } finally {
      try {
        if (fd !== undefined) fs.closeSync(fd);
      } finally {
        // An exclusive open establishes ownership even if the first fstat fails.
        if (!published && (created || fd !== undefined)) {
          await retryFileOperation(() => {
            const current = fs.lstatSync(tmpPath, { bigint: true, throwIfNoEntry: false });
            if (!current || (created && !sameFile(created, current))) return;
            try {
              fs.unlinkSync(tmpPath);
            } catch (err) {
              if (err.code !== "ENOENT") throw err;
            }
          });
        }
      }
    }
  }

  async function saveUpload({ originalName, streamOrBuffer, maxBytes, label } = {}) {
    const name = validateUploadOriginalName(originalName);
    if (!name.ok) throw new ClipStoreError(400, name.code, name.error);
    const stream = streamOrBuffer instanceof Readable;
    if ((!stream && !(streamOrBuffer instanceof Uint8Array)) || (maxBytes != null && !positive(maxBytes))) {
      throw new ClipStoreError(400, "INVALID_INPUT", "Invalid clip source or byte limit");
    }
    const limit = Math.min(maxBytes ?? maxFileBytes, maxFileBytes);
    const display = sanitizeDisplayLabel(label, name.stem);
    const watcher = stream ? watchUpload(streamOrBuffer) : null;
    try {
      return await enqueueMutation(() => publish(name, streamOrBuffer, watcher, limit, display));
    } catch (err) {
      if (err instanceof ClipStoreError && err.code !== "INVALID_FILE") throw err;
      throw writeFailed();
    } finally {
      watcher?.dispose();
    }
  }

  async function deleteClip(id) {
    return enqueueMutation(async () => {
      if (!validId(id)) throw new ClipStoreError(400, "INVALID_CLIP_ID", "Invalid clip ID");
      const root = resolveCanonicalClipsDir(clipsDir);
      const clip = root && getClip(id);
      const missing = new ClipStoreError(404, "NOT_FOUND", "Clip not found");
      if (!clip) throw missing;
      const { filename } = clip;
      try {
        const { stat } = checkFile(root, filename);
        if (await isProtected(clip)) throw new ClipStoreError(409, "CLIP_PROTECTED", "Clip is protected");
        await retryFileOperation(() => {
          if (resolveCanonicalClipsDir(clipsDir) !== root) throw missing;
          const current = checkFile(root, filename, stat);
          if (current.stat.size !== stat.size || current.stat.mtimeNs !== stat.mtimeNs) throw missing;
          fs.unlinkSync(current.filePath);
        });
      } catch (err) {
        if (err.code === "ENOENT" || err.code === "INVALID_FILE") throw missing;
        if (err instanceof ClipStoreError) throw err;
        throw writeFailed();
      }
      labelsByFilename.delete(filename);
      return { ok: true, id, filename, clip };
    });
  }

  return { dataDir: resolvedDataDir, clipsDir, limits, list, getClip, resolveFileForServing, saveUpload, deleteClip };
}

module.exports = {
  RECORDED_CLIPS_SUBDIR, CLIP_MIME_BY_EXT,
  // External mutation of the exported set must never extend the validator's allowlist.
  ALLOWED_CLIP_EXTENSIONS: new Set(ALLOWED_CLIP_EXTENSIONS),
  DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_TOTAL_BYTES, DEFAULT_MAX_DURATION_SEC,
  MIN_SAMPLE_RATE, MAX_SAMPLE_RATE, MIN_CHANNELS, MAX_CHANNELS, DEFAULT_URL_PREFIX,
  ClipStoreError, isReservedWindowsDeviceName, validateSafeClipFilename, validateUploadOriginalName,
  sanitizeDisplayLabel, makeServerClipFilename, clipIdForFilename, buildClipUrl,
  parseClipByteRange, buildClipResponseHeaders, validateClipAudio, createRecordedClipsStore
};
