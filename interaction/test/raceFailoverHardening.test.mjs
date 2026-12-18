import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { RaceCore } from '../cloud/src/raceCore.js';
import { createRaceService } from '../server/raceService.mjs';
import { createStore } from '../server/store.mjs';

const A = 'https://worker-a.test', B = 'https://worker-b.test';
const egg = 'offline-easter-egg';
const unavailable = { code: 'CLOUD_UNAVAILABLE', status: 502 };
const conflict = code => ({ code, status: 409 });
const round = { roundId: 'r1', opId: 'create-1' };
const failure = (status, code = 'NOT_CONFIGURED') => Response.json({ ok: false, code }, { status });
const hang = () => new Promise(() => {});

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
}

test('P0/#622: local-sim copyCore preserves jitter, checkpoints and reachedSeq via checkpoint JSON', async t => {
  let wall = 1000;
  const dir = await mkdtemp(join(tmpdir(), 'race-copy-core-'));
  const race = createRaceService({ store: createStore(dir), now: () => wall });
  t.after(async () => {
    try {
      await race.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  await race.ready;
  assert.equal(race.getPublicRaceView().sourceMode, 'local-sim');
  try {
    const serialize = t.mock.method(RaceCore.prototype, 'toCheckpointJson');
    const restore = t.mock.method(RaceCore, 'fromCheckpointJson');
    t.mock.method(Math, 'random', () => 0.8);
    await race.createRound({ mode: 'charge', durationMs: 6000, countdownMs: 1000, graceMs: 1000, chargeTarget: 10 });
    await race.populate({ perTeam: 1, autoTap: true });
    await race.startCountdown();
    const { startAt, batchIntervalMs, graceMs, sealAt } = race.getPublicRaceView();
    // Even after the first boundary, the staggered batch is still pending.
    for (wall of [startAt + 100, startAt + batchIntervalMs + 100]) {
      await race.refresh();
      assert.ok(race.getPublicRaceView().teams.every(team => team.totalTaps === 0));
    }
    for (let n = 1; n <= 6; n++) {
      const boundary = startAt + n * batchIntervalMs;
      const spread = n === 6 ? Math.min(2000, graceMs * 0.7) : batchIntervalMs * 0.45;
      // RaceCore accepts integer clock values only.
      wall = boundary + Math.ceil(spread * 0.85);
      await race.refresh();
      const { teams } = race.getPublicRaceView();
      assert.equal(teams.length, 6);
      for (const team of teams) {
        assert.ok(team.checkpointTotals[n] > team.checkpointTotals[n - 1]);
        assert.equal(team.totalTaps, team.checkpointTotals[n]);
        assert.equal(team.reachedSeq, 1);
      }
    }
    wall = sealAt;
    await race.refresh();
    const sealed = race.getPublicRaceView();
    assert.equal(sealed.state, 'SEALED');
    assert.equal(sealed.teams.length, 6);
    assert.ok(sealed.teams.every(team => team.reachedSeq === 1 && team.totalTaps === team.checkpointTotals[6] &&
      team.checkpointTotals[6] > team.checkpointTotals[5]));
    await race.publish();
    const published = race.getPublicRaceView();
    assert.equal(published.state, 'PUBLISHED');
    assert.equal(Object.keys(published.sealedResult.teams).length, 6);
    for (const { teamId, totalTaps } of sealed.teams) {
      const team = published.sealedResult.teams[teamId];
      assert.equal(team.reachedSeq, 1);
      assert.equal(team.totalTaps, totalTaps);
      assert.equal(team.totalTaps, team.checkpointTotals[6]);
    }
    checkPublic(published);
    assert.ok(serialize.mock.callCount() >= 9);
    assert.ok(restore.mock.callCount() >= 9);
  } finally {
    t.mock.restoreAll();
  }
});

async function until(predicate) {
  const deadline = performance.now() + 2000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, 'background work timed out');
    await sleep(5);
  }
}

async function fixture(t, lobby = true, cloudTimeoutMs = 10000) {
  const dir = await mkdtemp(join(tmpdir(), 'race-hardening-'));
  const store = createStore(dir);
  const core = new RaceCore();
  if (lobby) core.createRound(round);
  const calls = [], views = [];
  const f = { store, core, calls, views, restart, state, disk: () => store.read('race') };
  function state() {
    const admin = f.race.getAdminState();
    checkSafe(admin);
    checkPublic(f.race.getPublicRaceView());
    return admin;
  }
  async function fetchImpl(url, init) {
    const path = url.split('/').at(-1);
    const body = init.body && JSON.parse(init.body);
    calls.push({ url, path, body, auth: init.headers.Authorization });
    if (f.respond) return f.respond(path, body);
    if (path === 'snapshot') return Response.json(core.getAdminSnapshot(1000));
    if (path === 'abort' && body.roundId !== core.roundId) return failure(409, 'ROUND_MISMATCH');
    const result = path === 'round' ? core.createRound(body) : core.abort();
    return Response.json({ ...result, opId: body.opId }, { status: result.ok ? 200 : 409 });
  }
  async function restart(clocks = {}) {
    await f.race?.close();
    f.race = createRaceService({ store, fetchImpl, cloudTimeoutMs, ...clocks, onProjection: view => views.push(view) });
    await f.race.ready;
  }
  t.after(async () => {
    await f.race.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
    views.forEach(checkPublic);
  });
  await restart();
  await f.race.updateCloudConfig({ cloudBaseUrl: A + '/', adminBearerSecret: 'private-value' });
  await f.race.setSourceMode('cloud');
  return f;
}

async function withFallbackTimers(t, exercise) {
  const f = await fixture(t);
  await f.race.close();
  f.respond = () => failure(503);
  const { setTimeout, clearTimeout, setInterval, clearInterval } = globalThis;
  const pendingTimeouts = new Set(), pendingIntervals = new Set();
  const spies = [];
  try {
    spies.push(t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
      const handle = setTimeout(function (...values) {
        pendingTimeouts.delete(handle);
        callback.apply(this, values);
      }, delay, ...args);
      pendingTimeouts.add(handle);
      return handle;
    }));
    spies.push(t.mock.method(globalThis, 'clearTimeout', handle => {
      pendingTimeouts.delete(handle);
      clearTimeout(handle);
    }));
    spies.push(t.mock.method(globalThis, 'setInterval', (...args) => {
      const handle = setInterval(...args);
      pendingIntervals.add(handle);
      return handle;
    }));
    spies.push(t.mock.method(globalThis, 'clearInterval', handle => {
      pendingIntervals.delete(handle);
      clearInterval(handle);
    }));
    await f.restart();
    assert.equal(pendingIntervals.size, 1);
    await exercise(f, pendingTimeouts, pendingIntervals);
    assert.equal(pendingTimeouts.size, 0);
    assert.equal(pendingIntervals.size, 0);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(f.calls.filter(call => call.path === 'abort').length, 0);
  } finally {
    for (const spy of spies) spy.mock.restore();
  }
}

test('N22-11: immediate fallback refresh stays refd while open and close() clears all pending timers', t =>
  withFallbackTimers(t, async (f, pendingTimeouts, pendingIntervals) => {
    await f.race.setFallbackMode(egg, 'A3', true);
    assert.equal(pendingIntervals.size, 1);
    assert.equal(pendingTimeouts.size, 1);
    assert.equal([...pendingTimeouts][0].hasRef(), true);
    await f.race.close();
  }));

test('N22-11: close() racing with in-flight fallback leaves zero pending timers', t =>
  withFallbackTimers(t, async f => {
    const writeEntered = Promise.withResolvers(), allowWrite = Promise.withResolvers();
    const write = f.store.write.bind(f.store);
    t.mock.method(f.store, 'write', async (key, value) => {
      if (key === 'race') {
        writeEntered.resolve();
        await allowWrite.promise;
      }
      return write(key, value);
    });
    const fallingBack = f.race.setFallbackMode(egg, 'A3', true);
    await writeEntered.promise;
    const closing = f.race.close();
    allowWrite.resolve();
    await Promise.all([fallingBack, closing]);
  }));

test('C-16/W-03: attaching to a cloud lobby adopts allowEmptyTeams and minTeamDenom with fallback and no public leak', async t => {
  const f = await fixture(t, false);
  await f.race.setSourceMode('local-sim');
  f.core.createRound(round);
  const raw = { ...f.core.getAdminSnapshot(1000), allowEmptyTeams: true, minTeamDenom: 10 };
  const respond = () => ({ ok: true, status: 200, json: async () => raw }); // preserve NaN
  function checkConfig(state, allowEmptyTeams, minTeamDenom) {
    assert.equal(state.allowEmptyTeams, allowEmptyTeams);
    assert.equal(state.minTeamDenom, minTeamDenom);
  }
  f.respond = respond;
  await f.race.setSourceMode('cloud');
  assert.equal(f.state().state, 'LOBBY');
  checkConfig(f.state(), true, 10);
  checkConfig((await f.disk()).lastSnapshot, true, 10);

  f.respond = () => failure(503);
  await f.restart();
  assert.equal(f.state().connected, false);
  checkConfig(f.state(), true, 10);
  delete raw.allowEmptyTeams;
  delete raw.minTeamDenom;
  f.respond = respond;
  await f.race.refresh();
  assert.equal(f.state().connected, true);
  checkConfig(f.state(), true, 10);
  raw.roundId = 'r2';
  await f.race.refresh();
  assert.equal(f.state().roundId, 'r2');
  checkConfig(f.state(), false, 1);
  raw.allowEmptyTeams = 'yes';
  for (const value of [0, -2, 1.5, '10', NaN]) {
    raw.minTeamDenom = value;
    await f.race.refresh();
    assert.equal(f.state().connected, true);
    checkConfig(f.state(), false, 1);
  }
  raw.allowEmptyTeams = true;
  await f.race.refresh();
  checkConfig((await f.disk()).lastSnapshot, true, 1);
  raw.minTeamDenom = 7;
  await f.race.refresh();
  checkConfig((await f.disk()).lastSnapshot, true, 7);
});

test('C-16/W-03: unchanged IDLE defaults do not trigger writes', async t => {
  const f = await fixture(t, false);
  const write = t.mock.method(f.store, 'write');
  await f.race.refresh();
  assert.equal(f.state().state, 'IDLE');
  assert.equal(write.mock.callCount(), 0);
});

test('C-13: charge interval survives projection, persistence and offline restart', async t => {
  const f = await fixture(t, false);
  const created = await f.race.createRound({ ...round, mode: 'charge', durationMs: 12000 });
  for (const view of [created, f.race.getPublicRaceView(), f.state(), f.views.at(-1), (await f.disk()).lastSnapshot]) {
    assert.equal(view.batchIntervalMs, 2000);
  }
  f.respond = () => failure(503);
  await f.restart();
  assert.equal(f.state().connected, false);
  assert.equal(f.race.getPublicRaceView().batchIntervalMs, 2000);
  const raw = f.core.getAdminSnapshot(1000);
  raw.batchIntervalMs = 0;
  raw.startAt = 1000;
  raw.endAt = 19000;
  f.respond = () => Response.json(raw);
  await f.race.refresh();
  assert.equal(f.state().batchIntervalMs, 2000); // saved configuration takes priority
  raw.batchIntervalMs = 2500;
  await f.race.refresh();
  assert.equal(f.state().batchIntervalMs, 2500);
});

test('C-13: missing and invalid intervals fall back to six batches with a 1ms minimum', async t => {
  const f = await fixture(t);
  const raw = { ...f.core.getAdminSnapshot(1000), mode: 'charge', startAt: 1000, endAt: 13005 };
  f.respond = () => ({ ok: true, status: 200, json: async () => raw }); // preserve NaN
  delete raw.batchIntervalMs;
  for (const value of [undefined, 0, -1, 1.5, '1000', NaN]) {
    if (value !== undefined) raw.batchIntervalMs = value;
    await f.race.refresh();
    assert.equal(f.state().batchIntervalMs, 2000);
  }
  raw.endAt = 1001;
  await f.race.refresh();
  assert.equal(f.state().batchIntervalMs, 1);
});

function publishedSnapshot(f, winners = ['blue']) {
  return { ...f.core.getAdminSnapshot(1000), state: 'PUBLISHED', mode: winners.length ? 'race' : 'coop',
    coopUnlocked: true, sealedResult: { ranking: winners.map(teamId => ({ teamId, rank: 1 })) } };
}

function checkSilentPublication(f, raw) {
  assert.ok(f.views.length);
  for (const view of [...f.views, f.race.getPublicRaceView()]) {
    assert.equal(view.state, 'PUBLISHED');
    assert.equal(view.roundId, raw.roundId);
    assert.deepEqual(view.sealedResult.ranking, raw.sealedResult.ranking);
    assert.equal(view.lastCue, null);
  }
}

for (const winners of [['blue'], ['red', 'blue'], []]) {
  test('C-11/C-17: live publication cues once for ' + (winners.join('+') || 'coop'), async t => {
    const f = await fixture(t);
    const raw = publishedSnapshot(f, winners);
    f.respond = () => Response.json(raw);
    raw.state = 'SEALED';
    await f.race.refresh();
    f.views.length = 0;
    raw.state = 'PUBLISHED';
    await f.race.refresh();
    await f.race.refresh();
    const cues = f.views.map(v => v.lastCue).filter(Boolean);
    assert.deepEqual(cues.map(c => c.id), winners.length ? ['winner', 'coop_unlock'] : ['coop_unlock']);
    if (winners.length) {
      assert.deepEqual(cues[0].winners, winners);
      if (winners.length === 1) assert.equal(cues[0].teamId, 'blue');
      else assert.equal('teamId' in cues[0], false);
    }
    raw.state = 'SEALED';
    await f.race.refresh();
    f.views.length = 0;
    raw.state = 'PUBLISHED';
    await f.race.refresh();
    checkSilentPublication(f, raw);
    assert.equal(f.state().history.length, 1);
  });
}

test('C-11: startup, source reattachment and cloud origin changes project results silently', async t => {
  const f = await fixture(t);
  const raw = publishedSnapshot(f);
  f.respond = () => Response.json(raw);
  f.views.length = 0;
  await f.restart(); // saved lobby, same round published while offline
  checkSilentPublication(f, raw);
  assert.equal((await f.race.setSourceMode('local-sim')).state, 'IDLE');
  f.views.length = 0;
  await f.race.setSourceMode('cloud');
  checkSilentPublication(f, raw);
  raw.roundId = 'r2';
  f.views.length = 0;
  await f.race.updateCloudConfig({ cloudBaseUrl: B, adminBearerSecret: 'private-value' });
  checkSilentPublication(f, raw);
});

test('C-18: monotonic cooldown retains a throttled leader and ties reset the baseline', async t => {
  const f = await fixture(t);
  let mono = 0, wall = 100000;
  await f.restart({ now: () => wall, monotonicNow: () => mono });
  async function sample(...leaders) {
    const raw = { ...f.core.getAdminSnapshot(wall), state: 'RUNNING', startAt: 90000, endAt: 130000 };
    for (const id of leaders) raw.teams[id].totalTaps = 10;
    f.respond = () => Response.json(raw);
    await f.race.refresh();
    return f.state().lastCue;
  }
  assert.equal((await sample('red')).id, 'start');
  const blue = await sample('blue');
  assert.equal(blue.id, 'leader_change');
  assert.equal(blue.teamId, 'blue');
  wall += 10000;
  mono = 500;
  assert.deepEqual(await sample('green'), blue);
  wall -= 60000;
  mono = 4000;
  const green = await sample('green');
  assert.equal(green.id, 'leader_change');
  assert.equal(green.teamId, 'green');
  assert.equal(green.at, wall);
  mono = 8000;
  assert.deepEqual(await sample('green', 'red'), green);
  assert.deepEqual(await sample('red'), green);
  assert.equal((await sample('blue')).teamId, 'blue');
});

for (const mode of ['cloud', 'local-sim']) {
  test('SEC-03: origin change clears bearer before any request in ' + mode, async t => {
    const f = await fixture(t, false);
    if (mode === 'local-sim') await f.race.setSourceMode(mode);
    const before = f.calls.length;
    const state = await f.race.updateCloudConfig({ cloudBaseUrl: B });
    checkSafe(state);
    assert.equal(state.cloudBaseUrl, B);
    assert.equal(state.hasCloudConfig, false);
    assert.equal((await f.store.read('secrets')).adminBearerSecret, '');
    const audit = await readFile(join(f.store.dir, 'audit.ndjson'), 'utf8');
    const config = audit.trim().split('\n').map(JSON.parse).findLast(entry => entry.action === 'RACE_CLOUD_CONFIG');
    checkSafe(config.details);
    assert.equal(config.details.clearedBearer, true);
    if (mode === 'cloud') {
      assert.equal(state.connected, false);
      await assert.rejects(f.race.refresh(), conflict('CLOUD_NOT_CONFIGURED'));
      await assert.rejects(f.race.createRound(round), conflict('CLOUD_NOT_CONFIGURED'));
    }
    await assert.rejects(f.race.setSourceMode('cloud'), conflict('CLOUD_NOT_CONFIGURED'));
    assert.equal(f.calls.length, before);
    await f.race.updateCloudConfig({ adminBearerSecret: 'worker-b-secret' });
    if (mode === 'local-sim') await f.race.setSourceMode('cloud');
    assert.equal(f.state().connected, true);
    assert.equal(f.state().hasCloudConfig, true);
    assert.ok(f.calls.length > before);
    for (const call of f.calls.slice(before)) {
      assert.equal(new URL(call.url).origin, B);
      assert.equal(call.auth, 'Bearer worker-b-secret');
    }
  });
}

test('SEC-03: same origin retains bearer and explicit rotation uses only the new bearer', async t => {
  const f = await fixture(t, false);
  await f.race.updateCloudConfig({ cloudBaseUrl: A + ':443/' });
  assert.equal((await f.store.read('secrets')).adminBearerSecret, 'private-value');
  assert.equal(f.calls.at(-1).auth, 'Bearer private-value');
  const before = f.calls.length;
  await f.race.updateCloudConfig({ cloudBaseUrl: B, adminBearerSecret: 'worker-b-secret' });
  assert.equal((await f.store.read('secrets')).adminBearerSecret, 'worker-b-secret');
  assert.equal(f.state().connected, true);
  assert.deepEqual(f.calls.slice(before).map(c => [new URL(c.url).origin, c.auth]), [[B, 'Bearer worker-b-secret']]);
});

test('SEC-03: validate both credentials before changing origin or writing secrets', async t => {
  const f = await fixture(t, false);
  const before = await f.store.read('secrets');
  for (const key of ['adminBearerSecret', 'playerHmacSecret']) {
    for (const value of ['', 'a', '12345', 'aaaaaa', 'ababab', 'has space', 'abc123é', 'abc' + 'x'.repeat(4094)]) {
      await assert.rejects(f.race.updateCloudConfig({ cloudBaseUrl: B, [key]: value }),
        { code: 'INVALID_CREDENTIAL', status: 400 });
      assert.deepEqual(await f.store.read('secrets'), before);
    }
  }
  for (const value of ['secret', 'longer-secret']) {
    await f.race.updateCloudConfig({ adminBearerSecret: value, playerHmacSecret: value });
    const saved = await f.store.read('secrets');
    assert.equal(saved.adminBearerSecret, value);
    assert.equal(saved.playerHmacSecret, value);
  }
});

async function abandon(t) {
  const f = await fixture(t);
  f.respond = () => failure(503);
  await assert.rejects(f.race.refresh(), unavailable);
  await f.race.setSourceMode('local-sim', 'A3', true);
  assert.equal(f.state().pendingCloudAbortRoundId, 'r1');
  assert.equal((await f.disk()).pendingCloudAbortUrl, A);
  f.respond = null;
  return f;
}

test('forced local switch pins abort to A and permits credential rotation', async t => {
  const f = await abandon(t);
  const files = () => Promise.all(['race', 'secrets'].map(key => readFile(join(f.store.dir, key + '.json'))));
  const before = await files();
  await assert.rejects(f.race.updateCloudConfig({ cloudBaseUrl: B }), conflict('PENDING_CLOUD_ABORT'));
  assert.deepEqual(await files(), before);
  await f.race.updateCloudConfig({ adminBearerSecret: 'fixed-secret' });
  await f.race.setSourceMode('cloud');
  assert.equal(f.calls.find(c => c.path === 'abort').auth, 'Bearer fixed-secret');
  assert.equal(f.core.state, 'ABORTED');
  assert.equal((await f.disk()).pendingCloudAbortUrl, undefined);
});

test('external endpoint change cannot redirect an abort', async t => {
  const f = await abandon(t);
  await f.store.write('secrets', { ...await f.store.read('secrets'), cloudBaseUrl: B });
  await f.restart();
  await assert.rejects(f.race.setSourceMode('cloud'), conflict('PENDING_CLOUD_ABORT'));
  assert.equal(f.state().pendingCloudAbortUrl, A);
  assert.ok(!f.calls.some(c => c.url.startsWith(B)));
  await f.race.updateCloudConfig({ cloudBaseUrl: A, adminBearerSecret: 'worker-a-secret' });
  await f.race.setSourceMode('cloud');
  assert.equal(f.core.state, 'ABORTED');
});

test('operator clear writes and audits origin before changing secrets', async t => {
  const f = await abandon(t);
  const write = f.store.write;
  f.store.write = async (key, value) => {
    if (key === 'secrets') {
      assert.equal((await f.disk()).pendingCloudAbortRoundId, undefined);
      const audit = await readFile(join(f.store.dir, 'audit.ndjson'), 'utf8');
      assert.match(audit, /RACE_CLOUD_ABORT_RECONCILED.*r1.*worker-a.test.*operator_cleared/);
    }
    await write(key, value);
  };
  await f.race.updateCloudConfig({ cloudBaseUrl: B, adminBearerSecret: 'worker-b-secret', clearPendingCloudAbort: true });
  await f.race.setSourceMode('cloud');
  assert.equal(f.state().cloudBaseUrl, B);
  assert.ok(!f.calls.some(c => c.path === 'abort'));
});

test('HTTP, JSON, domain and ACK errors remain distinct', async t => {
  const f = await fixture(t);
  for (const status of [408, 429, 500, 502, 503, 504]) {
    f.respond = () => failure(status, 'INVALID_STATE');
    await assert.rejects(f.race.refresh(), unavailable);
  }
  for (const status of [401, 403]) {
    f.respond = () => failure(status);
    const before = f.calls.length;
    await assert.rejects(f.race.abort(), { code: 'UNAUTHORIZED', status: 401 });
    assert.equal(f.calls.length, before + 1);
  }
  for (const status of [200, 409]) {
    f.respond = () => failure(status, 'INVALID_STATE');
    await assert.rejects(f.race.abort(), conflict('INVALID_STATE'));
  }
  f.respond = () => new Response('bad');
  await assert.rejects(f.race.refresh(), unavailable);
  f.respond = () => Response.json({ ok: true, opId: 'wrong' });
  await assert.rejects(f.race.abort(), { code: 'INVALID_ACK', status: 502 });
});

for (const error of [503, 502, 504, 401, 'hang', 'bad ACK']) {
  test('fallback remains immediate during ' + error, async t => {
    const f = await fixture(t);
    f.respond = () => error === 'hang' ? hang() : error === 'bad ACK' ? Response.json(null) : failure(error);
    for (const mode of [egg, 'menti-100-points']) {
      const start = performance.now();
      const result = await f.race.setFallbackMode(mode, 'staff-only', true);
      assert.ok(performance.now() - start < 300);
      assert.equal(result.connected, false);
      assert.equal(f.views.at(-1).fallbackMode, mode);
      assert.equal((await f.disk()).fallbackMode, mode);
      assert.equal((await f.disk()).pendingCloudAbortUrl, A);
      assert.equal(f.state().pendingCloudAbortRoundId, 'r1');
      await until(() => f.calls.some(c => c.path === 'abort'));
    }
    await assert.rejects(f.race.publish(), conflict('INVALID_STATE'));
    await assert.rejects(f.race.startCountdown(), conflict('INVALID_STATE'));
    if (error === 401) {
      f.respond = null;
      await f.race.updateCloudConfig({ adminBearerSecret: 'fixed-secret' });
      assert.equal(f.state().pendingCloudAbortRoundId, null);
      assert.equal(f.core.state, 'ABORTED');
    }
  });
}

test('online fallback projects first and aborts asynchronously', async t => {
  const f = await fixture(t);
  assert.equal((await f.race.setFallbackMode(egg, 'A3', true)).connected, false);
  await until(() => f.state().state === 'ABORTED');
  assert.equal(f.state().connected, true);
  assert.equal(f.state().pendingCloudAbortRoundId, null);
  assert.deepEqual(f.calls.find(c => c.path === 'abort').body, { roundId: 'r1', opId: 'fallback-abort-r1' });
});

async function loseRound(t, commit = true, priorFallback = 'none') {
  const f = await fixture(t, false);
  if (priorFallback !== 'none') await f.race.setFallbackMode(priorFallback);
  f.respond = (path, body) => {
    if (commit && path === 'round' && f.core.state === 'IDLE') f.core.createRound(body);
    throw new Error('offline');
  };
  await assert.rejects(f.race.createRound(round), unavailable);
  const posts = f.calls.filter(c => c.path === 'round');
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0].body, posts[1].body);
  assert.deepEqual((await f.disk()).pendingCloudRound, { ...round, cloudBaseUrl: A });
  assert.equal(f.state().state, 'IDLE');
  assert.equal(f.state().pendingCloudRoundUrl, A);
  return f;
}

for (const scenario of ['lost', 'restart', 'uncommitted']) {
  test('fallback promotes uncertain create after ' + scenario, async t => {
    const f = await loseRound(t, scenario !== 'uncommitted');
    if (scenario === 'restart') await f.restart();
    await assert.rejects(f.race.setFallbackMode(egg, 'A3', false), conflict('ROUND_ACTIVE'));
    await assert.rejects(f.race.createRound(), unavailable);
    assert.equal(f.calls.filter(c => c.path === 'round').length, 2);
    await f.race.setFallbackMode(egg, 'A3', true);
    assert.equal(f.state().pendingCloudAbortUrl, A);
    assert.equal(f.state().pendingCloudAbortRoundId, 'r1');
    assert.equal((await f.disk()).pendingCloudRound, undefined);
    const audit = await readFile(join(f.store.dir, 'audit.ndjson'), 'utf8');
    const fallback = audit.trim().split('\n').map(JSON.parse).findLast(entry => entry.action === 'RACE_FALLBACK');
    assert.deepEqual(fallback.details, {
      fallbackMode: egg, roundId: 'r1', pendingCloudAbortRoundId: 'r1', pendingCloudAbortUrl: A,
    });
    f.respond = null;
    await f.race.refresh();
    assert.equal(f.core.state, scenario === 'uncommitted' ? 'IDLE' : 'ABORTED');
    assert.equal(f.state().state, f.core.state);
    assert.equal(f.state().fallbackMode, egg);
    assert.equal(f.state().pendingCloudAbortRoundId, null);
  });
}

test('pending create pins snapshot origin and forced switch promotes it', async t => {
  const f = await loseRound(t);
  await assert.rejects(f.race.setSourceMode('local-sim'), unavailable);
  await assert.rejects(f.race.updateCloudConfig({ cloudBaseUrl: B }), conflict('PENDING_CLOUD_ROUND'));
  await f.store.write('secrets', { ...await f.store.read('secrets'), cloudBaseUrl: B });
  await f.restart();
  await assert.rejects(f.race.refresh(), conflict('PENDING_CLOUD_ROUND'));
  assert.ok(!f.calls.some(c => c.url.startsWith(B)));
  await f.race.setSourceMode('local-sim', 'A3', true);
  assert.equal(f.state().pendingCloudAbortUrl, A);
  assert.equal(f.state().pendingCloudRoundId, null);
});

test('unforced switch discovers lobby and blocks', async t => {
  const f = await loseRound(t);
  f.respond = null;
  await assert.rejects(f.race.setSourceMode('local-sim'), conflict('ROUND_ACTIVE'));
  assert.equal(f.state().state, 'LOBBY');
  assert.equal(f.state().pendingCloudRoundId, null);
});

for (const statuses of [[401], [409], [502, 409], [502, 401]]) {
  test('create outcome ' + statuses.join(' then '), async t => {
    const f = await fixture(t, false);
    let i = 0;
    f.respond = () => failure(statuses[i++], 'INVALID_STATE');
    await assert.rejects(f.race.createRound(round), { status: statuses.at(-1) });
    assert.equal(i, statuses.length);
    assert.equal(f.state().pendingCloudRoundId, i === 2 && statuses[1] === 401 ? 'r1' : null);
    assert.equal((await f.disk()).pendingCloudRound?.roundId ?? null, f.state().pendingCloudRoundId);
  });
}

test('lost post-create snapshot recovers by polling without another POST', async t => {
  const f = await fixture(t, false);
  await f.race.setFallbackMode(egg);
  f.respond = (path, body) => {
    if (path === 'snapshot') return failure(503);
    f.core.createRound(body);
    return Response.json({ ok: true, opId: body.opId });
  };
  await assert.rejects(f.race.createRound(round), unavailable);
  assert.equal(f.state().pendingCloudRoundId, 'r1');
  f.respond = null;
  await until(() => f.state().state === 'LOBBY');
  assert.equal(f.state().fallbackMode, 'none');
  assert.equal((await f.disk()).fallbackMode, 'none');
  assert.equal((await f.disk()).pendingCloudRound, undefined);
  assert.equal(f.calls.filter(c => c.path === 'round').length, 1);
});

test('timeouts cover ignored signals in fetch and JSON and tolerate late rejection', async t => {
  const f = await fixture(t, true, 25);
  const keepAlive = setTimeout(() => {}, 2000);
  t.after(() => clearTimeout(keepAlive));
  for (const json of [false, true]) {
    const late = Promise.withResolvers();
    f.respond = () => json ? { status: 200, ok: true, json: () => late.promise } : late.promise;
    await assert.rejects(f.race.refresh(), unavailable);
    late.reject(new Error('late'));
  }
});

test('failed source and fallback writes preserve cloud state and polling', async t => {
  const f = await fixture(t);
  f.respond = () => failure(503);
  await assert.rejects(f.race.refresh(), unavailable);
  const disk = await f.disk(), state = f.state();
  const write = f.store.write;
  f.store.write = async (key, value) => {
    if (key === 'race') throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    await write(key, value);
  };
  const force = () => f.race.setSourceMode('local-sim', 'A3', true);
  for (const action of [force, () => f.race.setFallbackMode(egg, 'A3', true)]) {
    await assert.rejects(action(), { code: 'EPERM' });
    assert.deepEqual(f.state(), state);
    assert.deepEqual(await f.disk(), disk);
    assert.equal(f.state().pendingCloudAbortRoundId, null);
    assert.equal(f.state().sourceMode, 'cloud');
    assert.equal(f.state().state, 'LOBBY');
    assert.equal(f.state().roundId, 'r1');
  }
  f.store.write = write;
  f.respond = null;
  await until(() => f.state().connected);
  f.respond = () => failure(503);
  await assert.rejects(f.race.refresh(), unavailable);
  await force();
  assert.equal(f.state().sourceMode, 'local-sim');
  assert.equal((await f.disk()).pendingCloudAbortRoundId, 'r1');
});

test('operator interrupts a hung snapshot poll without a false disconnect', async t => {
  const f = await fixture(t);
  let polling = false;
  f.respond = () => {
    polling = true;
    return hang();
  };
  await until(() => polling);
  const start = performance.now();
  await assert.rejects(f.race.updateCloudConfig({ cloudBaseUrl: B }), conflict('ROUND_ACTIVE'));
  assert.ok(performance.now() - start < 300);
  assert.equal(f.state().connected, true);
  assert.ok(f.views.every(view => view.connected));
});

for (const committed of [true, false]) {
  test('lost create recovers ' + (committed ? 'visible LOBBY' : 'IDLE with prior fallback'), async t => {
    const f = await loseRound(t, committed, egg);
    assert.equal(f.state().fallbackMode, egg);
    f.respond = null;
    await f.race.refresh();
    const expected = committed ? 'none' : egg;
    assert.equal(f.state().state, committed ? 'LOBBY' : 'IDLE');
    assert.equal(f.views.at(-1).fallbackMode, expected);
    const saved = await f.disk();
    assert.equal(saved.fallbackMode, expected);
    assert.equal(saved.pendingCloudRound, undefined);
  });
}

test('explicit round clear permits switching endpoints without an abort', async t => {
  const f = await loseRound(t, false);
  f.respond = null;
  await f.race.updateCloudConfig({ cloudBaseUrl: B, adminBearerSecret: 'worker-b-secret', clearPendingCloudRound: true });
  assert.equal(f.state().pendingCloudRoundId, null);
  assert.equal(f.state().cloudBaseUrl, B);
  assert.ok(!f.calls.some(call => call.path === 'abort'));
});

test('failed local command leaves core, config and fallback available for retry', async t => {
  const f = await fixture(t, false);
  await f.race.setSourceMode('local-sim');
  await f.race.setFallbackMode(egg);
  const before = f.state();
  const write = f.store.write;
  f.store.write = async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  const create = () => f.race.createRound({ ...round, allowEmptyTeams: true });
  await assert.rejects(create(), { code: 'EPERM' });
  assert.deepEqual(f.state(), before);
  f.store.write = write;
  await f.race.refresh();
  assert.equal(f.state().state, 'IDLE');
  assert.equal((await create()).fallbackMode, 'none');
  assert.equal((await f.race.setFallbackMode(egg, 'A3', true)).state, 'ABORTED');
});

test('legacy abort binds on load and malformed markers fail startup', async t => {
  const f = await abandon(t);
  const record = await f.disk();
  delete record.pendingCloudAbortUrl;
  await f.store.write('race', record);
  await f.restart();
  assert.equal(f.state().pendingCloudAbortUrl, A);
  for (const patch of [{ pendingCloudAbortUrl: 'file:///bad' }, { pendingCloudRound: null },
    { pendingCloudAbortUrl: A, pendingCloudAbortRoundId: undefined },
    { pendingCloudAbortUrl: A, pendingCloudAbortRoundId: null },
    { pendingCloudRound: { ...round, cloudBaseUrl: A + '/bad' } },
    { pendingCloudRound: { roundId: 'r1', cloudBaseUrl: A } }]) {
    await f.store.write('race', { ...record, ...patch });
    await f.race.close().catch(() => {});
    f.race = createRaceService({ store: f.store });
    await assert.rejects(f.race.ready, { code: 'INVALID_RACE_STORE', status: 500 });
  }
});

const unsafeSwing = 'RECOVERY_SCORE_SWING_UNSAFE';

for (const source of ['mock', 'RaceCore']) {
  test('S11: ' + source + ' recovery abort survives offline restart and reset preserves history', async t => {
    const f = await fixture(t);
    if (source === 'mock') {
      f.respond = () => Response.json({ ...f.core.getAdminSnapshot(1000), state: 'ABORTED', abortReason: unsafeSwing });
    } else {
      for (const id of Object.keys(f.core.getAdminSnapshot(1000).teams)) {
        f.core.claimSeat('seat-' + id, id, 1, 1000);
      }
      assert.equal(f.core.startCountdown(1000).ok, true);
      // Recovery left the first batch missing for every team in a tied race.
      f.core.recoveryThrough = 1;
      assert.equal(f.core.advanceClock(f.core.sealAt), 'ABORTED');
    }
    await f.race.refresh();
    assert.equal(f.state().abortReason, unsafeSwing);
    assert.equal(f.state().history[0].abortReason, unsafeSwing);
    assert.equal((await f.disk()).lastSnapshot.abortReason, unsafeSwing);
    const audit = await readFile(join(f.store.dir, 'audit.ndjson'), 'utf8');
    const aborted = audit.trim().split('\n').map(JSON.parse).find(e => e.action === 'RACE_ABORTED');
    checkSafe(aborted.details);
    assert.equal(aborted.details.abortReason, unsafeSwing);

    f.respond = () => failure(503);
    await f.restart();
    assert.equal(f.state().abortReason, unsafeSwing);
    assert.equal(f.state().history[0].abortReason, unsafeSwing);
    f.respond = (path, body) => path === 'reset'
      ? Response.json({ ok: true, opId: body.opId })
      : Response.json(new RaceCore().getAdminSnapshot(2000));
    await f.race.reset();
    assert.equal(f.state().abortReason, null);
    assert.equal(f.state().history[0].abortReason, unsafeSwing);
    assert.equal((await f.disk()).lastSnapshot.abortReason, null);
  });
}

test('S11: reject untrusted and out-of-state reasons, including restored history', async t => {
  const f = await fixture(t);
  const raw = f.core.getAdminSnapshot(1000);
  for (const abortReason of ['private-value', { name: 'private-value' }, 'UNKNOWN_REASON', unsafeSwing]) {
    const state = abortReason === unsafeSwing ? 'PUBLISHED' : 'ABORTED';
    const roundId = 'r-' + f.state().history.length;
    f.respond = () => Response.json({ ...raw, roundId, state, abortReason, sealedResult: { ranking: [] } });
    await f.race.refresh();
    assert.equal(f.state().abortReason, null);
    assert.equal(f.state().history.at(-1).abortReason, null);
    assert.equal((await f.disk()).lastSnapshot.abortReason, null);
  }
  const saved = await f.disk();
  saved.history[0].abortReason = { name: 'private-value' };
  delete saved.history[1].abortReason;
  saved.history.at(-1).abortReason = unsafeSwing;
  saved.lastSnapshot.abortReason = unsafeSwing;
  await f.store.write('race', saved);
  f.respond = () => failure(503);
  await f.restart();
  assert.equal(f.state().abortReason, null);
  assert.deepEqual(f.state().history.map(h => h.abortReason), [null, null, null, null]);
});

test('S11: EPERM leaves the previous view and reason intact, including reason-only changes', async t => {
  const f = await fixture(t);
  f.core.abort(unsafeSwing);
  for (const reason of [unsafeSwing, null]) {
    f.respond = () => Response.json({ ...f.core.getAdminSnapshot(1000), abortReason: reason });
    const before = f.state(), disk = await f.disk(), projections = f.views.length;
    const write = f.store.write;
    f.store.write = async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
    await assert.rejects(f.race.refresh(), { code: 'EPERM' });
    assert.deepEqual(f.state(), before);
    assert.deepEqual(await f.disk(), disk);
    assert.equal(f.views.length, projections);
    f.store.write = write;
    await f.race.refresh();
    assert.equal(f.state().abortReason, reason);
    assert.equal((await f.disk()).lastSnapshot.abortReason, reason);
  }
});

async function fallbackFixture(t, source) {
  if (source === 'pending') return loseRound(t);
  const f = await fixture(t, source === 'cloud');
  if (source === 'local-sim') {
    await f.race.setSourceMode(source);
    await f.race.createRound(round);
  }
  return f;
}

async function rejectFallback(t, f, options, error = conflict('ROUND_MISMATCH')) {
  const before = f.state(), projections = f.views.length;
  const write = t.mock.method(f.store, 'write');
  try {
    await assert.rejects(f.race.setFallbackMode(egg, 'A3', { abortActive: true, ...options }), error);
    assert.equal(write.mock.callCount(), 0);
    assert.deepEqual(f.state(), before);
    assert.equal(f.views.length, projections);
  } finally {
    write.mock.restore();
  }
}

for (const source of ['cloud', 'local-sim', 'pending']) {
  test('S02: stale fallback leaves ' + source + ' untouched', async t => {
    const f = await fallbackFixture(t, source);
    const field = source === 'pending' ? 'expectedPendingRoundId' : 'expectedRoundId';
    for (const abortActive of [false, true]) {
      await rejectFallback(t, f, { abortActive, [field]: null });
      await rejectFallback(t, f, { abortActive, [field]: 'r-old' });
    }
    if (source === 'pending') {
      await rejectFallback(t, f, { expectedRoundId: 'r1' });
      f.respond = undefined;
      await f.race.refresh();
      assert.equal(f.state().state, 'LOBBY');
      assert.equal(f.state().pendingCloudRoundId, null);
      await rejectFallback(t, f, { expectedPendingRoundId: 'r1' });
    }
    // Legacy positional calls still abort the original round.
    const result = await f.race.setFallbackMode(egg, 'A3', true);
    assert.equal(result.fallbackMode, egg);
    if (source === 'local-sim') assert.equal(result.state, 'ABORTED');
    else assert.equal(result.pendingCloudAbortRoundId, 'r1');
  });

  for (const signature of ['fourth', 'third', 'body']) {
    test('S02: matching ' + source + ' fallback via ' + signature, async t => {
      const f = await fallbackFixture(t, source);
      const ids = { expectedRoundId: source === 'pending' ? null : 'r1',
        expectedPendingRoundId: source === 'pending' ? 'r1' : null };
      const apply = options => {
        if (signature === 'fourth') return f.race.setFallbackMode(egg, 'A3', true, options);
        if (signature === 'third') return f.race.setFallbackMode(egg, 'A3', { abortActive: true, ...options });
        return f.race.setFallbackMode({ fallbackMode: egg, actor: 'A3', abortActive: true, ...options });
      };
      await assert.rejects(apply({ ...ids, expectedRoundId: 'r-old' }), conflict('ROUND_MISMATCH'));
      await assert.rejects(apply({ ...ids, expectedPendingRoundId: 'r-other' }), conflict('ROUND_MISMATCH'));
      const result = await apply(ids);
      assert.equal(result.fallbackMode, egg);
      assert.equal(result.pendingCloudRoundId, null);
      if (source === 'local-sim') assert.equal(result.state, 'ABORTED');
      else assert.equal(result.pendingCloudAbortRoundId, 'r1');
    });
  }
}

test('S02: validate both expectations before matching or aborting', async t => {
  const f = await fixture(t);
  const invalid = { code: 'INVALID_ROUND', status: 400 };
  for (const id of ['', 'bad id', 'seatNonce', 0, false, {}, ['r1']]) {
    await rejectFallback(t, f, { expectedRoundId: id }, invalid);
    await rejectFallback(t, f, { expectedRoundId: null, expectedPendingRoundId: id }, invalid);
  }
});
