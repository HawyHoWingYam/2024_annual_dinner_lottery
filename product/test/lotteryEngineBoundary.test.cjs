const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MAX_PRIZE_COUNT, TIERS, expandPrizeSubItems, validateDataset, computeQuotaStats,
  findNextPrizeId, selectAdjacentPrizeId, drawForPrize, voidWinnerRecord
} = require("../src/lottery/lotteryEngine.cjs");

const tiers = Object.fromEntries(TIERS.map(tier => [tier[0], tier]));
const extremes = [0, 0.5, 0.999999999999, 1, 2, -5, NaN, Infinity, -Infinity];
const nowIso = () => "2026-01-01T00:00:00.000Z";
const idFactory = ({ sequence }) => "record-" + sequence;
const noCandidate = /沒有符合資格與配額條件的候選參加者/;

// One letter per slot. Each pool row gives name, tiers, quota and optional headcount.
function banquet(slots, rows = [["PT", "SM", slots.length]]) {
  const prizes = [...new Set(slots)].map(prizeId => ({
    prizeId, tier: tiers[prizeId], label: prizeId, itemName: prizeId,
    count: [...slots].filter(id => id === prizeId).length, drawCount: 1
  }));
  const poolQuotas = rows.map(([pool, allowed, winnerQuota]) => ({
    pool, group: pool, role: pool.split("_")[0], winnerQuota,
    allowedTiers: [...allowed].map(letter => tiers[letter])
  }));
  const participants = poolQuotas.flatMap(({ group, role, winnerQuota }, i) =>
    Array.from({ length: rows[i][3] ?? winnerQuota }, (_, j) => ({
      group, role, ticketNo: group + j, participantId: group + j,
      name: group + j, department: group, eligible: true
    })));
  return { prizes, poolQuotas, participants, records: [] };
}

function valid(data) {
  const result = validateDataset(data);
  assert.equal(result.ok, true, result.errors.join(", "));
  return result.summary;
}

function draw(data, prizeId, value = 0, size = 1) {
  const result = drawForPrize({ ...data, prizeId, random: () => value, nowIso, idFactory });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.drawnRecords.length, size);
  data.records = result.records;
  assert.equal(new Set(data.records.map(r => r.ticketNo)).size, data.records.length);
  return result.drawnRecords;
}

function pick(data, id, value) {
  return draw(data, id, value)[0];
}

function blocked(data, prizeId, error) {
  const before = structuredClone(data.records);
  const result = drawForPrize({ ...data, prizeId, random: () => 0, nowIso, idFactory });
  assert.equal(result.ok, false);
  assert.deepEqual(result.drawnRecords, []);
  assert.deepEqual(result.records, before);
  assert.deepEqual(data.records, before);
  if (error) assert.match(result.error, error);
}

function invalid(data, ...keys) {
  const result = validateDataset(data);
  assert.equal(result.ok, false);
  for (const key of keys) {
    assert.equal(result.checks.find(c => c.key === key)?.status, "ERROR", key);
  }
  blocked(data, data.prizes[0].prizeId);
}

function voidWin(data, { recordId }) {
  const result = voidWinnerRecord({ records: data.records, recordId, nowIso });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.voidedRecord.status, "VOIDED");
  data.records = result.records;
}

function budget(data, remaining, active) {
  const { ft } = computeQuotaStats(data);
  assert.equal(ft.smallMediumRemaining, remaining);
  assert.equal(ft.safeguardActive, active);
  return ft;
}

function complete(data) {
  const stats = computeQuotaStats(data);
  assert.equal(stats.totals.totalRemainingPrizeSlots, 0);
  for (const pool of stats.pools) assert.equal(pool.validWinners, pool.winnerQuota, pool.pool);
}

// 0 remaining eligible
test("Valid and voided records together exclude every eligible ticket", () => {
  const data = banquet("MS");
  pick(data, "M");
  voidWin(data, pick(data, "S"));
  valid(data);
  const { totals, pools, poolWarnings } = computeQuotaStats(data);
  assert.equal(totals.remainingEligible, 0);
  assert.equal(totals.totalEffectiveRemainingQuota, 0);
  assert.ok(poolWarnings.length > 0);
  assert.equal(pools[0].shortageWarning, true);
  assert.equal(pools[0].effectiveRemainingQuota, 0);
  blocked(data, "S", noCandidate);
});

test("An entirely ineligible pool fails static capacity and cannot draw", () => {
  const data = banquet("SS");
  for (const p of data.participants) p.eligible = false;
  invalid(data, "pool_capacity:PT");
  const { totals } = computeQuotaStats(data);
  assert.equal(totals.eligibleParticipants, 0);
  assert.equal(totals.remainingEligible, 0);
});

test("Voiding the sole winner leaves a pending redraw with no candidate", () => {
  const data = banquet("S");
  voidWin(data, pick(data, "S"));
  const { totals, prizes, pools } = computeQuotaStats(data);
  assert.equal(totals.remainingEligible, 0);
  assert.equal(prizes[0].isRedraw, true);
  assert.equal(prizes[0].status, "needs_redraw");
  assert.equal(pools[0].shortageWarning, true);
  blocked(data, "S", noCandidate);
});

test("Exhausted Grand cannot use PT or ineligible FT tickets", () => {
  const data = banquet("GS", [["FT", "G", 1, 2], ["PT", "S", 1]]);
  data.participants[1].eligible = false;
  voidWin(data, pick(data, "G"));
  assert.deepEqual(computeQuotaStats(data).pools.map(p => p.remainingEligible), [0, 1]);
  blocked(data, "G", noCandidate);
  assert.equal(pick(data, "S").pool, "PT");
});

// 1 remaining eligible
test("Single ticket completes the banquet at every random boundary", () => {
  for (const value of extremes) {
    const data = banquet("S");
    valid(data);
    const before = computeQuotaStats(data);
    assert.equal(before.totals.remainingEligible, 1);
    assert.equal(before.poolWarnings.length, 0);
    assert.equal(pick(data, "S", value).ticketNo, "PT0");
    const after = computeQuotaStats(data);
    assert.equal(after.prizes[0].status, "completed");
    assert.equal(after.totals.remainingEligible, 0);
    assert.equal(findNextPrizeId(data.prizes, data.records), null);
    assert.equal(selectAdjacentPrizeId(data.prizes, data.records, "S"), null);
    blocked(data, "S", /已抽完/);
  }
});

test("A three-slot batch fills only the first void when one ticket remains", () => {
  const data = banquet("SSS");
  for (const winner of [pick(data, "S"), pick(data, "S")]) voidWin(data, winner);
  data.prizes[0].drawCount = 3;
  const [pool] = computeQuotaStats(data).pools;
  assert.equal(pool.remainingEligible, 1);
  assert.equal(pool.remainingQuota, 3);
  assert.equal(pool.effectiveRemainingQuota, 1);
  assert.equal(pool.shortageWarning, true);
  const winner = pick(data, "S");
  assert.equal(winner.slotIndex, 0);
  assert.equal(winner.ticketNo, "PT2");
  const after = computeQuotaStats(data);
  assert.equal(after.totals.remainingEligible, 0);
  assert.equal(after.prizes[0].remaining, 2);
  blocked(data, "S", noCandidate);
});

test("Ineligible tickets on both sides of the sole candidate are ignored", () => {
  for (const value of extremes) {
    const data = banquet("S", [["PT", "S", 1, 5]]);
    data.participants.forEach((p, i) => { p.eligible = i === 2; });
    assert.equal(pick(data, "S", value).ticketNo, "PT2");
  }
});

test("Zero quota is valid and excludes even eligible tickets", () => {
  for (const value of extremes) {
    const data = banquet("S", [["PT_zero", "S", 0, 2], ["PT", "S", 1]]);
    valid(data);
    assert.equal(pick(data, "S", value).pool, "PT");
  }
});

// Hall boundaries. Keep total quota fixed when moving one slot into deficit.
function* orders(slots) {
  if (!slots) yield "";
  for (const id of new Set(slots)) {
    for (const tail of orders(slots.replace(id, ""))) yield id + tail;
  }
}

for (const [reserved, other, low] of [["L", "G", "S"], ["G", "L", "M"]]) {
  const source = "FT_" + other;
  const rows = [
    ["FT_" + reserved, "SM" + reserved, 1],
    ["FT_B", "SMLG", 1],
    [source, "SM" + other, 3]
  ];
  const slots = low.repeat(2) + (reserved === "L" ? "LLG" : "LGG");

  test("Tight " + tiers[reserved] + " coverage protects both capable pools", () => {
    const data = banquet(slots, rows);
    assert.equal(valid(data).ftSmallMediumCap, 2);
    budget(data, 2, false);
    assert.equal(pick(data, low).pool, source);
    assert.equal(pick(data, low).pool, source);
    budget(data, 0, true);
    assert.equal(pick(data, other).pool, source);
    assert.equal(pick(banquet(slots, rows), other).pool, source);
  });

  test("All 30 orders of " + slots + " satisfy every quota", () => {
    const permutations = new Set(orders(slots));
    assert.equal(permutations.size, 30);
    for (const order of permutations) {
      const data = banquet(slots, rows);
      for (const id of order) {
        const winner = pick(data, id);
        if (id !== reserved) assert.equal(winner.pool, source, order);
      }
      complete(data);
    }
  });

  test("One extra " + tiers[reserved] + " slot breaks singleton coverage", () => {
    invalid(banquet(slots.replace(low, reserved), rows), "tier_pool_coverage");
  });
}

const joint = [["FT_L", "SL", 1], ["FT_B", "SMLG", 2], ["FT_G", "SG", 1]];
const withPT = [...joint, ["PT_SM", "SM", 2]];

test("Tight combined demand reserves FT despite slack in each individual tier", () => {
  const data = banquet("SMLLGG", withPT);
  const summary = valid(data);
  assert.equal(summary.ftSmallMediumCap, 0);
  assert.equal(summary.smallMediumCapacity, 2);
  budget(data, 0, true);
  for (const id of "SM") {
    const winner = pick(data, id);
    assert.equal(winner.pool, "PT_SM");
    voidWin(data, winner);
  }
  assert.equal(computeQuotaStats(data).pools.find(p => p.pool === "PT_SM").remainingEligible, 0);
  blocked(data, "S", noCandidate);
});

test("Combined FT deficit of one fails both quota and Hall checks", () => {
  invalid(banquet("SLLLGG", withPT), "ft_quota_vs_large_grand", "tier_pool_coverage");
});

test("Simultaneously tight disjoint FT pools leave every Small to PT", () => {
  const data = banquet("SSLLGG", [["FT_L", "SL", 2], ["FT_G", "SG", 2], ["PT", "S", 2]]);
  assert.equal(valid(data).ftSmallMediumCap, 0);
  budget(data, 0, true);
  for (const id of "SLGSLG") assert.equal(pick(data, id).pool, id === "S" ? "PT" : "FT_" + id);
  complete(data);
});

test("Trainee FT adds two Small/Medium slots without releasing reserved FT", () => {
  const data = banquet("SMLLGG", [...joint, ["FT_Trainee", "SM", 2]]);
  assert.equal(valid(data).ftSmallMediumCap, 2);
  for (const id of "SM") assert.equal(pick(data, id).pool, "FT_Trainee");
  for (const id of "LLGG") assert.match(pick(data, id).pool, /^FT_[LBG]$/);
  complete(data);
});

test("Only flexible FT can spend the two surplus slots at the budget breakpoint", () => {
  const rows = [["FT_L", "L", 2], ["FT_G", "G", 2], ["FT_B", "SLG", 2]];
  const data = banquet("SSLLGG", rows);
  assert.equal(valid(data).ftSmallMediumCap, 2);
  for (const id of "SSLLGG") {
    const winner = pick(data, id);
    if (id === "S") assert.equal(winner.pool, "FT_B");
  }
  complete(data);
  const tight = banquet("LLLGGG", rows);
  assert.equal(valid(tight).ftSmallMediumCap, 0);
  budget(tight, 0, true);
});

// Void and redraw
test("Voiding an FT Small restores its budget and reopens the same slot", () => {
  const data = banquet("SSLG", [["FT", "SLG", 3, 4], ["PT", "S", 1, 2]]);
  budget(data, 1, false);
  const first = pick(data, "S");
  assert.equal(first.pool, "FT");
  assert.equal(budget(data, 0, true).validSmallMedium, 1);
  voidWin(data, first);
  assert.equal(budget(data, 1, false).validSmallMedium, 0);
  assert.equal(computeQuotaStats(data).prizes[0].isRedraw, true);
  const replacement = pick(data, "S");
  assert.equal(replacement.pool, "FT");
  assert.notEqual(replacement.ticketNo, first.ticketNo);
  assert.equal(replacement.slotIndex, first.slotIndex);
  for (const id of "SLG") pick(data, id);
  complete(data);
});

test("Voiding completed Grand immediately reserves FT through an intervening Small", () => {
  const data = banquet("LGS", [["FT", "SLG", 2, 3], ["PT", "S", 1]]);
  pick(data, "L");
  const grand = pick(data, "G");
  assert.equal(budget(data, 0, false).remainingLargeGrandSlots, 0);
  voidWin(data, grand);
  assert.equal(budget(data, 0, true).remainingLargeGrandSlots, 1);
  assert.equal(pick(data, "S").pool, "PT");
  const replacement = pick(data, "G");
  assert.equal(replacement.pool, "FT");
  assert.notEqual(replacement.ticketNo, grand.ticketNo);
  complete(data);
});

test("No spare FT after a void preserves Large and Grand even when Small stalls", () => {
  const data = banquet("SSLGG", [
    ["FT_A", "SLG", 2], ["FT_B", "SLG", 2, 3], ["PT", "S", 1, 2]
  ]);
  budget(data, 1, false);
  const large = pick(data, "L");
  assert.equal(large.pool, "FT_A");
  voidWin(data, large);
  const [pool] = computeQuotaStats(data).pools;
  assert.equal(pool.remainingEligible, 1);
  assert.equal(pool.effectiveRemainingQuota, 1);
  assert.equal(pool.shortageWarning, true);
  const ft = budget(data, 0, true);
  assert.equal(ft.effectiveRemainingTotal, 3);
  assert.equal(ft.remainingLargeGrandSlots, 3);
  assert.equal(pick(data, "S").pool, "PT");
  blocked(data, "S", noCandidate);
  assert.deepEqual([..."LGG"].map(id => pick(data, id).pool).sort(), ["FT_A", "FT_B", "FT_B"]);
  assert.equal(computeQuotaStats(data).ft.remainingLargeGrandSlots, 0);
});

test("Middle sub-item survives void, rejected voids and redraw", () => {
  const data = banquet("SSS", [["PT", "S", 3, 4]]);
  data.prizes[0].drawCount = 3;
  data.prizes[0].subItems = [..."ABC"].map(name => ({ name, quantity: 1 }));
  const [, middle] = draw(data, "S", 0, 3);
  assert.equal(middle.slotIndex, 1);
  assert.equal(middle.subItem, "B");
  voidWin(data, middle);
  assert.equal(computeQuotaStats(data).prizes[0].isRedraw, true);
  for (const [recordId, error] of [[middle.recordId, /無法重複作廢/], ["missing", /找不到得獎紀錄/]]) {
    const before = structuredClone(data.records);
    const result = voidWinnerRecord({ records: data.records, recordId, nowIso });
    assert.equal(result.ok, false);
    assert.match(result.error, error);
    assert.deepEqual(result.records, before);
    assert.deepEqual(data.records, before);
  }
  const replacement = pick(data, "S");
  assert.equal(replacement.slotIndex, 1);
  assert.equal(replacement.subItem, "B");
  assert.equal(computeQuotaStats(data).prizes[0].isRedraw, false);
  complete(data);
});

// Parameter boundaries
const invalidCounts = [0, -1, NaN, Infinity, -Infinity, 1.5, null, undefined, MAX_PRIZE_COUNT + 1];

test("Invalid drawCount rejects the draw without changing existing records", () => {
  for (const value of [...invalidCounts, -100, 0.25, "1", {}, Number.MAX_SAFE_INTEGER]) {
    const data = banquet("MS");
    pick(data, "M");
    data.prizes[1].drawCount = value;
    const result = validateDataset(data);
    assert.equal(result.ok, false, String(value));
    assert.equal(result.checks.find(c => c.key === "valid_prizes")?.status, "ERROR", String(value));
    blocked(data, "S");
  }
});

test("Excess legal drawCount clamps to the two open slots", () => {
  for (const value of [5, MAX_PRIZE_COUNT]) {
    const data = banquet("SS", [["PT", "S", 2, 5]]);
    data.prizes[0].drawCount = value;
    valid(data);
    assert.equal(computeQuotaStats(data).prizes[0].nextDrawCount, 2);
    draw(data, "S", 0, 2);
    complete(data);
  }
});

test("Invalid prize counts fail validation and draw, and expansion is bounded", () => {
  for (const count of [...invalidCounts, "2"]) {
    const data = banquet("SS");
    data.prizes[0].count = count;
    invalid(data, "valid_prizes");
  }
  assert.throws(() => expandPrizeSubItems({ count: MAX_PRIZE_COUNT + 1 }), RangeError);
  for (const count of [0, -1, NaN, 1.5, null, undefined]) {
    assert.deepEqual(expandPrizeSubItems({ count }), []);
  }
});

test("Invalid winnerQuota fails pool validation and draw", () => {
  for (const value of [-1, NaN, 1.5, Infinity, "1", null]) {
    const data = banquet("S");
    data.poolQuotas[0].winnerQuota = value;
    invalid(data, "unique_pool_definitions");
  }
});

test("Invalid, mismatched or excessive sub-item quantities block the prize", () => {
  for (const quantities of [[0, 2], [-1, 3], [NaN], [1.5, 0.5], [1], [3], [MAX_PRIZE_COUNT, 1]]) {
    const data = banquet("SS");
    data.prizes[0].subItems = quantities.map((quantity, i) => ({ name: "Item" + i, quantity }));
    invalid(data, "prize_sub_items");
  }
});

test("PT and Guest pools cannot advertise Large or Grand even for a Small draw", () => {
  for (const role of ["PT", "Guest"]) {
    for (const tier of "LG") invalid(banquet("S", [[role, "S" + tier, 1]]), "unique_pool_definitions");
  }
});

test("Unknown and empty prize IDs never fall back to an available prize", () => {
  for (const id of ["NON_EXISTENT", "", null, undefined]) blocked(banquet("S"), id, /找不到獎項/);
});
