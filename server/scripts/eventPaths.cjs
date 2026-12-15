"use strict";

const fs = require("node:fs");
const path = require("node:path");

const FORMAT = "lottery-event-v1";
const MANIFEST = "manifest.json";
const CHECKSUM = "manifest.sha256";
const RESTORED = "restore-complete.json";
const SYNTHETIC = ".synthetic-testing";
const stat = (folder, name) => fs.lstatSync(path.join(folder, name), { throwIfNoEntry: false });
const realpathNative = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;

function canonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const missingSegments = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = realpathNative(cursor);
      return missingSegments.length ? path.join(real, ...missingSegments.reverse()) : real;
    } catch (err) {
      if (err && err.code !== "ENOENT" && err.code !== "ENOTDIR") {
        return resolved;
      }
      const parent = path.dirname(cursor);
      if (!parent || parent === cursor) return resolved;
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function normalizeForCompare(p) {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

const same = (a, b) => path.relative(normalizeForCompare(a), normalizeForCompare(b)) === "";

function isSameOrNested(a, b) {
  const na = normalizeForCompare(a);
  const nb = normalizeForCompare(b);
  const relAB = path.relative(na, nb);
  if (relAB === "" || (!relAB.startsWith("..") && !path.isAbsolute(relAB))) return true;
  const relBA = path.relative(nb, na);
  return relBA === "" || (!relBA.startsWith("..") && !path.isAbsolute(relBA));
}

function reject(code, reason) {
  throw Object.assign(new Error(code), { code, reason });
}

function checkMirrorPath({ data, cache, mirror }) {
  if (typeof mirror !== "string" || !mirror.trim()) {
    reject("INVALID_MIRROR_PATH", "Mirror directory path must be a non-empty path");
  }
  const canonMirror = canonicalPath(mirror);
  const canonData = data ? canonicalPath(data) : null;
  const canonCache = cache ? canonicalPath(cache) : null;

  const existing = fs.lstatSync(canonMirror, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) {
    reject("INVALID_MIRROR_PATH", "Mirror path must be a directory, not a file or symlink");
  }
  if (canonData && isSameOrNested(canonMirror, canonData)) {
    reject("INVALID_MIRROR_PATH", "Mirror directory must be disjoint from the data directory");
  }
  if (canonCache && isSameOrNested(canonMirror, canonCache)) {
    reject("INVALID_MIRROR_PATH", "Mirror directory must be disjoint from the cache directory");
  }
  for (const root of new Set([canonMirror, path.dirname(canonMirror)])) {
    if (stat(root, "synthetic.only") || stat(root, SYNTHETIC)) {
      reject("INVALID_MIRROR_PATH", "Mirror directory must not point inside a rehearsal folder");
    }
    if (stat(root, CHECKSUM) || (stat(root, MANIFEST) && stat(root, "data") && stat(root, "cache"))) {
      reject("INVALID_MIRROR_PATH", "Mirror directory must not point inside an event backup archive");
    }
    if (stat(root, RESTORED)) {
      reject("INVALID_MIRROR_PATH", "Mirror directory must not point inside a restored event folder");
    }
  }
  return { mirror: canonMirror };
}

// Also check outside the requested backup scope. A data-only copy otherwise
// drops both the rehearsal root marker and the one inside its audio cache.
function rejectRehearsal({ data, cache }) {
  const dirs = [data, cache, path.dirname(data), path.dirname(cache)];
  if (dirs.some(dir => stat(dir, "synthetic.only")) || stat(data, SYNTHETIC) || stat(cache, SYNTHETIC) ||
      stat(path.join(data, "audio_cache"), SYNTHETIC)) {
    reject("REHEARSAL_SOURCE", "Rehearsal files are not event data. Use --rehearsal with a dedicated folder");
  }
}

function readReceipt(root) {
  const file = stat(root, RESTORED);
  if (!file?.isFile() || file.nlink !== 1 || !file.size || file.size > 65536) return null;
  let receipt;
  try { receipt = JSON.parse(fs.readFileSync(path.join(root, RESTORED), "utf8")); }
  catch { return null; }
  if (receipt?.ok !== true || receipt.format !== FORMAT || typeof receipt.event?.initial !== "boolean" ||
      typeof receipt.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.sha256) ||
      typeof receipt.snapshot !== "string" || !/^[a-f0-9-]{36}$/.test(receipt.snapshot)) return null;
  return receipt;
}

// Paths are canonical local directories (an ordinary new cache may not yet
// exist). A receipt describes the original snapshot, not subsequent draws.
function checkEventPaths({ data, cache, mirror }) {
  rejectRehearsal({ data, cache });
  for (const root of new Set([data, cache, path.dirname(data), path.dirname(cache)])) {
    if (stat(root, CHECKSUM) || (stat(root, MANIFEST) && stat(root, "data") && stat(root, "cache"))) {
      reject("BACKUP_SOURCE", "Do not use the backup itself. Run eventBackup.cjs verify and restore to a new folder");
    }
    if (!stat(root, RESTORED)) continue;
    if (!same(data, path.join(root, "data")) || !same(cache, path.join(root, "cache"))) {
      reject("RESTORE_PAIR_REQUIRED", "Use the data and cache folders from the same completed restore");
    }
    const receipt = readReceipt(root);
    if (!receipt || !stat(root, "cache")?.isDirectory() ||
        (!receipt.event.initial && !stat(cache, require("../help").STATE_FILENAME)?.isFile())) {
      reject("INCOMPLETE_RESTORE", "Incomplete event restore. Verify the original backup and restore to a new folder");
    }
  }
  if (mirror !== undefined && mirror !== null && String(mirror).trim() !== "") {
    checkMirrorPath({ data, cache, mirror });
  }
}

module.exports = {
  FORMAT,
  MANIFEST,
  CHECKSUM,
  RESTORED,
  SYNTHETIC,
  canonicalPath,
  isSameOrNested,
  rejectRehearsal,
  checkMirrorPath,
  checkEventPaths
};
