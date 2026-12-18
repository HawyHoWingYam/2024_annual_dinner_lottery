"use strict";

const fs = require("node:fs");
const path = require("node:path");

const FORMAT = "lottery-event-v1";
const MANIFEST = "manifest.json";
const CHECKSUM = "manifest.sha256";
const RESTORED = "restore-complete.json";
const SYNTHETIC = ".synthetic-testing";
const stat = (folder, name) => fs.lstatSync(path.join(folder, name), { throwIfNoEntry: false });

function canonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const missingSegments = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native(cursor);
      return missingSegments.length ? path.join(real, ...missingSegments.reverse()) : real;
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        reject("INVALID_MIRROR_PATH", "Cannot resolve mirror or protected path: " + (err?.code || "realpath failed"));
      }
      const parent = path.dirname(cursor);
      if (parent === cursor || fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) {
        reject("INVALID_MIRROR_PATH", "Cannot resolve mirror volume or dangling link");
      }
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
  const contained = rel => rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
  return contained(path.relative(na, nb)) || contained(path.relative(nb, na));
}

function reject(code, reason) {
  throw Object.assign(new Error(code), { code, reason });
}

function checkProtectedRoots(mirror, protectedRoots) {
  for (const root of protectedRoots) {
    if (isSameOrNested(mirror, root)) {
      reject("INVALID_MIRROR_PATH", "Mirror directory must be disjoint from data, cache and repository paths");
    }
  }
}

function checkMirrorAncestors(dir) {
  // Walk from the volume down so a junction cannot hide a protected parent
  // or redirect even the marker lookups into an unrelated tree.
  const ancestors = [];
  for (let root = dir; ; root = path.dirname(root)) {
    ancestors.push(root);
    if (root === path.dirname(root)) break;
  }
  for (const root of ancestors.reverse()) {
    const entry = fs.lstatSync(root, { throwIfNoEntry: false });
    if (!entry) break;
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      reject("INVALID_MIRROR_PATH", "Mirror path must contain only directories, without symlinks or junctions");
    }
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
}

function checkMirrorPath({ data, cache, mirror }) {
  if (typeof mirror !== "string" || !mirror.trim()) {
    reject("INVALID_MIRROR_PATH", "Mirror directory path must be a non-empty path");
  }
  const requested = path.resolve(mirror);
  const roots = [data, cache, path.resolve(__dirname, "../..")].filter(Boolean);
  checkProtectedRoots(requested, roots.map(dir => path.resolve(dir)));
  checkMirrorAncestors(requested);

  const canonMirror = canonicalPath(requested);
  const protectedRoots = roots.map(canonicalPath);
  checkProtectedRoots(canonMirror, protectedRoots);
  if (canonMirror !== requested) checkMirrorAncestors(canonMirror);
  return { mirror: canonMirror, protectedRoots };
}

// Keep USB I/O off the synchronous lottery commit path. A missing destination
// or remounted spare USB stick at the same approved canonical path is allowed
// between writes once ancestor, symlink/junction, marker and protected-root
// checks pass. When `identity` is supplied (mid-write), dev/ino must not move.
async function assertSafeMirrorDestination(mirrorDir, protectedRoots, expectedCanonicalDir, identity) {
  let real;
  try {
    real = await fs.promises.realpath(mirrorDir);
  } catch (err) {
    if (identity || err.code !== "ENOENT") throw err;
    let parent = mirrorDir;
    while (true) {
      try {
        const entry = await fs.promises.lstat(parent);
        if (entry.isSymbolicLink() || !entry.isDirectory()) reject("INVALID_MIRROR_PATH", "Unsafe mirror ancestor");
        break;
      } catch (error) {
        if (error.code !== "ENOENT" || parent === path.dirname(parent)) throw error;
        parent = path.dirname(parent);
      }
    }
    const candidate = path.join(await fs.promises.realpath(parent), path.relative(parent, mirrorDir));
    checkProtectedRoots(candidate, protectedRoots);
    if (!same(candidate, expectedCanonicalDir)) reject("INVALID_MIRROR_PATH", "USB mirror ancestor changed");
    checkMirrorAncestors(mirrorDir);
    return null;
  }
  checkProtectedRoots(real, protectedRoots);
  const dir = await fs.promises.lstat(mirrorDir, { bigint: true });
  if (!same(real, expectedCanonicalDir) || dir.isSymbolicLink() || !dir.isDirectory() ||
      (identity && (dir.dev !== identity.dev || dir.ino !== identity.ino))) {
    reject("INVALID_MIRROR_PATH", "USB mirror directory identity changed");
  }
  checkMirrorAncestors(mirrorDir);
  const target = await fs.promises.lstat(path.join(mirrorDir, "state.json")).catch(err => {
    if (err.code !== "ENOENT") throw err;
  });
  if (target && (target.isSymbolicLink() || !target.isFile())) {
    reject("INVALID_MIRROR_PATH", "USB mirror state.json must be a regular file, not a link");
  }
  return { dev: dir.dev, ino: dir.ino };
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
  assertSafeMirrorDestination,
  checkEventPaths
};
