const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const path = require("node:path");

const {
  TIERS,
  MAX_PRIZE_COUNT,
  LARGE_GRAND_TIERS,
  SMALL_MEDIUM_TIERS,
  isFtPool,
  resolvePool,
  expandPrizeSubItems,
  validateDataset,
  computeQuotaStats,
  findNextPrizeId,
  selectAdjacentPrizeId,
  drawForPrize,
  voidWinnerRecord
} = require("./lotteryEngine.cjs");

function createSeededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildStandard700Dataset() {
  const poolQuotas = [
    { pool: "Factory FT", group: "FACTORY", role: "FT", winnerQuota: 41, allowedTiers: ["Small", "Medium", "Large", "Grand"] },
    { pool: "Factory PT", group: "FACTORY", role: "PT", winnerQuota: 2, allowedTiers: ["Small", "Medium"] },
    { pool: "Shop FT", group: "SHOP", role: "FT", winnerQuota: 92, allowedTiers: ["Small", "Medium", "Large", "Grand"] },
    { pool: "Shop PT", group: "SHOP", role: "PT", winnerQuota: 74, allowedTiers: ["Small", "Medium"] },
    { pool: "Office FT", group: "OFFICE", role: "FT", winnerQuota: 30, allowedTiers: ["Small", "Medium", "Large", "Grand"] },
    { pool: "Office PT", group: "OFFICE", role: "PT", winnerQuota: 2, allowedTiers: ["Small", "Medium"] },
    { pool: "Guest", group: "GUEST", role: "Guest", winnerQuota: 9, allowedTiers: ["Small", "Medium"] }
  ];

  const countsByGroup = [
    { count: 105, prefix: "FFT", group: "FACTORY", role: "FT", dept: "廠房生產部" },
    { count: 6, prefix: "FPT", group: "FACTORY", role: "PT", dept: "廠房包裝組" },
    { count: 232, prefix: "SFT", group: "SHOP", role: "FT", dept: "中環分店" },
    { count: 186, prefix: "SPT", group: "SHOP", role: "PT", dept: "銅鑼灣分店" },
    { count: 76, prefix: "OFT", group: "OFFICE", role: "FT", dept: "營運部" },
    { count: 4, prefix: "OPT", group: "OFFICE", role: "PT", dept: "行政支援組" },
    { count: 91, prefix: "GST", group: "GUEST", role: "Guest", dept: "特邀嘉賓" }
  ];

  const participants = [];
  let seq = 1;
  for (const spec of countsByGroup) {
    for (let i = 1; i <= spec.count; i += 1) {
      participants.push({
        ticketNo: `TKT-${String(seq).padStart(4, "0")}`,
        participantId: `${spec.prefix}-${String(i).padStart(3, "0")}`,
        name: `參加者${seq}`,
        department: spec.dept,
        group: spec.group,
        role: spec.role,
        eligible: true
      });
      seq += 1;
    }
  }

  // 3 Grand + 12 Large + 85 Medium + 150 Small = 250 slots
  const prizes = [
    { prizeId: "P01", label: "第 32 輪", itemName: "機票", tier: "Grand", count: 1, drawCount: 1 },
    { prizeId: "P02", label: "第 31 輪", itemName: "筆電", tier: "Grand", count: 1, drawCount: 1 },
    { prizeId: "P03", label: "第 30 輪", itemName: "手機", tier: "Grand", count: 1, drawCount: 1 },
    { prizeId: "P04", label: "第 29 輪", itemName: "平板", tier: "Large", count: 2, drawCount: 2 },
    { prizeId: "P05", label: "第 28 輪", itemName: "吹風機", tier: "Large", count: 3, drawCount: 3 },
    { prizeId: "P06", label: "第 27 輪", itemName: "耳機", tier: "Large", count: 3, drawCount: 3 },
    { prizeId: "P07", label: "第 26 輪", itemName: "遊戲機", tier: "Large", count: 4, drawCount: 4 },
    { prizeId: "P08", label: "第 25 輪", itemName: "手錶", tier: "Medium", count: 5, drawCount: 5 },
    ...Array.from({ length: 8 }, (_, idx) => ({
      prizeId: `P${String(9 + idx).padStart(2, "0")}`,
      label: `第 ${24 - idx} 輪`,
      itemName: `中階禮品${idx + 1}`,
      tier: "Medium",
      count: 10,
      drawCount: 10
    })),
    { prizeId: "P17", label: "第 16 輪", itemName: "熱水瓶", tier: "Small", count: 5, drawCount: 5 },
    { prizeId: "P18", label: "第 15 輪", itemName: "香氛機", tier: "Small", count: 5, drawCount: 5 },
    ...Array.from({ length: 14 }, (_, idx) => ({
      prizeId: `P${String(19 + idx).padStart(2, "0")}`,
      label: `第 ${14 - idx} 輪`,
      itemName: `精選禮品${idx + 1}`,
      tier: "Small",
      count: 10,
      drawCount: 10
    }))
  ];

  return { participants, prizes, poolQuotas };
}

test("standard CSV quotas preserve the complete seeded 32-round draw and void output", () => {
  const data = buildStandard700Dataset();
  const csv = readFileSync(path.resolve(__dirname, "../../../server/data/pool_quotas.csv"), "utf8");
  const [header, ...rows] = csv.replace(/^\uFEFF/, "").trimEnd().split(/\r?\n/);
  assert.equal(header, "pool,group,role,winner_quota,allowed_tiers");
  const pools = rows.map(row => {
    const [pool, group, role, quota, tiers] = row.split(",");
    return { pool, group, role, winnerQuota: Number(quota), allowedTiers: tiers.split("|") };
  });
  assert.equal(pools.length, 7);
  assert.deepEqual(pools, data.poolQuotas);
  data.poolQuotas = pools;
  const random = createSeededRandom(42);
  const nowIso = () => "2026-01-01T00:00:00.000Z";
  const digest = createHash("sha256");
  let records = [];
  for (const { prizeId } of data.prizes.slice().reverse()) {
    const validation = validateDataset({ ...data, existingRecords: records });
    const stats = computeQuotaStats({ ...data, records });
    const ftPools = stats.pools.filter(p => p.isFt);
    assert.equal(ftPools.length, 3);
    assert.equal(stats.ft.effectiveRemainingTotal, ftPools.reduce((sum, p) => sum + p.effectiveRemainingQuota, 0));
    assert.equal(stats.ft.smallMediumCap, 148);
    const result = drawForPrize({ ...data, records, prizeId, random, nowIso });
    assert.ok(result.ok, result.error);
    digest.update(JSON.stringify([validation, stats, result]));
    records = result.records;
  }
  assert.equal(data.prizes.length, 32);
  assert.equal(records.length, 250);
  digest.update(JSON.stringify(voidWinnerRecord({ records, recordId: records[0].recordId, nowIso })));
  // SHA-256 of the original engine's full JSON outputs, including every winner in order.
  assert.equal(digest.digest("hex"), "0d2f11d025c9970e8d43fbad5a3e89a0ed4b53178d468279184aec90c96e6322");
});

function mixedFtDataset(officeQuota = 3, officeCount = 4) {
  const poolQuotas = [
    { pool: "Office FT", group: "OFFICE", role: "FT", winnerQuota: officeQuota, allowedTiers: [...TIERS] },
    { pool: "Trainee FT", group: "TRAINEE", role: "FT", winnerQuota: 2, allowedTiers: ["Small", "Medium"] },
    { pool: "Office PT", group: "OFFICE", role: "PT", winnerQuota: 4 - officeQuota, allowedTiers: ["Small", "Medium"] }
  ];
  const participants = poolQuotas.flatMap(({ group, role }, index) =>
    Array.from({ length: index === 0 ? officeCount : 3 }, (_, i) => ({
      group, role, eligible: true, participantId: `P${index}${i}`, ticketNo: `T${index}${i}`, name: `Person ${index}${i}`, department: group
    }))
  );
  const prizes = ["Small", "Medium", "Small", "Medium", "Large", "Grand"].map((tier, i) => ({
    tier, prizeId: String(i), label: `Round ${i}`, itemName: "Gift", count: 1, drawCount: 1
  }));
  return { poolQuotas, participants, prizes };
}

test("mixed FT draws reserve Office quota across orders and voids while Trainees stay eligible", () => {
  const data = mixedFtDataset();
  assert.equal(validateDataset(data).summary.ftSmallMediumCap, 3);
  for (const order of ["012345", "543210", "240513"]) {
    let records = [];
    function checkStats() {
      const { pools, ft } = computeQuotaStats({ ...data, records });
      assert.equal(ft.totalQuota, 5);
      assert.equal(ft.effectiveRemainingTotal, pools[0].effectiveRemainingQuota);
      assert.equal(ft.smallMediumRemaining, 1 - pools[0].validWinners + ft.validLargeGrand);
      assert.equal(ft.safeguardActive, ft.smallMediumRemaining === 0 && ft.remainingLargeGrandSlots > 0);
      assert.equal(ft.smallMediumCap, 3);
      assert.ok(ft.validSmallMedium <= ft.smallMediumCap);
      return ft;
    }
    function draw(prizeId) {
      const result = drawForPrize({ ...data, records, prizeId, random: () => 0 });
      assert.ok(result.ok, result.error);
      records = result.records;
      checkStats();
      return result.drawnRecords[0];
    }
    checkStats();
    const winners = [...order].map(draw);
    if (order === "012345") {
      assert.deepEqual(winners.map(r => r.pool), ["Office FT", "Trainee FT", "Trainee FT", "Office PT", "Office FT", "Office FT"]);
    }
    for (const pool of ["Trainee FT", "Office FT"]) {
      const winner = winners.find(r => r.pool === pool);
      records = voidWinnerRecord({ records, recordId: winner.recordId }).records;
      checkStats();
      const replacement = draw(winner.prizeId);
      assert.equal(replacement.pool, pool);
      assert.notEqual(replacement.ticketNo, winner.ticketNo);
    }
    assert.equal(checkStats().validLargeGrand, 2);
    assert.ok(computeQuotaStats({ ...data, records }).pools.every(p => p.validWinners === p.winnerQuota));
  }
});

test("mixed FT validation detects combined reserved shortfall and includes Large/Grand-only pools", () => {
  for (const quota of [1, 2]) {
    const data = mixedFtDataset(quota);
    data.poolQuotas[0].allowedTiers = ["Large", "Grand"];
    const validation = validateDataset(data);
    const check = validation.checks.find(c => c.key === "ft_quota_vs_large_grand");
    assert.equal(check.actual, quota);
    assert.equal(check.status, quota === 1 ? "ERROR" : "OK");
    assert.equal(validation.ok, quota === 2);
    assert.equal(validation.summary.ftSmallMediumCap, 2);
    const { ft } = computeQuotaStats(data);
    assert.equal(ft.smallMediumCap, 2);
    assert.equal(ft.effectiveRemainingTotal, quota);
    assert.equal(ft.safeguardActive, true);
  }
});

test("mixed FT void with no spare Office ticket keeps the reserve active on redraw", () => {
  const data = mixedFtDataset(3, 3);
  const first = drawForPrize({ ...data, prizeId: "0", random: () => 0 });
  assert.ok(first.ok, first.error);
  const { records } = voidWinnerRecord({ records: first.records, recordId: first.records[0].recordId });
  const { pools, ft } = computeQuotaStats({ ...data, records });
  assert.equal(pools[0].remainingQuota, 3);
  assert.equal(ft.effectiveRemainingTotal, 2);
  assert.equal(ft.safeguardActive, true);
  const redraw = drawForPrize({ ...data, records, prizeId: "0", random: () => 0 });
  assert.ok(redraw.ok, redraw.error);
  assert.equal(redraw.drawnRecords[0].pool, "Trainee FT");
});

test("engine rejects duplicate people/tickets and non-FT reserved tiers before sampling", () => {
  for (const key of ["participantId", "ticketNo", "Grand", "Large"]) {
    const data = buildStandard700Dataset();
    if (key === "Grand" || key === "Large") data.poolQuotas.at(-1).allowedTiers.push(key);
    else data.participants[1][key] = data.participants[0][key];
    const validation = validateDataset(data);
    assert.equal(validation.ok, false);
    assert.match(validation.errors.join(" "), /第 \d+ 列/);
    const result = drawForPrize({ ...data, prizeId: "P01", random: () => assert.fail("sampled invalid inputs") });
    assert.equal(result.ok, false);
    assert.deepEqual(result.drawnRecords, []);
  }
});

test("forward, reverse and four shuffled orders preserve all quotas and FT safeguards", () => {
  const data = buildStandard700Dataset();
  for (let order = 0; order < 6; order++) {
    const random = createSeededRandom(371 + order);
    const ids = data.prizes.map(p => p.prizeId);
    if (order === 1) ids.reverse();
    if (order > 1) {
      for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
    }
    const byId = new Map(data.participants.map(p => [p.participantId, p]));
    let records = [];
    for (const prizeId of ids) {
      const result = drawForPrize({ ...data, records, prizeId, random });
      assert.equal(result.ok, true, result.error);
      assert.ok(result.stats.ft.validSmallMedium <= result.stats.ft.smallMediumCap);
      records = result.records;
    }
    assert.equal(new Set(records.map(r => r.participantId)).size, 250);
    assert.equal(new Set(records.map(r => r.ticketNo)).size, 250);
    for (const r of records) {
      const pool = resolvePool(byId.get(r.participantId), data.poolQuotas);
      assert.ok(pool.allowedTiers.includes(r.tier));
      if (LARGE_GRAND_TIERS.has(r.tier)) assert.ok(isFtPool(pool));
    }
    const stats = computeQuotaStats({ ...data, records });
    assert.ok(stats.pools.every(pool => pool.validWinners === pool.winnerQuota));
  }
});

test("constants, isFtPool, and resolvePool identify pools cleanly", () => {
  assert.deepEqual(TIERS, ["Small", "Medium", "Large", "Grand"]);
  assert.equal(LARGE_GRAND_TIERS.has("Large"), true);
  assert.equal(LARGE_GRAND_TIERS.has("Grand"), true);
  assert.equal(SMALL_MEDIUM_TIERS.has("Small"), true);
  assert.equal(SMALL_MEDIUM_TIERS.has("Medium"), true);

  const { poolQuotas } = buildStandard700Dataset();
  assert.equal(isFtPool(poolQuotas[0]), true);
  assert.equal(isFtPool(poolQuotas[1]), false);
  assert.equal(isFtPool(poolQuotas[6]), false);

  const resolved = resolvePool({ group: "guest", role: "GUEST" }, poolQuotas);
  assert.equal(resolved.pool, "Guest");
  assert.equal(resolvePool({ group: "UNKNOWN", role: "FT" }, poolQuotas), null);
});

test("full 700-participant / 250-prize / 7-pool simulation hits exact quotas across multiple seeds", () => {
  const { participants, prizes, poolQuotas } = buildStandard700Dataset();

  const validation = validateDataset({ participants, prizes, poolQuotas });
  assert.equal(validation.ok, true, `unexpected errors: ${validation.errors.join("; ")}`);

  for (const seed of [1, 42, 2026, 99991, 314159]) {
    const random = createSeededRandom(seed);
    let records = [];
    const drawOrder = [];

    while (true) {
      const nextPrizeId = findNextPrizeId(prizes, records);
      if (!nextPrizeId) break;
      drawOrder.push(nextPrizeId);

      const res = drawForPrize({
        participants,
        prizes,
        poolQuotas,
        records,
        prizeId: nextPrizeId,
        random,
        nowIso: () => "2026-12-03T12:00:00.000Z"
      });
      assert.equal(res.ok, true, `seed ${seed} failed on ${nextPrizeId}: ${res.error}`);
      records = res.records;

      // Invariant at every single round: FT Small+Medium never exceeds 148
      assert.ok(
        res.stats.ft.validSmallMedium <= 148,
        `seed ${seed}: FT S/M exceeded 148 (${res.stats.ft.validSmallMedium})`
      );
    }

    // Bottom-to-top order verified
    assert.equal(drawOrder[0], "P32");
    assert.equal(drawOrder[drawOrder.length - 1], "P01");
    assert.equal(drawOrder.length, 32);

    const finalStats = computeQuotaStats({ participants, prizes, poolQuotas, records });
    assert.equal(finalStats.totals.totalValidWinners, 250);
    assert.equal(finalStats.totals.totalRemainingPrizeSlots, 0);
    assert.equal(finalStats.poolWarnings.length, 0);

    // Zero duplicate winning tickets
    const winningTickets = records.filter(r => r.status === "VALID").map(r => r.ticketNo);
    assert.equal(new Set(winningTickets).size, 250);

    // Every pool hits its exact configured quota
    const wonByPool = Object.fromEntries(finalStats.pools.map(p => [p.pool, p.validWinners]));
    assert.deepEqual(wonByPool, {
      "Factory FT": 41,
      "Factory PT": 2,
      "Shop FT": 92,
      "Shop PT": 74,
      "Office FT": 30,
      "Office PT": 2,
      Guest: 9
    });

    // Zero PT or Guest winners in Large or Grand
    const nonFtPools = new Set(["Factory PT", "Shop PT", "Office PT", "Guest"]);
    const largeGrandRecords = records.filter(
      r => r.status === "VALID" && LARGE_GRAND_TIERS.has(r.tier)
    );
    assert.equal(largeGrandRecords.length, 15);
    assert.equal(
      largeGrandRecords.every(r => !nonFtPools.has(r.pool)),
      true,
      `seed ${seed}: non-FT won Large/Grand`
    );

    // Exact FT split: 148 Small+Medium + 15 Large+Grand = 163
    assert.equal(finalStats.ft.validSmallMedium, 148);
    assert.equal(finalStats.ft.validLargeGrand, 15);
    assert.equal(finalStats.ft.validTotal, 163);
  }
});

test("eligible=N exclusion, bottom-to-top draw order, and same-batch quota cap", () => {
  const poolQuotas = [
    { pool: "Office FT", group: "OFFICE", role: "FT", winnerQuota: 3, allowedTiers: ["Small", "Medium", "Large", "Grand"] },
    { pool: "Guest", group: "GUEST", role: "Guest", winnerQuota: 1, allowedTiers: ["Small", "Medium"] }
  ];
  const participants = [
    { ticketNo: "T1", participantId: "G1", name: "嘉賓甲", department: "特邀嘉賓", group: "GUEST", role: "Guest", eligible: false },
    { ticketNo: "T2", participantId: "G2", name: "嘉賓乙", department: "特邀嘉賓", group: "GUEST", role: "Guest", eligible: true },
    { ticketNo: "T3", participantId: "G3", name: "嘉賓丙", department: "特邀嘉賓", group: "GUEST", role: "Guest", eligible: true },
    { ticketNo: "T4", participantId: "O1", name: "職員甲", department: "營運部", group: "OFFICE", role: "FT", eligible: true },
    { ticketNo: "T5", participantId: "O2", name: "職員乙", department: "營運部", group: "OFFICE", role: "FT", eligible: true },
    { ticketNo: "T6", participantId: "O3", name: "職員丙", department: "營運部", group: "OFFICE", role: "FT", eligible: true }
  ];
  const prizes = [
    { prizeId: "P01", label: "第 2 輪", itemName: "高階禮", tier: "Large", count: 1, drawCount: 1 },
    { prizeId: "P02", label: "第 1 輪", itemName: "日常禮", tier: "Small", count: 3, drawCount: 5 }
  ];

  assert.equal(findNextPrizeId(prizes, []), "P02");
  assert.equal(findNextPrizeId(prizes, [], "P01"), "P01");

  // Always pick index 0 -> first picks Guest T2 (T1 skipped because eligible=false),
  // then Guest hits quota 1 immediately mid-batch so T3 is excluded and O1, O2 are drawn!
  const res = drawForPrize({
    participants,
    prizes,
    poolQuotas,
    records: [],
    prizeId: "P02",
    random: () => 0
  });
  assert.equal(res.ok, true);
  assert.equal(res.drawnRecords.length, 3); // capped at prize.count=3 even though drawCount=5
  assert.deepEqual(
    res.drawnRecords.map(r => r.ticketNo),
    ["T2", "T4", "T5"]
  );
  // T1 (eligible=false) and T3 (Guest closed mid-batch) never won
  assert.equal(findNextPrizeId(prizes, res.records), "P01");
  // Preferred completed prize falls back to next remaining
  assert.equal(findNextPrizeId(prizes, res.records, "P02"), "P01");
});

test("dynamic FT safeguard adjusts when Large/Grand counts change or after voiding a Large winner", () => {
  const poolQuotas = [
    { pool: "Office FT", group: "OFFICE", role: "FT", winnerQuota: 4, allowedTiers: ["Small", "Medium", "Large", "Grand"] },
    { pool: "Shop PT", group: "SHOP", role: "PT", winnerQuota: 4, allowedTiers: ["Small", "Medium"] }
  ];
  const participants = [
    ...Array.from({ length: 6 }, (_, i) => ({
      ticketNo: `FT-${i + 1}`,
      participantId: `OFT-${i + 1}`,
      name: `正職${i + 1}`,
      department: "營運部",
      group: "OFFICE",
      role: "FT",
      eligible: true
    })),
    ...Array.from({ length: 6 }, (_, i) => ({
      ticketNo: `PT-${i + 1}`,
      participantId: `SPT-${i + 1}`,
      name: `兼職${i + 1}`,
      department: "中環分店",
      group: "SHOP",
      role: "PT",
      eligible: true
    }))
  ];
  const prizes = [
    { prizeId: "P01", label: "第 3 輪", itemName: "大禮A", tier: "Grand", count: 1, drawCount: 1 },
    { prizeId: "P02", label: "第 2 輪", itemName: "大禮B", tier: "Large", count: 1, drawCount: 1 },
    { prizeId: "P03", label: "第 1 輪", itemName: "小禮", tier: "Small", count: 4, drawCount: 4 }
  ];

  // FT quota=4, Large+Grand=2 -> FT S/M cap=2.
  // Draw P03 with random=0 (prefers FT first): FT gets 2, then safeguard closes FT so PT gets 2!
  const draw1 = drawForPrize({
    participants,
    prizes,
    poolQuotas,
    records: [],
    prizeId: "P03",
    random: () => 0
  });
  assert.equal(draw1.ok, true);
  assert.equal(draw1.stats.ft.validSmallMedium, 2);
  assert.equal(draw1.stats.ft.safeguardActive, true);
  assert.deepEqual(
    draw1.drawnRecords.map(r => r.pool),
    ["Office FT", "Office FT", "Shop PT", "Shop PT"]
  );

  // Now draw P02 (Large, count 1) -> FT gets 1 (FT validTotal=3, effectiveRemaining=1, remainingLG=1)
  const draw2 = drawForPrize({
    participants,
    prizes,
    poolQuotas,
    records: draw1.records,
    prizeId: "P02",
    random: () => 0
  });
  assert.equal(draw2.ok, true);
  assert.equal(draw2.drawnRecords[0].pool, "Office FT");
  assert.equal(draw2.stats.ft.remainingLargeGrandSlots, 1);

  // Void that Large winner -> remainingLargeGrandSlots rises back to 2, FT effectiveRemaining rises to 2!
  const voidRes = voidWinnerRecord({
    records: draw2.records,
    recordId: draw2.drawnRecords[0].recordId,
    nowIso: () => "2026-12-03T12:05:00.000Z"
  });
  assert.equal(voidRes.ok, true);

  // Suppose an extra Small prize P04 is present: FT MUST remain blocked from Small because
  // ft.effectiveRemainingTotal (2) === remainingLargeGrandSlots (2)!
  const expandedPrizes = [
    ...prizes,
    { prizeId: "P04", label: "加碼", itemName: "加碼禮", tier: "Small", count: 1, drawCount: 1 }
  ];
  const draw3 = drawForPrize({
    participants,
    prizes: expandedPrizes,
    poolQuotas,
    records: voidRes.records,
    prizeId: "P04",
    random: () => 0
  });
  assert.equal(draw3.ok, true);
  assert.equal(draw3.drawnRecords[0].pool, "Shop PT");

  // Also test dynamic prize count increase before Small draw: if Large increases from 1 to 2
  // (total Large+Grand = 3), FT S/M budget drops dynamically from 2 to 1!
  const largerLgPrizes = [
    { prizeId: "P01", label: "第 3 輪", itemName: "大禮A", tier: "Grand", count: 1, drawCount: 1 },
    { prizeId: "P02", label: "第 2 輪", itemName: "大禮B", tier: "Large", count: 2, drawCount: 2 },
    { prizeId: "P03", label: "第 1 輪", itemName: "小禮", tier: "Small", count: 4, drawCount: 4 }
  ];
  const drawDynamic = drawForPrize({
    participants,
    prizes: largerLgPrizes,
    poolQuotas,
    records: [],
    prizeId: "P03",
    random: () => 0
  });
  assert.equal(drawDynamic.ok, true);
  assert.equal(drawDynamic.stats.ft.validSmallMedium, 1);
  assert.equal(drawDynamic.stats.ft.smallMediumCap, 1);
  assert.deepEqual(
    drawDynamic.drawnRecords.map(r => r.pool),
    ["Office FT", "Shop PT", "Shop PT", "Shop PT"]
  );
});

test("single and batch void & redraw permanently excludes voided tickets, refunds quotas, and fills missing slots", () => {
  const { participants, prizes, poolQuotas } = buildStandard700Dataset();
  const random = createSeededRandom(777);

  // Draw bottom 10-person prize P32
  const firstDraw = drawForPrize({
    participants,
    prizes,
    poolQuotas,
    records: [],
    prizeId: "P32",
    random,
    nowIso: () => "2026-12-03T12:00:00.000Z"
  });
  assert.equal(firstDraw.ok, true);
  assert.equal(firstDraw.drawnRecords.length, 10);

  const p32Before = firstDraw.stats.prizes.find(p => p.prizeId === "P32");
  assert.equal(p32Before.status, "completed");
  assert.equal(p32Before.isRedraw, false);

  // Void 2 absent winners
  const firstAbsent = firstDraw.drawnRecords[0];
  const secondAbsent = firstDraw.drawnRecords[4];

  const void1 = voidWinnerRecord({
    records: firstDraw.records,
    recordId: firstAbsent.recordId,
    nowIso: () => "2026-12-03T12:02:00.000Z"
  });
  assert.equal(void1.ok, true);
  assert.equal(void1.prizeId, "P32");
  assert.equal(void1.voidedRecord.status, "VOIDED");
  assert.equal(void1.voidedRecord.voidedAt, "2026-12-03T12:02:00.000Z");

  // Re-voiding same record fails cleanly
  const dupVoid = voidWinnerRecord({
    records: void1.records,
    recordId: firstAbsent.recordId
  });
  assert.equal(dupVoid.ok, false);

  // Voiding unknown record fails cleanly
  const missingVoid = voidWinnerRecord({
    records: void1.records,
    recordId: "REC-NONEXISTENT"
  });
  assert.equal(missingVoid.ok, false);

  const void2 = voidWinnerRecord({
    records: void1.records,
    recordId: secondAbsent.recordId,
    nowIso: () => "2026-12-03T12:03:00.000Z"
  });
  assert.equal(void2.ok, true);

  const statsAfterVoid = computeQuotaStats({
    participants,
    prizes,
    poolQuotas,
    records: void2.records
  });
  const p32AfterVoid = statsAfterVoid.prizes.find(p => p.prizeId === "P32");
  assert.equal(p32AfterVoid.validWinners, 8);
  assert.equal(p32AfterVoid.voidedCount, 2);
  assert.equal(p32AfterVoid.remaining, 2);
  assert.equal(p32AfterVoid.nextDrawCount, 2);
  assert.equal(p32AfterVoid.isRedraw, true);
  assert.equal(p32AfterVoid.status, "needs_redraw");
  assert.equal(statsAfterVoid.totals.remainingEligible, 700 - 10); // all 10 (8 valid + 2 voided) excluded

  // Check quota refund for voided winner's pool
  const poolBefore = firstDraw.stats.pools.find(p => p.pool === firstAbsent.pool);
  const poolAfter = statsAfterVoid.pools.find(p => p.pool === firstAbsent.pool);
  const expectedDrop = firstAbsent.pool === secondAbsent.pool ? 2 : 1;
  assert.equal(poolAfter.validWinners, poolBefore.validWinners - expectedDrop);
  assert.equal(poolAfter.remainingQuota, poolBefore.remainingQuota + expectedDrop);

  // Redraw P32 -> draws exactly 2 replacements, neither is any prior valid or voided ticket
  assert.equal(findNextPrizeId(prizes, void2.records), "P32");
  const redraw = drawForPrize({
    participants,
    prizes,
    poolQuotas,
    records: void2.records,
    prizeId: "P32",
    random,
    nowIso: () => "2026-12-03T12:04:00.000Z"
  });
  assert.equal(redraw.ok, true);
  assert.equal(redraw.drawnRecords.length, 2);

  const previouslySeen = new Set(firstDraw.drawnRecords.map(r => r.ticketNo));
  for (const replacement of redraw.drawnRecords) {
    assert.equal(previouslySeen.has(replacement.ticketNo), false);
  }

  const p32Final = redraw.stats.prizes.find(p => p.prizeId === "P32");
  assert.equal(p32Final.status, "completed");
  assert.equal(p32Final.validWinners, 10);
  assert.equal(p32Final.voidedCount, 2);
  assert.equal(p32Final.isRedraw, false);
  assert.equal(redraw.records.length, 12); // 10 VALID + 2 VOIDED audit trail preserved
});

test("tiny pool exhaustion edge case (Office PT 4 people, quota 2, 3 voided) caps at 1 with warning and never deadlocks", () => {
  const poolQuotas = [
    { pool: "Office PT", group: "OFFICE", role: "PT", winnerQuota: 2, allowedTiers: ["Small", "Medium"] },
    { pool: "Shop PT", group: "SHOP", role: "PT", winnerQuota: 5, allowedTiers: ["Small", "Medium"] },
    { pool: "Office FT", group: "OFFICE", role: "FT", winnerQuota: 3, allowedTiers: ["Small", "Medium", "Large", "Grand"] }
  ];
  const participants = [
    { ticketNo: "OPT-1", participantId: "OPT-001", name: "兼職一", department: "行政支援組", group: "OFFICE", role: "PT", eligible: true },
    { ticketNo: "OPT-2", participantId: "OPT-002", name: "兼職二", department: "行政支援組", group: "OFFICE", role: "PT", eligible: true },
    { ticketNo: "OPT-3", participantId: "OPT-003", name: "兼職三", department: "行政支援組", group: "OFFICE", role: "PT", eligible: true },
    { ticketNo: "OPT-4", participantId: "OPT-004", name: "兼職四", department: "行政支援組", group: "OFFICE", role: "PT", eligible: true },
    ...Array.from({ length: 8 }, (_, i) => ({
      ticketNo: `SPT-${i + 1}`,
      participantId: `SPT-00${i + 1}`,
      name: `門市兼職${i + 1}`,
      department: "中環分店",
      group: "SHOP",
      role: "PT",
      eligible: true
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      ticketNo: `OFT-${i + 1}`,
      participantId: `OFT-00${i + 1}`,
      name: `正職${i + 1}`,
      department: "營運部",
      group: "OFFICE",
      role: "FT",
      eligible: true
    }))
  ];
  const prizes = [
    { prizeId: "P01", label: "第 2 輪", itemName: "大禮", tier: "Grand", count: 1, drawCount: 1 },
    { prizeId: "P02", label: "第 1 輪", itemName: "小禮", tier: "Small", count: 4, drawCount: 4 }
  ];

  // Simulate 3 of 4 Office PT members having been drawn and voided
  const preVoidedRecords = ["OPT-1", "OPT-2", "OPT-3"].map((ticketNo, idx) => ({
    recordId: `REC-V${idx + 1}`,
    prizeId: "P02",
    label: "第 1 輪",
    itemName: "小禮",
    tier: "Small",
    ticketNo,
    participantId: `OPT-00${idx + 1}`,
    name: `兼職${idx + 1}`,
    department: "行政支援組",
    pool: "Office PT",
    status: "VOIDED",
    drawnAt: "2026-12-03T12:00:00.000Z",
    voidedAt: "2026-12-03T12:01:00.000Z"
  }));

  const statsBefore = computeQuotaStats({
    participants,
    prizes,
    poolQuotas,
    records: preVoidedRecords
  });
  const optStat = statsBefore.pools.find(p => p.pool === "Office PT");
  assert.equal(optStat.remainingQuota, 2);
  assert.equal(optStat.remainingEligible, 1);
  assert.equal(optStat.effectiveRemainingQuota, 1);
  assert.equal(optStat.shortageWarning, true);
  assert.equal(statsBefore.poolWarnings.length, 1);
  assert.equal(statsBefore.poolWarnings[0].pool, "Office PT");

  // Draw P02 (4 slots) with random=0 (picks OPT-4 first, then Office PT drops to effectiveRemaining=0,
  // and Shop PT fills the rest cleanly without deadlocking!)
  const drawRes = drawForPrize({
    participants,
    prizes,
    poolQuotas,
    records: preVoidedRecords,
    prizeId: "P02",
    random: () => 0
  });
  assert.equal(drawRes.ok, true);
  assert.equal(drawRes.drawnRecords.length, 4);
  assert.equal(
    drawRes.drawnRecords.filter(r => r.pool === "Office PT").length,
    1
  );
  assert.equal(drawRes.drawnRecords[0].ticketNo, "OPT-4");
  assert.equal(drawRes.poolWarnings.length, 1);
  assert.equal(drawRes.poolWarnings[0].pool, "Office PT");
  assert.equal(drawRes.poolWarnings[0].remainingEligible, 0);
  assert.equal(drawRes.poolWarnings[0].remainingQuota, 1);
});

test("validateDataset catches all health check failures and enforces mid-event prize protections", () => {
  const base = buildStandard700Dataset();

  // 1. Duplicate ticket_no
  const dupTickets = {
    ...base,
    participants: [...base.participants, { ...base.participants[0] }]
  };
  const dupRes = validateDataset(dupTickets);
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.checks.find(c => c.key === "unique_ticket_no").status, "ERROR");

  // 2. Unmapped pool
  const unmapped = {
    ...base,
    participants: [
      ...base.participants,
      {
        ticketNo: "TKT-9999",
        participantId: "EXT-001",
        name: "外部人員",
        department: "外部",
        group: "EXTERNAL",
        role: "Contractor",
        eligible: true
      }
    ]
  };
  const unmappedRes = validateDataset(unmapped);
  assert.equal(unmappedRes.ok, false);
  assert.equal(unmappedRes.checks.find(c => c.key === "all_participants_mapped").status, "ERROR");

  // 3. Eligible < winner_quota for a pool (mark 3 of 4 Office PT ineligible -> only 1 eligible < quota 2)
  const shortageParticipants = base.participants.map(p =>
    p.group === "OFFICE" && p.role === "PT" && p.participantId !== "OPT-001"
      ? { ...p, eligible: false }
      : p
  );
  const shortageRes = validateDataset({ ...base, participants: shortageParticipants });
  assert.equal(shortageRes.ok, false);
  assert.equal(shortageRes.checks.find(c => c.key === "pool_capacity:Office PT").status, "ERROR");

  // 4. FT quota < Large + Grand slots
  const tooManyLarge = {
    ...base,
    prizes: [
      { prizeId: "P01", label: "第 1 輪", itemName: "超大獎", tier: "Grand", count: 170, drawCount: 10 }
    ]
  };
  const ftFailRes = validateDataset(tooManyLarge);
  assert.equal(ftFailRes.ok, false);
  assert.equal(ftFailRes.checks.find(c => c.key === "ft_quota_vs_large_grand").status, "ERROR");

  // 5. Total winner_quota < total prize slots
  const lowQuota = {
    ...base,
    poolQuotas: base.poolQuotas.map(q => ({ ...q, winnerQuota: 1 }))
  };
  const lowQuotaRes = validateDataset(lowQuota);
  assert.equal(lowQuotaRes.ok, false);
  assert.equal(lowQuotaRes.checks.find(c => c.key === "total_quota_vs_prizes").status, "ERROR");

  // 6. Mid-event prize protections with existingRecords
  const existingRecords = [
    {
      recordId: "REC-0001-P32",
      prizeId: "P32",
      label: "第 1 輪",
      itemName: "精選禮品14",
      tier: "Small",
      ticketNo: "TKT-0001",
      participantId: "FFT-001",
      name: "參加者1",
      department: "廠房生產部",
      pool: "Factory FT",
      status: "VALID",
      drawnAt: "2026-12-03T12:00:00.000Z",
      voidedAt: null
    },
    {
      recordId: "REC-0002-P32",
      prizeId: "P32",
      label: "第 1 輪",
      itemName: "精選禮品14",
      tier: "Small",
      ticketNo: "TKT-0002",
      participantId: "FFT-002",
      name: "參加者2",
      department: "廠房生產部",
      pool: "Factory FT",
      status: "VALID",
      drawnAt: "2026-12-03T12:00:00.000Z",
      voidedAt: null
    }
  ];

  // Safe edit on undrawn prize P31 -> OK
  const safeEditPrizes = base.prizes.map(p =>
    p.prizeId === "P31" ? { ...p, itemName: "更新後禮品名稱", label: "第 2 輪特別版" } : p
  );
  const safeEditRes = validateDataset({ ...base, prizes: safeEditPrizes, existingRecords });
  assert.equal(safeEditRes.ok, true);

  // Deleting drawn prize P32 -> ERROR
  const deletedDrawnPrizes = base.prizes.filter(p => p.prizeId !== "P32");
  const deleteRes = validateDataset({ ...base, prizes: deletedDrawnPrizes, existingRecords });
  assert.equal(deleteRes.ok, false);
  assert.equal(deleteRes.checks.find(c => c.key === "existing_records_compatibility").status, "ERROR");

  // Changing tier of drawn prize P32 -> ERROR
  const tierChangedPrizes = base.prizes.map(p =>
    p.prizeId === "P32" ? { ...p, tier: "Medium" } : p
  );
  const tierRes = validateDataset({ ...base, prizes: tierChangedPrizes, existingRecords });
  assert.equal(tierRes.ok, false);
  assert.equal(tierRes.checks.find(c => c.key === "existing_records_compatibility").status, "ERROR");

  // Shrinking count of P32 below validCount (2) -> ERROR
  const shrunkPrizes = base.prizes.map(p =>
    p.prizeId === "P32" ? { ...p, count: 1 } : p
  );
  const shrunkRes = validateDataset({ ...base, prizes: shrunkPrizes, existingRecords });
  assert.equal(shrunkRes.ok, false);
  assert.equal(shrunkRes.checks.find(c => c.key === "existing_records_compatibility").status, "ERROR");
});

test("selectAdjacentPrizeId cycles through undrawn prizes in bottom-to-top draw order with wrap-around", () => {
  const prizes = [
    { prizeId: "P01", label: "第 4 輪", itemName: "A", tier: "Grand", count: 1, drawCount: 1 },
    { prizeId: "P02", label: "第 3 輪", itemName: "B", tier: "Large", count: 1, drawCount: 1 },
    { prizeId: "P03", label: "第 2 輪", itemName: "C", tier: "Medium", count: 1, drawCount: 1 },
    { prizeId: "P04", label: "第 1 輪", itemName: "D", tier: "Small", count: 1, drawCount: 1 }
  ];

  // Mark P03 completed -> undrawn draw order is [P04, P02, P01]
  const records = [
    {
      recordId: "REC-1",
      prizeId: "P03",
      tier: "Medium",
      ticketNo: "T1",
      pool: "Office FT",
      status: "VALID"
    }
  ];

  assert.equal(selectAdjacentPrizeId(prizes, records, "P04", 1), "P02");
  assert.equal(selectAdjacentPrizeId(prizes, records, "P02", 1), "P01");
  assert.equal(selectAdjacentPrizeId(prizes, records, "P01", 1), "P04"); // wrap forward
  assert.equal(selectAdjacentPrizeId(prizes, records, "P04", -1), "P01"); // wrap backward
  assert.equal(selectAdjacentPrizeId(prizes, records, "P01", -1), "P02");
  assert.equal(selectAdjacentPrizeId(prizes, records, "P03", 1), "P04"); // current completed -> first undrawn
  assert.equal(selectAdjacentPrizeId(prizes, records, "P03", -1), "P01"); // current completed -> last undrawn

  // All prizes completed -> null
  const allDone = prizes.map((p, idx) => ({
    recordId: `REC-${idx}`,
    prizeId: p.prizeId,
    tier: p.tier,
    ticketNo: `T-${idx}`,
    pool: "Office FT",
    status: "VALID"
  }));
  assert.equal(selectAdjacentPrizeId(prizes, allDone, "P04", 1), null);
});

test("expandPrizeSubItems and validateDataset enforce prize_sub_items consistency", () => {
  assert.deepEqual(expandPrizeSubItems({ count: 3, subItems: [] }), ["", "", ""]);
  assert.deepEqual(expandPrizeSubItems({ count: 2 }), ["", ""]);
  assert.deepEqual(
    expandPrizeSubItems({
      count: 3,
      subItems: [{ name: "任天堂 Switch 2", quantity: 3 }]
    }),
    ["任天堂 Switch 2", "任天堂 Switch 2", "任天堂 Switch 2"]
  );
  assert.deepEqual(
    expandPrizeSubItems({
      count: 4,
      subItems: [
        { name: "惠康現金券 $100", quantity: 2 },
        { name: "百佳現金券 $100", quantity: 2 }
      ]
    }),
    ["惠康現金券 $100", "惠康現金券 $100", "百佳現金券 $100", "百佳現金券 $100"]
  );

  const base = buildStandard700Dataset();
  const mismatchedPrizes = base.prizes.map(p =>
    p.prizeId === "P32"
      ? {
          ...p,
          itemName: "超市現金券",
          subItemsRaw: "惠康現金券 $100:4|百佳現金券 $100:5",
          subItems: [
            { name: "惠康現金券 $100", quantity: 4 },
            { name: "百佳現金券 $100", quantity: 5 }
          ]
        }
      : p
  );
  const mismatchRes = validateDataset({ ...base, prizes: mismatchedPrizes });
  assert.equal(mismatchRes.ok, false);
  const subCheck = mismatchRes.checks.find(c => c.key === "prize_sub_items");
  assert.equal(subCheck.status, "ERROR");
  assert.match(subCheck.detail, /P32/);
});

test("ordered A/B sub_items assignment and slot-preserving Void & Redraw restore exact subItem", () => {
  const poolQuotas = [
    { pool: "Office FT", group: "OFFICE", role: "FT", winnerQuota: 20, allowedTiers: ["Small", "Medium", "Large", "Grand"] }
  ];
  const participants = Array.from({ length: 30 }, (_, idx) => ({
    ticketNo: `T-${String(idx + 1).padStart(3, "0")}`,
    participantId: `OFT-${String(idx + 1).padStart(3, "0")}`,
    name: `參加者${idx + 1}`,
    department: "營運部",
    group: "OFFICE",
    role: "FT",
    eligible: true
  }));

  const prizes = [
    {
      prizeId: "P01",
      label: "第 3 輪",
      itemName: "iPhone 16 Pro Max 512GB",
      subItemsRaw: "",
      subItems: [],
      tier: "Grand",
      count: 1,
      drawCount: 1
    },
    {
      prizeId: "P02",
      label: "第 2 輪",
      itemName: "旅遊享受類",
      subItemsRaw:
        "Klook 旅遊禮券 $500:1|迪士尼門票 2 張:1|KKday 餐飲 $500:1|Trip.com $500:1|永安旅遊禮券 $500:1",
      subItems: [
        { name: "Klook 旅遊禮券 $500", quantity: 1 },
        { name: "迪士尼門票 2 張", quantity: 1 },
        { name: "KKday 餐飲 $500", quantity: 1 },
        { name: "Trip.com $500", quantity: 1 },
        { name: "永安旅遊禮券 $500", quantity: 1 }
      ],
      tier: "Small",
      count: 5,
      drawCount: 5
    },
    {
      prizeId: "P03",
      label: "第 1 輪",
      itemName: "超市現金券",
      subItemsRaw: "惠康現金券 $100:5|百佳現金券 $100:5",
      subItems: [
        { name: "惠康現金券 $100", quantity: 5 },
        { name: "百佳現金券 $100", quantity: 5 }
      ],
      tier: "Small",
      count: 10,
      drawCount: 10
    }
  ];

  // computeQuotaStats exposes subItems, subItemsRaw, hasSubItems
  const stats0 = computeQuotaStats({ participants, prizes, poolQuotas, records: [] });
  assert.equal(stats0.prizes.find(p => p.prizeId === "P01").hasSubItems, false);
  assert.equal(stats0.prizes.find(p => p.prizeId === "P02").hasSubItems, true);
  assert.equal(stats0.prizes.find(p => p.prizeId === "P03").subItemsRaw, "惠康現金券 $100:5|百佳現金券 $100:5");

  // 1. Ordered 10-winner draw: first 5 Wellcome, next 5 ParknShop
  const draw10 = drawForPrize({
    participants,
    prizes,
    poolQuotas,
    records: [],
    prizeId: "P03",
    random: createSeededRandom(101)
  });
  assert.equal(draw10.ok, true);
  assert.deepEqual(
    draw10.drawnRecords.map(r => r.slotIndex),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
  );
  assert.deepEqual(
    draw10.drawnRecords.slice(0, 5).map(r => r.subItem),
    Array(5).fill("惠康現金券 $100")
  );
  assert.deepEqual(
    draw10.drawnRecords.slice(5, 10).map(r => r.subItem),
    Array(5).fill("百佳現金券 $100")
  );

  // 2. 5-winner 旅遊享受類 draw -> exact ordered subItems
  const draw5 = drawForPrize({
    participants,
    prizes,
    poolQuotas,
    records: draw10.records,
    prizeId: "P02",
    random: createSeededRandom(202)
  });
  assert.equal(draw5.ok, true);
  assert.deepEqual(
    draw5.drawnRecords.map(r => ({ slotIndex: r.slotIndex, subItem: r.subItem })),
    [
      { slotIndex: 0, subItem: "Klook 旅遊禮券 $500" },
      { slotIndex: 1, subItem: "迪士尼門票 2 張" },
      { slotIndex: 2, subItem: "KKday 餐飲 $500" },
      { slotIndex: 3, subItem: "Trip.com $500" },
      { slotIndex: 4, subItem: "永安旅遊禮券 $500" }
    ]
  );

  // 3. Void Winner #2 (slotIndex=1, "迪士尼門票 2 張") -> redraw MUST restore exact slotIndex=1 and "迪士尼門票 2 張"
  const disneyRecord = draw5.drawnRecords[1];
  const voidDisney = voidWinnerRecord({
    records: draw5.records,
    recordId: disneyRecord.recordId
  });
  assert.equal(voidDisney.ok, true);
  assert.equal(voidDisney.voidedRecord.slotIndex, 1);
  assert.equal(voidDisney.voidedRecord.subItem, "迪士尼門票 2 張");

  // Mid-event protection: changing subItems on drawn P02 (even on the voided slot!) MUST be blocked
  const alteredP02Prizes = prizes.map(p =>
    p.prizeId === "P02"
      ? {
          ...p,
          subItems: p.subItems.map((item, idx) =>
            idx === 1 ? { name: "海洋公園門票 2 張", quantity: 1 } : item
          )
        }
      : p
  );
  const alteredValidation = validateDataset({
    participants,
    prizes: alteredP02Prizes,
    poolQuotas,
    existingRecords: voidDisney.records
  });
  assert.equal(alteredValidation.ok, false);
  assert.equal(
    alteredValidation.checks.find(c => c.key === "existing_records_compatibility").status,
    "ERROR"
  );

  const redrawDisney = drawForPrize({
    participants,
    prizes,
    poolQuotas,
    records: voidDisney.records,
    prizeId: "P02",
    random: createSeededRandom(303)
  });
  assert.equal(redrawDisney.ok, true);
  assert.equal(redrawDisney.drawnRecords.length, 1);
  assert.equal(redrawDisney.drawnRecords[0].slotIndex, 1);
  assert.equal(redrawDisney.drawnRecords[0].subItem, "迪士尼門票 2 張");
  assert.notEqual(redrawDisney.drawnRecords[0].ticketNo, disneyRecord.ticketNo);

  // 4. Void TWO slots (slot 1 and slot 4) -> redraw restores both in ascending slot order [1, 4]
  const voidSecond = voidWinnerRecord({
    records: redrawDisney.records,
    recordId: redrawDisney.drawnRecords[0].recordId
  });
  const voidFifth = voidWinnerRecord({
    records: voidSecond.records,
    recordId: draw5.drawnRecords[4].recordId
  });
  const redrawPair = drawForPrize({
    participants,
    prizes,
    poolQuotas,
    records: voidFifth.records,
    prizeId: "P02",
    random: createSeededRandom(404)
  });
  assert.equal(redrawPair.ok, true);
  assert.deepEqual(
    redrawPair.drawnRecords.map(r => ({ slotIndex: r.slotIndex, subItem: r.subItem })),
    [
      { slotIndex: 1, subItem: "迪士尼門票 2 張" },
      { slotIndex: 4, subItem: "永安旅遊禮券 $500" }
    ]
  );

  // 5. Empty sub_items prize assigns subItem="" cleanly
  const drawGrand = drawForPrize({
    participants,
    prizes,
    poolQuotas,
    records: redrawPair.records,
    prizeId: "P01",
    random: createSeededRandom(505)
  });
  assert.equal(drawGrand.ok, true);
  assert.equal(drawGrand.drawnRecords[0].slotIndex, 0);
  assert.equal(drawGrand.drawnRecords[0].subItem, "");
});

function batchDataset() {
  const { participants, poolQuotas, prizes } = mixedFtDataset(3, 12);
  poolQuotas[0].winnerQuota = 6;
  return {
    participants: participants.slice(0, 12),
    poolQuotas: poolQuotas.slice(0, 1),
    prizes: [{ ...prizes[0], count: 6, drawCount: 2 }]
  };
}

test("partial batches clear redraw only after every voided slot is occupied again", () => {
  const data = batchDataset();
  let records = [];
  function check(expected) {
    const prize = computeQuotaStats({ ...data, records }).prizes[0];
    assert.equal(prize.isRedraw, expected);
    assert.equal(prize.status, expected ? "needs_redraw" : "in_progress");
  }
  function draw(...slots) {
    const result = drawForPrize({ ...data, records, prizeId: "0", random: () => 0 });
    assert.ok(result.ok, result.error);
    assert.deepEqual(result.drawnRecords.map(r => r.slotIndex), slots);
    records = result.records;
  }
  function cancel(slot) {
    const { recordId } = records.find(r => r.slotIndex === slot && r.status === "VALID");
    records = voidWinnerRecord({ records, recordId }).records;
    check(true);
  }
  draw(0, 1);
  check(false);
  cancel(0);
  draw(0, 2);
  check(false);
  data.prizes[0].count = 8;
  check(false);
  data.prizes[0].count = 6;
  data.prizes[0].drawCount = 1;
  cancel(0);
  cancel(2);
  draw(0);
  check(true);
  draw(2);
  check(false);
  cancel(0);
});

test("legacy voids require distinct later winners outside explicit and inferred refills", () => {
  const prizes = [{ prizeId: "p", count: 1e9, drawCount: 1 }];
  const redraw = (...records) => computeQuotaStats({ prizes, records }).prizes[0].isRedraw;
  const cancel = (voidedAt, slotIndex) => ({ prizeId: "p", status: "VOIDED", voidedAt, slotIndex });
  const win = (drawnAt, slotIndex) => ({ prizeId: "p", status: "VALID", drawnAt, slotIndex });
  const a = "1960-01-01", b = "2026-01-02", c = "2026-01-03";
  assert.equal(redraw(cancel(a), win(b)), false);
  assert.equal(redraw(cancel(b), win(b), win(a)), true);
  assert.equal(redraw(cancel(), win(c)), true);
  assert.equal(redraw(cancel("bad"), win(c)), true);
  assert.equal(redraw(cancel(b), cancel(a), win(c)), true);
  assert.equal(redraw(cancel(b), cancel(a), win(c), win(b)), false);
  assert.equal(redraw(cancel(a, 0), cancel(b), win(c, 0)), true);
  assert.equal(redraw(cancel(a, 1), cancel(b), win(a, 0), win(c)), true);
  assert.equal(redraw(cancel(a, 1), cancel(b), win(a, 0), win(c), win(c, 2)), false);
});

test("expansion bounds counts and quantities before allocation or iteration", () => {
  assert.equal(MAX_PRIZE_COUNT, 10000);
  assert.equal(expandPrizeSubItems({ count: MAX_PRIZE_COUNT }).length, 10000);
  for (const count of [10001, 1e9]) assert.throws(() => expandPrizeSubItems({ count }), RangeError);
  assert.deepEqual(expandPrizeSubItems({ count: 5, subItems: [{ name: "Voucher", quantity: 1e9 }] }),
    Array(5).fill("Voucher"));
});

test("oversized prizes fail validation and drawing even with existing winners", () => {
  const data = batchDataset();
  const { records } = drawForPrize({ ...data, prizeId: "0", random: () => 0 });
  assert.equal(records.length, 2);
  for (const patch of [
    { count: 1e9 }, { drawCount: 10001 },
    { subItems: [{ name: "A", quantity: 1e9 }] },
    { subItems: [{ name: "A", quantity: 10000 }, { name: "B", quantity: 1 }] }
  ]) {
    const prizes = [{ ...data.prizes[0], ...patch }];
    for (const existingRecords of [[], records]) {
      const result = validateDataset({ ...data, prizes, existingRecords });
      assert.equal(result.ok, false);
      const failed = key => result.checks.some(c => c.key === key && c.status === "ERROR");
      assert.ok(failed(patch.subItems ? "prize_sub_items" : "valid_prizes"));
      if (patch.count && existingRecords.length) assert.ok(failed("existing_records_compatibility"));
      assert.equal(drawForPrize({ ...data, prizes, records: existingRecords, prizeId: "0" }).ok, false);
    }
  }
});

function sequenceDataset(officeQuota, mixed, guestCount = 4) {
  const { poolQuotas, prizes } = mixedFtDataset();
  poolQuotas[0].winnerQuota = officeQuota;
  poolQuotas[1].winnerQuota = Number(mixed);
  if (!mixed) poolQuotas.splice(1, 1);
  poolQuotas.push({ pool: "Guest", group: "GUEST", role: "Guest", winnerQuota: 1, allowedTiers: ["Small", "Medium"] });
  const participants = poolQuotas.flatMap(({ group, role, winnerQuota }, index) =>
    Array.from({ length: role === "Guest" ? guestCount : winnerQuota + 3 }, (_, i) => ({
      group, role, eligible: i !== 0, participantId: `P${index}-${i}`, ticketNo: `T${index}-${i}`,
      name: `Person ${index}-${i}`, department: group
    }))
  );
  const count = officeQuota + Number(mixed) - 1;
  prizes.splice(2, 2);
  Object.assign(prizes[0], {
    count, drawCount: 1,
    subItems: Array.from({ length: count }, (_, i) => ({ name: `Gift ${i}`, quantity: 1 }))
  });
  return { poolQuotas, participants, prizes };
}

test("each ticket gets one equal interval across open pools with unequal quotas", () => {
  const data = sequenceDataset(4, true, 32);
  const candidates = data.participants.filter(p => p.eligible);
  for (const [i, person] of candidates.entries()) {
    const random = () => (i + 0.5) / candidates.length;
    const result = drawForPrize({ ...data, prizeId: "0", random });
    assert.ok(result.ok, result.error);
    assert.equal(result.drawnRecords[0].ticketNo, person.ticketNo);
  }
});

test("500 seeded draw and void sequences preserve reservations, history, slots and quotas", () => {
  const nowIso = () => "2026-02-01T00:00:00Z";
  const voidedTiers = new Set();
  let guardedTraineeWins = 0;
  for (let seed = 1; seed <= 500; seed++) {
    const random = createSeededRandom(seed);
    const index = n => Math.floor(random() * n);
    const data = sequenceDataset(3 + index(2), seed % 2 === 0);
    const order = data.prizes.slice();
    data.prizes[0].drawCount = 1 + index(data.prizes[0].count - 1);
    if (seed % 3 === 1) order.reverse();
    if (seed % 3 === 2) {
      for (let i = order.length - 1; i > 0; i--) {
        const j = index(i + 1);
        [order[i], order[j]] = [order[j], order[i]];
      }
    }
    const tickets = new Set(), people = new Set(), cancelled = new Set();
    const holes = new Set();
    let records = [];
    let stats = computeQuotaStats(data);
    function check(next, target) {
      assert.ok(stats.ft.validSmallMedium <= stats.ft.smallMediumCap);
      for (const prize of stats.prizes) {
        const missing = [...holes].some(key => key.startsWith(prize.prizeId + "/"));
        assert.equal(prize.isRedraw, missing, `seed ${seed}, prize ${prize.prizeId}`);
      }
      for (let i = 0; i < next.length; i++) {
        const rec = next[i];
        if (i < records.length && records[i] !== target) assert.equal(rec, records[i]);
        if (cancelled.has(rec.recordId)) {
          assert.equal(rec.status, "VOIDED");
          assert.ok(rec.voidedAt);
        } else assert.equal(rec.status, "VALID");
        Object.freeze(rec);
      }
      records = next;
    }
    function draw(prize) {
      // Trainees are first in candidate order once the Office FT reserve closes.
      const traineeOpen = stats.pools.some(p => p.pool === "Trainee FT" && p.effectiveRemainingQuota > 0);
      if (stats.ft.safeguardActive && SMALL_MEDIUM_TIERS.has(prize.tier) && traineeOpen) {
        const probe = drawForPrize({ ...data, records, prizeId: prize.prizeId, random: () => 0, nowIso });
        assert.equal(probe.drawnRecords[0]?.pool, "Trainee FT");
      }
      const result = drawForPrize({ ...data, records, prizeId: prize.prizeId, random, nowIso });
      assert.ok(result.ok, `seed ${seed}: ${result.error}`);
      const open = Array.from({ length: prize.count }, (_, i) => i).filter(i =>
        !records.some(r => r.status === "VALID" && r.prizeId === prize.prizeId && r.slotIndex === i));
      assert.equal(result.drawnRecords.length, Math.min(open.length, prize.drawCount));
      assert.equal(result.records.length, records.length + result.drawnRecords.length);
      for (const [i, rec] of result.drawnRecords.entries()) {
        assert.equal(result.records[records.length + i], rec);
        assert.equal(rec.prizeId, prize.prizeId);
        assert.equal(rec.tier, prize.tier);
        assert.equal(rec.slotIndex, open[i]);
        assert.equal(rec.subItem, prize.subItems?.[open[i]].name ?? "");
        holes.delete(rec.prizeId + "/" + rec.slotIndex);
        assert.ok(!tickets.has(rec.ticketNo) && !people.has(rec.participantId));
        tickets.add(rec.ticketNo);
        people.add(rec.participantId);
        const person = data.participants.find(p => p.ticketNo === rec.ticketNo);
        assert.equal(person.eligible, true);
        assert.equal(person.participantId, rec.participantId);
        const pool = data.poolQuotas.find(p => p.group === person.group && p.role === person.role);
        assert.equal(rec.pool, pool.pool);
        assert.ok(pool.allowedTiers.includes(rec.tier));
        if (LARGE_GRAND_TIERS.has(rec.tier)) assert.equal(person.role, "FT");
        else if (stats.ft.safeguardActive) {
          assert.ok(!pool.allowedTiers.some(t => LARGE_GRAND_TIERS.has(t)));
          if (pool.pool === "Trainee FT") guardedTraineeWins++;
        }
      }
      stats = result.stats;
      check(result.records);
    }
    const cancelAt = new Set([index(order.length), index(order.length)]);
    for (const [i, prize] of order.entries()) {
      draw(prize);
      if (cancelAt.has(i)) {
        const valid = records.filter(r => r.status === "VALID");
        const target = valid[index(valid.length)];
        const result = voidWinnerRecord({ records, recordId: target.recordId, nowIso });
        assert.ok(result.ok);
        assert.equal(result.records.length, records.length);
        assert.deepEqual(result.records[records.indexOf(target)], { ...target, status: "VOIDED", voidedAt: nowIso() });
        cancelled.add(target.recordId);
        voidedTiers.add(target.tier);
        holes.add(target.prizeId + "/" + target.slotIndex);
        stats = computeQuotaStats({ ...data, records: result.records });
        check(result.records, target);
      }
    }
    for (const prize of order) {
      while (stats.prizes.find(p => p.prizeId === prize.prizeId).remaining) draw(prize);
    }
    assert.equal(holes.size, 0);
    assert.equal(stats.totals.totalRemainingPrizeSlots, 0);
    assert.equal(stats.totals.totalValidWinners, stats.totals.totalPrizeSlots);
    for (const pool of stats.pools) assert.equal(pool.validWinners, pool.winnerQuota);
  }
  assert.deepEqual(voidedTiers, new Set(TIERS));
  assert.ok(guardedTraineeWins > 0);
});
