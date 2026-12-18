const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const help = require("./help");
const { checkMirrorPath, assertSafeMirrorDestination } = require("./scripts/eventPaths.cjs");
const lottery = require("./lotteryState");
const { findNextPrizeId } = require("../product/src/lottery/lotteryEngine.cjs");

const DEFAULT_MIRROR_RETRY_MS = 5000;

function detectMirrorDivergence(existing, local) {
  const prefix = "Divergent USB mirror: ";
  if (existing.version > local.version) return prefix + "newer version";
  if (existing.records.length > local.records.length) return prefix + "more winner records";
  if (!existing.records.length) return null;
  if (existing.datasetDigest && local.datasetDigest && existing.datasetDigest !== local.datasetDigest) {
    return prefix + "winner records belong to a different dataset";
  }
  const ids = new Set(local.records.map(record => record.recordId));
  return existing.records.some(record => !ids.has(record.recordId)) ?
    prefix + "winner records missing from local state" : null;
}

function decodeMirror(bytes) {
  try { return lottery.decode(bytes); } catch { return null; } // Allow repair of corrupt copies.
}

function sleepMs(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}

async function renameAsyncWithRetry(fsp, srcPath, destPath, validate) {
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await validate();
      await fsp.rename(srcPath, destPath);
      return;
    } catch (err) {
      const retryable = err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES");
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      await sleepMs(15 * attempt);
    }
  }
}

// Single-writer, synchronous commit boundary. CSV, local .bak, and optional
// async USB mirror are derived from authoritative committed bytes. No mirror
// failure may ever block or undo a locally committed draw.
class LotteryStore {
  constructor(cacheDir, data, { mirrorDir = null, dataDir = data?.dataDir, mirrorRetryMs = DEFAULT_MIRROR_RETRY_MS, mirrorFs = null, onMirrorStatus = null } = {}) {
    this.cacheDir = cacheDir;
    this.error = null;
    this.auditPending = false;
    this.backupAvailable = false;
    this.state = help.createDefaultState();
    this.commitSeq = 0;
    this.mirrorDir = null;
    if (mirrorDir) {
      const checked = checkMirrorPath({ data: dataDir, cache: cacheDir, mirror: mirrorDir });
      this.mirrorDir = checked.mirror;
      this.expectedMirrorDir = checked.mirror;
      this.mirrorProtectedRoots = checked.protectedRoots;
      const initialStat = fs.lstatSync(this.mirrorDir, { bigint: true, throwIfNoEntry: false });
      this.mirrorIdentity = initialStat && !initialStat.isSymbolicLink() && initialStat.isDirectory()
        ? { dev: initialStat.dev, ino: initialStat.ino }
        : null;
    }
    this.mirrorRetryMs = Number.isFinite(mirrorRetryMs) && mirrorRetryMs > 0 ? mirrorRetryMs : DEFAULT_MIRROR_RETRY_MS;
    this._mirrorFs = mirrorFs || fs.promises;
    this._onMirrorStatus = typeof onMirrorStatus === "function" ? onMirrorStatus : null;
    this._pendingMirror = null;
    this._mirrorInFlight = null;
    this._mirrorRetryTimer = null;
    this._mirrorClosed = false;
    this._lastNotifiedMirrorKey = "";
    this.mirrorStatus = {
      enabled: Boolean(this.mirrorDir),
      dir: this.mirrorDir,
      status: this.mirrorDir ? "idle" : "disabled",
      commitSeq: 0,
      syncedSeq: 0,
      lagCommits: 0,
      lastSyncedDigest: null,
      lastSyncedAt: null,
      lastAttemptAt: null,
      lastError: null,
      error: null,
      consecutiveFailures: 0
    };

    let initialRawBytes = null;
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
      if (this.hash !== null) {
        const rawOnDisk = help.readOptional(path.join(cacheDir, help.STATE_FILENAME));
        if (rawOnDisk && lottery.digest(rawOnDisk) === this.hash) {
          initialRawBytes = Buffer.from(rawOnDisk);
        }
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

    if (!this.error && this.mirrorDir && !initialRawBytes) {
      const dest = path.join(this.mirrorDir, help.STATE_FILENAME);
      let reason;
      try {
        const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
        if (stat?.isFile() && !stat.isSymbolicLink()) {
          const existing = decodeMirror(fs.readFileSync(dest));
          if (existing) reason = detectMirrorDivergence(existing, this.state);
        }
      } catch (err) {
        if (err.code !== "ENOENT") reason = "Unable to inspect USB mirror";
      }
      if (reason) {
        Object.assign(this.mirrorStatus, {
          status: "error", error: reason, lastError: reason,
          lastAttemptAt: new Date().toISOString(), consecutiveFailures: 1
        });
      }
    }
    if (!this.error && this.mirrorDir && initialRawBytes && this.hash) {
      this.commitSeq = 1;
      this._enqueueMirror({
        seq: this.commitSeq,
        version: this.state.version,
        bytes: initialRawBytes,
        digest: this.hash,
        committedAt: new Date().toISOString()
      });
    }
  }

  getMirrorStatus() {
    return { ...this.mirrorStatus };
  }

  _notifyMirrorStatus() {
    if (!this._onMirrorStatus) return;
    const snap = this.getMirrorStatus();
    const key = JSON.stringify([
      snap.status, snap.commitSeq, snap.syncedSeq, snap.lagCommits,
      snap.lastSyncedDigest, snap.lastSyncedAt, snap.lastError
    ]);
    if (key === this._lastNotifiedMirrorKey) return;
    this._lastNotifiedMirrorKey = key;
    try {
      this._onMirrorStatus(snap);
    } catch (_) {
      // Never let a listener break mirror recovery
    }
  }

  _clearMirrorRetryTimer() {
    if (this._mirrorRetryTimer) {
      clearTimeout(this._mirrorRetryTimer);
      this._mirrorRetryTimer = null;
    }
  }

  _scheduleMirrorRetry() {
    if (this._mirrorClosed || !this.mirrorDir || !this._pendingMirror || this._mirrorRetryTimer) return;
    this._mirrorRetryTimer = setTimeout(() => {
      this._mirrorRetryTimer = null;
      if (!this._mirrorClosed && this._pendingMirror && !this._mirrorInFlight) {
        this._startMirrorPump();
      }
    }, this.mirrorRetryMs);
    if (typeof this._mirrorRetryTimer.unref === "function") {
      this._mirrorRetryTimer.unref();
    }
  }

  _enqueueMirror(snapshot) {
    if (!this.mirrorDir || this._mirrorClosed) return;
    // Coalesce by commit sequence: always keep only the newest immutable snapshot.
    if (!this._pendingMirror || snapshot.seq >= this._pendingMirror.seq) {
      this._pendingMirror = snapshot;
    }
    this.mirrorStatus.commitSeq = Math.max(this.mirrorStatus.commitSeq, snapshot.seq);
    this.mirrorStatus.lagCommits = Math.max(0, this.mirrorStatus.commitSeq - this.mirrorStatus.syncedSeq);
    this._clearMirrorRetryTimer();
    if (!this._mirrorInFlight) {
      this._startMirrorPump();
    }
  }

  async _writeMirrorAtomic(job) {
    const fsp = this._mirrorFs;
    // Allow re-creation and dev/ino refresh across USB replugs or spare-stick
    // swaps on a verified safe mirror path, then pin identity across open->rename.
    let writeIdentity = await assertSafeMirrorDestination(
      this.mirrorDir, this.mirrorProtectedRoots, this.expectedMirrorDir, null);
    if (!writeIdentity) {
      await fsp.mkdir(this.mirrorDir, { recursive: true });
      writeIdentity = await assertSafeMirrorDestination(
        this.mirrorDir, this.mirrorProtectedRoots, this.expectedMirrorDir, null);
    }
    if (!writeIdentity) throw new Error("USB mirror directory disappeared");
    this.mirrorIdentity = writeIdentity;
    const validate = async () => {
      writeIdentity = await assertSafeMirrorDestination(
        this.mirrorDir, this.mirrorProtectedRoots, this.expectedMirrorDir, writeIdentity);
      this.mirrorIdentity = writeIdentity;
    };
    const destPath = path.join(this.mirrorDir, help.STATE_FILENAME);
    let existingBytes;
    try {
      existingBytes = await (typeof fsp.readFile === "function" ? fsp : fs.promises).readFile(destPath);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    if (existingBytes) {
      const existingDigest = lottery.digest(existingBytes);
      // Only a known copy from this session may be cleared by a local reset.
      if (existingDigest !== job.digest && existingDigest !== this.mirrorStatus.lastSyncedDigest) {
        const existing = decodeMirror(existingBytes);
        const reason = existing && detectMirrorDivergence(existing, lottery.decode(job.bytes));
        if (reason) throw Object.assign(new Error("MIRROR_DIVERGENT"), { code: "MIRROR_DIVERGENT", reason });
      }
    }
    const suffix = `${process.pid}.${job.seq}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
    const tmpPath = path.join(this.mirrorDir, `.${help.STATE_FILENAME}.${suffix}.tmp`);
    let handle = null;
    let created = false;
    try {
      handle = await fsp.open(tmpPath, "wx");
      created = true;
      await validate();
      await handle.writeFile(job.bytes);
      if (typeof handle.sync === "function") {
        await handle.sync();
      }
      await handle.close();
      handle = null;
      await renameAsyncWithRetry(fsp, tmpPath, destPath, validate);
    } catch (err) {
      if (handle) {
        try { await handle.close(); } catch (_) {}
      }
      if (created) {
        try {
          await validate();
          await fsp.unlink(tmpPath);
        } catch { /* Never clean up through a redirected path. */ }
      }
      throw err;
    }
  }

  _startMirrorPump() {
    if (this._mirrorInFlight || this._mirrorClosed || !this.mirrorDir) return;
    this._mirrorInFlight = (async () => {
      try {
        while (this._pendingMirror && !this._mirrorClosed) {
          const job = this._pendingMirror;
          this._pendingMirror = null;
          if (job.seq <= this.mirrorStatus.syncedSeq) continue;

          this.mirrorStatus.status = "syncing";
          this.mirrorStatus.lagCommits = Math.max(0, this.commitSeq - this.mirrorStatus.syncedSeq);
          this._notifyMirrorStatus();

          try {
            await this._writeMirrorAtomic(job);
            const nowIso = new Date().toISOString();
            this.mirrorStatus.syncedSeq = job.seq;
            this.mirrorStatus.lastSyncedDigest = job.digest;
            this.mirrorStatus.lastSyncedAt = nowIso;
            this.mirrorStatus.lastAttemptAt = nowIso;
            this.mirrorStatus.error = this.mirrorStatus.lastError = null;
            this.mirrorStatus.consecutiveFailures = 0;
            this.mirrorStatus.lagCommits = Math.max(0, this.commitSeq - this.mirrorStatus.syncedSeq);
            this.mirrorStatus.status = this._pendingMirror ? "syncing" : "synced";
            this._notifyMirrorStatus();
          } catch (err) {
            const nowIso = new Date().toISOString();
            const message = err?.reason || (err?.code ? `${err.code}: ${err.message}` : (err?.message || "USB 鏡像寫入失敗"));
            this.mirrorStatus.lastAttemptAt = nowIso;
            this.mirrorStatus.error = this.mirrorStatus.lastError = message;
            this.mirrorStatus.consecutiveFailures += 1;
            this.mirrorStatus.status = "error";
            // Retain the failed snapshot if no newer commit superseded it so replug recovers automatically.
            if (!this._pendingMirror) {
              this._pendingMirror = job;
            }
            this.mirrorStatus.lagCommits = Math.max(0, this.commitSeq - this.mirrorStatus.syncedSeq);
            this._notifyMirrorStatus();
            this._scheduleMirrorRetry();
            break;
          }
        }
      } finally {
        this._mirrorInFlight = null;
        if (!this._mirrorClosed && this._pendingMirror && !this._mirrorRetryTimer && this.mirrorStatus.status !== "error") {
          this._startMirrorPump();
        }
      }
    })();
  }

  async flushMirror(timeoutMs = 2500) {
    if (!this.mirrorDir) {
      return { flushed: true, timedOut: false, status: this.getMirrorStatus() };
    }
    this._clearMirrorRetryTimer();
    if (!this._mirrorClosed && this._pendingMirror && !this._mirrorInFlight) {
      this._startMirrorPump();
    }
    if (!this._mirrorInFlight) {
      return {
        flushed: this.mirrorStatus.lagCommits === 0 && this.mirrorStatus.status !== "error",
        timedOut: false,
        status: this.getMirrorStatus()
      };
    }
    let timedOut = false;
    let timer = null;
    try {
      await Promise.race([
        this._mirrorInFlight,
        new Promise(resolve => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, Math.max(10, Number(timeoutMs) || 2500));
          if (typeof timer.unref === "function") timer.unref();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return {
      flushed: !timedOut && this.mirrorStatus.lagCommits === 0 && this.mirrorStatus.status !== "error" && !this._mirrorInFlight,
      timedOut,
      status: this.getMirrorStatus()
    };
  }

  async closeMirror(timeoutMs = 2500) {
    const wasClosed = this._mirrorClosed;
    let timedOut = false;
    if (this.mirrorDir && !wasClosed && (this._mirrorInFlight || (this._pendingMirror && this.mirrorStatus.status !== "error"))) {
      ({ timedOut } = await this.flushMirror(timeoutMs));
    }
    this._mirrorClosed = true;
    this._clearMirrorRetryTimer();
    const status = this.getMirrorStatus();
    const flushed = !this.mirrorDir || (!timedOut && status.lagCommits === 0 && status.status !== "error" && !this._mirrorInFlight);
    if (!wasClosed && this.mirrorDir && !flushed) {
      console.warn("[lottery] Shutdown completed with unsynced USB mirror state", {
        status: status.status, lagCommits: status.lagCommits, timedOut, lastError: status.lastError
      });
    }
    return { flushed, timedOut, status };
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
    let saved;
    try {
      saved = help.saveStateAtomic(this.cacheDir, next, this.hash);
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
    this.commitSeq += 1;
    if (this.mirrorDir) {
      // Snapshot immutable committed bytes + verified digest right after local sync commit.
      const committedBytes = Buffer.from(lottery.encode(next), "utf8");
      this._enqueueMirror({
        seq: this.commitSeq,
        version: next.version,
        bytes: committedBytes,
        digest: saved.hash,
        committedAt: new Date().toISOString()
      });
    }
    if (audit) this.repairAudit();
    return next;
  }
}

module.exports = { LotteryStore };
