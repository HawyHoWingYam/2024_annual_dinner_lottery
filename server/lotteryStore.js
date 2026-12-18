const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const help = require("./help");
const { prepareMirrorPath, canonicalMirrorPathAsync, assertSafeMirrorDestination } = require("./scripts/eventPaths.cjs");
const lottery = require("./lotteryState");
const { findNextPrizeId } = require("../product/src/lottery/lotteryEngine.cjs");

const MAX_MIRROR_STATE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MIRROR_RETRY_MS = 5000;

function detectMirrorDivergence(existing, local) {
  const prefix = "Divergent USB mirror: ";
  if (existing.version > local.version) return prefix + "newer version";
  if (existing.records.length > local.records.length) return prefix + "more winner records";
  if (!existing.records.length) return null;
  if (existing.datasetDigest && local.datasetDigest && existing.datasetDigest !== local.datasetDigest) {
    return prefix + "winner records belong to a different dataset";
  }
  const localById = new Map(local.records.map(r => [r.recordId, r]));
  for (const prev of existing.records) {
    const curr = localById.get(prev.recordId);
    if (!curr) return prefix + "winner records missing from local state";
    if (prev.participantId !== curr.participantId || prev.prizeId !== curr.prizeId ||
        prev.ticketNo !== curr.ticketNo || (prev.slotIndex ?? null) !== (curr.slotIndex ?? null)) {
      return prefix + "winner record fields diverged";
    }
    if (prev.status === "VOIDED") {
      if (curr.status !== "VOIDED") return prefix + "voided winner record would be reverted to VALID";
      if (prev.voidedAt !== curr.voidedAt) return prefix + "voided winner timestamp diverged";
    } else if (prev.status !== curr.status || (prev.voidedAt ?? null) !== (curr.voidedAt ?? null)) {
      if (!(prev.status === "VALID" && curr.status === "VOIDED" && local.version > existing.version)) {
        return prefix + "winner record status diverged";
      }
    }
  }
  return null;
}

function decodeMirror(bytes) {
  try { return lottery.decode(bytes); } catch { return null; } // Allow repair of corrupt copies.
}

function hasDiskEntry(filePath) {
  try {
    return Boolean(fs.lstatSync(filePath, { throwIfNoEntry: false }));
  } catch (err) {
    return err.code !== "ENOENT";
  }
}

async function readBoundedMirrorFile(fsp, destPath, maxBytes) {
  const lstatFn = typeof fsp?.lstat === "function" ? fsp.lstat.bind(fsp) : fs.promises.lstat;
  function checkSize(size) {
    if (size > maxBytes) {
      throw Object.assign(new Error("MIRROR_TOO_LARGE"), {
        code: "MIRROR_TOO_LARGE", reason: `USB mirror state.json exceeds ${maxBytes} byte limit`
      });
    }
  }
  function checkFile(st) {
    if (st.isSymbolicLink?.() || !st.isFile()) {
      throw Object.assign(new Error("INVALID_MIRROR_PATH"), {
        code: "INVALID_MIRROR_PATH", reason: "USB mirror state.json must be a regular file, not a link"
      });
    }
    checkSize(st.size);
  }

  let entry;
  try {
    entry = await lstatFn(destPath);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  checkFile(entry);
  if (fsp && fsp !== fs.promises && typeof fsp.readFile === "function" && fsp.readFile !== fs.promises.readFile) {
    const bytes = await fsp.readFile(destPath);
    checkSize(bytes.length);
    return bytes;
  }

  const fh = await fs.promises.open(destPath, "r");
  try {
    checkFile(await fh.stat());
    const chunks = [];
    let total = 0;
    // Probe one byte beyond the limit even if the file grows after stat.
    while (true) {
      const chunk = Buffer.allocUnsafe(Math.min(65536, maxBytes - total + 1));
      const { bytesRead } = await fh.read(chunk);
      if (!bytesRead) break;
      total += bytesRead;
      checkSize(total);
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await fh.close();
  }
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function withMirrorRetry(validate, operation) {
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await validate();
      await operation();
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

async function unlinkAsyncWithRetry(fsp, filePath, validate) {
  try {
    await withMirrorRetry(validate, () => fsp.unlink(filePath));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

// Single-writer, synchronous commit boundary. CSV, local .bak, and optional
// async USB mirror are derived from authoritative committed bytes. No mirror
// failure may ever block or undo a locally committed draw.
class LotteryStore {
  constructor(cacheDir, data, { mirrorDir = null, dataDir = data?.dataDir, mirrorRetryMs = DEFAULT_MIRROR_RETRY_MS, mirrorFs = null,
    onMirrorStatus = null, maxMirrorStateBytes = MAX_MIRROR_STATE_BYTES } = {}) {
    this.cacheDir = cacheDir;
    this.error = null;
    this.auditPending = false;
    this.backupAvailable = false;
    this.state = help.createDefaultState();
    this.commitSeq = 0;
    this.mirrorDir = null;
    if (mirrorDir) {
      const checked = prepareMirrorPath({ data: dataDir, cache: cacheDir, mirror: mirrorDir });
      this.mirrorDir = checked.mirror;
      this.expectedMirrorDir = null;
      this.mirrorProtectedRoots = checked.protectedRoots;
    }
    this.mirrorIdentity = null;
    this._pendingStartupInspect = null;
    this._maxMirrorStateBytes = Number.isSafeInteger(maxMirrorStateBytes) && maxMirrorStateBytes > 0
      ? maxMirrorStateBytes : MAX_MIRROR_STATE_BYTES;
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
      this._pendingStartupInspect = { state: structuredClone(this.state) };
      this._startMirrorPump();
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
      if (!this._mirrorClosed && (this._pendingMirror || this._pendingStartupInspect) && !this._mirrorInFlight) {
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

  async _ensureExpectedMirrorDir() {
    if (this.expectedMirrorDir) return this.expectedMirrorDir;
    const canonical = await canonicalMirrorPathAsync(this.mirrorDir, this.mirrorProtectedRoots, this._mirrorFs);
    this.mirrorDir = canonical;
    this.expectedMirrorDir = canonical;
    this.mirrorStatus.dir = canonical;
    return canonical;
  }

  async _inspectMirrorStartup(localState) {
    await this._ensureExpectedMirrorDir();
    const identity = await assertSafeMirrorDestination(
      this.mirrorDir, this.mirrorProtectedRoots, this.expectedMirrorDir, null, this._mirrorFs);
    if (!identity) return;
    this.mirrorIdentity = identity;
    const bytes = await readBoundedMirrorFile(this._mirrorFs,
      path.join(this.mirrorDir, help.STATE_FILENAME), this._maxMirrorStateBytes);
    const existing = bytes && decodeMirror(bytes);
    const reason = existing && detectMirrorDivergence(existing, localState);
    if (reason) throw Object.assign(new Error("MIRROR_DIVERGENT"), { code: "MIRROR_DIVERGENT", reason });
  }

  async _writeMirrorAtomic(job) {
    await this._ensureExpectedMirrorDir();
    const fsp = this._mirrorFs;
    // Allow re-creation and dev/ino refresh across USB replugs or spare-stick
    // swaps on a verified safe mirror path, then pin identity across open->rename.
    let writeIdentity = await assertSafeMirrorDestination(
      this.mirrorDir, this.mirrorProtectedRoots, this.expectedMirrorDir, null, fsp);
    if (!writeIdentity) {
      await fsp.mkdir(this.mirrorDir, { recursive: true });
      writeIdentity = await assertSafeMirrorDestination(
        this.mirrorDir, this.mirrorProtectedRoots, this.expectedMirrorDir, null, fsp);
    }
    if (!writeIdentity) throw new Error("USB mirror directory disappeared");
    this.mirrorIdentity = writeIdentity;
    const validate = async () => {
      writeIdentity = await assertSafeMirrorDestination(
        this.mirrorDir, this.mirrorProtectedRoots, this.expectedMirrorDir, writeIdentity, fsp);
      this.mirrorIdentity = writeIdentity;
    };
    const destPath = path.join(this.mirrorDir, help.STATE_FILENAME);
    const existingBytes = await readBoundedMirrorFile(fsp, destPath, this._maxMirrorStateBytes);
    if (existingBytes) {
      const existingDigest = lottery.digest(existingBytes);
      // Only a known copy from this session may be cleared by a local reset.
      if (existingDigest !== job.digest && existingDigest !== this.mirrorStatus.lastSyncedDigest) {
        const existing = decodeMirror(existingBytes);
        const reason = existing && detectMirrorDivergence(existing, lottery.decode(job.bytes));
        if (reason) throw Object.assign(new Error("MIRROR_DIVERGENT"), { code: "MIRROR_DIVERGENT", reason });
      }
    }
    const suffix = `${process.pid}.${job.seq}.${randomUUID()}`;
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
      await withMirrorRetry(validate, () => fsp.rename(tmpPath, destPath));
    } catch (err) {
      if (handle) {
        try { await handle.close(); } catch (_) {}
      }
      if (created) {
        try {
          await unlinkAsyncWithRetry(fsp, tmpPath, validate);
        } catch { /* Never clean up through a redirected path. */ }
      }
      throw err;
    }
  }

  _recordMirrorFailure(err) {
    const nowIso = new Date().toISOString();
    const message = err?.reason || (err?.code ? `${err.code}: ${err.message}` : (err?.message || "USB 鏡像寫入失敗"));
    this.mirrorStatus.lastAttemptAt = nowIso;
    this.mirrorStatus.error = this.mirrorStatus.lastError = message;
    this.mirrorStatus.consecutiveFailures += 1;
    this.mirrorStatus.status = "error";
  }

  _startMirrorPump() {
    if (this._mirrorInFlight || this._mirrorClosed || !this.mirrorDir) return;
    this._mirrorInFlight = (async () => {
      try {
        while ((this._pendingMirror || this._pendingStartupInspect) && !this._mirrorClosed) {
          const inspect = this._pendingStartupInspect;
          this._pendingStartupInspect = null;
          if (!this._pendingMirror) {
            try {
              await this._inspectMirrorStartup(inspect.state);
            } catch (err) {
              this._recordMirrorFailure(err);
              this._notifyMirrorStatus();
            }
            continue;
          }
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
            this._recordMirrorFailure(err);
            // Retain the failed snapshot if no newer commit superseded it so replug recovers automatically.
            if (!this._pendingMirror) {
              this._pendingMirror = job;
            }
            this.mirrorStatus.lagCommits = Math.max(0, this.commitSeq - this.mirrorStatus.syncedSeq);
            this._notifyMirrorStatus();
            if (err?.code !== "MIRROR_DIVERGENT") this._scheduleMirrorRetry();
            else if (this._pendingMirror !== job) continue;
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
    if (!this._mirrorClosed && (this._pendingMirror || this._pendingStartupInspect) && !this._mirrorInFlight) {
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
    if (this.mirrorDir && !wasClosed && (this._mirrorInFlight || this._pendingStartupInspect || (this._pendingMirror && this.mirrorStatus.status !== "error"))) {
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
    const stale = () => {
      this.error = "抽獎主檔在服務執行期間有變更，請停止開抽並核對備份。";
      throw Object.assign(new Error(this.error), { code: "STALE_FILE" });
    };
    const statePath = path.join(this.cacheDir, help.STATE_FILENAME);
    const entry = fs.lstatSync(statePath, { throwIfNoEntry: false });
    if (entry && (entry.isSymbolicLink() || !entry.isFile())) stale();
    const raw = help.readOptional(statePath);
    const missingPrimary = raw === null && [help.BACKUP_FILENAME, help.AUDIT_CSV_FILENAME]
      .some(file => hasDiskEntry(path.join(this.cacheDir, file)));
    if (missingPrimary || (raw === null ? null : lottery.digest(raw)) !== this.hash) stale();
  }

  repairAudit({ throwOnTamper = false } = {}) {
    if (this.error) {
      if (throwOnTamper) throw new Error(this.error);
      return false;
    }
    try {
      this.verifyDisk();
    } catch (err) {
      this.auditPending = true;
      if (throwOnTamper) throw err;
      return false;
    }
    if (this.hash === null) return false;
    try {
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
    if (audit) this.repairAudit({ throwOnTamper: true });
    return next;
  }
}

module.exports = { LotteryStore, detectMirrorDivergence, MAX_MIRROR_STATE_BYTES };
