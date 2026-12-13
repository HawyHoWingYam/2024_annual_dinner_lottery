const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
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

if (require.main === module) {
  const args = process.argv.slice(2);
  const cacheDir = path.resolve(__dirname, "../cache");
  const dataDir = path.resolve(__dirname, "../data");
  try {
    if (args.length === 1 && args[0] === "--status") {
      console.log(JSON.stringify(inspect(cacheDir, dataDir), null, 2));
    } else if (args.length === 2 && args[0] === "--restore") {
      console.log(JSON.stringify(restore(cacheDir, dataDir, args[1]), null, 2));
    } else {
      throw new Error("請使用 --status 檢查，或先停止服務並核對備份後使用 --restore <backupHash>。");
    }
  } catch (err) {
    console.error(err.code || err.message);
    process.exitCode = 1;
  }
}

module.exports = { inspect, restore };
