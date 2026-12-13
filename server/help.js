const fs = require("fs");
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

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function renameWithWindowsRetry(srcPath, destPath) {
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      const retryable = err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES");
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      // Give transient Windows sharing locks time to clear. Keep the single
      // synchronous commit short (at most 30 ms of retry delays per rename).
      if (process.platform === "win32") {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * attempt);
      }
    }
  }
}

/**
 * Write content to filePath atomically via same-directory temp file + rename.
 * Optionally ensures a UTF-8 BOM prefix for text/CSV content.
 */
function writeFileAtomic(filePath, content, { bom = false } = {}) {
  const targetPath = path.resolve(filePath);
  const dir = path.dirname(targetPath);
  ensureDir(dir);

  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  const tmpPath = `${targetPath}.${suffix}.tmp`;

  try {
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(tmpPath, content, { flag: "wx", flush: true });
    } else {
      let text = String(content ?? "");
      if (bom && !text.startsWith(UTF8_BOM)) {
        text = `${UTF8_BOM}${text}`;
      }
      fs.writeFileSync(tmpPath, text, { encoding: "utf8", flag: "wx", flush: true });
    }
    renameWithWindowsRetry(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    try {
      if (err.code !== "EEXIST" && fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch (_) {
      // Ignore cleanup errors
    }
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

function readSnapshot(cacheDir) {
  const raw = readOptional(path.join(cacheDir, STATE_FILENAME));
  if (raw !== null) return { state: lottery.decode(raw), hash: lottery.digest(raw) };
  if ([BACKUP_FILENAME, AUDIT_CSV_FILENAME].some(file => fs.existsSync(path.join(cacheDir, file)))) {
    throw new Error("抽獎主檔遺失，請先核對備份");
  }
  return { state: createDefaultState(), hash: null };
}

function loadState(cacheDir) {
  return readSnapshot(cacheDir).state;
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
  if (old) {
    lottery.decode(old);
    if (!fs.existsSync(backupPath)) writeFileAtomic(backupPath, old);
  }
  const payload = lottery.encode(state);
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
  ensureDir(cacheDir);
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
