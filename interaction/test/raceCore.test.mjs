import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { signSeatToken, verifySeatToken, timingSafeEqualStr, TEAM_IDS, TEAMS } from '../cloud/src/hmac.js';
import { RaceCore } from '../cloud/src/raceCore.js';
import worker, { RaceRoom } from '../cloud/src/worker.js';

const secret = 'unit-test-secret';
const nonce = id => 'test_' + id;
const seat = { teamId: 'red', seatNonce: nonce('red'), ver: 1 };
const roundId = 'test-round';
const start = 5000;

function lobby(options = {}) {
  const core = new RaceCore();
  assert.equal(core.createRound({ roundId, ...options }).ok, true);
  return core;
}

function game(options = {}) {
  const core = lobby(options);
  for (const id of TEAM_IDS) assert(core.claimSeat(nonce(id), id, 1, 0).ok);
  assert(core.startCountdown(0).ok);
  return core;
}

function submit(core, seq, delta, overrides = {}, now = core.endAt) {
  return core.submitBatch({ roundId, seatNonce: seat.seatNonce, connEpoch: 1, seq, delta, ...overrides }, now);
}

test('six teams and WebCrypto match independent SHA-256 base64url signatures', async () => {
  assert.deepEqual(TEAM_IDS, ['red', 'orange', 'yellow', 'green', 'blue', 'purple']);
  assert.deepEqual(TEAM_IDS.map(id => TEAMS[id].mascot),
    ['三文魚飯糰', '明太子飯糰', '玉子飯糰', '紫菜飯糰', '吞拿魚飯糰', '梅子飯糰']);
  for (const teamId of TEAM_IDS) {
    const claims = { teamId, seatNonce: 'Aa9_-b', ver: 12 };
    const payload = teamId + '.Aa9_-b.12';
    const signature = createHmac('sha256', secret).update(payload).digest('base64url').slice(0, 16);
    const token = await signSeatToken(claims, secret);
    assert.equal(token, payload + '.' + signature);
    assert.deepEqual(await verifySeatToken(token, secret), claims);
    assert.equal(await verifySeatToken(token, secret + 'x'), null);
  }
});

test('authentication rejects malformed, tampered and noncanonical claims', async () => {
  const token = await signSeatToken(seat, secret);
  for (const invalid of [null, '', token + '.', token + 'x', token.replace('red', 'blue'),
    token.replace('test', 'oops'), token.replace('.1.', '.01.'), token.replace('.1.', '.2.'),
    token.slice(0, -1) + '!', token.replace('red', '__proto__')]) {
    assert.equal(await verifySeatToken(invalid, secret), null);
  }
  for (const bad of [{ teamId: 'grey' }, { seatNonce: '12345' }, { seatNonce: 'a'.repeat(33) },
    { seatNonce: 'abc.def' }, { ver: 0 }, { ver: -1 }, { ver: 1.25 }, { ver: '1' }, { ver: 2 ** 53 }]) {
    await assert.rejects(signSeatToken({ ...seat, ...bad }, secret), TypeError);
  }
  await assert.rejects(signSeatToken(seat, ''), TypeError);
  assert.equal(await verifySeatToken(token, ''), null);
  assert(timingSafeEqualStr('飯糰', '飯糰'));
  assert(!timingSafeEqualStr('abc', 'abc\0'));
  assert(!timingSafeEqualStr('abc', 'abd'));
  assert(!timingSafeEqualStr(undefined, 'undefined'));
});

test('FSM rejects invalid parameters and requires sealing before publication', () => {
  const core = new RaceCore();
  assert.equal(core.state, 'IDLE');
  assert.equal(core.startCountdown(0).ok, false);
  assert.equal(core.claimSeat(nonce('red'), 'red', 1, 0).code, 'ROUND_CLOSED');
  for (const bad of [{ roundId: '' }, { mode: 'other' }, { countdownMs: 0 }, { durationMs: -2 },
    { batchIntervalMs: Infinity }, { graceMs: 0 }, { batchCount: 0 }, { batchCount: 1.1 },
    { minTeamDenom: 0 }, { maxTapsPerBatch: -1 }, { maxTapsPerRound: -1 }, { allowEmptyTeams: 1 }]) {
    assert.equal(core.createRound({ roundId, ...bad }).ok, false);
    assert.equal(core.state, 'IDLE');
  }
  assert(core.createRound({ roundId, allowEmptyTeams: true }).ok);
  assert.equal(core.createRound({ roundId }).code, 'INVALID_STATE');
  assert.equal(core.publish().ok, false);
  assert(core.startCountdown(0).ok);
  assert.equal(core.startCountdown(1).ok, false);
  assert.equal(core.reset().ok, false);
  assert.equal(core.advanceClock(4999), 'COUNTDOWN');
  assert.equal(core.advanceClock(5000), 'RUNNING');
  assert.equal(core.advanceClock(34999), 'RUNNING');
  assert.equal(core.advanceClock(35000), 'SETTLING');
  assert.equal(core.advanceClock(37999), 'SETTLING');
  assert.equal(core.publish().ok, false);
  assert.equal(core.advanceClock(38000), 'SEALED');
  assert.equal(core.createRound({ roundId }).ok, false);
  assert(core.publish().ok);
  assert.equal(core.abort().ok, false);
  assert.equal(core.advanceClock(0), 'PUBLISHED');
  assert(core.createRound({ roundId: 'next' }).ok);
  assert.equal(core.sealedResult, null);
});

test('abort from each pre-publication phase is terminal, even after a clock jump', () => {
  for (const t of [null, 1, start, start + 30000, start + 50000]) {
    const core = t === null ? lobby() : game();
    if (t !== null) core.advanceClock(t);
    assert(core.abort().ok);
    assert.equal(core.advanceClock(1000000), 'ABORTED');
    assert.equal(core.publish().ok, false);
    assert.equal(core.getPublicSnapshot(1000000).sealedResult, null);
    assert(core.createRound({ roundId: 'replay' }).ok);
    assert.equal(core.seats.size, 0);
  }
});

test('zero-team guard, heartbeat boundary, unique claims and immutable locked seat counts', () => {
  const core = lobby({ minTeamDenom: 4, heartbeatTtlMs: 1000 });
  for (const id of TEAM_IDS) core.claimSeat(nonce(id), id, 1, id === 'purple' ? 0 : 1);
  core.claimSeat('red_seat2', 'red', 1, 10);
  assert.equal(core.claimSeat('red_seat2', 'red', 1, 20).connEpoch, 2);
  assert.equal(core.heartbeat('red_seat2', 1, 30).code, 'STALE_CONN');
  assert.deepEqual(core.startCountdown(1001), { ok: false, code: 'ZERO_TEAM_BLOCKED', emptyTeams: ['purple'] });
  assert.equal(core.state, 'LOBBY');
  assert.equal(core.lockedDenom, null);
  assert(core.heartbeat(nonce('purple'), 1, 1001).ok);
  assert(core.startCountdown(1001).ok);
  assert.equal(core.lockedSeats.size, 7);
  assert.equal(core.lockedDenom.red, 4);
  assert.equal(core.lockedCounts.red, 2);
  assert.throws(() => { core.lockedDenom.red = 10; }, TypeError);
  assert.equal(core.claimSeat('red_seat2', 'blue', 1, 1002).code, 'TEAM_MISMATCH');
  for (const t of [1002, 7000, 36002]) {
    assert.equal(core.claimSeat('new_player', 'red', 1, t).code, 'LATE_JOIN_SPECTATE');
    assert.equal(core.getPublicSnapshot(t).teams.red.activeCount, 2);
  }
});

test('revocation is monotone, idempotent and independent of the locked denominator', () => {
  const core = game();
  submit(core, 1, 17);
  const op = { opId: 'revoke', seatNonce: seat.seatNonce, minVer: 3 };
  const receipt = core.applyRevocation(op, 35010);
  assert.deepEqual(core.applyRevocation(op, 35015), receipt);
  assert.equal(core.telemetry.revocationCount, 1);
  assert.equal(submit(core, 2, 4).code, 'TOKEN_REVOKED');
  assert.equal(core.claimSeat(seat.seatNonce, 'red', 2, 35020).code, 'TOKEN_REVOKED');
  const replacement = core.claimSeat(seat.seatNonce, 'red', 3, 35021);
  assert.equal(replacement.confirmedTaps, 17);
  assert.equal(core.lockedDenom.red, 1);
  assert.equal(core.applyRevocation({ ...op, opId: 'old', minVer: 2 }, 35030).minVer, 3);
  assert.equal(submit(core, 2, 4, { connEpoch: replacement.connEpoch }).confirmedTaps, 21);
  core.abort();
  core.reset();
  core.createRound({ roundId: 'again' });
  assert.equal(core.claimSeat(seat.seatNonce, 'red', 1, 1).code, 'TOKEN_REVOKED');
  assert.equal(core.claimSeat(seat.seatNonce, 'red', 3, 1).confirmedTaps, 0);
});

test('revoked and expired seats never enter the countdown lock', () => {
  const core = lobby({ allowEmptyTeams: true });
  core.claimSeat('player1', 'red', 1, 4500);
  core.claimSeat('player2', 'blue', 1, 1);
  core.applyRevocation({ opId: 'first', seatNonce: 'player1', minVer: 2 }, 5000);
  assert(core.startCountdown(15100).ok);
  assert.equal(core.lockedSeats.size, 0);
  assert.equal(core.lockedDenom.red, 1);
  assert.equal(core.claimSeat('player2', 'blue', 1, 15101).code, 'LATE_JOIN_SPECTATE');
  assert.equal(submit(core, 1, 5, { seatNonce: 'player2' }).code, 'LATE_JOIN_SPECTATE');
});

test('takeover resumes exact confirmed values in RUNNING and SETTLING, old epochs cannot score', () => {
  const core = game();
  assert(submit(core, 2, 14, {}, start + 10000).ok);
  const next = core.claimSeat(seat.seatNonce, 'red', 1, start + 11000);
  assert.deepEqual(next, { ok: true, connEpoch: 2, previousEpoch: 1, confirmedTaps: 14, ackedSeqs: [2] });
  assert.equal(submit(core, 1, 10).code, 'STALE_CONN');
  assert.equal(core.telemetry.staleConnRejects, 1);
  assert.equal(submit(core, 1, 10, { connEpoch: 2 }).confirmedTaps, 24);
  assert.deepEqual(core.claimSeat(seat.seatNonce, 'red', 1, 35010).ackedSeqs, [1, 2]);
  assert.equal(submit(core, 6, 1, { connEpoch: 3 }, 37999).confirmedTaps, 25);
});

test('strict batch validation, 500ms tolerance and hard cutoff independent of alarms', () => {
  const core = game();
  assert.equal(submit(core, 1, 2, {}, 4999).code, 'NOT_RUNNING');
  assert.equal(submit(core, 1, 2, {}, 9499).code, 'EARLY_BATCH');
  assert(submit(core, 1, 2, {}, 9500).ok);
  assert.equal(submit(core, 2, 1, { roundId: 'other' }).code, 'ROUND_MISMATCH');
  for (const seq of [0, -1, 7, '1', 2.25, NaN, undefined]) assert.equal(submit(core, seq, 1).code, 'INVALID_SEQ');
  for (const delta of [-1, 1.1, '2', null, Infinity, NaN, undefined]) {
    assert.equal(submit(core, 2, delta).code, 'INVALID_DELTA');
  }
  assert.equal(submit(core, 4, 1, { missedBatches: null }).code, 'INVALID_BATCH');
  assert.equal(submit(core, 4, 1, { missedBatches: [null] }).code, 'INVALID_SEQ');
  assert.equal(submit(core, 2, 0).confirmedTaps, 2);
  assert.equal(submit(core, 6, 12, {}, 37999).confirmedTaps, 14);
  assert.equal(submit(core, 3, 1, {}, 38000).code, 'CUTOFF_PASSED');
  assert.equal(core.state, 'SEALED');
  assert.equal(core.sealedResult.coopTotal, 14);
  assert.equal(core.telemetry.lateRejects, 1);
  assert.throws(() => { core.sealedResult.teams.red.checkpointTotals[1]++; }, TypeError);
  assert.equal(submit(core, 3, 1, {}, 10000).ok, false);
});

test('invalid and conflicting piggybacks never partially apply, even inside one envelope', () => {
  const core = game();
  submit(core, 3, 4);
  const send = missedBatches => submit(core, 4, 10, { missedBatches });
  assert.equal(send([{ seq: 1, delta: 5 }, { seq: 2, delta: -1 }]).code, 'INVALID_DELTA');
  assert.equal(send([{ seq: 1, delta: 5 }, { seq: 3, delta: 7 }]).code, 'CONFLICT_BATCH');
  assert.equal(send([{ seq: 2, delta: 5 }, { seq: 2, delta: 7 }]).code, 'CONFLICT_BATCH');
  assert.equal(core.telemetry.conflictBatches, 2);
  assert.equal(core.teamTotal.red, 4);
  assert.deepEqual([...core.seats.get(seat.seatNonce).acceptedBatches], [[3, 4]]);
  const ack = send([{ seq: 2, delta: 5 }, { seq: 1, delta: 11 }, { seq: 2, delta: 5 }]);
  assert.deepEqual(ack.ackedSeqs, [1, 2, 3, 4]);
  assert.deepEqual(core.getPublicSnapshot(35000).teams.red.checkpointTotals, [0, 11, 16, 20, 30, 30, 30]);
});

test('per-segment and per-round clamps deduplicate raw and credited retries', () => {
  const core = game({ maxTapsPerRound: 120 });
  const result = submit(core, 3, 40, { missedBatches: [{ seq: 2, delta: 55 }, { seq: 1, delta: 250 }] });
  assert.deepEqual(result, { ok: true, confirmedTaps: 120, ackedSeqs: [1, 2, 3], clamped: true });
  for (const [seq, delta] of [[1, 250], [1, 100], [2, 20], [2, 55], [3, 0]]) {
    assert.equal(submit(core, seq, delta).confirmedTaps, 120);
  }
  assert.equal(submit(core, 1, 251).code, 'CONFLICT_BATCH');
  assert.equal(core.teamTotal.red, 120);
  assert.equal(core.telemetry.clampedBatches, 3);
  const full = game();
  for (const seq of [6, 3, 5, 4, 1, 2]) submit(full, seq, 9999);
  assert.equal(full.teamTotal.red, 600);
});

test('race uses cross-products, including tied averages with different denominators', () => {
  const core = lobby();
  for (const id of TEAM_IDS) core.claimSeat(nonce(id), id, 1, 0);
  core.claimSeat('another_red', 'red', 1, 0);
  core.startCountdown(0);
  for (const [id, total] of Object.entries({ red: 60, orange: 30, yellow: 29, green: 29, blue: 5, purple: 1 })) {
    submit(core, 1, total, { seatNonce: nonce(id) });
  }
  core.advanceClock(38000);
  assert.deepEqual(core.sealedResult.ranking.map(r => r.rank), [1, 1, 3, 3, 5, 6]);
  assert.equal(core.sealedResult.teams.red.avgDisplay, '30.00');
  assert.equal(core.sealedResult.teams.red.denom, 2);
  assert.equal(core.sealedResult.teams.orange.denom, 1);
});

test('cross-products differing by one beyond Number precision still give different ranks', () => {
  const cap = 3_000_000_000_000_000;
  const core = lobby({ allowEmptyTeams: true, maxTapsPerRound: cap, maxTapsPerBatch: cap });
  for (const [id, count] of [['red', 4], ['orange', 5]]) {
    for (let n = 0; n < count; n++) core.claimSeat(nonce(id) + n, id, 1, 0);
  }
  core.startCountdown(0);
  const red = 2_000_000_000_000_001;
  const orange = 2_500_000_000_000_001;
  assert.equal(red * 5, orange * 4);
  submit(core, 1, red, { seatNonce: 'test_red0' });
  submit(core, 1, orange, { seatNonce: 'test_orange0' });
  core.advanceClock(core.sealAt);
  assert.deepEqual(core.sealedResult.ranking.slice(0, 2), [{ teamId: 'red', rank: 1 }, { teamId: 'orange', rank: 2 }]);
});

test('identical displayed averages do not imply a tie', () => {
  const core = game({ minTeamDenom: 1000 });
  submit(core, 1, 1);
  submit(core, 1, 2, { seatNonce: nonce('green') });
  core.advanceClock(38000);
  assert.equal(core.sealedResult.teams.green.avgDisplay, core.sealedResult.teams.red.avgDisplay);
  assert.deepEqual(core.sealedResult.ranking.slice(0, 2), [{ teamId: 'green', rank: 1 }, { teamId: 'red', rank: 2 }]);
});

test('charge ranks earliest cumulative checkpoints after backfill, ties, then non-finishers', () => {
  const core = game({ mode: 'charge', chargeTarget: 30, minTeamDenom: 2 });
  const give = (id, seq, value) => submit(core, seq, value, { seatNonce: nonce(id) });
  give('red', 3, 100);
  give('orange', 2, 60);
  give('yellow', 5, 100);
  give('green', 2, 59);
  give('blue', 1, 55);
  give('purple', 1, 59);
  give('red', 2, 40);
  give('red', 1, 25);
  core.advanceClock(38000);
  const { teams, ranking } = core.sealedResult;
  assert.deepEqual(teams.red.checkpointTotals, [0, 25, 65, 165, 165, 165, 165]);
  assert.equal(teams.red.reachedSeq, 2);
  assert.equal(teams.orange.reachedSeq, 2);
  assert.equal(teams.yellow.reachedSeq, 5);
  assert.equal(teams.green.reachedSeq, null);
  assert.deepEqual(ranking.map(r => r.teamId), ['red', 'orange', 'yellow', 'green', 'purple', 'blue']);
  assert.deepEqual(ranking.map(r => r.rank), [1, 1, 3, 4, 4, 6]);
});

test('coop has no winners and unlocks exactly at the shared target', () => {
  for (const target of [45, 46]) {
    const core = game({ mode: 'coop', coopTarget: target });
    submit(core, 6, 20);
    submit(core, 1, 25, { seatNonce: nonce('purple') });
    core.advanceClock(50000);
    assert.equal(core.sealedResult.coopTotal, 45);
    assert.equal(core.sealedResult.coopUnlocked, target === 45);
    assert.deepEqual(core.sealedResult.ranking, []);
    assert.equal(core.sealedResult.teams.purple.totalTaps, 25);
  }
});

test('checkpoints preserve raw retries, revocations, locked seats and immutable results without public identifiers', () => {
  const core = game({ mode: 'charge' });
  submit(core, 2, 210);
  submit(core, 2, 211);
  const op = { opId: 'private-op', seatNonce: nonce('yellow'), minVer: 4 };
  const receipt = core.applyRevocation(op, 35050);
  const resumed = RaceCore.fromCheckpointJson(core.toCheckpointJson());
  assert.deepEqual(resumed.getAdminSnapshot(35050), core.getAdminSnapshot(35050));
  assert.deepEqual(resumed.lockedSeats, core.lockedSeats);
  assert.deepEqual(resumed.applyRevocation(op, 35051), receipt);
  assert.equal(resumed.claimSeat(nonce('yellow'), 'yellow', 3, 35052).code, 'TOKEN_REVOKED');
  assert.equal(submit(resumed, 2, 210).confirmedTaps, 100);
  assert.equal(submit(resumed, 1, 31).confirmedTaps, 131);
  resumed.advanceClock(38000);
  const final = RaceCore.fromCheckpointJson(resumed.toCheckpointJson());
  assert.deepEqual(final.sealedResult, resumed.sealedResult);
  assert(Object.isFrozen(final.sealedResult.teams.red.checkpointTotals));
  assert.doesNotMatch(JSON.stringify(final.getPublicSnapshot(39000)),
    /test_red|test_yellow|private-op|seatNonce|telemetry|revoked|connEpoch|lastConflict/);
  assert.equal(final.getAdminSnapshot(39000).telemetry.conflictBatches, 1);
});

test('Worker rejects invalid credentials before DO lookup and strips client-supplied identity', async () => {
  const calls = [];
  const env = {
    PLAYER_HMAC_SECRET: secret, ADMIN_BEARER_SECRET: 'admin-only', ROOM_NAME: 'one-room',
    RACE_ROOM: {
      idFromName(name) { assert.equal(name, 'one-room'); return 'only-id'; },
      get(id) {
        assert.equal(id, 'only-id');
        return { fetch: req => { calls.push(req); return Response.json({}); } };
      },
    },
    ASSETS: { fetch: () => new Response('asset') },
  };
  const route = (path, headers = {}, bindings = env) =>
    worker.fetch(new Request('https://example.test' + path, { headers }), bindings);
  const token = await signSeatToken(seat, secret);
  assert.equal((await route('/ws/player?token=bad')).status, 401);
  assert.equal((await route('/ws/player?token=' + token)).status, 426);
  assert.equal((await route('/ws/player', {}, {})).status, 503);
  assert.equal((await route('/api/admin/snapshot', {}, {})).status, 503);
  for (const auth of ['', 'Basic admin-only', 'Bearer admin-onlz', 'Bearer admin-only!']) {
    assert.equal((await route('/api/admin/snapshot', { Authorization: auth })).status, 401);
  }
  assert.equal((await route('/api/other')).status, 404);
  assert.equal((await route('/ws/other')).status, 404);
  assert.equal(await (await route('/app.js')).text(), 'asset');
  assert.equal(calls.length, 0);
  await route('/ws/player?token=' + token, { Upgrade: 'websocket', Cookie: 'private', 'X-Seat': 'forged' });
  assert.deepEqual(JSON.parse(calls[0].headers.get('X-Seat')), seat);
  assert.equal(calls[0].headers.get('Cookie'), null);
  assert.equal(new URL(calls[0].url).search, '');
  const response = await route('/api/public/state');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(new URL(calls[1].url).pathname, '/public/state');
  await worker.fetch(new Request('https://example.test/api/admin/round', {
    method: 'POST', headers: { Authorization: 'Bearer admin-only' }, body: '{"opId":"one"}',
  }), env);
  assert.equal(new URL(calls[2].url).pathname, '/admin/round');
  assert.equal(calls[2].headers.get('Authorization'), null);
  assert.deepEqual(await calls[2].json(), { opId: 'one' });
});

class FakeSocket {
  readyState = 1;
  messages = [];
  serializeAttachment(value) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  send(text) {
    if (this.readyState !== 1) throw new Error('closed');
    const data = JSON.parse(text);
    this.onSend?.(data);
    this.messages.push(data);
  }
  close(code, reason) {
    if (this.readyState === 1) this.closed = { code, reason };
    this.readyState = 3;
  }
}

// Use the real in-memory SQLite engine and emulate only the workerd API.
// Node's fetch Response does not support status 101.
function roomFixture(t) {
  const db = new DatabaseSync(':memory:');
  const sockets = [];
  const queries = [];
  const tags = [];
  const storage = {
    sql: {
      exec(statement, ...args) {
        queries.push(statement);
        const prepared = db.prepare(statement);
        if (statement.startsWith('SELECT')) return { toArray: () => prepared.all(...args) };
        return { rowsWritten: prepared.run(...args).changes };
      },
    },
    transactionSync(fn) {
      db.exec('BEGIN');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    async setAlarm(time) { this.scheduled = time; },
    async deleteAlarm() { this.scheduled = null; },
  };
  const ctx = {
    storage,
    acceptWebSocket(ws, socketTags = []) {
      ws.tags = socketTags;
      sockets.push(ws);
    },
    getWebSockets(tag) {
      tags.push(tag);
      return sockets.filter(s => s.readyState === 1 && s.tags.includes(tag));
    },
  };
  let now = 0;
  let op = 0;
  const RealResponse = globalThis.Response;
  const RealPair = globalThis.WebSocketPair;
  t.mock.method(Date, 'now', () => now);
  globalThis.WebSocketPair = class {
    constructor() { return { 0: {}, 1: new FakeSocket() }; }
  };
  globalThis.Response = class extends RealResponse {
    constructor(body, init) {
      if (init?.status === 101) return init;
      super(body, init);
    }
  };
  t.after(() => {
    t.mock.reset();
    globalThis.Response = RealResponse;
    if (RealPair) globalThis.WebSocketPair = RealPair;
    else delete globalThis.WebSocketPair;
    db.close();
  });
  const base = 'https://room';
  return {
    db, queries, ctx, sockets, tags, storage, room: new RaceRoom(ctx, {}),
    at(ms) { now = ms; },
    cold() { this.room = new RaceRoom(ctx, {}); },
    saved() { return RaceCore.fromCheckpointJson(db.prepare("SELECT v FROM kv_checkpoint WHERE k='state'").get().v); },
    async post(name, body = {}, status = 200) {
      const response = await this.room.fetch(new Request(base + '/admin/' + name, {
        method: 'POST', body: JSON.stringify({ opId: 'op-' + ++op, ...body }),
      }));
      assert.equal(response.status, status);
      return response.json();
    },
    async snapshot(admin = true) {
      const response = await this.room.fetch(new Request(base + (admin ? '/admin/snapshot' : '/public/state')));
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      return response.json();
    },
    async join(teamId = 'red', seatNonce = nonce(teamId), ver = 1) {
      const reply = await this.room.fetch(new Request(base + '/ws/player', {
        headers: { Upgrade: 'websocket', 'X-Seat': JSON.stringify({ teamId, seatNonce, ver }) },
      }));
      assert.equal(reply.status, 101);
      return sockets.at(-1);
    },
    async send(ws, frame) {
      await this.room.webSocketMessage(ws, typeof frame === 'string' ? frame : JSON.stringify(frame));
      return ws.messages.at(-1);
    },
    async fire(ms) {
      now = ms;
      storage.scheduled = null;
      await this.room.alarm();
    },
  };
}

test('constructor is lazy, idle callbacks use one keyed read and no secondary index or idle timer', async t => {
  const f = roomFixture(t);
  assert.equal(f.queries.length, 0);
  f.room.webSocketClose(new FakeSocket(), 1000, '');
  assert.equal(f.queries.length, 4);
  f.room.webSocketError(new FakeSocket());
  await f.fire(1000);
  assert.equal((await f.snapshot(false)).state, 'IDLE');
  assert.equal(f.queries.length, 4);
  assert.equal(f.storage.scheduled, null);
  assert.equal(f.db.prepare("SELECT count(*) n FROM sqlite_master WHERE type = 'index'").get().n, 0);
  f.cold();
  f.room.webSocketError(new FakeSocket());
  assert.equal(f.queries.filter(q => q.startsWith('SELECT')).length, 2);
});

test('tagged hibernation, RAM-only frames, one checkpoint per alarm and atomic final broadcast', async t => {
  const f = roomFixture(t);
  await f.post('round', { roundId });
  assert.equal(f.storage.scheduled, 1000);
  const peers = [];
  for (const id of TEAM_IDS) {
    const ws = await f.join(id);
    assert.deepEqual(ws.tags, ['player', 'team:' + id, 'seat:' + nonce(id)]);
    assert.equal(ws.messages[0].type, 'hello');
    peers.push(ws);
  }
  const [red] = peers;
  const initialQueries = f.queries.length;
  assert.equal((await f.send(red, { type: 'heartbeat' })).ok, true);
  assert.equal((await f.send(red, { type: 'ping' })).type, 'pong');
  assert.equal((await f.send(red, '{')).code, 'INVALID_MESSAGE');
  assert.equal((await f.send(red, 'x'.repeat(8193))).code, 'INVALID_MESSAGE');
  assert.equal(f.queries.length, initialQueries);
  await f.fire(1000);
  assert.equal(f.queries.length, initialQueries + 1);
  assert.equal(f.storage.scheduled, 2000);
  const clock = await f.post('countdown');
  assert.equal(clock.startAt, 6000);
  f.cold();
  f.tags.length = 0;
  await f.fire(clock.startAt);
  assert.deepEqual(f.tags, TEAM_IDS.map(id => 'team:' + id));
  assert.equal(f.saved().state, 'RUNNING');
  const baseline = f.queries.length;
  f.at(clock.startAt + 5000);
  for (const peer of peers) {
    const receipt = await f.send(peer, { type: 'batch', roundId, seq: 1, delta: 12,
      seatNonce: 'spoofed', connEpoch: 666 });
    assert.equal(receipt.confirmedTaps, 12);
  }
  assert.equal(f.queries.length, baseline);
  assert.equal(f.saved().teamTotal.red, 0);
  await f.fire(12000);
  assert.equal(f.saved().teamTotal.red, 12);
  await f.fire(clock.endAt);
  red.onSend = msg => {
    if (msg.state === 'SEALED') {
      assert.equal(msg.sealedResult, null);
      assert.equal(f.saved().state, 'SEALED');
      assert.equal(f.saved().sealedResult.coopTotal, 72);
    }
  };
  const beforeSeal = f.queries.length;
  await f.fire(clock.sealAt);
  assert.equal(f.queries.length, beforeSeal + 1);
  assert.equal(f.storage.scheduled, null);
  const sealed = f.saved();
  assert.equal(sealed.sealedResult.coopTotal, 72);
  for (const peer of peers) {
    assert.deepEqual(peer.messages.filter(m => m.type === 'state').map(m => m.state),
      ['COUNTDOWN', 'RUNNING', 'SETTLING', 'SEALED']);
    assert.equal(peer.messages.at(-1).sealedResult, null);
  }
  f.cold();
  assert.equal((await f.snapshot(false)).sealedResult, null);
  assert.deepEqual((await f.snapshot(true)).sealedResult, sealed.sealedResult);
  assert.equal((await f.snapshot()).telemetry.connectedSockets, 6);
  const oldWrites = f.saved().telemetry.sqliteWrites;
  await f.fire(clock.sealAt + 1000);
  assert.equal(f.saved().telemetry.sqliteWrites, oldWrites);
  assert.equal((await f.post('publish')).state, 'PUBLISHED');
  assert.equal(f.saved().state, 'PUBLISHED');
  assert.deepEqual((await f.snapshot(false)).sealedResult, sealed.sealedResult);
  assert.deepEqual(peers[0].messages.at(-1).sealedResult, sealed.sealedResult);
});

test('an expired tab is told to spectate before it can start tapping', async t => {
  const f = roomFixture(t);
  await f.post('round', { roundId, allowEmptyTeams: true, heartbeatTtlMs: 1000 });
  const old = await f.join('red');
  f.at(1001);
  const live = await f.join('orange');
  await f.post('countdown');
  assert.deepEqual(old.closed, { code: 4004, reason: 'LATE_JOIN_SPECTATE' });
  assert.equal(live.messages.at(-1).state, 'COUNTDOWN');
  assert.deepEqual((await f.join('blue')).closed, old.closed);
  assert.equal(f.room.core.lockedSeats.size, 1);
});

test('message at cutoff beats a delayed alarm and makes a single durable seal', async t => {
  const f = roomFixture(t);
  await f.post('round', { roundId, allowEmptyTeams: true });
  const ws = await f.join();
  await f.post('countdown');
  f.at(37999);
  const frame = { type: 'batch', roundId, seq: 1, delta: 10 };
  assert.equal((await f.send(ws, frame)).confirmedTaps, 10);
  f.at(38000);
  const prior = f.queries.length;
  assert.equal((await f.send(ws, { ...frame, seq: 2 })).code, 'CUTOFF_PASSED');
  assert.equal(f.storage.scheduled, null);
  assert.equal(f.saved().state, 'SEALED');
  assert.equal(f.saved().sealedResult.coopTotal, 10);
  await f.fire(39000);
  assert.equal(f.queries.length, prior + 1);
  assert.equal((await f.snapshot()).telemetry.lateRejects, 1);
});

test('takeover, persisted revocation and durable admin replay never close the replacement', async t => {
  const f = roomFixture(t);
  const create = { roundId, opId: 'create', allowEmptyTeams: true };
  const receipt = await f.post('round', create);
  const original = await f.join();
  await f.post('countdown');
  f.at(10000);
  const frame = { type: 'batch', roundId, seq: 1, delta: 18 };
  await f.send(original, frame);
  const next = await f.join();
  assert.deepEqual(original.closed, { code: 4009, reason: 'SESSION_TAKEN_OVER' });
  assert.equal(next.messages[0].confirmedTaps, 18);
  assert.deepEqual(next.messages[0].ackedSeqs, [1]);
  await f.send(original, { ...frame, seq: 2 });
  assert.equal(f.room.core.telemetry.staleConnRejects, 1);
  const op = { opId: 'swap', seatNonce: seat.seatNonce, minVer: 2 };
  const ack = await f.post('revoke', op);
  assert.deepEqual(next.closed, { code: 4003, reason: 'TOKEN_REVOKED' });
  assert.equal(f.db.prepare('SELECT min_ver FROM revocations').get().min_ver, 2);
  assert.equal(f.saved().revokedMinVer.get(seat.seatNonce), 2);
  f.cold();
  const denied = await f.join();
  assert.equal(denied.closed.code, 4003);
  const replacement = await f.join('red', seat.seatNonce, 2);
  assert.equal(replacement.messages[0].connEpoch, 3);
  const writes = f.saved().telemetry.sqliteWrites;
  assert.deepEqual(await f.post('revoke', op), ack);
  assert.equal(replacement.readyState, 1);
  assert.deepEqual(await f.post('round', create), receipt);
  assert.equal((await f.post('revoke', { ...op, minVer: 3 }, 409)).code, 'OP_ID_REUSED');
  assert.equal(f.saved().telemetry.sqliteWrites, writes);
  assert.equal((await f.snapshot()).telemetry.revocationCount, 1);
  await f.post('abort');
  assert.equal(f.storage.scheduled, null);
  assert.equal((await f.post('publish', {}, 409)).code, 'INVALID_STATE');
  await f.post('reset');
  assert.equal(f.saved().state, 'IDLE');
  assert.equal(f.saved().revokedMinVer.get(seat.seatNonce), 2);
});

test('failed revocation rolls back the audit, ACK and checkpoint and keeps the connection live', async t => {
  const f = roomFixture(t);
  await f.post('round', { roundId });
  const ws = await f.join();
  const op = { opId: 'retry', seatNonce: seat.seatNonce, minVer: 2 };
  f.db.exec("CREATE TRIGGER fail_write BEFORE INSERT ON kv_checkpoint BEGIN SELECT RAISE(ABORT,'write failed'); END");
  await assert.rejects(f.post('revoke', op), /write failed/);
  assert.equal(f.room.core.revokedMinVer.size, 0);
  assert.equal(ws.readyState, 1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM revocations').get().n, 0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM admin_ops WHERE op_id = 'retry'").get().n, 0);
  f.db.exec('DROP TRIGGER fail_write');
  assert.equal((await f.post('revoke', op)).minVer, 2);
  assert.equal(ws.closed.code, 4003);
});

test('interrupted scoring requires replay, otherwise the recovered room aborts without a winner', async t => {
  const f = roomFixture(t);
  for (const replay of [false, true]) {
    f.at(0);
    await f.post('round', { roundId: String(replay), allowEmptyTeams: true });
    const ws = await f.join();
    await f.post('countdown');
    await f.fire(9100);
    f.at(10100);
    const frame = { type: 'batch', roundId: String(replay), seq: 1, delta: 16 };
    await f.send(ws, frame);
    f.cold();
    if (replay) {
      const resume = await f.join();
      assert.deepEqual(resume.messages[0].ackedSeqs, []);
      assert.equal((await f.send(resume, frame)).confirmedTaps, 16);
    } else {
      await f.snapshot();
    }
    await f.fire(38000);
    if (replay) {
      assert.equal(f.saved().sealedResult.coopTotal, 16);
      assert.equal((await f.post('publish')).state, 'PUBLISHED');
    } else {
      assert.equal(f.saved().state, 'ABORTED');
      assert.equal(f.saved().sealedResult, null);
      assert.equal((await f.post('publish', {}, 409)).ok, false);
    }
  }
});

test('a failed seal cannot escape in an announcement or a later publish', async t => {
  const f = roomFixture(t);
  await f.post('round', { roundId, allowEmptyTeams: true });
  const ws = await f.join();
  await f.post('countdown');
  f.db.exec("CREATE TRIGGER fail_seal BEFORE INSERT ON kv_checkpoint BEGIN SELECT RAISE(ABORT,'no space'); END");
  await assert.rejects(f.fire(38000), /no space/);
  assert.equal(ws.messages.some(m => m.state === 'SEALED'), false);
  assert.equal(f.saved().sealedResult, null);
  f.db.exec('DROP TRIGGER fail_seal');
  await f.fire(39000);
  assert.equal(f.saved().state, 'ABORTED');
  assert.equal((await f.post('publish', {}, 409)).ok, false);
});

test('newer hibernation attachments win over the last saved epoch, and the next lobby starts clean', async t => {
  const f = roomFixture(t);
  await f.post('round', { roundId, allowEmptyTeams: true });
  const first = await f.join();
  f.cold();
  assert.equal((await f.send(first, { type: 'heartbeat' })).ok, true);
  await f.post('countdown');
  const second = await f.join();
  assert.equal(second.attachment.connEpoch, 2);
  assert.equal(f.saved().seats.get(seat.seatNonce).connEpoch, 1);
  f.cold();
  const third = await f.join();
  assert.equal(third.attachment.connEpoch, 3);
  assert.equal(second.closed.code, 4009);
  await f.post('abort');
  assert.equal(third.messages.at(-1).state, 'ABORTED');
  assert.equal(third.closed.code, 1000);
  await f.post('round', { roundId: 'replay' });
  assert.equal((await f.snapshot()).telemetry.connectedSockets, 0);
  assert.equal((await f.join()).attachment.connEpoch, 1);
});

const portalSource = await readFile(new URL('../cloud/public/app.js', import.meta.url), 'utf8');
const portalHtml = await readFile(new URL('../cloud/public/index.html', import.meta.url), 'utf8');

function portal(hash, storage = new Map(), clipboard = true, userAgent = '') {
  const sockets = [];
  const copied = [];
  const listeners = {};
  const docListeners = {};
  const elements = {};
  let tick, field, path, retry, now = 0, visibilityState = 'visible';
  for (const [, id] of portalHtml.matchAll(/id="(\w+)"/g)) {
    elements[id] = {
      hidden: id === 'invalid' || id === 'browserHint' || id === 'race' || id === 'retry',
      addEventListener(name, fn) { this[name] = fn; },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  class Socket {
    static OPEN = 1;
    readyState = 1;
    frames = [];
    constructor(url) { this.url = url; sockets.push(this); }
    send(text) { this.frames.push(JSON.parse(text)); }
    receive(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
    close(code, reason) { this.readyState = 3; this.onclose({ code, reason }); }
  }
  runInNewContext(portalSource, {
    URL, URLSearchParams, WebSocket: Socket,
    Date: { now: () => now }, Math: { ...Math, floor: Math.floor, ceil: Math.ceil,
      max: Math.max, min: Math.min, pow: Math.pow, random: () => .8 },
    location: new URL('https://example.test/' + hash),
    history: { replaceState(a, b, value) { path = value; } },
    window: { addEventListener(name, fn) { listeners[name] = fn; } },
    document: {
      getElementById: id => elements[id],
      get visibilityState() { return visibilityState; },
      addEventListener(name, fn) { docListeners[name] = fn; },
      documentElement: { style: { setProperty() {} } },
      body: { append(el) { field = el; }, classList: { toggle() {} } },
      createElement: () => ({ select() {}, setSelectionRange() {}, remove() { field = null; } }),
      execCommand(cmd) { assert.equal(cmd, 'copy'); copied.push(field.value); return true; },
    },
    sessionStorage: { getItem: key => storage.get(key), removeItem: key => storage.delete(key),
      setItem: (key, value) => storage.set(key, value) },
    navigator: { userAgent, clipboard: clipboard ? { writeText: async text => copied.push(text) } : undefined },
    setInterval(fn) { tick = fn; return 1; }, clearInterval() { tick = null; },
    setTimeout(fn, delay) { retry = { fn, delay }; return 1; }, clearTimeout() { retry = null; },
  });
  return {
    sockets, elements, path, copied, listeners, docListeners, storage,
    get hasTicker() { return Boolean(tick); },
    get retryDelay() { return retry?.delay ?? null; },
    setVisibility(state) { visibilityState = state; docListeners.visibilitychange?.(); },
    at(ms) { now = ms; tick?.(); },
    reconnect() { const next = retry?.fn; retry = null; next?.(); },
  };
}

test('portal clears the fragment, strictly validates cards and Menti links, and copies continuous digits', async () => {
  const token = await signSeatToken(seat, secret);
  const fragment = '#t=' + token + '&c=583723';
  const ui = portal(fragment + '&m=https%3A%2F%2Fwww.menti.com%2Fabc');
  assert.equal(ui.path, '/');
  assert.equal(ui.elements.code.textContent, '583 723');
  assert.equal(ui.elements.mascot.textContent, '三文魚飯糰');
  assert.equal(ui.elements.copy.href, 'https://www.menti.com/abc');
  await ui.elements.copy.click();
  assert.deepEqual(ui.copied, ['583723']);
  assert.equal(ui.sockets.length, 0);
  const reload = portal('', ui.storage, false);
  await reload.elements.copy.click();
  assert.deepEqual(reload.copied, ['583723']);
  assert.equal(reload.sockets.length, 0);
  assert.equal(portal(fragment + '&m=https://menti.com.example.test').elements.direct.href, 'https://www.menti.com/');
  for (const invalid of [fragment.replace('723', '726'), fragment.replace('red.', 'grey.'), '#t=bad&c=583723']) {
    const bad = portal(invalid, ui.storage);
    assert.equal(bad.elements.invalid.hidden, false);
    assert.equal(bad.elements.copy['aria-disabled'], 'true');
    assert.equal(bad.storage.size, 0);
  }
});

test('portal joins on demand, sends lobby heartbeats and freezes trusted taps before jitter and retries', async () => {
  const token = await signSeatToken(seat, secret);
  const ui = portal('#t=' + token + '&c=583723');
  const { join, tap, local, confirmed, back, race } = ui.elements;
  join.click();
  assert.equal(race.hidden, false);
  const ws = ui.sockets[0];
  assert.equal(ws.url.href, 'wss://example.test/ws/player?token=' + token);
  const core = lobby({ allowEmptyTeams: true });
  ws.receive({ type: 'hello', ...core.clock(0), confirmedTaps: 0, ackedSeqs: [] });
  ui.at(7999);
  assert.equal(ws.frames.length, 0);
  ui.at(8000);
  assert.deepEqual(ws.frames.shift(), { type: 'heartbeat' });
  core.startCountdown(8000);
  ws.receive({ type: 'state', ...core.clock(8000) });
  assert.equal(tap.disabled, true);
  ui.at(13000);
  tap.click({ isTrusted: false });
  tap.click({ isTrusted: true });
  tap.click({ isTrusted: true });
  assert.equal(local.textContent, 2);
  ui.at(18000);
  tap.click({ isTrusted: true });
  ui.at(19999);
  assert.equal(ws.frames.length, 0);
  ui.at(20000);
  assert.deepEqual(ws.frames.shift(), { type: 'batch', roundId, seq: 1, delta: 2, missedBatches: [] });
  ui.at(25000);
  assert.deepEqual(ws.frames.shift(), { type: 'batch', roundId, seq: 2, delta: 1, missedBatches: [{ seq: 1, delta: 2 }] });
  ws.receive({ type: 'ack', roundId, confirmedTaps: 3, ackedSeqs: [1, 2] });
  assert.equal(confirmed.textContent, 3);
  ui.at(43000);
  tap.click({ isTrusted: true });
  assert.equal(local.textContent, 3);
  assert(tap.disabled);
  assert.equal(ws.frames.at(-1).seq, 5);
  ui.at(44600);
  assert.equal(ws.frames.at(-1).seq, 6);
  assert.deepEqual(ws.frames.at(-1).missedBatches.map(m => m.seq), [3, 4, 5]);
  const count = ws.frames.length;
  ui.at(46000);
  assert.equal(ws.frames.length, count);
  back.click();
  assert.equal(race.hidden, true);
  assert.equal(ws.readyState, 3);
});

test('portal resumes on a connection loss but never automatically takes back a revoked or superseded seat', async () => {
  const token = await signSeatToken(seat, secret);
  for (const code of [4003, 4009]) {
    const ui = portal('#t=' + token + '&c=583723');
    ui.elements.join.click();
    ui.sockets[0].close(1006);
    ui.reconnect();
    const ws = ui.sockets[1];
    ws.receive({ type: 'hello', ...game().clock(11000), state: 'RUNNING', confirmedTaps: 20, ackedSeqs: [1] });
    assert.equal(ui.elements.confirmed.textContent, 20);
    assert.equal(ui.elements.local.textContent, 20);
    ws.close(code);
    ui.listeners.pagehide();
    ui.listeners.pageshow({ persisted: true });
    ui.reconnect();
    assert.equal(ui.sockets.length, 2);
    assert(ui.elements.tap.disabled);
    assert.match(ui.elements.status.textContent, code === 4003 ? /失效/ : /另一個/);
  }
});

test('WS per-socket token bucket rate limits floods and disconnects on repeated invalid frames', async t => {
  const f = roomFixture(t);
  await f.post('round', { roundId, allowEmptyTeams: true });
  const flooder = await f.join('red', 'flooder_seat');
  for (let i = 0; i < 12; i++) {
    assert.equal((await f.send(flooder, { type: 'ping' })).type, 'pong');
  }
  assert.equal((await f.send(flooder, { type: 'ping' })).code, 'RATE_LIMITED');
  assert.equal((await f.send(flooder, { type: 'ping' })).code, 'RATE_LIMITED');
  await f.send(flooder, { type: 'ping' });
  assert.deepEqual(flooder.closed, { code: 1008, reason: 'RATE_LIMITED' });

  const badPeer = await f.join('blue', 'bad_frame_seat');
  for (let i = 0; i < 4; i++) {
    assert.equal((await f.send(badPeer, '{bad')).code, 'INVALID_MESSAGE');
    assert.equal(badPeer.readyState, 1);
  }
  assert.equal((await f.send(badPeer, '{bad')).code, 'INVALID_MESSAGE');
  assert.deepEqual(badPeer.closed, { code: 1008, reason: 'TOO_MANY_INVALID_FRAMES' });

  const normalPeer = await f.join('green', 'normal_seat');
  for (let i = 0; i < 12; i++) assert.equal((await f.send(normalPeer, { type: 'ping' })).type, 'pong');
  f.at(2000); // Refills 4 tokens (2 tokens/sec).
  assert.equal((await f.send(normalPeer, { type: 'ping' })).type, 'pong');
  assert.equal(normalPeer.readyState, 1);
});

test('LOBBY cold reload reconciles recent hibernated joiners before snapshot and countdown', async t => {
  const f = roomFixture(t);
  await f.post('round', { roundId });
  const peers = [];
  for (const id of TEAM_IDS) peers.push(await f.join(id));
  // Reload BEFORE any 1s alarm checkpoint persists the 6 new seats.
  f.cold();
  const snap = await f.snapshot(true);
  for (const id of TEAM_IDS) assert.equal(snap.teams[id].activeCount, 1);
  // Cold reload again right before countdown without any prior heartbeat.
  f.cold();
  const clock = await f.post('countdown');
  assert.equal(clock.state, 'COUNTDOWN');
  assert.equal(f.room.core.lockedSeats.size, 6);
  f.at(clock.startAt + 5000);
  for (const peer of peers) {
    assert.equal(peer.readyState, 1);
    const ack = await f.send(peer, { type: 'batch', roundId, seq: 1, delta: 10 });
    assert.equal(ack.ok, true);
    assert.equal(ack.confirmedTaps, 10);
  }
});

test('recovery skips revoked seats and tolerates isolated offline clients without aborting the room', async t => {
  const f = roomFixture(t);
  // Case 1: revoked seat in a 2-seat round is skipped during recovery check.
  await f.post('round', { roundId: 'revoked-recovery', allowEmptyTeams: true });
  const activeWs = await f.join('red', 'active_seat');
  await f.join('blue', 'revoked_seat');
  await f.post('countdown');
  await f.fire(9100);
  await f.post('revoke', { seatNonce: 'revoked_seat', minVer: 2 });
  f.at(10100);
  await f.send(activeWs, { type: 'batch', roundId: 'revoked-recovery', seq: 1, delta: 1 });
  f.cold();
  const resumedActive = await f.join('red', 'active_seat');
  assert.equal((await f.send(resumedActive, { type: 'batch', roundId: 'revoked-recovery', seq: 1, delta: 1 })).ok, true);
  await f.fire(38000);
  assert.equal(f.saved().state, 'SEALED');
  assert.equal(f.saved().sealedResult.coopTotal, 1);
  assert.equal(f.saved().abortReason, null);
  assert.equal((await f.post('publish')).state, 'PUBLISHED');

  // Case 2: 6-player room with 1 offline client seals after reload, with a guaranteed lead.
  f.at(50000);
  await f.post('round', { roundId: 'isolated-offline' });
  const onlinePeers = [];
  for (const id of TEAM_IDS) onlinePeers.push(await f.join(id, 'player_' + id));
  const c2 = await f.post('countdown');
  await f.fire(c2.startAt + 4100);
  f.at(c2.startAt + 5100);
  // 5 of 6 players submit batch 1; purple's phone slept.
  for (const peer of onlinePeers.slice(0, 5)) {
    await f.send(peer, { type: 'batch', roundId: 'isolated-offline', seq: 1, delta: 100 });
  }
  await f.fire(c2.startAt + 6000);
  f.cold();
  // Trigger reload during RUNNING; 5/6 already have batch 1, only 1/6 (<=20%) is offline.
  await f.snapshot();
  assert.equal(f.room.core.recoveryThrough, 1);
  f.at(c2.startAt + 10100);
  for (const peer of onlinePeers.slice(0, 5)) {
    assert.ok((await f.send(peer, { type: 'batch', roundId: 'isolated-offline', seq: 2, delta: 1 })).ok);
  }
  await f.fire(c2.sealAt);
  assert.equal(f.saved().state, 'SEALED');
  assert.equal(f.saved().sealedResult.coopTotal, 505);
  assert.equal(f.saved().abortReason, null);
  assert.equal((await f.post('publish')).state, 'PUBLISHED');
});

const unsafe = 'RECOVERY_SCORE_SWING_UNSAFE';

test('cold reload losing six of 42 seats on one team aborts across storage, HTTP and WS', async t => {
  const f = roomFixture(t);
  await f.post('round', { roundId });
  const peers = [];
  for (const id of TEAM_IDS) {
    for (let i = 0; i < 7; i++) {
      peers.push({ ws: await f.join(id, nonce(id + i)), id, lost: id === 'blue' && i > 0 });
    }
  }
  const clock = await f.post('countdown');
  f.at(clock.startAt + 5100);
  const send = (ws, delta) => f.send(ws, { type: 'batch', roundId, seq: 1, delta });
  for (const { ws, id, lost } of peers) {
    if (!lost) assert.ok((await send(ws, id === 'red' ? 50 : 10)).ok);
  }
  await f.fire(clock.startAt + 5200);
  for (const { ws, lost } of peers) {
    if (lost) assert.ok((await send(ws, 100)).ok);
  }
  assert.equal(f.room.core.teamTotal.blue, 610);
  f.cold();
  const recovered = await f.snapshot();
  assert.equal(recovered.teams.red.totalTaps, 350);
  assert.equal(recovered.teams.blue.totalTaps, 10);
  await f.fire(clock.sealAt);
  const broadcast = peers[0].ws.messages.at(-1);
  assert.equal(broadcast.type, 'state');
  f.cold();
  for (const state of [f.saved(), await f.snapshot(), await f.snapshot(false), broadcast]) {
    assert.equal(state.state, 'ABORTED');
    assert.equal(state.sealedResult, null);
    assert.equal(state.abortReason, unsafe);
  }
  assert.equal((await f.post('publish', {}, 409)).ok, false);
});

// Each row lists accepted batches in sequence order. null marks a missing batch.
function recoveredGame(rows, options = {}, through = 1) {
  const core = game(options);
  for (const id of TEAM_IDS) {
    const batches = rows[id] ?? Array(through).fill(0);
    batches.forEach((delta, i) => {
      if (delta !== null) assert.ok(submit(core, i + 1, delta, { seatNonce: nonce(id) }).ok);
    });
  }
  core.recoveryThrough = through;
  return core;
}

function checkRecovery(core, expected) {
  assert.equal(core.advanceClock(core.sealAt), expected);
  assert.equal(core.abortReason, expected === 'ABORTED' ? unsafe : null);
  assert.equal(core.sealedResult === null, expected === 'ABORTED');
}

test('one missing seat can overtake a one-tap lead or break an observed race tie', () => {
  checkRecovery(recoveredGame({ red: [1], blue: [null] }), 'ABORTED');
  checkRecovery(recoveredGame({ red: [10], blue: [null, 10] }), 'ABORTED');
});

test('race compares remaining round budget against the gap using locked denominators', () => {
  for (const lead of [51, 50]) {
    const core = lobby({ maxTapsPerRound: 100, allowEmptyTeams: true });
    for (const id of ['red', 'blue', 'blue2']) {
      assert.ok(core.claimSeat(nonce(id), id === 'red' ? 'red' : 'blue', 1, 0).ok);
    }
    assert.ok(core.startCountdown(0).ok);
    assert.ok(submit(core, 1, lead).ok);
    assert.ok(submit(core, 1, 0, { seatNonce: nonce('blue2') }).ok);
    assert.ok(submit(core, 2, 90, { seatNonce: nonce('blue') }).ok);
    core.recoveryThrough = 1;
    // Blue can rise from 90/2 to 100/2 at most.
    checkRecovery(core, lead === 51 ? 'SEALED' : 'ABORTED');
  }
});

test('charge can tie an earlier finish even when later taps exhausted the cap', () => {
  const options = { mode: 'charge', chargeTarget: 80, maxTapsPerRound: 100 };
  checkRecovery(recoveredGame({ red: [80], blue: [null, 100] }, options), 'ABORTED');
});

test('charge protects a guaranteed finish and an unreachable trailing team', () => {
  const options = { mode: 'charge', chargeTarget: 80 };
  checkRecovery(recoveredGame({ red: [80, null], blue: [80, 0] }, options, 2), 'SEALED');
  const unreachable = { ...options, chargeTarget: 150 };
  checkRecovery(recoveredGame({ red: [100, 2], blue: [null, 1] }, unreachable), 'SEALED');
  // Blue cannot catch red, but could break the tie for second.
  checkRecovery(recoveredGame({ red: [100, 2], blue: [null] }, unreachable), 'ABORTED');
});

test('charge aborts if one of two tied finishers could have finished earlier', () => {
  checkRecovery(recoveredGame({ red: [0, 80], blue: [null, 80] },
    { mode: 'charge', chargeTarget: 80 }), 'ABORTED');
});

test('charge later missing batch can consume budget before the observed first finish', () => {
  const rows = { red: [80, null], blue: [0, 80] };
  const options = { mode: 'charge', chargeTarget: 80 };
  checkRecovery(recoveredGame(rows, { ...options, maxTapsPerRound: 100 }, 2), 'ABORTED');
  checkRecovery(recoveredGame(rows, options, 2), 'SEALED');
});

test('coop aborts only if the missing budget can change the unlock', () => {
  // Even a room-wide loss is safe when the target remains unreachable.
  const missing = Object.fromEntries(TEAM_IDS.map(id => [id, [null]]));
  checkRecovery(recoveredGame(missing, { mode: 'coop', coopTarget: 601 }), 'SEALED');
  for (const coopTarget of [10, 110, 111]) {
    const core = recoveredGame({ red: [10], blue: [null] }, { mode: 'coop', coopTarget });
    checkRecovery(core, coopTarget === 110 ? 'ABORTED' : 'SEALED');
  }
});

test('recovery reason survives checkpoint restore and clears on reset or new round', () => {
  const core = recoveredGame({ blue: [null] });
  checkRecovery(core, 'ABORTED');
  const json = core.toCheckpointJson();
  const restored = RaceCore.fromCheckpointJson(json);
  assert.equal(restored.abortReason, unsafe);
  assert.ok(restored.reset().ok);
  assert.equal(restored.abortReason, null);
  assert.ok(core.createRound({ roundId: 'next' }).ok);
  assert.equal(core.abortReason, null);
  const legacy = JSON.parse(json);
  delete legacy.abortReason;
  assert.equal(RaceCore.fromCheckpointJson(JSON.stringify(legacy)).abortReason, null);
});

test('portal preserves WeChat fragment for Safari handoff, keeps offline tapping on reconnect, caps final jitter and surfaces ack errors', async () => {
  const token = await signSeatToken(seat, secret);
  const fragment = '#t=' + token + '&c=583723&m=https%3A%2F%2Fwww.menti.com%2Fabc';
  const wechat = portal(fragment, new Map(), true, 'Mozilla/5.0 MicroMessenger/8.0.40');
  assert.equal(wechat.path, undefined); // Fragment NOT stripped inside WeChat webview.
  assert.equal(wechat.elements.browserHint.hidden, false);

  const ui = portal(fragment);
  assert.equal(ui.path, '/'); // Normal browser still strips fragment.
  assert.equal(ui.elements.browserHint.hidden, true);
  ui.elements.join.click();
  const core = lobby({ allowEmptyTeams: true, graceMs: 1000 });
  core.startCountdown(0); // startAt=5000, endAt=35000, sealAt=36000
  ui.at(5000);
  ui.sockets[0].receive({ type: 'hello', ...core.clock(5000), state: 'RUNNING', confirmedTaps: 0, ackedSeqs: [] });
  ui.at(6000);
  assert.equal(ui.elements.tap.disabled, false);

  // Drop connection 4 times (> old 3-retry limit) while RUNNING: ticker stays alive and tapping keeps working offline.
  for (let i = 0; i < 4; i++) {
    ui.sockets.at(-1).close(1006);
    assert.equal(ui.hasTicker, true);
    assert.equal(ui.elements.tap.disabled, false);
    assert.match(ui.elements.status.textContent, /可繼續點擊/);
    ui.elements.tap.click({ isTrusted: true });
    ui.reconnect();
    assert.equal(ui.elements.tap.disabled, false);
  }
  assert.equal(ui.elements.local.textContent, 4);
  assert.equal(ui.sockets.length, 5);

  // Reconnect succeeds via visibilitychange/online after a drop and flushes offline batch 1.
  ui.sockets.at(-1).close(1006);
  ui.setVisibility('visible');
  assert.equal(ui.sockets.length, 6);
  ui.sockets.at(-1).close(1006);
  ui.listeners.online();
  assert.equal(ui.sockets.length, 7);
  const recovered = ui.sockets.at(-1);
  ui.at(12500);
  recovered.receive({ type: 'hello', ...core.clock(12500), state: 'RUNNING', confirmedTaps: 0, ackedSeqs: [] });
  assert.deepEqual(recovered.frames[0], { type: 'batch', roundId, seq: 1, delta: 4, missedBatches: [] });

  // Non-terminal ACK rejection is surfaced visibly instead of silently ignored.
  recovered.receive({ type: 'ack', roundId, ok: false, code: 'RATE_LIMITED' });
  assert.match(ui.elements.status.textContent, /傳送過密/);
  ui.at(13000); // Still visible inside 4s notice window.
  assert.match(ui.elements.status.textContent, /傳送過密/);

  // Final batch jitter is capped at 0.5 * (sealAt - endAt) = 500ms; with random=0.8 -> due at 35400 (< 36000).
  ui.at(35000);
  assert.equal(recovered.frames.some(f => f.seq === 6), false);
  ui.at(35400);
  assert.equal(recovered.frames.at(-1).seq, 6);

  // Blocking ACK rejection stops tapping and displays reason.
  recovered.receive({ type: 'ack', roundId, ok: false, code: 'LATE_JOIN_SPECTATE' });
  assert.equal(ui.elements.tap.disabled, true);
  assert.match(ui.elements.status.textContent, /已鎖定席位/);
});
