const fs = require("node:fs");
const path = require("node:path");
const { EdgeTTS } = require("node-edge-tts");
const speech = require("./speechPlan");
const { createPackStore } = require("./audioPacks");
const { audioInfo, timedSegments, MAX_AUDIO_BYTES } = require("./audioFormat");
const { randomUUID } = require("node:crypto");
const {
  VOICE_PROFILES, DEFAULT_VOICE_ID, SOUNDBOARD_PRESETS, selectRole, normalizeVoiceId, digest,
  splitMultilingualSegments, computeClipHash, buildExpectedClipPlan, getPronunciation
} = speech;

function stripId3v2Header(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 10) return buffer;
  if (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) {
    if (buffer.subarray(6, 10).some(byte => byte >= 128)) return Buffer.alloc(0);
    const size =
      ((buffer[6] & 0x7f) << 21) |
      ((buffer[7] & 0x7f) << 14) |
      ((buffer[8] & 0x7f) << 7) |
      (buffer[9] & 0x7f);
    const footer = buffer[3] === 4 && (buffer[5] & 16) ? 10 : 0;
    const totalSkip = 10 + size + footer;
    return totalSkip < buffer.length ? buffer.subarray(totalSkip) : Buffer.alloc(0);
  }
  return buffer;
}

function estimateAudioDurationMs(buffer, mime = "audio/mpeg") {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return 0;
  // WAV RIFF header parsing
  if (
    mime === "audio/wav" ||
    (buffer.length >= 44 && buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WAVE")
  ) {
    let offset = 12;
    let byteRate = 48000;
    let dataBytes = Math.max(0, buffer.length - 44);
    for (let count = 0; count < 4096 && offset + 8 <= buffer.length; count++) {
      const chunkId = buffer.toString("latin1", offset, offset + 4);
      const chunkSize = buffer.readUInt32LE(offset + 4);
      if (chunkId === "fmt " && offset + 20 <= buffer.length) {
        const parsedRate = buffer.readUInt32LE(offset + 16);
        if (parsedRate > 0) byteRate = parsedRate;
      } else if (chunkId === "data") {
        dataBytes = Math.min(chunkSize, buffer.length - (offset + 8));
        break;
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }
    return Math.max(400, Math.round((dataBytes / byteRate) * 1000));
  }
  // Default 24kHz 48kbps mono MP3 = 6000 bytes/sec
  const clean = stripId3v2Header(buffer);
  if (!clean.length) return 0;
  return Math.max(450, Math.round((clean.length / 6000) * 1000));
}

function clipTimeout(ms) {
  return Number.isFinite(ms) && ms > 0 ? Math.max(10, Math.min(60000, Math.floor(ms))) : 8000;
}

function remainingTime(deadline, controller) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) controller.abort(new Error("TTS 合成逾時"));
  controller.signal.throwIfAborted();
  return remaining;
}

async function bounded(controller, deadline, operation) {
  const {signal} = controller;
  const remaining = remainingTime(deadline, controller);
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, {once:true});
  });
  const timer = setTimeout(() => controller.abort(new Error("TTS 合成逾時")), remaining);
  timer.unref();
  try {
    const result = await Promise.race([cancelled, operation(remaining)]);
    remainingTime(deadline, controller);
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function defaultSynthesizeSegment({ text, voice, lang, rate = "default", pitch = "default", timeoutMs, signal }, controller, deadline) {
  signal.throwIfAborted();
  const client = new EdgeTTS({
    voice,
    lang,
    outputFormat: "audio-24khz-48kbitrate-mono-mp3",
    rate,
    pitch,
    timeout: timeoutMs
  });
  const chunks = [];
  let bytes = 0;
  const iterator = client.streamAudio(text)[Symbol.asyncIterator]();
  try {
    while (true) {
      const {done, value: chunk} = await bounded(controller, deadline, () => iterator.next());
      signal.throwIfAborted();
      if (done) break;
      if (!Buffer.isBuffer(chunk)) continue;
      bytes += chunk.length;
      if (bytes > MAX_AUDIO_BYTES) throw new Error("TTS 音檔過大");
      chunks.push(chunk);
    }
  } catch (err) {
    // A stalled iterator may never settle its return promise either.
    try { Promise.resolve(iterator.return?.()).catch(() => {}); } catch {}
    throw err;
  }
  return Buffer.concat(chunks);
}

function createTtsService({
  cacheDir,
  synthesizeSegment = defaultSynthesizeSegment,
  offline = false
} = {}) {
  offline = Boolean(offline);
  const active = new Set();
  const resolvedCacheDir = path.resolve(cacheDir || path.join(__dirname, "data", "audio_cache"));
  const overridesDir = path.join(resolvedCacheDir, "overrides");

  const packs = createPackStore(resolvedCacheDir);
  const empty = Object.freeze([]);
  const watchers = new Map();
  let closed = false;
  let lastDataset, refreshTimer;
  let canRefresh = () => true;
  let onPackChange;
  const coverage = new Map();

  function invalidateIndex() {
    coverage.clear();
    lastDataset = undefined;
  }

  function close() {
    closed = true;
    for (const controller of active) controller.abort(new Error("TTS 服務已關閉"));
    for (const [file, listener] of watchers) fs.unwatchFile(file, listener);
    watchers.clear();
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }

  // Never watch a staging tree recursively. This also works when the CLI creates
  // the cache after startup. Only two pointer files and fixed directory metadata
  // are polled in the background, independent of admin requests and clip count.
  function watchChanges() {
    if (closed || synthesizeSegment !== defaultSynthesizeSegment || watchers.size) return;
    function watch(file, update) {
      const listener = (current, previous) => {
        if (current.mtimeMs !== previous.mtimeMs || current.ino !== previous.ino ||
            current.size !== previous.size || current.ctimeMs !== previous.ctimeMs) update();
      };
      fs.watchFile(file, {persistent:false, interval:750}, listener);
      watchers.set(file, listener);
    }
    for (const key of ["roles", "edge"]) watch(path.join(packs.root, key + ".json"), requestRefresh);
    for (const voiceId of Object.keys(VOICE_PROFILES)) {
      watch(path.join(resolvedCacheDir, voiceId), invalidateIndex);
      watch(path.join(overridesDir, voiceId), invalidateIndex);
    }
  }

  function notifyChange() {
    if (closed) return;
    // Listener failures cannot undo a completed pack change.
    try { Promise.resolve(onPackChange?.()).catch(() => {}); } catch {}
  }

  function requestRefresh() {
    if (closed) return;
    clearTimeout(refreshTimer);
    try {
      if (canRefresh()) return refreshPacks();
    } catch { /* Retry when the guard or refresh recovers. */ }
    if (closed) return;
    refreshTimer = setTimeout(requestRefresh, 750);
    refreshTimer.unref();
  }

  function refreshPacks() {
    clearTimeout(refreshTimer);
    refreshTimer = null;
    invalidateIndex();
    watchChanges();
    const result = packs.refreshPacks();
    notifyChange();
    return result;
  }

  function getCachedClipPath(voiceId, text) {
    return path.join(resolvedCacheDir, voiceId, computeClipHash(voiceId, text) + ".mp3");
  }

  function safeKey(value = "") {
    return typeof value === "string" && !/\.\.|[\/\\\x00-\x1f\x7f-\x9f]/.test(value);
  }

  function checkLocation(target) {
    const expected = path.relative(resolvedCacheDir, target);
    const actual = path.relative(fs.realpathSync(resolvedCacheDir), fs.realpathSync(target));
    const normalize = value => process.platform === "win32" ? value.toLowerCase() : value;
    if (!actual || path.isAbsolute(actual) || actual.split(path.sep).includes("..") ||
        normalize(actual) !== normalize(expected)) throw new Error("不安全的音檔路徑");
  }

  function directory(dir, create = false) {
    let stat = fs.lstatSync(dir, {throwIfNoEntry:false});
    if (!stat && create) {
      fs.mkdirSync(dir, {recursive:true});
      stat = fs.lstatSync(dir);
    }
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("不安全的音檔目錄");
    if (dir !== resolvedCacheDir) checkLocation(dir);
    return true;
  }

  function checkLeaf(file) {
    const stat = fs.lstatSync(file, {throwIfNoEntry:false});
    if (stat) {
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("不安全的音檔");
      checkLocation(file);
    }
    return stat;
  }

  function readLocal(file, expectedSize) {
    const parent = path.dirname(file);
    if (!directory(resolvedCacheDir) ||
        (path.dirname(parent) === overridesDir && !directory(overridesDir)) ||
        !directory(parent)) return null;
    const stat = checkLeaf(file);
    if (!stat || !stat.size || stat.size > MAX_AUDIO_BYTES ||
        (expectedSize !== undefined && stat.size !== expectedSize)) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size !== stat.size ||
          (stat.ino > 0 && (stat.ino !== opened.ino || stat.dev !== opened.dev))) return null;
      const bytes = Buffer.alloc(opened.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!n) break;
        offset += n;
      }
      return offset === opened.size ? bytes.subarray(0, offset) : null;
    } finally {
      fs.closeSync(fd);
    }
  }

  function* legacyCandidates(req) {
    const {voiceId, clipKey, text} = req;
    if (!String(text || "").trim() || req.pronunciation || getPronunciation(req.winner)) return;
    // Clip-key overrides cannot identify a person or a changing prize.
    // Use validated packs for those and for any shared/global overrides.
    if (SOUNDBOARD_PRESETS.some(p => clipKey === "soundboard_" + p.id &&
      (p.text === text || synthesizeSegment !== defaultSynthesizeSegment))) {
      for (const ext of ["wav", "mp3"]) {
        const filePath = path.join(overridesDir, voiceId, clipKey + "." + ext);
        yield {filePath, ext, source: "override"};
      }
    }
    const filePath = getCachedClipPath(voiceId, text);
    yield {filePath, ext: "mp3", source: "cache"};
  }

  function legacyPath(req) {
    for (const file of legacyCandidates(req)) {
      try {
        const buffer = readLocal(file.filePath);
        if (buffer) return {...file, buffer, durationMs:duration(buffer, file.ext)};
      } catch (err) {
        if (err.code) throw err;
        // An invalid override must not mask a valid cached take.
      }
    }
    return null;
  }

  function duration(buffer, ext) {
    const payload = ext === "mp3" ? stripId3v2Header(buffer) : buffer;
    if (payload.length < 16 || !payload.some(Boolean)) throw new Error("TTS 音檔無效");
    try { return audioInfo(buffer, ext).durationMs; }
    catch (err) {
      // Injected synthesizers also support constant-byte timing fixtures.
      if (synthesizeSegment === defaultSynthesizeSegment || !payload.every(byte => byte === payload[0])) throw err;
      return estimateAudioDurationMs(buffer, ext === "wav" ? "audio/wav" : "audio/mpeg");
    }
  }

  function resolveCachedClip(options = {}) {
    if (!safeKey(options.clipKey) || !safeKey(options.voiceId)) return null;
    const req = {...options, ...selectRole(options)};
    if (packs.handles(req)) {
      try {
        if (!directory(resolvedCacheDir)) return null;
      } catch {
        invalidateIndex();
        return null;
      }
      const clip = packs.lookup(req);
      if (!clip) invalidateIndex();
      return clip;
    }
    try {
      const file = legacyPath(req);
      if (file) {
        const {buffer, durationMs} = file;
        const sha256 = digest(buffer);
        const segments = timedSegments(req.text, durationMs);
        return {
          filePath: file.filePath, audioMime: file.ext === "wav" ? "audio/wav" : "audio/mpeg",
          source: file.source, buffer, sha256, durationMs, verified: false, segments,
          timingSource: "estimated", spokenText: speech.publicCaption(req.text)
        };
      }
    } catch { /* Invalidate stale coverage on read errors. */ }
    invalidateIndex();
    return null;
  }

  async function synthesizeToCache(options = {}) {
    if (closed) throw new Error("TTS 服務已關閉");
    if (!safeKey(options.clipKey) || !safeKey(options.voiceId)) throw new Error("無效的音檔識別碼");
    const {voiceId} = selectRole(options);
    const {clipKey = "", force = false, timeoutMs = 8000} = options;
    const text = String(options.text || "").trim();
    if (!text) throw new Error("TTS 合成文字不可為空");
    const req = {...options, text, voiceId};
    if (!force) {
      const existing = resolveCachedClip(req);
      if (existing) return existing;
    }
    if (offline) throw new Error("已鎖定離線播放，請先在本機準備並核對音檔。");
    if (packs.handles(req)) throw new Error("指定的音庫缺句，請先核音及匯入完整版本。");
    if (options.pronunciation || getPronunciation(options.winner)) {
      throw new Error("修正讀音須經本機製作及核音。");
    }
    // Never transmit arbitrary text or dataset rows to a network synthesizer.
    if (synthesizeSegment === defaultSynthesizeSegment &&
        !SOUNDBOARD_PRESETS.some(p => clipKey === "soundboard_" + p.id && text === p.text)) {
      throw new Error("只容許固定預設句使用網上 Edge。其他對白請用本機音庫。");
    }

    const controller = new AbortController();
    active.add(controller);
    try {
      return await generate(req, controller, Date.now() + clipTimeout(timeoutMs));
    } finally {
      active.delete(controller);
    }
  }

  async function generate(req, controller, deadline) {
    const {voiceId, text} = req;
    const profile = VOICE_PROFILES[voiceId];
    const parts = splitMultilingualSegments(text);
    if (!parts.length) throw new Error("無法解析有效的語音段落");
    let bytes = 0;
    const buffers = [];
    let durationMs = 0;
    const segments = [];
    for (const part of parts) {
      const ja = part.lang === "ja";
      const en = part.lang === "en";
      const english = profile.gender === "male" ? "en-HK-SamNeural" : "en-HK-YanNeural";
      const segBuf = await bounded(controller, deadline, remaining => {
        const args = {
          text: part.text,
          voice: ja ? profile.japaneseVoice : en ? english : profile.cantoneseVoice,
          lang: ja ? profile.japaneseLang : en ? "en-HK" : profile.cantoneseLang,
          rate: profile.rate, pitch: profile.pitch, timeoutMs: remaining, signal: controller.signal
        };
        return synthesizeSegment === defaultSynthesizeSegment
          ? defaultSynthesizeSegment(args, controller, deadline)
          : synthesizeSegment(args);
      });
      if (!Buffer.isBuffer(segBuf) || !segBuf.length) throw new Error("TTS 音檔無效");
      if (segBuf.length > MAX_AUDIO_BYTES) throw new Error("TTS 音檔過大");
      const audio = stripId3v2Header(segBuf);
      bytes += audio.length;
      if (bytes > MAX_AUDIO_BYTES) throw new Error("TTS 音檔過大");
      buffers.push(audio);
      const length = duration(audio, "mp3");
      if (part.lang !== "yue") segments.push({...part, startMs: durationMs, endMs: durationMs + length});
      else segments.push(...timedSegments(part.text, length, durationMs));
      durationMs += length;
    }
    const buffer = Buffer.concat(buffers);
    if (!buffer.length || buffer.length > MAX_AUDIO_BYTES || !Number.isFinite(durationMs) || durationMs <= 0) {
      throw new Error("TTS 音檔無效");
    }
    if (synthesizeSegment === defaultSynthesizeSegment) audioInfo(buffer, "mp3");
    controller.signal.throwIfAborted();
    if (packs.handles(req)) throw new Error("音庫剛切換，請重新選擇對白。");
    const filePath = getCachedClipPath(voiceId, text);
    const voiceDir = path.dirname(filePath);
    directory(resolvedCacheDir, true);
    directory(voiceDir, true);
    checkLeaf(filePath);
    directory(overridesDir, true);
    const sha256 = digest(buffer);
    const temp = filePath + ".tmp-" + randomUUID();
    let pending = false;
    try {
      pending = true; // A failed write may still leave a partial file.
      try { fs.writeFileSync(temp, buffer, {flag: "wx", flush:true}); }
      catch (err) {
        if (err.code === "EEXIST") pending = false;
        throw err;
      }
      for (let attempt = 1; ; attempt++) {
        controller.signal.throwIfAborted();
        const readBack = readLocal(temp, buffer.length);
        if (!readBack || digest(readBack) !== sha256) throw new Error("TTS 暫存音檔驗證失敗");
        checkLeaf(filePath);
        if (closed) throw new Error("TTS 服務已關閉");
        if (packs.handles(req)) throw new Error("音庫剛切換，請重新選擇對白。");
        try {
          fs.renameSync(temp, filePath);
          pending = false;
          break;
        } catch (err) {
          if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(err.code)) throw err;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      }
    } finally {
      if (pending) {
        try {
          if (directory(resolvedCacheDir) && directory(voiceDir)) fs.rmSync(temp, {force:true});
        } catch { /* Preserve the original error. */ }
      }
    }
    invalidateIndex();
    watchChanges();
    return {
      filePath, audioMime: "audio/mpeg", buffer, durationMs, source: "synthesized",
      verified: false, sha256, segments, spokenText: speech.publicCaption(text),
      timingSource: segments.length === parts.length ? "measured" : "estimated"
    };
  }

  function inspectCacheCoverage(options = {}) {
    const {awardsSections = empty, prizes = empty} = options;
    const edgeOnly = Boolean(options.edgeOnly);
    let ioError = false;
    const role = selectRole(options);
    // Dataset replacement and file changes invalidate this index. The common
    // admin polling path only looks up an already calculated role summary.
    if (!lastDataset || lastDataset.awardsSections !== awardsSections || lastDataset.prizes !== prizes) {
      const signature = digest(JSON.stringify([awardsSections, prizes]));
      if (signature !== lastDataset?.signature) coverage.clear();
      lastDataset = { awardsSections, prizes, signature };
    }
    const key = JSON.stringify([role, edgeOnly]);
    if (coverage.has(key)) return coverage.get(key);
    const plan = buildExpectedClipPlan({awardsSections, prizes});
    let readyTotal = 0, readyAwards = 0, awardExpected = 0;
    const checked = packs.handles({edgeOnly});
    const missingKeys = [];
    // A previously verified clip cannot identify either recipient after a
    // key collision. Count all affected rows, report each ambiguous key once.
    const byKey = new Map();
    for (const item of plan) {
      if (item.category.startsWith("award-")) awardExpected++;
      byKey.set(item.key, byKey.has(item.key) ? null : item);
    }
    for (const [clipKey, item] of byKey) {
      if (!item) {
        missingKeys.push(clipKey);
        continue;
      }
      const req = {...role, edgeOnly, clipKey: item.key, text: item.text, pronunciation: item.pronunciation};
      let hit;
      try { hit = checked ? directory(resolvedCacheDir) && packs.lookup(req, false) : legacyPath(req); }
      catch { ioError = true; }
      if (hit) {
        readyTotal++;
        if (item.category.startsWith("award-")) readyAwards++;
      } else missingKeys.push(item.key);
    }
    const summary = Object.freeze({
      ...(ioError && {ioError}),
      ...role, edgeOnly, verified: checked && !missingKeys.length,
      totalExpected: plan.length, readyTotal, awardExpected, readyAwards,
      allAwardsReady: awardExpected === readyAwards,
      allReady: !missingKeys.length, missingCount: plan.length - readyTotal,
      missingKeys: Object.freeze(missingKeys.slice(0, 25))
    });
    if (!ioError) coverage.set(key, summary);
    return summary;
  }

  async function prebakeDataset({
    voiceIds = [DEFAULT_VOICE_ID, "male_host"],
    awardsSections = [],
    prizes = [],
    concurrency = 4,
    force = false,
    timeoutMs = 10000
  } = {}) {
    const plan = buildExpectedClipPlan({ awardsSections, prizes });
    const targetVoices = Array.from(new Set(voiceIds.map(normalizeVoiceId)));
    const jobs = [];
    for (const vId of targetVoices) {
      for (const item of plan) {
        jobs.push({ voiceId: vId, item });
      }
    }

    let synthesizedCount = 0;
    let cachedCount = 0;
    const failures = [];
    let cursor = 0;

    async function worker() {
      while (cursor < jobs.length) {
        const idx = cursor++;
        const { voiceId: vId, item } = jobs[idx];
        try {
          if (!force && resolveCachedClip({ voiceId: vId, clipKey: item.key, text: item.text, pronunciation: item.pronunciation })) {
            cachedCount += 1;
            continue;
          }
          await synthesizeToCache({
            voiceId: vId,
            clipKey: item.key,
            text: item.text,
            pronunciation: item.pronunciation,
            force,
            timeoutMs
          });
          synthesizedCount += 1;
        } catch (err) {
          failures.push({
            voiceId: vId,
            key: item.key,
            error: err.message || String(err)
          });
        }
      }
    }

    concurrency = Number.isFinite(concurrency) && concurrency > 0 ? Math.min(8, Math.floor(concurrency)) : 4;
    const workers = Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length || 1)) }, () => worker());
    await Promise.all(workers);

    return {
      ok: failures.length === 0,
      voices: targetVoices,
      totalJobs: jobs.length,
      synthesizedCount,
      cachedCount,
      failedCount: failures.length,
      failures: failures.slice(0, 20)
    };
  }

  watchChanges();
  const change = operation => async (...args) => {
    const result = await operation(...args);
    invalidateIndex();
    watchChanges();
    notifyChange();
    return result;
  };
  return {
    close, refreshPacks, invalidateIndex,
    setPackChangeHandler(handler) { onPackChange = handler; },
    setPackRefreshGuard(check) { canRefresh = check; },
    getPackStatus: () => ({...packs.getPackStatus(), pendingRefresh: Boolean(refreshTimer)}),
    verifyPack: packs.verifyPack,
    exportPack: packs.exportPack,
    importPack: change(packs.importPack), rollbackPack: change(packs.rollbackPack),
    cacheDir: resolvedCacheDir,
    overridesDir,
    resolveCachedClip,
    synthesizeToCache,
    inspectCacheCoverage,
    prebakeDataset
  };
}

module.exports = {
  ...speech, estimateAudioDurationMs, createTtsService
};
