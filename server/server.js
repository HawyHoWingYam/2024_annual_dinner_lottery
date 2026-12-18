const { randomInt, randomUUID } = require("node:crypto");
const { PassThrough } = require("node:stream");
const express = require("express");
const bodyParser = require("body-parser");
const path = require("path");
const fs = require("fs");
const os = require("os");
const net = require("node:net");
const chokidar = require("chokidar");
const opn = require("opn");
const { createStageChannel } = require("./stageChannel");
const { createDirector } = require("./mcDirector");
const { preferences } = require("./mcPreferences");
const { mountSfxRoutes } = require("./sfxStore");
const { isDeepStrictEqual } = require("node:util");

const csvData = require("./csvData");
const help = require("./help");
const { LotteryStore } = require("./lotteryStore");
const { digest, datasetDigest } = require("./lotteryState");
const lotteryRounds = require("./lotteryRounds");
const mediaStore = require("./mediaStore");
const {
  createRecordedClipsStore, ClipStoreError, parseClipByteRange, buildClipResponseHeaders, DEFAULT_MAX_FILE_BYTES
} = require("./recordedClipsStore");
const showController = require("./showController");
const ttsModule = require("./ttsService");
const avatarBridgeModule = require("./avatarBridge");
const eventPaths = require("./scripts/eventPaths.cjs");
const {
  validateDataset,
  computeQuotaStats,
  findNextPrizeId,
  selectAdjacentPrizeId,
  voidWinnerRecord
} = require("../product/src/lottery/lotteryEngine.cjs");

const CSV_KINDS = new Set(["participants", "prizes", "pool_quotas", "awards"]);

function getLocalIP() {
  const interfaces = os.networkInterfaces();
  for (const iface of Object.values(interfaces)) {
    if (!Array.isArray(iface)) continue;
    for (const alias of iface) {
      if (alias.family === "IPv4" && !alias.internal) {
        return alias.address;
      }
    }
  }
  return "127.0.0.1";
}

function resolveBindHost(rawHost = process.env.HOST) {
  const trimmed = String(rawHost || "").trim();
  return trimmed || "127.0.0.1";
}

const MAX_SPEAK_RAW_TEXT_LENGTH = 2000;

function neutralizeCsvFormulaCell(value) {
  const str = String(value ?? "");
  return /^[ ]*[=+\-@\t\r]/.test(str) ? "'" + str : str;
}

// Keep the recovery audit byte-for-byte intact. Only downloads get spreadsheet escaping.
function buildDownloadAuditCsv(records = []) {
  const rows = records.map(rec => help.recordToAuditRow(rec).map(neutralizeCsvFormulaCell));
  return csvData.formatCsv(help.AUDIT_HEADERS, rows, { bom: true });
}

function cryptoRandomFloat() {
  return randomInt(0, 0x100000000) / 0x100000000;
}

function bareHostname(hostname) {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

function isLoopback(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function parseHostHeader(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader || /[\s@/?#\\]/.test(hostHeader)) return null;
  try {
    const parsed = new URL("http://" + hostHeader);
    return parsed.host === hostHeader.toLowerCase() ? parsed : null;
  } catch {
    return null;
  }
}

function isAllowedHostHeader(hostHeader, { bindHost } = {}) {
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;
  const host = bareHostname(parsed.hostname);
  if (isLoopback(host)) return true;
  const bind = bareHostname(String(bindHost || "").trim());
  return bind === "0.0.0.0" || bind === "::" ? net.isIP(host) !== 0 : host === bind;
}

function parseLoopbackStudioOrigin(raw) {
  if (typeof raw !== "string" || /[\\\x00-\x1f\x7f]/.test(raw) ||
      !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/i.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.port === "0" || url.pathname !== "/") return null;
    return url;
  } catch {
    return null;
  }
}

function isAllowedCorsOrigin(origin, hostHeader, {
  bindHost,
  studioUrl = avatarBridgeModule.DEFAULT_STUDIO_URL,
  extraLoopbackPorts = [8888]
} = {}) {
  const target = parseHostHeader(hostHeader);
  if (!target || typeof origin !== "string") return false;
  const host = bareHostname(target.hostname);
  const bind = bareHostname(String(bindHost || "").trim());
  const allowedTarget = bind
    ? isAllowedHostHeader(hostHeader, { bindHost: bind })
    : isLoopback(host) || net.isIP(host) !== 0;
  if (!allowedTarget) return false;

  try {
    const parsed = new URL(origin);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== origin.toLowerCase()) return false;
    const local = isLoopback(bareHostname(parsed.hostname));
    if (parsed.host === target.host || (local && isLoopback(host) && parsed.port === target.port)) return true;
    if (local && parsed.protocol === "http:" && extraLoopbackPorts.includes(Number(parsed.port || 80))) return true;

    const studio = parseLoopbackStudioOrigin(studioUrl);
    if (!studio) return false;
    return local && parsed.protocol === studio.protocol && parsed.port === studio.port;
  } catch {
    return false;
  }
}

function setHtmlHeaders(res, filePath) {
  if (!/\.html?$/i.test(filePath)) return;
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
}

function setStaticMediaHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function sortRecordsNewestFirst(records = []) {
  return records
    .map((rec, idx) => ({ rec, idx }))
    .sort((a, b) => {
      const ta = String(a.rec?.drawnAt || "");
      const tb = String(b.rec?.drawnAt || "");
      if (ta !== tb) return tb.localeCompare(ta);
      return b.idx - a.idx;
    })
    .map(item => item.rec);
}

function parseCsvByKind(kind, csvText) {
  if (kind === "participants") return csvData.parseParticipantsCsv(csvText);
  if (kind === "prizes") return csvData.parsePrizesCsv(csvText);
  if (kind === "pool_quotas") return csvData.parsePoolQuotasCsv(csvText);
  if (kind === "awards") return csvData.parseAwardsCsv(csvText);
  return { rows: [], errors: [`不支援的 CSV 類型：${kind}`] };
}

function formatSubItemsCell(row) {
  if (typeof row?.subItemsRaw === "string") {
    return row.subItemsRaw;
  }
  if (Array.isArray(row?.subItems) && row.subItems.length > 0) {
    if (row.subItems.length === 1 && row.subItems[0].quantity === row.count) {
      return row.subItems[0].name;
    }
    return row.subItems.map(item => `${item.name}:${item.quantity}`).join("|");
  }
  return "";
}

function formatRowsAsBomCsv(kind, rows) {
  if (kind === "participants") {
    return csvData.formatCsv(
      csvData.CSV_HEADERS.participants,
      rows.map(r => [
        r.ticketNo,
        r.participantId,
        r.name,
        r.department,
        r.group,
        r.role,
        r.eligible ? "Y" : "N"
      ]),
      { bom: true }
    );
  }
  if (kind === "prizes") {
    return csvData.formatCsv(
      csvData.CSV_HEADERS.prizes,
      rows.map(r => [
        r.prizeId,
        r.label || "",
        r.itemName,
        formatSubItemsCell(r),
        r.tier,
        r.count,
        r.drawCount
      ]),
      { bom: true }
    );
  }
  if (kind === "pool_quotas") {
    return csvData.formatCsv(
      csvData.CSV_HEADERS.pool_quotas,
      rows.map(r => [
        r.pool,
        r.group,
        r.role,
        r.winnerQuota,
        Array.isArray(r.allowedTiers) ? r.allowedTiers.join("|") : ""
      ]),
      { bom: true }
    );
  }
  if (kind === "awards") {
    const privateHeaders = ["winner_id", "pronunciation"].filter(key =>
      rows.some(r => key === "winner_id" ? r.winnerId : r.pronunciation)
    );
    return csvData.formatCsv(
      [...csvData.CSV_HEADERS.awards, ...privateHeaders],
      rows.map(r => [
        r.sectionId,
        r.sectionTitle,
        r.subtitle || "",
        r.name,
        r.department || "",
        r.note || "",
        r.perPage !== null && r.perPage !== undefined ? r.perPage : "",
        r.videoFile || "",
        ...privateHeaders.map(key => (key === "winner_id" ? r.winnerId : r.pronunciation) || "")
      ]),
      { bom: true }
    );
  }
  throw new Error(`不支援的 CSV 類型：${kind}`);
}

function datasetFingerprint(ds) {
  return JSON.stringify({
    participants: ds.participants,
    prizes: ds.prizes,
    poolQuotas: ds.poolQuotas
  });
}

function resolveCanonicalDir(targetPath) {
  const resolved = path.resolve(targetPath);
  const realpath =
    typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;
  try {
    return realpath(resolved);
  } catch (_) {
    try {
      const parent = path.dirname(resolved);
      if (parent && parent !== resolved) {
        return path.join(realpath(parent), path.basename(resolved));
      }
    } catch (_) {
      // Fall back to path.resolve
    }
    return resolved;
  }
}

function extractStageId(req) {
  const body = req.body;
  const bodyId = body && typeof body === "object" && Object.hasOwn(body, "stageId") ? body.stageId : undefined;
  const headerId = req.headers?.["x-stage-id"];
  const trimmedHeader = typeof headerId === "string" ? headerId.trim() : null;
  if (bodyId !== undefined && (typeof bodyId !== "string" || !bodyId.length)) return null;
  if (headerId !== undefined && !trimmedHeader) return null;
  if (bodyId !== undefined && trimmedHeader !== null && bodyId !== trimmedHeader) return null;
  return bodyId ?? trimmedHeader ?? null;
}

function isWindowsReservedFilename(filename) {
  if (typeof filename !== "string") return false;
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(filename.split(".", 1)[0].trim());
}

function invalidPathSegment(name) {
  return !name || name.startsWith(".") || /[. ]$|[\/\\\u0000-\u001f\u007f<>:"|?*]/.test(name) ||
    isWindowsReservedFilename(name);
}

function validateExactVideoFilename(filename) {
  if (typeof filename !== "string" || filename.length > 255 || invalidPathSegment(filename) ||
      filename.includes("..") || path.basename(filename) !== filename ||
      !mediaStore.isAllowedVideoFilename(filename) || !path.parse(filename).name.trim()) {
    return { ok: false, error: "無效的影片檔名" };
  }
  return { ok: true, filename };
}

function strictlyInside(root, target) {
  const relative = path.relative(root, target);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function retryVideoOperation(operation, { maxAttempts = 5, baseDelayMs = 20 }) {
  for (let attempt = 1; ; attempt++) {
    try {
      return operation();
    } catch (err) {
      if (attempt >= maxAttempts || !["EPERM", "EBUSY", "EACCES"].includes(err.code)) throw err;
      await new Promise(resolve => setTimeout(resolve, baseDelayMs * attempt));
    }
  }
}

function renameFileWithWindowsRetry(srcPath, destPath, { fsImpl = fs, ...options } = {}) {
  return retryVideoOperation(() => fsImpl.renameSync(srcPath, destPath), options);
}

async function unlinkFileWithRetry(filePath, { fsImpl = fs, ...options } = {}) {
  try {
    await retryVideoOperation(() => fsImpl.unlinkSync(filePath), options);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

function wantsStageView(req) {
  const view = req?.query?.view;
  return [view].flat().some(value => typeof value === "string" && value.trim().toLowerCase() === "stage") ||
    lotteryRounds.isStageDrawRequest({ headers: req?.headers });
}

function computePlaylistRevision(playlist) {
  return digest(JSON.stringify(playlist.map(item => [
    item.filename, item.title, item.defaultMode, Boolean(item.defaultLoop),
    item.defaultEndBehavior, item.sizeBytes, item.mtimeMs
  ])));
}

function createSseHub({
  maxBufferedBytes = 256 * 1024,
  maxBackpressureWrites = 3,
  heartbeatMs = 20000,
  maxClients = 32
} = {}) {
  const clientLimit = Number.isInteger(maxClients) && maxClients > 0 ? maxClients : 32;
  const clients = new Map();

  function remove(res, { destroy = false } = {}) {
    const meta = clients.get(res);
    if (!meta) return;
    clients.delete(res);
    res.off("drain", meta.onDrain);
    res.off("close", meta.onClose);
    res.off("error", meta.onClose);
    meta.req?.off("close", meta.onClose);
    if (destroy) {
      const socket = res.socket;
      try {
        if (res.destroy) res.destroy();
        else res.end();
      } catch (_) { /* Still attempt socket teardown. */ }
      try {
        if (socket && !socket.destroyed) socket.destroy();
      } catch (_) { /* Already disconnected. */ }
    }
  }

  function add(res, req) {
    if (clients.has(res)) return true;
    if (clients.size >= clientLimit) return false;
    const meta = {
      req, backpressured: false, stalledWrites: 0, drainAttached: false,
      onClose: () => remove(res),
      onDrain() {
        meta.backpressured = false;
        meta.stalledWrites = 0;
        meta.drainAttached = false;
      }
    };
    clients.set(res, meta);
    res.once("close", meta.onClose);
    res.once("error", meta.onClose);
    req?.once("close", meta.onClose);
    return true;
  }

  function bufferedBytes(res) {
    return (Number.isFinite(res.writableLength) ? res.writableLength : 0) +
      (Number.isFinite(res.socket?.writableLength) ? res.socket.writableLength : 0);
  }

  function writeClient(res, payload, { isHeartbeat = false } = {}) {
    const meta = clients.get(res);
    if (!meta || res.destroyed || res.writableEnded || res.socket?.destroyed) {
      remove(res);
      return false;
    }
    const current = bufferedBytes(res);
    const overflow = !isHeartbeat && current + Buffer.byteLength(payload) > maxBufferedBytes;
    if (current > maxBufferedBytes) {
      remove(res, { destroy: true });
      return false;
    }
    if (meta.backpressured) {
      meta.stalledWrites += 1;
      if (meta.stalledWrites >= maxBackpressureWrites || overflow) {
        remove(res, { destroy: true });
        return false;
      }
      if (isHeartbeat) return false;
    } else if (current > 0 && overflow) {
      remove(res, { destroy: true });
      return false;
    }

    let ready;
    try {
      ready = res.write(payload);
    } catch (_) {
      remove(res, { destroy: true });
      return false;
    }
    if (bufferedBytes(res) > maxBufferedBytes) {
      remove(res, { destroy: true });
      return false;
    }
    if (!ready && !meta.drainAttached && clients.has(res)) {
      meta.backpressured = true;
      meta.drainAttached = true;
      res.once("drain", meta.onDrain);
    }
    return ready;
  }

  const format = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  function broadcast(name, data) {
    if (!clients.size) return;
    const payload = format(name, data);
    for (const res of clients.keys()) writeClient(res, payload);
  }
  function heartbeat() {
    for (const res of clients.keys()) writeClient(res, ": ping\n\n", { isHeartbeat: true });
  }
  const timer = setInterval(heartbeat, heartbeatMs);
  timer.unref();

  function close() {
    clearInterval(timer);
    for (const res of clients.keys()) {
      remove(res);
      try { res.end(); } catch (_) { /* Already disconnected. */ }
    }
  }
  return {
    add, remove, broadcast, heartbeat, close, size: () => clients.size,
    canAccept: () => clients.size < clientLimit, maxClients: clientLimit,
    sendInitial: (res, name, data) => writeClient(res, format(name, data))
  };
}

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const JSON_MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const CLIP_UPLOAD_PATH = /^\/recorded-clips\/*$/;
const CLIP_UPLOAD_TYPES = new Set([
  "application/octet-stream", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp3", "audio/ogg"
]);

function clipUploadField(req, header, key, code) {
  const raw = req.headers[header];
  if (raw === undefined) {
    const value = req.query[key];
    if (value === undefined || typeof value === "string") return value;
  } else if (typeof raw === "string") {
    try { return decodeURIComponent(raw); } catch (err) {
      if (!(err instanceof URIError)) throw err;
    }
  }
  throw new ClipStoreError(400, code, "Invalid " + key);
}

function clipError(res, err) {
  if (!(err instanceof ClipStoreError)) throw err;
  if (res.headersSent || res.writableEnded) return;
  return res.set("X-Content-Type-Options", "nosniff").status(err.status).json({
    ok: false, code: err.code, error: err.message, ...(err.details !== undefined && { details: err.details })
  });
}

function isJsonContentType(header) {
  return typeof header === "string" && header.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

function hasRequestBody(req) {
  if (req.headers["transfer-encoding"] !== undefined) return true;
  const length = req.headers["content-length"];
  if (length === undefined || length === "") return false;
  const parsed = Number(length);
  return !Number.isFinite(parsed) || parsed > 0;
}

function createApp({
  sseMaxBufferedBytes = 256 * 1024,
  sseMaxBackpressureWrites = 3,
  sseHeartbeatMs = 20000,
  sseMaxClients = 32,
  maxVideoUploadBytes = mediaStore.MAX_VIDEO_UPLOAD_BYTES,
  videoFs = fs,
  videoRenameRetryMs = 20,
  dataDir = path.join(__dirname, "data"),
  cacheDir = path.join(__dirname, "cache"),
  mirrorDir = null,
  mirrorRetryMs,
  mirrorFs,
  staticDir,
  watchFiles = false,
  rehearsal = null,
  offline = false,
  bindHost = resolveBindHost(),
  random = cryptoRandomFloat,
  ttsService,
  avatarBridge,
  live2dStudioUrl = avatarBridgeModule.DEFAULT_STUDIO_URL,
  awardInterWinnerPauseMs = 420
} = {}) {
  const resolvedBindHost = resolveBindHost(bindHost);
  let prebakeInFlight = false;
  let videoUploadInFlight = false;
  const resolvedDataDir = resolveCanonicalDir(dataDir);
  const resolvedCacheDir = resolveCanonicalDir(cacheDir);
  const resolvedMirrorDir =
    mirrorDir !== null && mirrorDir !== undefined && String(mirrorDir).trim() !== ""
      ? eventPaths.checkMirrorPath({
          data: resolvedDataDir,
          cache: resolvedCacheDir,
          mirror: String(mirrorDir).trim()
        }).mirror
      : null;
  const activeVideoFs = videoFs;
  const videoRetry = { fsImpl: activeVideoFs, baseDelayMs: videoRenameRetryMs };
  const resolvedVideosDir = path.join(resolvedDataDir, "videos");
  const resolvedAudioCacheDir = path.join(resolvedDataDir, "audio_cache");
  if (rehearsal?.demoAuto && rehearsal.demoExtra !== true) {
    throw new Error("Automatic playback needs its extended rehearsal");
  }
  if (rehearsal?.demoExtra && rehearsal.demoWhole !== true) {
    throw new Error("The extended demo needs its whole-phrase rehearsal");
  }
  if (rehearsal?.demoWhole) {
    // Only the temporary, versioned fixture may advertise the whole-phrase
    // trial, including when a caller starts createApp without the launcher.
    const root = require("./testing/demoSpeech").checkCache(resolvedAudioCacheDir);
    const marker = path.join(root, "demo-voices");
    const packs = require("./testing/demoWhole");
    const expected = rehearsal.demoAuto ? packs.AUTO_VERSION : rehearsal.demoExtra ? packs.EXTRA_VERSION : packs.VERSION;
    if (rehearsal.demoVoices !== true || resolvedCacheDir !== path.join(root, "results") ||
        !fs.lstatSync(marker, {throwIfNoEntry:false})?.isFile() ||
        fs.readFileSync(marker, "utf8") !== expected) {
      throw new Error("Whole-phrase playback requires its isolated demo rehearsal");
    }
  }
  const offlinePlayback = Boolean(rehearsal || offline);
  const activeTtsService =
    ttsService || ttsModule.createTtsService({ cacheDir: resolvedAudioCacheDir, offline: offlinePlayback });
  const studioDisabled = process.env.MC_NO_STUDIO === "1";
  const disabledHealth = () => ({
    online: false, studioUrl: null, characterId: null, expressions: [], props: [],
    checkedAt: Date.now(), lastError: "本場未啟用 Studio"
  });
  const activeAvatarBridge = studioDisabled
    ? { studioUrl: null, getCachedStatus: disabledHealth, checkStatus: disabledHealth }
    : avatarBridge || avatarBridgeModule.createAvatarBridge({ studioUrl: live2dStudioUrl, autoSelect: false });
  const hasExplicitStaticDir = Boolean(staticDir);
  const fallbackDistDir = path.resolve(__dirname, "..", "product", "dist");
  const resolvedStaticDir = hasExplicitStaticDir ? path.resolve(staticDir) : fallbackDistDir;

  const app = express();
  app.disable("x-powered-by");

  let dataset = csvData.loadDataFiles(resolvedDataDir);
  let awardsDataset = csvData.loadAwardsFile(resolvedDataDir);
  let mediaConfig = mediaStore.loadMediaConfig(resolvedCacheDir);
  let notifyMirrorChange = null;
  const lotteryStore = new LotteryStore(resolvedCacheDir, dataset, {
    dataDir: resolvedDataDir,
    mirrorDir: resolvedMirrorDir,
    mirrorRetryMs,
    mirrorFs,
    onMirrorStatus: () => {
      if (notifyMirrorChange) notifyMirrorChange();
    }
  });
  const serverEpoch = Date.now();
  let state = lotteryStore.state;
  let showState = showController.createDefaultShowState();
  const settings = preferences(resolvedCacheDir);
  Object.assign(showState.avatar, settings.initial?.avatar);

  const sseHub = createSseHub({
    maxClients: sseMaxClients,
    maxBufferedBytes: sseMaxBufferedBytes,
    maxBackpressureWrites: sseMaxBackpressureWrites,
    heartbeatMs: sseHeartbeatMs
  });
  const broadcastSse = sseHub.broadcast;
  app.getSseClientCount = () => sseHub.size();

  function broadcastStateChange(reason = "update") {
    broadcastSse("update", {
      reason,
      roundId: lotteryStore.latest()?.roundId || null,
      version: state.version,
      showSeq: showState.showSeq
    });
  }
  notifyMirrorChange = () => broadcastStateChange("mirror-status");

  const channel = createStageChannel({
    emit: broadcastSse, changed: broadcastStateChange, onLost: reason => director.lost(reason)
  });
  let presenterSteps = 0;
  let director;
  const recordedClipsStore = createRecordedClipsStore({
    dataDir: resolvedDataDir,
    isProtected: clip => Boolean(director?.isRecordedClipProtected(clip.id))
  });
  let recordedClipsCache = null;
  let recordedClipsRevision = 0;
  function getRecordedClips({ rescan = false } = {}) {
    if (rescan || recordedClipsCache === null) recordedClipsCache = recordedClipsStore.list();
    return recordedClipsCache;
  }
  function clipsChanged(reason) {
    const clips = getRecordedClips({ rescan: true });
    recordedClipsRevision++;
    broadcastStateChange(reason);
    return clips;
  }
  director = createDirector({
    recordedClips: recordedClipsStore,
    channel, service: activeTtsService, getShow: () => showState,
    setShow: next => {
      presenterSteps += next.showSeq - showState.showSeq;
      showState = next;
    },
    getAwards: () => awardsDataset.sections,
    interruptedRoundId: lotteryStore.active() ? lotteryStore.latest().roundId : null,
    initial: settings.initial, pauseMs: awardInterWinnerPauseMs, demoVoices: rehearsal?.demoVoices,
    changed(reason) {
      settings.remember(showState.avatar, director.view());
      broadcastStateChange(reason);
    }
  });
  settings.remember(showState.avatar, director.view());
  function packChanged() {
    if (!director.reconcilePackRoles()) broadcastStateChange("mc-pack");
  }
  activeTtsService.setPackChangeHandler?.(packChanged);
  activeTtsService.setPackRefreshGuard?.(() => {
    const d = director.view();
    return !d.active && !d.segment;
  });
  function isPrimaryStage(req) {
    const stageId = extractStageId(req);
    return Boolean(stageId && channel.owns(stageId));
  }
  function handleLotteryRoundEvent(event, roundResult) {
    director.round(event, roundResult);
  }

  function cacheCoverage() {
    // On a bad hot reload the old page stays visible. Its cached speech
    // must never serve as evidence of coverage for a different roster.
    if (awardsDataset.errors.length) {
      return { invalidAwards: true, verified: false, allReady: false,
        allAwardsReady: false, missingKeys: [] };
    }
    return activeTtsService.inspectCacheCoverage({
      ...director.role(), edgeOnly: director.view().mode === "audio",
      awardsSections: awardsDataset.sections, prizes: dataset.prizes
    });
  }
  function refreshAwardSpeech() {
    activeTtsService.invalidateIndex?.();
    if (showState.stageMode === "award" || director.view().segment === "award") {
      director.page({ edited: true });
    }
  }

  let live2dHealthProbeInFlight = false;

  function resolveLive2dOnlineFlag() {
    const cached = activeAvatarBridge.getCachedStatus();
    return cached && cached.checkedAt > 0 ? Boolean(cached.online) : null;
  }

  function refreshLive2dHealthInBackground() {
    if (studioDisabled || live2dHealthProbeInFlight) return;
    const cached = activeAvatarBridge.getCachedStatus();
    if (cached && cached.checkedAt > 0 && Date.now() - cached.checkedAt < 3500) return;
    const prevOnline = resolveLive2dOnlineFlag();
    live2dHealthProbeInFlight = true;
    activeAvatarBridge
      .checkStatus({ timeoutMs: 450 })
      .then(next => {
        if (Boolean(next.online) !== prevOnline) {
          broadcastStateChange("avatar-health");
        }
      })
      .catch(() => {})
      .finally(() => {
        live2dHealthProbeInFlight = false;
      });
  }

  const playlistCache = watchFiles
    ? mediaStore.createVideoPlaylistCache({ videosDir: resolvedVideosDir, maxAgeMs: 15000 })
    : null;

  function invalidateVideoCache() {
    playlistCache?.invalidate();
  }

  function getCurrentPlaylist({ reconcile = true } = {}) {
    const playlist = playlistCache
      ? playlistCache.get(mediaConfig)
      : mediaStore.buildVideoPlaylist(resolvedVideosDir, mediaConfig);
    if (reconcile) showState = showController.reconcileVideoStateWithPlaylist(showState, playlist);
    return playlist;
  }

  let quotaStatsCache = null;
  function getQuotaStats(ds = dataset, recs = state.records) {
    if (
      quotaStatsCache &&
      quotaStatsCache.dataset === ds &&
      quotaStatsCache.records === recs &&
      Array.isArray(recs) &&
      recs.length === quotaStatsCache.recordsLen
    ) {
      return quotaStatsCache.value;
    }
    const value = computeQuotaStats({
      participants: ds.participants,
      prizes: ds.prizes,
      poolQuotas: ds.poolQuotas,
      records: recs
    });
    if (ds === dataset && recs === state.records) {
      quotaStatsCache = {
        dataset: ds,
        records: recs,
        recordsLen: Array.isArray(recs) ? recs.length : 0,
        value
      };
    }
    return value;
  }

  let liveHealthCache = null;
  function computeCurrentHealth(candidate = dataset, loadErrors = dataset.allErrors) {
    const isLiveQuery = candidate === dataset && loadErrors === dataset.allErrors;
    if (
      isLiveQuery &&
      liveHealthCache &&
      liveHealthCache.dataset === dataset &&
      liveHealthCache.records === state.records &&
      liveHealthCache.version === state.version &&
      liveHealthCache.recordsLen === state.records.length &&
      liveHealthCache.storeError === lotteryStore.error
    ) {
      return liveHealthCache.value;
    }

    const validation = validateDataset({
      participants: candidate.participants,
      prizes: candidate.prizes,
      poolQuotas: candidate.poolQuotas,
      existingRecords: state.records
    });

    const effectiveErrors = lotteryStore.error
      ? [lotteryStore.error, ...(Array.isArray(loadErrors) ? loadErrors : [])]
      : loadErrors;

    let result;
    if (Array.isArray(effectiveErrors) && effectiveErrors.length > 0) {
      result = {
        ...validation,
        ok: false,
        checks: [
          {
            key: "csv_parse",
            label: "CSV 檔案讀取與解析",
            actual: `${effectiveErrors.length} 項錯誤`,
            expected: "三份 CSV 皆能正確解析",
            status: "ERROR",
            detail: effectiveErrors.join("；")
          },
          ...validation.checks
        ],
        errors: [...effectiveErrors, ...validation.errors]
      };
    } else {
      result = validation;
    }

    if (isLiveQuery) {
      liveHealthCache = {
        dataset,
        records: state.records,
        version: state.version,
        recordsLen: state.records.length,
        storeError: lotteryStore.error,
        value: result
      };
    }
    return result;
  }

  function roundView(health) {
    const voidPrompt = director.voidPrompt();
    const unavailable = !health.ok || lotteryStore.active() || lotteryRounds.blockedByShow(showState) ||
      director.handoffPending();
    return {
      serverEpoch,
      nextRoundId: state.nextRoundId,
      round: lotteryRounds.summary(lotteryStore.latest()),
      voidPrompt,
      drawBlocked: unavailable || voidPrompt !== null,
      selectPrizeBlocked: unavailable || voidPrompt === "auto"
    };
  }

  function buildStageState() {
    const health = computeCurrentHealth();
    const stats = getQuotaStats();

    const effectiveSelectedId = findNextPrizeId(
      dataset.prizes,
      state.records,
      state.selectedPrizeId
    );

    const undrawnCount = stats.prizes.filter(p => p.remaining > 0).length;
    const allCompleted = dataset.prizes.length > 0 && undrawnCount === 0;
    const selectedPrizeStat = effectiveSelectedId
      ? stats.prizes.find(p => p.prizeId === effectiveSelectedId) || null
      : null;

    const nextPrize = selectedPrizeStat
      ? {
          ...lotteryRounds.publicPrize(selectedPrizeStat),
          count: selectedPrizeStat.count,
          validCount: selectedPrizeStat.validWinners,
          remaining: selectedPrizeStat.remaining,
          nextDrawCount: selectedPrizeStat.nextDrawCount
        }
      : null;

    const playlist = getCurrentPlaylist();
    const activeAward =
      showState.stageMode === "award"
        ? showController.buildAwardStageView(awardsDataset.sections, showState.award)
        : null;
    const effectiveStageMode = activeAward ? "award" : "lottery";
    const { mode, noRig, personality, emotion, revision, progress, active, failed, playbackRevision, sfxMuted, sfxVolume,
      autoGestureSwap, micLocked } = director.view();

    return {
      director: { mode, panicked: !showState.avatar.enabled, noRig: studioDisabled || noRig, personality, emotion, revision, readingName: active?.kind === "name",
        playbackRevision, position: progress?.next ?? null, failureId: failed?.id ?? null,
        sfxMuted, sfxVolume, autoGestureSwap, micLocked },
      version: state.version,
      showSeq: showState.showSeq,
      drawKeyLocked: Boolean(showState.drawKeyLocked),
      stageMode: effectiveStageMode,
      selectedPrizeId: effectiveSelectedId,
      nextPrize,
      undrawnCount,
      allCompleted,
      healthOk: Boolean(health.ok),
      ...roundView(health),
      awardRevision: progress?.revision || null,
      award: lotteryRounds.publicAward(activeAward),
      video: showController.buildStageVideoView(showState, playlist),
      avatar: showController.buildStageAvatarView(showState, {
        studioUrl: activeAvatarBridge.studioUrl,
        live2dOnline: resolveLive2dOnlineFlag()
      })
    };
  }

  function buildAdminState(playlist = getCurrentPlaylist()) {
    const health = computeCurrentHealth();
    const stats = getQuotaStats();

    const effectiveSelectedId = findNextPrizeId(
      dataset.prizes,
      state.records,
      state.selectedPrizeId
    );

    const availableVideos = new Set(playlist.map(item => item.filename));
    const activeAward =
      showState.stageMode === "award"
        ? showController.buildAwardStageView(awardsDataset.sections, showState.award)
        : null;
    const effectiveStageMode = activeAward ? "award" : "lottery";

    const awardSections = awardsDataset.sections.map(section => {
      const perPage =
        Number.isInteger(section.perPage) && section.perPage > 0
          ? section.perPage
          : showController.DEFAULT_AWARD_PER_PAGE;
      const totalPages = Math.max(1, showController.paginateWinners(section.winners, perPage).length);
      const videoFile = section.videoFile || "";
      return {
        sectionId: section.sectionId,
        title: section.title,
        subtitle: section.subtitle || "",
        perPage,
        customPerPage: section.perPage,
        totalWinners: section.winners.length,
        totalPages,
        videoFile,
        videoAvailable: videoFile ? availableVideos.has(videoFile) : false,
        presented: showState.award.presentedSectionIds.includes(section.sectionId),
        isActive: effectiveStageMode === "award" && showState.award.activeSectionId === section.sectionId,
        winners: section.winners
      };
    });

    const missingAwardVideos = awardSections
      .filter(sec => sec.videoFile && !sec.videoAvailable)
      .map(sec => ({ sectionId: sec.sectionId, title: sec.title, videoFile: sec.videoFile }));

    return {
      version: state.version,
      showSeq: showState.showSeq,
      drawKeyLocked: Boolean(showState.drawKeyLocked),
      stageMode: effectiveStageMode,
      selectedPrizeId: effectiveSelectedId,
      hasHistory: state.records.length > 0,
      // A highlight change must not rebuild every table in both
      // consoles. Keep showSeq intact for command ordering and optimistic edits.
      contentSeq: showState.showSeq - presenterSteps,
      ...roundView(health),
      // Only the operator needs the prize associated with the unclosed
      // presentation. selectedPrizeId can already point to a future draw.
      currentRoundPrizeId: lotteryStore.active() ? lotteryStore.latest().prizeId : null,
      recordedClips: getRecordedClips(), recordedClipsRevision,
      director: {
        ...director.view(), settingsWarning: settings.warning(), studioDisabled,
        offline: offlinePlayback, ...(rehearsal ? { rehearsal } : {}),
        stage: channel.view(), personalities: ttsModule.PERSONALITIES,
        emotions: ttsModule.EMOTIONS, pack: activeTtsService.getPackStatus?.()
      },
      auditPending: lotteryStore.auditPending,
      backupAvailable: lotteryStore.backupAvailable,
      storageError: lotteryStore.error,
      mirror: lotteryStore.getMirrorStatus(),
      health,
      stats,
      records: sortRecordsNewestFirst(state.records),
      datasetSummary: {
        participants: stats.totals.totalParticipants,
        eligible: stats.totals.eligibleParticipants,
        prizes: dataset.prizes.length,
        totalSlots: stats.totals.totalPrizeSlots
      },
      awards: {
        exists: awardsDataset.exists,
        errors: awardsDataset.errors,
        totalWinners: awardsDataset.rows.length,
        sections: awardSections,
        presentedSectionIds: showState.award.presentedSectionIds,
        active: activeAward,
        missingVideos: missingAwardVideos
      },
      videos: {
        revision: computePlaylistRevision(playlist),
        items: playlist,
        active: showController.buildStageVideoView(showState, playlist),
        telemetry: showState.telemetry
      },
      avatar: {
        ...showController.buildStageAvatarView(showState, {
          studioUrl: activeAvatarBridge.studioUrl,
          live2dOnline: resolveLive2dOnlineFlag()
        }),
        live2dHealth: activeAvatarBridge.getCachedStatus(),
        voices: ttsModule.listVoiceProfiles(),
        soundboard: ttsModule.SOUNDBOARD_PRESETS,
        cacheCoverage: cacheCoverage()
      }
    };
  }

  function validateCsvCandidate(kind, csvText) {
    if (kind === "awards") {
      const parsed = csvData.parseAwardsCsv(csvText);
      const parseErrors = parsed.errors || [];
      const playlist = getCurrentPlaylist();
      const availableVideos = new Set(playlist.map(item => item.filename));
      const missingVideos = [];
      for (const sec of parsed.sections || []) {
        if (sec.videoFile && !availableVideos.has(sec.videoFile)) {
          missingVideos.push(`${sec.title}（${sec.videoFile}）`);
        }
      }
      const checks = [
        {
          key: "awards_parse",
          label: "頒獎 CSV 結構與欄位解析",
          actual: parseErrors.length === 0 ? `${parsed.sections.length} 個部分 / ${parsed.rows.length} 位得獎人` : `${parseErrors.length} 項錯誤`,
          expected: "格式正確且至少 1 筆得獎人",
          status: parseErrors.length === 0 ? "PASS" : "ERROR",
          detail: parseErrors.length === 0 ? "完全獨立於抽獎池與組別配額，套用後即時生效" : parseErrors.join("；")
        },
        {
          key: "awards_linked_videos",
          label: "選填關聯影片檔案檢查",
          actual: missingVideos.length === 0 ? "全部就緒或未設定" : `${missingVideos.length} 支影片尚未上傳`,
          expected: "關聯影片存在於 server/data/videos/",
          status: missingVideos.length === 0 ? "PASS" : "WARN",
          detail:
            missingVideos.length === 0
              ? "所有已填寫的關聯影片皆可於控台一鍵同步播放"
              : `以下關聯影片尚未出現在影片清單中（仍可先套用名單，稍後再上傳影片）：${missingVideos.join("、")}`
        }
      ];
      return {
        ok: parseErrors.length === 0,
        kind,
        blockedByHistory: false,
        parseErrors,
        previewHeaders: csvData.CSV_HEADERS.awards,
        previewRows: parsed.rows.slice(0, 20),
        totalRowCount: parsed.rows.length,
        sectionCount: parsed.sections.length,
        health: {
          ok: parseErrors.length === 0,
          checks,
          errors: parseErrors,
          warnings: missingVideos.length > 0 ? [`關聯影片尚未上傳：${missingVideos.join("、")}`] : []
        },
        parsedRows: parsed.rows,
        parsedSections: parsed.sections
      };
    }

    const parsed = parseCsvByKind(kind, csvText);
    const hasHistory = state.records.length > 0;
    const blockedByHistory = hasHistory && (kind === "participants" || kind === "pool_quotas");

    const candidate = {
      participants: kind === "participants" ? parsed.rows : dataset.participants,
      prizes: kind === "prizes" ? parsed.rows : dataset.prizes,
      poolQuotas: kind === "pool_quotas" ? parsed.rows : dataset.poolQuotas
    };

    const otherLoadErrors = [
      ...(kind !== "participants"
        ? (dataset.errors?.participants || []).map(msg => `[participants.csv] ${msg}`)
        : []),
      ...(kind !== "prizes"
        ? (dataset.errors?.prizes || []).map(msg => `[prizes.csv] ${msg}`)
        : []),
      ...(kind !== "pool_quotas"
        ? (dataset.errors?.pool_quotas || []).map(msg => `[pool_quotas.csv] ${msg}`)
        : [])
    ];

    const parseErrors = parsed.errors || [];
    const health = computeCurrentHealth(candidate, [...otherLoadErrors, ...parseErrors]);
    const ok = !blockedByHistory && parseErrors.length === 0 && health.ok;

    return {
      ok,
      kind,
      blockedByHistory,
      parseErrors,
      previewHeaders: csvData.CSV_HEADERS[kind],
      previewRows: parsed.rows.slice(0, 20),
      totalRowCount: parsed.rows.length,
      health,
      parsedRows: parsed.rows
    };
  }

  function persistState(res, patch, options = {}, candidate = dataset) {
    try {
      state = lotteryStore.commit(patch, candidate, options);
      dataset = candidate;
      if (options.presentation) showState.showSeq += 1;
      return true;
    } catch (err) {
      console.error("[lottery] 未能保存變更", err.code || err.message);
      if (res) res.status(503).json({
        ok: false, code: "COMMIT_FAILED", error: "未能確認保存，請停止操作並聯絡控制台。", state: buildStageState()
      });
      return false;
    }
  }

  function staleEdit(body, required = "optional") {
    // Bind destructive confirmations to the snapshot the operator saw,
    // including a freshly restored server that happens to have the same version.
    return ((required !== "optional" || body.expectedVersion !== undefined) &&
        body.expectedVersion !== state.version) ||
      ((required === "reset" || body.expectedServerEpoch !== undefined) &&
        body.expectedServerEpoch !== serverEpoch) ||
      ((required === "reset" || body.expectedNextRoundId !== undefined) &&
        body.expectedNextRoundId !== state.nextRoundId);
  }

  function lotteryFilesMatch(replacing) {
    const disk = csvData.loadDataFiles(resolvedDataDir);
    if (Object.entries(disk.errors).some(([kind, errors]) => kind !== replacing && errors.length)) return false;
    // A CSV edit can repair its target. Its other inputs still have to agree
    // with the in-memory lottery used by the validator and the saved results.
    if (replacing) {
      const key = replacing === "pool_quotas" ? "poolQuotas" : replacing;
      disk[key] = dataset[key];
    }
    return datasetDigest(disk) === datasetDigest(dataset);
  }

  function canEditLottery(req, res, { required, replacing } = {}) {
    if (lotteryStore.error) {
      res.status(503).json({ ok: false, code: "STORAGE_LOCKED", error: "請先核對抽獎主檔。" });
      return false;
    }
    if (lotteryStore.active() || staleEdit(req.body || {}, required)) {
      res.status(409).json({
        ok: false, code: lotteryStore.active() ? "ROUND_ACTIVE" : "STALE_REQUEST",
        error: lotteryStore.active() ? "請先完成本輪揭曉，再操作抽獎資料。" :
          "資料版本已改變或未能確認。請核對最新紀錄，再重新選擇或確認。", state: buildStageState()
      });
      return false;
    }
    if (!lotteryFilesMatch(replacing)) {
      res.status(409).json({ ok: false, code: "DATA_CHANGED", error: "抽獎資料檔案已變更，請先核對現有檔案。" });
      return false;
    }
    return true;
  }

  // Include the file being replaced and the lottery files on which validation
  // depended. Reading the bytes catches edits before the file watcher fires.
  function csvRevision(kind, csvText) {
    const files = kind === "awards" ? [kind] : ["participants", "pool_quotas", "prizes"];
    const hashes = files.map(name => {
      const bytes = help.readOptional(path.join(resolvedDataDir, name + ".csv"));
      return bytes === null ? null : digest(bytes);
    });
    return digest(JSON.stringify([serverEpoch, state.version, state.nextRoundId, kind, digest(csvText), hashes]));
  }

  function rejectCsv(res) {
    return res.status(409).json({
      ok: false, code: "STALE_CSV", error: "未能核對本次檢核。請確認最新設定及檔案，再重新上傳檢核。"
    });
  }

  app.use("/api", (req, res, next) => {
    if (!isAllowedHostHeader(req.headers.host, { bindHost: resolvedBindHost })) {
      return res.status(403).json({ ok: false, error: "不允許的主機位址" });
    }
    const origin = req.headers.origin;
    res.setHeader("Vary", "Origin");
    if (origin !== undefined) {
      if (!isAllowedCorsOrigin(origin, req.headers.host, {
        studioUrl: activeAvatarBridge.studioUrl ?? null,
        bindHost: resolvedBindHost
      })) {
        return res.status(403).json({ ok: false, error: "不允許的跨來源請求" });
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Requested-With, X-File-Name, X-Clip-Label, X-Stage-Id, X-Stage-Client, X-Client-Role");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
    }
    if (req.method === "OPTIONS") {
      return res.sendStatus(204);
    }
    if (JSON_MUTATION_METHODS.has(req.method)) {
      const videoUpload = req.method === "POST" && req.path.replace(/\/+$/, "") === "/admin/videos/upload";
      const clipUpload = req.method === "POST" && CLIP_UPLOAD_PATH.test(req.path);
      const contentType = req.headers["content-type"];
      const unsupported = clipUpload
        ? contentType && !CLIP_UPLOAD_TYPES.has(contentType.split(";", 1)[0].trim().toLowerCase())
        : !videoUpload && (hasRequestBody(req) || contentType !== undefined) && !isJsonContentType(contentType);
      if (unsupported) {
        res.setHeader("X-Content-Type-Options", "nosniff");
        req.resume();
        return res.status(415).json({
          ok: false, code: "UNSUPPORTED_MEDIA_TYPE",
          error: clipUpload ? "請直接上傳 WAV、MP3 或 OGG 音檔" : "請求須使用 application/json 格式"
        });
      }
    }
    return next();
  });

  // Body parsers (5MB limit for CSV uploads)
  app.use(bodyParser.json({ limit: "5mb" }));

  const apiRouter = express.Router();

  // 0. GET /api/events — real-time SSE stream for instant Stage <-> Admin sync
  apiRouter.get("/events", (req, res) => {
    if (!sseHub.canAccept() || !sseHub.add(res, req)) {
      res.setHeader("Retry-After", "5");
      res.setHeader("Cache-Control", "no-store");
      return res.status(503).json({
        ok: false, code: "SSE_CAPACITY_EXCEEDED", error: "即時連線數已達上限，請稍候重試"
      });
    }
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof res.flushHeaders === "function") {
      res.flushHeaders();
    }
    sseHub.sendInitial(res, "connected", { version: state.version, showSeq: showState.showSeq });
  });

  apiRouter.post("/stage/presence", (req, res) => {
    const result = channel.presence(req.body || {});
    res.status(result.ok ? 200 : 400).json(result);
  });

  apiRouter.post("/stage/mc", (req, res) => {
    if (!isPrimaryStage(req)) return res.status(409).json({ ok: false, error: "只接受正式主投影回報" });
    return res.json({ ok: true, accepted: director.report(req.body) });
  });

  // 1. GET /api/state?view=stage|admin
  apiRouter.get(["/state", "/admin/state", "/stage/state"], (req, res) => {
    res.set("Cache-Control", "no-store");
    refreshLive2dHealthInBackground();
    const route = req.path.split("/")[1].toLowerCase();
    if (route === "admin" || (route === "state" && String(req.query.view).trim().toLowerCase() === "admin")) {
      return res.json(buildAdminState());
    }
    return res.json(buildStageState());
  });

  apiRouter.post(["/draw", "/stage/select-prize", "/admin/select-prize"], (req, res, next) => {
    if (!showState.drawKeyLocked) return next();
    // Let the round handler verify and replay an existing receipt without drawing again.
    if (req.path === "/draw" && state.rounds.some(round => round.requestId === req.body?.requestId)) {
      return next();
    }
    return res.status(409).json({ ok: false, code: "DRAW_KEY_LOCKED", error: "舞台鍵盤已鎖" });
  });

  lotteryRounds.attachLotteryRounds(apiRouter, {
    store: lotteryStore,
    getDataset: () => dataset,
    readDataset: () => csvData.loadDataFiles(resolvedDataDir),
    getShow: () => showState,
    handoffPending: director.handoffPending,
    voidPromptPending: director.voidPromptPending,
    buildStageState,
    buildAdminState,
    computeCurrentHealth,
    persist: persistState,
    broadcast: broadcastStateChange,
    isPrimaryStage: req => isPrimaryStage(req),
    onRoundEvent: (event, round) => handleLotteryRoundEvent(event, round),
    random
  });
  function canSelectNextPrize(res, prizeId) {
    // The scheduled announcement follows a committed selection. A
    // standalone soundboard card does not own the prize selector.
    if (prizeId === state.selectedPrizeId || director.voidPrompt() !== "auto") return true;
    res.status(409).json({ ok: false, code: "VOID_PROMPT_ACTIVE",
      error: "已安排補抽提示，請待播完或停聲後再切換獎項。" });
    return false;
  }

  // 3. POST /api/stage/select-prize
  apiRouter.post("/stage/select-prize", (req, res) => {
    if (!canEditLottery(req, res)) return;
    const body = req.body || {};
    if (!isPrimaryStage(req)) {
      return res.status(409).json({ ok: false, code: "NOT_PRIMARY", error: "只接受主投影切換獎項。" });
    }
    if (lotteryRounds.blockedByShow(showState)) {
      return res.status(409).json({ ok: false, code: "STAGE_BLOCKED", error: "請先返回抽獎畫面。" });
    }
    const stats = getQuotaStats();

    let nextPrizeId = null;

    if (typeof body.prizeId === "string" && body.prizeId.trim()) {
      const targetId = body.prizeId.trim();
      const targetStat = stats.prizes.find(p => p.prizeId === targetId);
      if (!targetStat) {
        return res.status(400).json({ ok: false, error: "找不到指定獎項。" });
      }
      if (targetStat.remaining <= 0) {
        return res.status(400).json({
          ok: false,
          error: "該獎項已抽完。"
        });
      }
      nextPrizeId = targetId;
    } else if (body.direction !== undefined) {
      const dir = Number(body.direction);
      if (!Number.isInteger(dir) || (dir !== 1 && dir !== -1 && dir !== 0)) {
        return res.status(400).json({ ok: false, error: "direction 必須為 1 或 -1" });
      }
      const currentId = findNextPrizeId(dataset.prizes, state.records, state.selectedPrizeId);
      nextPrizeId = selectAdjacentPrizeId(dataset.prizes, state.records, currentId, dir);
      if (!nextPrizeId) {
        return res.status(400).json({ ok: false, error: "目前沒有可選擇的未抽完獎項" });
      }
    } else {
      return res.status(400).json({ ok: false, error: "請提供 direction 或 prizeId" });
    }

    if (!canSelectNextPrize(res, nextPrizeId)) return;
    if (!persistState(res, { selectedPrizeId: nextPrizeId })) return;
    broadcastStateChange("select-prize");

    return res.json({
      ok: true,
      state: buildStageState()
    });
  });

  // 4. POST /api/admin/select-prize
  apiRouter.post("/admin/select-prize", (req, res) => {
    if (!canEditLottery(req, res)) return;
    const prizeId =
      req.body && typeof req.body.prizeId === "string" ? req.body.prizeId.trim() : "";
    if (!prizeId) {
      return res.status(400).json({ ok: false, error: "請提供 prizeId" });
    }

    const stats = getQuotaStats();
    const targetStat = stats.prizes.find(p => p.prizeId === prizeId);
    if (!targetStat) {
      return res.status(400).json({ ok: false, error: `找不到獎項：${prizeId}` });
    }
    if (targetStat.remaining <= 0) {
      return res.status(400).json({
        ok: false,
        error: `獎項「${targetStat.itemName}」已抽完，無法設為下一輪`
      });
    }

    if (!canSelectNextPrize(res, prizeId)) return;
    if (!persistState(res, { selectedPrizeId: prizeId })) return;
    broadcastStateChange("admin-select-prize");

    return res.json({
      ok: true,
      state: buildAdminState()
    });
  });

  // 5. POST /api/admin/void
  apiRouter.post("/admin/void", (req, res) => {
    if (!canEditLottery(req, res, { required: "void" })) return;
    const recordId =
      req.body && typeof req.body.recordId === "string" ? req.body.recordId.trim() : "";
    const selectForRedraw = Boolean(req.body && req.body.selectForRedraw);

    if (!recordId) {
      return res.status(400).json({ ok: false, error: "請提供 recordId" });
    }

    const result = voidWinnerRecord({
      records: state.records,
      recordId
    });

    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error });
    }

    const selectedPrizeId = selectForRedraw || state.selectedPrizeId === null
      ? result.prizeId
      : findNextPrizeId(dataset.prizes, result.records, state.selectedPrizeId);
    // The checkbox controls selection, not what the next draw will be.
    // Keeping the same prize can still mean a redraw. Keeping a different
    // prize must never trigger a spoken promise to redraw this one.
    const announceRedraw = selectedPrizeId === result.prizeId &&
      computeQuotaStats({ ...dataset, records: result.records }).prizes.some(
        prize => prize.prizeId === selectedPrizeId && prize.isRedraw);
    if (!persistState(res, { records: result.records, selectedPrizeId }, { audit: true })) return;
    if (announceRedraw && showState.avatar.enabled && !showState.video.active && showState.stageMode === "lottery") {
      const voidPreset = ttsModule.SOUNDBOARD_PRESETS.find(p => p.id === "void_redraw");
      void director.onVoid({
        kind: "void", clipKey: "soundboard_void_redraw",
        text: voidPreset ? voidPreset.text : "",
        expression: "pout",
        props: ["prop_void_sweat"],
        motionPreset: "void_shrug",
        silent: Boolean(showState.avatar.lotteryVoiceMuted)
      });
    }
    broadcastStateChange("void");

    return res.json({
      ok: true,
      voidedRecord: result.voidedRecord,
      state: buildAdminState()
    });
  });

  // 6. POST /api/admin/reset
  apiRouter.post("/admin/reset", (req, res) => {
    if (!canEditLottery(req, res, { required: "reset" })) return;
    if (!persistState(res, {
      records: [], rounds: [], legacyRecords: 0,
      retiredRequestHashes: [...state.retiredRequestHashes, ...state.rounds.map(round => digest(round.requestId))],
      selectedPrizeId: findNextPrizeId(dataset.prizes, [], null)
    }, { audit: true })) return;
    broadcastStateChange("reset");

    return res.json({
      ok: true,
      state: buildAdminState()
    });
  });

  // 7. GET /api/admin/csv/template/:kind
  apiRouter.get("/admin/csv/template/:kind", (req, res) => {
    const kind = String(req.params.kind || "").trim();
    if (!CSV_KINDS.has(kind)) {
      return res.status(400).json({ ok: false, error: `不支援的 CSV 範本類型：${kind}` });
    }

    const csvText = csvData.getTemplateCsv(kind);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${kind}_template.csv"`);
    return res.send(Buffer.from(csvText, "utf8"));
  });

  // 8. POST /api/admin/csv/validate
  apiRouter.post("/admin/csv/validate", (req, res) => {
    const kind = req.body && typeof req.body.kind === "string" ? req.body.kind.trim() : "";
    const csvText = req.body && typeof req.body.csvText === "string" ? req.body.csvText : "";

    if (!CSV_KINDS.has(kind)) {
      return res.status(400).json({ ok: false, error: `不支援的 CSV 類型：${kind}` });
    }

    const result = validateCsvCandidate(kind, csvText);
    let revision;
    if (result.ok) {
      if (kind !== "awards" && !lotteryFilesMatch(kind)) return rejectCsv(res);
      try { revision = csvRevision(kind, csvText); }
      catch { return rejectCsv(res); }
    }
    return res.json({
      ok: result.ok,
      csvRevision: revision,
      kind: result.kind,
      blockedByHistory: result.blockedByHistory,
      parseErrors: result.parseErrors,
      previewHeaders: result.previewHeaders,
      previewRows: result.previewRows,
      totalRowCount: result.totalRowCount,
      health: result.health
    });
  });

  // 9. POST /api/admin/csv/apply
  apiRouter.post("/admin/csv/apply", (req, res) => {
    const kind = req.body && typeof req.body.kind === "string" ? req.body.kind.trim() : "";
    const csvText = req.body && typeof req.body.csvText === "string" ? req.body.csvText : "";
    if (!CSV_KINDS.has(kind)) {
      return res.status(400).json({ ok: false, error: `不支援的 CSV 類型：${kind}` });
    }
    if (kind !== "awards" && !canEditLottery(req, res, { replacing: kind })) return;

    const result = validateCsvCandidate(kind, csvText);
    if (!result.ok) {
      let error = "CSV 驗證失敗，無法套用";
      if (result.blockedByHistory) {
        error = "已有開獎紀錄，不可覆蓋參加者名單或組別配額設定，請先重置所有抽獎紀錄後再上傳";
      } else if (result.parseErrors.length > 0) {
        error = result.parseErrors.join("；");
      } else if (result.health.errors.length > 0) {
        error = result.health.errors.join("；");
      }

      return res.status(400).json({
        ok: false,
        blockedByHistory: result.blockedByHistory,
        parseErrors: result.parseErrors,
        health: result.health,
        error
      });
    }

    try {
      if (staleEdit(req.body || {}) || req.body?.csvRevision !== csvRevision(kind, csvText)) {
        return rejectCsv(res);
      }
    } catch { return rejectCsv(res); }
    const targetFilePath = path.join(resolvedDataDir, `${kind}.csv`);
    const formattedCsv = formatRowsAsBomCsv(kind, result.parsedRows);
    if (kind === "awards") {
      try {
        help.writeFileAtomic(targetFilePath, formattedCsv);
      } catch {
        return res.status(503).json({ ok: false, error: "未能保存頒獎名單。" });
      }
      awardsDataset = {
        exists: true,
        rows: result.parsedRows,
        sections: result.parsedSections || [],
        errors: []
      };
      showState = showController.reconcileAwardStateWithSections(showState, awardsDataset.sections);
      showState.showSeq += 1;
      refreshAwardSpeech();
      broadcastStateChange("awards-csv-apply");
      return res.json({
        ok: true,
        state: buildAdminState()
      });
    }

    const candidate = {
      ...dataset,
      [kind === "pool_quotas" ? "poolQuotas" : kind]: result.parsedRows,
      errors: { ...dataset.errors, [kind]: [] },
      allErrors: [],
      ok: true
    };
    const selectedPrizeId = findNextPrizeId(
      candidate.prizes, state.records, state.records.length > 0 ? state.selectedPrizeId : null
    );
    const csv = { path: targetFilePath, content: formattedCsv };
    if (!persistState(res, { selectedPrizeId }, { csv }, candidate)) return;
    activeTtsService.invalidateIndex?.();
    broadcastStateChange("csv-apply");

    return res.json({
      ok: true,
      state: buildAdminState()
    });
  });

  // 10. GET /api/admin/export/csv
  apiRouter.get("/admin/export/csv", (req, res) => {
    if (lotteryStore.error) return res.status(503).json({ ok: false, error: lotteryStore.error });
    const csvContent = buildDownloadAuditCsv(state.records);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="lottery_audit_results.csv"');
    return res.send(Buffer.from(csvContent, "utf8"));
  });

  // 11. GET /api/admin/export/xlsx
  apiRouter.get("/admin/export/xlsx", (req, res) => {
    if (lotteryStore.error) return res.status(503).json({ ok: false, error: lotteryStore.error });
    const buffer = help.buildAuditXlsxBuffer(state.records);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", 'attachment; filename="lottery_audit_results.xlsx"');
    return res.send(buffer);
  });

  // Page changes have a separate revision from per-name highlights. A late
  // button press must not skip another page or exit the following section.
  function currentAwardRequest(req, res, fromStage = false) {
    const body = req.body || {};
    const { progress, pendingMode } = director.view();
    const revision = progress?.revision;
    const stale = body.expectedAwardRevision != null
      ? !revision || revision !== body.expectedAwardRevision
      : body.expectedShowSeq != null && body.expectedShowSeq !== showState.showSeq;
    if (fromStage && !isPrimaryStage(req)) {
      res.status(409).json({ ok: false, error: "只接受正式主投影翻頁" });
      return false;
    }
    if (awardsDataset.errors.length && req.path.endsWith("/navigate")) {
      res.status(409).json({ok:false,error:"頒獎名單待核對"});
      return false;
    }
    // A page change interrupts the speaking cue and drops its continuation.
    if (pendingMode) {
      const target = pendingMode === "manual" ? "手動聲卡" : "演出模式";
      res.status(409).json({ ok: false, error: "正在切換" + target + "，請待當句結束後再切換頒獎頁面" });
      return false;
    }
    if (!stale) return true;
    res.status(409).json({ ok: false, error: "舞台已改變，請核對最新一頁", state: fromStage ? buildStageState() : buildAdminState() });
    return false;
  }

  function sendVideoError(res, result) {
    const stale = typeof result.code === "string" && /^STALE_/i.test(result.code);
    const status = Number.isInteger(result.status) ? result.status : stale ? 409 : 400;
    return res.status(status).json({
      ok: false,
      ...(result.code ? { code: result.code } : {}),
      error: result.error,
      ...(status === 409 ? { state: buildAdminState() } : {})
    });
  }

  // 12. Award Presentation Endpoints
  apiRouter.post("/admin/awards/present", (req, res) => {
    if (!currentAwardRequest(req, res)) return;
    if (awardsDataset.errors.length) return res.status(409).json({ok:false,error:"頒獎名單待核對，請先修正或重新匯入"});
    const body = req.body || {};
    const playlist = getCurrentPlaylist();
    if (lotteryStore.active()) return res.status(409).json({ ok: false, error: "請先確認本輪揭曉完成" });
    const shouldPlayLinkedVideo = !body.displayOnly && (body.playLinkedVideo !== undefined
      ? Boolean(body.playLinkedVideo)
      : director.view().mode === "video" || showState.avatar.awardPresenterMode === "video");
    const result = showController.presentAwardWithLinkedVideo(
      showState,
      awardsDataset.sections,
      playlist,
      {
        sectionId: body.sectionId,
        skipCover: Boolean(body.skipCover),
        playLinkedVideo: shouldPlayLinkedVideo,
        videoMode: body.videoMode || "corner",
        expectedVideoCommandSeq: body.expectedVideoCommandSeq,
        expectedPlaybackRevision: body.expectedPlaybackRevision
      },
      { playbackRevision: director.view().playbackRevision }
    );
    if (!result.ok) return sendVideoError(res, result);
    showState = result.showState;
    director.page({ displayOnly: Boolean(body.displayOnly || body.playLinkedVideo === false || shouldPlayLinkedVideo) });
    broadcastStateChange("award-present");
    return res.json({ ok: true, state: buildAdminState() });
  });

  apiRouter.post("/admin/awards/navigate", (req, res) => {
    if (!currentAwardRequest(req, res)) return;
    const body = req.body || {};
    const result = showController.navigateAward(showState, awardsDataset.sections, {
      action: body.action,
      page: body.page
    });
    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error });
    }
    showState = result.showState;
    if (result.changed) {
      director.page({ displayOnly: body.displayOnly });
      broadcastStateChange("award-navigate");
    }
    return res.json({ ok: true, changed: Boolean(result.changed), state: buildAdminState() });
  });

  apiRouter.post("/stage/awards/navigate", (req, res) => {
    if (!currentAwardRequest(req, res, true)) return;
    const body = req.body || {};
    const action =
      body.action ||
      (Number(body.direction) > 0 ? "next" : Number(body.direction) < 0 ? "prev" : "advance");
    const result = showController.navigateAward(showState, awardsDataset.sections, {
      action,
      page: body.page
    });
    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error });
    }
    showState = result.showState;
    if (result.changed) {
      director.page({ displayOnly: body.displayOnly });
      broadcastStateChange("stage-award-navigate");
    }
    return res.json({ ok: true, changed: Boolean(result.changed), state: buildStageState() });
  });

  apiRouter.post("/admin/awards/exit", (req, res) => {
    if (!currentAwardRequest(req, res)) return;
    const stopVideo = Boolean(req.body && req.body.stopVideo);
    const result = showController.exitAward(showState);
    showState = result.showState;
    if (result.changed) director.exitAward();
    let changed = Boolean(result.changed);
    if (stopVideo && showState.video.active) {
      const stopped = showController.applyVideoControl(showState, getCurrentPlaylist(), { action: "stop" });
      if (stopped.ok) {
        showState = stopped.showState;
        changed = true;
      }
    }
    if (changed) {
      broadcastStateChange("award-exit");
    }
    return res.json({ ok: true, state: buildAdminState() });
  });

  apiRouter.post("/admin/awards/clear-presented", (req, res) => {
    showState = showController.clearPresentedAwards(showState);
    broadcastStateChange("award-clear-presented");
    return res.json({ ok: true, state: buildAdminState() });
  });

  // 13. Seamless Video Deck & Playlist Endpoints
  apiRouter.post("/admin/videos/control", (req, res) => {
    const playlist = getCurrentPlaylist();
    const result = showController.applyVideoControl(
      showState,
      playlist,
      req.body || {},
      { playbackRevision: director.view().playbackRevision }
    );
    if (!result.ok) return sendVideoError(res, result);
    // Check the resolved mode, including playlist defaults and next/prev.
    if (lotteryStore.active() && result.showState.video.active && result.showState.video.mode === "fullscreen") {
      return res.status(409).json({
        ok: false, code: "ROUND_ACTIVE", error: "請先完成本輪揭曉，再切換至全屏影片。"
      });
    }
    showState = result.showState;
    if (showState.video.active) {
      director.stop("影片播放中，結束後請手動繼續");
    }
    broadcastStateChange("video-control");
    return res.json({ ok: true, state: buildAdminState() });
  });

  apiRouter.post("/admin/videos/upload", (req, res) => {
    if (videoUploadInFlight) {
      req.resume();
      return res.status(409).json({
        ok: false, code: "UPLOAD_IN_PROGRESS", error: "目前已有影片正在上傳中，請稍候完成後再試。"
      });
    }
    const rawFilename = req.headers["x-file-name"] || req.query.filename || "";
    const sanitized = mediaStore.sanitizeVideoFilename(rawFilename);
    const targetPath = sanitized.ok && path.resolve(resolvedVideosDir, sanitized.filename);
    if (!sanitized.ok || isWindowsReservedFilename(sanitized.filename) || !strictlyInside(resolvedVideosDir, targetPath)) {
      req.resume();
      return res.status(400).json({ ok: false, error: sanitized.error || "無效的影片檔名" });
    }

    const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
    videoUploadInFlight = true;
    let lockReleased = false;
    const releaseUploadLock = () => {
      if (lockReleased) return;
      lockReleased = true;
      videoUploadInFlight = false;
    };
    let writeStream;
    try {
      activeVideoFs.mkdirSync(resolvedVideosDir, { recursive: true });
      writeStream = activeVideoFs.createWriteStream(tmpPath, { flags: "wx" });
    } catch (err) {
      releaseUploadLock();
      console.error("[video] 寫入影片檔案失敗", err);
      req.resume();
      return res.status(500).json({ ok: false, code: "VIDEO_WRITE_FAILED", error: "寫入影片檔案失敗" });
    }
    let receivedBytes = 0;
    let failed = false;
    let finished = false;
    let streamClosed = false;
    let ownsTmpFile = true;

    const failUpload = (statusCode, errorMsg, code) => {
      if (failed) return;
      failed = true;
      req.unpipe(writeStream);
      req.resume();
      const cleanup = async () => {
        try {
          if (ownsTmpFile) await unlinkFileWithRetry(tmpPath, videoRetry);
        } catch (err) {
          console.error("[video] 清理暫存檔失敗", err);
        } finally {
          releaseUploadLock();
        }
        if (!res.headersSent && !res.writableEnded) {
          if (statusCode === 413) res.setHeader("Connection", "close");
          res.status(statusCode).json({ ok: false, error: errorMsg, ...(code ? { code } : {}) });
        }
      };
      if (streamClosed || writeStream.closed) return cleanup();
      writeStream.once("close", cleanup);
      writeStream.destroy();
    };

    req.on("data", chunk => {
      if (failed) return;
      receivedBytes += chunk.length;
      if (receivedBytes > maxVideoUploadBytes) failUpload(413, "影片檔案超過 2GB 上限");
    });
    req.on("aborted", () => failUpload(499, "影片上傳已中斷"));
    req.on("close", () => {
      if (!req.complete && !finished && !failed) failUpload(499, "影片上傳已中斷");
    });
    req.on("error", err => {
      console.error("[video] 讀取上傳串流失敗", err);
      failUpload(400, "讀取上傳串流失敗", "VIDEO_UPLOAD_STREAM_ERROR");
    });
    writeStream.on("error", err => {
      if (err.code === "EEXIST") ownsTmpFile = false;
      console.error("[video] 寫入影片檔案失敗", err);
      failUpload(500, "寫入影片檔案失敗", "VIDEO_WRITE_FAILED");
    });

    writeStream.once("finish", () => { finished = true; });
    writeStream.once("close", async () => {
      streamClosed = true;
      if (failed || !finished) {
        if (!failed) releaseUploadLock();
        return;
      }
      if (receivedBytes <= 0) return failUpload(400, "上傳的影片內容為空");
      try {
        await renameFileWithWindowsRetry(tmpPath, targetPath, videoRetry);
      } catch (err) {
        console.error("[video] 儲存影片檔案失敗", err);
        return failUpload(500, "儲存影片檔案失敗", "VIDEO_SAVE_FAILED");
      }

      try {
        invalidateVideoCache();
        const currentPlaylist = getCurrentPlaylist();
        mediaConfig = mediaStore.saveMediaConfigAtomic(resolvedCacheDir, {
          items: currentPlaylist.map(item => ({
            filename: item.filename,
            title: item.title,
            defaultMode: item.defaultMode,
            defaultLoop: item.defaultLoop,
            defaultEndBehavior: item.defaultEndBehavior
          }))
        });
        showState.showSeq += 1;
        broadcastStateChange("video-upload");
        const state = buildAdminState();
        releaseUploadLock();
        if (!res.headersSent) {
          res.json({ ok: true, filename: sanitized.filename, sizeBytes: receivedBytes, state });
        }
      } catch (err) {
        console.error("[video] 儲存影片檔案失敗", err);
        releaseUploadLock();
        if (!res.headersSent) {
          res.status(500).json({ ok: false, code: "VIDEO_SAVE_FAILED", error: "儲存影片檔案失敗" });
        }
      }
    });

    req.pipe(writeStream);
  });

  apiRouter.put("/admin/videos/playlist", (req, res) => {
    const incomingItems = req.body && Array.isArray(req.body.items) ? req.body.items : null;
    if (!incomingItems) {
      return res.status(400).json({ ok: false, error: "請提供有效的 items 清單陣列" });
    }
    const { expectedShowSeq, expectedPlaylistRevision } = req.body;
    invalidateVideoCache();
    if (expectedShowSeq != null || expectedPlaylistRevision != null) {
      // Reconciliation can advance showSeq if the playing file vanished.
      const currentPlaylist = getCurrentPlaylist({ reconcile: false });
      const staleSeq = expectedShowSeq != null &&
        (!Number.isSafeInteger(expectedShowSeq) || expectedShowSeq !== showState.showSeq);
      const staleRevision = expectedPlaylistRevision != null &&
        (typeof expectedPlaylistRevision !== "string" ||
          expectedPlaylistRevision.trim() !== computePlaylistRevision(currentPlaylist));
      if (staleSeq || staleRevision) {
        return res.status(409).json({
          ok: false, code: "PLAYLIST_CHANGED",
          error: "影片播放清單已被其他操作更新，請重新核對最新清單後再儲存。",
          state: buildAdminState(currentPlaylist)
        });
      }
    }
    mediaConfig = mediaStore.saveMediaConfigAtomic(resolvedCacheDir, { items: incomingItems });
    const updatedPlaylist = getCurrentPlaylist();
    showState.showSeq += 1;
    broadcastStateChange("video-playlist-update");
    return res.json({ ok: true, playlistRevision: computePlaylistRevision(updatedPlaylist), state: buildAdminState(updatedPlaylist) });
  });

  apiRouter.delete("/admin/videos/:filename", (req, res) => {
    const validated = validateExactVideoFilename(req.params.filename);
    if (!validated.ok) return res.status(400).json(validated);
    const { filename } = validated;
    const targetPath = path.resolve(resolvedVideosDir, filename);
    if (!strictlyInside(resolvedVideosDir, targetPath)) {
      return res.status(400).json({ ok: false, error: "無效的影片檔名" });
    }
    const missing = () => res.status(404).json({ ok: false, error: `找不到影片檔案：${filename}` });
    let fileStat;
    try {
      fileStat = activeVideoFs.lstatSync(targetPath);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) return missing();
    } catch (err) {
      if (err.code === "ENOENT") return missing();
      console.error("[video] 讀取影片資訊失敗", err);
      return res.status(500).json({ ok: false, code: "VIDEO_STAT_FAILED", error: "讀取影片資訊失敗" });
    }

    const rawExpectedSize = req.query.expectedSizeBytes ?? req.body?.expectedSizeBytes;
    const rawExpectedMtime = req.query.expectedMtimeMs ?? req.body?.expectedMtimeMs;
    const hasExpectedSize = rawExpectedSize !== undefined && rawExpectedSize !== null && String(rawExpectedSize) !== "";
    const hasExpectedMtime = rawExpectedMtime !== undefined && rawExpectedMtime !== null && String(rawExpectedMtime) !== "";
    if (hasExpectedSize || hasExpectedMtime) {
      const expectedSize = hasExpectedSize ? Number(rawExpectedSize) : null;
      const expectedMtime = hasExpectedMtime ? Number(rawExpectedMtime) : null;
      const actualMtime = Math.round(fileStat.mtimeMs);
      if (
        (hasExpectedSize && (!Number.isFinite(expectedSize) || fileStat.size !== expectedSize)) ||
        (hasExpectedMtime && (!Number.isFinite(expectedMtime) || actualMtime !== expectedMtime))
      ) {
        invalidateVideoCache();
        return res.status(409).json({
          ok: false,
          code: "VIDEO_CHANGED",
          error: `影片「${filename}」在確認期間已被覆蓋或更新，已取消刪除。請核對最新清單後再操作。`,
          state: buildAdminState()
        });
      }
    }

    if (showState.video.active && showState.video.filename === filename) {
      const stopped = showController.applyVideoControl(showState, getCurrentPlaylist(), { action: "stop" });
      if (stopped.ok) showState = stopped.showState;
    }

    try {
      activeVideoFs.unlinkSync(targetPath);
    } catch (err) {
      console.error("[video] 刪除影片失敗", err);
      return res.status(500).json({ ok: false, code: "VIDEO_DELETE_FAILED", error: "刪除影片失敗" });
    }

    invalidateVideoCache();
    mediaConfig = mediaStore.saveMediaConfigAtomic(resolvedCacheDir, {
      items: (mediaConfig.items || []).filter(item => item.filename !== filename)
    });
    getCurrentPlaylist();
    showState.showSeq += 1;
    broadcastStateChange("video-delete");
    return res.json({ ok: true, state: buildAdminState() });
  });

  apiRouter.post("/stage/video-telemetry", (req, res) => {
    if (!isPrimaryStage(req)) {
      return res.status(409).json({ok:false, error:"只接受正式主投影回報"});
    }
    const result = showController.applyVideoTelemetry(showState, req.body || {});
    if (result.ignored === true) {
      return res.json({ ok: true, stateChanged: false, ignored: true });
    }
    showState = result.showState;
    broadcastSse("telemetry", showState.telemetry);
    if (result.stateChanged) {
      broadcastStateChange("video-ended");
    }
    return res.json({ ok: true, stateChanged: result.stateChanged });
  });

  // 14. AI MC Director, TTS Pre-bake & Fallback Audio Endpoints
  apiRouter.get("/admin/avatar/status", asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const health = await activeAvatarBridge.checkStatus({ force: Boolean(req.query.force) });
    return res.json({
      ok: true,
      live2dHealth: health,
      cacheCoverage: cacheCoverage()
    });
  }));

  apiRouter.post("/admin/avatar/control", asyncHandler(async (req, res) => {
    const body = req.body || {};
    const command = String(body.action || "").trim().toLowerCase();
    if (command === "play-recorded-clip") {
      res.set("X-Content-Type-Options", "nosniff");
      if (typeof body.clipId !== "string" || !body.clipId.trim()) {
        return res.status(400).json({ ok: false, code: "INVALID_CLIP_ID", error: "請指定預錄聲音" });
      }
      if (Object.hasOwn(body, "expectedPlaybackRevision") && body.expectedPlaybackRevision !== director.view().playbackRevision) {
        return res.status(409).json({ ok: false, code: "STALE_SPEECH", error: "播音狀態已改變，請核對後再播" });
      }
      const result = await director.playRecordedClip(body.clipId.trim());
      if (!result.ok) return res.status(result.status || 400).json(result);
      return res.json({ ...result, state: wantsStageView(req) ? buildStageState() : buildAdminState() });
    }
    if (command === "set-draw-key-lock") {
      if (typeof body.locked !== "boolean") {
        return res.status(400).json({ ok: false, error: "請指定舞台鍵盤鎖定狀態。" });
      }
      showState = showController.applyAvatarControl(showState, body).showState;
      broadcastStateChange(command);
      return res.json({ ok: true, drawKeyLocked: showState.drawKeyLocked, state: wantsStageView(req) ? buildStageState() : buildAdminState() });
    }
    if (rehearsal && !rehearsal.enableDevices && (
      ["refresh-devices", "set-devices", "calibrate", "reconnect-camera", "preload-tracking"].includes(command) ||
      (command === "set-mode" && ["face", "upper", "full"].includes(body.mode)))) {
      return res.status(409).json({ok:false, error:"隔離綵排未開放裝置，請用 -Rehearsal -EnableDevices 重新啟動"});
    }
    if (rehearsal?.demoVoices && body.voiceId === "female_warm") {
      return res.status(409).json({ok:false, error:"試聽包只提供活潑女聲及男聲，性格與情緒可獨立選擇"});
    }
    if (studioDisabled && (["set-mocap-config", "calibrate", "reconnect-camera", "retry-rig", "preload-tracking"].includes(command) ||
        (command === "set-mode" && ["face", "upper", "full"].includes(body.mode)))) {
      return res.status(409).json({ ok: false, error: "本場未啟用 Studio" });
    }
    if (awardsDataset.errors.length && director.view().segment === "award" &&
        ["read-from","resume","retry","skip"].includes(command)) {
      return res.status(409).json({ok:false, error:"頒獎名單已變更，請先修正或重新匯入"});
    }
    if (body.action === "refresh-pack") {
      const d = director.view();
      if (d.segment || d.active) return res.status(409).json({ ok: false, error: "請先完成環節並停聲再更新音庫" });
      await activeTtsService.refreshPacks?.();
      if (!activeTtsService.setPackChangeHandler) packChanged();
    } else {
      const result = director.control(body);
      if (!result.ok) return res.status(400).json(result);
    }
    return res.json({ ok: true, state: wantsStageView(req) ? buildStageState() : buildAdminState() });
  }));

  apiRouter.post("/admin/avatar/speak", asyncHandler(async (req, res) => {
    const body = req.body || {};
    if (showState.video.active) {
      return res.status(400).json({ ok: false, error: "目前正在播放影片，請先暫停或關閉影片後再使用 AI MC 播報" });
    }
    if (showState.avatar.mode === "manual" && showState.avatar.slotOverride === "hidden") {
      return res.status(400).json({
        ok: false,
        error: "目前 AI MC 站位為「暫時隱藏」，請先切回 AUTO 或其他顯示站位再進行播報"
      });
    }
    if (!showState.avatar.enabled) {
      return res.status(409).json({ ok: false, error: "緊急停止中，請先按獨立恢復鍵" });
    }

    // New consoles send the playback revision seen at key-down. Panic and
    // restore each invalidate earlier requests.
    if (Object.hasOwn(body, "expectedPlaybackRevision") &&
        body.expectedPlaybackRevision !== director.view().playbackRevision) {
      return res.status(409).json({ ok: false, code: "STALE_SPEECH", error: "播音狀態已改變，請核對後再播" });
    }
    const presetId = typeof body.presetId === "string" ? body.presetId.trim() : "";
    let clipKey = "";
    let text = "";
    let expression = "happy";
    let props = [];
    let motionPreset = "greet_wave";

    if (presetId) {
      const preset = ttsModule.SOUNDBOARD_PRESETS.find(p => p.id === presetId);
      if (!preset) {
        return res.status(400).json({ ok: false, error: `找不到快捷聲卡：${presetId}` });
      }
      clipKey = `soundboard_${preset.id}`;
      text = preset.text;
      expression = preset.expression || "happy";
      if (preset.id === "void_redraw") {
        props = ["prop_void_sweat"];
        motionPreset = "void_shrug";
      } else if (preset.id === "bonus_hype" || preset.id === "countdown") {
        props = ["prop_matsuri_fan"];
        motionPreset = "roof_open_hype";
      }
    } else {
      const rawText = String(body.text || "");
      if (rawText.length > MAX_SPEAK_RAW_TEXT_LENGTH) {
        return res.status(400).json({ ok: false, error: "單次臨時播報台詞內容過長，請縮減至 2000 字以內" });
      }
      text = ttsModule.sanitizeNonTieredText(rawText.trim());
      if (!text) {
        return res.status(400).json({ ok: false, error: "請輸入要由 AI MC 播報的台詞" });
      }
      if (text.length > 220) {
        return res.status(400).json({ ok: false, error: "單次臨時播報台詞請勿超過 220 字" });
      }
      expression = typeof body.expression === "string" ? body.expression : "happy";
      motionPreset = "congrats_bow";
    }

    const cueRes = await director.speak({
      kind: "insert",
      clipKey,
      text,
      expression,
      props,
      motionPreset,
      silent: false,
      synthesizeIfMissing: !offlinePlayback
    });
    if (!cueRes.ok) return res.status(409).json(cueRes);
    return res.json({
      ...cueRes, spokenText: text,
      state: wantsStageView(req) ? buildStageState() : buildAdminState()
    });
  }));

  apiRouter.post("/admin/avatar/prebake", asyncHandler(async (req, res) => {
    if (offlinePlayback) return res.status(409).json({ok:false, error:"離線播放中。請用「重新核對音庫」檢查本機檔案。"});
    if (prebakeInFlight) {
      return res.status(409).json({
        ok: false, code: "PREBAKE_IN_PROGRESS", error: "語音預熱正在進行中，請稍候完成後再操作。"
      });
    }
    prebakeInFlight = true;
    try {
      const body = req.body || {};
      const targetVoices = body.allVoices
        ? Object.keys(ttsModule.VOICE_PROFILES)
        : [showState.avatar.voiceId];
      const summary = await activeTtsService.prebakeDataset({
        voiceIds: targetVoices,
        awardsSections: awardsDataset.sections,
        prizes: dataset.prizes,
        concurrency: 3,
        force: Boolean(body.force),
        timeoutMs: 10000
      });
      return res.json({
        ok: summary.ok,
        summary,
        state: buildAdminState()
      });
    } catch (err) {
      console.error("[tts] 語音預熱失敗", err);
      return res.status(500).json({ ok: false, code: "PREBAKE_FAILED", error: "語音預熱失敗" });
    } finally {
      prebakeInFlight = false;
    }
  }));

  apiRouter.get("/avatar/audio/*", (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    const rawRel = String(req.params[0] || "");
    const parts = rawRel.split("/");
    const filename = parts.at(-1);
    const ext = path.extname(filename).toLowerCase();
    if (parts.some(invalidPathSegment) || ![".mp3", ".wav"].includes(ext) || !path.parse(filename).name.trim()) {
      return res.status(400).json({ ok: false, error: "無效的音訊路徑" });
    }
    const missing = () => res.status(404).json({ ok: false, error: "找不到對應的快取音訊檔" });
    let realTarget;
    try {
      let dir = path.resolve(activeTtsService.cacheDir);
      const isDirectory = name => {
        const stat = fs.lstatSync(name);
        return stat.isDirectory() && !stat.isSymbolicLink();
      };
      if (!isDirectory(dir)) return missing();
      const canonicalRoot = fs.realpathSync(dir);
      for (const part of parts.slice(0, -1)) {
        dir = path.join(dir, part);
        if (!isDirectory(dir)) return missing();
      }
      const target = path.join(dir, filename);
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink()) return missing();
      realTarget = fs.realpathSync(target);
      if (!strictlyInside(canonicalRoot, realTarget)) return missing();
    } catch {
      return missing();
    }
    res.type(ext === ".wav" ? "audio/wav" : "audio/mpeg");
    return res.sendFile(realTarget);
  });

  // 15. Operator recordings, scoped to this show's data directory.
  apiRouter.get("/recorded-clips", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, clips: getRecordedClips({ rescan: true }), limits: recordedClipsStore.limits });
  });

  apiRouter.post(CLIP_UPLOAD_PATH, asyncHandler(async (req, res) => {
    // The store destroys unfinished sources. Keep the HTTP socket alive for the error response.
    const source = new PassThrough({ highWaterMark: 64 * 1024 });
    const abort = err => source.destroy(err || new Error("Upload aborted"));
    try {
      const originalName = clipUploadField(req, "x-file-name", "filename", "INVALID_FILENAME");
      const label = clipUploadField(req, "x-clip-label", "label", "INVALID_INPUT");
      req.on("aborted", abort);
      req.on("error", abort);
      req.pipe(source);
      const clip = await recordedClipsStore.saveUpload({
        originalName, label, streamOrBuffer: source, maxBytes: DEFAULT_MAX_FILE_BYTES
      });
      res.status(201).json({ ok: true, clip, clips: clipsChanged("recorded-clip-upload") });
    } catch (err) {
      req.unpipe(source);
      source.destroy();
      req.resume();
      clipError(res, err);
    } finally {
      req.off("aborted", abort);
      req.off("error", abort);
    }
  }));

  apiRouter.delete("/recorded-clips/:id", asyncHandler(async (req, res) => {
    try {
      const { id, filename } = await recordedClipsStore.deleteClip(req.params.id);
      res.json({ ok: true, id, filename, clips: clipsChanged("recorded-clip-delete") });
    } catch (err) {
      clipError(res, err);
    }
  }));

  apiRouter.get("/recorded-clips/files/:filename", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Content-Type-Options", "nosniff");
    const missing = () => res.status(404).json({ ok: false, code: "NOT_FOUND", error: "Clip not found" });
    // Stage uses an opaque ID. Both paths go through the same file verification.
    let { filename } = req.params;
    if (/^clip_[a-f0-9]{16}$/.test(filename)) {
      const clip = getRecordedClips().find(c => c.id === filename) || recordedClipsStore.getClip(filename);
      if (!clip) return missing();
      filename = clip.filename;
    }
    const resolved = recordedClipsStore.resolveFileForServing(filename);
    if (!resolved.ok) {
      return res.status(resolved.status).json({ ok: false, code: resolved.code, error: resolved.error });
    }
    const ifRange = req.headers["if-range"];
    const effectiveRange = ifRange === undefined || ifRange.trim() === resolved.etag ? req.headers.range : undefined;
    const range = parseClipByteRange(effectiveRange, resolved.sizeBytes);
    if (!range.ok) return res.status(416).set(buildClipResponseHeaders({ contentRange: range.contentRange })).end();
    const headers = buildClipResponseHeaders({
      contentType: resolved.mime, contentLength: range.length, contentRange: range.contentRange, etag: resolved.etag
    });
    if (req.method === "HEAD") return res.status(range.status).set(headers).end();

    let fd, stream;
    try {
      fd = fs.openSync(resolved.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || Number(stat.size) !== resolved.sizeBytes) {
        throw new Error("Clip changed");
      }
      stream = fs.createReadStream(null, { fd, start: range.start, end: range.end, autoClose: true });
    } catch {
      if (fd !== undefined) fs.closeSync(fd);
      return missing();
    }
    res.writeHead(range.status, headers);
    res.once("close", () => stream.destroy());
    stream.once("error", err => res.destroy(err));
    stream.pipe(res);
  });

  // 16. Local CC0 SFX stinger endpoints (/api/sfx, /api/sfx/:name)
  mountSfxRoutes(apiRouter);

  // Unknown /api routes -> clean 404 JSON
  apiRouter.use((req, res) => {
    res.status(404).json({ ok: false, code: "NOT_FOUND", error: "找不到 API 路徑" });
  });

  app.use("/api", apiRouter);

  // Serve prize/static images and streamed videos explicitly from dataDir
  app.use("/server/data/img", express.static(path.join(resolvedDataDir, "img"), { setHeaders: setStaticMediaHeaders }));
  app.use("/server/data/videos", express.static(resolvedVideosDir, { setHeaders: setStaticMediaHeaders }));

  // Admin shortcut redirect
  app.get("/admin", (req, res) => {
    res.redirect(302, "/admin.html");
  });

  // Avoid noisy /favicon.ico 404s in Stage/Admin browser consoles
  app.get("/favicon.ico", (req, res) => {
    res.status(204).end();
  });

  // Serve root index.html cleanly
  app.get("/", (req, res, next) => {
    const primaryIndex = path.join(resolvedStaticDir, "index.html");
    if (fs.existsSync(primaryIndex)) {
      setHtmlHeaders(res, primaryIndex);
      return res.sendFile(primaryIndex);
    }
    if (!hasExplicitStaticDir) {
      const fallbackIndex = path.join(fallbackDistDir, "index.html");
      if (fs.existsSync(fallbackIndex)) {
        setHtmlHeaders(res, fallbackIndex);
        return res.sendFile(fallbackIndex);
      }
    }
    return next();
  });

  // Static files
  app.use(express.static(resolvedStaticDir, { setHeaders: setHtmlHeaders }));
  if (!hasExplicitStaticDir && fallbackDistDir !== resolvedStaticDir && fs.existsSync(fallbackDistDir)) {
    app.use(express.static(fallbackDistDir, { setHeaders: setHtmlHeaders }));
  }

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    res.set("X-Content-Type-Options", "nosniff");
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ ok: false, code: "INVALID_JSON", error: "無效的 JSON 請求內容" });
    }
    if (err?.type === "entity.too.large" || err?.status === 413 || err?.statusCode === 413) {
      return res.status(413).json({ ok: false, code: "PAYLOAD_TOO_LARGE", error: "請求內容過大" });
    }
    const status = [err?.status, err?.statusCode].find(value =>
      Number.isInteger(value) && value >= 400 && value < 500
    );
    if (status) {
      return res.status(status).json({ ok: false, code: "BAD_REQUEST", error: "無效的請求內容" });
    }
    console.error("[server] 未處理請求錯誤", err);
    return res.status(500).json({ ok: false, code: "INTERNAL_ERROR", error: "伺服器內部錯誤" });
  });

  // Optional file watcher for external edits on disk
  let watcher = null;
  if (watchFiles) {
    fs.mkdirSync(resolvedVideosDir, { recursive: true });
    const watchTargets = [
      path.join(resolvedDataDir, "participants.csv"),
      path.join(resolvedDataDir, "prizes.csv"),
      path.join(resolvedDataDir, "pool_quotas.csv"),
      path.join(resolvedDataDir, "awards.csv"),
      resolvedVideosDir
    ];

    watcher = chokidar.watch(watchTargets, {
      persistent: true,
      ignoreInitial: true,
      depth: 1,
      awaitWriteFinish: {
        stabilityThreshold: 300,
        pollInterval: 100
      }
    });

    watcher.on("error", err => {
      console.warn("檔案監聽暫時異常:", err?.message || err);
    });

    const handleExternalChange = filePath => {
      try {
        const resolvedPath = path.resolve(filePath);
        if (resolvedPath.startsWith(resolvedVideosDir + path.sep)) {
          if (mediaStore.isAllowedVideoFilename(path.basename(resolvedPath))) {
            invalidateVideoCache();
            getCurrentPlaylist();
            showState.showSeq += 1;
            broadcastStateChange("video-fs-change");
            console.log(`已偵測影片資料夾異動 (${path.basename(resolvedPath)})`);
          }
          return;
        }

        const baseName = path.basename(filePath).toLowerCase();
        if (baseName === "awards.csv") {
          const reloadedAwards = csvData.loadAwardsFile(resolvedDataDir);
          if (reloadedAwards.errors.length > 0 || !reloadedAwards.exists) {
            // A bad external edit must not let an obsolete queue read names.
            // Keep the last valid picture until the operator exits or repairs it.
            awardsDataset = { ...awardsDataset, errors: reloadedAwards.errors.length
              ? reloadedAwards.errors : ["頒獎名單檔案已移除，請重新匯入"] };
            showState.showSeq += 1;
            refreshAwardSpeech();
            broadcastStateChange("awards-review");
            return;
          }
          // The atomic write from /apply also triggers the watcher. Replaying
          // the same revision would cancel a freshly confirmed read-from cue.
          if (awardsDataset.exists && !awardsDataset.errors.length &&
              isDeepStrictEqual(awardsDataset.rows, reloadedAwards.rows)) return;
          awardsDataset = reloadedAwards;
          showState = showController.reconcileAwardStateWithSections(showState, awardsDataset.sections);
          showState.showSeq += 1;
          refreshAwardSpeech();
          broadcastStateChange("awards-fs-change");
          console.log(`已熱重載外部 awards.csv（${awardsDataset.sections.length} 個部分）`);
          return;
        }

        if (
          state.records.length > 0 &&
          (baseName === "participants.csv" || baseName === "pool_quotas.csv")
        ) {
          console.warn(`已有開獎紀錄，忽略外部變更 (${filePath})`);
          return;
        }
        const reloaded = csvData.loadDataFiles(resolvedDataDir);
        if (!reloaded.ok) {
          console.warn(`忽略無效外部 CSV 變更 (${filePath}): ${reloaded.allErrors.join("；")}`);
          return;
        }
        const validation = validateDataset({
          participants: reloaded.participants,
          prizes: reloaded.prizes,
          poolQuotas: reloaded.poolQuotas,
          existingRecords: state.records
        });
        if (!validation.ok) {
          console.warn(
            `外部 CSV 健康檢查未通過 (${filePath})，維持既有資料：${validation.errors.join("；")}`
          );
          return;
        }
        if (datasetFingerprint(reloaded) === datasetFingerprint(dataset)) {
          return;
        }
        if (lotteryStore.active() || lotteryStore.error) {
          console.warn("揭曉進行中或主檔待核對，未套用外部變更");
          return;
        }
        if (state.records.length > 0 &&
            (JSON.stringify(dataset.participants) !== JSON.stringify(reloaded.participants) ||
             JSON.stringify(dataset.poolQuotas) !== JSON.stringify(reloaded.poolQuotas))) {
          console.warn("已有開獎紀錄，未套用外部名單或配額變更");
          return;
        }
        const selectedPrizeId = findNextPrizeId(reloaded.prizes, state.records, state.selectedPrizeId);
        if (!persistState(null, { selectedPrizeId }, {}, reloaded)) return;
        activeTtsService.invalidateIndex?.();
        broadcastStateChange("csv-fs-change");
        console.log(`已熱重載外部 CSV 變更 (${filePath})，狀態版本更新至 v${state.version}`);
      } catch (err) {
        console.error(`熱重載外部檔案失敗 (${filePath}):`, err);
      }
    };

    watcher.on("change", handleExternalChange);
    watcher.on("add", handleExternalChange);
    watcher.on("unlink", filePath => {
      const resolvedPath = path.resolve(filePath);
      if (resolvedPath === path.join(resolvedDataDir, "awards.csv")) return handleExternalChange(filePath);
      if (resolvedPath.startsWith(resolvedVideosDir + path.sep)) {
        if (mediaStore.isAllowedVideoFilename(path.basename(resolvedPath))) {
          invalidateVideoCache();
          getCurrentPlaylist();
          showState.showSeq += 1;
          broadcastStateChange("video-fs-unlink");
        }
      }
    });
  }

  app.flushMirror = timeoutMs => lotteryStore.flushMirror(timeoutMs);
  let closePromise = null;
  app.closeWatcher = () => {
    closePromise ??= Promise.resolve().then(async () => {
      try {
        director.close();
        channel.close();
        activeTtsService.close?.();
        sseHub.close();
        const activeWatcher = watcher;
        watcher = null;
        try {
          await activeWatcher?.close();
        } catch (err) {
          console.error("[server] 關閉檔案監聽失敗", err);
        }
      } finally {
        await lotteryStore.closeMirror(2500);
      }
    });
    return closePromise;
  };

  return app;
}

function parseRunArgs(argv = []) {
  const positional = [];
  let mirrorDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? "");
    if (arg === "--mirror-dir") {
      if (i + 1 >= argv.length || String(argv[i + 1]).startsWith("--")) {
        throw new Error("--mirror-dir requires a directory path");
      }
      mirrorDir = String(argv[++i]);
    } else if (arg.startsWith("--mirror-dir=")) {
      mirrorDir = arg.slice("--mirror-dir=".length);
      if (!mirrorDir.trim()) throw new Error("--mirror-dir requires a directory path");
    } else {
      positional.push(argv[i]);
    }
  }
  return {
    devPort: positional[0],
    noOpen: positional[1],
    hostOverride: positional[2],
    mirrorDir: mirrorDir || (process.env.MIRROR_DIR ? String(process.env.MIRROR_DIR).trim() : null)
  };
}

function wireGracefulShutdown(server, app, {
  processRef = process, exit = code => process.exit(code), timeoutMs = 4000
} = {}) {
  let shuttingDown = false;
  function detach() {
    processRef.off("SIGINT", onSignal);
    processRef.off("SIGTERM", onSignal);
  }

  async function onSignal() {
    if (shuttingDown) return;
    shuttingDown = true;
    detach();
    const closeWatcherPromise = Promise.resolve(app.closeWatcher?.()).catch(err => {
      console.error("[server] 關閉監聽與備份鏡像失敗", err);
    });
    const serverClosed = new Promise(resolve => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
    let timer;
    try {
      await Promise.race([
        Promise.allSettled([closeWatcherPromise, serverClosed]),
        new Promise(resolve => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
    exit(0);
  }

  processRef.on("SIGINT", onSignal);
  processRef.on("SIGTERM", onSignal);
  server.once("close", detach);
  return { shutdown: onSignal, detach };
}

function run(...args) {
  const parsed =
    args.length === 1 && typeof args[0] === "object" && args[0] !== null && !Array.isArray(args[0])
      ? args[0]
      : parseRunArgs(args);
  let port = process.env.PORT || 18888;
  if (parsed.devPort !== undefined && parsed.devPort !== null && String(parsed.devPort).trim() !== "") {
    port = parsed.devPort;
  }

  let openBrowser = true;
  if (parsed.noOpen !== undefined && parsed.noOpen !== null) {
    openBrowser = String(parsed.noOpen).toLowerCase() !== "n" && parsed.noOpen !== false;
  }
  if (process.env.NO_OPEN === "1" || process.env.NO_OPEN === "true") {
    openBrowser = false;
  }

  const host = resolveBindHost(parsed.hostOverride);
  const app = createApp({ bindHost: host, watchFiles: true, mirrorDir: parsed.mirrorDir || null });
  const server = app.listen(port, host, () => {
    const address = server.address();
    const listeningPort = typeof address === "object" && address ? address.port : port;
    const isWildcard = host === "0.0.0.0" || host === "::";
    const displayHost = isWildcard ? "127.0.0.1" : (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);
    const lanNote = isWildcard ? ` (LAN http://${getLocalIP()}:${listeningPort})` : "";
    console.log(`lottery server listening at http://${displayHost}:${listeningPort}${lanNote}`);
    if (openBrowser) {
      Promise.resolve(opn(`http://${displayHost}:${listeningPort}`)).catch(() => {});
    }
  });

  server.on("close", () => {
    app.closeWatcher().catch(() => {});
  });
  wireGracefulShutdown(server, app);

  return server;
}

if (require.main === module) {
  run(parseRunArgs(process.argv.slice(2)));
}

module.exports = {
  neutralizeCsvFormulaCell,
  buildDownloadAuditCsv,
  createSseHub,
  isWindowsReservedFilename,
  validateExactVideoFilename,
  renameFileWithWindowsRetry,
  unlinkFileWithRetry,
  createApp,
  wireGracefulShutdown,
  run,
  parseRunArgs,
  MAX_SPEAK_RAW_TEXT_LENGTH,
  cryptoRandomFloat,
  isAllowedHostHeader,
  isAllowedCorsOrigin,
  resolveBindHost
};
