import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import ExcelJS from 'exceljs';
import { createInteractionApp } from '../server/app.mjs';
import { createQuizService } from '../server/quizService.mjs';
import { createDownloadsWatcher } from '../server/downloadsWatcher.mjs';
import { createStore } from '../server/store.mjs';
import { computeDammDigit, formatGroupedCode } from '../src/scoring/codeCheck.js';
import { createBackup, verifyBackup, purgeData } from '../scripts/interactionBackup.mjs';

function code(index) {
  const payload = String(10000 + index);
  return payload + computeDammDigit(payload);
}
const header = ['Voter ID', 'Nickname', 'Score', 'Correct answers'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function waitUntil(check, { timeoutMs = 5000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    const value = await check();
    if (value) return value;
    if (performance.now() >= deadline) {
      assert.fail(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await delay(intervalMs);
  }
}

async function setup(t, count = 10) {
  const root = await mkdtemp(path.join(tmpdir(), 'interaction-quiz-'));
  const downloads = path.join(root, 'Downloads');
  const store = createStore(path.join(root, 'data'));
  let server, app;
  const cleanups = [];
  const onCleanup = fn => cleanups.push(fn);
  t.after(async () => {
    const errors = [];
    async function attempt(fn) {
      try {
        await fn();
      } catch (error) {
        errors.push(error);
      }
    }
    for (const cleanup of cleanups.reverse()) await attempt(cleanup);
    await attempt(() => app?.locals.close());
    if (server?.listening) {
      await attempt(() => server.closeAllConnections?.());
      await attempt(() => new Promise(resolve => server.close(resolve)));
    }
    await attempt(() => t.mock?.reset?.());
    await attempt(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));
    if (errors.length) throw errors[0];
  });
  await mkdir(downloads);
  await store.ready;
  const participants = Array.from({ length: count }, (_, i) => ({
    gameCode: code(i), name: '<script>Secret-' + i + '</script>', department: 'Private',
    participantId: 'FFT-' + i, teamId: 'red', tableNo: '2', isGuest: i === 2, eligible: i !== 2,
  }));
  // Keep schemaVersion and lock the roster: a participant-only write preserves the unlocked init state.
  await store.write('roster', { ...await store.read('roster'), locked: true, participants });
  const quiz = createQuizService({ store });
  async function book(rows, headers = header) {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Scores');
    sheet.addRow(headers);
    rows.forEach((r, i) => sheet.addRow(['GST-' + i, ...r]));
    const filePath = path.join(root, randomUUID() + '.xlsx');
    await workbook.xlsx.writeFile(filePath);
    return { filePath, buffer: await readFile(filePath), fileName: 'results.xlsx' };
  }
  async function serve() {
    app = createInteractionApp({ store, watcherOptions: { pollIntervalMs: 25, settleMs: 40 } });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    async function request(route, body, status = 200, method = body ? 'POST' : 'GET') {
      const response = await fetch(url + '/api/interaction/' + route, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const json = await response.json();
      assert.equal(response.status, status, route + ' ' + json.error);
      return json;
    }
    return { request, url, server, app };
  }
  return { root, downloads, store, quiz, book, serve, onCleanup };
}

test('setup stops resources in reverse order before removing root and restores mocks', async t => {
  // Run the hook before node:test can automatically restore the mock.
  let teardown, root;
  const resource = { stop() {} };
  const original = resource.stop;
  const calls = [];
  try {
    const fixture = await setup({ mock: t.mock, after(fn) { teardown = fn; } });
    root = fixture.root;
    t.mock.method(resource, 'stop', async () => {
      assert.ok((await readdir(root)).includes('Downloads'));
      calls.push('stop');
    });
    fixture.onCleanup(() => calls.push('first registered'));
    fixture.onCleanup(() => resource.stop());
  } finally {
    await teardown?.();
  }
  assert.deepEqual(calls, ['stop', 'first registered']);
  assert.equal(resource.stop, original);
  await assert.rejects(readdir(root), { code: 'ENOENT' });
});

test('watcher and saved settings reject filesystem roots and repository ancestors', async t => {
  const { quiz, onCleanup } = await setup(t);
  const watcher = createDownloadsWatcher({ onFileReady: async () => {} });
  onCleanup(() => watcher.stop());
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  for (const downloadsDir of [path.parse(process.cwd()).root, path.dirname(repoRoot)]) {
    await assert.rejects(quiz.updateSettings({ downloadsDir }), { code: 'WATCH_DIR_INVALID' });
    await assert.rejects(watcher.start(downloadsDir), { code: 'WATCH_DIR_INVALID' });
  }
  assert.equal(watcher.status().running, false);
  assert.equal((await quiz.getAdminState()).settings.downloadsDir, '');
});

test('corrupt and invalid workbooks leave no orphaned copies', async t => {
  const { store, quiz, book } = await setup(t);
  const invalid = await book([[code(1), 800, 1, 800]], [...header, 'Score']);
  for (const file of [invalid, { buffer: Buffer.from('not a workbook') }]) {
    await assert.rejects(quiz.importXlsx(file), { code: 'QUIZ_XLSX_INVALID', status: 422 });
    assert.deepEqual(await readdir(path.join(store.dir, 'imports')), []);
    assert.deepEqual((await store.read('quiz')).importedHashes, []);
  }
});

test('settings validate boundaries, equality crossover, independent modes and persisted lock', async t => {
  const { quiz, store, downloads } = await setup(t);
  const initial = await quiz.getAdminState();
  assert.equal(initial.validation.crossoverWarning, null);
  for (const bad of [{ questionCount: 0 }, { sessionBlocks: 3 }, { speedWeight: 17 }, { speedWeight: 55 },
    { rankMode: 'random' }, { topN: 0 }, { minCorrect: 0 }, { prizeCount: 1.5 }, { allowGuests: 1 },
    { downloadsDir: process.cwd() }, { mapping: [] }]) {
    await assert.rejects(quiz.updateSettings(bad), { status: 400 });
  }
  assert.deepEqual(await quiz.getAdminState(), initial);
  const patch = { questionCount: 5, speedWeight: 20, sessionBlocks: 2, downloadsDir: downloads };
  assert.match((await quiz.updateSettings(patch)).validation.crossoverWarning, /=/);
  assert.match((await quiz.updateSettings({ questionCount: 6 })).validation.crossoverWarning, />/);
  assert.equal((await quiz.updateSettings({ rankMode: 'lexicographic' })).validation.crossoverWarning, null);
  await quiz.lockSettings('operator');
  await assert.rejects(createQuizService({ store }).updateSettings({ topN: 1 }), { code: 'QUIZ_SETTINGS_LOCKED' });
  await assert.rejects(quiz.lockRanking(), { status: 409 });
  await assert.rejects(quiz.drawWinners(), { status: 409 });
  await assert.rejects(quiz.setStageView('invalid'), { status: 400 });
});

test('raw copy, full quarantine audit, dual gates, deduplication and failed schema rollback', async t => {
  const { quiz, book, store } = await setup(t);
  await quiz.updateSettings({ allowGuests: false, allowIneligible: false });
  const file = await book([
    [code(0), 950, 1], [formatGroupedCode(code(0)), 900, 1], [code(2), 600, 1], [code(3), 0, 0],
    [code(4), 1001, 1], [code(100), 500, 1], ['<img onerror=bad>', 600, 1], [code(1), 800, 1],
  ]);
  const { state } = await quiz.importXlsx({ ...file, fileName: '../../報表?.XLSX', actor: 'desk' });
  assert.equal(state.lastImport.sha256, hash(file.buffer));
  assert.ok(state.lastImport.parseMs >= 0);
  assert.deepEqual(await readFile(store.importPath(state.lastImport.savedFile)), file.buffer);
  assert.deepEqual(state.quarantined.map(q => q.reason), ['DUPLICATE_CODE', 'DUPLICATE_CODE',
    'GUEST_EXCLUDED', 'BELOW_MIN_CORRECT', 'OUT_OF_RANGE_SCORE', 'UNPAIRED_CODE', 'NON_DIGITS']);
  assert.equal(state.ranked[0].name, '<script>Secret-1</script>');
  assert.equal(state.ranked[0].score500, 47000);
  const auditPath = path.join(store.dir, 'audit.ndjson');
  const audit = await readFile(auditPath, 'utf8');
  const record = JSON.parse(audit.trim().split('\n').at(-1));
  assert.equal(record.action, 'QUIZ_IMPORT');
  assert.equal(record.details.quarantined[1].sourceRow, 3);
  assert.equal(record.details.quarantined[1].reason, 'DUPLICATE_CODE');
  assert.ok((await quiz.importXlsx({ filePath: file.filePath })).duplicateFile);
  const broken = await book([[code(1), 600, 1, 600]], [...header, 'Score']);
  await assert.rejects(quiz.importXlsx(broken), { status: 422, code: 'QUIZ_XLSX_INVALID', reason: 'DUPLICATE_HEADER' });
  await assert.rejects(quiz.importXlsx({ buffer: Buffer.from('corrupt') }), { status: 422 });
  assert.deepEqual(await quiz.getAdminState(), state);
  assert.deepEqual(await readdir(path.join(store.dir, 'imports')), [state.lastImport.savedFile]);
  assert.equal(await readFile(auditPath, 'utf8'), audit);
  await quiz.updateSettings({ allowGuests: true });
  assert.equal((await quiz.getAdminState()).quarantined[2].reason, 'INELIGIBLE_EXCLUDED');
  await quiz.updateSettings({ allowIneligible: true });
  assert.equal((await quiz.getAdminState()).ranked.length, 2);
});

test('answer key scoring and zero qualifying entries prevent a draw', async t => {
  const { quiz, book } = await setup(t);
  const mapping = { scoreSheet: 'Scores', voterKeyColumn: 'Key', nicknameColumn: 'Alias',
    rawScoreColumn: 'S', questionColumns: ['First', 'Second'] };
  await quiz.updateSettings({ mapping, answerKey: { First: 'A', Second: 'B' }, questionCount: 2 });
  const file = await book([[code(1), 0, 'B', 'A']], ['Key', 'Alias', 'S', 'First', 'Second']);
  assert.equal((await quiz.importXlsx(file)).state.quarantined[0].reason, 'BELOW_MIN_CORRECT');
  await quiz.lockRanking();
  await assert.rejects(quiz.drawWinners(), { code: 'NO_QUALIFIED_ENTRANTS' });
});

test('700 players, ties through rank 53, exact scores, serialized draw and claim survive restart', async t => {
  const { quiz, book, store } = await setup(t, 700);
  const rows = Array.from({ length: 700 }, (_, i) => [code(i), 6000 - (i >= 49 && i < 53 ? 49 : i), 6]);
  const file = await book(rows);
  const { state } = await quiz.importXlsx(file);
  t.diagnostic('700 entrants parsed in ' + state.lastImport.parseMs.toFixed(1) + ' ms');
  assert.equal(state.ranked.length, 700);
  assert.equal(state.cutoffRank, 50);
  assert.equal(state.qualifiedTopN.length, 53);
  assert.equal(state.cutoffScoreDisplay, '598.53');
  await quiz.updateSettings({ questionCount: 8, sessionBlocks: 2, rankMode: 'lexicographic', speedWeight: 10 });
  await quiz.lockRanking('host');
  await assert.rejects(quiz.importXlsx(file), { code: 'QUIZ_RANKING_LOCKED' });
  await assert.rejects(quiz.updateSettings({ prizeCount: 1 }), { code: 'QUIZ_SETTINGS_LOCKED' });
  await assert.rejects(quiz.drawWinners({ count: 0 }), { status: 400 });
  const draws = await Promise.allSettled([quiz.drawWinners({ count: 80 }), quiz.drawWinners()]);
  assert.equal(draws[1].reason.code, 'QUIZ_ALREADY_DRAWN');
  const { winners } = draws[0].value;
  assert.equal(winners.length, 53);
  assert.deepEqual(new Set(winners.map(w => w.code)), new Set(rows.slice(0, 53).map(r => r[0])));
  const other = createQuizService({ store: createStore(store.dir) });
  await assert.rejects(other.drawWinners(), { code: 'QUIZ_ALREADY_DRAWN' });
  await assert.rejects(other.claimPrize({ gameCode: code(699) }), { status: 404 });
  const claim = { gameCode: formatGroupedCode(winners[0].code), actor: 'Ann' };
  const claims = await Promise.allSettled([other.claimPrize(claim), quiz.claimPrize(claim)]);
  assert.equal(claims[0].value.winner.claimedBy, 'Ann');
  assert.equal(claims[1].reason.code, 'ALREADY_CLAIMED');
  assert.equal((await store.read('quiz')).winners[0].claimedBy, 'Ann');
  const audit = await readFile(path.join(store.dir, 'audit.ndjson'), 'utf8');
  for (const action of ['QUIZ_DRAW', 'QUIZ_CLAIM', 'QUIZ_LOCK_SETTINGS', 'QUIZ_LOCK_RANKING']) {
    assert.equal(audit.split(action).length, 2);
  }
});

test('watcher tracks stability across writes, ignores temporary files, deduplicates and stops', async t => {
  const { downloads, book, onCleanup } = await setup(t);
  const events = [];
  const watcher = createDownloadsWatcher({ onFileReady: async file => events.push(file), pollIntervalMs: 60000, settleMs: 70 });
  onCleanup(() => watcher.stop());
  for (const invalid of [process.cwd(), '', path.join(downloads, 'missing')]) {
    await assert.rejects(watcher.start(invalid), { code: 'WATCH_DIR_INVALID' });
  }
  const { buffer } = await book([[code(1), 600, 1]]);
  for (const name of ['a.xlsx.crdownload', 'b.xlsx.part', 'c.tmp', '~$d.xlsx', '.hidden.xlsx']) {
    await writeFile(path.join(downloads, name), buffer);
  }
  const dest = path.join(downloads, 'result.XLSX');
  await writeFile(dest, '');
  await watcher.start(downloads);
  await writeFile(dest, buffer.subarray(0, 100));
  await watcher.scanNow();
  await writeFile(dest, buffer);
  await watcher.scanNow();
  assert.equal(events.length, 0);
  await waitUntil(async () => {
    await watcher.scanNow();
    return events.length === 1;
  }, { timeoutMs: 3000, intervalMs: 15, label: 'initial workbook settle' });
  assert.equal(events[0].sha256, hash(buffer));
  assert.equal(events[0].fileName, 'result.XLSX');
  await writeFile(path.join(downloads, 'duplicate.xlsx'), buffer);
  await watcher.scanNow();
  const sentinel = await book([[code(2), 700, 1]]);
  await writeFile(path.join(downloads, 'after-duplicate.xlsx'), sentinel.buffer);
  await waitUntil(async () => {
    await watcher.scanNow();
    return events.length === 2;
  }, { timeoutMs: 3000, intervalMs: 15, label: 'post-duplicate sentinel settle' });
  await watcher.stop();
  assert.deepEqual(events.map(e => e.fileName), ['result.XLSX', 'after-duplicate.xlsx']);
  assert.equal(events[1].sha256, hash(sentinel.buffer));
  assert.equal(watcher.status().running, false);
});

test('backup includes quiz and raw copy, detects tampering and purges all quiz artifacts', async t => {
  const { root, quiz, book, store } = await setup(t);
  const { state } = await quiz.importXlsx(await book([[code(1), 789, 1]]));
  const backup = path.join(root, 'backup');
  const manifest = await createBackup(store.dir, backup);
  const names = manifest.files.map(f => f.name);
  const raw = 'imports/' + state.lastImport.savedFile;
  assert.ok(names.includes(raw) && names.includes('quiz.json') && names.includes('quiz.json.bak'));
  assert.ok((await verifyBackup(backup)).ok);
  await writeFile(path.join(backup, raw), 'changed');
  await assert.rejects(verifyBackup(backup), { code: 'CHECKSUM_MISMATCH' });
  const { receipt } = await purgeData(store.dir, 'owner');
  assert.deepEqual(await readdir(store.dir), ['purge-receipt.json']);
  assert.ok(JSON.parse(await readFile(receipt, 'utf8')).deletedFiles.includes(raw));
});

function checkPublic(snapshot) {
  assert.doesNotMatch(JSON.stringify(snapshot), /name|department|participantId|ticket_?no|FFT-|SPT-|GST-|Secret|Private|token|voterKey|claimedBy|actor|answerKey|downloadsDir/i);
  assert.deepEqual(Object.keys(snapshot), ['stageView', 'rankingLocked', 'settingsSummary', 'stats', 'top10', 'winners', 'race', 'audio']);
  for (const entry of snapshot.top10) {
    assert.deepEqual(Object.keys(entry), ['rank', 'codeGrouped', 'displayScore', 'correctCount']);
    assert.match(entry.codeGrouped, /^\d{3} \d{3}$/);
  }
  for (const entry of snapshot.winners) {
    assert.deepEqual(Object.keys(entry), ['order', 'codeGrouped', 'rank', 'displayScore', 'claimed']);
  }
}

test('HTTP settings, upload, lock, draw and claim publish only safe SSE snapshots and close live streams', async t => {
  const { serve, book, store, onCleanup } = await setup(t, 15);
  const { request, url, server, app } = await serve();
  const html = await fetch(url + '/projection.html');
  assert.match(await html.text(), /id="raceStage"/);
  assert.match(html.headers.get('content-security-policy'), /default-src 'self'/);
  const events = await fetch(url + '/api/interaction/events', { signal: AbortSignal.timeout(10000) });
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  onCleanup(() => reader.cancel().catch(() => {}));
  assert.match(events.headers.get('content-type'), /text\/event-stream/);
  let pending = '';
  async function next() {
    while (!pending.includes('\n\n')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      pending += value;
    }
    const end = pending.indexOf('\n\n');
    const frame = pending.slice(0, end);
    pending = pending.slice(end + 2);
    assert.match(frame, /^event: projection\ndata: /);
    const snapshot = JSON.parse(frame.split('\ndata: ')[1]);
    checkPublic(snapshot);
    assert.deepEqual(snapshot, await request('public/projection'));
    return snapshot;
  }
  assert.equal((await next()).stageView, 'standby');
  await request('quiz/settings', { speedWeight: 3 }, 400, 'PUT');
  const settings = await request('quiz/settings', { speedWeight: 20, prizeCount: 2 }, 200, 'PUT');
  assert.ok(settings.validation.crossoverWarning);
  await next();
  await request('quiz/settings/lock', {});
  await next();
  assert.equal((await request('quiz/settings', { topN: 1 }, 409, 'PUT')).error, 'QUIZ_SETTINGS_LOCKED');
  await request('quiz/import', { base64: 'YWJj' }, 422);
  const { buffer } = await book(Array.from({ length: 15 }, (_, i) => [code(i), 800 + i, 1]));
  const upload = { base64: buffer.toString('base64'), fileName: 'FFT-secret.xlsx', actor: 'SPT-secret' };
  await request('quiz/import', upload);
  const leaders = await next();
  assert.equal(leaders.top10.length, 10);
  assert.equal(leaders.stats.qualifiedCount, 15);
  assert.ok((await request('quiz/import', upload)).duplicateFile);
  await request('quiz/stage', { view: 'leaderboard' });
  assert.equal((await next()).stageView, 'leaderboard');
  const stale = await request('quiz/ranking/lock', { expectedSha256: 'old' }, 409);
  assert.equal(stale.error, 'QUIZ_IMPORT_CHANGED');
  await request('quiz/ranking/lock', { expectedSha256: hash(buffer) });
  assert.equal((await next()).rankingLocked, true);
  await request('quiz/import', upload, 409);
  const { winners } = await request('quiz/draw', {});
  assert.equal(winners.length, 2);
  assert.notEqual(winners[0].code, winners[1].code);
  assert.deepEqual((await store.read('quiz')).winners, winners);
  assert.equal((await next()).winners[0].claimed, false);
  await request('quiz/draw', {}, 409);
  await request('quiz/stage', { view: 'draw' });
  assert.equal((await next()).stageView, 'draw');
  const claim = { gameCode: winners[0].code, actor: 'SPT-secret' };
  await request('quiz/claim', claim);
  assert.equal((await next()).winners[0].claimed, true);
  await request('quiz/claim', claim, 409);
  const admin = await request('quiz/state');
  assert.equal(admin.winners[0].department, 'Private');
  assert.equal(admin.winners[0].claimedBy, claim.actor);
  await request('quiz/stage', { view: 'race' });
  assert.equal((await next()).stageView, 'race');
  await new Promise(resolve => server.close(resolve));
  assert.equal((await reader.read()).done, true);
  await app.locals.close();
});

test('Downloads HTTP watcher sees completed rename, imports once, and honors persisted manual hashes', async t => {
  const { downloads, book, serve, quiz, store } = await setup(t);
  const first = await book([[code(1), 800, 1]]);
  await quiz.importXlsx(first);
  const second = await book([[code(1), 950, 1]]);
  const { request, app } = await serve();
  await request('quiz/settings', { downloadsDir: downloads }, 200, 'PUT');
  await request('quiz/settings/lock', {});
  await request('quiz/watcher/start', { dirPath: process.cwd() }, 400);
  assert.ok((await request('quiz/watcher/start', {})).running);
  const temp = path.join(downloads, 'download.xlsx.crdownload');
  await writeFile(temp, second.buffer);
  await writeFile(path.join(downloads, 'already.xlsx'), first.buffer);
  await request('quiz/watcher/scan', {});
  await rename(temp, path.join(downloads, 'download.xlsx'));
  await waitUntil(async () => (await store.read('quiz')).importedHashes.length >= 2,
    { timeoutMs: 5000, intervalMs: 25, label: 'watcher import after rename' });
  const result = await request('quiz/state');
  assert.equal(result.lastImport.source, 'watcher');
  assert.deepEqual(result.importedHashes, [hash(first.buffer), hash(second.buffer)]);
  assert.equal(result.ranked[0].rawScore, 950);
  assert.equal((await readdir(path.join(store.dir, 'imports'))).length, 2);
  assert.equal((await request('quiz/watcher/stop', {})).running, false);
  await request('quiz/watcher/start', {});
  await app.locals.close();
  assert.equal(app.locals.downloadsWatcher.status().running, false);
});

test('destroyed sockets and throwing SSE writes do not break subsequent clients or committed changes', async t => {
  const { serve, store, onCleanup } = await setup(t);
  const { request, server, url } = await serve();
  const responses = [];
  server.prependListener('request', (req, res) => {
    if (req.url.endsWith('/events')) responses.push(res);
  });
  async function connect() {
    const res = await fetch(url + '/api/interaction/events', { signal: AbortSignal.timeout(5000) });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    onCleanup(() => reader.cancel().catch(() => {}));
    assert.match((await reader.read()).value, /"stageView":"standby"/);
    return reader;
  }
  await connect();
  await connect();
  const healthy = await connect();
  responses[0].socket.destroy();
  let attempts = 0;
  responses[1].write = () => { attempts++; throw new Error('disconnected'); };
  for (const view of ['leaderboard', 'standby']) {
    await request('quiz/stage', { view });
    assert.equal((await store.read('quiz')).stageView, view);
    assert.ok((await healthy.read()).value.includes('"stageView":"' + view + '"'));
  }
  assert.equal(attempts, 1);
});

// Exercise the actual console event handlers with a minimal DOM and a controlled SSE source.
async function consoleHarness() {
  const nodes = {};
  const get = id => nodes[id] ??= { children: [], dataset: {}, replaceChildren() {} };
  const inputs = get('quizRules').elements = {
    questionCount: { value: '5' }, speedWeight: { value: '20' }, rankMode: { value: 'weighted' }, minCorrect: {},
  };
  const events = {};
  const context = {
    document: { getElementById: get, querySelectorAll: () => [] },
    EventSource: class { addEventListener(name, listener) { events[name] = listener; } },
    setInterval() {},
    async fetch(url) {
      if (url.endsWith('/config')) return new Promise(() => {});
      assert.ok(url.endsWith('/quiz/state'));
      return { ok: true, json: () => ({ settings: {}, watcherStatus: {}, rankingLocked: true,
        winners: [], ranked: [], qualifiedTopN: [], quarantined: [] }) };
    },
  };
  runInNewContext(await readFile(new URL('../web/console.js', import.meta.url), 'utf8'), context);
  return { get, inputs, events, context };
}

test('crossover banner follows live mode changes, equality and finite numeric inputs', async () => {
  const { get, inputs } = await consoleHarness();
  for (const [mode, hidden] of [['weighted', false], ['lexicographic', true], ['weighted', false]]) {
    inputs.rankMode.value = mode;
    inputs.rankMode.onchange();
    assert.equal(get('crossover').hidden, hidden);
  }
  for (const [q, w] of [['bad', '20'], ['5', 'NaN'], ['Infinity', '20'], ['6', '15'], ['6', '20']]) {
    inputs.questionCount.value = q;
    inputs.speedWeight.value = w;
    get('quizRules').oninput();
    assert.equal(get('crossover').hidden, !(q === '6' && w === '20'));
  }
});

test('successful and failed SSE refreshes preserve the operator notice', async () => {
  const { get, events, context } = await consoleHarness();
  const notice = get('notice');
  notice.textContent = 'Confirmed';
  notice.hidden = false;
  await events.projection();
  assert.equal(get('rankStatus').textContent, '已鎖榜');
  assert.equal(notice.textContent, 'Confirmed');
  context.fetch = async () => { throw new Error('offline'); };
  await events.projection();
  assert.match(get('watchStatus').textContent, /更新失敗/);
  assert.equal(notice.textContent, 'Confirmed');
  assert.equal(notice.hidden, false);
});

test('public projection rejects malformed stored fields even outside the roster', async t => {
  const { quiz, store } = await setup(t);
  const state = await store.read('quiz');
  for (const value of ['FFT-secret', 'unrecognized value', { name: 'private' }]) {
    await store.write('quiz', { ...state, cutoffScoreDisplay: value });
    await assert.rejects(quiz.getPublicProjectionState(), { code: 'UNSAFE_PROJECTION' });
  }
});

test('manual re-import recovers an earlier workbook before lock while watcher keeps hash dedupe and auto-detected questionCount is enforced', async t => {
  const { quiz, book } = await setup(t);
  const realFile = await book([[code(1), 900, 1]]);
  const accidentalFile = await book([[code(2), 500, 1]]);
  assert.equal((await quiz.importXlsx({ ...realFile, source: 'manual' })).duplicateFile, false);
  assert.equal((await quiz.importXlsx({ ...accidentalFile, source: 'watcher' })).duplicateFile, false);
  assert.equal((await quiz.getAdminState()).ranked[0].code, code(2));
  // Watcher still deduplicates realFile, while manual upload restores realFile before rankingLocked.
  assert.equal((await quiz.importXlsx({ ...realFile, source: 'watcher' })).duplicateFile, true);
  const restored = await quiz.importXlsx({ ...realFile, source: 'manual' });
  assert.equal(restored.duplicateFile, false);
  assert.equal(restored.state.ranked[0].code, code(1));
  assert.equal((await quiz.importXlsx({ ...realFile, source: 'manual' })).duplicateFile, true);

  // Auto-detected questionColumns length must match questionCount (default 6).
  await quiz.updateSettings({ answerKey: { Q1: 'A', Q2: 'B' }, questionCount: 6 });
  const twoQuestionBook = await book([[code(1), 800, 'A', 'B']], ['Voter ID', 'Nickname', 'Score', 'Q1', 'Q2']);
  await assert.rejects(quiz.importXlsx(twoQuestionBook), { code: 'QUIZ_XLSX_INVALID', status: 422 });
});
