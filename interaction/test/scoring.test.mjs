import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import {
  computeDammDigit, formatGroupedCode, generateUniqueCodes, isValidDammCode, normalizeGameCode,
} from '../src/scoring/codeCheck.js';
import {
  computeScore500, formatScore500, rankQuizEntries, validateScoringConfig,
} from '../src/scoring/scoreEngine.js';
import { extractQuizRows, inspectMentiWorkbook } from '../src/scoring/mentiXlsx.js';

const dir = await mkdtemp(join(tmpdir(), 'menti p0a-'));
after(() => rm(dir, { recursive: true, force: true }));

async function fixture(sheets) {
  const book = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(sheets)) book.addWorksheet(name).addRows(rows);
  return book.xlsx.writeBuffer();
}

const valid = '583723';
const invalid = '583726';
const codes = generateUniqueCodes(700, { randomInt: min => min });
const entry = (rawCode, correctCount = 1, rawScore = 750) =>
  ({ voterKey: rawCode, rawCode, correctCount, rawScore, sourceRow: 2 });

test('Damm reference, all single substitutions and adjacent transpositions', () => {
  assert.equal(computeDammDigit('58372'), '3');
  assert.equal(computeDammDigit(valid), '0');
  assert.equal(formatGroupedCode(valid), '583 723');
  assert.equal(isValidDammCode(invalid), false);
  for (const bad of ['', null, 123, '５', '1 2', '1a']) assert.throws(() => computeDammDigit(bad));
  for (let i = 0; i < 6; i++) {
    for (const digit of '0123456789') {
      if (digit !== valid[i]) assert.equal(isValidDammCode(valid.slice(0, i) + digit + valid.slice(i+1)), false);
    }
    if (i > 0) {
      const swapped = [...valid];
      [swapped[i-1], swapped[i]] = [swapped[i], swapped[i-1]];
      assert.equal(isValidDammCode(swapped.join('')), false);
    }
  }
});

test('normalization allows only the requested grouping spaces', () => {
  const raw = ' ５８３　７２３ ';
  assert.deepEqual(normalizeGameCode(raw), { raw, normalized: valid, reason: 'OK', valid: true });
  assert.equal(isValidDammCode(raw, { stripSpaces: false }), false);
  assert.ok(isValidDammCode(583723));
  for (const [value, reason] of [[undefined, 'EMPTY'], ['　', 'EMPTY'], ['012345', 'LEADING_ZERO'],
    ['12345', 'BAD_LENGTH'], [invalid, 'BAD_CHECK_DIGIT'], ['583-723', 'NON_DIGITS'],
    ['a583723', 'NON_DIGITS'], ['583\t723', 'NON_DIGITS'], ['583\u00a0723', 'NON_DIGITS']]) {
    assert.equal(normalizeGameCode(value).reason, reason);
  }
});

test('sampling without replacement respects normalized exclusions and the 90,000 limit', () => {
  const existingCodes = new Set([valid, '583 723', invalid]);
  const generated = generateUniqueCodes(89999, { existingCodes, randomInt: (_, max) => max - 1 });
  assert.equal(new Set(generated).size, 89999);
  assert.ok(generated.every(code => isValidDammCode(code) && code !== valid));
  assert.equal(existingCodes.size, 3);
  assert.equal(new Set(generateUniqueCodes(700)).size, 700);
  assert.deepEqual(generateUniqueCodes(0), []);
  for (const n of [-1, 1.5, 90000]) assert.throws(() => generateUniqueCodes(n, { existingCodes }), RangeError);
});

test('default scoring config and crossover equality, inversion and strict modes', () => {
  assert.deepEqual(validateScoringConfig(), {
    questionCount: 6, speedWeight: 15, topN: 50, minCorrect: 1, rankMode: 'weighted',
    allowGuests: true, allowIneligible: true, crossoverWarning: null, accuracyStrictlyDominates: true,
  });
  assert.equal(validateScoringConfig({ speedWeight: 20 }).crossoverWarning, '5/6 fast = 500.00 > 6/6 slow = 480.00');
  assert.match(validateScoringConfig({ questionCount: 5, speedWeight: 20 }).crossoverWarning, /400.00 = 5\/5/);
  assert.ok(validateScoringConfig({ questionCount: 8, speedWeight: 10 }).accuracyStrictlyDominates);
  assert.ok(validateScoringConfig({ speedWeight: 50, rankMode: 'lexicographic' }).accuracyStrictlyDominates);
  for (const bad of [{ questionCount: 0 }, { questionCount: 1.2 }, { topN: 0 }, { speedWeight: 16 },
    { speedWeight: 55 }, { minCorrect: 7 }, { minCorrect: 0 }, { rankMode: 'bad' }, { allowGuests: 'N' }]) {
    assert.throws(() => validateScoringConfig(bad));
  }
});

test('exact score arithmetic, hundredths and safe bounds', () => {
  for (const [c,s,w,expected] of [[0,0,15,'0.00'], [6,3000,15,'510.00'], [6,3000,20,'480.00'],
    [8,4000,10,'720.00'], [1,501,15,'85.03'], [5,5000,20,'500.00'], [1,500,50,'50.00']]) {
    assert.equal(formatScore500(computeScore500(c,s,w)), expected);
  }
  assert.equal(formatScore500(2), '0.00');
  assert.equal(formatScore500(3), '0.01');
  assert.equal(formatScore500(Number.MAX_SAFE_INTEGER), '18014398509481.98');
  for (const args of [[1,499,15], [1,1001,15], [1,555.5,10], [0,1,0], [-1,0,5],
    [1.1,900,10], [2,1500,-5], [1,500,7], [1e12,5e14,15]]) {
    assert.throws(() => computeScore500(...args), RangeError);
  }
});

test('all duplicate rows are quarantined before score and roster checks', () => {
  const repeated = entry(valid);
  const result = rankQuizEntries([repeated, repeated, entry('５８３ ７２３', 1, 1),
    entry(invalid), entry(codes[0])], {}, new Map());
  assert.deepEqual(result.stats.reasonCounts, { DUPLICATE_CODE: 3, BAD_CHECK_DIGIT: 1, UNPAIRED_CODE: 1 });
  assert.equal(result.stats.duplicateCodes, 1);
  assert.equal(result.qualifiedTopN.length, 0);
  assert.equal(result.cutoffRank, null);
});

test('both roster gates must allow a participant matching both flags', () => {
  const roster = new Map([[valid, { eligible: false, isGuest: true }]]);
  for (const allowGuests of [true, false]) {
    for (const allowIneligible of [true, false]) {
      const result = rankQuizEntries([entry(valid)], { allowGuests, allowIneligible }, roster);
      assert.equal(result.ranked.length, Number(allowGuests && allowIneligible));
      assert.equal(result.quarantined[0]?.reason, !allowGuests ? 'GUEST_EXCLUDED'
        : !allowIneligible ? 'INELIGIBLE_EXCLUDED' : undefined);
    }
  }
});

test('range anomalies, minima and zero scores never qualify', () => {
  const data = [[0,0],[1,600],[2,1000],[2,2001],[7,3500],[1,499],[1,501.1],['1',500]];
  const result = rankQuizEntries(data.map(([c,s],i) => entry(codes[i], c, s)), { minCorrect: 2 });
  assert.deepEqual(result.stats.reasonCounts, { BELOW_MIN_CORRECT: 2, OUT_OF_RANGE_SCORE: 5 });
  assert.equal(result.qualifiedTopN.length, 1);
  assert.equal(result.cutoffScoreDisplay, '170.00');
});

test('weighted ties ignore C and S, lexicographic ties use both', () => {
  const entries = [entry(codes[2],4,4000), entry(codes[1],5,2500), entry(codes[0],4,3999)];
  const weighted = rankQuizEntries(entries, { speedWeight: 20, topN: 1 });
  assert.deepEqual(weighted.ranked.map(r => r.rank), [1,1,3]);
  assert.equal(weighted.ranked[0].correctCount, 5);
  assert.equal(weighted.qualifiedTopN.length, 2);
  const lex = rankQuizEntries([...entries, entry(codes[3],4,4000)], { rankMode: 'lexicographic', speedWeight: 50 });
  assert.deepEqual(lex.ranked.map(r => r.rank), [1,2,2,4]);
  assert.deepEqual(lex.ranked.map(r => r.code), [codes[1],codes[2],codes[3],codes[0]]);
  const zero = rankQuizEntries(entries, { speedWeight: 0, topN: 2 });
  assert.equal(zero.qualifiedTopN.length, 3);
});

test('700 entrants extend a Top 50 cutoff through #53, deterministically', () => {
  const entries = codes.map((code,i) => entry(code, 1, i < 49 ? 1000-i : i < 53 ? 900 : 800));
  const result = rankQuizEntries(entries.reverse());
  assert.equal(result.qualifiedTopN.length, 53);
  assert.equal(result.cutoffRank, 50);
  assert.equal(result.ranked[53].rank, 54);
  assert.equal(result.ranked[49].code, codes[49]);
  assert.equal(rankQuizEntries([entry(valid,0,0)]).ranked.length, 0);
});

const headers = ['Participant ID', 'Nickname', 'Total Score', 'Correct answers'];
const sample = {
  Quiz: [[], headers, ['001', { richText: [{ text: '583' }, { text: '723' }] },
    { formula: '500+250', result: 750 }, 1], ['002', 12345, 0, 0],
    ['003', { text: 'Chan', hyperlink: 'https://example.org' }, '500', '1'], ['004', valid, null, 1]],
  Other: [['Word Cloud', 'Multiple Choice', 'Open Ended'], ['personal name', 'yes', 'private']],
  Empty: [],
};

test('inspection covers every sheet, first nonempty header, samples, raw SHA and cell types', async () => {
  const bytes = await fixture(sample);
  const report = await inspectMentiWorkbook(bytes);
  assert.equal(report.verdict, 'GO');
  assert.equal(report.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.ok(report.parseMs >= 0);
  const [quiz, other, empty] = report.sheets;
  assert.equal(quiz.dataRowCount, 4);
  assert.equal(quiz.headerRow, 2);
  assert.deepEqual(quiz.headers, headers);
  assert.equal(quiz.sampleRows.length, 3);
  assert.equal(quiz.numericLeadingZeroRisk, true);
  assert.equal(other.columns.nonQuizColumns.length, 3);
  assert.equal(empty.dataRowCount, 0);
  assert.doesNotMatch(JSON.stringify(report.sheets), /Chan|personal name|583723/);
  const plain = await inspectMentiWorkbook(bytes, { redactSamples: false });
  assert.equal(plain.sheets[0].sampleRows[2][1], 'Chan');
  const { entries, warnings } = await extractQuizRows(bytes, { mapping: report.mappingTemplate });
  assert.deepEqual(entries[0], { voterKey: '001', rawCode: valid, rawScore: 750, correctCount: 1, sourceRow: 3 });
  assert.equal(entries[1].rawCode, '12345');
  assert.equal(entries[3].rawScore, null);
  assert.match(warnings.join(), /numericLeadingZeroRisk/);
});

const split = {
  Scores: [['Voter', 'Points'], ['02', 500], ['01', 1000]],
  Answers: [['Voter', 'Alias', 'Q1', 'Question 2', 'Q3 Multiple Choice'],
    ['01', codes[0], 'a', ' B ', 'warmup'], ['02', valid, ' A ', 'BB', 'warmup']],
};
const answerKey = { Q1: 'a', 'Question 2': 'b' };

test('join by exact voter key in reversed order, never infer C or include warm-up', async () => {
  const bytes = await fixture(split);
  const report = await inspectMentiWorkbook(bytes);
  assert.equal(report.verdict, 'GO');
  assert.deepEqual(report.mappingTemplate.questionColumns, Object.keys(answerKey));
  await assert.rejects(extractQuizRows(bytes), { code: 'MISSING_ANSWER_KEY' });
  await assert.rejects(extractQuizRows(bytes, { answerKey: { Q1: 'A' } }), { code: 'MISSING_ANSWER_KEY' });
  const { entries, sheetsUsed } = await extractQuizRows(bytes, { answerKey });
  assert.deepEqual(sheetsUsed, ['Scores', 'Answers']);
  assert.deepEqual(entries.map(r => [r.rawCode, r.correctCount]), [[valid,1], [codes[0],2]]);
  assert.equal(entries[0].answers['Question 2'], 'BB');
});

test('empty, reused, missing and whitespace-mismatched keys stop joins', async () => {
  for (const key of ['', '01', '2', '02 ']) {
    const rows = structuredClone(split);
    rows.Answers[2][0] = key;
    const bytes = await fixture(rows);
    const report = await inspectMentiWorkbook(bytes);
    assert.equal(report.verdict, 'NO_GO');
    await assert.rejects(extractQuizRows(bytes, { mapping: report.mappingTemplate, answerKey }), /voter key/);
  }
  // Single-sheet exports must also reject duplicate voterKey unconditionally.
  const singleDup = await fixture({
    Quiz: [headers, ['same-key', valid, 800, 1], ['same-key', codes[0], 700, 1]],
  });
  const dupReport = await inspectMentiWorkbook(singleDup);
  assert.equal(dupReport.verdict, 'NO_GO');
  await assert.rejects(extractQuizRows(singleDup, { mapping: dupReport.mappingTemplate }), { code: 'DUPLICATE_KEY' });
  // Auto-detected questionColumns length is validated when questionCount is supplied.
  const splitBytes = await fixture(split);
  await assert.rejects(extractQuizRows(splitBytes, { answerKey, questionCount: 6 }), { code: 'QUESTION_COUNT_MISMATCH' });
});

test('duplicate headers block either mapped sheet, even outside scored columns', async () => {
  for (const name of Object.keys(split)) {
    const rows = structuredClone(split);
    rows[name][0].push('Extra', ' extra ');
    const bytes = await fixture(rows);
    const report = await inspectMentiWorkbook(bytes);
    assert.equal(report.verdict, 'NEEDS_MAPPING');
    await assert.rejects(extractQuizRows(bytes, { mapping: report.mappingTemplate, answerKey }), { code: 'DUPLICATE_HEADER' });
    await assert.rejects(extractQuizRows(bytes), { code: 'DUPLICATE_HEADER' });
  }
});

test('explicit mapping handles arbitrary headers and rejects missing C evidence', async () => {
  const bytes = await fixture({ Data: [['Key', '代號', '分', '題'], ['x', valid, 800, ' 米 ']] });
  const mapping = { scoreSheet: 'Data', voterKeyColumn: 'Key', nicknameColumn: '代號', rawScoreColumn: '分' };
  await assert.rejects(extractQuizRows(bytes, { mapping }), { code: 'MISSING_ANSWER_KEY' });
  const result = await extractQuizRows(bytes, { mapping: { ...mapping, questionColumns: ['題'], answerKey: { 題: '米' } } });
  assert.equal(result.entries[0].correctCount, 1);
});

test('ambiguous scores require mapping, missing keys or nickname or score cannot pass', async () => {
  const bytes = await fixture({ Quiz: [['ID','Name','Score','Points','Correct'], ['p',valid,500,900,1]] });
  assert.equal((await inspectMentiWorkbook(bytes)).verdict, 'NEEDS_MAPPING');
  for (const missing of [0,1,2]) {
    const rows = [headers, ['v',valid,500,1]].map(row => row.filter((_,i) => i !== missing));
    const report = await inspectMentiWorkbook(await fixture({ Quiz: rows }));
    assert.equal(report.verdict, 'NO_GO');
    assert.match(report.warnings.join(), /native leaderboard/);
  }
});

test('empty columns, empty sheets and broken split-sheet evidence never produce GO', async () => {
  for (const rows of [[headers], [headers, ['p', '', 500, 1]], [headers, ['p', valid, '', 1]],
    [headers, ['p', valid, 500, '']]]) {
    assert.equal((await inspectMentiWorkbook(await fixture({ Quiz: rows }))).verdict, 'NO_GO');
  }
  const broken = await fixture({
    Scores: [['ID', 'Name', 'Score'], ['01', valid, 500]],
    Answers: [['ID', 'Correct'], ['1', 1]],
  });
  assert.equal((await inspectMentiWorkbook(broken)).verdict, 'NO_GO');
});

test('file-backed 700-player replay with different voter column names retains scores and SHA', async t => {
  const path = join(dir, 'replay.xlsx');
  await writeFile(path, await fixture({
    Scores: [['Player ID', 'Nickname', 'Score'], ...codes.map((code,i) => [String(i), code, i % 2 ? 750 : 1500])],
    Responses: [['Participant ID', 'Correct Count'], ...codes.map((_,i) => [String(i), i % 2 ? 1 : 2]).reverse()],
  }));
  const report = await inspectMentiWorkbook(path);
  assert.equal(report.verdict, 'GO');
  const auto = await extractQuizRows(path);
  const manual = await extractQuizRows(path, { mapping: report.mappingTemplate });
  assert.equal(auto.sha256, report.sha256);
  assert.deepEqual(auto.entries, manual.entries);
  assert.equal(rankQuizEntries(auto.entries).ranked.length, 700);
  t.diagnostic(`Synthetic XLSX, 700 players: ${report.parseMs.toFixed(1)} ms to parse`);
});

const script = fileURLToPath(new URL('../scripts/p0a-inspect-menti-xlsx.mjs', import.meta.url));
function cli(expected, ...args) {
  // Capture to a temporary file so Windows runners need no named pipes.
  const log = join(dir, 'cli.log');
  const fd = openSync(log, 'w');
  let result;
  try {
    result = spawnSync(process.execPath, [script, ...args], { stdio: ['ignore', fd, fd] });
  } finally {
    closeSync(fd);
  }
  if (result.error) throw result.error;
  const output = readFileSync(log, 'utf8');
  assert.equal(result.status, expected, output);
  return output;
}

test('CLI reports scores independently of code validity and writes a redacted JSON report', async () => {
  const path = join(dir, 'demo.xlsx');
  const out = join(dir, 'report.json');
  await writeFile(path, await fixture({ Quiz: [headers, ['p',invalid,123,1], ['q',valid,500,1], ['r',valid,600,1]] }));
  const json = cli(0, path, '--json', '--out', out, '--questions', '3', '--weight', '20');
  const report = JSON.parse(json);
  assert.doesNotMatch(JSON.stringify(report.sheets), /58372/);
  assert.equal(report.rowChecks, undefined);
  assert.deepEqual(report, JSON.parse(await readFile(out, 'utf8')));
  assert.equal(report.checks.invalidCodes, 1);
  assert.equal(report.checks.duplicateRows, 2);
  assert.equal(report.checks.outOfRangeScores, 1);
  assert.equal(report.config.questionCount, 3);
  assert.equal(report.config.speedWeight, 20);
});

test('CLI accepts confirmed mapping and answer key, flags incomplete checks', async () => {
  const path = join(dir, 'split.xlsx');
  const mapping = join(dir, 'mapping.json');
  const key = join(dir, 'key.json');
  await writeFile(path, await fixture(split));
  const first = JSON.parse(cli(0, path, '--json'));
  assert.equal(first.checks, null);
  assert.match(first.nextSteps, /answer-key/);
  await writeFile(mapping, JSON.stringify(first.mappingTemplate));
  await writeFile(key, JSON.stringify(answerKey));
  const next = JSON.parse(cli(0, path, '--mapping', mapping, '--answer-key', key, '--no-redact', '--json'));
  assert.equal(next.checks.qualified, 2);
  assert.equal(next.sha256, first.sha256);
  assert.match(JSON.stringify(next.sheets), /583723/);
  assert.deepEqual(next.rowChecks[0], { sourceRow: 2, correctCount: 1, rawScore: 500, displayScore: '85.00', reason: 'OK' });
});

test('CLI differentiates NO_GO, NEEDS_MAPPING and file/argument errors', async () => {
  const path = join(dir, 'unusable.xlsx');
  await writeFile(path, await fixture({ Poll: [['Name'], ['person']] }));
  assert.match(cli(2, path), /Verdict: NO_GO/);
  await writeFile(path, await fixture({ Quiz: [['ID','Name','Score','Points','Correct'], ['p',valid,500,900,1]] }));
  assert.match(cli(0, path), /Verdict: NEEDS_MAPPING/);
  cli(1, path, '--weight', '11');
  cli(1, join(dir, 'does-not-exist.xlsx'));
  cli(1, path, '--out', path);
});
