const fs = require("fs");
const crypto = require("node:crypto");
const path = require("path");
const xlsxModule = require("node-xlsx");
const { UTF8_BOM, formatCsv } = require("./csvData");
const lottery = require("./lotteryState");

const xlsx = xlsxModule && typeof xlsxModule.build === "function" ? xlsxModule : xlsxModule.default;

const STATE_FILENAME = "state.json";
const BACKUP_FILENAME = "state.json.bak";
const AUDIT_CSV_FILENAME = "lottery_results.csv";

const AUDIT_HEADERS = [
  "獎項編號",
  "輪次標籤",
  "抽獎主題(A)",
  "具體獎品(B)",
  "內部層級",
  "票號",
  "參加者ID",
  "姓名",
  "部門",
  "組別",
  "狀態",
  "抽出時間",
  "作廢時間"
];

function createDefaultState() {
  return lottery.newState();
}

const retryWait = new Int32Array(new SharedArrayBuffer(4));
const bomBytes = Buffer.from(UTF8_BOM);

function withWindowsRetry(operation) {
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return operation();
    } catch (err) {
      const retryable = err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES");
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      // Give transient Windows sharing locks time to clear. Keep the single
      // synchronous commit short (at most 30 ms of retry delays per rename).
      if (process.platform === "win32") {
        Atomics.wait(retryWait, 0, 0, 5 * attempt);
      }
    }
  }
}

function renameWithWindowsRetry(srcPath, destPath) {
  withWindowsRetry(() => fs.renameSync(srcPath, destPath));
}

function unlinkWithWindowsRetry(filePath) {
  try {
    withWindowsRetry(() => fs.unlinkSync(filePath));
  } catch {
    // Already absent or still inaccessible. Keep the original write error.
  }
}

function encodeBytes(content, bom) {
  if (content instanceof Uint8Array || Buffer.isBuffer(content)) {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    return bom && !bytes.subarray(0, bomBytes.length).equals(bomBytes)
      ? Buffer.concat([bomBytes, bytes]) : bytes;
  }
  const text = String(content ?? "");
  return Buffer.from(bom && !text.startsWith(UTF8_BOM) ? UTF8_BOM + text : text, "utf8");
}

/**
 * Write content to filePath atomically via same-directory temp file + rename.
 * Optionally ensures a UTF-8 BOM prefix for text/CSV content.
 */
function writeFileAtomic(filePath, content, { bom = false } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new TypeError("filePath must be a non-empty string");
  }
  const targetPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const bytes = encodeBytes(content, bom === true);
  let tmpPath;
  let tmpCreated = false;
  let fd = null;

  try {
    for (let retries = 0; ; retries++) {
      tmpPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      try {
        fd = fs.openSync(tmpPath, "wx");
        tmpCreated = true;
        break;
      } catch (err) {
        if (err.code !== "EEXIST" || retries === 3) throw err;
      }
    }
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw Object.assign(new Error("Write made no progress"), { code: "EIO" });
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    renameWithWindowsRetry(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* Preserve the original error. */ }
    }
    if (tmpCreated) unlinkWithWindowsRetry(tmpPath);
    throw err;
  }
}

function readOptional(filePath) {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function pathPresent(filePath) {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (err) {
    return err.code !== "ENOENT";
  }
}

function hasCompanion(cacheDir) {
  return [BACKUP_FILENAME, AUDIT_CSV_FILENAME].some(file => pathPresent(path.join(cacheDir, file)));
}

function readSnapshot(cacheDir) {
  const raw = readOptional(path.join(cacheDir, STATE_FILENAME));
  if (raw !== null) return { state: lottery.decode(raw), hash: lottery.digest(raw) };
  if (hasCompanion(cacheDir)) {
    throw new Error("抽獎主檔遺失，請先核對備份");
  }
  return { state: createDefaultState(), hash: null };
}

function loadState(cacheDir) {
  return readSnapshot(cacheDir).state;
}

function isLegacyState(raw) {
  return JSON.parse(raw.toString().replace(/^\uFEFF/, "")).schemaVersion === undefined;
}

function backupMatches(backupPath, oldHash) {
  try {
    const existingBak = readOptional(backupPath);
    if (!existingBak?.length) return false;
    lottery.decode(existingBak);
    return lottery.digest(existingBak) === oldHash;
  } catch {
    // An unreadable or corrupt mirror cannot establish that the old bytes are safe.
    return false;
  }
}

// Check the file that was actually loaded before replacing it. Preserve an
// existing valid legacy state before migrating, even on its first write.
function saveStateAtomic(cacheDir, state, expectedHash) {
  const statePath = path.join(cacheDir, STATE_FILENAME);
  const old = readOptional(statePath);
  const oldHash = old === null ? null : lottery.digest(old);
  if (expectedHash !== undefined && oldHash !== expectedHash) {
    const err = new Error("抽獎主檔已變更，請停抽核對");
    err.code = "STALE_FILE";
    throw err;
  }
  const backupPath = path.join(cacheDir, BACKUP_FILENAME);
  if (old === null) {
    if (hasCompanion(cacheDir)) {
      const err = new Error("抽獎主檔遺失，但仍存在備份或稽核檔，請先核對備份");
      err.code = "STALE_FILE";
      throw err;
    }
  } else {
    lottery.decode(old);
    if (!backupMatches(backupPath, oldHash)) {
      const legacy = isLegacyState(old);
      try {
        writeFileAtomic(backupPath, old);
      } catch (err) {
        if (legacy) throw err;
        // For v2, retry the mirror with the committed bytes below.
      }
    }
  }
  const payload = Buffer.from(lottery.encode(state), "utf8");
  const hash = lottery.digest(payload);
  writeFileAtomic(statePath, payload);
  // From this point on the draw is committed, even if the mirror is locked.
  let backupAvailable = true;
  try {
    writeFileAtomic(backupPath, payload);
  } catch {
    backupAvailable = false;
  }
  return { hash, backupAvailable };
}

function recordToAuditRow(rec) {
  return [
    rec?.prizeId ?? "",
    rec?.label ?? "",
    rec?.itemName ?? "",
    rec?.subItem || "",
    rec?.tier ?? "",
    rec?.ticketNo ?? "",
    rec?.participantId ?? "",
    rec?.name ?? "",
    rec?.department ?? "",
    rec?.pool ?? "",
    rec?.status ?? "",
    rec?.drawnAt ?? "",
    rec?.voidedAt ?? ""
  ];
}

/**
 * Build UTF-8 BOM CSV string containing all 13 audit columns.
 */
function buildAuditCsv(records = []) {
  const rows = (Array.isArray(records) ? records : []).map(recordToAuditRow);
  return formatCsv(AUDIT_HEADERS, rows, { bom: true });
}

/**
 * Rewrite cacheDir/lottery_results.csv atomically with UTF-8 BOM and all 13 audit columns.
 */
function writeAuditCsv(cacheDir, records = []) {
  const auditPath = path.join(cacheDir, AUDIT_CSV_FILENAME);
  const csvContent = buildAuditCsv(records);
  writeFileAtomic(auditPath, csvContent);
  return auditPath;
}

/**
 * Build an in-memory .xlsx Buffer containing all 13 audit columns (never writes to cwd).
 */
function buildAuditXlsxBuffer(records = []) {
  const rows = (Array.isArray(records) ? records : []).map(recordToAuditRow);
  const sheetData = [AUDIT_HEADERS, ...rows];
  const built = xlsx.build([
    {
      name: "抽獎稽核結果",
      data: sheetData
    }
  ]);
  return Buffer.isBuffer(built) ? built : Buffer.from(built);
}

module.exports = {
  AUDIT_HEADERS,
  STATE_FILENAME,
  BACKUP_FILENAME,
  AUDIT_CSV_FILENAME,
  createDefaultState,
  renameWithWindowsRetry,
  writeFileAtomic,
  loadState,
  readSnapshot,
  readOptional,
  saveStateAtomic,
  recordToAuditRow,
  buildAuditCsv,
  writeAuditCsv,
  buildAuditXlsxBuffer
};
