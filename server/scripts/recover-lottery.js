const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { parse } = require("csv-parse/sync");
const { parseArgs, isDeepStrictEqual } = require("node:util");
const help = require("../help");
const { decode, digest, assertMatchesDataset } = require("../lotteryState");
const { loadDataFiles } = require("../csvData");

const net = require("node:net");
const os = require("node:os");
const SHA256_HEX = /^[0-9a-f]{64}$/;

function validateHash(hash) {
  if (typeof hash !== "string" || !SHA256_HEX.test(hash)) {
    throw Object.assign(new Error("Expected 64 lowercase hexadecimal SHA-256 characters"), { code: "INVALID_HASH" });
  }
}

function cacheLockPath(dir) {
  const cache = fs.existsSync(dir) ? fs.realpathSync.native(dir) :
    fs.existsSync(path.dirname(dir)) ? path.join(fs.realpathSync.native(path.dirname(dir)), path.basename(dir)) :
    path.resolve(dir);
  const id = digest(Buffer.from(process.platform === "win32" ? cache.toLowerCase() : cache)).slice(0, 32);
  return process.platform === "win32" ? "\\\\.\\pipe\\onigiri-" + id : path.join(os.tmpdir(), "onigiri-" + id + ".sock");
}

function isCacheLockedSync(cacheDir) {
  const pipe = cacheLockPath(cacheDir);
  try {
    fs.lstatSync(pipe);
    return true;
  } catch (err) {
    return err.code !== "ENOENT";
  }
}

function cacheLocked(cause) {
  return Object.assign(new Error("Stop the show before recovery", { cause }), { code: "CACHE_LOCKED" });
}

function problem(code) {
  return Object.assign(new Error(code), { code });
}

function assertSafeDir(dirPath, { allowMissing = false } = {}) {
  const stat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (!stat && allowMissing) return;
  if (stat?.isSymbolicLink()) throw problem("UNSAFE_LINK");
  if (!stat?.isDirectory()) throw problem("EXPECTED_DIRECTORY");
  if (/^[\\/]{2}/.test(fs.realpathSync.native(dirPath))) throw problem("UNSAFE_LINK");
}

function readRegularOptional(filePath, { recheck = false } = {}) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw problem("NOT_A_REGULAR_FILE");
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw problem("NOT_A_REGULAR_FILE");
    }
    const bytes = fs.readFileSync(fd);
    // During recovery ensure the path still exposes the snapshot read from the descriptor.
    if (recheck) {
      const current = fs.lstatSync(filePath, { throwIfNoEntry: false });
      if (current && (!current.isFile() || current.nlink !== 1)) throw problem("NOT_A_REGULAR_FILE");
      if (!current || current.dev !== opened.dev || current.ino !== opened.ino ||
          !help.readOptional(filePath)?.equals(bytes)) {
        if (path.basename(filePath) === help.AUDIT_CSV_FILENAME) throw Error("Audit changed during recovery");
        throw problem("PRIMARY_CHANGED");
      }
    }
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function matchesAudit(audit, records) {
  return audit === null ? records.length === 0 : audit.toString() === help.buildAuditCsv(records);
}

function isAuditConsistentWithBackup(auditBuffer, backupRecords) {
  if (auditBuffer === null) return true;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(auditBuffer);
    const rows = parse(text);
    const expected = parse(help.buildAuditCsv(backupRecords), { bom: true });
    if (!rows.length || rows.length > expected.length || !isDeepStrictEqual(rows[0], expected[0])) return false;
    return rows.slice(1).every((row, i) => {
      const next = expected[i + 1];
      if (isDeepStrictEqual(row, next)) return true;
      return row[10] === "VALID" && row[12] === "" && next[10] === "VOIDED" && next[12] !== "" &&
        row.every((cell, col) => col === 10 || col === 12 || cell === next[col]);
    });
  } catch {
    return false;
  }
}

function inspect(cacheDir, dataDir, { _lockHeld = false } = {}) {
  try {
    return inspectFiles(cacheDir, dataDir, { _lockHeld });
  } catch (err) {
    if (!["UNSAFE_LINK", "NOT_A_REGULAR_FILE", "EXPECTED_DIRECTORY"].includes(err.code)) throw err;
    return { primary: "invalid", backup: "invalid", audit: "invalid", canRestore: false, error: err.code };
  }
}

function inspectFiles(cacheDir, dataDir, { _lockHeld, restoring = false, allowStaleAudit = false }) {
  assertSafeDir(cacheDir, { allowMissing: !restoring });
  assertSafeDir(dataDir);
  const data = loadDataFiles(dataDir);
  const primary = readRegularOptional(path.join(cacheDir, help.STATE_FILENAME), { recheck: restoring });
  const backup = readRegularOptional(path.join(cacheDir, help.BACKUP_FILENAME));
  const audit = readRegularOptional(path.join(cacheDir, help.AUDIT_CSV_FILENAME), { recheck: restoring });
  const status = {
    primary: primary ? "invalid" : "missing",
    backup: backup ? "invalid" : "missing",
    audit: audit ? "unchecked" : "missing",
    cacheLocked: _lockHeld ? false : isCacheLockedSync(cacheDir),
    canRestore: false
  };
  if (primary) {
    try {
      const state = decode(primary);
      status.primary = "dataset-mismatch";
      assertMatchesDataset(state, data);
      status.primary = "valid";
      status.version = state.version;
      status.records = state.records.length;
      if (audit) status.audit = audit.toString() === help.buildAuditCsv(state.records) ? "matched" : "mismatch";
    } catch { /* Report metadata only. */ }
  }
  if (!backup) return status;
  try {
    const state = decode(backup);
    status.backup = "dataset-mismatch";
    assertMatchesDataset(state, data);
    status.backup = "valid";
    status.backupHash = digest(backup);
    status.backupVersion = state.version;
    status.backupRecords = state.records.length;
    status.backupRound = state.rounds.at(-1)?.roundId || null;
    status.auditMatchesBackup = matchesAudit(audit, state.records);
    const originalLost = status.primary === "missing" || status.primary === "invalid";
    // Never overwrite a readable primary, or guess which of two different
    // winner lists is correct. An operator can still inspect all source files.
    status.canRestore = originalLost && data.ok && (status.auditMatchesBackup || allowStaleAudit) && !status.cacheLocked;
  } catch { /* Invalid or mismatched backup. */ }
  return status;
}

function restore(cacheDir, dataDir, expectedHash, { _lockHeld = false, allowStaleAudit = false } = {}) {
  validateHash(expectedHash);
  function checkLock() {
    if (!_lockHeld && isCacheLockedSync(cacheDir)) throw cacheLocked();
  }
  assertSafeDir(cacheDir);
  checkLock();
  const target = path.join(cacheDir, help.STATE_FILENAME);
  const initialPrimary = readRegularOptional(target, { recheck: true });
  const initialPrimaryDigest = initialPrimary ? digest(initialPrimary) : null;
  const status = inspectFiles(cacheDir, dataDir, { _lockHeld, restoring: true, allowStaleAudit });
  if (status.cacheLocked) throw cacheLocked();
  if (!status.canRestore || status.backupHash !== expectedHash) {
    throw new Error("未能核對主檔、備份、名單及稽核結果。請保留所有檔案，暫停復原。");
  }
  const backup = readRegularOptional(path.join(cacheDir, help.BACKUP_FILENAME));
  if (!backup || digest(backup) !== expectedHash) throw new Error("備份已變更，請重新核對。");
  const backupState = decode(backup);
  const auditPath = path.join(cacheDir, help.AUDIT_CSV_FILENAME);
  function checkAudit() {
    const audit = readRegularOptional(auditPath, { recheck: true });
    if (allowStaleAudit) {
      if (!isAuditConsistentWithBackup(audit, backupState.records)) throw problem("AUDIT_CONFLICT");
    } else if (!matchesAudit(audit, backupState.records)) {
      throw Error("Audit changed during recovery");
    }
  }
  checkAudit();

  function checkPrimary() {
    checkLock();
    const current = readRegularOptional(target, { recheck: true });
    const changed = () => Object.assign(new Error("Primary changed during recovery"), { code: "PRIMARY_CHANGED" });
    if ((current ? digest(current) : null) !== initialPrimaryDigest) throw changed();
    if (current === null) return null;
    try { decode(current); } catch { return current; }
    throw changed();
  }
  const damaged = checkPrimary();
  if (damaged) {
    const saved = path.join(cacheDir, "state.damaged-" + randomUUID() + ".json");
    fs.writeFileSync(saved, damaged, { flag: "wx", flush: true });
  }
  checkPrimary();
  checkAudit();
  help.writeFileAtomic(target, backup);
  if (allowStaleAudit) {
    help.writeFileAtomic(auditPath, Buffer.from(help.buildAuditCsv(backupState.records), "utf8"));
  }
  return inspect(cacheDir, dataDir, { _lockHeld });
}

function staleSocket(pipe) {
  return new Promise(resolve => {
    const socket = net.createConnection(pipe);
    function finish(stale) {
      socket.destroy();
      resolve(stale);
    }
    socket.setTimeout(500, () => finish(false));
    socket.once("connect", () => finish(false));
    socket.once("error", err => finish(["ECONNREFUSED", "ENOENT"].includes(err.code)));
  });
}

async function acquireCacheLock(cacheDir) {
  assertSafeDir(cacheDir);
  const pipe = cacheLockPath(cacheDir);
  const lock = net.createServer(socket => socket.destroy());
  function listen() {
    return new Promise((resolve, reject) => {
      lock.once("error", reject);
      lock.listen(pipe, () => {
        lock.off("error", reject);
        resolve();
      });
    });
  }
  try {
    try {
      await listen();
    } catch (err) {
      if (process.platform === "win32" || err.code !== "EADDRINUSE") throw err;
      const before = fs.lstatSync(pipe);
      if (!before.isSocket() || !await staleSocket(pipe)) throw err;
      const after = fs.lstatSync(pipe);
      if (!after.isSocket() || before.dev !== after.dev || before.ino !== after.ino) throw err;
      fs.unlinkSync(pipe);
      await listen();
    }
  } catch (err) {
    throw cacheLocked(err);
  }
  // net.Server.close also removes its bound Unix socket.
  return { release: () => new Promise(resolve => lock.close(resolve)) };
}

async function restoreLocked(cacheDir, dataDir, expectedHash, { allowStaleAudit = false } = {}) {
  validateHash(expectedHash);
  const lock = await acquireCacheLock(cacheDir);
  try {
    return restore(cacheDir, dataDir, expectedHash, { _lockHeld: true, allowStaleAudit });
  } finally {
    await lock.release();
  }
}

const USAGE = "請使用 --status [--data <dir>] [--cache <dir>] 檢查，或先停止服務並核對備份後使用 --restore <backupHash> [--allow-stale-audit] [--data <dir>] [--cache <dir>]。";

function resolveOptionDir(value, flag, fallback) {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("--") || /^[\\/]{2}|^[a-z]+:\/\//i.test(trimmed)) {
    throw new Error(`無效的 ${flag} 路徑，請提供本機目錄。`);
  }
  return path.resolve(trimmed);
}

function parseCliArgs(argv) {
  // parseArgs treats a flag-like hash as a missing option value.
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data" || arg === "--cache") {
      i++;
      continue;
    }
    if (arg === "--restore") validateHash(argv[i + 1]);
    if (arg.startsWith("--restore=")) validateHash(arg.slice("--restore=".length));
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        help: { type: "boolean" },
        status: { type: "boolean" },
        "allow-stale-audit": { type: "boolean" },
        restore: { type: "string" },
        data: { type: "string" },
        cache: { type: "string" }
      }
    });
  } catch {
    throw new Error(USAGE);
  }
  const { values } = parsed;
  const hasStatus = Boolean(values.status);
  const hasRestore = values.restore !== undefined;
  const allowStaleAudit = Boolean(values["allow-stale-audit"]);
  if (allowStaleAudit && !hasRestore) throw new Error(USAGE);
  if (values.help) {
    if (hasRestore || hasStatus) throw new Error(USAGE);
    return { mode: "help" };
  }
  if (hasStatus === hasRestore) {
    throw new Error(USAGE);
  }
  const expectedHash = hasRestore ? values.restore : null;
  const cacheDir = resolveOptionDir(values.cache, "--cache", path.resolve(__dirname, "../cache"));
  const dataDir = resolveOptionDir(values.data, "--data", path.resolve(__dirname, "../data"));
  return { mode: hasStatus ? "status" : "restore", expectedHash, cacheDir, dataDir, allowStaleAudit };
}

async function main() {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.mode === "help") console.log(USAGE);
    else if (cli.mode === "status") {
      console.log(JSON.stringify(inspect(cli.cacheDir, cli.dataDir), null, 2));
    } else {
      console.log(JSON.stringify(await restoreLocked(cli.cacheDir, cli.dataDir, cli.expectedHash, { allowStaleAudit: cli.allowStaleAudit }), null, 2));
    }
  } catch (err) {
    console.error(err.code || err.message);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { inspect, restore, parseCliArgs, cacheLockPath, isCacheLockedSync, restoreLocked,
  acquireCacheLock, isAuditConsistentWithBackup };
