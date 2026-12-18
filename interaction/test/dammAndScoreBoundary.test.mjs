import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDammDigit, formatGroupedCode, isValidDammCode, normalizeGameCode,
} from '../src/scoring/codeCheck.js';
import { rankQuizEntries } from '../src/scoring/scoreEngine.js';

function codeFor(n) {
  const payload = String(n);
  return payload + computeDammDigit(payload);
}

function swap(code, i) {
  return code.slice(0, i) + code[i + 1] + code[i] + code.slice(i + 2);
}

const digits = '0123456789';

test('all six-digit Damm codes detect every substitution and distinct adjacent swap', () => {
  let substitutions = 0;
  let distinctSwaps = 0;
  let identicalSwaps = 0;
  for (let n = 10000; n <= 99999; n++) {
    const code = codeFor(n);
    assert.equal(code.length, 6);
    assert.notEqual(code[0], '0');
    assert.equal(computeDammDigit(code), '0', code);
    for (let i = 0; i < 6; i++) {
      const prefix = code.slice(0, i);
      const suffix = code.slice(i + 1);
      for (const d of digits) {
        if (d === code[i]) continue;
        const mutated = prefix + d + suffix;
        assert.notEqual(computeDammDigit(mutated), '0', mutated);
        substitutions++;
      }
    }
    for (let i = 0; i < 5; i++) {
      const swapped = swap(code, i);
      if (code[i] === code[i + 1]) {
        assert.equal(swapped, code);
        assert.equal(computeDammDigit(swapped), '0', code);
        identicalSwaps++;
      } else {
        assert.notEqual(computeDammDigit(swapped), '0', swapped);
        distinctSwaps++;
      }
    }
  }
  assert.equal(substitutions, 4_860_000);
  assert.equal(distinctSwaps, 405_000);
  assert.equal(identicalSwaps, 45_000);
  assert.equal(distinctSwaps + identicalSwaps, 450_000);
});

function fullWidth(code) {
  return code.replace(/[0-9]/g, d => String.fromCharCode(0xff10 + Number(d)))
    .replace(' ', '　');
}

function checkRejected(raw, normalized, leadingZero) {
  const reason = leadingZero ? 'LEADING_ZERO' : 'BAD_CHECK_DIGIT';
  assert.equal(isValidDammCode(raw), false, raw);
  assert.deepEqual(normalizeGameCode(raw), { raw, normalized, valid: false, reason });
}

test('public validation classifies mutations before and across grouping spaces', () => {
  const payloads = new Set();
  for (const start of [10000, 54900, 99800]) {
    for (let i = 0; i < 200; i++) payloads.add(start + i);
  }
  for (let lead = 1; lead <= 9; lead++) {
    for (let i = 0; i < 1000; i += 37) payloads.add(lead * 10000 + i);
  }
  for (const n of payloads) {
    const code = codeFor(n);
    const grouped = formatGroupedCode(code);
    assert.equal(grouped, code.slice(0, 3) + ' ' + code.slice(3));
    for (const raw of [code, grouped, fullWidth(grouped)]) {
      assert.deepEqual(normalizeGameCode(raw), { raw, normalized: code, valid: true, reason: 'OK' });
      assert.equal(isValidDammCode(raw), true);
    }
    for (let i = 0; i < 6; i++) {
      for (const d of digits) {
        if (d === code[i]) continue;
        const mutated = code.slice(0, i) + d + code.slice(i + 1);
        checkRejected(mutated, mutated, i === 0 && d === '0');
      }
    }
    for (let i = 0; i < 5; i++) {
      if (code[i] === code[i + 1]) continue;
      const swapped = swap(code, i);
      checkRejected(swapped, swapped, i === 0 && code[1] === '0');
      if (i === 2) {
        const spaced = swapped.slice(0, 3) + ' ' + swapped.slice(3);
        checkRejected(spaced, swapped, false);
        checkRejected(fullWidth(spaced), swapped, false);
      }
    }
  }
});

const config = { questionCount: 6, speedWeight: 20, topN: 50, minCorrect: 1 };

function shuffled(rows, seed) {
  const copy = rows.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((seed / 2 ** 32) * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function tieBook() {
  const rows = [];
  function add(count, correctCount, rawScore) {
    for (let i = 0; i < count; i++) {
      // Scramble codes independently of insertion order and score.
      const rawCode = codeFor(20000 + (rows.length * 113) % 700);
      rows.push(Object.freeze({ rawCode, correctCount, rawScore }));
    }
  }
  add(2, 6, 6000);
  add(46, 6, 3500);
  add(6, 4, 4000);
  add(2, 5, 2500);
  for (let c = 1; c <= 4; c++) {
    add(80, c, 500 * c);
    add(81, c, 800 * c);
  }
  return Object.freeze(rows);
}

function checkRanking(result, settings) {
  const { ranked, qualifiedTopN } = result;
  assert.equal(ranked.length, 700);
  assert.equal(new Set(ranked.map(row => row.code)).size, 700);
  assert.equal(ranked[0].rank, 1);
  for (let i = 1; i < ranked.length; i++) {
    const a = ranked[i - 1];
    const b = ranked[i];
    const accuracy = b.correctCount - a.correctCount || b.rawScore - a.rawScore;
    const compareRank = settings.rankMode === 'weighted' ? b.score500 - a.score500 : accuracy;
    assert.ok(compareRank <= 0);
    assert.equal(b.rank, compareRank === 0 ? a.rank : i + 1);
    if (compareRank === 0) {
      assert.ok(accuracy <= 0);
      if (accuracy === 0) assert.ok(a.code < b.code);
    }
  }
  assert.deepEqual(qualifiedTopN, ranked.filter(row => row.rank <= settings.topN));
}

for (const [rankMode, speedWeight, expectedSize] of [
  ['weighted', 20, 56], ['lexicographic', 20, 50], ['weighted', 0, 50],
]) {
  test(`700 frozen entries in eight orders, ${rankMode} with speedWeight ${speedWeight}`, () => {
    const settings = { ...config, rankMode, speedWeight };
    const rows = tieBook();
    const orders = [
      rows, [...rows].reverse(), [...rows].sort((a, b) => Number(b.rawCode) - Number(a.rawCode)),
      ...[1, 17, 43, 101, 701].map(seed => shuffled(rows, seed)),
    ];
    assert.equal(new Set(orders.map(order => order.map(r => r.rawCode).join())).size, 8);
    let baseline;
    for (const order of orders) {
      const result = rankQuizEntries(Object.freeze(order), settings);
      baseline ??= result;
      assert.deepEqual(result, baseline);
      checkRanking(result, settings);
      assert.equal(result.qualifiedTopN.length, expectedSize);
      assert.equal(result.cutoffRank, 49);
      assert.equal(result.cutoffScoreDisplay, speedWeight ? '400.00' : '500.00');
      const { ranked } = result;
      assert.equal(ranked[1].rank, 1);
      assert.equal(ranked[2].rank, speedWeight ? 3 : 1);
      for (let i = 48; i < 56; i++) {
        const row = ranked[i];
        assert.equal(row.correctCount, i < 50 ? 5 : 4);
        assert.equal(row.rawScore, i < 50 ? 2500 : 4000);
        assert.equal(row.rank, i < 50 || expectedSize === 56 ? 49 : 51);
        if (speedWeight) assert.equal(row.score500, 200000);
      }
      if (!speedWeight) {
        for (const row of ranked) assert.equal(row.score500, 50000 * row.correctCount);
      }
    }
  });
}

const below = 'BELOW_MIN_CORRECT';
const outside = 'OUT_OF_RANGE_SCORE';

function checkScore(correctCount, rawScore, reason, settings = config) {
  const entry = { rawCode: '583723', correctCount, rawScore };
  const result = rankQuizEntries([entry], settings);
  const { ranked, qualifiedTopN, quarantined, stats } = result;
  assert.equal(stats.excludedZeroOrBelowMin, Number(reason === below));
  if (reason) {
    assert.deepEqual(quarantined, [{ ...entry, code: entry.rawCode, reason }]);
    assert.deepEqual(ranked, []);
    assert.deepEqual(qualifiedTopN, []);
  } else {
    assert.deepEqual(quarantined, []);
    assert.deepEqual(ranked.map(row => row.code), [entry.rawCode]);
    assert.deepEqual(qualifiedTopN, ranked);
  }
}

test('score bounds take precedence over the inclusive minimum correct count', () => {
  for (const minCorrect of [1, 2, 6]) {
    const settings = { ...config, minCorrect };
    checkScore(0, 0, below, settings);
    for (const raw of [1, 500, -1]) checkScore(0, raw, outside, settings);
    for (let c = 1; c <= minCorrect; c++) {
      for (const raw of [500 * c, 750 * c, 1000 * c]) {
        checkScore(c, raw, c < minCorrect ? below : null, settings);
      }
    }
  }
});

test('700 zero scores leave no cutoff', () => {
  const rows = Array.from({ length: 700 }, (_, i) => ({
    rawCode: codeFor(10000 + i), correctCount: 0, rawScore: 0,
  }));
  const result = rankQuizEntries(rows, config);
  assert.deepEqual(result.ranked, []);
  assert.deepEqual(result.qualifiedTopN, []);
  assert.equal(result.cutoffRank, null);
  assert.equal(result.cutoffScoreDisplay, null);
  assert.equal(result.stats.excludedZeroOrBelowMin, 700);
  assert.equal(result.stats.quarantined, 700);
  assert.deepEqual(result.stats.reasonCounts, { [below]: 700 });
});

test('inclusive raw bounds, invalid numeric fields and unsafe computed scores', () => {
  for (let c = 0; c <= 6; c++) {
    checkScore(c, 500 * c - 1, outside);
    checkScore(c, 1000 * c + 1, outside);
    checkScore(c, 500 * c, c ? null : below);
    checkScore(c, 1000 * c, c ? null : below);
  }
  checkScore(-1, 0, outside);
  checkScore(7, 3500, outside);
  for (const value of [1.5, NaN, Infinity, -Infinity, '3', null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    checkScore(value, 1500, outside);
    checkScore(3, value, outside);
  }
  checkScore(2, 1500.5, outside);
  checkScore(2, '1500', outside);
  const limit = Math.floor(Number.MAX_SAFE_INTEGER / 50000);
  const settings = { ...config, questionCount: limit + 1 };
  checkScore(limit, limit * 1000, null, settings);
  checkScore(limit + 1, (limit + 1) * 1000, outside, settings);
});

const forms = ['583723', '583 723', '５８３　７２３', 583723, 583723n];

test('all occurrences of a repeated normalized code are quarantined', () => {
  for (const count of [2, 3, 5]) {
    const rows = forms.slice(0, count).map(rawCode => ({ rawCode, correctCount: 3, rawScore: 2000 }));
    const result = rankQuizEntries(rows, config);
    assert.deepEqual(result.quarantined, rows.map(row => ({
      ...row, code: '583723', reason: 'DUPLICATE_CODE',
    })));
    assert.deepEqual(result.ranked, []);
    assert.deepEqual(result.qualifiedTopN, []);
    assert.equal(result.stats.duplicateCodes, 1);
    assert.equal(result.stats.duplicateRows, count);
  }
});

test('mixed book preserves quarantine order, precedence and exact totals', () => {
  const roster = new Map();
  const cases = [];
  function add(rawCode, correctCount, rawScore, reason = null) {
    const entry = { id: cases.length, rawCode, correctCount, rawScore };
    cases.push({ entry, reason });
  }
  for (let i = 0; i < 700; i++) {
    const code = codeFor(30000 + i);
    roster.set(code, {});
    add(code, 3, 1500 + i);
  }
  // Each repeated invalid input is also missing from the roster.
  for (const [raw, reason] of [['583726', 'BAD_CHECK_DIGIT'], ['012345', 'LEADING_ZERO'], ['', 'EMPTY']]) {
    add(raw, 0, -1, reason);
    add(raw, 0, 0, reason);
  }
  for (const raw of forms) add(raw, 0, 1, 'DUPLICATE_CODE');
  const guest = codeFor(40000);
  roster.set(guest, { isGuest: true });
  add(guest, 0, 0, 'DUPLICATE_CODE');
  add(formatGroupedCode(guest), 3, 1500, 'DUPLICATE_CODE');

  let payload = 41000;
  for (const [participant, reason] of [
    [null, 'UNPAIRED_CODE'],
    [{ isGuest: true }, 'GUEST_EXCLUDED'],
    [{ eligible: false }, 'INELIGIBLE_EXCLUDED'],
  ]) {
    for (const [c, raw] of [[0, 1], [0, 0], [3, 1500]]) {
      const code = codeFor(payload++);
      if (participant) roster.set(code, participant);
      add(code, c, raw, reason);
    }
  }
  for (const [c, raw, reason] of [[0, 0, below], [1, 500, below], [1, 499, outside], [0, 1, outside]]) {
    const code = codeFor(payload++);
    roster.set(code, {});
    add(code, c, raw, reason);
  }
  const ordered = shuffled(cases, 808);
  const settings = { ...config, minCorrect: 2, allowGuests: false, allowIneligible: false };
  const { ranked, quarantined, stats } = rankQuizEntries(ordered.map(item => item.entry), settings, roster);
  assert.deepEqual(quarantined, ordered.filter(item => item.reason).map(({ entry, reason }) => ({
    ...entry, code: normalizeGameCode(entry.rawCode).normalized, reason,
  })));
  assert.deepEqual(ranked.map(row => row.id), Array.from({ length: 700 }, (_, i) => 699 - i));
  assert.deepEqual(stats, {
    total: 726, validCodes: 720, invalidCodes: 6, duplicateCodes: 2, duplicateRows: 7,
    excludedZeroOrBelowMin: 2, qualified: 700, qualifiedTopN: 50, quarantined: 26,
    reasonCounts: {
      BAD_CHECK_DIGIT: 2, LEADING_ZERO: 2, EMPTY: 2, DUPLICATE_CODE: 7,
      UNPAIRED_CODE: 3, GUEST_EXCLUDED: 3, INELIGIBLE_EXCLUDED: 3,
      OUT_OF_RANGE_SCORE: 2, BELOW_MIN_CORRECT: 2,
    },
  });
  assert.equal(stats.qualified + stats.quarantined, stats.total);
  assert.equal(stats.validCodes + stats.invalidCodes, stats.total);
  assert.equal(Object.values(stats.reasonCounts).reduce((sum, n) => sum + n, 0), stats.quarantined);
});
