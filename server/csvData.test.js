const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  UTF8_BOM,
  CSV_HEADERS,
  MAX_PRIZE_COUNT,
  MAX_TOTAL_PRIZE_SLOTS,
  MAX_POOL_WINNER_QUOTA,
  parseStrictPositiveInt,
  parseStrictNonNegativeInt,
  AUDIT_CSV_HEADERS,
  neutralizeCsvFormulaCell,
  buildSafeDownloadAuditCsv,
  normalizeGroup,
  normalizeRole,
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
} = require("./csvData");

const { validateDataset } = require("../product/src/lottery/lotteryEngine.cjs");
const help = require("./help");

test("strict integers enforce default and custom limits", () => {
  assert.equal(parseStrictPositiveInt("1"), 1);
  assert.equal(parseStrictPositiveInt("10000"), MAX_PRIZE_COUNT);
  assert.equal(parseStrictPositiveInt(0), null);
  assert.equal(parseStrictPositiveInt(MAX_PRIZE_COUNT + 1), null);
  assert.equal(parseStrictNonNegativeInt("0"), 0);
  assert.equal(parseStrictNonNegativeInt("50000"), MAX_TOTAL_PRIZE_SLOTS);
  assert.equal(parseStrictNonNegativeInt(MAX_TOTAL_PRIZE_SLOTS + 1), null);
  for (const parse of [parseStrictPositiveInt, parseStrictNonNegativeInt]) {
    assert.equal(parse(3, 3), 3);
    assert.equal(parse(4, 3), null);
    assert.equal(parse(Number.MAX_SAFE_INTEGER + 1, Infinity), null);
    for (const bad of ["999999999", Number.MAX_SAFE_INTEGER, "-1", "+2", "1.2", "1e3", "abc", ""]) {
      assert.equal(parse(bad), null);
    }
  }
});

const tooManyItems = "A|".repeat(MAX_PRIZE_COUNT) + "A";

test("parseSubItems discards partial results on quantity or segment overflow", () => {
  for (const raw of ["禮券", "禮券:999999999", "A:6000|B:6000", "A:10000|B", tooManyItems]) {
    const result = parseSubItems(raw, 999999999);
    assert.deepEqual(result.subItems, []);
    assert.match(result.errors.join(), /sub_items.*10000/);
  }
});

function prizeCsv(count, subItems = "", drawCount = 1, size = 1) {
  return formatCsv(CSV_HEADERS.prizes, Array.from({ length: size }, (_, i) =>
    ["P" + i, "輪次", "獎品", subItems, "Small", count, drawCount]
  ));
}

test("oversized prize rows never reach expansion during existing draw validation", () => {
  const existingRecords = [{ prizeId: "P0", tier: "Small", status: "VALID" }];
  const valid = parsePrizesCsv(prizeCsv(1));
  const control = validateDataset({ prizes: valid.rows, existingRecords });
  assert.equal(control.checks.find(c => c.key === "existing_records_compatibility").status, "OK");
  for (const csv of [prizeCsv(999999999), prizeCsv(1, "禮券:999999999")]) {
    const parsed = parsePrizesCsv(csv);
    assert.deepEqual(parsed.rows, []);
    assert.match(parsed.errors.join(), /(?:count|sub_items).*10000/);
    const result = validateDataset({ prizes: parsed.rows, existingRecords });
    assert.equal(result.ok, false);
    assert.match(result.checks.find(c => c.key === "existing_records_compatibility").detail, /P0/);
  }
});

test("prizes reject excessive draw counts, sub-item sums and segment counts", () => {
  for (const csv of [prizeCsv(1, "", 999999999), prizeCsv(1, "A:6000|B:6000"), prizeCsv(1, tooManyItems)]) {
    const parsed = parsePrizesCsv(csv);
    assert.deepEqual(parsed.rows, []);
    assert.match(parsed.errors.join(), /(?:draw_count|sub_items).*10000/);
  }
});

test("prizes accept exact limits and stop at either dataset cap", () => {
  const valid = parsePrizesCsv(prizeCsv(10000, "A:5000|B:5000", 10000, 5));
  assert.deepEqual(valid.errors, []);
  assert.equal(valid.rows.reduce((sum, row) => sum + row.count, 0), MAX_TOTAL_PRIZE_SLOTS);
  const counts = parsePrizesCsv(prizeCsv(10000, "", 1, 6));
  assert.equal(counts.rows.length, 5);
  assert.equal(counts.errors.length, 1);
  assert.match(counts.errors[0], /count.*50000/);
  assert.doesNotMatch(counts.errors[0], /sub_items/);
  const items = parsePrizesCsv(prizeCsv(1, "A:10000", 1, 6));
  assert.equal(items.rows.length, 5);
  assert.equal(items.errors.length, 1);
  assert.match(items.errors[0], /sub_items.*50000/);
});

test("winner quotas enforce per-row and cumulative limits", () => {
  const csv = formatCsv(CSV_HEADERS.pool_quotas, [999999999, 50000, 1, 0].map((quota, i) =>
    ["pool" + i, "SHOP", "FT", quota, "Small"]
  ));
  const parsed = parsePoolQuotasCsv(csv);
  assert.deepEqual(parsed.rows.map(row => row.winnerQuota), [MAX_POOL_WINNER_QUOTA]);
  assert.equal(parsed.errors.length, 2);
  assert.match(parsed.errors[0], /winner_quota.*0 至 50000/);
  assert.match(parsed.errors[1], /winner_quota.*總和.*50000/);
});

test("formula neutralization handles whitespace and is idempotent", () => {
  for (const value of ["=CMD", "+1", "-2", "@SUM(A1)", "\tfoo", "\rfoo", "  =1+1", "\n+1", " \t-2", "  @x"]) {
    assert.equal(neutralizeCsvFormulaCell(value), "'" + value);
  }
  for (const value of [null, undefined, ""]) assert.equal(neutralizeCsvFormulaCell(value), "");
  for (const value of ["陳志明", "TKT-0001", "2026-12-18T00:00:00Z", "a=b", "user@example.com", "  normal", "'=CMD"]) {
    assert.equal(neutralizeCsvFormulaCell(value), value);
  }
});

test("formatCsv neutralizes only on request and before quoting", () => {
  const rows = [["=CMD"], ["=1,2"]];
  assert.equal(formatCsv(["id"], rows), UTF8_BOM + 'id\r\n=CMD\r\n"=1,2"\r\n');
  assert.equal(formatCsv(["id"], rows, { neutralizeFormulas: true }), UTF8_BOM + "id\r\n'=CMD\r\n\"'=1,2\"\r\n");
});

test("safe audit downloads preserve the canonical schema and normal bytes", () => {
  assert.equal(AUDIT_CSV_HEADERS.length, 13);
  assert.deepEqual(AUDIT_CSV_HEADERS, help.AUDIT_HEADERS);
  const records = [{
    prizeId: "P1", label: "一", itemName: "獎品", subItem: "禮券", tier: "Small",
    ticketNo: "TKT-0001", participantId: "A1", name: "陳志明", department: "部門",
    pool: "SHOP", status: "VOIDED", drawnAt: "2026-12-18T00:00:00Z", voidedAt: "2026-12-18T00:01:00Z"
  }];
  assert.equal(buildSafeDownloadAuditCsv(records), help.buildAuditCsv(records));
  assert.equal(buildSafeDownloadAuditCsv(records, { bom: false }), help.buildAuditCsv(records).slice(1));
});

test("audit download escapes formulas without changing the hashed audit CSV", () => {
  const records = [{
    prizeId: "=CMD", label: "+1", itemName: "-2", subItem: "@SUM",
    ticketNo: "\tT1", participantId: "\rP1", name: '=X("a",2)'
  }];
  const header = UTF8_BOM + AUDIT_CSV_HEADERS.join(",") + "\r\n";
  assert.equal(buildSafeDownloadAuditCsv(records), header + "'=CMD,'+1,'-2,'@SUM,,'\tT1,\"'\rP1\",\"'=X(\"\"a\"\",2)\",,,,,\r\n");
  assert.equal(help.buildAuditCsv(records), header + '=CMD,+1,-2,@SUM,,\tT1,"\rP1","=X(""a"",2)",,,,,\r\n');
});

test("normalizers and field parsers handle canonical values and invalid inputs", () => {
  assert.equal(normalizeGroup("  shop "), "SHOP");
  assert.equal(normalizeGroup("Factory"), "FACTORY");

  assert.equal(normalizeRole("ft"), "FT");
  assert.equal(normalizeRole(" PT "), "PT");
  assert.equal(normalizeRole("GUEST"), "Guest");
  assert.equal(normalizeRole("  Contractor  "), "Contractor");

  for (const truthy of ["Y", "y", "YES", "yes", "True", "1", " yes "]) {
    assert.equal(parseEligible(truthy), true, `expected ${truthy} to parse true`);
  }
  for (const falsy of ["N", "n", "NO", "no", "False", "0", " false "]) {
    assert.equal(parseEligible(falsy), false, `expected ${falsy} to parse false`);
  }
  assert.equal(parseEligible("maybe"), null);
  assert.equal(parseEligible(""), null);

  assert.deepEqual(parseAllowedTiers("small|MEDIUM/Large,grand|Small"), {
    tiers: ["Small", "Medium", "Large", "Grand"],
    invalid: [],
    errors: []
  });

  const badTiers = parseAllowedTiers("Small|VIP|Super");
  assert.deepEqual(badTiers.tiers, ["Small"]);
  assert.deepEqual(badTiers.invalid, ["VIP", "Super"]);
  assert.equal(badTiers.errors.length, 1);
});

test("parseSubItems handles empty, single, pipe-separated quantities, colons in names, defaults, and invalid inputs", () => {
  assert.deepEqual(parseSubItems("", 10), { subItems: [], errors: [] });
  assert.deepEqual(parseSubItems("   ", 5), { subItems: [], errors: [] });

  // Single item without colon expands to totalCount
  assert.deepEqual(parseSubItems("任天堂 Switch 2", 3), {
    subItems: [{ name: "任天堂 Switch 2", quantity: 3 }],
    errors: []
  });

  // Single item with explicit :qty
  assert.deepEqual(parseSubItems("任天堂 Switch 2:3", 3), {
    subItems: [{ name: "任天堂 Switch 2", quantity: 3 }],
    errors: []
  });

  // Pipe-separated with :qty (ASCII and full-width separators)
  assert.deepEqual(parseSubItems("惠康現金券 $100:5|百佳現金券 $100:5", 10), {
    subItems: [
      { name: "惠康現金券 $100", quantity: 5 },
      { name: "百佳現金券 $100", quantity: 5 }
    ],
    errors: []
  });
  assert.deepEqual(parseSubItems("Klook 旅遊禮券 $500：1｜迪士尼門票 2 張：1", 2), {
    subItems: [
      { name: "Klook 旅遊禮券 $500", quantity: 1 },
      { name: "迪士尼門票 2 張", quantity: 1 }
    ],
    errors: []
  });

  // Name containing colons splits on LAST colon
  assert.deepEqual(parseSubItems("限定版:豪華組:2|標準組:3", 5), {
    subItems: [
      { name: "限定版:豪華組", quantity: 2 },
      { name: "標準組", quantity: 3 }
    ],
    errors: []
  });

  // Multi-segment list without colons defaults each segment to quantity 1
  assert.deepEqual(parseSubItems("Klook 禮券|迪士尼門票|KKday 餐飲", 3), {
    subItems: [
      { name: "Klook 禮券", quantity: 1 },
      { name: "迪士尼門票", quantity: 1 },
      { name: "KKday 餐飲", quantity: 1 }
    ],
    errors: []
  });

  // Invalid inputs produce clear errors
  for (const bad of ["惠康現金券:0", "惠康現金券:-2", "惠康現金券:abc", "惠康現金券:1.5", ":5", "惠康:5|"]) {
    const res = parseSubItems(bad, 5);
    assert.ok(res.errors.length > 0, `expected error for "${bad}"`);
  }
});

test("formatCsv outputs UTF-8 BOM, CRLF endings, and RFC 4180 escaping", () => {
  const headers = ["id", "name", "note"];
  const rows = [
    ["1", "陳志明", "禮券 HK$1,500"],
    { id: "2", name: "林\"小\"明", note: "第一行\n第二行" }
  ];

  const withBom = formatCsv(headers, rows, { bom: true });
  assert.equal(withBom.startsWith(UTF8_BOM), true);
  assert.equal(withBom.includes("\r\n"), true);
  assert.equal(withBom.includes("\"禮券 HK$1,500\""), true);
  assert.equal(withBom.includes("\"林\"\"小\"\"明\""), true);
  assert.equal(withBom.includes("\"第一行\n第二行\""), true);

  const withoutBom = formatCsv(headers, [["1", "純文字", "OK"]], { bom: false });
  assert.equal(withoutBom.startsWith(UTF8_BOM), false);
  assert.equal(withoutBom, "id,name,note\r\n1,純文字,OK\r\n");
});

test("getTemplateCsv produces valid UTF-8 BOM templates for all 3 kinds", () => {
  const pCsv = getTemplateCsv("participants");
  assert.equal(pCsv.startsWith(UTF8_BOM), true);
  assert.equal(pCsv.includes("\r\n"), true);
  const pParsed = parseParticipantsCsv(pCsv);
  assert.deepEqual(pParsed.errors, []);
  assert.equal(pParsed.rows.length, 7);

  const prCsv = getTemplateCsv("prizes");
  assert.equal(prCsv.startsWith(UTF8_BOM), true);
  assert.equal(prCsv.includes("sub_items"), true);
  const prParsed = parsePrizesCsv(prCsv);
  assert.deepEqual(prParsed.errors, []);
  assert.equal(prParsed.rows.length, 4);
  assert.deepEqual(
    new Set(prParsed.rows.map(r => r.tier)),
    new Set(["Small", "Medium", "Large", "Grand"])
  );
  // Template includes empty sub_items, single-name sub_items, 5-way split, and 5+5 split
  const grandRow = prParsed.rows.find(r => r.tier === "Grand");
  assert.equal(grandRow.subItemsRaw, "");
  assert.deepEqual(grandRow.subItems, []);
  const largeRow = prParsed.rows.find(r => r.tier === "Large");
  assert.deepEqual(largeRow.subItems, [{ name: "任天堂 Switch 2", quantity: 3 }]);
  const smallRow = prParsed.rows.find(r => r.tier === "Small");
  assert.deepEqual(smallRow.subItems, [
    { name: "惠康現金券 $100", quantity: 5 },
    { name: "百佳現金券 $100", quantity: 5 }
  ]);

  const qCsv = getTemplateCsv("pool_quotas");
  assert.equal(qCsv.startsWith(UTF8_BOM), true);
  const qParsed = parsePoolQuotasCsv(qCsv);
  assert.deepEqual(qParsed.errors, []);
  assert.equal(qParsed.rows.length, 7);
  assert.equal(qParsed.rows.reduce((sum, r) => sum + r.winnerQuota, 0), 250);

  assert.throws(() => getTemplateCsv("unknown_kind"), /不支援/);
});

test("parsers handle UTF-8 BOM, trim cells, keep blank departments private, and accept optional prize labels", () => {
  const participantsCsv =
    UTF8_BOM +
    "ticket_no,participant_id,name,department,group,role,eligible\r\n" +
    " TKT-001 , ID-001 , 陳大文 , , office , ft , yes \r\n" +
    "TKT-002,ID-002,林小美,中環分店,shop,guest,0\r\n";

  const pRes = parseParticipantsCsv(participantsCsv);
  assert.deepEqual(pRes.errors, []);
  assert.equal(pRes.rows.length, 2);
  assert.deepEqual(pRes.rows[0], {
    ticketNo: "TKT-001",
    participantId: "ID-001",
    name: "陳大文",
    department: "",
    group: "OFFICE",
    role: "FT",
    eligible: true,
    rowNumber: 2
  });
  assert.equal(pRes.rows[1].role, "Guest");
  assert.equal(pRes.rows[1].eligible, false);

  const prizesCsv =
    UTF8_BOM +
    "prize_id,label,item_name,tier,count,draw_count\r\n" +
    "P01,,咖啡機,medium,5,5\r\n";

  const prRes = parsePrizesCsv(prizesCsv);
  assert.deepEqual(prRes.errors, []);
  assert.deepEqual(prRes.rows[0], {
    prizeId: "P01",
    label: "",
    itemName: "咖啡機",
    subItemsRaw: "",
    subItems: [],
    tier: "Medium",
    count: 5,
    drawCount: 5,
    rowNumber: 2
  });

  const prizesWithSubCsv =
    UTF8_BOM +
    "prize_id,label,item_name,sub_items,tier,count,draw_count\r\n" +
    "P02,第 1 輪,超市現金券,惠康現金券 $100:5|百佳現金券 $100:5,small,10,10\r\n";
  const prSubRes = parsePrizesCsv(prizesWithSubCsv);
  assert.deepEqual(prSubRes.errors, []);
  assert.equal(prSubRes.rows[0].subItemsRaw, "惠康現金券 $100:5|百佳現金券 $100:5");
  assert.deepEqual(prSubRes.rows[0].subItems, [
    { name: "惠康現金券 $100", quantity: 5 },
    { name: "百佳現金券 $100", quantity: 5 }
  ]);

  const quotasCsv =
    UTF8_BOM +
    "pool,group,role,winner_quota,allowed_tiers\r\n" +
    "Guest,guest,GUEST,0,small / medium\r\n";
  const qRes = parsePoolQuotasCsv(quotasCsv);
  assert.deepEqual(qRes.errors, []);
  assert.deepEqual(qRes.rows[0], {
    pool: "Guest",
    group: "GUEST",
    role: "Guest",
    winnerQuota: 0,
    allowedTiers: ["Small", "Medium"],
    rowNumber: 2
  });
});

test("parsers report clear errors on missing headers, invalid tiers, eligible flags, and numbers", () => {
  const missingHeader = parseParticipantsCsv("ticket_no,name\r\nT1,Ada\r\n");
  assert.equal(missingHeader.rows.length, 0);
  assert.equal(missingHeader.errors.length, 1);
  assert.match(missingHeader.errors[0], /缺少必要表頭欄位/);

  const badEligible = parseParticipantsCsv(
    "ticket_no,participant_id,name,department,group,role,eligible\r\n" +
      "T1,ID1,Ada,Ops,OFFICE,FT,MAYBE\r\n"
  );
  assert.equal(badEligible.rows.length, 0);
  assert.equal(badEligible.errors.length, 1);
  assert.match(badEligible.errors[0], /eligible/);

  const badPrize = parsePrizesCsv(
    "prize_id,label,item_name,tier,count,draw_count\r\n" +
      "P01,第 1 輪,筆電,Ultra,0,-2\r\n"
  );
  assert.equal(badPrize.rows.length, 0);
  assert.equal(badPrize.errors.length, 3);

  const badQuota = parsePoolQuotasCsv(
    "pool,group,role,winner_quota,allowed_tiers\r\n" +
      "Guest,GUEST,Guest,-1,Small|Platinum\r\n"
  );
  assert.equal(badQuota.rows.length, 0);
  assert.equal(badQuota.errors.length, 2);

  const emptyCsv = parsePrizesCsv("   \r\n");
  assert.equal(emptyCsv.rows.length, 0);
  assert.equal(emptyCsv.errors.length, 1);

  const malformedCsv = parsePrizesCsv("prize_id,label,item_name,tier,count,draw_count\r\n\"unclosed");
  assert.equal(malformedCsv.rows.length, 0);
  assert.equal(malformedCsv.errors.length, 1);
});

test("default server/data/*.csv files have UTF-8 BOM and satisfy exact 700/250/7 IT Testing structure", () => {
  const dataDir = path.join(__dirname, "data");

  // Verify raw UTF-8 BOM bytes (0xEF 0xBB 0xBF) on disk
  for (const filename of ["participants.csv", "prizes.csv", "pool_quotas.csv"]) {
    const buf = fs.readFileSync(path.join(dataDir, filename));
    assert.equal(buf[0], 0xef, `${filename} missing BOM byte 0`);
    assert.equal(buf[1], 0xbb, `${filename} missing BOM byte 1`);
    assert.equal(buf[2], 0xbf, `${filename} missing BOM byte 2`);
  }

  const loaded = loadDataFiles(dataDir);
  assert.equal(loaded.ok, true, `unexpected load errors: ${loaded.allErrors.join("; ")}`);
  assert.equal(loaded.participants.length, 700);
  assert.equal(loaded.poolQuotas.length, 7);

  // Check exact 700 ticket numbers TKT-0001..TKT-0700 and all eligible
  assert.equal(loaded.participants[0].ticketNo, "TKT-0001");
  assert.equal(loaded.participants[699].ticketNo, "TKT-0700");
  assert.equal(loaded.participants.every(p => p.eligible === true), true);
  assert.equal(new Set(loaded.participants.map(p => p.ticketNo)).size, 700);
  assert.equal(new Set(loaded.participants.map(p => p.participantId)).size, 700);

  // Check prizes sum to 250 with 3 Grand, 12 Large, 85 Medium, 150 Small
  const tierSums = { Small: 0, Medium: 0, Large: 0, Grand: 0 };
  const rankingWordPattern = /特等|一等|二等|三等|頭獎|大獎|小獎|Small|Medium|Large|Grand/i;
  for (const prize of loaded.prizes) {
    tierSums[prize.tier] += prize.count;
    assert.equal(rankingWordPattern.test(prize.label), false, `ranking word in label: ${prize.label}`);
    assert.equal(rankingWordPattern.test(prize.itemName), false, `ranking word in itemName: ${prize.itemName}`);
  }
  assert.deepEqual(tierSums, { Small: 150, Medium: 85, Large: 12, Grand: 3 });

  const bottomPrize = loaded.prizes[loaded.prizes.length - 1];
  assert.equal(bottomPrize.prizeId, "P32");
  assert.equal(bottomPrize.count, 10);
  assert.equal(bottomPrize.drawCount, 10);
  assert.equal(bottomPrize.label, "第 1 輪");
  assert.equal(bottomPrize.itemName, "超市現金券");
  assert.deepEqual(bottomPrize.subItems, [
    { name: "惠康現金券 $100", quantity: 5 },
    { name: "百佳現金券 $100", quantity: 5 }
  ]);

  const p31 = loaded.prizes.find(p => p.prizeId === "P31");
  assert.equal(p31.itemName, "旅遊享受類");
  assert.equal(p31.count, 5);
  assert.equal(p31.subItems.length, 5);

  const p01 = loaded.prizes.find(p => p.prizeId === "P01");
  assert.equal(p01.itemName, "iPhone 16 Pro Max 512GB");
  assert.deepEqual(p01.subItems, []);

  const p05 = loaded.prizes.find(p => p.prizeId === "P05");
  assert.equal(p05.itemName, "任天堂 Switch 2");
  assert.deepEqual(p05.subItems, [{ name: "任天堂 Switch 2", quantity: 3 }]);

  // Full engine health check on actual server/data files
  const validation = validateDataset(loaded);
  assert.equal(validation.ok, true, `validation errors: ${validation.errors.join("; ")}`);
  assert.equal(validation.checks.find(c => c.key === "prize_sub_items").status, "OK");
  assert.equal(validation.summary.totalParticipants, 700);
  assert.equal(validation.summary.totalPrizeSlots, 250);
  assert.equal(validation.summary.totalWinnerQuota, 250);
  assert.equal(validation.summary.totalFtQuota, 163);
  assert.equal(validation.summary.totalNonFtQuota, 87);
  assert.equal(validation.summary.ftSmallMediumCap, 148);

  const byPool = Object.fromEntries(
    validation.summary.poolBreakdown.map(item => [
      item.pool,
      { eligible: item.eligibleParticipants, quota: item.winnerQuota }
    ])
  );
  assert.deepEqual(byPool, {
    "Factory FT": { eligible: 105, quota: 41 },
    "Factory PT": { eligible: 6, quota: 2 },
    "Shop FT": { eligible: 232, quota: 92 },
    "Shop PT": { eligible: 186, quota: 74 },
    "Office FT": { eligible: 76, quota: 30 },
    "Office PT": { eligible: 4, quota: 2 },
    Guest: { eligible: 91, quota: 9 }
  });
});

test("CSV_HEADERS match required schema contracts", () => {
  assert.deepEqual(CSV_HEADERS.participants, [
    "ticket_no",
    "participant_id",
    "name",
    "department",
    "group",
    "role",
    "eligible"
  ]);
  assert.deepEqual(CSV_HEADERS.prizes, [
    "prize_id",
    "label",
    "item_name",
    "sub_items",
    "tier",
    "count",
    "draw_count"
  ]);
  assert.deepEqual(CSV_HEADERS.pool_quotas, [
    "pool",
    "group",
    "role",
    "winner_quota",
    "allowed_tiers"
  ]);
  assert.deepEqual(CSV_HEADERS.awards, [
    "section_id",
    "section_title",
    "subtitle",
    "name",
    "department",
    "note",
    "per_page",
    "video_file"
  ]);
});

test("parseAwardsCsv groups sections cleanly, supports optional columns, and rejects conflicts/traversal", () => {
  const template = getTemplateCsv("awards");
  assert.equal(template.startsWith(UTF8_BOM), true);
  const parsedTemplate = parseAwardsCsv(template);
  assert.deepEqual(parsedTemplate.errors, []);
  assert.equal(parsedTemplate.sections.length, 3);
  assert.equal(parsedTemplate.sections[0].sectionId, "AWD-01");
  assert.equal(parsedTemplate.sections[0].winners.length, 3);
  assert.equal(parsedTemplate.sections[2].perPage, 1);

  // Minimal required columns only
  const minimal = parseAwardsCsv("section_id,section_title,name\nS1,表現獎,王小明\nS1,表現獎,陳大文\n");
  assert.deepEqual(minimal.errors, []);
  assert.equal(minimal.sections.length, 1);
  assert.equal(minimal.sections[0].winners.length, 2);
  assert.equal(minimal.sections[0].perPage, null);

  // Conflicting section_title & path traversal in video_file
  const bad = parseAwardsCsv(
    [
      "section_id,section_title,name,per_page,video_file",
      "S1,長期服務獎,甲,5,../evil.mp4",
      "S1,不同名稱,乙,5,",
      "S2,表現獎,丙,99,"
    ].join("\n")
  );
  assert.ok(bad.errors.length >= 2);
  assert.ok(bad.errors.some(e => e.includes("video_file")));
  assert.ok(bad.errors.some(e => e.includes("per_page")));
});

test("loadAwardsFile gracefully handles missing awards.csv and loads repo sample awards.csv", () => {
  const missing = loadAwardsFile(path.join(__dirname, "__nonexistent_dir__"));
  assert.equal(missing.exists, false);
  assert.deepEqual(missing.sections, []);
  assert.deepEqual(missing.errors, []);

  const repoAwards = loadAwardsFile(path.join(__dirname, "data"));
  assert.equal(repoAwards.exists, true);
  assert.deepEqual(repoAwards.errors, []);
  assert.ok(repoAwards.sections.length >= 3);
});

const multiline = '甲,"乙"\r\n丙\n丁\r戊';
const csvCases = [
  ["participants", parseParticipantsCsv, i => ["T" + i, "I" + i, multiline, "", "A", "FT", "Y"], "name"],
  ["prizes", parsePrizesCsv, i => ["P" + i, "", multiline, "A:1|B:1", "Small", 2, 1], "itemName"],
  ["pool_quotas", parsePoolQuotasCsv, i => [multiline, "G" + i, "FT", 2, "Small"], "pool"],
  ["awards", parseAwardsCsv, i => ["S", "Title", "", "N" + i, "", multiline, 5, "a.mp4"], "note"]
];
const blankRecords = ["", " ", "\t", "\u3000", "\u00a0", ",,,", " ,\t,\u3000,"];
const endings = ["\r\n", "\n", "\r"];

function csvRecord(cells) {
  return formatCsv(cells, [], { bom: false }).slice(0, -2);
}

for (const [kind, parseCsv, makeRow, field] of csvCases) {
  const header = CSV_HEADERS[kind].join(",");
  const quoted = CSV_HEADERS[kind].map(key => '"' + key + '"').join(",");
  const records = [1, 2, 3].map(i => csvRecord(makeRow(i)));

  test(kind + " handles repeated BOMs before quoted headers and retains blank records", () => {
    for (const prefix of ["", "\n \r\n\t\r\u3000\n\u00a0\n,,,\n"]) {
      for (const head of [header, quoted, quoted.replace('","', '","\uFEFF')]) {
        for (const bom of [UTF8_BOM, UTF8_BOM.repeat(2)]) {
          const csv = prefix + bom + head + "\n" + records[0];
          for (const input of [csv, Buffer.from(csv)]) {
            const { rows, errors } = parseCsv(input);
            assert.deepEqual(errors, []);
            assert.deepEqual(rows.map(row => row.rowNumber), [prefix ? 8 : 2]);
          }
        }
      }
    }
  });

  test(kind + " handles empty, blank and non-text inputs", () => {
    for (const input of [null, undefined, "", Buffer.alloc(0), UTF8_BOM, Buffer.from(UTF8_BOM.repeat(3))]) {
      assert.deepEqual(parseCsv(input).errors, ["CSV 內容為空"]);
    }
    for (const input of [" \t\u00a0\u3000", ",,,", blankRecords.join("\n")]) {
      const result = parseCsv(input);
      assert.deepEqual(result.rows, []);
      assert.deepEqual(result.errors, [kind === "awards" ? "awards.csv 至少需包含一筆頒獎得獎人資料" : "CSV 內容為空"]);
    }
    for (const input of [123, false, {}, Object.create(null), Symbol("csv")]) {
      assert.ok(parseCsv(input).errors.length);
    }
  });

  test(kind + " preserves quoted newlines and record numbers across all line endings", () => {
    for (const eol of endings) {
      const csv = [...blankRecords, header, records[0], ...blankRecords, records[1], ...blankRecords].join(eol);
      const result = parseCsv(csv);
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.rows.map(row => row.rowNumber), [9, 17]);
      assert.deepEqual(result.rows.map(row => row[field]), [multiline, multiline]);
    }
    const result = parseCsv(header + "\r\n" + records[0] + "\n" + records[1] + "\r" + records[2]);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.rows.map(row => row.rowNumber), [2, 3, 4]);
    assert.ok(result.rows.every(row => row[field] === multiline));
  });
}

test("participant duplicates report both keys against their first record without private data", () => {
  const result = parseParticipantsCsv([
    CSV_HEADERS.participants.join(","),
    "TKT-001,ID-001,PrivateName,,A,FT,N",
    "", ",,,",
    " TKT-001 ,ID-002,PrivateName,,A,FT,Y",
    "TKT-003,\u3000ID-001\u3000,PrivateName,,A,FT,Y",
    "TKT-001,ID-001,PrivateName,,A,FT,Y"
  ].join("\n"));
  assert.deepEqual(result.rows.map(row => row.eligible), [false]);
  assert.deepEqual(result.errors, [
    "第 5 列：ticket_no 與第 2 列重複",
    "第 6 列：participant_id 與第 2 列重複",
    "第 7 列：ticket_no 與第 2 列重複",
    "第 7 列：participant_id 與第 2 列重複"
  ]);
});

test("sub_items rejects empty segments, delimiter-only names and invalid quantities atomically", () => {
  for (const value of [
    "|A:1", "A:1|", "｜A", "A｜", "A:1||B:1", "A:1｜|B:1", "A｜｜B", "|", "｜", "A:1| |B:1",
    ":", "：", ":5", "：5", "A:", "A：", "::5", "：:5", ": :5", "B:1|：：5",
    "A:0", "A:000", "A:-1", "A:+2", "A:1.5", "A:1e2", "A:５", Object.create(null)
  ]) {
    const result = parseSubItems(value, 5);
    assert.ok(result.errors.length);
    assert.deepEqual(result.subItems, []);
  }
  assert.deepEqual(parseSubItems("限定版:豪華組:2｜標準組：3|贈品", 6), {
    errors: [],
    subItems: [{ name: "限定版:豪華組", quantity: 2 }, { name: "標準組", quantity: 3 }, { name: "贈品", quantity: 1 }]
  });
});

test("rejected awards report every section conflict without backfilling any field", () => {
  const result = parseAwardsCsv(formatCsv(CSV_HEADERS.awards, [
    ["S", "Title", "", "One", "", "", 5, "a.mp4"],
    ["S", "Title", "BAD", "Two", "", "", 10, "b.mp4"],
    ["S", "Title", "Good", "Three", "", "", 5, "a.mp4"],
    ["S", "Other", "BAD", "Four", "", "", 10, "b.mp4"]
  ]));
  assert.deepEqual(result.errors.map(e => e.match(/的 (\w+)/)[1]),
    ["per_page", "video_file", "section_title", "subtitle", "per_page", "video_file"]);
  assert.deepEqual(result.rows.map(row => row.rowNumber), [2, 4]);
  assert.equal(result.sections[0].subtitle, "Good");
  assert.deepEqual(result.sections[0].winners.map(w => w.name), ["One", "Three"]);
});

test("awards require winners and scope private identity collisions to nonempty sections", () => {
  const headers = ["section_id", "section_title", "name", "winner_id", "pronunciation"];
  const row = ["S", "Award", "SecretName", "SecretId", "SecretVoice"];
  for (const tail of ["", "\n \r\n,,,\n"]) {
    assert.deepEqual(parseAwardsCsv(formatCsv(headers, []) + tail).errors, ["awards.csv 至少需包含一筆頒獎得獎人資料"]);
  }
  const blank = ["", ...row.slice(1)];
  assert.deepEqual(parseAwardsCsv(formatCsv(headers, [blank, blank])).errors,
    ["第 2 列：section_id 不可為空", "第 3 列：section_id 不可為空"]);
  const result = parseAwardsCsv(formatCsv(headers, [
    row, ["T", ...row.slice(1)], row, ["S", "Award", "SecretName", "", "SecretVoice"]
  ]));
  assert.equal(result.sections.length, 2);
  assert.equal(result.rows.length, 2);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /winner_id 與第 2 列重複/);
  assert.match(result.errors[1], /公開部門及姓名相同/);
  assert.doesNotMatch(result.errors.join(), /Secret/);
});

function parseAwardVideo(file) {
  return parseAwardsCsv(formatCsv(["section_id", "section_title", "name", "video_file"],
    [["S", "Award", "Name", file]]));
}

test("award media accepts Unicode filenames and rejects paths, streams and control characters", () => {
  for (const file of [
    "../evil.mp4", "sub/a.mp4", "sub\\a.mp4", "C:evil.mp4", "clip.mp4:zone", "clip.mp4.", ".", "..",
    "clip.mp4\n", ...Array.from('\0\x01\x1f\x7f\r\n\t*?"<>|', ch => "clip.mp4" + ch + "foo")
  ]) {
    assert.equal(isSafeMediaFilename(file), false, JSON.stringify(file));
    assert.match(parseAwardVideo(file).errors.join(), /video_file/, JSON.stringify(file));
  }
  assert.equal(isSafeMediaFilename("clip.mp4\t"), false);
  assert.equal(isSafeMediaFilename("\t"), false);
  for (const cell of ['"clip.mp4\t"', '"\t"']) {
    const result = parseAwardsCsv("section_id,section_title,name,video_file\nS,Award,Name," + cell);
    assert.match(result.errors.join(), /video_file/, JSON.stringify(cell));
  }
  for (const file of ["中文影片 (1).mp4", "backup-2026_v2.mp4", "backup.mp4", "award-clip (1).mp4"]) {
    assert.deepEqual(parseAwardVideo(file).errors, []);
  }
});

test("awards CSV accepts spaces around quoted fields", () => {
  const result = parseAwardsCsv('section_id,section_title,name,video_file\nS1, "Award" , "Name" , "clip.mp4" ');
  assert.deepEqual(result.errors, []);
  assert.equal(result.rows[0].videoFile, "clip.mp4");
});

test("award media rejects Windows device names, hidden files and unsupported formats", () => {
  const ports = Array.from({ length: 9 }, (_, i) => [`COM${i + 1}.mp4`, `LPT${i + 1}.mp4`]).flat();
  for (const file of [
    "CON.mp4", "con.mp4", "PRN.webm", "AUX.mov", "NUL.m4v", ...ports,
    "CON .mp4", "nul.backup.mp4", "  NUL.mp4  ",
    "clip.avi", "clip.mkv", "clip.exe", "clip.html", "clip.svg", "clip.txt",
    "clip.mp4.txt", "clip", ".mp4", ".hidden.mp4", " .mp4"
  ]) {
    assert.equal(isSafeMediaFilename(file), false, file);
    assert.match(parseAwardVideo(file).errors.join(), /video_file.*Windows.*\.mp4 \/ \.webm \/ \.mov \/ \.m4v/, file);
  }
});

test("award media accepts lookalikes, supported formats and optional blank cells", () => {
  for (const file of [
    "console.mp4", "con1.mp4", "com10.mp4", "lpt0.mp4", "annual.webm",
    "clip.mp4", "clip.MP4", "clip.webm", "clip.WebM", "clip.mov", "clip.MOV",
    "clip.m4v", "clip.M4V", "中文影片 (1).mov", " clip.mp4 ", "", "   ", undefined, null
  ]) {
    assert.equal(isSafeMediaFilename(file), true, file);
    const result = parseAwardVideo(file);
    assert.deepEqual(result.errors, [], file);
    assert.equal(result.rows[0].videoFile, (file ?? "").trim());
  }
  assert.deepEqual(parseAwardsCsv("section_id,section_title,name\nS,Award,Name").errors, []);
});

test("award media rejects non-string values other than null and undefined", () => {
  for (const value of [123, {}, []]) assert.equal(isSafeMediaFilename(value), false);
});

test("seeded CSV fuzz preserves valid records, privacy, section consistency and expansion caps", () => {
  let seed = 0xc5f2026;
  function pick(values) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return values[Math.floor(seed / 2 ** 32 * values.length)];
  }
  function perturb(header, records) {
    const bom = () => pick(["", UTF8_BOM, UTF8_BOM.repeat(2)]);
    const blanks = () => pick([[], [pick(blankRecords)], [pick(blankRecords), pick(blankRecords)]]);
    const lines = [...blanks(), bom() + header, ...records.flatMap(row => [...blanks(), row]), ...blanks()];
    const csv = bom() + lines.map(line => line + pick(endings)).join("");
    return pick([csv, Buffer.from(csv)]);
  }
  function checkItems(items) {
    assert.ok(Array.isArray(items));
    let sum = 0;
    for (const item of items) {
      assert.match(item.name, /[^:：\s]/);
      assert.ok(Number.isSafeInteger(item.quantity) && item.quantity > 0);
      sum += item.quantity;
    }
    assert.ok(sum <= MAX_PRIZE_COUNT);
    return sum;
  }
  function checkResult(result) {
    assert.ok(Array.isArray(result.rows) && Array.isArray(result.errors));
    assert.ok(result.errors.every(error => typeof error === "string"));
    assert.doesNotMatch(result.errors.join(), /PRIVATE_/);
  }
  const numbers = ["0", "1", "2", "10000", "10001", "50000", "50001", "9".repeat(350), "-1", "1e3", "５"];
  const atoms = ['"', ",", "\0", "\x7f", "\t", ...endings, UTF8_BOM, "A", "：", ":", "|", "｜", "1", " ", "=x"];
  for (let i = 0; i < 240; i++) {
    const noise = Array.from({ length: 8 }, () => pick(atoms)).join("");
    const quantity = pick(numbers);
    const sub = pick([noise, "A:" + quantity, "A:1｜" + noise, "A:10000|B", "A:2｜B：3"]);
    const items = parseSubItems(sub, Number(quantity));
    assert.ok(Array.isArray(items.errors));
    checkItems(items.subItems);
    if (items.errors.length) assert.deepEqual(items.subItems, []);

    for (const [kind, parseCsv, makeRow] of csvCases) {
      const header = CSV_HEADERS[kind].join(",");
      const records = [1, 2, 3].map(j => csvRecord(makeRow(j)));
      const expected = parseCsv([header, ...records].join("\n"));
      const actual = parseCsv(perturb(header, records));
      assert.deepEqual(actual.errors, []);
      assert.equal(actual.rows.length, 3);
      assert.deepEqual(actual.rows.map((row, j) => ({ ...row, rowNumber: j + 2 })), expected.rows);
      assert.deepEqual(actual.sections, expected.sections);
      checkResult(parseCsv(header + pick(endings) + 'PRIVATE_value"' + noise));
    }

    const person = ["PRIVATE_ticket", "PRIVATE_id", "PRIVATE_name", noise, "G", "FT", "Y"];
    const people = parseParticipantsCsv(perturb(CSV_HEADERS.participants.join(","),
      [csvRecord(person), csvRecord([...person.slice(0, 6), pick(["Y", "N"])])]));
    checkResult(people);
    assert.equal(people.errors.length, 2);

    const prizes = parsePrizesCsv(perturb(CSV_HEADERS.prizes.join(","),
      Array.from({ length: 6 }, (_, j) => csvRecord([j, "", "Gift", sub, "Small", quantity, 1]))));
    checkResult(prizes);
    let expanded = 0;
    for (const row of prizes.rows) {
      assert.ok(Number.isInteger(row.count) && row.count > 0 && row.count <= MAX_PRIZE_COUNT);
      expanded += Math.max(row.count, checkItems(row.subItems));
    }
    assert.ok(expanded <= MAX_TOTAL_PRIZE_SLOTS);
    const quotas = parsePoolQuotasCsv(perturb(CSV_HEADERS.pool_quotas.join(","),
      [quantity, pick(numbers)].map(n => csvRecord(["Pool", "G", "FT", n, "Small"]))));
    checkResult(quotas);
    assert.ok(quotas.rows.every(row => Number.isInteger(row.winnerQuota) && row.winnerQuota >= 0));
    assert.ok(quotas.rows.reduce((sum, row) => sum + row.winnerQuota, 0) <= MAX_POOL_WINNER_QUOTA);

    const award = ["S", "Title", "", "PRIVATE_name", "", noise, 5, "a.mp4", "PRIVATE_id", "PRIVATE_voice"];
    const awards = parseAwardsCsv(perturb([...CSV_HEADERS.awards, "winner_id", "pronunciation"].join(","), [
      csvRecord(award), csvRecord([...award.slice(0, 8), pick(["", "PRIVATE_id"]), "PRIVATE_voice"]),
      csvRecord(["S", pick(["Title", "Other"]), "New", "Second", "", "", pick([5, 10]), pick(["a.mp4", "b.mp4"])])
    ]));
    checkResult(awards);
    assert.equal(awards.sections.length, 1);
    const [section] = awards.sections;
    assert.deepEqual(section.winners.map(w => w.name), awards.rows.map(row => row.name));
    assert.equal(section.subtitle, awards.rows.length === 2 ? "New" : "");
    for (const row of awards.rows) {
      assert.equal(row.sectionTitle, section.title);
      assert.equal(row.videoFile, section.videoFile);
      assert.equal(row.perPage, section.perPage);
    }

    const cell = pick(["=", "+", "-", "@", "\t", "\r", " safe"]) + noise;
    const safe = neutralizeCsvFormulaCell(cell);
    assert.equal(safe, cell.startsWith(" safe") ? cell : "'" + cell);
    assert.equal(neutralizeCsvFormulaCell(safe), safe);
    assert.equal(buildSafeDownloadAuditCsv([{ name: cell }]),
      formatCsv(AUDIT_CSV_HEADERS, [["", "", "", "", "", "", "", safe, "", "", "", "", ""]]));
  }
});
