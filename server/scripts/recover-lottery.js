const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { parseArgs } = require("node:util");
const help = require("../help");
const { decode, digest, assertMatchesDataset } = require("../lotteryState");
const { loadDataFiles } = require("../csvData");

function inspect(cacheDir, dataDir) {
  const data = loadDataFiles(dataDir);
  const primary = help.readOptional(path.join(cacheDir, help.STATE_FILENAME));
  const backup = help.readOptional(path.join(cacheDir, help.BACKUP_FILENAME));
  const audit = help.readOptional(path.join(cacheDir, help.AUDIT_CSV_FILENAME));
  const status = {
    primary: primary ? "invalid" : "missing",
    backup: backup ? "invalid" : "missing",
    audit: audit ? "unchecked" : "missing",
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
    status.canRestore = originalLost && data.ok && status.auditMatchesBackup;
  } catch { /* Invalid or mismatched backup. */ }
  return status;
}

function restore(cacheDir, dataDir, expectedHash) {
  const status = inspect(cacheDir, dataDir);
  if (!status.canRestore || status.backupHash !== expectedHash) {
    throw new Error("未能核對主檔、備份、名單及稽核結果。請保留所有檔案，暫停復原。");
  }
  const target = path.join(cacheDir, help.STATE_FILENAME);
  const backup = fs.readFileSync(path.join(cacheDir, help.BACKUP_FILENAME));
  if (digest(backup) !== expectedHash) throw new Error("備份已變更，請重新核對。");
  const damaged = help.readOptional(target);
  if (damaged) {
    const saved = path.join(cacheDir, "state.damaged-" + randomUUID() + ".json");
    fs.writeFileSync(saved, damaged, { flag: "wx", flush: true });
  }
  help.writeFileAtomic(target, backup);
  return inspect(cacheDir, dataDir);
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
  const expectedHash = hasRestore ? values.restore.trim() : null;
  if (hasRestore && (!expectedHash || expectedHash.startsWith("-"))) {
    throw new Error(USAGE);
  }
  const cacheDir = resolveOptionDir(values.cache, "--cache", path.resolve(__dirname, "../cache"));
  const dataDir = resolveOptionDir(values.data, "--data", path.resolve(__dirname, "../data"));
  return { mode: hasStatus ? "status" : "restore", expectedHash, cacheDir, dataDir };
}

if (require.main === module) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.mode === "status") {
      console.log(JSON.stringify(inspect(cli.cacheDir, cli.dataDir), null, 2));
    } else {
      console.log(JSON.stringify(restore(cli.cacheDir, cli.dataDir, cli.expectedHash), null, 2));
    }
  } catch (err) {
    console.error(err.code || err.message);
    process.exitCode = 1;
  }
}

module.exports = { inspect, restore, parseCliArgs };
