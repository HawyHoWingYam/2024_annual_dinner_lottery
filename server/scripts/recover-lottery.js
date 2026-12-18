const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { parseArgs } = require("node:util");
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
    path.join(fs.realpathSync.native(path.dirname(dir)), path.basename(dir));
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

function inspect(cacheDir, dataDir, { _lockHeld = false } = {}) {
  const data = loadDataFiles(dataDir);
  const primary = help.readOptional(path.join(cacheDir, help.STATE_FILENAME));
  const backup = help.readOptional(path.join(cacheDir, help.BACKUP_FILENAME));
  const audit = help.readOptional(path.join(cacheDir, help.AUDIT_CSV_FILENAME));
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
    status.auditMatchesBackup = Boolean(audit && audit.toString() === help.buildAuditCsv(state.records));
    const originalLost = status.primary === "missing" || status.primary === "invalid";
    // Never overwrite a readable primary, or guess which of two different
    // winner lists is correct. An operator can still inspect all source files.
    status.canRestore = originalLost && data.ok && status.auditMatchesBackup && !status.cacheLocked;
  } catch { /* Invalid or mismatched backup. */ }
  return status;
}

function restore(cacheDir, dataDir, expectedHash, { _lockHeld = false } = {}) {
  validateHash(expectedHash);
  function checkLock() {
    if (!_lockHeld && isCacheLockedSync(cacheDir)) throw cacheLocked();
  }
  checkLock();
  const target = path.join(cacheDir, help.STATE_FILENAME);
  const initialPrimary = help.readOptional(target);
  const initialPrimaryDigest = initialPrimary ? digest(initialPrimary) : null;
  const status = inspect(cacheDir, dataDir, { _lockHeld });
  if (status.cacheLocked) throw cacheLocked();
  if (!status.canRestore || status.backupHash !== expectedHash) {
    throw new Error("未能核對主檔、備份、名單及稽核結果。請保留所有檔案，暫停復原。");
  }
  const backup = fs.readFileSync(path.join(cacheDir, help.BACKUP_FILENAME));
  if (digest(backup) !== expectedHash) throw new Error("備份已變更，請重新核對。");
  const backupState = decode(backup);
  const audit = help.readOptional(path.join(cacheDir, help.AUDIT_CSV_FILENAME));
  if (audit?.toString() !== help.buildAuditCsv(backupState.records)) throw new Error("Audit changed during recovery");

  function checkPrimary() {
    checkLock();
    const current = help.readOptional(target);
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
  help.writeFileAtomic(target, backup);
  return inspect(cacheDir, dataDir, { _lockHeld });
}

async function restoreLocked(cacheDir, dataDir, expectedHash) {
  validateHash(expectedHash);
  const lock = net.createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      lock.once("error", reject);
      lock.listen(cacheLockPath(cacheDir), resolve);
    });
  } catch (err) {
    throw cacheLocked(err);
  }
  try {
    return restore(cacheDir, dataDir, expectedHash, { _lockHeld: true });
  } finally {
    await new Promise(resolve => lock.close(resolve));
  }
}

const USAGE = "請使用 --status [--data <dir>] [--cache <dir>] 檢查，或先停止服務並核對備份後使用 --restore <backupHash> [--data <dir>] [--cache <dir>]。";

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
  for (const [i, arg] of argv.entries()) {
    if (arg === "--restore") validateHash(argv[i + 1]);
    if (arg.startsWith("--restore=")) validateHash(arg.slice("--restore=".length));
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        status: { type: "boolean" },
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
  if (hasStatus === hasRestore) {
    throw new Error(USAGE);
  }
  const expectedHash = hasRestore ? values.restore : null;
  const cacheDir = resolveOptionDir(values.cache, "--cache", path.resolve(__dirname, "../cache"));
  const dataDir = resolveOptionDir(values.data, "--data", path.resolve(__dirname, "../data"));
  return { mode: hasStatus ? "status" : "restore", expectedHash, cacheDir, dataDir };
}

async function main() {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.mode === "status") {
      console.log(JSON.stringify(inspect(cli.cacheDir, cli.dataDir), null, 2));
    } else {
      console.log(JSON.stringify(await restoreLocked(cli.cacheDir, cli.dataDir, cli.expectedHash), null, 2));
    }
  } catch (err) {
    console.error(err.code || err.message);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { inspect, restore, parseCliArgs, cacheLockPath, isCacheLockedSync, restoreLocked };
