const test = require("node:test");
const assert = require("node:assert/strict");
const { sanitizeNonTieredText, sanitizeDepartment, getPronunciation,
  buildExpectedClipPlan, buildAwardWinnerScript } = require("./speechPlan");

test("stage text removes underscore-delimited metadata without joining words", () => {
  for (const [input, expected] of Object.entries({
    FT_Voucher: "Voucher", PT_Only: "Only", Office_FT: "Office", Office_FT_Team: "Office Team",
    FT_PT_Voucher: "Voucher", Guest_VIP: "VIP", Tier_A: "A", Pool_2_Voucher: "Voucher",
    Quota_10_Gift: "Gift", ticket_no_1234: "", participant_id_P01: "", "Prize_tier=Grand": "Prize",
    winner_quota_10: "", allowed_tiers_FT: "", pool_id_10: "", "Office_ticket #12": "Office",
    "Dept_role:PT": "Dept", "Team_pools_quotas_tiers": "Team"
  })) {
    assert.equal(sanitizeNonTieredText(input), expected, input);
    assert.equal(sanitizeDepartment(input), expected, input);
  }
  assert.equal(sanitizeNonTieredText("Award_Grand"), "Award 精選禮品");
  assert.equal(sanitizeNonTieredText("Grand_Prize"), "精選禮品");
  assert.equal(sanitizeDepartment("Office_Grand_Team"), "Office Team");
  assert.equal(sanitizeDepartment("Grand_Prize"), "");
});

test("ordinary words, protected names and literal markers survive", () => {
  for (const text of ["After", "Gift", "Laptop", "Receipt", "Soft_Drink", "Liverpool", "Frontier",
    "Disneyland Ticket", "my_gift", "Grand Hyatt", "Small World", "Grand Seiko", "Grand Cinema",
    "Grand Plaza", "Grand Lisboa", "Large Bag", "Medium Roast", "\uE0000\uE000 \uE001 Grand Hyatt"]) {
    assert.equal(sanitizeNonTieredText(text), text);
    assert.equal(sanitizeDepartment(text), text);
  }
  assert.equal(sanitizeNonTieredText("FT_Grand Hyatt"), "Grand Hyatt");
  assert.equal(sanitizeNonTieredText("Small World_PT"), "Small World");
});

test("award plans use the sanitized pronunciation or the untouched original name", () => {
  const cases = [
    ["頭獎 陳大門", "陳大門"], ["特等獎", ""], ["FT_Grand Hyatt", "Grand Hyatt"],
    ["FT_Ada_Grand", "Ada"], ["PT_tier_pool_quota_Guest", ""], ["FT_Ann", ""],
    ["Ann", ""], ["Annie", "Annie"], ["Grand Hyatt", "Grand Hyatt"], ["Small World_PT", "Small World"]
  ];
  const winners = cases.map(([pronunciation]) => ({ name: "Ann", department: "PT", pronunciation }));
  const clips = buildExpectedClipPlan({ awardsSections: [{ sectionId: "s", winners }] })
    .filter(c => c.category === "award-winner");
  assert.equal(clips.length, cases.length);
  cases.forEach(([, expected], i) => {
    assert.equal(getPronunciation(winners[i]), expected);
    assert.equal(clips[i].pronunciation, expected);
    assert.equal(clips[i].spokenText, "恭喜，" + (expected || "Ann") + "！");
  });
  assert.equal(buildAwardWinnerScript({ name: "Small Guest", department: "PT" }), "恭喜，Small Guest！");
});
