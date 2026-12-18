import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import nativeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStore } from '../server/store.mjs';
import { computePoolRevision, createQuizService } from '../server/quizService.mjs';
import { createDownloadsWatcher } from '../server/downloadsWatcher.mjs';
import { computeDammDigit } from '../src/scoring/codeCheck.js';

const codes = ['10000', '10001', '10002', '10003'].map(n => n + computeDammDigit(n));
const invalid = codes[0].slice(0, 5) + ((Number(codes[0][5]) + 1) % 10);
const buffer = Buffer.from('workbook');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const reject = (promise, code, status = 400) => assert.rejects(promise, { code, status });

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'quiz-hardening-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createStore(path.join(root, 'data'));
  await store.ready;
  await store.write('roster', { locked: true, participants: codes.map(gameCode => ({
    gameCode, name: 'Private', department: 'Secret', teamId: 'red', tableNo: 1,
    participantId: 'FFT-1', isGuest: false, eligible: true,
  })) });
  const events = [];
  const parser = {
    entries: [2, 3, 0, 1].map(i => ({
      rawCode: codes[i], rawScore: [950, 800, 800, 600][i], correctCount: 1, voterKey: 'secret',
    })),
    calls: 0,
  };
  const quiz = createQuizService({ store, onProjection: event => events.push(event),
    extractQuizRowsImpl: async source => {
      const bytes = typeof source === 'string' ? await fs.readFile(source) : source;
      parser.calls++;
      return { sha256: hash(bytes), usedCorrectCountColumn: true, entries: parser.entries };
    } });
  const writes = t.mock.method(store, 'write');
  const audit = () => fs.readFile(path.join(store.dir, 'audit.ndjson'), 'utf8');
  const snapshot = async () => ({
    state: await store.read('quiz'), lines: await audit(), writes: writes.mock.callCount(), events: events.length,
  });
  return { root, store, quiz, parser, events, snapshot, audit };
}

test('settings enforce scalar limits, plain records, allowed mapping fields and bounded drafts', async t => {
  const { quiz, snapshot } = await fixture(t);
  const long = 'a'.repeat(201);
  const many = Array.from({ length: 201 }, (_, i) => String(i));
  const before = await snapshot();
  for (const patch of [
    null, [], new Date(), Object.create({}), { questionCount: 201 }, { questionCount: 1e12 },
    { topN: 10001 }, { prizeCount: 1001 }, { prizeCount: 1e12 }, { downloadsDir: 'a'.repeat(501) },
    ...['__proto__', 'constructor', 'prototype'].flatMap(key => {
      const bad = { [key]: 'x' };
      return [bad, { mapping: bad }, { answerKey: bad }, { mapping: { answerKey: bad } }];
    }),
    ...[new Map(), { unknown: 'x' }, { scoreSheet: 1 }, { answersSheet: '' }, { nicknameColumn: long },
      { rawScoreColumn: 'a\0' }, ...['a', [1], [''], ['a', 'a'], [long], ['\0'], many]
        .map(questionColumns => ({ questionColumns }))].map(mapping => ({ mapping })),
    ...[[], new Date(), { '': 'a' }, { [long]: '' }, { '\0': '' }, { a: long }, { a: '\0' }, { a: 2 },
      Object.fromEntries(many.map(key => [key, '']))].flatMap(answerKey => [{ answerKey }, { mapping: { answerKey } }]),
  ]) await reject(quiz.updateSettings(patch), 'QUIZ_SETTINGS_INVALID');
  await reject(quiz.updateSettings({ downloadsDir: 'a\0' }), 'WATCH_DIR_INVALID');
  assert.deepEqual(await snapshot(), before);
  await quiz.updateSettings({ questionCount: 200, topN: 10000, prizeCount: 1000,
    mapping: { questionColumns: many.slice(1), answerKey: { first: '' } },
    answerKey: Object.assign(Object.create(null), { first: '' }) });
});

test('imports check metadata, bytes and disk sizes before parsing, then bound rows and hash history', async t => {
  const { quiz, store, parser, root } = await fixture(t);
  await reject(quiz.importXlsx({ source: 'other', buffer }), 'QUIZ_IMPORT_SOURCE_INVALID');
  for (const input of [undefined, { buffer: null }, { buffer: [] }, { buffer: Buffer.alloc(0) },
    { filePath: root }, { filePath: 1 }, { filePath: ' ' }, { filePath: 'a\0' },
    ...[1, 'a\0', 'a'.repeat(261)].map(fileName => ({ buffer, fileName }))]) {
    await reject(quiz.importXlsx(input), 'QUIZ_XLSX_INVALID', 422);
  }
  const size = 15 * 1024 * 1024 + 1;
  const filePath = path.join(root, 'large.xlsx');
  await fs.writeFile(filePath, '');
  await reject(quiz.importXlsx({ filePath }), 'QUIZ_XLSX_INVALID', 422);
  await fs.truncate(filePath, size);
  await reject(quiz.importXlsx({ filePath }), 'BODY_TOO_LARGE', 413);
  await reject(quiz.importXlsx({ buffer: Buffer.alloc(size) }), 'BODY_TOO_LARGE', 413);
  assert.equal(parser.calls, 0);
  const entries = parser.entries;
  for (parser.entries of [null, Array(10001)]) {
    await assert.rejects(quiz.importXlsx({ buffer }), {
      code: 'QUIZ_XLSX_INVALID', status: 422, reason: 'TOO_MANY_ROWS',
    });
  }
  parser.entries = entries;
  const importedHashes = [hash(buffer), ...Array.from({ length: 500 }, (_, i) => String(i))];
  await store.write('quiz', { ...await store.read('quiz'), importedHashes });
  const { state } = await quiz.importXlsx({ buffer, fileName: '   ...xlsx' });
  assert.equal(state.lastImport.savedFile, hash(buffer).slice(0, 12) + '-quiz.xlsx');
  assert.deepEqual(await fs.readFile(store.importPath(state.lastImport.savedFile)), buffer);
  assert.deepEqual(state.importedHashes, [...importedHashes.slice(-499), hash(buffer)]);
});

test('pool revision tracks scoring inputs and ordered qualification independently of admin metadata', async t => {
  const { quiz, store, root } = await fixture(t);
  assert.equal((await quiz.getAdminState()).poolRevision, null);
  assert.equal(computePoolRevision(await store.read('quiz')), null);
  const mapping = { scoreSheet: 'Scores', questionColumns: ['Q1', 'Q2'] };
  const answerKey = { Q1: 'A', Q2: 'B' };
  assert.equal((await quiz.updateSettings({ questionCount: 2, mapping, answerKey })).poolRevision, null);
  const { state } = await quiz.importXlsx({ buffer });
  const revision = state.poolRevision;
  assert.match(revision, /^[a-f0-9]{64}$/);
  assert.equal((await quiz.getAdminState()).poolRevision, revision);
  assert.equal(computePoolRevision(state), revision);
  const stored = await store.read('quiz');
  assert.equal(computePoolRevision(stored), revision);
  assert.equal((await quiz.importXlsx({ buffer })).state.poolRevision, revision);
  assert.equal((await quiz.updateSettings({ downloadsDir: root })).poolRevision, revision);
  assert.equal((await quiz.updateSettings({
    mapping: { questionColumns: ['Q1', 'Q2'], scoreSheet: 'Scores' }, answerKey: { Q2: 'B', Q1: 'A' },
  })).poolRevision, revision);

  for (const patch of [{ topN: 1 }, { speedWeight: 30 }, { rankMode: 'lexicographic' }, { prizeCount: 1 },
    { mapping: { ...mapping, questionColumns: ['Q2', 'Q1'] } }, { answerKey: { ...answerKey, Q1: 'C' } }]) {
    assert.notEqual(computePoolRevision({ ...stored, settings: { ...stored.settings, ...patch } }), revision);
  }
  for (const field of ['code', 'rank', 'displayScore', 'correctCount', 'rawScore']) {
    const changed = structuredClone(stored);
    changed.qualifiedTopN[0][field] = field === 'code' ? codes[3] : 9999;
    assert.notEqual(computePoolRevision(changed), revision, field);
  }
  const roster = await store.read('roster');
  roster.participants[0].eligible = false;
  await store.write('roster', roster);
  const rescored = (await quiz.importXlsx({ buffer })).state;
  assert.notEqual(rescored.lastImport.rosterSha256, state.lastImport.rosterSha256);
  assert.notEqual(rescored.poolRevision, revision);
  const other = await quiz.importXlsx({ buffer: Buffer.from('other workbook') });
  assert.notEqual(other.state.poolRevision, rescored.poolRevision);
});

test('A-F07 rejects stale pool locks before and after another console locks the same workbook', async t => {
  const { quiz, snapshot } = await fixture(t);
  await reject(quiz.lockRanking('A', undefined, 'bad'), 'QUIZ_IMPORT_REQUIRED', 409);
  const { state } = await quiz.importXlsx({ buffer });
  const { lastImport: { sha256: sha }, poolRevision: stale } = state;
  const { poolRevision: fresh } = await quiz.updateSettings({ topN: 1 }, 'console-B');
  const before = await snapshot();
  assert.equal(before.state.lastImport.sha256, sha);
  assert.equal(before.state.rankingLocked, false);
  assert.notEqual(fresh, stale);
  assert.equal(fresh, computePoolRevision(before.state));
  for (const args of [[sha, stale], [undefined, stale], [{ expectedPoolRevision: stale }],
    [{ expectedSha256: sha, expectedPoolRevision: stale }], [sha, null], [sha, 123], [sha, ''], [sha, 'bad']]) {
    await reject(quiz.lockRanking('console-A', ...args), 'QUIZ_POOL_CHANGED', 409);
  }
  for (const invalidSha of [null, 123, {}, 'wrong']) {
    await reject(quiz.lockRanking('console-A', invalidSha, stale), 'QUIZ_IMPORT_CHANGED', 409);
  }
  assert.deepEqual(await snapshot(), before);

  const locked = await quiz.lockRanking('console-B', { expectedSha256: sha, expectedPoolRevision: fresh });
  assert.equal(locked.poolRevision, fresh);
  const after = await snapshot();
  assert.equal(after.state.rankingLocked, true);
  assert.equal(after.state.rankingPoolRevision, fresh);
  const locks = after.lines.trim().split('\n').map(line => JSON.parse(line))
    .filter(entry => entry.action === 'QUIZ_LOCK_RANKING');
  assert.equal(locks.length, 1);
  assert.equal(locks[0].details.poolRevision, fresh);
  await reject(quiz.lockRanking('console-A', sha, stale), 'QUIZ_POOL_CHANGED', 409);
  await quiz.lockRanking('console-B', sha, fresh);
  await quiz.lockRanking('console-A', sha);
  assert.deepEqual(await snapshot(), after);
  const view = await quiz.getPublicProjectionState();
  assert.deepEqual(Object.keys(view), ['stageView', 'rankingLocked', 'settingsSummary', 'stats', 'top10', 'winners']);
  assert.doesNotMatch(JSON.stringify(view), /poolRevision|sha256|Private|Secret|answerKey|downloadsDir/i);
});

test('SHA-only lock still accepts the same workbook after a settings change', async t => {
  const { quiz } = await fixture(t);
  const { state } = await quiz.importXlsx({ buffer });
  const { poolRevision } = await quiz.updateSettings({ speedWeight: 30 });
  assert.notEqual(poolRevision, state.poolRevision);
  const locked = await quiz.lockRanking('console-A', state.lastImport.sha256);
  assert.equal(locked.rankingPoolRevision, poolRevision);
});

test('locks, tied qualification, corrupt pools, unique draw and claims preserve persisted transitions', async t => {
  const { quiz, store, snapshot } = await fixture(t);
  await quiz.updateSettings({ topN: 2 });
  const lock = await quiz.lockSettings();
  let before = await snapshot();
  assert.deepEqual(await quiz.lockSettings(), lock);
  assert.deepEqual(await snapshot(), before);
  const { state } = await quiz.importXlsx({ buffer });
  assert.deepEqual(state.qualifiedTopN.map(r => [r.code, r.rank]), [[codes[0], 1], [codes[1], 2], [codes[2], 2]]);
  for (const expected of [null, 123, 'stale']) await reject(quiz.lockRanking('A', expected), 'QUIZ_IMPORT_CHANGED', 409);
  await quiz.lockRanking('A', hash(buffer));
  before = await snapshot();
  await quiz.lockRanking();
  for (const count of [1001, 0, -1, 1.5]) await reject(quiz.drawWinners({ count }), 'QUIZ_DRAW_COUNT_INVALID');
  assert.deepEqual(await snapshot(), before);
  const locked = before.state;
  for (const code of [codes[0], invalid, null]) {
    const bad = structuredClone(locked);
    bad.qualifiedTopN[1].code = code;
    await store.write('quiz', bad);
    before = await snapshot();
    await reject(quiz.drawWinners(), 'QUIZ_STATE_CORRUPT', 500);
    assert.deepEqual(await snapshot(), before);
  }
  await store.write('quiz', { ...locked, lastImport: null, settingsLocked: false });
  await reject(quiz.drawWinners(), 'QUIZ_IMPORT_REQUIRED', 409);
  await reject(quiz.updateSettings({ topN: 1 }), 'QUIZ_SETTINGS_LOCKED', 409);
  await store.write('quiz', locked);
  const { winners } = await quiz.drawWinners();
  assert.deepEqual(winners.map(w => w.code).sort(), codes.slice(0, 3));
  before = await snapshot();
  await reject(quiz.drawWinners(), 'QUIZ_ALREADY_DRAWN', 409);
  await reject(quiz.claimPrize(), 'INVALID_GAME_CODE');
  for (const gameCode of [[codes[0]], {}, invalid, 1.5, NaN]) await reject(quiz.claimPrize({ gameCode }), 'INVALID_GAME_CODE');
  await reject(quiz.claimPrize({ gameCode: codes[3] }), 'WINNER_NOT_FOUND', 404);
  assert.deepEqual(await snapshot(), before);
  await quiz.claimPrize({ gameCode: Number(codes[0]), actor: 'first' });
  before = await snapshot();
  await reject(quiz.claimPrize({ gameCode: codes[0], actor: 'second' }), 'ALREADY_CLAIMED', 409);
  assert.deepEqual(await snapshot(), before);
});

test('projection allowlists public fields and translates corrupt storage to UNSAFE_PROJECTION', async t => {
  const { quiz, store, root } = await fixture(t);
  await quiz.updateSettings({ downloadsDir: root, answerKey: { q: 'secret' } });
  await quiz.importXlsx({ buffer });
  await quiz.lockRanking();
  const { winners } = await quiz.drawWinners();
  await quiz.claimPrize({ gameCode: winners[0].code, actor: 'secret' });
  const view = await quiz.getPublicProjectionState();
  const keys = (value, expected) => assert.deepEqual(Object.keys(value).sort(), expected.split(' ').sort());
  keys(view, 'stageView rankingLocked settingsSummary stats top10 winners');
  keys(view.settingsSummary, 'questionCount sessionBlocks speedWeight rankMode topN prizeCount');
  keys(view.stats, 'totalValid qualifiedCount cutoffRank cutoffScoreDisplay');
  for (const row of view.top10) keys(row, 'rank codeGrouped displayScore correctCount');
  for (const row of view.winners) keys(row, 'order codeGrouped rank displayScore claimed');
  assert.deepEqual(view.winners.map(w => w.claimed), [true, false, false]);
  assert.doesNotMatch(JSON.stringify(view), /secret|private|FFT-|voterKey|claimedBy|rawScore|score500|quarantined/i);
  const state = await store.read('quiz');
  let bad;
  t.mock.method(store, 'read', async () => bad);
  for (const corrupt of [
    () => null, () => 'bad',
    ...['settings', 'ranked', 'qualifiedTopN', 'winners'].map(key => s => ({ ...s, [key]: null })),
    ...[{ questionCount: 201 }, { questionCount: 0 }, { topN: 0 }, { topN: 10001 }, { sessionBlocks: 3 },
      { speedWeight: -5 }, { speedWeight: 4 }, { speedWeight: 55 }, { prizeCount: 0 }, { prizeCount: 1001 }]
      .map(patch => s => ({ ...s, settings: { ...s.settings, ...patch } })),
    ...[undefined, 1, ' ', {}].map(claimedAt => s => { s.winners[0].claimedAt = claimedAt; }),
    s => { s.winners[1].code = s.winners[0].code; },
    s => { s.winners[1].order = 3; },
    s => { s.winners[0].code = invalid; },
    s => { s.ranked[0] = null; },
    s => { s.ranked[0].rank = 3; },
    s => { s.ranked[1].code = s.ranked[0].code; },
    s => { s.ranked[0].code = 'broken'; },
    s => { s.qualifiedTopN.push(s.ranked[0]); },
    ...['voterKey', 'claimedBy', 'actor', 'answerKey', 'downloadsDir', 'tableNo', 'teamId', 'isGuest',
      'eligible', 'tier', 'pool', '頭獎', '特等獎', '一等獎', '二等獎', '三等獎', '大獎', '小獎']
      .map(token => s => { s.cutoffScoreDisplay = token; }),
  ]) {
    bad = structuredClone(state);
    const replacement = corrupt(bad);
    if (replacement !== undefined) bad = replacement;
    quiz.invalidateProjectionCache();
    await reject(quiz.getPublicProjectionState(), 'UNSAFE_PROJECTION', 500);
    assert.equal(quiz.getCachedProjectionState(), null);
  }
});

test('EPERM leaves no quiz changes, ghost audits, stale cache, events or orphan uploads and retries work', async t => {
  const { quiz, store, snapshot, audit } = await fixture(t);
  async function retry(operation, actions, inspectFailure) {
    await quiz.getPublicProjectionState();
    const before = await snapshot();
    store.write.mock.mockImplementationOnce(async name => {
      assert.equal(name, 'quiz');
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    });
    await assert.rejects(operation(), { code: 'EPERM' });
    assert.equal(quiz.getCachedProjectionState(), null);
    assert.deepEqual(await snapshot(), { ...before, writes: before.writes + 1 });
    await inspectFailure?.();
    const result = await operation();
    assert.deepEqual((await audit()).slice(before.lines.length).trim().split('\n').map(line => JSON.parse(line).action), actions);
    assert.equal((await snapshot()).events, before.events + 1);
    return result;
  }
  await retry(() => quiz.updateSettings({ topN: 2 }), ['QUIZ_SETTINGS']);
  await retry(() => quiz.setStageView('draw'), ['QUIZ_STAGE_VIEW']);
  await retry(() => quiz.importXlsx({ buffer }), ['QUIZ_IMPORT'], async () => {
    assert.deepEqual(await fs.readdir(path.join(store.dir, 'imports')), []);
  });
  await retry(() => quiz.lockRanking(), ['QUIZ_LOCK_SETTINGS', 'QUIZ_LOCK_RANKING']);
  const before = await snapshot();
  await quiz.lockRanking();
  assert.deepEqual(await snapshot(), before);
  const { winners } = await retry(() => quiz.drawWinners(), ['QUIZ_DRAW']);
  const { winner } = await retry(() => quiz.claimPrize({ gameCode: winners[0].code }), ['QUIZ_CLAIM']);
  assert.ok(winner.claimedAt);
});

test('failed settings lock is retryable and rollback never removes existing or committed files', async t => {
  const { quiz, store, snapshot } = await fixture(t);
  const denied = async () => { throw Object.assign(new Error(), { code: 'EPERM' }); };
  const before = await snapshot();
  store.write.mock.mockImplementationOnce(denied);
  await assert.rejects(quiz.lockSettings(), { code: 'EPERM' });
  assert.deepEqual(await snapshot(), { ...before, writes: before.writes + 1 });
  await quiz.lockSettings();
  const name = hash(buffer).slice(0, 12) + '-quiz.xlsx';
  await store.saveImport(name, buffer);
  store.write.mock.mockImplementationOnce(denied);
  await assert.rejects(quiz.importXlsx({ buffer }), { code: 'EPERM' });
  assert.deepEqual(await fs.readFile(store.importPath(name)), buffer);
  t.mock.method(store, 'audit', denied);
  await assert.rejects(quiz.importXlsx({ buffer, fileName: 'new.xlsx' }), { code: 'EPERM' });
  const { lastImport } = await store.read('quiz');
  assert.notEqual(lastImport.savedFile, name);
  assert.deepEqual(await fs.readFile(store.importPath(lastImport.savedFile)), buffer);
});

test('projection cache preserves exact quiz reads across successful and failed writes', async t => {
  const { quiz, store } = await fixture(t);
  const read = t.mock.method(store, 'read');
  async function check(expected) {
    const view = await quiz.getPublicProjectionState();
    assert.equal(read.mock.calls.filter(call => call.arguments[0] === 'quiz').length, expected);
    return view;
  }
  await check(1);
  await check(1);
  await quiz.setStageView('race');
  await check(2);
  await quiz.updateSettings({ prizeCount: 4 });
  (await check(3)).settingsSummary.prizeCount = 999;
  assert.equal((await check(3)).settingsSummary.prizeCount, 4);
  await quiz.lockSettings();
  await check(4);
  quiz.invalidateProjectionCache();
  await check(5);
  store.write.mock.mockImplementationOnce(() => { throw new Error('write failed'); });
  await assert.rejects(quiz.setStageView('draw'), /write failed/);
  assert.equal((await check(7)).stageView, 'race');
});

test('watcher evicts the oldest hash after 1000 distinct files and tolerates a throwing close', async t => {
  const { root } = await fixture(t);
  const seen = [];
  const watcher = createDownloadsWatcher({ settleMs: 0, pollIntervalMs: 60000,
    onFileReady: ({ buffer }) => seen.push(buffer.readUInt32LE()) });
  const info = { size: 4, mtimeMs: 1, isFile: () => true };
  const values = [...Array.from({ length: 1001 }, (_, i) => i), 1000, 0];
  const files = values.map((_, i) => ({ name: String(i).padStart(4, '0') + '.xlsx', isFile: () => true }));
  const close = t.mock.fn(() => { throw new Error('closed'); });
  const mocks = [
    t.mock.method(nativeFs, 'watch', () => ({ on() {}, close })),
    t.mock.method(fs, 'readdir', async () => files),
    t.mock.method(fs, 'lstat', async () => info),
    t.mock.method(fs, 'open', async file => ({
      stat: async () => info,
      async readFile() {
        const bytes = Buffer.alloc(4);
        bytes.writeUInt32LE(values[Number(path.basename(file, '.xlsx'))]);
        return bytes;
      },
      async close() {},
    })),
  ];
  syncBuiltinESMExports();
  try {
    await watcher.start(root);
    await watcher.stop();
    await watcher.stop();
    assert.equal(close.mock.callCount(), 1);
    assert.deepEqual(seen, [...values.slice(0, 1001), 0]);
  } finally {
    await watcher.stop();
    for (const method of mocks) method.mock.restore();
    syncBuiltinESMExports();
  }
});

test('watcher rejects unsafe paths, checks opened size and mtime before reading and closes every handle', async t => {
  const { root } = await fixture(t);
  const dir = path.join(root, 'downloads');
  await fs.mkdir(dir);
  const seen = [];
  const watcher = createDownloadsWatcher({ settleMs: 0, pollIntervalMs: 60000, maxFileBytes: 4,
    onFileReady: ({ fileName }) => seen.push(fileName) });
  const link = path.join(root, 'link');
  await fs.symlink(dir, link, 'junction');
  for (const input of [link, dir + '\0', dir + '\n', dir + '\r', 'a'.repeat(501)]) {
    await reject(watcher.start(input), 'WATCH_DIR_INVALID');
  }
  const files = ['large', 'changed', 'time', 'ok', 'link', 'oversize'];
  for (const file of files) await fs.writeFile(path.join(dir, file + '.xlsx'), file === 'oversize' ? '12345' : 'abc');
  const reads = [], closed = [];
  const open = fs.open;
  const readdir = fs.readdir;
  // Emulate a file symlink even on Windows without symlink creation privileges.
  const listing = t.mock.method(fs, 'readdir', async (...args) => (await readdir(...args)).map(entry =>
    entry.name === 'link.xlsx' ? { name: entry.name, isFile: () => false, isSymbolicLink: () => true } : entry));
  const opening = t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    const name = path.basename(args[0], '.xlsx');
    return {
      async stat() {
        const info = await handle.stat();
        if (name === 'large') info.size = 5;
        if (name === 'changed') info.size = 2;
        if (name === 'time') info.mtimeMs++;
        return info;
      },
      readFile() { reads.push(name); return handle.readFile(); },
      close() { closed.push(name); return handle.close(); },
    };
  });
  syncBuiltinESMExports();
  try {
    await watcher.start(dir);
    assert.deepEqual(seen, ['ok.xlsx']);
    assert.deepEqual(reads, ['ok']);
    assert.deepEqual(closed.sort(), ['changed', 'large', 'ok', 'time']);
    assert.equal((await watcher.stop()).running, false);
    assert.equal((await watcher.stop()).running, false);
  } finally {
    await watcher.stop();
    opening.mock.restore();
    listing.mock.restore();
    syncBuiltinESMExports();
  }
});
