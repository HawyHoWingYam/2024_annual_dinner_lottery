import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { runInNewContext } from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import ExcelJS from 'exceljs';
import { computeDammDigit } from '../src/scoring/codeCheck.js';
import { extractQuizRows } from '../src/scoring/mentiXlsx.js';
import worker, { RaceRoom } from '../cloud/src/worker.js';
import { TEAM_IDS } from '../cloud/src/hmac.js';
import { RaceCore } from '../cloud/src/raceCore.js';
import { createStore } from '../server/store.mjs';
import { createRaceService } from '../server/raceService.mjs';
import { createInteractionApp } from '../server/app.mjs';
import { createGameAudioController } from '../web/gameAudio.js';
import { createBackup, verifyBackup, purgeData } from '../scripts/interactionBackup.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'race-a3-'));
  const store = createStore(join(root, 'data'));
  let time = 100000;
  const options = { store, now: () => time };
  const tick = ms => { time += ms; };
  const services = [];
  async function service(extra) {
    const race = createRaceService({ ...options, ...extra });
    services.push(race);
    await race.ready;
    return race;
  }
  t.after(async () => {
    for (const s of services) await s.close();
    await rm(root, { recursive: true, force: true });
  });
  await store.ready;
  return { store, root, tick, options, service, services };
}

function checkSafe(value) {
  assert.doesNotMatch(JSON.stringify(value),
    /seatNonce|participantId|name|adminBearerSecret|playerHmacSecret|private-value|staff-only|actor|lastConflict/i);
}
function checkPublic(view) {
  checkSafe(view);
  assert.deepEqual(Object.keys(view).sort(), [
    'sourceMode', 'fallbackMode', 'connected', 'roundId', 'mode', 'state', 'countdownMs', 'durationMs',
    'graceMs', 'startAt', 'endAt', 'sealAt', 'serverNow', 'teams', 'coopTotal', 'coopTarget',
    'coopUnlocked', 'chargeTarget', 'sealedResult', 'lastCue', 'batchIntervalMs',
  ].sort());
  assert.deepEqual(view.teams.map(t => t.teamId), TEAM_IDS);
  if (view.state !== 'PUBLISHED') assert.equal(view.sealedResult, null);
}

for (const mode of ['race', 'charge', 'coop']) {
  test('offline ' + mode + ' covers all six batches, cue ordering, seal gate and immutable history', async t => {
    const { service, store, tick } = await fixture(t);
    const cues = [];
    const race = await service({ onProjection(view) {
      checkPublic(view);
      if (view.lastCue && cues.at(-1)?.seq !== view.lastCue.seq) cues.push(view.lastCue);
    } });
    const options = { mode, chargeTarget: 1, coopTarget: 1, minTeamDenom: 4, opId: 'test-' + mode };
    const lobby = await race.createRound(options);
    assert.equal(lobby.state, 'LOBBY');
    assert.equal((await race.createRound(options)).roundId, lobby.roundId);
    await assert.rejects(race.abort({ opId: options.opId }), { code: 'OP_ID_REUSED' });
    await assert.rejects(race.startCountdown(), { code: 'ZERO_TEAM_BLOCKED' });
    await assert.rejects(race.publish(), { code: 'INVALID_STATE' });
    await assert.rejects(race.setSourceMode('cloud'), { code: 'ROUND_ACTIVE' });
    await race.populate({ perTeam: 3 });
    tick(20000);
    const started = await race.startCountdown();
    assert.ok(started.teams.every(team => team.activeCount === 3 && team.denom === 4));
    for (const ms of [5000, 8000, 5000, 5000, 5000, 2000, 3000, 2000, 2500]) {
      tick(ms);
      await race.refresh();
    }
    const pending = race.getPublicRaceView();
    assert.equal(pending.state, 'SETTLING');
    assert.ok(pending.teams.every(row => row.reachedSeq === 1 && row.checkpointTotals[6] > row.checkpointTotals[5]));
    assert.equal(race.getAdminState().telemetry.wsMessagesIn, 108);
    tick(500);
    await race.refresh();
    assert.equal(race.getPublicRaceView().state, 'SEALED');
    assert.equal(race.getPublicRaceView().sealedResult, null);
    const result = await race.publish({ opId: 'pub' });
    assert.equal(result.sealedResult.ranking.length, mode === 'coop' ? 0 : 6);
    if (mode === 'charge') assert.ok(result.sealedResult.ranking.every(r => r.rank === 1));
    assert.equal(result.history.length, 1);
    result.history[0].winners.push('tampered');
    await race.publish({ opId: 'pub' });
    assert.deepEqual(cues.filter(c => c.id !== 'leader_change').map(c => c.id),
      ['countdown', 'start', 'final_sprint', 'settling', ...(mode === 'coop' ? [] : ['winner']), 'coop_unlock']);
    assert.ok(cues.every((cue, i) => !i || cues[i - 1].seq < cue.seq));
    await race.reset();
    assert.equal(race.getAdminState().state, 'IDLE');
    const saved = await store.read('race');
    assert.equal(saved.history.length, 1);
    assert.ok(!saved.history[0].winners.includes('tampered'));
    assert.equal((await readFile(join(store.dir, 'audit.ndjson'), 'utf8')).match(/RACE_PUBLISHED/g).length, 1);
  });
}

test('guarded fallback abort, no simulated taps when disabled, restart, backup verification and purge', async t => {
  const { service, store, tick, root } = await fixture(t);
  assert.deepEqual(await store.read('race'), {
    schemaVersion: 1, sourceMode: 'local-sim', fallbackMode: 'none', lastSnapshot: null, history: [],
  });
  const first = await service();
  await first.createRound();
  await first.populate({ autoTap: false });
  await first.startCountdown();
  tick(30000);
  await first.refresh();
  assert.equal(first.getPublicRaceView().coopTotal, 0);
  await assert.rejects(first.setFallbackMode('other'), { code: 'INVALID_FALLBACK' });
  await assert.rejects(first.setFallbackMode('menti-100-points'), { code: 'ROUND_ACTIVE' });
  await first.setFallbackMode('menti-100-points', 'staff-only', true);
  await first.close();
  const next = await service();
  assert.equal(next.getPublicRaceView().fallbackMode, 'menti-100-points');
  assert.equal(next.getPublicRaceView().state, 'ABORTED');
  assert.equal(next.getAdminState().history.length, 1);
  await next.setFallbackMode('offline-easter-egg');
  await next.setFallbackMode('none');
  await next.close();
  const actions = await readFile(join(store.dir, 'audit.ndjson'), 'utf8');
  assert.match(actions, /RACE_ABORTED/);
  assert.match(actions, /RACE_FALLBACK/);
  const out = join(root, 'backup');
  const { files } = await createBackup(store.dir, out);
  for (const file of ['race.json', 'race.json.bak']) assert.ok(files.some(entry => entry.name === file));
  assert.ok((await verifyBackup(out)).ok);
  await writeFile(join(out, 'race.json'), '{}');
  await assert.rejects(verifyBackup(out), { code: 'CHECKSUM_MISMATCH' });
  await assert.rejects(purgeData(store.dir, 'owner', join(store.dir, 'race.json')), { code: 'INVALID_RECEIPT_PATH' });
  await purgeData(store.dir, 'owner');
  assert.deepEqual(await readdir(store.dir), ['purge-receipt.json']);
});

async function http(t, quizOptions, appOptions) {
  const f = await fixture(t);
  const app = createInteractionApp({ ...appOptions, store: f.store, raceOptions: f.options, quizOptions });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  f.services.push({ async close() {
    await app.locals.close();
    await new Promise(resolve => server.close(resolve));
  } });
  const url = 'http://127.0.0.1:' + server.address().port;
  const base = url + '/api/interaction/';
  async function request(route, body, status = 200) {
    const response = await fetch(base + route, body && {
      method: route === 'race/cloud-config' ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, actor: 'staff-only' }),
    });
    const json = await response.json();
    checkSafe(json);
    assert.equal(response.status, status, JSON.stringify(json));
    return json;
  }
  return { ...f, url, base, app, server, request };
}

async function sseFixture(t, maxSseBufferedBytes) {
  const { app, server, base } = await http(t, undefined, { maxSseClients: 2, maxSseBufferedBytes });
  const responses = [];
  server.prependListener('request', (req, res) => {
    if (req.url.endsWith('/events')) responses.push(res);
  });
  const open = () => fetch(base + 'events', { signal: AbortSignal.timeout(5000) });
  async function connect() {
    const response = await open();
    assert.equal(response.status, 200);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    assert.match((await reader.read()).value, /event: projection/);
    return { reader, res: responses.at(-1) };
  }
  return { app, open, connect };
}

async function withQueuedEvents({ app, store, server, base }, whileQueued) {
  await Promise.all([app.locals.raceService.ready, app.locals.audioService.ready]);
  const { withLock } = store;
  const queued = Promise.withResolvers();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
  let response, registration;
  await withLock(async () => {
    // Observe the actual enqueue, before the registration callback can run.
    store.withLock = fn => {
      store.withLock = withLock;
      registration = withLock(fn);
      queued.resolve();
      return registration;
    };
    try {
      let res;
      server.prependOnceListener('request', (req, response) => { res = response; });
      response = fetch(base + 'events', { signal });
      await Promise.race([
        queued.promise,
        response.then(() => assert.fail('events responded before the lock was released')),
      ]);
      await whileQueued(controller, res);
    } finally {
      store.withLock = withLock;
    }
  });
  await registration;
  return response;
}

test('SSE skips projection when a queued client disconnects before the store unlocks', async t => {
  const fixture = await http(t);
  const projection = t.mock.method(fixture.app.locals.quizService, 'getPublicProjectionState');
  await assert.rejects(withQueuedEvents(fixture, async (controller, res) => {
    const closed = once(res, 'close', { signal: AbortSignal.timeout(5000) });
    controller.abort();
    await closed;
  }), { name: 'AbortError' });
  assert.equal(projection.mock.callCount(), 0);
});

test('SSE ends a queued request without a projection when shutdown starts under the lock', async t => {
  const fixture = await http(t);
  const { app, server } = fixture;
  let closing;
  const response = await withQueuedEvents(fixture, () => {
    closing = app.locals.close();
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
  await closing;
  const closed = once(server, 'close', { signal: AbortSignal.timeout(5000) });
  server.close();
  await closed;
});

test('SSE rejects excess clients with a retry delay and releases the slot on disconnect', async t => {
  const { open, connect } = await sseFixture(t);
  const first = await connect();
  await connect();
  const rejected = await open();
  assert.equal(rejected.status, 503);
  assert.equal(rejected.headers.get('retry-after'), '5');
  assert.deepEqual(await rejected.json(), { ok: false, error: 'TOO_MANY_CLIENTS', code: 'TOO_MANY_CLIENTS' });
  const closed = once(first.res, 'close', { signal: AbortSignal.timeout(5000) });
  await first.reader.cancel();
  await closed;
  await connect();
});

test('SSE keeps drained clients and evicts stalled or over-budget clients', async t => {
  const { app, connect } = await sseFixture(t, 512);
  // Keep the quiz events small enough to exercise the 512-byte budget.
  app.locals.raceService.getPublicRaceView = () => ({});
  app.locals.audioService.getPublicAudioView = () => ({});
  const healthy = await connect();
  const stalled = await connect();
  const broadcast = view => app.locals.quizService.setStageView(view, 'staff');
  const write = healthy.res.write;
  healthy.res.write = function (message) {
    this.write = write;
    write.call(this, message);
    return false;
  };
  let attempts = 0;
  stalled.res.write = () => { attempts++; return false; };
  await broadcast('leaderboard');
  assert.equal(stalled.res.destroyed, false);
  assert.equal(attempts, 1);
  healthy.res.emit('drain');
  assert.match((await healthy.reader.read()).value, /"stageView":"leaderboard"/);
  await broadcast('standby');
  assert.equal(stalled.res.destroyed, true);
  assert.equal(attempts, 1);
  assert.match((await healthy.reader.read()).value, /"stageView":"standby"/);

  const replacement = await connect();
  Object.defineProperty(replacement.res, 'writableLength', { value: 513 });
  await broadcast('leaderboard');
  assert.equal(replacement.res.destroyed, true);
  assert.match((await healthy.reader.read()).value, /"stageView":"leaderboard"/);

  const overflow = await connect();
  overflow.res.write = () => {
    Object.defineProperty(overflow.res, 'writableLength', { value: 513 });
    return false;
  };
  await broadcast('standby');
  assert.equal(overflow.res.destroyed, true);
  assert.match((await healthy.reader.read()).value, /"stageView":"standby"/);
});

test('card reissue rejects pending and unacknowledged cards before reading config or secrets', async t => {
  const { app, store, request } = await http(t);
  await Promise.all([app.locals.raceService.ready, app.locals.audioService.ready]);
  const gameCode = '10000' + computeDammDigit('10000');
  const { read } = store;
  const reads = [];
  store.read = key => {
    if (key === 'secrets' || key === 'config') reads.push(key);
    return read(key);
  };
  for (const [fields, code] of [
    [{ pendingReissue: { opId: 'op-1', targetVer: 2 } }, 'PENDING_CLOUD_REVOKE'],
    [{}, 'REISSUE_NOT_ACKED'],
  ]) {
    await store.write('roster', { participants: [{ gameCode, ...fields }] });
    assert.deepEqual(await request('cards/reissue/' + gameCode, undefined, 409), { ok: false, error: code, code });
    assert.deepEqual(reads, []);
  }
});

async function quizWorkbook(score = 4000) {
  const participants = ['10000', '10001'].map(prefix => ({
    gameCode: prefix + computeDammDigit(prefix), isGuest: false, eligible: true,
  }));
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Scores');
  sheet.addRow(['Voter ID', 'Nickname', 'Score', 'Correct answers']);
  participants.forEach((p, i) => sheet.addRow(['v' + i, p.gameCode, score - i, 5]));
  return { participants, buffer: await book.xlsx.writeBuffer() };
}

test('quiz locks and draws require the scored eligibility roster, including after manual re-import', async t => {
  const { app, store } = await http(t);
  const quiz = app.locals.quizService;
  const { participants, buffer } = await quizWorkbook();
  const roster = { locked: false, participants };
  await store.write('roster', roster);
  await quiz.updateSettings({ allowGuests: false });
  await quiz.importXlsx({ buffer });
  const unlocked = { code: 'ROSTER_NOT_LOCKED', status: 409 };
  const changed = { code: 'QUIZ_ROSTER_CHANGED', status: 409 };
  await assert.rejects(quiz.lockRanking(), unlocked);
  participants[0].isGuest = true;
  roster.locked = true;
  await store.write('roster', roster);
  await assert.rejects(quiz.lockRanking(), changed);
  const result = await quiz.importXlsx({ buffer });
  assert.equal(result.duplicateFile, false);
  assert.equal(result.state.quarantined[0].reason, 'GUEST_EXCLUDED');
  assert.deepEqual(result.state.qualifiedTopN.map(p => p.code), [participants[1].gameCode]);
  participants[1].checkedIn = true;
  await store.write('roster', { ...roster, participants: [...participants].reverse() });
  assert.equal((await quiz.importXlsx({ buffer })).duplicateFile, true);
  const locked = await quiz.lockRanking();
  assert.equal(locked.rankingRosterSha256, result.state.lastImport.rosterSha256);
  await store.write('roster', { ...roster, locked: false });
  await assert.rejects(quiz.drawWinners(), unlocked);
  participants[1].isGuest = true;
  await store.write('roster', roster);
  await assert.rejects(quiz.drawWinners(), changed);
  participants[1].isGuest = false;
  participants.push({ gameCode: '10002' + computeDammDigit('10002'), isGuest: false, eligible: true });
  await store.write('roster', roster);
  const { winners } = await quiz.drawWinners();
  assert.deepEqual(winners.map(w => w.code), [participants[1].gameCode]);
});

test('emergency stop reaches SSE during parsing, a held store lock and a corrupt cold quiz', async t => {
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const { app, store, base } = await http(t, {
    async extractQuizRowsImpl(...args) {
      started.resolve();
      await resume.promise;
      return extractQuizRows(...args);
    },
  });
  const quiz = app.locals.quizService;
  const { participants, buffer } = await quizWorkbook();
  await store.write('roster', { participants });
  await app.locals.audioService.updateSettings({ enabled: true });
  const signal = AbortSignal.timeout(8000);
  const events = await fetch(base + 'events', { signal });
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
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
    assert.ok(frame.startsWith('event: projection\ndata: '));
    return JSON.parse(frame.split('data: ')[1]);
  }
  async function stop(seq) {
    const response = await fetch(base + 'audio/stop', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal,
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).stopSeq, seq);
    const { audio } = await next();
    assert.equal(audio.enabled, false);
    assert.equal(audio.stopSeq, seq);
  }
  const importing = quiz.importXlsx({ buffer });
  const release = Promise.withResolvers();
  const file = join(store.dir, 'quiz.json');
  const original = await readFile(file);
  try {
    assert.equal((await next()).audio.enabled, true);
    await Promise.race([started.promise, importing]);
    const acquired = Promise.withResolvers();
    store.withLock(() => {
      acquired.resolve();
      return release.promise;
    });
    await Promise.race([acquired.promise, sleep(2000, null, { ref: false }).then(() => assert.fail('parse held lock'))]);
    await stop(1);
    await writeFile(file, '{');
    quiz.invalidateProjectionCache();
    await stop(2);
  } finally {
    await writeFile(file, original);
    release.resolve();
    resume.resolve();
    await reader.cancel();
    await importing;
  }
  assert.equal((await importing).state.ranked.length, 2);
});

test('SSE race ticks and HTTP projections share the sanitized quiz cache', async t => {
  const { app, store, request, base, tick } = await http(t);
  const { quizService: quiz, raceService: race } = app.locals;
  const { read, write } = store;
  let reads = 0;
  store.read = key => {
    if (key === 'quiz') reads++;
    return read(key);
  };
  const events = await fetch(base + 'events', { signal: AbortSignal.timeout(8000) });
  try {
    assert.equal(events.status, 200);
    await request('public/projection');
    assert.equal(reads, 1);
    await race.createRound({ allowEmptyTeams: true });
    await race.startCountdown();
    for (let i = 0; i < 12; i++) {
      tick(500);
      await race.refresh();
      await request('public/projection');
    }
    assert.equal(reads, 1);
    await quiz.setStageView('race', 'staff');
    assert.equal((await request('public/projection')).stageView, 'race');
    assert.equal(reads, 2);
    await quiz.updateSettings({ prizeCount: 4 }, 'staff');
    const snapshot = await quiz.getPublicProjectionState();
    assert.equal(snapshot.settingsSummary.prizeCount, 4);
    snapshot.settingsSummary.prizeCount = 999;
    assert.equal((await request('public/projection')).settingsSummary.prizeCount, 4);
    assert.equal(reads, 3);
    await quiz.lockSettings('staff');
    await request('public/projection');
    assert.equal(reads, 4);
    quiz.invalidateProjectionCache();
    await request('public/projection');
    assert.equal(reads, 5);
    store.write = (key, state) => {
      if (key === 'quiz') throw new Error('write failed');
      return write(key, state);
    };
    await assert.rejects(quiz.setStageView('draw', 'staff'), /write failed/);
    assert.equal((await request('public/projection')).stageView, 'race');
    assert.equal(reads, 7);
  } finally {
    store.write = write;
    await events.body.cancel();
  }
});

test('a delayed cold read during a quiz write cannot replace the committed projection', async t => {
  const { app, store } = await http(t);
  const quiz = app.locals.quizService;
  const { read, write } = store;
  const gate = Promise.withResolvers();
  let pending;
  store.write = async (key, state) => {
    if (key === 'quiz') {
      const previous = await read(key);
      store.read = name => name === 'quiz' ? gate.promise.then(() => previous) : read(name);
      pending = quiz.getPublicProjectionState();
    }
    return write(key, state);
  };
  await quiz.setStageView('race', 'staff');
  gate.resolve();
  assert.equal((await pending).stageView, 'race');
  assert.equal((await quiz.getPublicProjectionState()).stageView, 'race');
});

test('invalidating a delayed cold projection retries against disk', async t => {
  const { app, store } = await http(t);
  const quiz = app.locals.quizService;
  const { read } = store;
  const previous = await read('quiz');
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  store.read = name => {
    if (name !== 'quiz') return read(name);
    store.read = read;
    started.resolve();
    return gate.promise;
  };
  quiz.invalidateProjectionCache();
  const pending = quiz.getPublicProjectionState();
  await started.promise;
  await store.write('quiz', { ...previous, stageView: 'race' });
  quiz.invalidateProjectionCache();
  gate.resolve(previous);
  assert.equal((await pending).stageView, 'race');
  assert.equal(quiz.getCachedProjectionState().stageView, 'race');
});

test('a slower import cannot overwrite a newer workbook after parsing', async t => {
  const slow = await quizWorkbook(), fast = await quizWorkbook(3500);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const { app, store } = await http(t, {
    async extractQuizRowsImpl(bytes, config) {
      if (bytes === slow.buffer) {
        started.resolve();
        await resume.promise;
      }
      return extractQuizRows(bytes, config);
    },
  });
  await store.write('roster', { locked: true, participants: fast.participants });
  const quiz = app.locals.quizService;
  const pending = quiz.importXlsx({ buffer: slow.buffer });
  await started.promise;
  await quiz.importXlsx({ buffer: fast.buffer });
  const committed = await store.read('quiz');
  assert.equal(committed.ranked.length, 2);
  assert.equal(committed.importSeq, 1);
  resume.resolve();
  await assert.rejects(pending, { code: 'QUIZ_IMPORT_CHANGED', status: 409 });
  assert.deepEqual(await store.read('quiz'), committed);
});

test('failed quiz write removes the new unreferenced workbook', async t => {
  const { app, store } = await http(t);
  const { participants, buffer } = await quizWorkbook();
  await store.write('roster', { locked: true, participants });
  const { write } = store;
  const imports = join(store.dir, 'imports');
  store.write = async (key, state) => {
    if (key !== 'quiz') return write(key, state);
    assert.deepEqual(await readdir(imports), [state.lastImport.savedFile]);
    throw Error('quiz write failed');
  };
  await assert.rejects(app.locals.quizService.importXlsx({ buffer }), /quiz write failed/);
  assert.deepEqual(await readdir(imports), []);
});

test('quiz import exposes only safe parser codes', async t => {
  const { request } = await http(t, {
    async extractQuizRowsImpl(bytes) {
      throw Object.assign(Error('secret path'), { code: bytes.toString() });
    },
  });
  const upload = code => request('quiz/import', { base64: Buffer.from(code).toString('base64') }, 422);
  const invalid = { ok: false, error: 'QUIZ_XLSX_INVALID', code: 'QUIZ_XLSX_INVALID' };
  assert.deepEqual(await upload('XLSX_UNSAFE_ARCHIVE'), { ...invalid, reason: 'XLSX_UNSAFE_ARCHIVE' });
  assert.deepEqual(await upload('secret path'), invalid);
});

test('audio clip route uses readClipRange for GET, HEAD, 206, 416 and 404, falling back when absent', async t => {
  const { app, base, root, request } = await http(t);
  const audio = app.locals.audioService;
  const url = base + 'audio/clip/start';
  const bytes = Buffer.from([0, 255, 128, 1, 2, 3, 4, 5, 6, 7]);
  const contentType = 'audio/wav';
  const calls = [];
  audio.resolveClip = () => assert.fail('unexpected file fallback');
  audio.readClipRange = async (cueId, range) => {
    calls.push([cueId, range]);
    if (cueId !== 'start') return null;
    if (range === 'bytes=99-100') return { status: 416, contentRange: 'bytes */10' };
    if (range === 'bytes=0-3') {
      return { status: 206, contentType, contentRange: 'bytes 0-3/10', length: 4, bytes: bytes.subarray(0, 4) };
    }
    return { status: 200, contentType, length: bytes.length, bytes };
  };

  for (const method of ['GET', 'HEAD']) {
    const response = await fetch(url, { method });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('content-type'), contentType);
    assert.equal(response.headers.get('content-length'), '10');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    if (method === 'HEAD') assert.equal(await response.text(), '');
    else assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }

  const partial = await fetch(url, { headers: { Range: 'bytes=0-3' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('accept-ranges'), 'bytes');
  assert.equal(partial.headers.get('content-range'), 'bytes 0-3/10');
  assert.equal(partial.headers.get('content-length'), '4');
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(0, 4));

  const invalid = await fetch(url, { headers: { Range: 'bytes=99-100' } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */10');
  assert.deepEqual(await invalid.json(), {
    ok: false, error: 'RANGE_NOT_SATISFIABLE', code: 'RANGE_NOT_SATISFIABLE',
  });
  assert.equal((await request('audio/clip/countdown', undefined, 404)).code, 'CLIP_NOT_RECORDED');
  assert.equal((await request('audio/clip/unknown', undefined, 404)).code, 'CLIP_NOT_FOUND');
  assert.deepEqual(calls, [
    ['start', undefined], ['start', undefined], ['start', 'bytes=0-3'], ['start', 'bytes=99-100'],
    ['countdown', undefined], ['unknown', undefined],
  ]);

  delete audio.readClipRange;
  const filePath = join(root, 'start.wav');
  await writeFile(filePath, bytes);
  audio.resolveClip = cueId => cueId === 'start' ? { filePath, contentType } : null;
  const fallback = await fetch(url);
  assert.equal(fallback.status, 200);
  assert.deepEqual(Buffer.from(await fallback.arrayBuffer()), bytes);
});

test('quiz ranking lock forwards optional expectedPoolRevision on both aliases and preserves legacy 2-arg calls', async t => {
  const { app, request } = await http(t);
  const calls = [];
  app.locals.quizService.lockRanking = async (...args) => {
    calls.push(args);
    return { ok: true };
  };
  for (const route of ['quiz/ranking/lock', 'quiz/lock-ranking']) {
    await request(route, { expectedSha256: 'sha1', expectedPoolRevision: 'pool1' });
    await request(route, { expectedSha256: 'sha1', expectedPoolRevision: null });
    await request(route, { expectedSha256: 'sha1' });
    assert.deepEqual(calls.splice(0), [
      ['staff-only', 'sha1', 'pool1'], ['staff-only', 'sha1', null], ['staff-only', 'sha1'],
    ]);
  }
});

test('fallback forwards explicit round expectations and preserves legacy calls', async t => {
  const { app, request } = await http(t);
  const calls = [];
  app.locals.raceService.setFallbackMode = async (...args) => {
    calls.push(args);
    return { ok: true };
  };
  const body = { fallbackMode: 'menti-100-points', abortActive: true };
  for (const options of [{ expectedRoundId: null, expectedPendingRoundId: 'r-pending' },
    { expectedRoundId: 'r-live' }, { expectedPendingRoundId: null }, {}]) {
    await request('race/fallback', { ...body, ...options });
    const expected = [body.fallbackMode, 'staff-only', true];
    if (Object.keys(options).length) expected.push(options);
    assert.deepEqual(calls.shift(), expected);
  }
});

test('favicon returns no content and local CSP allows inline styles only for printable cards', async t => {
  const { url } = await http(t);
  for (const [method, path, status] of [
    ['GET', '/favicon.ico', 204],
    ['HEAD', '/favicon.ico', 204],
    ['GET', '/', 200],
    ['GET', '/projection.html', 200],
    ['GET', '/api/interaction/cards/spares?count=1', 200],
  ]) {
    const response = await fetch(url + path, { method });
    const label = method + ' ' + path;
    assert.equal(response.status, status, label);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', label);
    assert.equal(response.headers.get('cache-control'), 'no-store', label);
    const directives = response.headers.get('content-security-policy').split(';').map(s => s.trim());
    assert.ok(directives.includes("form-action 'self'"), label);
    assert.ok(directives.includes("object-src 'none'"), label);
    assert.deepEqual(directives.filter(s => s.includes("'unsafe-inline'")),
      path.startsWith('/api/interaction/cards/') ? ["style-src 'self' 'unsafe-inline'"] : [], label);
    const body = await response.text();
    if (status === 204) assert.equal(body, '', label);
  }
});

test('HTTP controls validate options and credentials, GSAP serves locally, projection and SSE share a safe view', async t => {
  const { request, url, base, store, app } = await http(t);
  const gsap = await fetch(url + '/vendor/gsap.min.js');
  assert.match(gsap.headers.get('content-type'), /application\/javascript; charset=utf-8/i);
  assert.match(await gsap.text(), /GSAP 3\.15/);
  const page = await fetch(url + '/projection.html');
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.doesNotMatch(page.headers.get('content-security-policy'), /unsafe-inline/);
  assert.match(await page.text(), /\/vendor\/gsap.min.js/);
  const initial = await store.read('secrets');
  for (const cloudBaseUrl of ['http://example.test', 'ftp://localhost', 'https://private-value@host',
    'https://host/?password=private-value', 'http://localhost.example.org']) {
    await request('race/cloud-config', { cloudBaseUrl, adminBearerSecret: 'private-value' }, 400);
  }
  assert.deepEqual(await store.read('secrets'), initial);
  for (const cloudBaseUrl of ['https://example.test', 'http://localhost:8787', 'http://127.0.0.1:8787']) {
    const result = await request('race/cloud-config', { cloudBaseUrl, adminBearerSecret: 'private-value',
      playerHmacSecret: 'private-value-2' });
    assert.ok(result.hasCloudConfig);
    assert.equal(result.cloudBaseUrl, cloudBaseUrl);
  }
  checkSafe(await request('race/state'));
  await request('race/source-mode', { sourceMode: 'invalid' }, 400);
  for (const body of [{ mode: 'unknown' }, { allowEmptyTeams: 'yes' }, { opId: ' ' },
    { durationMs: 0 }, { minTeamDenom: null }, { roundId: 'participantId' }]) await request('race/round', body, 400);
  const events = await fetch(base + 'events', { signal: AbortSignal.timeout(8000) });
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function until(state, stage) {
    for (;;) {
      while (!buffer.includes('\n\n')) {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        buffer += value;
      }
      const [frame] = buffer.split('\n\n');
      buffer = buffer.slice(frame.length + 2);
      assert.match(frame, /^event: projection\ndata: /);
      const snapshot = JSON.parse(frame.split('data: ')[1]);
      checkSafe(snapshot);
      checkPublic(snapshot.race);
      if (snapshot.race.state === state && snapshot.stageView === stage) return snapshot;
    }
  }
  assert.deepEqual(await until('IDLE', 'standby'), await request('public/projection'));
  await request('race/round', { mode: 'charge' });
  await request('race/countdown', {}, 409);
  await request('race/sim-populate', {});
  await request('race/countdown', {});
  assert.equal((await until('COUNTDOWN', 'race')).race.teams[0].activeCount, 20);
  await request('race/publish', {}, 409);
  await request('race/abort', {});
  await until('ABORTED', 'race');
  await request('race/reset', {});
  await request('quiz/stage', { view: 'standby' });
  await request('race/round', { allowEmptyTeams: true });
  await request('race/countdown', { switchStage: false });
  assert.equal((await request('public/projection')).stageView, 'standby');
  await request('race/fallback', { fallbackMode: 'offline-easter-egg', abortActive: true });
  assert.equal((await until('ABORTED', 'race')).race.fallbackMode, 'offline-easter-egg');
  await app.locals.close();
  while (!(await reader.read()).done) { /* drain */ }
});

// Exercise the production Worker, routing, auth, request keys and SQLite
// transactions. Only the Durable Object host and network are replaced.
test('Worker bridge retries a lost ACK, polls only active rounds and stops on close', async t => {
  const { service } = await fixture(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const room = new RaceRoom({
    storage: {
      sql: { exec(sql, ...args) {
        const stmt = db.prepare(sql);
        return sql.startsWith('SELECT') ? { toArray: () => stmt.all(...args) } : { rowsWritten: stmt.run(...args).changes };
      } },
      transactionSync(fn) { db.exec('BEGIN'); fn(); db.exec('COMMIT'); },
      async setAlarm() {}, async deleteAlarm() {},
    },
    getWebSockets: () => [],
  }, {});
  const env = { ADMIN_BEARER_SECRET: 'private-value', RACE_ROOM: { idFromName: s => s, get: () => room } };
  const calls = [];
  let loseAck = true;
  const race = await service({ async fetchImpl(url, init) {
    const request = new Request(url, init);
    const route = new URL(url).pathname;
    calls.push({ route, method: init.method, auth: request.headers.get('Authorization'), body: init.body });
    const response = await worker.fetch(request, env);
    if (loseAck && route.endsWith('/round')) {
      loseAck = false;
      throw new Error('lost ACK');
    }
    return response;
  } });
  await assert.rejects(race.setSourceMode('cloud'), { code: 'CLOUD_NOT_CONFIGURED' });
  await race.updateCloudConfig({ cloudBaseUrl: 'http://localhost:8787', adminBearerSecret: 'private-value' });
  await race.setSourceMode('cloud');
  await race.createRound({ mode: 'coop', allowEmptyTeams: true, countdownMs: 5, durationMs: 50, graceMs: 10 });
  assert.equal(calls[1].body, calls[2].body);
  assert.equal(race.getAdminState().countdownMs, 5);
  await assert.rejects(race.populate(), { code: 'INVALID_STATE' });
  await race.startCountdown();
  await sleep(650);
  assert.equal(race.getAdminState().state, 'SEALED');
  const result = await race.publish();
  checkSafe(result);
  assert.ok(result.telemetry.sqliteWrites > 0);
  assert.equal(result.history.length, 1);
  const total = calls.length;
  await sleep(550);
  assert.equal(calls.length, total);
  await race.reset();
  await race.createRound();
  await race.abort();
  const routes = new Set(calls.map(call => call.route));
  for (const name of ['round', 'countdown', 'publish', 'abort', 'reset', 'snapshot']) {
    assert.ok(routes.has('/api/admin/' + name));
  }
  for (const call of calls) {
    assert.equal(call.auth, 'Bearer private-value');
    assert.equal(call.method, call.route.endsWith('/snapshot') ? 'GET' : 'POST');
    if (call.body) {
      assert.ok(JSON.parse(call.body).opId);
      checkSafe(call.body);
    }
  }
  await race.createRound();
  await race.close();
  const stopped = calls.length;
  await sleep(550);
  assert.equal(calls.length, stopped);
});

test('malformed cloud snapshots fail with INVALID_SNAPSHOT 502 and preserve the last valid view', async t => {
  const { service, options } = await fixture(t);
  const idle = new RaceCore().getAdminSnapshot(options.now());
  const published = { ...idle, roundId: 'round-1', state: 'PUBLISHED' };
  let snapshot = idle;
  const race = await service({ fetchImpl: () => Response.json(snapshot) });
  await race.updateCloudConfig({ cloudBaseUrl: 'https://worker.test', adminBearerSecret: 'private-value' });
  await race.setSourceMode('cloud');
  for (snapshot of [
    null, [], { ...idle, teams: null }, { ...idle, teams: {} },
    { ...idle, teams: { ...idle.teams, red: null } },
    { ...idle, teams: { ...idle.teams, blue: [] } },
    published, { ...published, sealedResult: {} },
    { ...published, sealedResult: { ranking: {} } },
    { ...published, sealedResult: { ranking: [null] } },
  ]) {
    await assert.rejects(race.refresh(), { status: 502, code: 'INVALID_SNAPSHOT' });
    assert.equal(race.getPublicRaceView().state, 'IDLE');
    assert.equal(race.getPublicRaceView().connected, false);
    assert.deepEqual(race.getAdminState().history, []);
  }
  snapshot = idle;
  await race.refresh();
  assert.equal(race.getPublicRaceView().connected, true);
});

test('untrusted snapshot fields stay private and confirmed leader changes throttle at four seconds', async t => {
  const { service, tick, options } = await fixture(t);
  const core = new RaceCore();
  core.createRound({ roundId: 'round-1', allowEmptyTeams: true, batchIntervalMs: 1000 });
  // Totals live in private exact fields, so feed real batches through locked seats.
  const seats = { red: ['seat-red-0001', 'seat-red-0002'], blue: ['seat-blue-0001'], green: ['seat-green-0001'] };
  for (const [teamId, nonces] of Object.entries(seats)) {
    for (const nonce of nonces) assert.equal(core.claimSeat(nonce, teamId, 1, options.now()).ok, true);
  }
  assert.equal(core.startCountdown(options.now() - 1000).ok, true);
  const used = new Set();
  const tap = (teamId, delta) => {
    const seatNonce = seats[teamId].find(nonce => !used.has(nonce));
    used.add(seatNonce);
    const result = core.submitBatch({ seatNonce, connEpoch: 1, roundId: 'round-1', seq: 1, delta }, options.now());
    assert.equal(result.ok, true, result.code);
  };
  const changes = [];
  const race = await service({
    onProjection(view) {
      checkPublic(view);
      if (view.lastCue?.id === 'leader_change') changes.push(view.lastCue);
    },
    fetchImpl: () => {
      core.advanceClock(options.now());
      const raw = structuredClone(core.getAdminSnapshot(options.now()));
      raw.seatNonce = raw.teams.red.participantId = raw.telemetry.lastConflict = 'private-value';
      raw.teams.red.avgDisplay = { name: 'private-value' };
      raw.teams.red.checkpointTotals[2] = { name: 'private-value' };
      if (raw.sealedResult) raw.sealedResult.ranking[0].name = 'private-value';
      return Response.json(raw);
    },
  });
  await race.updateCloudConfig({ cloudBaseUrl: 'https://worker.test', adminBearerSecret: 'private-value' });
  await race.setSourceMode('cloud');
  for (const [ms, id, delta] of [[5000, 'red', 10], [10, 'blue', 20], [10, 'red', 20], [4000, 'green', 40]]) {
    tick(ms);
    tap(id, delta);
    await race.refresh();
  }
  assert.deepEqual([...new Map(changes.map(cue => [cue.seq, cue.teamId])).values()], ['blue', 'green']);
  tick(33000);
  core.advanceClock(options.now());
  core.publish();
  await race.refresh();
  checkSafe(race.getAdminState());
  assert.equal(race.getPublicRaceView().sealedResult.ranking[0].teamId, 'green');
});

async function consoleFixture(sourceUrl = new URL('../web/console.js', import.meta.url)) {
  const elements = new Map();
  const sseListeners = {};
  const make = () => ({
    attributes: new Map(), classList: { toggle() {} },
    setAttribute(key, value) { this.attributes.set(key, value); },
    getAttribute(key) { return this.attributes.get(key); },
    add(node) { this.children.push(node); },
    children: [], dataset: {}, style: { setProperty() {} },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
  });
  function get(id) {
    if (!elements.has(id)) elements.set(id, make());
    return elements.get(id);
  }
  get('quizRules').elements = { rankMode: {} };
  get('roundForm').elements = { namedItem: get, allowEmptyTeams: {} };
  const fallback = make();
  fallback.dataset.fallback = 'menti-100-points';
  const context = {
    document: { getElementById: get, createElement: make,
      querySelectorAll: selector => selector === '[data-fallback]' ? [fallback] : [] },
    EventSource: class { addEventListener(name, listener) { sseListeners[name] = listener; } },
    Option: class {}, setInterval() {},
    fetch: () => new Promise(() => {}),
  };
  runInNewContext(await readFile(sourceUrl, 'utf8'), context);
  return { context, get, fallback, sseListeners };
}

test('A3 locks the reviewed import and optional pool revision before confirmation', async () => {
  for (const poolRevision of ['pool-rev-1', undefined]) {
    const { context, get } = await consoleFixture();
    context.initial = { lastImport: { sha256: 'first' }, poolRevision };
    runInNewContext('quizState = initial', context);
    context.confirm = () => {
      runInNewContext("quizState = { lastImport: { sha256: 'second' }, poolRevision: 'next' }", context);
      return true;
    };
    context.refreshQuiz = async () => {};
    let request;
    context.fetch = async (url, options) => {
      request = [url, options.method, JSON.parse(options.body)];
      return Response.json({});
    };
    await get('lockRanking').onclick();
    const expected = { actor: 'A3', expectedSha256: 'first' };
    if (poolRevision !== undefined) expected.expectedPoolRevision = poolRevision;
    assert.deepEqual(request, ['/api/interaction/quiz/ranking/lock', 'POST', expected]);
  }
});

test('A3 protects a projection mute against delayed settings and stale projections', async () => {
  const { context, get, sseListeners } = await consoleFixture();
  get('quiz').hidden = true;
  const project = audio => sseListeners.projection({ data: JSON.stringify({ audio }) });
  const check = enabled => {
    assert.equal(get('audioToggle').textContent, enabled ? '語音 On' : '語音 Off');
    assert.equal(get('audioToggle').getAttribute('aria-pressed'), String(enabled));
  };
  const initial = { clips: [], volume: 1, sinkId: '', enabled: true, stopSeq: 2, audioRevision: 3 };
  context.displayAudio(initial);
  const pending = Promise.withResolvers();
  context.fetch = () => pending.promise;
  const settings = context.audioAction('settings', { enabled: true });
  await project({ enabled: false, stopSeq: 3, audioRevision: 5 });
  check(false);
  pending.resolve(Response.json({ ...initial, audioRevision: 4 }));
  await settings;
  check(false);
  for (const [audioRevision, stopSeq] of [[4, 2], [4, 3], [5, 3], [6, 2], [undefined, 3]]) {
    await project({ enabled: true, audioRevision, stopSeq });
    check(false);
  }
  await project({ enabled: true, audioRevision: 6, stopSeq: 3 });
  check(true);
  await project({ enabled: false, stopSeq: 4 });
  check(false);
  context.fetch = async () => Response.json({ ...initial, audioRevision: 0, stopSeq: 3 });
  await context.refreshAudio();
  check(true);
  await project({ enabled: false, audioRevision: 1, stopSeq: 3 });
  check(false);
  get('quiz').hidden = false;
  let refreshes = 0;
  context.refreshQuiz = async () => { refreshes++; };
  for (const data of ['{', '{}']) await sseListeners.projection({ data });
  assert.equal(refreshes, 2);
});

test('A3 explains automatic aborts once and hides unknown reason codes', async () => {
  const { context, get } = await consoleFixture();
  let guard = '', writes = 0;
  Object.defineProperty(get('guard'), 'textContent', {
    get() { return guard; }, set(value) { guard = value; writes++; },
  });
  const recovery = 'RECOVERY_SCORE_SWING_UNSAFE';
  function render(state, abortReason) {
    const row = { state, abortReason, mode: 'race', coopTotal: 0, winners: [], at: 0 };
    context.displayRace({ ...row, teams: [], coopTarget: 1, history: [row],
      telemetry: { connectedSockets: 0, wsMessagesIn: 0, sqliteWrites: 0, clampedBatches: 0, conflictBatches: 0 } });
    return [get('raceState').textContent, guard, get('raceHistory').children[0].textContent];
  }
  render('ABORTED', recovery);
  for (const reason of [recovery, 'UNKNOWN_REASON', 'toString']) {
    const explanation = reason === recovery ? '雲端重啟期間資料未完整同步，為確保公平已自動中止' : '系統安全保護已自動中止';
    for (const value of render('ABORTED', reason)) {
      assert.ok(value.includes(explanation));
      assert.doesNotMatch(value, /RECOVERY_SCORE_SWING_UNSAFE|UNKNOWN_REASON|toString|function/);
    }
    if (reason === recovery) assert.equal(writes, 1);
  }
  for (const state of ['ABORTED', 'IDLE', 'LOBBY', 'PUBLISHED']) {
    for (const value of render(state, state === 'ABORTED' ? null : recovery)) {
      assert.doesNotMatch(value, /（|自動中止|RECOVERY_SCORE_SWING_UNSAFE/);
    }
    assert.equal(guard, '');
  }
});

test('A3 translates API and watcher codes without exposing unknown or inherited keys', async () => {
  const { context, get } = await consoleFixture();
  const codes = [
    'INVALID_CREDENTIAL', 'INVALID_WALKIN', 'WALKIN_ID_CONFLICT', 'INVALID_ROUND',
    'INVALID_SNAPSHOT', 'QUIZ_IMPORT_REQUIRED', 'QUIZ_RANKING_NOT_LOCKED', 'QUIZ_DRAW_COUNT_INVALID',
    'REISSUE_NOT_ACKED', 'OP_ID_CONFLICT', 'PARTICIPANT_NOT_FOUND', 'AMBIGUOUS_PARTICIPANT',
    'INVALID_CODE', 'WINNER_NOT_FOUND', 'PATH_INSIDE_REPO', 'UNSAFE_LINK',
    'NO_CARDS', 'UNKNOWN_CUE', 'WATCH_READ_FAILED', 'WATCH_SCAN_FAILED',
    'WATCH_NOT_RUNNING', 'EACCES', 'EPERM', 'EBUSY',
    'INTERNAL_ERROR', 'INVALID_REQUEST', 'JSON_REQUIRED', 'LOCAL_ONLY',
    'CLIP_NOT_RECORDED', 'CLIP_NOT_FOUND', 'TOO_MANY_CLIENTS', 'CLOUD_REVOKE_FAILED',
    'MISSING_IDENTIFIER', 'INVALID_OP', 'CODE_CAPACITY', 'INVALID_TEAM',
    'INVALID_COUNT', 'INVALID_PAGE_SIZE', 'INVALID_SOURCE_MODE', 'INVALID_FALLBACK',
    'RACE_CLOSED', 'QUIZ_POOL_CHANGED', 'REISSUE_CONFIG_CHANGED',
  ];
  const rejected = '伺服器拒絕此操作，請核對狀態後重試。';
  for (const code of codes) {
    context.showWatcher({ running: true, lastError: code });
    const message = get('watchError').textContent;
    assert.match(message, /\p{Script=Han}/u, code);
    assert.doesNotMatch(message, /[A-Z]/, code);
    assert.notEqual(message, '監看下載資料夾時發生異常，請確認資料夾狀態。', code);
    for (const body of [{ reason: code, error: 'INVALID_REQUEST' }, { reason: 'toString', error: code }]) {
      const status = ['QUIZ_POOL_CHANGED', 'REISSUE_CONFIG_CHANGED'].includes(code) ? 409 : 400;
      context.fetch = async () => Response.json(body, { status });
      await assert.rejects(context.api('/test'), { message });
    }
  }
  for (const code of ['UNKNOWN_ERROR', 'toString', 'constructor', 'Failed to fetch', '']) {
    context.fetch = async () => Response.json({ error: code }, { status: 400 });
    await assert.rejects(context.api('/test'), { message: rejected });
    context.showWatcher({ running: true, lastError: code });
    assert.equal(get('watchError').textContent, code ? '監看下載資料夾時發生異常，請確認資料夾狀態。' : '');
  }
});

test('A3 renders localised quarantine reasons and import warnings', async () => {
  const { context, get } = await consoleFixture();
  const reasons = [
    ['EMPTY', '代號留空'], ['NON_DIGITS', '包含非數字字元'], ['BAD_LENGTH', '非六位數代號'],
    ['LEADING_ZERO', '首位為 0'], ['BAD_CHECK_DIGIT', '校驗碼錯誤'], ['DUPLICATE_CODE', '重複提交代號'],
    ['UNPAIRED_CODE', '代號不在名單內'], ['GUEST_EXCLUDED', '嘉賓不設領獎'],
    ['INELIGIBLE_EXCLUDED', '非抽獎資格人員'], ['BELOW_MIN_CORRECT', '答對題數未達下限'],
    ['OUT_OF_RANGE_SCORE', '分數超出有效範圍'], ['UNKNOWN_REASON', '格式或資格未符'],
    ['toString', '格式或資格未符'], [undefined, '格式或資格未符'],
  ];
  context.previewRules = () => {};
  context.api = async () => ({
    settings: {}, winners: [], ranked: [], qualifiedTopN: [], watcherStatus: {},
    quarantined: reasons.map(([reason]) => ({ reason })),
    lastImport: { fileName: 'quiz.xlsx', importedAt: 0, parseMs: 1, sha256: 'abc',
      warnings: ['numericLeadingZeroRisk: short numeric nickname', 'INVALID_CODE', '請核對', 'UNKNOWN_WARNING'] },
  });
  await context.refreshQuiz();
  assert.deepEqual(get('exceptions').children.map(row => row.children[1].children[0]), reasons.map(r => r[1]));
  assert.equal(get('receipt').textContent.split('\n').at(-1),
    '部分數字暱稱少於六位，可能因缺少前導零而無法配對、代號無效，請重新核對。、請核對、匯入過程出現提示，請核對成績紀錄');
});

test('A3 hides browser diagnostics in API errors, notices and alerts', async () => {
  const { context, get } = await consoleFixture();
  context.document.querySelector = () => null;
  get('notice').scrollIntoView = () => {};
  for (const [status, message] of [
    [0, '無法連線至本機工作站，請確認服務是否運作中。'],
    [502, '本機工作站暫時無回應，請稍候重試。'],
    [200, '工作站回傳資料格式異常，請重新整理後再試。'],
  ]) {
    context.fetch = async () => {
      if (!status) throw new TypeError('Failed to fetch');
      return new Response('<html>', { status });
    };
    const request = () => context.api('/test');
    await assert.rejects(request(), err =>
      err.message === message && err.cause?.name === (status ? 'SyntaxError' : 'TypeError'));
    await context.action(request)();
    assert.equal(get('notice').textContent, message);
  }
  const rules = get('quizRules');
  rules.elements.namedItem = get;
  context.previewRules = () => {};
  context.api = async () => ({
    settings: { mapping: {}, answerKey: [] }, watcherStatus: {}, winners: [], ranked: [], qualifiedTopN: [], quarantined: [],
  });
  for (const [key, label] of [['mapping', '欄位對照'], ['answerKey', '答案']]) {
    await context.refreshQuiz();
    Object.assign(get(key), { type: 'textarea', value: '{bad' });
    await rules.onsubmit({ preventDefault() {} });
    assert.equal(get('notice').textContent, label + ' JSON 格式有誤，請檢查括號及引號。');
  }
  const fail = context.action(() => { throw new DOMException('Unexpected token'); });
  await fail();
  assert.equal(get('notice').textContent, '系統發生未預期錯誤，請稍候重試。');
  context.document.querySelector = () => ({});
  const alerts = [];
  context.window = { alert: message => alerts.push(message) };
  await fail();
  assert.deepEqual(alerts, ['系統發生未預期錯誤，請稍候重試。']);
});

async function renderTimestamps(sourceUrl, iso) {
  const { context, get } = await consoleFixture(sourceUrl);
  context.refresh = context.previewRules = context.showWatcher = () => {};
  context.api = async () => ({ participants: [{ gameCode: '123456', checkedInAt: iso }] });
  await context.search();
  context.api = async () => ({
    settings: {}, winners: [], ranked: [], quarantined: [], qualifiedTopN: [],
    lastImport: { fileName: 'quiz.xlsx', importedAt: iso, parseMs: 1, sha256: 'abc', warnings: [] },
  });
  await context.refreshQuiz();
  context.displayRace({
    state: 'IDLE', teams: [], coopTotal: 0, coopTarget: 1,
    telemetry: { connectedSockets: 0, wsMessagesIn: 0, sqliteWrites: 0, clampedBatches: 0, conflictBatches: 0 },
    history: [{ at: Date.parse(iso), mode: 'race', state: 'PUBLISHED', coopTotal: 0, winners: [] }],
  });
  return {
    badge: get('results').children[1].children[1].textContent,
    receipt: get('receipt').textContent,
    history: get('raceHistory').children[0].textContent,
  };
}

test('operator timestamps stay in Hong Kong time across host time zones and midnight', () => {
  const iso = '2026-12-18T18:00:00.000Z';
  const hkt = { timeZone: 'Asia/Hong_Kong' };
  const time = new Date(iso).toLocaleTimeString('zh-HK', hkt);
  const dateTime = new Date(iso).toLocaleString('zh-HK', hkt);
  const url = new URL('../web/console.js', import.meta.url);
  const probe = `
    import { readFile } from 'node:fs/promises';
    import { runInNewContext } from 'node:vm';
    ${consoleFixture}
    ${renderTimestamps}
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const rendered = await renderTimestamps(new URL(process.argv[1]), process.argv[2]);
    console.log(JSON.stringify({ zone, rendered }));
  `;
  let baseline;
  for (const TZ of ['UTC', 'America/New_York', 'Asia/Hong_Kong']) {
    const { zone, rendered } = JSON.parse(execFileSync(process.execPath,
      ['--input-type=module', '-e', probe, url.href, iso], { encoding: 'utf8', env: { ...process.env, TZ } }));
    assert.equal(zone, TZ);
    baseline ??= rendered;
    assert.deepEqual(rendered, baseline);
    assert.equal(rendered.badge, '已報到 ' + time);
    assert.equal(rendered.receipt.split('\n')[0], 'quiz.xlsx · ' + dateTime);
    assert.equal(rendered.history.split(' · ')[0], time);
  }
});

test('A3 serializes slow race polls and discards a response superseded by a mutation', async t => {
  const { service } = await fixture(t);
  const state = (await service()).getAdminState();
  const { context, get } = await consoleFixture();
  const polls = [];
  const response = data => ({ ok: true, json: async () => data });
  context.fetch = url => {
    if (url.endsWith('/race/fallback')) return response({ ...state, coopTotal: 42 });
    assert.match(url, /\/race\/state$/);
    const poll = Promise.withResolvers();
    polls.push(poll);
    return poll.promise;
  };
  const first = context.refreshRace();
  await context.refreshRace();
  assert.equal(polls.length, 1);
  polls[0].resolve(response({ ...state, coopTotal: 17 }));
  await first;
  assert.match(get('raceTotal').textContent, /17 \//);

  const second = context.refreshRace();
  assert.equal(polls.length, 2);
  await context.raceAction('fallback');
  polls[1].resolve(response(state));
  await second;
  assert.match(get('raceTotal').textContent, /42 \//);

  const failed = context.refreshRace();
  polls[2].reject(new Error('offline'));
  await assert.rejects(failed, /無法連線至本機工作站/);
  const retry = context.refreshRace();
  polls[3].resolve(response(state));
  await retry;
  assert.equal(polls.length, 4);
});

test('A3 blocks implicit Enter and asks before creating a cloud round', async t => {
  const { service } = await fixture(t);
  const state = { ...(await service()).getAdminState(), sourceMode: 'cloud', connected: true };
  const { context, get } = await consoleFixture();
  const form = get('roundForm');
  let prevented = 0;
  const enter = target => form.onkeydown({ key: 'Enter', target, preventDefault() { prevented++; } });
  enter(get('chargeTarget'));
  assert.equal(prevented, 1);
  enter(get('createRound'));
  assert.equal(prevented, 1);

  context.displayRace(state);
  context.FormData = class extends Map {
    constructor() {
      super([['mode', 'race'], ['minTeamDenom', '4'], ['chargeTarget', '10'], ['coopTarget', '20']]);
    }
  };
  context.crypto = { randomUUID: () => 'round-op' };
  const prompts = [], calls = [];
  context.confirm = message => prompts.push(message) === 2;
  context.fetch = async (url, options) => {
    calls.push([url, options.method]);
    return { ok: true, json: async () => state };
  };
  await form.onsubmit();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /雲端正式模式/);
  assert.equal(calls.length, 0);
  await form.onsubmit();
  assert.equal(prompts.length, 2);
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /\/race\/round$/);
  assert.equal(calls[0][1], 'POST');
});

test('A3 race and watcher polls write live text only when it changes', async t => {
  const { service } = await fixture(t);
  const race = await service();
  await race.createRound();
  const state = race.getAdminState();
  const { context, get } = await consoleFixture();
  const writes = { raceConnection: 0, guard: 0, watchError: 0 };
  for (const id of Object.keys(writes)) {
    let text = '';
    Object.defineProperty(get(id), 'textContent', {
      get() { return text; },
      set(value) { text = value; writes[id]++; },
    });
  }
  for (let i = 0; i < 2; i++) {
    context.displayRace(state);
    context.showWatcher({ running: true, lastError: 'offline' });
  }
  assert.deepEqual(writes, { raceConnection: 1, guard: 1, watchError: 1 });
  context.displayRace({ ...state, sourceMode: 'cloud', allowEmptyTeams: !state.allowEmptyTeams });
  context.showWatcher({ running: true, lastError: '' });
  assert.deepEqual(writes, { raceConnection: 2, guard: 2, watchError: 2 });
});

test('A3 restores saved settings and clears walk-in details on dialog close', async () => {
  const { context, get } = await consoleFixture();
  const title = { name: 'eventTitle' };
  get('config').querySelectorAll = () => [title];
  context.showConfig({ eventTitle: 'Saved', portalBaseUrl: '', picsContact: '', picsAddress: '', purgeDate: '' });
  title.value = 'Draft';
  get('configDialog').onclose();
  assert.equal(title.value, 'Saved');
  title.value = 'Draft';
  get('configDialog').showModal = () => assert.equal(title.value, 'Saved');
  get('settings').onclick();
  let resets = 0;
  get('walk').reset = () => resets++;
  get('walkDialog').onclose();
  assert.equal(resets, 1);
});

test('A3 labels dialogs, exposes initial tab state and identifies the round submit button', async () => {
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  for (const [id, title] of Object.entries({
    cloudDialog: 'cloudTitle', configDialog: 'configTitle', walkDialog: 'walkTitle', replacement: 'replaceTitle',
  })) {
    const dialog = html.match(new RegExp('<dialog id="' + id + '".*?</dialog>', 's'))?.[0] ?? '';
    assert.match(dialog, new RegExp('^<dialog [^>]*aria-labelledby="' + title + '"'));
    assert.ok(dialog.includes('<h3 id="' + title + '">'));
  }
  for (const tab of ['studio', 'desk', 'quiz', 'race']) {
    assert.ok(html.includes('data-tab="' + tab + '" aria-pressed="' + (tab === 'studio') + '"'));
  }
  const form = html.match(/<form id="roundForm".*?<\/form>/s)?.[0] ?? '';
  assert.match(form, /<button id="createRound" type="submit">建立回合<\/button>/);
});

test('A3 confirms pending cloud creation and binds fallback to the displayed round', async t => {
  const { service } = await fixture(t);
  const state = { ...(await service()).getAdminState(), sourceMode: 'cloud', connected: false,
    state: 'IDLE', roundId: null, pendingCloudRoundId: 'r-pending' };
  const { context, get, fallback } = await consoleFixture();
  const prompts = [], calls = [];
  let accept = false;
  context.confirm = message => { prompts.push(message); return accept; };
  context.fetch = async (url, options) => {
    calls.push([url.split('/').pop(), JSON.parse(options.body)]);
    return { ok: true, json: async () => state };
  };
  context.displayRace(state);
  assert.match(get('raceConnection').textContent, /待確認建房/);
  const source = get('sourceMode');
  source.value = 'local-sim';
  await source.onchange();
  assert.equal(source.value, 'cloud');
  await fallback.onclick();
  assert.equal(calls.length, 0);
  accept = true;
  source.value = 'local-sim';
  await source.onchange();
  assert.deepEqual(calls.shift(), ['source-mode', { sourceMode: 'local-sim', force: true, actor: 'A3' }]);
  await fallback.onclick();
  const common = { fallbackMode: fallback.dataset.fallback, expectedRoundId: null, actor: 'A3' };
  assert.deepEqual(calls.shift(), ['fallback', { ...common, abortActive: true, expectedPendingRoundId: 'r-pending' }]);
  state.pendingCloudRoundId = null;
  context.displayRace(state);
  await fallback.onclick();
  assert.deepEqual(calls.shift(), ['fallback', { ...common, abortActive: false, expectedPendingRoundId: null }]);
  assert.equal(prompts.length, 4);
  for (const message of prompts) assert.match(message, /建房.*待中止.*不可發布/);
  context.fetch = async () => ({ ok: false, json: async () =>
    ({ error: 'QUIZ_XLSX_INVALID', reason: 'XLSX_UNSAFE_ARCHIVE' }) });
  await assert.rejects(context.api('/quiz/import', {}), /壓縮結構/);
});

test('A3 disables countdown for empty teams and only permits publication after sealing', async t => {
  const { service, tick } = await fixture(t);
  const race = await service();
  const { context, get } = await consoleFixture();
  const display = () => context.displayRace(race.getAdminState());
  await race.createRound();
  display();
  assert.equal(get('readiness').children.length, 6);
  assert.ok(get('readiness').children.every(card => card.className.includes('empty')));
  assert.ok(get('countdown').disabled);
  await race.populate();
  display();
  assert.equal(get('countdown').disabled, false);
  await race.startCountdown();
  display();
  assert.ok(get('countdown').disabled && get('publish').disabled);
  tick(35000);
  await race.refresh();
  display();
  assert.ok(get('publish').disabled);
  tick(3000);
  await race.refresh();
  display();
  assert.equal(get('publish').disabled, false);
  await race.publish();
  display();
  assert.ok(get('publish').disabled);
});

async function rendererFixture() {
  const nodes = new Map(), events = [], tweens = [];
  const node = () => ({
    dataset: {}, children: [], classList: { toggle() {} }, style: {}, textContent: '',
    append(child) { this.children.push(child); }, querySelector: id => get(id),
  });
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  }
  get('mascot').content = { firstElementChild: { cloneNode: node } };
  const source = await readFile(new URL('../web/raceRenderer.js', import.meta.url), 'utf8');
  const windowObj = Object.assign(new EventTarget(), {
    matchMedia: () => ({ matches: false }),
    gsap: { to: (el, props) => tweens.push([el, props]), fromTo() {} },
  });
  windowObj.addEventListener('interaction:race-cue', e => events.push(e));
  const render = runInNewContext(source.replace('export function', 'function') +
    '\ncreateRaceRenderer(document.getElementById("raceStage"))', {
    document: { getElementById: get, createElement: node },
    window: windowObj,
    CustomEvent, performance: { now: () => 0 }, setInterval() {},
  });
  return { get, render, events, tweens, windowObj };
}

test('B3 resumes lower race sequences after explicit, audio and cleared baselines', async () => {
  const { render, events, windowObj, get } = await rendererFixture();
  const audio = createGameAudioController({ windowObj, documentObj: { getElementById: get },
    audioEl: { pause() {} } });
  const cue = (seq, baseline) => render({ lastCue: { seq, id: 'start' } }, false, baseline);
  cue(100);
  cue(50, true);
  cue(50);
  cue(51);
  audio.sync({ enabled: false, sinkId: '', stopSeq: 0 }, true, 10);
  cue(10);
  cue(11);
  render({ lastCue: null }, false);
  cue(2);
  render.resetBaseline();
  cue(1);
  assert.deepEqual(events.map(e => e.detail.seq), [100, 51, 11, 2, 1]);
});

test('charge labels use the batch interval in seconds with a five-second fallback', async t => {
  const { service } = await fixture(t);
  const race = await service();
  await race.createRound({ mode: 'charge' });
  const view = race.getPublicRaceView();
  const { render, get } = await rendererFixture();
  for (const [batchIntervalMs, reachedSeq, expected] of [
    [10000, 2, '20s'], [2500, 1, '2.5s'], [2500, 2, '5s'], [300, 3, '0.9s'],
    ...[undefined, 0, -1000, NaN, Infinity, '300'].map(ms => [ms, 2, '10s']),
  ]) {
    view.teams[0].reachedSeq = reachedSeq;
    render({ ...view, state: 'RUNNING', batchIntervalMs }, true);
    assert.equal(get('lanes').children[0].children[3].textContent, expected);
  }
});

test('B3 keeps six lanes, gates medals and unlocks, and delivers each cue once', async t => {
  const { service, tick } = await fixture(t);
  const race = await service();
  const { render, get, events, tweens } = await rendererFixture();
  const update = () => render(race.getPublicRaceView(), true);
  await race.createRound({ mode: 'charge', chargeTarget: 1, coopTarget: 1 });
  await race.populate({ perTeam: 1 });
  update();
  assert.equal(get('lanes').children.length, 6);
  const badge = get('lanes').children[0].children[3];
  assert.equal(badge.textContent, '1 人就緒');
  await race.startCountdown();
  update();
  update();
  assert.equal(get('strong').textContent, '5');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'interaction:race-cue');
  tick(5000);
  await race.refresh();
  update();
  assert.equal(get('strong').textContent, '出發！');
  tick(8000);
  await race.refresh();
  update();
  assert.equal(badge.textContent, '5s');
  assert.ok(tweens.some(([el, props]) => el === get('coopFill') && props.scaleX === 1));
  assert.ok(tweens.some(([, props]) => props.left === '100%' && props.duration > 0));
  tick(23000);
  await race.refresh();
  update();
  assert.match(get('strong').textContent, /結算中/);
  tick(2000);
  await race.refresh();
  update();
  assert.match(get('strong').textContent, /結算中/);
  assert.equal(get('celebration').textContent, '');
  assert.equal(badge.textContent, '5s');
  await race.publish();
  update();
  assert.match(badge.textContent, /🥇/);
  assert.equal(get('celebration').textContent, '全場彩蛋解鎖！');
  await race.setFallbackMode('menti-100-points');
  update();
  assert.match(get('strong').textContent, /100 Points/);
  await race.setFallbackMode('offline-easter-egg');
  update();
  assert.match(get('strong').textContent, /飯糰彩蛋/);
  await race.createRound();
  await race.abort();
  update();
  assert.equal(get('strong').textContent, '本回合已中止');
});

test('restart aborts interrupted simulated rounds without inventing results or exposing stored extra fields', async t => {
  const { service, store } = await fixture(t);
  const race = await service();
  await race.createRound({ allowEmptyTeams: true });
  await race.startCountdown();
  await race.close();
  const restored = await service();
  assert.equal(restored.getPublicRaceView().state, 'ABORTED');
  await restored.close();
  const saved = await store.read('race');
  saved.history[0].name = 'private-value';
  saved.lastSnapshot.teams.red.participantId = 'private-value';
  await store.write('race', saved);
  const restarted = await service();
  checkPublic(restarted.getPublicRaceView());
  checkSafe(restarted.getAdminState());
  assert.equal(restarted.getAdminState().history.length, 1);
});

test('a lost post-command snapshot reconnects without resending the successful write', async t => {
  const { service, options } = await fixture(t);
  const core = new RaceCore();
  let writes = 0, fail = false;
  const race = await service({ fetchImpl(url, init) {
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      writes++;
      fail = true;
      return Response.json({ ...core.createRound(body), opId: body.opId });
    }
    if (fail) {
      fail = false;
      throw new Error('connection interrupted');
    }
    return Response.json(core.getAdminSnapshot(options.now()));
  } });
  await race.updateCloudConfig({ cloudBaseUrl: 'https://example.test', adminBearerSecret: 'private-value' });
  await race.setSourceMode('cloud');
  await assert.rejects(race.createRound({ mode: 'charge' }), { code: 'CLOUD_UNAVAILABLE' });
  assert.equal(race.getPublicRaceView().connected, false);
  await sleep(650);
  assert.equal(writes, 1);
  assert.equal(race.getPublicRaceView().state, 'LOBBY');
  assert.equal(race.getPublicRaceView().connected, true);
});
