const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const help = require("./help");
const lottery = require("./lotteryState");
const { findNextPrizeId } = require("../product/src/lottery/lotteryEngine.cjs");

// Single-writer, synchronous commit boundary. CSV and backup files are derived
// from the authoritative state. No exception from them may undo a saved draw.
class LotteryStore {
  constructor(cacheDir, data) {
    this.cacheDir = cacheDir;
    this.error = null;
    this.auditPending = false;
    this.backupAvailable = false;
    this.state = help.createDefaultState();
    try {
      const snapshot = help.readSnapshot(cacheDir);
      this.hash = snapshot.hash;
      lottery.assertMatchesDataset(snapshot.state, data);
      this.state = snapshot.state;
      this.state.selectedPrizeId = findNextPrizeId(data.prizes, this.state.records, this.state.selectedPrizeId);
      const latest = this.latest();
      if (latest && latest.status !== "completed") {
        // A restart must never replay a saved announcement or silently resume a reveal.
        latest.status = "interrupted";
      }
    } catch (err) {
      this.error = "無法核對抽獎主檔和設定資料。已停抽，請保留原檔並核對備份。";
      console.error("[lottery] " + this.error, err.code || err.message);
    }

    try {
      const raw = help.readOptional(path.join(cacheDir, help.BACKUP_FILENAME));
      if (raw) {
        const backup = lottery.decode(raw);
        lottery.assertMatchesDataset(backup, data);
        this.backupAvailable = Boolean(this.error) || lottery.digest(raw) === this.hash;
      }
    } catch { /* A bad mirror cannot invalidate a confirmed primary. */ }
    if (!this.error) {
      try {
        const audit = help.readOptional(path.join(cacheDir, help.AUDIT_CSV_FILENAME));
        this.auditPending = audit ? audit.toString() !== help.buildAuditCsv(this.state.records) :
          this.state.records.length > 0;
      } catch {
        this.auditPending = true;
      }
    }
  }

  latest() {
    return this.state.rounds.at(-1) || null;
  }

  active() {
    const latest = this.latest();
    return Boolean(latest && latest.status !== "completed");
  }

  verifyDisk() {
    const raw = help.readOptional(path.join(this.cacheDir, help.STATE_FILENAME));
    const missingPrimary = raw === null && [help.BACKUP_FILENAME, help.AUDIT_CSV_FILENAME]
      .some(file => fs.existsSync(path.join(this.cacheDir, file)));
    if (missingPrimary || (raw === null ? null : lottery.digest(raw)) !== this.hash) {
      this.error = "抽獎主檔在服務執行期間有變更，請停止開抽並核對備份。";
      throw new Error(this.error);
    }
  }

  repairAudit() {
    if (this.error) return false;
    try {
      this.verifyDisk();
      if (this.hash === null) return false;
      help.writeAuditCsv(this.cacheDir, this.state.records);
      this.auditPending = false;
      return true;
    } catch {
      this.auditPending = true;
      return false;
    }
  }

  commit(patch, data, { audit = false, presentation = false, csv = null } = {}) {
    if (this.error) throw new Error(this.error);
    const next = {
      ...this.state,
      ...patch,
      version: this.state.version + (presentation ? 0 : 1),
      nextRoundId: presentation ? this.state.nextRoundId : randomUUID(),
      datasetDigest: lottery.datasetDigest(data)
    };
    lottery.assertMatchesDataset(next, data);

    // During an import restore the previous bytes if the authoritative write
    // fails. A crash between renames is detected by the dataset digest at boot.
    let previous;
    if (csv) {
      this.verifyDisk();
      previous = help.readOptional(csv.path);
      help.writeFileAtomic(csv.path, csv.content);
    }
    try {
      const saved = help.saveStateAtomic(this.cacheDir, next, this.hash);
      this.state = next;
      this.hash = saved.hash;
      this.backupAvailable = saved.backupAvailable;
    } catch (err) {
      if (err.code === "STALE_FILE") this.error = err.message;
      if (csv) {
        try {
          if (previous === null) fs.unlinkSync(csv.path);
          else help.writeFileAtomic(csv.path, previous);
        } catch {
          this.error = "CSV 復原失敗。已停抽，請核對名單和抽獎主檔。";
        }
      }
      throw err;
    }
    if (audit) this.repairAudit();
    return next;
  }
}

module.exports = { LotteryStore };
