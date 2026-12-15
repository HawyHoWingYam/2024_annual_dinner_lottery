"use strict";

const fs = require("node:fs");
const path = require("node:path");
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
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    return null;
  }
  if (SAFE_SFX_NAME.test(trimmed)) return trimmed.toLowerCase();
  if (SAFE_SFX_ID.test(trimmed)) return trimmed.toLowerCase() + ".wav";
  return null;
}

function resolveSfxFile(rawName, sfxDir = DEFAULT_SFX_DIR) {
  const filename = normalizeSfxName(rawName);
  if (!filename) {
    return { ok: false, status: 400, error: "無效的音效檔案名稱" };
  }
  const ext = path.extname(filename).toLowerCase();
  const mime = SFX_MIME[ext];
  if (!mime) {
    return { ok: false, status: 400, error: "不支援的音效格式" };
  }
  const root = path.resolve(sfxDir);
  let rootStat;
  try {
    rootStat = fs.lstatSync(root);
  } catch {
    return { ok: false, status: 404, error: "找不到音效目錄" };
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { ok: false, status: 404, error: "音效目錄無效" };
  }
  const target = path.resolve(root, filename);
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (!target.startsWith(rootWithSep)) {
    return { ok: false, status: 400, error: "無效的音效路徑" };
  }
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return { ok: false, status: 404, error: "找不到指定音效檔" };
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_SFX_BYTES) {
    return { ok: false, status: 404, error: "音效檔無效或超出大小限制" };
  }
  return { ok: true, filename, filePath: target, mime, size: stat.size };
}

function listSfxFiles(sfxDir = DEFAULT_SFX_DIR) {
  const root = path.resolve(sfxDir);
  let entries;
  try {
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return [];
    entries = fs.readdirSync(root).sort();
  } catch {
    return [];
  }
  const items = [];
  for (const name of entries) {
    if (!SAFE_SFX_NAME.test(name)) continue;
    const resolved = resolveSfxFile(name, root);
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

function createSfxRouter({ sfxDir = DEFAULT_SFX_DIR } = {}) {
  const router = express.Router();

  router.get("/", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.json({ ok: true, items: listSfxFiles(sfxDir) });
  });

  router.get("/:name", (req, res) => {
    const resolved = resolveSfxFile(req.params.name, sfxDir);
    if (!resolved.ok) {
      return res.status(resolved.status).json({ ok: false, error: resolved.error });
    }
    res.setHeader("Content-Type", resolved.mime);
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.sendFile(resolved.filePath);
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
  listSfxFiles,
  createSfxRouter,
  mountSfxRoutes
};
