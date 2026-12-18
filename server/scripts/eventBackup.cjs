#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { parseArgs, isDeepStrictEqual } = require("node:util");
const { validateDataset } = require("../../product/src/lottery/lotteryEngine.cjs");
const { loadDataFiles, loadAwardsFile } = require("../csvData");
const { MEDIA_CONFIG_FILENAME } = require("../mediaStore");
const settings = require("../mcPreferences");
const help = require("../help");
const { digest } = require("../lotteryState");
const recovery = require("./recover-lottery");
const { FORMAT, MANIFEST, CHECKSUM, RESTORED, rejectRehearsal, checkEventPaths } = require("./eventPaths.cjs");

const DATA = ["participants.csv", "pool_quotas.csv", "prizes.csv", "awards.csv"];
const CACHE = [help.STATE_FILENAME, help.BACKUP_FILENAME, help.AUDIT_CSV_FILENAME, MEDIA_CONFIG_FILENAME, settings.FILE];
const HEX = /^[0-9a-f]{64}$/;
const USAGE = [
  "node server/scripts/eventBackup.cjs create --stopped --data DIR --cache DIR --out NEW [--audio] [--videos] [--initial]",
  "node server/scripts/eventBackup.cjs verify --from BACKUP [--sha256 HEX]",
  "node server/scripts/eventBackup.cjs restore --from BACKUP --sha256 HEX --out NEW",
  "node server/scripts/eventBackup.cjs status --data DIR --cache DIR"
].join("\n");

function requireSafe(value, code) {
  if (!value) throw Object.assign(new Error(code), { code });
}

function localPath(value) {
  requireSafe(typeof value === "string" && value.trim() && !/^[\\/]{2}|^[a-z]+:\/\//i.test(value), "LOCAL_PATH_REQUIRED");
  return path.resolve(value);
}

function directory(value) {
  const dir = localPath(value);
  // Also rejects Windows junctions, device files and file aliases as roots.
  requireSafe(fs.lstatSync(dir).isDirectory(), "EXPECTED_DIRECTORY");
  const real = fs.realpathSync.native(dir);
  requireSafe(!/^[\\/]{2}/.test(real), "LOCAL_PATH_REQUIRED");
  return real;
}

function contains(root, candidate) {
  const rel = path.relative(root, candidate);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

function sources({ data, cache }) {
  const roots = { data: directory(data), cache: directory(cache) };
  requireSafe(!contains(roots.data, roots.cache) && !contains(roots.cache, roots.data), "OVERLAPPING_DIRECTORIES");
  return roots;
}

function destination(out, inputs) {
  const target = localPath(out);
  const canonical = path.join(directory(path.dirname(target)), path.basename(target));
  const exists = fs.lstatSync(canonical, { throwIfNoEntry: false });
  const real = exists ? directory(canonical) : canonical;
  for (const input of inputs) {
    requireSafe(!contains(input, real) && !contains(real, input), "OVERLAPPING_DIRECTORIES");
  }
  if (exists) requireSafe(fs.readdirSync(real).length === 0, "OUTPUT_NOT_EMPTY");
  else fs.mkdirSync(real, { mode: 0o700 });
  return real;
}

function regular(file) {
  const stat = fs.lstatSync(file);
  requireSafe(stat.isFile() && stat.nlink === 1, "NOT_A_REGULAR_FILE");
  return stat;
}

function portable(name) {
  requireSafe(!/[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name), "NONPORTABLE_FILENAME");
}

// Build every source and destination path from enumerated filesystem entries.
// In particular, never join an untrusted manifest path to the restore root.
function inventory(roots, scope, strict = false) {
  const entries = [];
  function visit(dir, relative, accept) {
    const seen = new Set();
    const allowed = accept && process.platform === "win32" ?
      new Map(accept.map(name => [name.toLowerCase(), name])) : null;
    const matched = [];
    for (const name of fs.readdirSync(dir)) {
      const canonicalName = allowed ? allowed.get(name.toLowerCase()) : name;
      if (accept && !accept.includes(canonicalName)) {
        requireSafe(!strict, "UNEXPECTED_FILE");
        continue;
      }
      matched.push({ name, canonicalName });
    }
    matched.sort((a, b) => a.canonicalName < b.canonicalName ? -1 : a.canonicalName > b.canonicalName ? 1 : 0);
    for (const { name, canonicalName } of matched) {
      portable(name);
      const folded = name.normalize("NFC").toLowerCase();
      requireSafe(!seen.has(folded), "NONPORTABLE_FILENAME");
      seen.add(folded);
      const file = path.join(dir, name);
      const key = relative + "/" + canonicalName;
      const tree = !accept || key === "data/audio_cache" || key === "data/videos";
      const info = fs.lstatSync(file);
      if (tree && info.isDirectory()) {
        entries.push({ key, file, folder: true });
        visit(file, key);
      } else {
        requireSafe(!accept || !tree, "EXPECTED_DIRECTORY");
        const stat = regular(file);
        entries.push({ key, file, size: stat.size, modified: stat.mtimeMs, inode: stat.ino });
      }
    }
  }
  const names = [...DATA];
  if (scope.audio) names.push("audio_cache");
  if (scope.videos) names.push("videos");
  visit(roots.data, "data", names);
  visit(roots.cache, "cache", CACHE);
  const keys = new Set(entries.map(e => e.key));
  requireSafe(names.filter(name => name !== "awards.csv").every(name => keys.has("data/" + name)), "MISSING_DATA");
  return entries;
}

function withWindowsRetry(fn) {
  if (process.platform !== "win32") return fn();
  for (const delay of [20, 40, 80, 120]) {
    try { return fn(); }
    catch (err) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
  return fn();
}

// Read in bounded chunks. Exclusive creation prevents an existing file from
// being replaced, even when a destination changes after the empty-dir check.
function transfer(entries, out) {
  const buffer = Buffer.allocUnsafe(512 * 1024);
  if (out) for (const part of ["data", "cache"]) fs.mkdirSync(path.join(out, part), { mode: 0o700 });
  return entries.map(entry => {
    const { file, key, size } = entry;
    const target = out && path.join(out, key);
    if (entry.folder) {
      if (out) fs.mkdirSync(target, { mode: 0o700 });
      return { path: key, folder: true };
    }
    const stat = regular(file);
    const hash = createHash("sha256");
    const source = withWindowsRetry(() => fs.openSync(file, "r"));
    try {
      const opened = fs.fstatSync(source);
      requireSafe(opened.isFile() && opened.nlink === 1 && opened.dev === stat.dev &&
        opened.ino === stat.ino && opened.size === size, "SOURCE_CHANGED");
      const dest = out ? withWindowsRetry(() => fs.openSync(target, "wx", 0o600)) : null;
      try {
        let count;
        let bytes = 0;
        while ((count = withWindowsRetry(() => fs.readSync(source, buffer)))) {
          hash.update(buffer.subarray(0, count));
          bytes += count;
          if (out) {
            let offset = 0;
            while (offset < count) {
              const written = withWindowsRetry(() => fs.writeSync(dest, buffer, offset, count - offset));
              requireSafe(written > 0, "WRITE_FAILED");
              offset += written;
            }
          }
        }
        requireSafe(bytes === size, "SOURCE_CHANGED");
        if (out) withWindowsRetry(() => fs.fsyncSync(dest));
      } finally {
        if (out) fs.closeSync(dest);
      }
    } finally {
      fs.closeSync(source);
    }
    return { path: key, size, sha256: hash.digest("hex") };
  });
}

function compatibility() {
  const hash = createHash("sha256");
  for (const name of ["../package-lock.json", "../lotteryState.js", "../csvData.js", "../help.js",
    "../../product/src/lottery/lotteryEngine.cjs"]) {
    hash.update(fs.readFileSync(path.join(__dirname, name), "utf8").replace(/\r\n/g, "\n"));
  }
  return hash.digest("hex");
}

function isRecoveryReady(event) {
  return Boolean(event && (event.initial || (event.mirror === "matched" && event.audit === "matched")));
}

function describe(roots, { _lockHeld = false } = {}) {
  const data = loadDataFiles(roots.data);
  const awards = loadAwardsFile(roots.data);
  requireSafe(data.ok && validateDataset(data).ok && !awards.errors.length, "INVALID_DATA");
  const mc = help.readOptional(path.join(roots.cache, settings.FILE));
  if (mc) settings.decode(mc);
  const media = help.readOptional(path.join(roots.cache, MEDIA_CONFIG_FILENAME));
  if (media) {
    let config;
    try { config = JSON.parse(media.toString("utf8").replace(/^\uFEFF/, "")); }
    catch { requireSafe(false, "INVALID_MEDIA_CONFIG"); }
    requireSafe(Array.isArray(config?.items), "INVALID_MEDIA_CONFIG");
  }
  const result = recovery.inspect(roots.cache, roots.data, { _lockHeld });
  const initial = result.primary === "missing" && result.audit === "missing" && result.backup === "missing";
  requireSafe(initial || result.primary === "valid", "INVALID_PRIMARY");
  const state = initial ? null : help.loadState(roots.cache);
  const latest = state?.rounds.at(-1);
  const event = {
    cacheLocked: Boolean(result.cacheLocked),
    awardsPresent: Boolean(awards.exists), awardsCount: awards.rows.length,
    initial, version: state?.version ?? null, records: state?.records.length ?? 0,
    roundId: latest?.roundId ?? null, attempt: latest?.attempt ?? null, status: latest?.status ?? null,
    audit: result.audit, mirror: result.backup === "valid"
      ? (result.backupHash === digest(fs.readFileSync(path.join(roots.cache, help.STATE_FILENAME))) ? "matched" : "stale")
      : result.backup
  };
  return { ...event, recoveryReady: isRecoveryReady(event) };
}

function status(options) {
  const roots = sources(options);
  checkEventPaths(roots);
  inventory(roots, {});
  return describe(roots);
}

// Reserve the completion file before creating data/cache. A stopped or failed
// transfer leaves an empty marker, never a launchable pair of partial folders.
function seal(dir, filename, copy) {
  const fd = fs.openSync(path.join(dir, filename), "wx", 0o600);
  try {
    const report = copy();
    const value = filename === CHECKSUM ? report.sha256 : JSON.stringify(report, null, 2);
    fs.writeFileSync(fd, value + "\n");
    fs.fsyncSync(fd);
    return report;
  } finally {
    fs.closeSync(fd);
  }
}

function payload(root) {
  const dirs = sources({ data: path.join(root, "data"), cache: path.join(root, "cache") });
  rejectRehearsal(dirs);
  return dirs;
}

function summarize(manifest, sha256) {
  return {
    ok: true, recoveryReady: isRecoveryReady(manifest.event),
    format: FORMAT, snapshot: manifest.snapshot, createdAt: manifest.createdAt, sha256,
    node: manifest.node, sameDataCode: manifest.dataCode === compatibility(),
    scope: manifest.scope, event: manifest.event,
    files: manifest.files.filter(f => !f.folder).length,
    bytes: manifest.files.reduce((n, f) => n + (f.size || 0), 0)
  };
}

async function createLocked(options) {
  requireSafe(options.stopped === true, "STOP_SERVICE_FIRST");
  const roots = sources(options);
  checkEventPaths(roots);
  const lock = await recovery.acquireCacheLock(roots.cache);
  try {
    return create({ ...options, ...roots }, { _lockHeld: true });
  } finally {
    await lock.release();
  }
}

function create(options, { _lockHeld = false } = {}) {
  requireSafe(options.stopped === true, "STOP_SERVICE_FIRST");
  const roots = sources(options);
  checkEventPaths(roots);
  if (!_lockHeld) requireSafe(!recovery.isCacheLockedSync(roots.cache), "CACHE_LOCKED");
  const scope = { audio: options.audio === true, videos: options.videos === true };
  const entries = inventory(roots, scope);
  const event = describe(roots, { _lockHeld });
  requireSafe(event.initial === (options.initial === true), "CHECK_INITIAL_STATE");
  const out = destination(options.out, Object.values(roots));
  return seal(out, CHECKSUM, () => {
    const files = transfer(entries, out);
    checkEventPaths(roots);
    if (!_lockHeld) requireSafe(!recovery.isCacheLockedSync(roots.cache), "CACHE_LOCKED");
    requireSafe(isDeepStrictEqual(entries, inventory(roots, scope)), "SOURCE_CHANGED");
    const copy = payload(out);
    requireSafe(isDeepStrictEqual(files, transfer(inventory(copy, scope, true))) &&
      isDeepStrictEqual(event, describe(copy)), "COPY_MISMATCH");
    const manifest = {
      format: FORMAT, snapshot: randomUUID(), createdAt: new Date().toISOString(), node: process.version,
      dataCode: compatibility(), scope, event, files
    };
    const text = JSON.stringify(manifest, null, 2) + "\n";
    fs.writeFileSync(path.join(out, MANIFEST), text, { flag: "wx", mode: 0o600, flush: true });
    return summarize(manifest, digest(text));
  });
}

function check({ from, sha256 }, restoring) {
  const folder = directory(from);
  requireSafe(isDeepStrictEqual(fs.readdirSync(folder).sort(), ["cache", "data", MANIFEST, CHECKSUM]), "INCOMPLETE_BACKUP");
  const manifestFile = path.join(folder, MANIFEST);
  const checksumFile = path.join(folder, CHECKSUM);
  regular(manifestFile);
  requireSafe(regular(checksumFile).size === 65, "BAD_CHECKSUM");
  const content = fs.readFileSync(manifestFile);
  const hash = digest(content);
  requireSafe(fs.readFileSync(checksumFile, "utf8") === hash + "\n", "BAD_CHECKSUM");
  if (restoring || sha256 !== undefined) requireSafe(sha256 === hash, "EXPECTED_SHA256_MISMATCH");
  const manifest = JSON.parse(content);
  requireSafe(manifest?.format === FORMAT && typeof manifest.dataCode === "string" && HEX.test(manifest.dataCode) &&
    typeof manifest.scope?.audio === "boolean" && typeof manifest.scope?.videos === "boolean" &&
    isDeepStrictEqual(manifest.scope, { audio: manifest.scope.audio, videos: manifest.scope.videos }) &&
    typeof manifest.snapshot === "string" && typeof manifest.node === "string" &&
    /^[0-9a-f-]{36}$/.test(manifest.snapshot) && /^v\d+\.\d+\.\d+$/.test(manifest.node) &&
    new Date(manifest.createdAt).toISOString() === manifest.createdAt, "INCOMPATIBLE_BACKUP");
  const roots = payload(folder);
  const entries = inventory(roots, manifest.scope, true);
  requireSafe(isDeepStrictEqual(manifest.files, transfer(entries)), "FILE_MISMATCH");
  // Older stopped snapshots predate cacheLocked. Normalize only the in-memory
  // event after authenticating the original manifest bytes.
  if (manifest.event && typeof manifest.event === "object" && !Object.hasOwn(manifest.event, "cacheLocked")) {
    manifest.event.cacheLocked = false;
  }
  requireSafe(isDeepStrictEqual(manifest.event, describe(roots)), "EVENT_MISMATCH");
  return { folder, manifest, entries, report: summarize(manifest, hash) };
}

function verify(options) {
  return check(options, false).report;
}

function restore(options) {
  const { folder, manifest, entries, report } = check(options, true);
  const out = destination(options.out, [folder]);
  return seal(out, RESTORED, () => {
    requireSafe(isDeepStrictEqual(transfer(entries, out), manifest.files), "SOURCE_CHANGED");
    const copy = payload(out);
    requireSafe(isDeepStrictEqual(transfer(inventory(copy, manifest.scope, true)), manifest.files) &&
      isDeepStrictEqual(describe(copy), manifest.event), "COPY_MISMATCH");
    return report;
  });
}

async function main(argv) {
  const [action, ...args] = argv;
  if (action === "--help") return USAGE;
  const cli = {
    create: [createLocked, "data cache out stopped initial audio videos"],
    verify: [verify, "from sha256"], restore: [restore, "from sha256 out"], status: [status, "data cache"]
  };
  requireSafe(Object.hasOwn(cli, action), "INVALID_COMMAND");
  const [run, keys] = cli[action];
  const options = Object.fromEntries(keys.split(" ").map(key => [key, {
    type: ["stopped", "initial", "audio", "videos"].includes(key) ? "boolean" : "string"
  }]));
  const { values } = parseArgs({ args, options });
  return JSON.stringify(await run(values), null, 2);
}

if (require.main === module) {
  main(process.argv.slice(2)).then(console.log).catch(error => {
    // File and parser errors can contain actual names and source paths.
    console.error("備份或核對未完成，請保留原檔。", /^[A-Z_]+$/.test(error.code) ? error.code : "CHECK_FAILED");
    process.exitCode = 1;
  });
}

module.exports = { create, createLocked, verify, restore, status };
