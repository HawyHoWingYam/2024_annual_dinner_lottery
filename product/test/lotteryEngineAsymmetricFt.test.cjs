const test = require("node:test");
const assert = require("node:assert/strict");
const {
  validateDataset, computeQuotaStats, drawForPrize, voidWinnerRecord
} = require("../src/lottery/lotteryEngine.cjs");

const tiers = { S: "Small", M: "Medium", L: "Large", G: "Grand" };
const zero = () => 0;
const nowIso = () => "2026-01-01T00:00:00.000Z";

// Each letter in slots represents one prize slot. Pool order fixes ticket order.
function dataset(spec, slots, spare = 0) {
  const poolQuotas = spec.map(([pool, letters, winnerQuota]) => ({
    pool, group: pool, role: pool.split("_")[0], winnerQuota,
    allowedTiers: [...letters].map(letter => tiers[letter])
  }));
  const participants = poolQuotas.flatMap(({ group, role, winnerQuota }) =>
    Array.from({ length: winnerQuota + spare }, (_, i) => ({
      group, role, eligible: true, ticketNo: group + i, participantId: group + i,
      name: group + i, department: group
    })));
  const prizes = [...new Set(slots)].map(prizeId => ({
    prizeId, tier: tiers[prizeId], label: prizeId, itemName: prizeId,
    count: [...slots].filter(id => id === prizeId).length, drawCount: 1
  }));
  return { poolQuotas, participants, prizes, records: [] };
}

function draw(data, prizeId, random = zero) {
  const result = drawForPrize({
    ...data, prizeId, random, nowIso, idFactory: ({ sequence }) => "record-" + sequence
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.drawnRecords.length, 1);
  data.records = result.records;
  const [winner] = result.drawnRecords;
  if ("LG".includes(prizeId)) assert.match(winner.pool, /^FT_/);
  return winner;
}

function voidAt(data, record) {
  const result = voidWinnerRecord({ records: data.records, recordId: record.recordId, nowIso });
  assert.equal(result.ok, true);
  data.records = result.records;
}

function complete(data) {
  const stats = computeQuotaStats(data);
  for (const prize of stats.prizes) assert.equal(prize.remaining, 0);
  for (const pool of stats.pools) assert.equal(pool.validWinners, pool.winnerQuota);
  assert.equal(new Set(data.records.map(r => r.ticketNo)).size, data.records.length);
}

function* orders(slots) {
  if (!slots) yield "";
  for (const id of new Set(slots)) {
    for (const rest of orders(slots.replace(id, ""))) yield id + rest;
  }
}

function seeded(seed) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function checkOrders(spec, slots) {
  for (const order of orders(slots)) {
    for (const random of [zero, seeded(123), seeded(987654), () => 0.99999]) {
      const data = dataset(spec, slots);
      for (const id of order) draw(data, id, random);
      complete(data);
    }
  }
}

const asymmetric = [["FT_G", "SG", 1], ["FT_L", "SL", 2]];
const handoff = [asymmetric[0], ["FT_B", "SMLG", 1], asymmetric[1]];
const cascade = [["PT_SM", "SM", 1], ["FT_SG", "SG", 1], ["PT_M", "M", 1]];

test("#253 S11: Small preserves the sole Grand ticket in all six orders", () => {
  const data = dataset(asymmetric, "SLG");
  const validation = validateDataset(data);
  assert.equal(validation.ok, true);
  assert.equal(validation.summary.ftSmallMediumCap, 1);
  assert.equal(draw(data, "S").pool, "FT_L");
  assert.equal(computeQuotaStats(data).ft.safeguardActive, true);
  checkOrders(asymmetric, "SLG");
});

test("a two-slot Small draw hands Grand reservation to the shared pool between slots", () => {
  const data = dataset(handoff, "SSLG");
  data.prizes[0].drawCount = 2;
  const result = drawForPrize({ ...data, prizeId: "S", random: zero, nowIso,
    idFactory: ({ sequence }) => "record-" + sequence });
  assert.deepEqual(result.drawnRecords.map(r => r.pool), ["FT_G", "FT_L"]);
  data.records = result.records;
  assert.equal(draw(data, "L").pool, "FT_L");
  assert.equal(draw(data, "G").pool, "FT_B");
  complete(data);
  checkOrders(handoff, "SSLG");
});

for (const [first, other] of ["LG", "GL"]) {
  test(tiers[first] + " leaves the shared ticket for " + tiers[other], () => {
    const data = dataset([["FT_BOTH", "LG", 1], ["FT_" + first, first, 1]], "LG");
    assert.equal(draw(data, first).pool, "FT_" + first);
    assert.equal(draw(data, other).pool, "FT_BOTH");
    complete(data);
  });

  test("void restores the " + tiers[first] + " reservation before redraw", () => {
    const spec = [["FT_A", "S" + first, 1], ["FT_B", "S" + other, 2]];
    const data = dataset(spec, "SLG", 1);
    voidAt(data, draw(data, first));
    assert.equal(draw(data, "S").pool, "FT_B");
    assert.equal(draw(data, first).pool, "FT_A");
    draw(data, other);
    complete(data);
  });

  test("shortage blocks Small but allows a shared " + tiers[first] + " winner", () => {
    const data = dataset([["FT_A", first, 1], ["FT_B", "SLG", 1], ["PT_C", "S", 1]], "SLG");
    voidAt(data, draw(data, first));
    assert.equal(computeQuotaStats(data).poolWarnings.length, 1);
    assert.equal(draw(data, "S").pool, "PT_C");
    assert.equal(draw(data, first).pool, "FT_B");
    assert.equal(drawForPrize({ ...data, prizeId: other, random: assert.fail }).ok, false);
  });
}

test("surplus Grand-only capacity cannot fund Small when Large is tight", () => {
  const data = dataset([["FT_L", "SL", 1], ["FT_G", "G", 2], ["FT_SM", "SM", 1]], "SLG");
  assert.equal(validateDataset(data).summary.ftSmallMediumCap, 1);
  const { ft } = computeQuotaStats(data);
  assert.equal(ft.smallMediumCap, 1);
  assert.equal(ft.smallMediumRemaining, 0);
  assert.equal(ft.safeguardActive, true);
  assert.equal(draw(data, "S").pool, "FT_SM");
});

test("after a void exhausts Medium tickets, the last shared PT ticket remains drawable", () => {
  const data = dataset([["PT_M", "M", 1], ["PT_SM", "SM", 1]], "SM");
  voidAt(data, draw(data, "M"));
  assert.equal(draw(data, "S").pool, "PT_SM");
});

test("Medium preserves joint Small + Grand coverage in all six orders", () => {
  assert.equal(draw(dataset(cascade, "SMG"), "M").pool, "PT_M");
  checkOrders(cascade, "SMG");
});

for (const [spec, slots, message] of [
  [[["FT_G", "G", 2], ["FT_L", "SL", 2]], "SLLG", "Small + Large 聯合可參與配額 (2) < 總名額 (3)"],
  [[["FT_A", "SG", 2], ["FT_B", "SL", 2], ["PT_C", "M", 2]], "SLLGG",
    "Small + Large + Grand 聯合可參與配額 (4) < 總名額 (5)"],
  [[["FT_BOTH", "LG", 1]], "LG", "Large + Grand 聯合可參與配額 (1) < 總名額 (2)"]
]) {
  test("reject before sampling: " + message, () => {
    const data = dataset(spec, slots);
    const validation = validateDataset(data);
    assert.equal(validation.ok, false);
    const coverage = validation.checks.find(c => c.key === "tier_pool_coverage");
    assert.equal(coverage.status, "ERROR");
    assert.equal(coverage.detail, message);
    assert.equal(validation.summary.ftSmallMediumCap, 0);
    assert.equal(drawForPrize({ ...data, prizeId: slots[0], random: assert.fail }).ok, false);
  });
}

test("uniform ticket intervals span unequal open pools and skip reserved tickets", () => {
  const spec = [...asymmetric, ["PT_S", "S", 1]];
  for (let i = 0; i < 3; i++) {
    for (const offset of [0, 0.5, 0.999999]) {
      const data = dataset(spec, "SSLG");
      assert.equal(draw(data, "S", () => (i + offset) / 3).ticketNo, data.participants[i + 1].ticketNo);
    }
  }
});

test("256 seeded runs with three voids each finish every slot at exact quotas", () => {
  const topologies = [
    [handoff, "SSLG"],
    [cascade, "SMG"],
    [[...asymmetric, ["FT_SM", "SM", 2], ["PT_M", "M", 1], ["PT_S", "S", 1]], "SSSMMLG"],
    [[...handoff, ["FT_LARGE", "L", 1], ["FT_GRAND", "G", 1], ["FT_BOTH", "LG", 1],
      ["PT_SM", "SM", 2], ["PT_M", "M", 1]], "SSSMMLLLGG"]
  ];
  for (const [spec, slots] of topologies) {
    for (let seed = 1; seed <= 64; seed++) {
      const random = seeded(seed * 7919);
      const data = dataset(spec, slots, 3);
      const pending = [...slots];
      let voids = 0;
      while (pending.length) {
        const [id] = pending.splice(Math.floor(random() * pending.length), 1);
        draw(data, id, random);
        if (voids < 3 && (!pending.length || random() < 0.4)) {
          const valid = data.records.filter(r => r.status === "VALID");
          const victim = valid[Math.floor(random() * valid.length)];
          voidAt(data, victim);
          pending.push(victim.prizeId);
          voids++;
        }
      }
      assert.equal(voids, 3);
      complete(data);
    }
  }
});
