const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  UTF8_BOM,
  CSV_HEADERS,
  normalizeGroup,
  normalizeRole,
  parseEligible,
  parseAllowedTiers,
  parseSubItems,
  parseParticipantsCsv,
  parsePrizesCsv,
  parsePoolQuotasCsv,
  parseAwardsCsv,
  formatCsv,
  getTemplateCsv,
  loadDataFiles,
  loadAwardsFile
} = require("./csvData");

const { validateDataset } = require("../product/src/lottery/lotteryEngine.cjs");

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
