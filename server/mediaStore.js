const fs = require("fs");
const path = require("path");
const { writeFileAtomic } = require("./help");
const { sanitizeNonTieredText } = require("./speechPlan");

const MEDIA_CONFIG_FILENAME = "media_config.json";
const VIDEO_MIME_BY_EXT = Object.freeze({
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".m4v": "video/x-m4v"
});
const ALLOWED_VIDEO_EXTENSIONS = new Set(Object.keys(VIDEO_MIME_BY_EXT));
const VALID_VIDEO_MODES = new Set(["fullscreen", "corner"]);
const VALID_END_BEHAVIORS = new Set(["auto-hide", "hold-frame"]);
const MAX_VIDEO_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2GB safety cap

function createDefaultMediaConfig() {
  return {
    items: []
  };
}

function normalizeVideoMode(mode, fallback = "fullscreen") {
  const val = String(mode ?? "").trim().toLowerCase();
  return VALID_VIDEO_MODES.has(val) ? val : fallback;
}

function normalizeEndBehavior(behavior, fallback = "auto-hide") {
  const val = String(behavior ?? "").trim().toLowerCase();
  return VALID_END_BEHAVIORS.has(val) ? val : fallback;
}

function sanitizeVideoLabel(rawLabel, fallback = "活動影片") {
  const label = String(rawLabel ?? "").trim();
  if (!label) return fallback;
  // Underscores are word characters in JS, so handle filename boundaries explicitly.
  const names = [];
  const stripped = label
    .replace(/(?<![a-z0-9])(?:grand[ \t_]+(?:hyatt|seiko|cinema|plaza|lisboa)|small[ \t_]+world|large[ \t_]+bag|medium[ \t_]+roast)(?![a-z0-9])|精選禮品|\uE001/gi,
      name => "\uE001" + (names.push(name) - 1) + "\uE001")
    .replace(/(?<![a-z0-9])(?:ticket[\s_-]*(?:no|number|id)|participant[\s_-]*id|winner[\s_-]*quota|allowed[\s_-]*tiers?|pool[\s_-]*id)(?![a-z0-9])(?:[\s_:=＃#：-]+[a-z0-9]+)?/gi, "")
    .replace(/(?<![a-z0-9])(?:pool|tier|quota)(?:\s*[:=＃#：]\s*[a-z0-9]+|[\s_-]+(?:[a-z]|\d+))(?![a-z0-9])/gi, "")
    .replace(/(?<![a-z0-9])(?:ft|pt|guest|tier|pool|quota)(?![a-z0-9])/gi, "");
  const cleaned = sanitizeNonTieredText(stripped)
    .replace(/精選禮品/g, "")
    .replace(/\uE001(\d+)\uE001/g, (_, index) => names[index])
    .replace(/([\s_-])[\s_-]+/g, "$1")
    .replace(/^[\s_-]|[\s_-]$/g, "");
  return cleaned && cleaned !== "精選禮品" ? cleaned : fallback;
}

function defaultTitleFromFilename(filename) {
  const base = path.basename(String(filename || ""));
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  return sanitizeVideoLabel(stem);
}

function isReservedWindowsDeviceName(filename) {
  return typeof filename === "string" &&
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(filename.split(".", 1)[0].replace(/ +$/, ""));
}

function validateExistingVideoFilename(name) {
  if (typeof name !== "string" || !name.trim() || /[\u0000-\u001f\u007f\\/<>:"|?*]/.test(name) ||
      name.includes("..") || path.basename(name) !== name || name.startsWith(".") || /[. ]$/.test(name)) {
    return { ok: false, error: "無效的影片檔名" };
  }
  if (isReservedWindowsDeviceName(name) || isReservedWindowsDeviceName(name.trim())) {
    return { ok: false, error: "Windows 保留裝置名稱" };
  }
  const ext = path.extname(name).toLowerCase();
  if (!ALLOWED_VIDEO_EXTENSIONS.has(ext) || !name.slice(0, -ext.length).trim()) {
    return { ok: false, error: "影片檔名或格式無效" };
  }
  return { ok: true, filename: name };
}

function isAllowedVideoFilename(filename) {
  return validateExistingVideoFilename(filename).ok;
}

/**
 * Sanitize an incoming upload filename into a safe single-segment filename.
 * Preserves Traditional Chinese / Unicode characters while stripping path traversal and illegal OS chars.
 */
function sanitizeVideoFilename(rawName) {
  let decoded = String(rawName ?? "").trim();
  if (!decoded) {
    return { ok: false, error: "影片檔名不可為空" };
  }
  try {
    decoded = decodeURIComponent(decoded);
  } catch (_) {
    // Keep original string if not URI-encoded
  }

  if (decoded.includes("\0") || decoded.includes("..")) {
    return { ok: false, error: "無效的影片檔名" };
  }

  // Strip any path prefixes (both Windows and POSIX, e.g. C:\fakepath\...)
  const segments = decoded.split(/[\\/]/).filter(Boolean);
  const base = segments.length > 0 ? segments[segments.length - 1] : "";
  if (!base || base === "." || base === ".." || base.includes("..")) {
    return { ok: false, error: "無效的影片檔名" };
  }

  // Replace Windows-illegal characters & control chars
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned || cleaned.startsWith(".")) {
    return { ok: false, error: "影片檔名格式無效" };
  }

  if (isReservedWindowsDeviceName(cleaned)) {
    return { ok: false, error: "Windows 保留裝置名稱" };
  }
  const ext = path.extname(cleaned).toLowerCase();
  if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      error: `不支援的影片格式「${ext || "(無副檔名)"}」，僅支援 ${Array.from(ALLOWED_VIDEO_EXTENSIONS).join(" / ")}`
    };
  }

  const stem = cleaned.slice(0, -ext.length).trim().replace(/[. ]+$/, "");
  if (!stem) {
    return { ok: false, error: "影片檔名不可僅包含副檔名" };
  }

  const safeStem = stem.slice(0, 140).trim().replace(/[. ]+$/, "");
  if (!safeStem || isReservedWindowsDeviceName(safeStem)) {
    return { ok: false, error: "Windows 保留裝置名稱" };
  }
  return validateExistingVideoFilename(safeStem + ext);
}

function getVideoContentType(filename) {
  return typeof filename === "string" ? VIDEO_MIME_BY_EXT[path.extname(filename).toLowerCase()] ?? null : null;
}

function buildVideoResponseHeaders({ contentType, contentLength, contentRange = null } = {}) {
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Accept-Ranges": "bytes"
  };
  if (typeof contentType === "string" && contentType.trim()) headers["Content-Type"] = contentType;
  if (Number.isSafeInteger(contentLength) && contentLength >= 0) headers["Content-Length"] = String(contentLength);
  if (typeof contentRange === "string" && contentRange.trim()) headers["Content-Range"] = contentRange;
  return headers;
}

function parseVideoByteRange(rangeHeader, totalSize) {
  if (!Number.isSafeInteger(totalSize) || totalSize < 0) {
    return { ok: false, status: 416, contentRange: "bytes */0", error: "無效的檔案大小" };
  }
  const last = totalSize - 1;
  if (rangeHeader == null || String(rangeHeader).trim() === "") {
    return { ok: true, partial: false, status: 200, start: 0, end: last, length: totalSize, contentRange: null };
  }
  const invalid = { ok: false, status: 416, contentRange: `bytes */${totalSize}`, error: "無效的影片位元組範圍" };
  const match = typeof rangeHeader === "string" && /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || !totalSize) return invalid;
  const [, left, right] = match;
  let start;
  let end = last;
  if (!left) {
    const suffix = Number(right);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return invalid;
    start = Math.max(0, totalSize - suffix);
  } else {
    start = Number(left);
    if (!Number.isSafeInteger(start)) return invalid;
    if (right) {
      const requestedEnd = Number(right);
      if (!Number.isSafeInteger(requestedEnd)) return invalid;
      end = Math.min(requestedEnd, last);
    }
    if (start > end) return invalid;
  }
  return { ok: true, partial: true, status: 206, start, end, length: end - start + 1,
    contentRange: `bytes ${start}-${end}/${totalSize}` };
}

function resolveCanonicalVideosDir(videosDir) {
  if (typeof videosDir !== "string" || !videosDir.trim() || /^[\\/]{2}/.test(videosDir)) return null;
  try {
    const resolved = path.resolve(videosDir);
    const stat = fs.lstatSync(resolved);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const real = fs.realpathSync.native(resolved);
    return /^[\\/]{2}/.test(real) ? null : real;
  } catch {
    return null;
  }
}

function isWithinCanonicalDir(root, candidate) {
  if (process.platform === "win32") {
    root = root.toLowerCase();
    candidate = candidate.toLowerCase();
  }
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative) && path.dirname(candidate) === root;
}

// Both callers validate the single filename before any filesystem access.
function inspectVideoFile(realRoot, filename) {
  const missing = { ok: false, status: 404, error: "無效或不存在的影片檔案" };
  try {
    const fullPath = path.join(realRoot, filename);
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink() || !stat.isFile() || !(stat.size >= 0)) return missing;
    if (stat.size > MAX_VIDEO_UPLOAD_BYTES) return { ok: false, status: 413, error: "影片檔案過大" };
    const filePath = fs.realpathSync.native(fullPath);
    if (!isWithinCanonicalDir(realRoot, filePath)) return missing;
    return { ok: true, filename, filePath, sizeBytes: stat.size, mtimeMs: Math.round(stat.mtimeMs),
      contentType: getVideoContentType(filename) };
  } catch {
    return missing;
  }
}

function resolveSafeVideoFile(videosDir, filename) {
  const checked = validateExistingVideoFilename(filename);
  if (!checked.ok) return { ok: false, status: 400, error: checked.error };
  const realRoot = resolveCanonicalVideosDir(videosDir);
  if (!realRoot) return { ok: false, status: 404, error: "找不到影片資料夾" };
  return inspectVideoFile(realRoot, checked.filename);
}

function scanVideoFiles(videosDir) {
  const realRoot = resolveCanonicalVideosDir(videosDir);
  if (!realRoot) return [];
  let entries;
  try {
    entries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch (err) {
    console.warn(`掃描影片資料夾失敗 (${videosDir}):`, err.message);
    return [];
  }

  const files = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink?.() || !entry.isFile()) continue;
    const filename = entry.name;
    if (filename.startsWith(".") || filename.endsWith(".tmp")) continue;
    if (!isAllowedVideoFilename(filename)) continue;
    const file = inspectVideoFile(realRoot, filename);
    if (file.ok) files.push({ filename, sizeBytes: file.sizeBytes, mtimeMs: file.mtimeMs });
  }

  files.sort((a, b) =>
    a.filename.localeCompare(b.filename, undefined, { numeric: true, sensitivity: "base" }) ||
    (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0)
  );
  return files;
}

function normalizeConfigEntry(entry) {
  const filename = entry?.filename;
  if (!isAllowedVideoFilename(filename)) return null;
  const title = sanitizeVideoLabel(entry?.title, defaultTitleFromFilename(filename));
  return {
    filename,
    title,
    defaultMode: normalizeVideoMode(entry?.defaultMode, "fullscreen"),
    defaultLoop: Boolean(entry?.defaultLoop),
    defaultEndBehavior: normalizeEndBehavior(entry?.defaultEndBehavior, "auto-hide")
  };
}

function loadMediaConfig(cacheDir) {
  const configPath = path.join(cacheDir, MEDIA_CONFIG_FILENAME);
  try {
    const stat = fs.lstatSync(configPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      console.warn("略過非一般檔案的影片設定", configPath);
      return createDefaultMediaConfig();
    }
    const raw = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    const items = [];
    const seen = new Set();
    if (Array.isArray(parsed?.items)) {
      for (const rawItem of parsed.items) {
        const normalized = normalizeConfigEntry(rawItem);
        if (normalized && !seen.has(normalized.filename)) {
          seen.add(normalized.filename);
          items.push(normalized);
        }
      }
    }
    return { items };
  } catch (err) {
    if (err.code !== "ENOENT") console.warn(`讀取 ${configPath} 失敗，改用預設影片設定：${err.message}`);
    return createDefaultMediaConfig();
  }
}

function saveMediaConfigAtomic(cacheDir, config) {
  const items = [];
  const seen = new Set();
  if (Array.isArray(config?.items)) {
    for (const rawItem of config.items) {
      const normalized = normalizeConfigEntry(rawItem);
      if (normalized && !seen.has(normalized.filename)) {
        seen.add(normalized.filename);
        items.push(normalized);
      }
    }
  }
  const configPath = path.join(cacheDir, MEDIA_CONFIG_FILENAME);
  writeFileAtomic(configPath, `${JSON.stringify({ items }, null, 2)}\n`);
  return { items };
}

function buildVideoUrl(filename) {
  return `/server/data/videos/${encodeURIComponent(filename)}`;
}

function buildVideoPlaylistFromFiles(diskFiles, mediaConfig = createDefaultMediaConfig()) {
  const files = Array.isArray(diskFiles) ? diskFiles : [];
  const diskMap = new Map(files.map(file => [file.filename, file]));
  const result = [];
  const used = new Set();

  for (const cfg of mediaConfig?.items || []) {
    const disk = diskMap.get(cfg.filename);
    if (!disk || used.has(cfg.filename)) continue;
    used.add(cfg.filename);
    result.push({
      filename: disk.filename,
      title: sanitizeVideoLabel(cfg.title, defaultTitleFromFilename(disk.filename)),
      url: buildVideoUrl(disk.filename),
      sizeBytes: disk.sizeBytes,
      mtimeMs: disk.mtimeMs,
      defaultMode: normalizeVideoMode(cfg.defaultMode, "fullscreen"),
      defaultLoop: Boolean(cfg.defaultLoop),
      defaultEndBehavior: normalizeEndBehavior(cfg.defaultEndBehavior, "auto-hide")
    });
  }

  for (const disk of files) {
    if (used.has(disk.filename)) continue;
    used.add(disk.filename);
    result.push({
      filename: disk.filename,
      title: defaultTitleFromFilename(disk.filename),
      url: buildVideoUrl(disk.filename),
      sizeBytes: disk.sizeBytes,
      mtimeMs: disk.mtimeMs,
      defaultMode: "fullscreen",
      defaultLoop: false,
      defaultEndBehavior: "auto-hide"
    });
  }

  return result;
}

function buildVideoPlaylist(videosDir, mediaConfig = createDefaultMediaConfig()) {
  return buildVideoPlaylistFromFiles(scanVideoFiles(videosDir), mediaConfig);
}

/**
 * Bounded playlist cache for watched directories (watchFiles === true).
 * Callers must call invalidate() BEFORE rebuilding/saving config on mutations
 * or filesystem watcher events. A bounded maxAgeMs fallback still rescans
 * periodically in case an OS watcher event was dropped or delayed.
 */
function createVideoPlaylistCache({
  videosDir,
  maxAgeMs = 15000,
  now = Date.now,
  scan = scanVideoFiles
} = {}) {
  const ttlMs = Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : 15000;
  let diskFiles = null;
  let scannedAt = 0;
  let lastSignature = null;
  let cachedPlaylist = null;
  let scanCount = 0;
  let generation = 0;
  let activeMutations = 0;

  function invalidate() {
    generation++;
    diskFiles = null;
    scannedAt = 0;
    lastSignature = null;
    cachedPlaylist = null;
  }

  return {
    get(mediaConfig = createDefaultMediaConfig()) {
      const t = now();
      const genBefore = generation;
      const rescan = activeMutations > 0 || diskFiles === null || t < scannedAt || t - scannedAt >= ttlMs;
      const files = rescan ? scan(videosDir) : diskFiles;
      if (rescan) scanCount++;
      const signature = JSON.stringify(mediaConfig?.items || []);
      if (!rescan && cachedPlaylist && signature === lastSignature) return cachedPlaylist;

      const playlist = Object.freeze(buildVideoPlaylistFromFiles(files, mediaConfig).map(Object.freeze));
      if (activeMutations === 0 && generation === genBefore) {
        diskFiles = files;
        if (rescan) scannedAt = t;
        lastSignature = signature;
        cachedPlaylist = playlist;
      }
      return playlist;
    },
    invalidate,
    beginMutation() {
      activeMutations++;
      let finished = false;
      return function finish() {
        if (finished) return;
        finished = true;
        activeMutations--;
        invalidate();
      };
    },
    getStats() {
      return { scanCount, cached: diskFiles !== null, scannedAt, generation, activeMutations };
    }
  };
}

module.exports = {
  VIDEO_MIME_BY_EXT,
  getVideoContentType,
  buildVideoResponseHeaders,
  parseVideoByteRange,
  resolveSafeVideoFile,
  sanitizeVideoLabel,
  MEDIA_CONFIG_FILENAME,
  ALLOWED_VIDEO_EXTENSIONS,
  VALID_VIDEO_MODES,
  VALID_END_BEHAVIORS,
  MAX_VIDEO_UPLOAD_BYTES,
  createDefaultMediaConfig,
  normalizeVideoMode,
  normalizeEndBehavior,
  defaultTitleFromFilename,
  isReservedWindowsDeviceName,
  validateExistingVideoFilename,
  isAllowedVideoFilename,
  sanitizeVideoFilename,
  scanVideoFiles,
  loadMediaConfig,
  saveMediaConfigAtomic,
  buildVideoUrl,
  buildVideoPlaylistFromFiles,
  buildVideoPlaylist,
  createVideoPlaylistCache
};
