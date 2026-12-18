'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { drawForPrize, computeQuotaStats, voidWinnerRecord } = require('./lotteryEngine.cjs');
const { formatNextDrawViewModel, formatRevealViewModel } = require('./stageStateMachine.cjs');

const started = performance.now();
const tiers = ['Small', 'Medium', 'Large', 'Grand'];
const seats = [105, 6, 232, 186, 76, 4, 91];
const quotas = [41, 2, 92, 74, 30, 2, 9];
const names = ['Factory FT', 'Factory PT', 'Shop FT', 'Shop PT', 'Office FT', 'Office PT', 'Guest'];

function mulberry32(seed) {
  return () => {
    let x = seed = (seed + 0x6D2B79F5) | 0;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function standard(limits) {
  return names.map((pool, i) => {
    const [group, role = 'Guest'] = pool.split(' ');
    return { pool, group: group.toUpperCase(), role, winnerQuota: limits[i],
      allowedTiers: role === 'FT' ? tiers : tiers.slice(0, 2) };
  });
}

function fixture(poolQuotas, counts, rounds) {
  const participants = [];
  poolQuotas.forEach(({ group, role }, i) => {
    for (let j = 0; j < counts[i]; j++) {
      const n = participants.length;
      participants.push({ group, role, eligible: true, ticketNo: 'T' + n,
        participantId: 'P' + n, name: 'Star ' + n, department: 'Studio ' + (n % 9) });
    }
  });
  const prizes = rounds.flatMap((sizes, i) => sizes.map((count, j) => ({
    tier: tiers[i], count, drawCount: count, prizeId: i + '-' + j,
    label: 'Orbit ' + (j + 1), itemName: ['Aurora', 'Comet', 'Nova'][j % 3],
    subItems: count > 1 ? Array.from({ length: count }, (_, k) =>
      ({ name: 'Crystal ' + (k + 1), quantity: 1 })) : []
  })));
  return { participants, poolQuotas, prizes };
}

function sample(data, prizeId, random, records = []) {
  const result = drawForPrize({ ...data, prizeId, random, records });
  assert.ok(result.ok, result.error);
  assert.equal(result.drawnRecords.length, 1);
  return result.drawnRecords[0];
}

function pearson(n, weights, limit, drawIndex) {
  const observed = weights.map(() => 0);
  for (let i = 0; i < n; i++) {
    const index = drawIndex();
    assert.ok(index >= 0 && index < weights.length);
    observed[index]++;
  }
  const sum = weights.reduce((a, b) => a + b);
  const score = weights.reduce((total, weight, i) => {
    const expected = n * weight / sum;
    assert.ok(expected >= 5);
    return total + (observed[i] - expected) ** 2 / expected;
  }, 0);
  assert.ok(score < limit, JSON.stringify({ score, limit, observed }));
  return { n, df: weights.length - 1, score };
}

test('ADR-0002 ticket bijections and Pearson uniformity', t => {
  const chiSquared = {};
  for (const [key, reserve, prizeId, indices, size, limit] of [
    ['open', 17, '0-0', [0, 1, 2, 3, 4, 5, 6], 700, 22.46],
    ['grand', 17, '3-0', [0, 2, 4], 413, 13.82],
    ['protected', 163, '0-0', [1, 3, 5, 6], 287, 16.27]
  ]) {
    const data = fixture(standard(quotas), seats, [[250 - reserve], [], [], [reserve]]);
    for (const prize of data.prizes) {
      prize.drawCount = 1;
      prize.subItems = [];
    }
    assert.equal(computeQuotaStats(data).ft.safeguardActive, reserve === 163);
    const eligible = data.participants.filter(p =>
      indices.some(i => data.poolQuotas[i].group === p.group && data.poolQuotas[i].role === p.role));
    assert.equal(eligible.length, size);
    const pools = indices.map(i => names[i]);
    // Sample independent uniform midpoints with replacement. Each repeated
    // midpoint has identical engine inputs, so reuse its single-slot result.
    const outcomes = new Array(size);
    function drawAt(i) {
      if (outcomes[i] === undefined) {
        const winner = sample(data, prizeId, () => (i + 0.5) / size);
        assert.equal(winner.ticketNo, eligible[i].ticketNo);
        assert.ok(pools.includes(winner.pool));
        outcomes[i] = pools.indexOf(winner.pool);
      }
      return outcomes[i];
    }
    const random = mulberry32(size);
    chiSquared[key] = pearson(1400, indices.map(i => seats[i]), limit,
      () => drawAt(Math.floor(random() * size)));
    // Complete the bijection even for midpoints missed by the seeded sample.
    for (let i = 0; i < size; i++) drawAt(i);
  }

  // Validation requires eight eligible registrations for quota eight.
  // Void the eighth in advance so all four pools have seven drawable tickets.
  const pools = [1, 2, 4, 8].map((winnerQuota, i) => ({
    group: 'G' + i, pool: 'G' + i, role: 'PT', winnerQuota, allowedTiers: ['Small']
  }));
  const data = fixture(pools, [7, 7, 7, 8], [[15]]);
  data.prizes[0].drawCount = 1;
  data.prizes[0].subItems = [];
  const last = sample(data, '0-0', () => 0.999);
  const { records } = voidWinnerRecord({ records: [last], recordId: last.recordId });
  const tickets = data.participants.slice(0, 28).map(p => p.ticketNo);
  const random = mulberry32(388);
  chiSquared.individual = pearson(2800, tickets.map(() => 1), 55.48,
    () => tickets.indexOf(sample(data, '0-0', random, records).ticketNo));
  t.diagnostic(JSON.stringify({ chiSquared }));
});

const forbidden = /\b(Small|Medium|Large|Grand|FT|PT|Guest|ticketNo|pool|tier)\b|頭獎|特等獎|[一二三]等獎|大獎|小獎/i;

function auditStage({ label, itemName, nextDrawCount, isRedraw }, drawn) {
  const nextPrize = { displayLabel: label, itemName, nextDrawCount, isRedraw };
  const next = formatNextDrawViewModel({ nextPrize });
  const reveal = formatRevealViewModel(nextPrize);
  const winners = drawn.map(({ name, department, subItem }) => ({ name, department, subItem }));
  assert.equal(next.visible, true);
  assert.equal(next.isRedraw, isRedraw);
  assert.equal(reveal.title, itemName);
  assert.doesNotMatch(JSON.stringify({ nextPrize, next, reveal, winners }), forbidden);
}

function shuffle(items, random) {
  const order = items.slice();
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

// Every subset of unfinished tiers must still have enough distinct capacity.
const subsets = Array.from({ length: 15 }, (_, i) =>
  tiers.filter((_, bit) => (i + 1) & (1 << bit)));

function checkHall(stats) {
  for (const subset of subsets) {
    let demand = 0;
    let capacity = 0;
    for (const prize of stats.prizes) {
      if (subset.includes(prize.tier)) demand += prize.remaining;
    }
    for (const pool of stats.pools) {
      if (pool.allowedTiers.some(t => subset.includes(t))) capacity += pool.effectiveRemainingQuota;
    }
    assert.ok(capacity >= demand, subset.join('|'));
  }
}

function banquet(data, seed, full = false) {
  const random = mulberry32(seed);
  const order = full && seed === 0 ? data.prizes :
    full && seed === 1 ? data.prizes.slice().reverse() : shuffle(data.prizes, random);
  const pools = new Map(data.poolQuotas.map(p => [p.pool, p]));
  const waves = new Set(tiers);
  if (full) waves.add('detail');
  let records = [];
  let stats = computeQuotaStats(data);
  let voids = 0;

  function check() {
    // Include voided history in both sets to catch any later reuse.
    assert.equal(new Set(records.map(r => r.ticketNo)).size, records.length);
    assert.equal(new Set(records.map(r => r.participantId)).size, records.length);
    assert.equal(stats.totals.totalVoided, voids);
    assert.equal(stats.totals.totalValidWinners, records.length - voids);
    if (full) assert.equal(stats.ft.smallMediumCap, 148);
    assert.ok(stats.ft.validSmallMedium <= stats.ft.smallMediumCap);
    checkHall(stats);
  }

  function draw(prize, old) {
    const prizeId = prize.prizeId;
    const before = stats.prizes.find(p => p.prizeId === prizeId);
    assert.equal(before.isRedraw, Boolean(old));
    const result = drawForPrize({ ...data, records, prizeId, random });
    assert.ok(result.ok, result.error);
    const drawn = result.drawnRecords;
    assert.equal(drawn.length, old ? 1 : prize.count);
    auditStage(before, drawn);
    let budget = stats.ft.smallMediumRemaining;
    for (const [i, winner] of drawn.entries()) {
      assert.equal(winner.status, 'VALID');
      assert.equal(winner.tier, prize.tier);
      assert.equal(winner.slotIndex, old ? old.slotIndex : i);
      assert.equal(winner.subItem, old ? old.subItem : prize.subItems[i]?.name || '');
      const pool = pools.get(winner.pool);
      assert.ok(pool.allowedTiers.includes(prize.tier));
      const reserved = pool.allowedTiers.some(t => t === 'Large' || t === 'Grand');
      if (prize.tier === 'Large' || prize.tier === 'Grand') {
        assert.equal(pool.role, 'FT');
      } else if (reserved) {
        // Only dual-purpose FT pools can consume the Large/Grand reserve.
        assert.equal(stats.ft.safeguardActive, false);
        assert.ok(budget-- > 0);
      }
    }
    records = result.records;
    stats = result.stats;
    check();
    return drawn;
  }

  for (const prize of order) {
    const drawn = draw(prize);
    const wave = waves.has(prize.tier) ? prize.tier : 'detail';
    if (!waves.has(wave) || (wave === 'detail' && drawn.length < 2)) continue;
    waves.delete(wave);
    const old = drawn[Math.floor(random() * drawn.length)];
    if (wave === 'detail') assert.ok(old.subItem);
    const result = voidWinnerRecord({ records, recordId: old.recordId });
    assert.ok(result.ok, result.error);
    records = result.records;
    voids++;
    stats = computeQuotaStats({ ...data, records });
    check();
    draw(prize, old);
  }
  assert.equal(waves.size, 0);
  assert.equal(stats.totals.totalValidWinners, data.poolQuotas.reduce((n, p) => n + p.winnerQuota, 0));
  assert.equal(stats.pools.length, data.poolQuotas.length);
  assert.equal(stats.prizes.length, data.prizes.length);
  assert.equal(stats.totals.totalRemainingPrizeSlots, 0);
  for (const pool of stats.pools) assert.equal(pool.validWinners, pools.get(pool.pool).winnerQuota);
  for (const prize of stats.prizes) {
    assert.equal(prize.remaining, 0);
    assert.equal(prize.isRedraw, false);
  }
  return voids;
}

test('700 seats, 32 rounds and five redraw waves per banquet', t => {
  const data = fixture(standard(quotas), seats, [
    Array(20).fill(9), [8, 8, 8, 8, 8, 8, 7], [3, 3, 3, 3], [3]
  ]);
  assert.equal(data.prizes.length, 32);
  assert.equal(data.participants.length, 700);
  assert.equal(data.prizes.reduce((n, p) => n + p.count, 0), 250);
  let totalVoids = 0;
  for (let i = 0; i < 8; i++) totalVoids += banquet(data, i, true);
  assert.equal(totalVoids, 40);
  t.diagnostic(JSON.stringify({ banquets700: 8, totalVoids }));
});

test('200 shuffled seven-pool and asymmetric Hall banquets', t => {
  const proportional = fixture(standard([4, 1, 9, 6, 3, 1, 1]),
    [10, 5, 20, 15, 8, 5, 7], [[14], [8], [2], [1]]);
  const hall = fixture([
    ['Small', 'Grand'], ['Small', 'Large'], ['Large', 'Grand'],
    ['Small', 'Medium'], ['Medium']
  ].map((allowedTiers, i) => ({
    pool: 'H' + i, group: 'H' + i, role: i === 4 ? 'PT' : 'FT',
    winnerQuota: 2, allowedTiers
  })), [6, 6, 6, 6, 6], [[2], [3], [3], [2]]);
  let totalVoids = 0;
  for (let i = 0; i < 200; i++) totalVoids += banquet(i < 120 ? proportional : hall, 700 + i);
  assert.equal(totalVoids, 800);
  t.diagnostic(JSON.stringify({ banquets200: 200, totalVoids, totalMs: performance.now() - started }));
});
