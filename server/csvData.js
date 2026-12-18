const fs = require("fs");
const path = require("path");
const { parse } = require("csv-parse/sync");
const { sanitizeDepartment } = require("./speechPlan");

const UTF8_BOM = "\uFEFF";

const VALID_TIERS = ["Small", "Medium", "Large", "Grand"];
const TIER_CANONICAL_MAP = new Map(VALID_TIERS.map(tier => [tier.toLowerCase(), tier]));

const CSV_HEADERS = {
  participants: ["ticket_no", "participant_id", "name", "department", "group", "role", "eligible"],
  prizes: ["prize_id", "label", "item_name", "sub_items", "tier", "count", "draw_count"],
  pool_quotas: ["pool", "group", "role", "winner_quota", "allowed_tiers"],
  awards: ["section_id", "section_title", "subtitle", "name", "department", "note", "per_page", "video_file"]
};

const REQUIRED_PRIZE_HEADERS = CSV_HEADERS.prizes.filter(col => col !== "sub_items");
const REQUIRED_AWARD_HEADERS = ["section_id", "section_title", "name"];
const OPTIONAL_AWARD_HEADERS = ["subtitle", "department", "note", "per_page", "video_file", "winner_id", "pronunciation"];
const MAX_AWARD_PER_PAGE = 20;
const MAX_PRIZE_COUNT = 10000;
const MAX_TOTAL_PRIZE_SLOTS = 50000;
const MAX_POOL_WINNER_QUOTA = 50000;

const ELIGIBLE_TRUE = new Set(["y", "yes", "true", "1"]);
const ELIGIBLE_FALSE = new Set(["n", "no", "false", "0"]);

function normalizeGroup(v) {
  return String(v ?? "").trim().toUpperCase();
}

function normalizeRole(v) {
  const trimmed = String(v ?? "").trim();
  const lower = trimmed.toLowerCase();
  if (lower === "ft") return "FT";
  if (lower === "pt") return "PT";
  if (lower === "guest") return "Guest";
  return trimmed;
}

function normalizeTier(v) {
  const key = String(v ?? "").trim().toLowerCase();
  return TIER_CANONICAL_MAP.get(key) || null;
}

function parseEligible(v) {
  const key = String(v ?? "").trim().toLowerCase();
  if (ELIGIBLE_TRUE.has(key)) return true;
  if (ELIGIBLE_FALSE.has(key)) return false;
  return null;
}

function parseAllowedTiers(v) {
  const raw = String(v ?? "").trim();
  if (!raw) {
    return { tiers: [], invalid: [], errors: ["allowed_tiers 不可為空"] };
  }

  const parts = raw.split(/[|/,]/).map(part => part.trim()).filter(Boolean);
  if (parts.length === 0) {
    return { tiers: [], invalid: [], errors: ["allowed_tiers 不可為空"] };
  }

  const tiers = [];
  const seen = new Set();
  const invalid = [];

  for (const token of parts) {
    const canonical = normalizeTier(token);
    if (!canonical) {
      invalid.push(token);
      continue;
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      tiers.push(canonical);
    }
  }

  const errors = [];
  if (invalid.length > 0) {
    errors.push(`allowed_tiers 包含無效資格層級：${invalid.join(", ")}（僅允許 ${VALID_TIERS.join("/")}）`);
  }
  if (tiers.length === 0 && invalid.length === 0) {
    errors.push("allowed_tiers 至少需包含一個有效資格層級");
  }

  return { tiers, invalid, errors };
}

function parseSubItems(raw, totalCount) {
  let trimmed;
  try {
    trimmed = String(raw ?? "").trim();
  } catch {
    return { subItems: [], errors: ["sub_items 格式無效"] };
  }
  if (!trimmed) {
    return { subItems: [], errors: [] };
  }

  const segments = trimmed.split(/[|｜]/, MAX_PRIZE_COUNT + 1).map(seg => seg.trim());
  if (segments.some(seg => !seg)) {
    return {
      subItems: [],
      errors: ["sub_items 包含空白項目，請移除多餘的分隔符號「|」"]
    };
  }

  if (segments.length > MAX_PRIZE_COUNT) {
    return { subItems: [], errors: [`sub_items 項目數不可超過 ${MAX_PRIZE_COUNT}`] };
  }

  const findLastColon = str => Math.max(str.lastIndexOf(":"), str.lastIndexOf("："));

  if (segments.length === 1 && findLastColon(segments[0]) === -1) {
    const qty = Number.isInteger(totalCount) && totalCount > 0 ? totalCount : 1;
    if (qty > MAX_PRIZE_COUNT) {
      return { subItems: [], errors: [`sub_items 數量不可超過 ${MAX_PRIZE_COUNT}`] };
    }
    return {
      subItems: [{ name: segments[0], quantity: qty }],
      errors: []
    };
  }

  const subItems = [];
  const errors = [];
  let expandedTotal = 0;

  for (const seg of segments) {
    const lastColonIdx = findLastColon(seg);
    const name = lastColonIdx === -1 ? seg : seg.slice(0, lastColonIdx).trim();
    const qtyRaw = lastColonIdx === -1 ? "1" : seg.slice(lastColonIdx + 1).trim();

    if (!/[^:：\s]/.test(name)) {
      errors.push(`sub_items 項目「${seg}」缺少獎品名稱`);
      continue;
    }

    const quantity = parseStrictPositiveInt(qtyRaw, MAX_PRIZE_COUNT);
    if (quantity === null) {
      errors.push(`sub_items 項目「${seg}」數量無效（需為 1 至 ${MAX_PRIZE_COUNT} 的正整數）`);
      continue;
    }

    expandedTotal += quantity;
    if (expandedTotal > MAX_PRIZE_COUNT) {
      errors.push(`sub_items 展開後的總數不可超過 ${MAX_PRIZE_COUNT}`);
      break;
    }

    subItems.push({ name, quantity });
  }

  return { subItems: errors.length ? [] : subItems, errors };
}

function parseStrictNonNegativeInt(v, max = MAX_TOTAL_PRIZE_SLOTS) {
  const trimmed = String(v ?? "").trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 0 || num > max) return null;
  return num;
}

function parseStrictPositiveInt(v, max = MAX_PRIZE_COUNT) {
  const num = parseStrictNonNegativeInt(v, max);
  if (num === null || num <= 0) return null;
  return num;
}

function parseRawCsv(csvText, requiredHeaders, optionalHeaders = [], blankError = "CSV 內容為空") {
  let rawRows;
  try {
    const input = Buffer.isBuffer(csvText) ? csvText.toString("utf8") : String(csvText ?? "");
    // Remove BOMs only in the empty prefix. Keep delimiters for record numbering.
    const text = input.replace(/^[\s,]+/, prefix => prefix.replace(/\uFEFF/g, ""));
    if (!text.trim()) {
      return { headerIndexMap: null, dataRows: [], errors: [text ? blankError : "CSV 內容為空"] };
    }
    rawRows = parse(text, {
      record_delimiter: ["\r\n", "\n", "\r"],
      trim: true,
      skip_empty_lines: false,
      relax_column_count: true
    });
  } catch {
    // Parser messages can include the contents of a private field.
    return { headerIndexMap: null, dataRows: [], errors: ["CSV 格式解析失敗"] };
  }

  let headerRowIdx = -1;
  for (let i = 0; i < rawRows.length; i += 1) {
    if (rawRows[i].some(cell => String(cell ?? "").trim() !== "")) {
      headerRowIdx = i;
      break;
    }
  }

  if (headerRowIdx === -1) {
    return { headerIndexMap: null, dataRows: [], errors: [blankError] };
  }

  // trim also removes stray U+FEFF characters inside quoted header cells.
  const headerCells = rawRows[headerRowIdx].map(cell => String(cell ?? "").trim().toLowerCase());
  const headerIndexMap = new Map();
  headerCells.forEach((name, idx) => {
    if (name && !headerIndexMap.has(name)) {
      headerIndexMap.set(name, idx);
    }
  });

  const missingHeaders = requiredHeaders.filter(req => !headerIndexMap.has(req));
  if (missingHeaders.length > 0) {
    return {
      headerIndexMap: null,
      dataRows: [],
      errors: [`缺少必要表頭欄位：${missingHeaders.join(", ")}（必要欄位：${requiredHeaders.join(", ")}）`]
    };
  }

  const dataRows = [];
  for (let i = headerRowIdx + 1; i < rawRows.length; i += 1) {
    const cells = rawRows[i];
    if (!cells || cells.every(cell => String(cell ?? "").trim() === "")) {
      continue;
    }
    const rowObj = {};
    for (const col of [...requiredHeaders, ...optionalHeaders]) {
      const colIdx = headerIndexMap.get(col);
      const value = colIdx === undefined ? "" : cells[colIdx] ?? "";
      rowObj[col] = col === "video_file" ? value : value.trim();
    }
    dataRows.push({ raw: rowObj, rowNumber: i + 1 });
  }

  return { headerIndexMap, dataRows, errors: [] };
}

function parseParticipantsCsv(csvText) {
  const parsed = parseRawCsv(csvText, CSV_HEADERS.participants);
  if (parsed.errors.length > 0) {
    return { rows: [], errors: parsed.errors };
  }

  const rows = [];
  const errors = [];
  const tickets = new Map();
  const participants = new Map();

  for (const { raw, rowNumber } of parsed.dataRows) {
    const rowErrors = [];
    const ticketNo = raw.ticket_no;
    const participantId = raw.participant_id;
    const name = raw.name;
    const group = normalizeGroup(raw.group);
    const role = normalizeRole(raw.role);
    const department = raw.department || "";
    const eligible = parseEligible(raw.eligible);

    if (!ticketNo) rowErrors.push(`第 ${rowNumber} 列：ticket_no 不可為空`);
    if (!participantId) rowErrors.push(`第 ${rowNumber} 列：participant_id 不可為空`);
    for (const [field, value, seen] of [["ticket_no", ticketNo, tickets], ["participant_id", participantId, participants]]) {
      if (!value) continue;
      if (seen.has(value)) rowErrors.push(`第 ${rowNumber} 列：${field} 與第 ${seen.get(value)} 列重複`);
      else seen.set(value, rowNumber);
    }
    if (!name) rowErrors.push(`第 ${rowNumber} 列：name 不可為空`);
    if (!group) rowErrors.push(`第 ${rowNumber} 列：group 不可為空`);
    if (!role) rowErrors.push(`第 ${rowNumber} 列：role 不可為空`);
    if (eligible === null) {
      rowErrors.push(`第 ${rowNumber} 列：eligible 值「${raw.eligible}」無效（需為 Y/N/YES/NO/TRUE/FALSE/1/0）`);
    }

    if (rowErrors.length > 0) {
      errors.push(...rowErrors);
      continue;
    }

    rows.push({
      ticketNo,
      participantId,
      name,
      department,
      group,
      role,
      eligible,
      rowNumber
    });
  }

  return { rows, errors };
}

function parsePrizesCsv(csvText) {
  const parsed = parseRawCsv(csvText, REQUIRED_PRIZE_HEADERS, ["sub_items"]);
  if (parsed.errors.length > 0) {
    return { rows: [], errors: parsed.errors };
  }

  const rows = [];
  const errors = [];
  let totalPrizeSlots = 0;
  let totalExpandedSubItems = 0;

  for (const { raw, rowNumber } of parsed.dataRows) {
    const rowErrors = [];
    const prizeId = raw.prize_id;
    const label = raw.label || "";
    const itemName = raw.item_name;
    const subItemsRaw = String(raw.sub_items ?? "").trim();
    const tier = normalizeTier(raw.tier);
    const count = parseStrictPositiveInt(raw.count, MAX_PRIZE_COUNT);
    const drawCount = parseStrictPositiveInt(raw.draw_count, MAX_PRIZE_COUNT);
    const parsedSubItems = parseSubItems(subItemsRaw, count);

    if (!prizeId) rowErrors.push(`第 ${rowNumber} 列：prize_id 不可為空`);
    if (!itemName) rowErrors.push(`第 ${rowNumber} 列：item_name 不可為空`);
    if (!tier) {
      rowErrors.push(`第 ${rowNumber} 列：tier 值「${raw.tier}」無效（需為 ${VALID_TIERS.join("/")}）`);
    }
    if (count === null) {
      rowErrors.push(`第 ${rowNumber} 列：count 值「${raw.count}」無效（需為 1 至 ${MAX_PRIZE_COUNT} 的正整數）`);
    }
    if (drawCount === null) {
      rowErrors.push(`第 ${rowNumber} 列：draw_count 值「${raw.draw_count}」無效（需為 1 至 ${MAX_PRIZE_COUNT} 的正整數）`);
    }
    if (parsedSubItems.errors.length > 0) {
      parsedSubItems.errors.forEach(msg => rowErrors.push(`第 ${rowNumber} 列：${msg}`));
    }

    if (rowErrors.length > 0) {
      errors.push(...rowErrors);
      continue;
    }

    const expanded = Math.max(count, parsedSubItems.subItems.reduce((sum, item) => sum + item.quantity, 0));
    if (totalPrizeSlots + count > MAX_TOTAL_PRIZE_SLOTS) {
      errors.push(`第 ${rowNumber} 列：prizes.csv 的 count 總和不可超過 ${MAX_TOTAL_PRIZE_SLOTS}`);
      break;
    }
    if (totalExpandedSubItems + expanded > MAX_TOTAL_PRIZE_SLOTS) {
      errors.push(`第 ${rowNumber} 列：prizes.csv 的 sub_items 展開總數不可超過 ${MAX_TOTAL_PRIZE_SLOTS}`);
      break;
    }
    totalPrizeSlots += count;
    totalExpandedSubItems += expanded;

    rows.push({
      prizeId,
      label,
      itemName,
      subItemsRaw,
      subItems: parsedSubItems.subItems,
      tier,
      count,
      drawCount,
      rowNumber
    });
  }

  return { rows, errors };
}

function parsePoolQuotasCsv(csvText) {
  const parsed = parseRawCsv(csvText, CSV_HEADERS.pool_quotas);
  if (parsed.errors.length > 0) {
    return { rows: [], errors: parsed.errors };
  }

  const rows = [];
  const errors = [];
  let totalWinnerQuota = 0;

  for (const { raw, rowNumber } of parsed.dataRows) {
    const rowErrors = [];
    const pool = raw.pool;
    const group = normalizeGroup(raw.group);
    const role = normalizeRole(raw.role);
    const winnerQuota = parseStrictNonNegativeInt(raw.winner_quota, MAX_POOL_WINNER_QUOTA);
    const parsedTiers = parseAllowedTiers(raw.allowed_tiers);

    if (!pool) rowErrors.push(`第 ${rowNumber} 列：pool 不可為空`);
    if (!group) rowErrors.push(`第 ${rowNumber} 列：group 不可為空`);
    if (!role) rowErrors.push(`第 ${rowNumber} 列：role 不可為空`);
    if (winnerQuota === null) {
      rowErrors.push(`第 ${rowNumber} 列：winner_quota 值「${raw.winner_quota}」無效（需為 0 至 ${MAX_POOL_WINNER_QUOTA} 的整數）`);
    }
    if (parsedTiers.errors.length > 0) {
      parsedTiers.errors.forEach(msg => rowErrors.push(`第 ${rowNumber} 列：${msg}`));
    }
    if (role !== "FT" && parsedTiers.tiers.some(tier => tier === "Large" || tier === "Grand")) {
      rowErrors.push(`第 ${rowNumber} 列：只有 FT 組別的 allowed_tiers 可包含 Large 或 Grand`);
    }

    if (rowErrors.length > 0) {
      errors.push(...rowErrors);
      continue;
    }

    if (totalWinnerQuota + winnerQuota > MAX_POOL_WINNER_QUOTA) {
      errors.push(`第 ${rowNumber} 列：pool_quotas.csv 的 winner_quota 總和不可超過 ${MAX_POOL_WINNER_QUOTA}`);
      break;
    }
    totalWinnerQuota += winnerQuota;

    rows.push({
      pool,
      group,
      role,
      winnerQuota,
      allowedTiers: parsedTiers.tiers,
      rowNumber
    });
  }

  return { rows, errors };
}

function isReservedWindowsDeviceName(filename) {
  return typeof filename === "string" &&
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(filename.split(".", 1)[0].replace(/ +$/, ""));
}

function isSafeMediaFilename(name) {
  if (name == null) return true;
  if (typeof name !== "string") return false;
  if (/[\u0000-\u001f\u007f\\/<>:"|?*]/.test(name)) return false;

  const trimmed = name.trim();
  if (!trimmed) return true;
  // Load lazily because mediaStore imports help, which imports csvData.
  const mediaStore = require("./mediaStore");
  const { ALLOWED_VIDEO_EXTENSIONS } = mediaStore;
  if (typeof mediaStore.validateExistingVideoFilename === "function") {
    return mediaStore.validateExistingVideoFilename(trimmed).ok;
  }

  // Match mediaStore versions that provide validateExistingVideoFilename.
  if (trimmed.includes("..") || path.basename(trimmed) !== trimmed ||
      trimmed.startsWith(".") || /[. ]$/.test(trimmed)) return false;
  if (isReservedWindowsDeviceName(trimmed)) return false;
  const ext = path.extname(trimmed).toLowerCase();
  return ALLOWED_VIDEO_EXTENSIONS.has(ext) && Boolean(trimmed.slice(0, -ext.length).trim());
}

function parseAwardsCsv(csvText) {
  const noWinners = "awards.csv 至少需包含一筆頒獎得獎人資料";
  const parsed = parseRawCsv(csvText, REQUIRED_AWARD_HEADERS, OPTIONAL_AWARD_HEADERS, noWinners);
  if (parsed.errors.length > 0) {
    return { rows: [], sections: [], errors: parsed.errors };
  }

  const rows = [];
  const errors = [];
  const sectionsMap = new Map();
  const sections = [];
  const winnerIds = new Map();
  const publicNames = new Map();

  for (const { raw, rowNumber } of parsed.dataRows) {
    const rowErrors = [];
    const sectionId = raw.section_id;
    const sectionTitle = raw.section_title;
    const subtitle = raw.subtitle || "";
    const name = raw.name;
    const department = raw.department || "";
    const note = raw.note || "";
    const perPageRaw = String(raw.per_page ?? "").trim();
    const videoFile = String(raw.video_file ?? "").trim();
    const privateFields = {};
    // Match the name and department used by buildAwardWinnerKey. Notes,
    // pronunciation and row order cannot distinguish two recipients.
    if (sectionId && name) {
      const identity = JSON.stringify([sectionId, sanitizeDepartment(department), name]);
      const first = publicNames.get(identity);
      if (!first) {
        publicNames.set(identity, { rowNumber, hasId: Boolean(raw.winner_id) });
      } else if (!first.hasId || !raw.winner_id) {
        rowErrors.push(`第 ${rowNumber} 列：與第 ${first.rowNumber} 列在同一部分的公開部門及姓名相同，請為兩列分別填寫不同的 winner_id`);
      }
    }
    if (sectionId && raw.winner_id) {
      const key = JSON.stringify([sectionId, raw.winner_id]);
      if (winnerIds.has(key)) {
        rowErrors.push(`第 ${rowNumber} 列：同一部分的 winner_id 與第 ${winnerIds.get(key)} 列重複，請為兩列分別填寫不同的 winner_id`);
      } else winnerIds.set(key, rowNumber);
      privateFields.winnerId = raw.winner_id;
    }
    if (raw.pronunciation) privateFields.pronunciation = raw.pronunciation;

    let perPage = null;
    if (perPageRaw !== "") {
      perPage = parseStrictPositiveInt(perPageRaw);
      if (perPage === null || perPage > MAX_AWARD_PER_PAGE) {
        rowErrors.push(
          `第 ${rowNumber} 列：per_page 值「${perPageRaw}」無效（需為 1 至 ${MAX_AWARD_PER_PAGE} 的正整數，或留空採用自動排版）`
        );
      }
    }

    if (!sectionId) rowErrors.push(`第 ${rowNumber} 列：section_id 不可為空`);
    if (!sectionTitle) rowErrors.push(`第 ${rowNumber} 列：section_title 不可為空`);
    if (!name) rowErrors.push(`第 ${rowNumber} 列：name 不可為空`);
    if (!isSafeMediaFilename(raw.video_file)) {
      const { ALLOWED_VIDEO_EXTENSIONS } = require("./mediaStore");
      rowErrors.push(`第 ${rowNumber} 列：video_file「${videoFile}」檔名無效，請填寫純檔名，` +
        `不可使用 Windows 保留裝置名稱，僅支援 ${Array.from(ALLOWED_VIDEO_EXTENSIONS).join(" / ")}`);
    }

    if (rowErrors.length > 0) {
      errors.push(...rowErrors);
      continue;
    }

    let section = sectionsMap.get(sectionId);
    if (!section) {
      section = {
        sectionId,
        title: sectionTitle,
        subtitle,
        perPage,
        videoFile,
        winners: []
      };
      sectionsMap.set(sectionId, section);
      sections.push(section);
    } else {
      const sectionErrors = [];
      for (const [field, incoming, existing] of [
        ["section_title", sectionTitle, section.title],
        ["subtitle", subtitle, section.subtitle],
        ["per_page", perPage, section.perPage],
        ["video_file", videoFile, section.videoFile]
      ]) {
        if (incoming && existing && incoming !== existing) {
          sectionErrors.push(`第 ${rowNumber} 列：section_id「${sectionId}」的 ${field}（「${incoming}」）與先前列（「${existing}」）不一致`);
        }
      }
      if (sectionErrors.length) {
        errors.push(...sectionErrors);
        continue;
      }
      section.subtitle ||= subtitle;
      section.perPage ??= perPage;
      section.videoFile ||= videoFile;
    }

    section.winners.push({
      index: section.winners.length,
      ...privateFields,
      name,
      department,
      note
    });

    rows.push({
      sectionId,
      ...privateFields,
      sectionTitle,
      subtitle,
      name,
      department,
      note,
      perPage,
      videoFile,
      rowNumber
    });
  }

  if (rows.length === 0 && errors.length === 0) {
    errors.push(noWinners);
  }

  return { rows, sections, errors };
}

function escapeCsvCell(value) {
  const str = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, "\"\"")}"`;
  }
  return str;
}

function neutralizeCsvFormulaCell(value) {
  const str = String(value ?? "");
  return /^(?:[\t\r]|[ \t\r\n]*[=+\-@])/.test(str) ? `'${str}` : str;
}

function formatCsv(headers, rows, { bom = true, neutralizeFormulas = false } = {}) {
  const formatCell = neutralizeFormulas ? value => escapeCsvCell(neutralizeCsvFormulaCell(value)) : escapeCsvCell;
  const lines = [headers.map(formatCell).join(",")];
  for (const row of rows) {
    const cells = Array.isArray(row) ? row : headers.map(header => row[header]);
    lines.push(cells.map(formatCell).join(","));
  }
  const content = `${lines.join("\r\n")}\r\n`;
  return bom ? `${UTF8_BOM}${content}` : content;
}

// Mirror help.js for downloads only. The on-disk audit CSV is hashed verbatim.
const AUDIT_CSV_HEADERS = [
  "獎項編號", "輪次標籤", "抽獎主題(A)", "具體獎品(B)", "內部層級", "票號", "參加者ID",
  "姓名", "部門", "組別", "狀態", "抽出時間", "作廢時間"
];

function buildSafeDownloadAuditCsv(records = [], { bom = true } = {}) {
  const rows = (Array.isArray(records) ? records : []).map(rec => [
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
  ]);
  return formatCsv(AUDIT_CSV_HEADERS, rows, { bom, neutralizeFormulas: true });
}

function getTemplateCsv(kind) {
  if (kind === "participants") {
    const rows = [
      ["TKT-0001", "FFT-001", "陳志明", "廠房生產部", "FACTORY", "FT", "Y"],
      ["TKT-0002", "FPT-001", "黃家豪", "廠房包裝組", "FACTORY", "PT", "Y"],
      ["TKT-0003", "SFT-001", "林詩韻", "中環分店", "SHOP", "FT", "Y"],
      ["TKT-0004", "SPT-001", "張樂兒", "銅鑼灣分店", "SHOP", "PT", "Y"],
      ["TKT-0005", "OFT-001", "李俊傑", "營運部", "OFFICE", "FT", "Y"],
      ["TKT-0006", "OPT-001", "吳穎欣", "行政支援組", "OFFICE", "PT", "Y"],
      ["TKT-0007", "GST-001", "周國華", "特邀嘉賓", "GUEST", "Guest", "Y"]
    ];
    return formatCsv(CSV_HEADERS.participants, rows, { bom: true });
  }

  if (kind === "prizes") {
    const rows = [
      ["P01", "第 4 輪", "iPhone 16 Pro Max 512GB", "", "Grand", 1, 1],
      ["P02", "第 3 輪", "任天堂 Switch 2", "任天堂 Switch 2", "Large", 3, 3],
      [
        "P03",
        "第 2 輪",
        "旅遊享受類",
        "Klook 旅遊禮券 $500:1|迪士尼門票 2 張:1|KKday 餐飲 $500:1|Trip.com $500:1|永安旅遊禮券 $500:1",
        "Medium",
        5,
        5
      ],
      [
        "P04",
        "第 1 輪",
        "超市現金券",
        "惠康現金券 $100:5|百佳現金券 $100:5",
        "Small",
        10,
        10
      ]
    ];
    return formatCsv(CSV_HEADERS.prizes, rows, { bom: true });
  }

  if (kind === "pool_quotas") {
    const rows = [
      ["Factory FT", "FACTORY", "FT", 41, "Small|Medium|Large|Grand"],
      ["Factory PT", "FACTORY", "PT", 2, "Small|Medium"],
      ["Shop FT", "SHOP", "FT", 92, "Small|Medium|Large|Grand"],
      ["Shop PT", "SHOP", "PT", 74, "Small|Medium"],
      ["Office FT", "OFFICE", "FT", 30, "Small|Medium|Large|Grand"],
      ["Office PT", "OFFICE", "PT", 2, "Small|Medium"],
      ["Guest", "GUEST", "Guest", 9, "Small|Medium"]
    ];
    return formatCsv(CSV_HEADERS.pool_quotas, rows, { bom: true });
  }

  if (kind === "awards") {
    const rows = [
      ["AWD-01", "長期服務獎（10 年）", "感謝十年同行，與百農社一起成長", "陳志明", "廠房生產部", "服務滿 10 年", "", ""],
      ["AWD-01", "長期服務獎（10 年）", "感謝十年同行，與百農社一起成長", "林詩韻", "中環分店", "服務滿 10 年", "", ""],
      ["AWD-01", "長期服務獎（10 年）", "感謝十年同行，與百農社一起成長", "李俊傑", "營運部", "服務滿 10 年", "", ""],
      ["AWD-02", "長期服務獎（5 年）", "五年用心付出，成就每日美味", "黃家豪", "廠房包裝組", "服務滿 5 年", 10, ""],
      ["AWD-02", "長期服務獎（5 年）", "五年用心付出，成就每日美味", "張樂兒", "銅鑼灣分店", "服務滿 5 年", 10, ""],
      ["AWD-02", "長期服務獎（5 年）", "五年用心付出，成就每日美味", "吳穎欣", "行政支援組", "服務滿 5 年", 10, ""],
      ["AWD-03", "年度傑出表現獎", "以專業與熱忱為團隊樹立典範", "周凱婷", "尖沙咀分店", "年度最佳店長", 1, ""],
      ["AWD-03", "年度傑出表現獎", "以專業與熱忱為團隊樹立典範", "徐子軒", "廠房品管部", "品質卓越表揚", 1, ""]
    ];
    return formatCsv(CSV_HEADERS.awards, rows, { bom: true });
  }

  throw new Error(`不支援的 CSV 範本類型：${kind}`);
}

function readCsvSafe(filePath, parser, label) {
  if (!fs.existsSync(filePath)) {
    return { rows: [], errors: [`找不到資料檔案：${label}（${filePath}）`] };
  }
  try {
    const content = fs.readFileSync(filePath, "utf8");
    return parser(content);
  } catch (err) {
    return { rows: [], errors: [`讀取 ${label} 失敗：${err.message}`] };
  }
}

function loadDataFiles(dataDir) {
  const participantsRes = readCsvSafe(
    path.join(dataDir, "participants.csv"),
    parseParticipantsCsv,
    "participants.csv"
  );
  const prizesRes = readCsvSafe(
    path.join(dataDir, "prizes.csv"),
    parsePrizesCsv,
    "prizes.csv"
  );
  const poolQuotasRes = readCsvSafe(
    path.join(dataDir, "pool_quotas.csv"),
    parsePoolQuotasCsv,
    "pool_quotas.csv"
  );

  const errors = {
    participants: participantsRes.errors,
    prizes: prizesRes.errors,
    pool_quotas: poolQuotasRes.errors
  };

  const allErrors = [
    ...participantsRes.errors.map(msg => `[participants.csv] ${msg}`),
    ...prizesRes.errors.map(msg => `[prizes.csv] ${msg}`),
    ...poolQuotasRes.errors.map(msg => `[pool_quotas.csv] ${msg}`)
  ];

  return {
    participants: participantsRes.rows,
    prizes: prizesRes.rows,
    poolQuotas: poolQuotasRes.rows,
    errors,
    allErrors,
    ok: allErrors.length === 0
  };
}

function loadAwardsFile(dataDir) {
  const filePath = path.join(dataDir, "awards.csv");
  if (!fs.existsSync(filePath)) {
    return { exists: false, rows: [], sections: [], errors: [] };
  }
  try {
    const content = fs.readFileSync(filePath, "utf8");
    const parsed = parseAwardsCsv(content);
    return {
      exists: true,
      rows: parsed.rows,
      sections: parsed.sections,
      errors: parsed.errors
    };
  } catch (err) {
    return {
      exists: true,
      rows: [],
      sections: [],
      errors: [`讀取 awards.csv 失敗：${err.message}`]
    };
  }
}

module.exports = {
  UTF8_BOM,
  VALID_TIERS,
  CSV_HEADERS,
  MAX_AWARD_PER_PAGE,
  MAX_PRIZE_COUNT,
  MAX_TOTAL_PRIZE_SLOTS,
  MAX_POOL_WINNER_QUOTA,
  AUDIT_CSV_HEADERS,
  parseStrictNonNegativeInt,
  parseStrictPositiveInt,
  neutralizeCsvFormulaCell,
  buildSafeDownloadAuditCsv,
  normalizeGroup,
  normalizeRole,
  normalizeTier,
  parseEligible,
  parseAllowedTiers,
  parseSubItems,
  parseParticipantsCsv,
  parsePrizesCsv,
  parsePoolQuotasCsv,
  isSafeMediaFilename,
  parseAwardsCsv,
  formatCsv,
  getTemplateCsv,
  loadDataFiles,
  loadAwardsFile
};
