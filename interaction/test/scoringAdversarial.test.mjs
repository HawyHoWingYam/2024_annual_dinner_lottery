import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  computeDammDigit, generateUniqueCodes, isValidDammCode, normalizeGameCode,
} from '../src/scoring/codeCheck.js';
import {
  computeScore500, formatScore500, rankQuizEntries, validateScoringConfig,
} from '../src/scoring/scoreEngine.js';

const digits = '0123456789';
const valid = '583723';
const max = Number.MAX_SAFE_INTEGER;
const codeFor = payload => payload + computeDammDigit(String(payload));
const entry = (rawCode, correctCount = 1, rawScore = 750) => ({ rawCode, correctCount, rawScore });

function seeded(seed) {
  return (min, limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return min + Math.floor(seed / 2 ** 32 * (limit - min));
  };
}

function shuffle(rows, seed) {
  const random = seeded(seed);
  const copy = rows.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = random(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

test('Damm transitions form a weakly totally anti-symmetric quasigroup', () => {
  for (const bad of ['', 0, null, undefined, '５', '1\n', '1a', ' 1']) {
    assert.throws(() => computeDammDigit(bad), TypeError);
  }
  // Find one input prefix for each internal state using only the public API.
  const prefixes = new Map([...digits].map(d => [computeDammDigit(d), d]));
  assert.equal(prefixes.size, 10);
  const step = (state, digit) => computeDammDigit(prefixes.get(state) + digit);
  for (const c of digits) {
    assert.equal(step(c, c), '0');
    assert.equal([...digits].map(a => step(c, a)).sort().join(''), digits);
    assert.equal([...digits].map(a => step(a, c)).sort().join(''), digits);
    for (const a of digits) for (const b of digits) {
      assert.equal(step(step(c, a), b) === step(step(c, b), a), a === b);
    }
  }
});

test('all payloads detect every substitution and distinct adjacent swap', t => {
  let substitutions = 0;
  let swaps = 0;
  for (let n = 10000; n <= 99999; n++) {
    const code = codeFor(n);
    assert.equal(computeDammDigit(code), '0');
    assert.equal(isValidDammCode(code), true);
    for (let i = 0; i < 6; i++) {
      const left = code.slice(0, i);
      const right = code.slice(i + 1);
      for (let d = 0; d < 10; d++) {
        if (digits[d] === code[i]) continue;
        const mutated = left + digits[d] + right;
        assert.notEqual(computeDammDigit(mutated), '0', mutated);
        substitutions++;
      }
      if (i < 5 && code[i] !== code[i + 1]) {
        const swapped = left + code[i + 1] + code[i] + right.slice(1);
        assert.notEqual(computeDammDigit(swapped), '0', swapped);
        swaps++;
      }
    }
  }
  assert.equal(substitutions, 4860000);
  assert.equal(swaps, 405000);
  t.diagnostic('90000 payloads, ' + substitutions + ' substitutions, ' + swaps + ' swaps');
});

test('full pool coverage and invalid count or shrinking-pool offsets', () => {
  const codes = generateUniqueCodes(90000, { randomInt: seeded(42) });
  assert.equal(codes.length, 90000);
  const unique = new Set(codes);
  assert.equal(unique.size, 90000);
  for (let n = 10000; n <= 99999; n++) assert.ok(unique.has(codeFor(n)));
  assert.deepEqual(generateUniqueCodes(0, null), []);
  for (const count of [90001, NaN, -1, 1.5, Infinity, '1']) {
    assert.throws(() => generateUniqueCodes(count), RangeError);
  }
  for (const offset of [-1, 89999, 90000, NaN, Infinity, 0.25, '0', 0n]) {
    const randomInt = (_, limit) => limit === 90000 ? 0 : offset;
    assert.throws(() => generateUniqueCodes(2, { randomInt }), RangeError);
  }
});

test('only ASCII and ideographic spaces can group digits before NFKC', () => {
  const positions = ch => [ch + valid, '583' + ch + '723', valid + ch, ch];
  const forbidden = [9, 10, 13, 11, 12, 0x85, 0xa0, 0x1680,
    ...Array.from({ length: 14 }, (_, i) => 0x2000 + i),
    0x2028, 0x2029, 0x202f, 0x205f, 0x2060, 0xfeff, 0xad, 0x180e];
  for (const point of forbidden) {
    for (const raw of positions(String.fromCodePoint(point))) {
      for (const stripSpaces of [true, false]) {
        assert.equal(normalizeGameCode(raw, { stripSpaces }).reason, 'NON_DIGITS', point.toString(16));
      }
    }
  }
  for (const ch of [' ', '\u3000']) for (const raw of positions(ch)) {
    assert.equal(normalizeGameCode(raw, { stripSpaces: true }).reason, raw === ch ? 'EMPTY' : 'OK');
    assert.equal(normalizeGameCode(raw, { stripSpaces: false }).reason, 'NON_DIGITS');
  }
  for (const stripSpaces of [true, false]) {
    assert.equal(normalizeGameCode('０１２３４５６７８９', { stripSpaces }).normalized, digits);
    assert.ok(isValidDammCode('５８３７２３', { stripSpaces }));
  }
  // Preserve compatibility forms whose entire NFKC output is ASCII digits.
  for (const raw of ['⑤83723', '⁵83723', '𝟓83723', '５８３　７２３']) {
    assert.deepEqual(normalizeGameCode(raw, null), { raw, normalized: valid, valid: true, reason: 'OK' });
  }
});

test('coercion failures, scripts, number forms and validation precedence', () => {
  for (const raw of [Object.create(null), { toString() { throw Error('bad'); } }]) {
    assert.deepEqual(normalizeGameCode(raw), { raw, normalized: '', valid: false, reason: 'NON_DIGITS' });
  }
  for (const [reason, values] of Object.entries({
    OK: [583723, 583723n],
    EMPTY: [null, undefined, ''],
    NON_DIGITS: [NaN, Infinity, -Infinity, -583723, 583723.5, 1e21, '5.83723e5', Symbol('x'),
      '٥٨٣٧٢٣', '५८३७२३', '583-723', '⑸83723'],
    BAD_LENGTH: [-0, '12345', '1234567'],
    LEADING_ZERO: ['000000', '012345', codeFor('01234')],
    BAD_CHECK_DIGIT: ['583726'],
  })) for (const raw of values) assert.equal(normalizeGameCode(raw).reason, reason);
});

// Deduct the missing speed bonus from the perfect score.
const oracle = (c, s, w) => 50000n * BigInt(c) - BigInt(w) * (1000n * BigInt(c) - BigInt(s));
function display(score) {
  const cents = String(score / 5n + (score % 5n >= 3n ? 1n : 0n)).padStart(3, '0');
  return cents.slice(0, -2) + '.' + cents.slice(-2);
}

test('all weights and question counts match the exact penalty and rounding oracle', () => {
  for (let q = 1; q <= 20; q++) for (let w = 0; w <= 50; w += 5) {
    const config = validateScoringConfig({ questionCount: q, speedWeight: w });
    assert.equal(config.accuracyStrictlyDominates, q * w < 100);
    for (let c = 0; c <= q; c++) for (const s of [500*c, 750*c, 1000*c]) {
      const score = computeScore500(c, s, w);
      assert.equal(score % 5, 0);
      assert.equal(BigInt(score), oracle(c, s, w));
      assert.equal(formatScore500(score), display(oracle(c, s, w)));
    }
  }
  for (let i = 0; i < 5; i++) for (const n of [i, 495 + i, max - i]) {
    assert.equal(formatScore500(n), display(BigInt(n)));
  }
});

test('safe integer boundaries, signed zero and invalid inputs', () => {
  assert.ok(Object.is(computeScore500(-0, -0, 15), 0));
  assert.ok(Object.is(validateScoringConfig({ speedWeight: -0 }).speedWeight, 0));
  assert.equal(formatScore500(-0), '0.00');
  assert.equal(validateScoringConfig({ questionCount: max }).accuracyStrictlyDominates, false);
  const limit = 180_143_985_094;
  assert.equal(computeScore500(limit, limit * 500, 0), 9_007_199_254_700_000);
  for (const c of [limit + 1, 9_007_199_254_741, max]) {
    assert.throws(() => computeScore500(c, Math.min(max, c * 500), 0), RangeError);
  }
  for (const bad of [NaN, Infinity, -Infinity, -1, 0.5, '1', null, undefined, max + 1]) {
    assert.throws(() => formatScore500(bad), RangeError);
    for (const args of [[bad, 500, 0], [1, bad, 0], [1, 500, bad]]) {
      assert.throws(() => computeScore500(...args), RangeError);
    }
  }
  for (const bad of [null, false, 'x', 1, 1n, Symbol()]) {
    assert.throws(() => validateScoringConfig(bad), TypeError);
    assert.throws(() => rankQuizEntries(bad), TypeError);
  }
  assert.throws(() => rankQuizEntries([], {}, {}), TypeError);
  const malformed = rankQuizEntries([null, , undefined, 1, {}, entry(583723)]);
  assert.deepEqual(malformed.stats.reasonCounts, { EMPTY: 5 });
  assert.equal(malformed.ranked[0].code, valid);
});

test('cross-pair ties, competition ranks and immutable permutations', () => {
  for (const [questionCount, speedWeight, first, second, score] of [
    [20, 15, [20, 10000], [17, 17000], 850000],
    [6, 20, [5, 2500], [4, 4000], 200000],
    [6, 0, [5, 5000], [5, 2500], 250000],
    [6, 50, [4, 2000], [2, 2000], 100000],
  ]) {
    const rows = [first, second, first, [1, 500]].map((pair, i) =>
      Object.freeze({ ...entry(codeFor(10000 + i), ...pair), meta: Object.freeze({ i }) }));
    const config = { questionCount, speedWeight, topN: 1 };
    for (const order of [rows, rows.slice().reverse(), shuffle(rows, 3), shuffle(rows, 42)]) {
      Object.freeze(order);
      const before = structuredClone(order);
      for (const rankMode of ['weighted', 'lexicographic']) {
        const result = rankQuizEntries(order, { ...config, rankMode });
        const weighted = rankMode === 'weighted';
        assert.deepEqual(result.ranked.map(r => r.meta.i), [0, 2, 1, 3]);
        assert.deepEqual(result.ranked.map(r => r.rank), [1, 1, weighted ? 1 : 3, 4]);
        assert.equal(result.qualifiedTopN.length, weighted ? 3 : 2);
        for (const row of result.ranked.slice(0, 3)) {
          assert.equal(row.score500, score);
          assert.equal(row.displayScore, display(BigInt(score)));
        }
      }
      assert.deepEqual(order, before);
    }
    assert.equal(rankQuizEntries(rows.slice(0, 3), config).qualifiedTopN.length, 3);
  }
});

test('duplicate, roster, score bounds and minimum precedence', () => {
  const rows = [entry(valid), entry('５８３ ７２３', NaN), entry('583　723', 0, 0)];
  const roster = new Map();
  const expected = Array(3).fill('DUPLICATE_CODE');
  function add(reason, c, s, participant = {}) {
    const code = codeFor(20000 + rows.length);
    rows.push(entry(code, c, s));
    if (participant) roster.set(code, participant);
    expected.push(reason);
  }
  add('UNPAIRED_CODE', NaN, 0, null);
  add('GUEST_EXCLUDED', -1, 0, { isGuest: true, eligible: false });
  add('INELIGIBLE_EXCLUDED', 0, 0, { eligible: false });
  for (const bad of [NaN, -1, max, 1.5, '1', Infinity]) {
    add('OUT_OF_RANGE_SCORE', bad, 750);
    add('OUT_OF_RANGE_SCORE', 1, bad);
  }
  for (const [c, s] of [[7, 3500], [1, 499], [1, 1001], [0, 1]]) add('OUT_OF_RANGE_SCORE', c, s);
  add('BELOW_MIN_CORRECT', 1, 750);
  const before = structuredClone(rows);
  const result = rankQuizEntries(rows, { minCorrect: 2, allowGuests: false, allowIneligible: false }, roster);
  assert.deepEqual(result.quarantined.map(r => r.reason), expected);
  assert.equal(result.stats.duplicateCodes, 1);
  assert.deepEqual(rows, before);
});

function fixture() {
  const random = seeded(700);
  const roster = new Map();
  const rows = [];
  const eligible = [];
  const exclusions = new Map();
  for (let i = 0; i < 700; i++) {
    const code = codeFor(30000 + i);
    roster.set(code, { isGuest: i === 698, eligible: i !== 699 });
    // 48 perfect rows, then six identical results spanning position 50.
    const points = Array.from({ length: 20 }, (_, q) => {
      if (i < 48) return 1000;
      if (i < 54) return 975;
      return q === 0 || random(0, 100) < 72 ? random(500, 951) : 0;
    });
    const row = entry(code, points.filter(Boolean).length, points.reduce((a, b) => a + b));
    rows.push(row);
    if (i < 697) eligible.push(row);
    else exclusions.set(row, ['DUPLICATE_CODE', 'GUEST_EXCLUDED', 'INELIGIBLE_EXCLUDED'][i - 697]);
  }
  function extra(row, reason) {
    rows.push(row);
    exclusions.set(row, reason);
  }
  extra(entry('３０６ ９７' + rows[697].rawCode.at(-1), NaN), 'DUPLICATE_CODE');
  extra(entry('583\u200b723'), 'NON_DIGITS');
  extra(entry('583\u00a0723'), 'NON_DIGITS');
  extra(entry('583726'), 'BAD_CHECK_DIGIT');
  extra(entry(valid), 'UNPAIRED_CODE');
  // Replace three ordinary scores, keeping their roster entries.
  for (const bad of [NaN, -1, max]) {
    const row = eligible.pop();
    row.rawScore = bad;
    exclusions.set(row, 'OUT_OF_RANGE_SCORE');
  }
  return { rows: shuffle(rows, 99), batch: shuffle(rows.slice(0, 700), 42), roster, eligible, exclusions };
}

// Group by exact rank key before sorting, with exclusions supplied by construction.
function reference(rows, weighted) {
  const groups = new Map();
  for (const row of rows) {
    const score = oracle(row.correctCount, row.rawScore, 15);
    const key = weighted ? score : BigInt(row.correctCount) * 20001n + BigInt(row.rawScore);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...row, code: row.rawCode, score500: Number(score), displayScore: display(score) });
  }
  const ranked = [];
  for (const key of [...groups.keys()].sort((a, b) => Number(b - a))) {
    const rank = ranked.length + 1;
    const group = groups.get(key);
    group.sort((a, b) => b.correctCount - a.correctCount || b.rawScore - a.rawScore ||
      Number(a.code) - Number(b.code));
    for (const row of group) ranked.push({ ...row, rank });
  }
  return ranked;
}

for (const rankMode of ['weighted', 'lexicographic']) {
  test('700 × 20 reference parity and median latency in ' + rankMode, t => {
    const { rows, batch, roster, eligible, exclusions } = fixture();
    const config = { questionCount: 20, speedWeight: 15, rankMode, topN: 50,
      allowGuests: false, allowIneligible: false };
    const expected = reference(eligible, rankMode === 'weighted');
    const top = expected.filter(row => row.rank <= 50);
    assert.equal(roster.size, 700);
    assert.equal(top.length, 54);
    const reasons = {};
    for (const reason of exclusions.values()) reasons[reason] = (reasons[reason] ?? 0) + 1;
    for (const order of [rows, rows.slice().reverse(), shuffle(rows, 17)]) {
      const before = structuredClone(order);
      const result = rankQuizEntries(order, config, roster);
      assert.deepEqual(order, before);
      assert.deepEqual(result.ranked, expected);
      assert.deepEqual(result.qualifiedTopN, top);
      assert.equal(result.cutoffRank, 49);
      assert.equal(result.cutoffScoreDisplay, top.at(-1).displayScore);
      assert.deepEqual(result.stats.reasonCounts, reasons);
      assert.equal(result.stats.quarantined, exclusions.size);
      assert.deepEqual(result.quarantined.map(r => [r.rawCode, r.reason]),
        order.filter(r => exclusions.has(r)).map(r => [r.rawCode, exclusions.get(r)]));
    }
    assert.equal(batch.length, 700);
    const times = Array.from({ length: 31 }, () => {
      const start = performance.now();
      rankQuizEntries(batch, config, roster);
      return performance.now() - start;
    }).sort((a, b) => a - b);
    t.diagnostic(rankMode + ' median ' + times[15].toFixed(3) + ' ms over 31 runs of 700 rows');
    assert.ok(times[15] < 50);
  });
}
