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

const BAD_ENTRY = "Mirror path must contain only directories, without symlinks or junctions";
const REHEARSAL_DIR = "Mirror directory must not point inside a rehearsal folder";
const BACKUP_DIR = "Mirror directory must not point inside an event backup archive";
const RESTORED_DIR = "Mirror directory must not point inside a restored event folder";

function mirrorAncestors(dir) {
  const ancestors = [];
  for (let root = dir; ; root = path.dirname(root)) {
    ancestors.push(root);
    if (root === path.dirname(root)) break;
  }
  return ancestors.reverse();
}

function checkMirrorAncestors(dir) {
  for (const root of mirrorAncestors(dir)) {
    const entry = fs.lstatSync(root, { throwIfNoEntry: false });
    if (!entry) break;
    if (entry.isSymbolicLink() || !entry.isDirectory()) reject("INVALID_MIRROR_PATH", BAD_ENTRY);
    if (stat(root, "synthetic.only") || stat(root, SYNTHETIC)) reject("INVALID_MIRROR_PATH", REHEARSAL_DIR);
    if (stat(root, CHECKSUM) || (stat(root, MANIFEST) && stat(root, "data") && stat(root, "cache"))) {
      reject("INVALID_MIRROR_PATH", BACKUP_DIR);
    }
    if (stat(root, RESTORED)) reject("INVALID_MIRROR_PATH", RESTORED_DIR);
  }
}

async function lstatOptionalAsync(lstatFn, targetPath) {
  try {
    return await lstatFn(targetPath);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

function unwrapStat(result) {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

async function checkMirrorAncestorsAsync(dir, fsp = fs.promises) {
  const lstatFn = typeof fsp?.lstat === "function" ? fsp.lstat.bind(fsp) : fs.promises.lstat;
  const ancestors = mirrorAncestors(dir);
  const entryResults = await Promise.allSettled(ancestors.map(root => lstatOptionalAsync(lstatFn, root)));
  const liveDirs = [];
  let badEntry = false;
  for (let i = 0; i < ancestors.length; i++) {
    const entry = unwrapStat(entryResults[i]);
    if (!entry) break;
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      badEntry = true;
      break;
    }
    liveDirs.push(ancestors[i]);
  }

  // Only probe markers above the first missing or unsafe entry. Consume the
  // settled results in path order so completion timing cannot change priority.
  if (liveDirs.length) {
    const markers = ["synthetic.only", SYNTHETIC, CHECKSUM, MANIFEST, RESTORED];
    const results = await Promise.allSettled(liveDirs.flatMap(root =>
      markers.map(name => lstatOptionalAsync(lstatFn, path.join(root, name)))
    ));
    for (let i = 0; i < liveDirs.length; i++) {
      const offset = i * markers.length;
      const [syn1, syn2, checksum, manifest, restored] = results.slice(offset, offset + markers.length);
      if (unwrapStat(syn1) || unwrapStat(syn2)) reject("INVALID_MIRROR_PATH", REHEARSAL_DIR);
      if (unwrapStat(checksum)) reject("INVALID_MIRROR_PATH", BACKUP_DIR);
      if (unwrapStat(manifest)) {
        const root = liveDirs[i];
        const [data, cache] = await Promise.all([
          lstatOptionalAsync(lstatFn, path.join(root, "data")),
          lstatOptionalAsync(lstatFn, path.join(root, "cache"))
        ]);
        if (data && cache) reject("INVALID_MIRROR_PATH", BACKUP_DIR);
      }
      if (unwrapStat(restored)) reject("INVALID_MIRROR_PATH", RESTORED_DIR);
    }
  }
  if (badEntry) reject("INVALID_MIRROR_PATH", BAD_ENTRY);
}

function isDisallowedPathForm(value) {
  return typeof value !== "string" || !value.trim() || value.includes("\0") ||
    /^[\\/]{2}/.test(value) || /^[\\/]{2}/.test(value.trim()) || /^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim());
}

function requireLocalPath(value) {
  if (isDisallowedPathForm(value)) {
    reject("INVALID_MIRROR_PATH", "Mirror directory must be a local filesystem path (UNC, device, and extended paths are not allowed)");
  }
}

// The store receives the preflighted path from server.js. Only resolve local
// protected roots here so direct store construction never probes the USB.
function prepareMirrorPath({ data, cache, mirror }) {
  requireLocalPath(mirror);
  const requested = path.resolve(mirror);
  requireLocalPath(requested);
  const roots = [data, cache, path.resolve(__dirname, "../..")].filter(Boolean);
  checkProtectedRoots(requested, roots.map(dir => path.resolve(dir)));
  return { mirror: requested, protectedRoots: roots.map(canonicalPath) };
}

function checkMirrorPath(options) {
  const { mirror: requested, protectedRoots } = prepareMirrorPath(options);
  checkMirrorAncestors(requested);
  const canonMirror = canonicalPath(requested);
  requireLocalPath(canonMirror);
  checkProtectedRoots(canonMirror, protectedRoots);
  if (canonMirror !== requested) checkMirrorAncestors(canonMirror);
  return { mirror: canonMirror, protectedRoots };
}

const realpathNativeAsync = p => new Promise((resolve, rejectErr) => {
  fs.realpath.native(p, (err, resolved) => err ? rejectErr(err) : resolve(resolved));
});

function mirrorPathFunctions(fsp) {
  const lstatFn = typeof fsp?.lstat === "function" ? fsp.lstat.bind(fsp) : fs.promises.lstat;
  let realpathFn = realpathNativeAsync;
  if (typeof fsp?.realpathNative === "function") realpathFn = fsp.realpathNative.bind(fsp);
  else if (fsp && fsp !== fs.promises && typeof fsp.realpath === "function" && fsp.realpath !== fs.promises.realpath) {
    realpathFn = fsp.realpath.bind(fsp);
  }
  return { lstatFn, realpathFn };
}

async function canonicalMirrorPathAsync(requestedPath, protectedRoots, fsp = fs.promises) {
  const { lstatFn, realpathFn } = mirrorPathFunctions(fsp);
  requireLocalPath(requestedPath);
  checkProtectedRoots(requestedPath, protectedRoots);
  await checkMirrorAncestorsAsync(requestedPath, { lstat: lstatFn });

  // Resolve the deepest existing ancestor, preserving any uncreated suffix.
  const missingSegments = [];
  let cursor = requestedPath;
  let real;
  while (true) {
    try {
      real = await realpathFn(cursor);
      break;
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        reject("INVALID_MIRROR_PATH", "Cannot resolve mirror or protected path: " + (err?.code || "realpath failed"));
      }
      const parent = path.dirname(cursor);
      if (parent === cursor || (await lstatOptionalAsync(lstatFn, cursor))?.isSymbolicLink()) {
        reject("INVALID_MIRROR_PATH", "Cannot resolve mirror volume or dangling link");
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }

  requireLocalPath(real);
  const canonMirror = missingSegments.length ? path.join(real, ...missingSegments.reverse()) : real;
  requireLocalPath(canonMirror);
  checkProtectedRoots(canonMirror, protectedRoots);
  if (!same(canonMirror, requestedPath)) {
    await checkMirrorAncestorsAsync(canonMirror, { lstat: lstatFn });
  }
  return canonMirror;
}

// Keep USB I/O off the synchronous lottery commit path. A missing destination
// or remounted spare USB stick at the same approved canonical path is allowed
// between writes once ancestor, symlink/junction, marker and protected-root
// checks pass. When `identity` is supplied (mid-write), dev/ino must not move.
async function assertSafeMirrorDestination(mirrorDir, protectedRoots, expectedCanonicalDir, identity, fsp = fs.promises) {
  requireLocalPath(mirrorDir);
  const { lstatFn, realpathFn } = mirrorPathFunctions(fsp);
  let real;
  try {
    real = await realpathFn(mirrorDir);
  } catch (err) {
    if (identity || err.code !== "ENOENT") throw err;
    let parent = mirrorDir;
    while (true) {
      try {
        const entry = await lstatFn(parent);
        if (entry.isSymbolicLink() || !entry.isDirectory()) reject("INVALID_MIRROR_PATH", "Unsafe mirror ancestor");
        break;
      } catch (error) {
        if (error.code !== "ENOENT" || parent === path.dirname(parent)) throw error;
        parent = path.dirname(parent);
      }
    }
    const candidate = path.join(await realpathFn(parent), path.relative(parent, mirrorDir));
    requireLocalPath(candidate);
    checkProtectedRoots(candidate, protectedRoots);
    if (!same(candidate, expectedCanonicalDir)) reject("INVALID_MIRROR_PATH", "USB mirror ancestor changed");
    await checkMirrorAncestorsAsync(mirrorDir, { lstat: lstatFn });
    return null;
  }
  requireLocalPath(real);
  checkProtectedRoots(real, protectedRoots);
  const dir = await lstatFn(mirrorDir, { bigint: true });
  if (!same(real, expectedCanonicalDir) || dir.isSymbolicLink() || !dir.isDirectory() ||
      (identity && (dir.dev !== identity.dev || dir.ino !== identity.ino))) {
    reject("INVALID_MIRROR_PATH", "USB mirror directory identity changed");
  }
  await checkMirrorAncestorsAsync(mirrorDir, { lstat: lstatFn });
  if (!same(real, mirrorDir)) await checkMirrorAncestorsAsync(real, { lstat: lstatFn });
  const target = await lstatFn(path.join(mirrorDir, "state.json")).catch(err => {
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
  canonicalMirrorPathAsync,
  prepareMirrorPath,
  checkMirrorPath,
  checkMirrorAncestorsAsync,
  assertSafeMirrorDestination,
  checkEventPaths
};
