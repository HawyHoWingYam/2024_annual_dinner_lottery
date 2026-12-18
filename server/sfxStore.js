"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { audioInfo } = require("./audioFormat");
const express = require("express");

const DEFAULT_SFX_DIR = path.resolve(__dirname, "assets", "sfx");
const MAX_SFX_BYTES = 4 * 1024 * 1024;
const SFX_MIME = Object.freeze({
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg"
});
const SFX_CATALOG = Object.freeze([
  "roof_open.wav",
  "rain_swoosh.wav",
  "winner_reveal.wav",
  "award_chime.wav"
]);
const SAFE_SFX_NAME = /^[a-z0-9][a-z0-9_-]{0,63}\.(wav|mp3|ogg)$/i;
const SAFE_SFX_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function normalizeSfxName(rawName) {
  if (typeof rawName !== "string") return null;
  if (/[\x00-\x1f\x7f]/.test(rawName)) return null;
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    return null;
  }
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(trimmed.split(".")[0])) return null;
  if (SAFE_SFX_NAME.test(trimmed)) return trimmed;
  if (SAFE_SFX_ID.test(trimmed)) return trimmed + ".wav";
  return null;
}

function hasAudioHeaderBytes(buf, ext) {
  if (ext === ".wav") return buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" &&
    buf.toString("latin1", 8, 12) === "WAVE";
  if (ext === ".mp3") return buf.length >= 3 && (buf.toString("latin1", 0, 3) === "ID3" ||
    (buf[0] === 255 && (buf[1] & 224) === 224));
  return ext === ".ogg" && buf.length >= 4 && buf.toString("latin1", 0, 4) === "OggS";
}

function directory(sfxDir) {
  if (typeof sfxDir !== "string" || !sfxDir.trim()) return null;
  try {
    const root = path.resolve(sfxDir);
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const realRoot = fs.realpathSync(root);
    return { realRoot, entries: fs.readdirSync(realRoot) };
  } catch {
    return null;
  }
}

function readBounded(fd, limit) {
  const bytes = Buffer.alloc(limit);
  let offset = 0;
  while (offset < limit) {
    const n = fs.readSync(fd, bytes, offset, limit - offset, offset);
    if (!n) break;
    offset += n;
  }
  return bytes.subarray(0, offset);
}

function validFile(stat) {
  return stat.isFile() && stat.size > 0 && stat.size <= MAX_SFX_BYTES;
}

function inspectEntry(realRoot, actualName, full) {
  const invalid = { ok: false, status: 404, error: "音效檔無效或超出大小限制" };
  if (!SAFE_SFX_NAME.test(actualName) || normalizeSfxName(actualName) !== actualName) return invalid;
  const ext = path.extname(actualName).toLowerCase();
  if (!Object.hasOwn(SFX_MIME, ext)) return invalid;
  const target = path.join(realRoot, actualName);
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !validFile(stat)) return invalid;
    const realTarget = fs.realpathSync(target);
    const child = path.relative(realRoot, realTarget);
    if (process.platform === "win32" ? child.toLowerCase() !== actualName.toLowerCase() : child !== actualName) {
      return invalid;
    }
    const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = fs.fstatSync(fd);
      if (!validFile(opened) || opened.size !== stat.size ||
          (stat.ino > 0 && opened.ino > 0 && (stat.dev !== opened.dev || stat.ino !== opened.ino))) return invalid;
      // One extra byte detects growth without allowing an unbounded read.
      const buffer = readBounded(fd, full ? opened.size + 1 : 12);
      if ((full && buffer.length !== opened.size) || !hasAudioHeaderBytes(buffer, ext)) return invalid;
      const result = { ok: true, filename: actualName, filePath: realTarget, mime: SFX_MIME[ext], size: opened.size };
      if (full) result.buffer = buffer;
      return result;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { ok: false, status: 404, error: "找不到指定音效檔" };
  }
}

function lookupSfx(rawName, sfxDir, full) {
  const dir = directory(sfxDir);
  if (!dir) return { ok: false, status: 404, error: "找不到音效目錄" };
  const filename = normalizeSfxName(rawName);
  if (!filename) return { ok: false, status: 400, error: "無效的音效檔案名稱" };
  if (dir.entries.includes(filename)) return inspectEntry(dir.realRoot, filename, full);
  const folded = filename.toLowerCase();
  const matches = dir.entries.filter(name => name.toLowerCase() === folded);
  if (matches.length !== 1) return { ok: false, status: 404, error: "找不到指定音效檔" };
  return inspectEntry(dir.realRoot, matches[0], full);
}

function resolveSfxFile(rawName, sfxDir = DEFAULT_SFX_DIR) {
  return lookupSfx(rawName, sfxDir, false);
}

function readVerifiedSfxFile(rawName, sfxDir = DEFAULT_SFX_DIR) {
  return lookupSfx(rawName, sfxDir, true);
}

function listSfxFiles(sfxDir = DEFAULT_SFX_DIR) {
  const dir = directory(sfxDir);
  if (!dir) return [];
  const items = [];
  for (const name of dir.entries.sort()) {
    const resolved = inspectEntry(dir.realRoot, name, false);
    if (!resolved.ok) continue;
    items.push({
      id: path.basename(resolved.filename, path.extname(resolved.filename)),
      filename: resolved.filename,
      mime: resolved.mime,
      size: resolved.size,
      url: "/api/sfx/" + encodeURIComponent(resolved.filename)
    });
  }
  return items;
}

function verifySfxCatalog(sfxDir = DEFAULT_SFX_DIR) {
  const items = [], errors = [], seen = new Set();
  if (!Object.isFrozen(SFX_CATALOG) || !SFX_CATALOG.length) errors.push("Invalid SFX catalog");
  for (const name of SFX_CATALOG) {
    if (!name || normalizeSfxName(name) !== name || seen.has(name)) {
      errors.push("Invalid or duplicate SFX name");
      continue;
    }
    seen.add(name);
    const resolved = readVerifiedSfxFile(name, sfxDir);
    if (!resolved.ok) {
      errors.push(name);
      continue;
    }
    try {
      const ext = path.extname(name).slice(1);
      const info = ext === "ogg" ? {} : audioInfo(resolved.buffer, ext);
      items.push({ filename: name, mime: resolved.mime, size: resolved.size, ...info });
    } catch {
      errors.push(name);
    }
  }
  return { ok: errors.length === 0, items, errors };
}

function singleRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : null;
}

function createSfxRouter({ sfxDir = DEFAULT_SFX_DIR } = {}) {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  });

  router.get("/", (_req, res) => {
    return res.json({ ok: true, items: listSfxFiles(sfxDir) });
  });

  router.get("/:name", (req, res) => {
    const resolved = readVerifiedSfxFile(req.params.name, sfxDir);
    if (!resolved.ok) {
      return res.status(resolved.status).json({ ok: false, error: resolved.error });
    }
    const { buffer, size } = resolved;
    res.setHeader("Accept-Ranges", "bytes");
    const etag = '"' + createHash("sha256").update(buffer).digest("base64") + '"';
    const range = req.get("Range");
    let body = buffer;
    if (range !== undefined && (!req.get("If-Range") || req.get("If-Range") === etag)) {
      const bounds = singleRange(range, size);
      if (!bounds) {
        res.setHeader("Content-Range", "bytes */" + size);
        return res.status(416).json({ ok: false, error: "無效的音效範圍" });
      }
      const { start, end } = bounds;
      res.status(206).setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
      body = buffer.subarray(start, end + 1);
    }
    res.setHeader("ETag", etag);
    res.setHeader("Content-Type", resolved.mime);
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.send(body);
  });

  router.use((_req, res) => res.status(404).json({ ok: false, error: "找不到指定音效檔" }));
  router.use((error, _req, res, next) => {
    if (!(error instanceof URIError)) return next(error);
    return res.status(400).json({ ok: false, error: "無效的音效檔案名稱" });
  });

  return router;
}

function mountSfxRoutes(target, { mountPath = "/sfx", sfxDir = DEFAULT_SFX_DIR } = {}) {
  target.use(mountPath, createSfxRouter({ sfxDir }));
  return target;
}

module.exports = {
  DEFAULT_SFX_DIR,
  MAX_SFX_BYTES,
  SFX_MIME,
  SFX_CATALOG,
  normalizeSfxName,
  resolveSfxFile,
  readVerifiedSfxFile,
  listSfxFiles,
  verifySfxCatalog,
  createSfxRouter,
  mountSfxRoutes
};
