const fs = require("fs");
const path = require("path");
const { writeFileAtomic } = require("./help");

const MEDIA_CONFIG_FILENAME = "media_config.json";
const ALLOWED_VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov", ".m4v"]);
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

function defaultTitleFromFilename(filename) {
  const base = path.basename(String(filename || ""));
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  return stem.trim() || base;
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

  if (decoded.includes("..")) {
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

function scanVideoFiles(videosDir) {
  if (!videosDir || !fs.existsSync(videosDir)) {
    return [];
  }
  let entries;
  try {
    entries = fs.readdirSync(videosDir, { withFileTypes: true });
  } catch (err) {
    console.warn(`掃描影片資料夾失敗 (${videosDir}):`, err.message);
    return [];
  }

  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filename = entry.name;
    if (filename.startsWith(".") || filename.endsWith(".tmp")) continue;
    if (!isAllowedVideoFilename(filename)) continue;
    const fullPath = path.join(videosDir, filename);
    try {
      const stat = fs.statSync(fullPath);
      files.push({
        filename,
        sizeBytes: stat.size,
        mtimeMs: Math.round(stat.mtimeMs)
      });
    } catch (_) {
      // Ignore vanished file
    }
  }

  files.sort((a, b) =>
    a.filename.localeCompare(b.filename, undefined, { numeric: true, sensitivity: "base" })
  );
  return files;
}

function normalizeConfigEntry(entry) {
  const filename = entry?.filename;
  if (!isAllowedVideoFilename(filename)) return null;
  const title = String(entry?.title ?? "").trim() || defaultTitleFromFilename(filename);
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
  if (!fs.existsSync(configPath)) {
    return createDefaultMediaConfig();
  }
  try {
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
    console.warn(`讀取 ${configPath} 失敗，改用預設影片設定：${err.message}`);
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
      title: cfg.title || defaultTitleFromFilename(disk.filename),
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
  let lastConfig = null;
  let cachedPlaylist = null;
  let scanCount = 0;

  return {
    get(mediaConfig = createDefaultMediaConfig()) {
      const t = now();
      if (diskFiles === null || t - scannedAt >= ttlMs) {
        diskFiles = scan(videosDir);
        scannedAt = t;
        scanCount += 1;
        lastConfig = null;
        cachedPlaylist = null;
      }
      if (cachedPlaylist === null || lastConfig !== mediaConfig) {
        lastConfig = mediaConfig;
        cachedPlaylist = buildVideoPlaylistFromFiles(diskFiles, mediaConfig);
      }
      return cachedPlaylist;
    },
    invalidate() {
      diskFiles = null;
      scannedAt = 0;
      lastConfig = null;
      cachedPlaylist = null;
    },
    getStats() {
      return { scanCount, cached: diskFiles !== null, scannedAt };
    }
  };
}

module.exports = {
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
