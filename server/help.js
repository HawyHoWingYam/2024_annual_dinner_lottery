const fs = require("fs");
const path = require("path");
const xlsxModule = require("node-xlsx");
const { UTF8_BOM, formatCsv } = require("./csvData");

const xlsx = xlsxModule && typeof xlsxModule.build === "function" ? xlsxModule : xlsxModule.default;

const STATE_FILENAME = "state.json";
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
  return {
    version: 1,
    selectedPrizeId: null,
    records: []
  };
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
      fs.writeFileSync(tmpPath, content);
    } else {
      let text = String(content ?? "");
      if (bom && !text.startsWith(UTF8_BOM)) {
        text = `${UTF8_BOM}${text}`;
      }
      fs.writeFileSync(tmpPath, text, "utf8");
    }
    renameWithWindowsRetry(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch (_) {
      // Ignore cleanup errors
    }
    throw err;
  }
}

/**
 * Load authoritative lottery state from cacheDir/state.json.
 */
function loadState(cacheDir) {
  const statePath = path.join(cacheDir, STATE_FILENAME);
  if (!fs.existsSync(statePath)) {
    return createDefaultState();
  }

  try {
    const raw = fs.readFileSync(statePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    const version =
      Number.isInteger(parsed?.version) && parsed.version >= 1 ? parsed.version : 1;
    const selectedPrizeId =
      typeof parsed?.selectedPrizeId === "string" && parsed.selectedPrizeId.trim()
        ? parsed.selectedPrizeId.trim()
        : null;
    const records = Array.isArray(parsed?.records) ? parsed.records : [];
    return { version, selectedPrizeId, records };
  } catch (err) {
    console.warn(`讀取 ${statePath} 失敗，改用預設狀態：${err.message}`);
    return createDefaultState();
  }
}

/**
 * Atomically persist lottery state to cacheDir/state.json.
 */
function saveStateAtomic(cacheDir, state) {
  ensureDir(cacheDir);
  const payload = {
    version: Number.isInteger(state?.version) && state.version >= 1 ? state.version : 1,
    selectedPrizeId:
      typeof state?.selectedPrizeId === "string" && state.selectedPrizeId.trim()
        ? state.selectedPrizeId.trim()
        : null,
    records: Array.isArray(state?.records) ? state.records : []
  };
  const statePath = path.join(cacheDir, STATE_FILENAME);
  writeFileAtomic(statePath, `${JSON.stringify(payload, null, 2)}\n`);
  return statePath;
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
  AUDIT_CSV_FILENAME,
  createDefaultState,
  writeFileAtomic,
  loadState,
  saveStateAtomic,
  recordToAuditRow,
  buildAuditCsv,
  writeAuditCsv,
  buildAuditXlsxBuffer
};
