import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { signSeatToken, verifySeatToken, timingSafeEqualStr } from '../cloud/src/hmac.js';
import { RaceCore } from '../cloud/src/raceCore.js';
import {
  RaceRoom, MAX_ADMIN_BODY_BYTES, ADMIN_OPS_MAX_ROWS, WS_BUCKET_CAPACITY, WS_MAX_INVALID_FRAMES,
  SEAT_LIMIT_MAX_ENTRIES, SEAT_LIMIT_WINDOW_MS, WS_PENALTY_COOLDOWN_MS,
  WS_RECONNECT_MAX_PER_WINDOW, WS_RECONNECT_WINDOW_MS,
} from '../cloud/src/raceRoom.js';
import worker from '../cloud/src/worker.js';

const secret = 'test-secret';
const seat = { teamId: 'red', seatNonce: 'seat_01', ver: 1 };
const round = { roundId: 'race-1', allowEmptyTeams: true };

test('player Origin policy runs after configuration and before authentication or room lookup', async () => {
  const token = await signSeatToken(seat, secret);
  const host = 'https://example.test';
  const local = 'http://127.0.0.1:8787';
  let lookups = 0;
  const env = {
    PLAYER_HMAC_SECRET: secret,
    RACE_ROOM: {
      idFromName() { return ++lookups; },
      get() { return { fetch: () => new Response('accepted') }; },
    },
  };
  async function check(base, origin, status, config = {}, credential = token) {
    const headers = { Upgrade: 'websocket' };
    if (origin !== undefined) headers.Origin = origin;
    const before = lookups;
    const response = await worker.fetch(new Request(base + '/ws/player?token=' + credential, { headers }),
      { ...env, ...config });
    assert.equal(response.status, status, String(origin));
    assert.equal(lookups - before, status === 200 ? 1 : 0);
    if (status === 403) assert.deepEqual(await response.json(), { ok: false, code: 'FORBIDDEN_ORIGIN' });
  }
  for (const base of [host, local, 'http://localhost:8787', 'http://[::1]:8787']) {
    await check(base, base, 200);
  }
  await check(host, undefined, 200);
  for (const value of [true, 'true', '1']) await check(host, undefined, 403, { REQUIRE_WS_ORIGIN: value });
  for (const origin of ['https://evil.test', 'http://example.test', local, 'null', '', 'broken',
    host + '/foo', host + '/foo/..', host + '/', host + '?x', host + '#x', host + '?', host + '#',
    'https:example.test', 'https://user:pass@example.test', 'ftp://example.test']) {
    await check(host, origin, 403);
  }
  await check(local, 'http://127.0.0.1:9999', 403);
  await check('http://example.test', 'http://example.test', 403);
  await check(host, 'null', 503, { PLAYER_HMAC_SECRET: '' });
  await check(host, 'null', 403, {}, 'invalid');
  const list = { ALLOWED_WS_ORIGINS: 'bad, , https://OTHER.test:443, https://example.test/path' };
  await check(host, 'https://other.test', 200, list);
  await check(host, host, 403, list);
  await check(host, host, 200, { ALLOWED_WS_ORIGINS: '  ' });
});

for (const native of [true, false]) {
  test('UTF-8 comparison and seat MAC verification with ' + (native ? 'native primitive' : 'XOR fallback'), async t => {
    const subtle = globalThis.crypto.subtle;
    const original = Object.getOwnPropertyDescriptor(subtle, 'timingSafeEqual');
    const calls = [];
    function compare(a, b) {
      assert.equal(this, subtle);
      calls.push([a.length, a === b]);
      return timingSafeEqual(a, b);
    }
    Object.defineProperty(subtle, 'timingSafeEqual', { configurable: true, value: native ? compare : undefined });
    t.after(() => {
      if (original) Object.defineProperty(subtle, 'timingSafeEqual', original);
      else delete subtle.timingSafeEqual;
    });
    assert.equal(timingSafeEqualStr('é', 'é'), true);
    assert.equal(timingSafeEqualStr('é', 'ab'), false);
    assert.equal(timingSafeEqualStr('x', 'abc'), false);
    assert.equal(timingSafeEqualStr('', ''), true);
    assert.equal(timingSafeEqualStr('x', ''), false);
    assert.equal(timingSafeEqualStr(null, ''), false);
    assert.equal(timingSafeEqualStr('', 1), false);
    assert.deepEqual(calls, native ? [[2, false], [2, false], [3, true]] : []);
    calls.length = 0;
    const token = await signSeatToken(seat, secret);
    assert.deepEqual(await verifySeatToken(token, secret), seat);
    assert.equal(await verifySeatToken(token, 'wrong'), null);
    assert.deepEqual(calls, native ? [[16, false], [16, false]] : []);
  });
}

const auth = { Authorization: 'Bearer ' + secret };

async function checkError(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  const text = await response.text();
  assert.doesNotMatch(text, /secret|sqlite|stack|Error:|worker\.js/i);
  assert.deepEqual(JSON.parse(text), { ok: false, code });
}

for (const viaWorker of [true, false]) {
  const target = viaWorker ? 'Worker' : 'RaceRoom';
  test(target + ' bounds admin bytes before parsing and cancels oversized streams', async t => {
    assert.equal(MAX_ADMIN_BODY_BYTES, 65536);
    const { room } = roomFixture(t);
    let lookups = 0;
    const env = {
      ADMIN_BEARER_SECRET: secret,
      RACE_ROOM: {
        idFromName() { return ++lookups; },
        get() { return room; },
      },
    };
    function post(body, length) {
      const headers = { ...auth };
      if (length !== undefined) headers['Content-Length'] = String(length);
      const url = viaWorker ? 'https://example.test/api/admin/round' : 'https://room/admin/round';
      const request = new Request(url, { method: 'POST', headers, body, duplex: 'half' });
      return viaWorker ? worker.fetch(request, env) : room.fetch(request);
    }
    const exact = JSON.stringify({ opId: 'limit', ...round }).padEnd(65536);
    await checkError(await post(exact + ' ', 65537), 413, 'PAYLOAD_TOO_LARGE');
    for (const length of [65537, undefined, 10]) {
      let pulls = 0;
      let cancelled = false;
      // Disable prefetch so pulls count only explicit reads.
      const stream = new ReadableStream({
        pull(controller) {
          pulls++;
          if (pulls === 1) controller.enqueue(new TextEncoder().encode(exact));
          else if (pulls === 2) controller.enqueue(Uint8Array.of(32));
          else controller.close();
        },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 });
      await checkError(await post(stream, length), 413, 'PAYLOAD_TOO_LARGE');
      assert.equal(cancelled, true);
      assert.equal(pulls, length === 65537 ? 0 : 2);
      assert.equal(stream.locked, false);
    }
    const wide = JSON.stringify({ value: '\u4e2d'.repeat(22000) });
    assert.ok(wide.length < 65536 && new TextEncoder().encode(wide).length > 65536);
    await checkError(await post(wide), 413, 'PAYLOAD_TOO_LARGE');
    const broken = new ReadableStream({ pull() { throw new Error('secret'); } });
    await checkError(await post(broken), 400, 'INVALID_JSON');
    assert.equal(lookups, 0);
    await checkError(await post('{'), 400, 'INVALID_JSON');
    await checkError(await post(Uint8Array.of(34, 255, 34)), 400, 'INVALID_JSON');
    const response = await post(exact, 65536);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal((await response.json()).ok, true);
  });
}

test('Worker secures forwarded responses and strips client headers', async () => {
  let forwarded;
  const env = {
    ADMIN_BEARER_SECRET: secret,
    RACE_ROOM: {
      idFromName: () => 'room',
      get: () => ({ fetch(request) { forwarded = request; return new Response('ok'); } }),
    },
  };
  for (const [method, path] of [['GET', '/admin/snapshot'], ['HEAD', '/admin/snapshot'],
    ['POST', '/admin/round'], ['GET', '/public/state']]) {
    const body = method === 'POST' ? '{}' : undefined;
    const response = await worker.fetch(new Request('https://example.test/api' + path, {
      method, body, headers: { ...auth, 'X-Client': 'private' },
    }), env);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ok');
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(forwarded.url, 'https://room' + path);
    assert.equal(forwarded.method, method);
    assert.equal(forwarded.headers.has('Authorization'), false);
    assert.equal(forwarded.headers.has('X-Client'), false);
    if (body) assert.equal(await forwarded.text(), body);
    else assert.equal(forwarded.body, null);
    if (path === '/public/state') {
      assert.equal(response.headers.get('Content-Type'), 'application/json');
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
    }
  }
});

test('Worker preserves the original WebSocket upgrade', async () => {
  const sentinel = {};
  const upgrade = { status: 101, webSocket: sentinel };
  const token = await signSeatToken(seat, secret);
  const response = await worker.fetch(new Request('https://example.test/ws/player?token=' + token, {
    headers: { Upgrade: 'websocket' },
  }), {
    PLAYER_HMAC_SECRET: secret,
    RACE_ROOM: { idFromName: () => 'room', get: () => ({ fetch: () => upgrade }) },
  });
  assert.equal(response, upgrade);
  assert.equal(response.status, 101);
  assert.equal(response.webSocket, sentinel);
});

test('Worker sanitizes synchronous errors and rejected room and asset requests', async () => {
  function fail() { throw new Error('secret C:\\secret\\race.sqlite'); }
  const reject = async () => fail();
  const state = new Request('https://example.test/api/public/state');
  for (const [request, env] of [
    [state, { RACE_ROOM: { idFromName: fail } }],
    [state, { RACE_ROOM: { idFromName: () => 'room', get: () => ({ fetch: reject }) } }],
    [new Request('https://example.test/api/admin/snapshot', { headers: auth }), {
      ADMIN_BEARER_SECRET: secret,
      RACE_ROOM: { idFromName: () => 'room', get: () => ({ fetch: reject }) },
    }],
    [new Request('https://example.test/'), { ASSETS: { fetch: reject } }],
    [{ url: 'invalid secret' }, {}],
  ]) {
    await checkError(await worker.fetch(request, env), 500, 'INTERNAL_ERROR');
  }
});

class FakeSocket {
  readyState = 1;
  messages = [];
  serializeAttachment(value) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  send(text) {
    if (this.readyState !== 1) throw new Error('closed');
    const data = JSON.parse(text);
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
        if (storage.failCheckpoint && statement.includes('INSERT OR REPLACE INTO kv_checkpoint')) {
          throw new Error('checkpoint failed');
        }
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
    globalThis.Response = RealResponse;
    if (RealPair) globalThis.WebSocketPair = RealPair;
    else delete globalThis.WebSocketPair;
    db.close();
  });
  const base = 'https://room';
  return {
    db, queries, ctx, sockets, tags, storage, room: new RaceRoom(ctx, {}),
    checkpoints() { return queries.filter(q => q.startsWith('INSERT OR REPLACE INTO kv_checkpoint')).length; },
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
    async join(teamId = 'red', seatNonce = seat.seatNonce, ver = 1) {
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

test('empty lobby parks, joins and heartbeats wake it, clean frames never checkpoint', async t => {
  const f = roomFixture(t);
  await f.post('round', round);
  const baseline = f.checkpoints();
  for (const ms of [1000, 2000]) {
    await f.fire(ms);
    assert.equal(f.checkpoints(), baseline);
    assert.equal(f.storage.scheduled, null);
  }
  const ws = await f.join();
  assert.equal(f.storage.scheduled, 3000);
  await f.fire(3000);
  assert.equal(f.saved().seats.size, 1);
  assert.equal(f.checkpoints(), baseline + 1);
  assert.equal(f.storage.scheduled, 4000);
  assert.equal((await f.send(ws, { type: 'ping' })).type, 'pong');
  assert.equal((await f.send(ws, '{')).code, 'INVALID_MESSAGE');
  assert.equal((await f.send(ws, { type: 'batch' })).ok, false);
  await f.fire(4000);
  assert.equal(f.checkpoints(), baseline + 1);
  assert.equal(f.storage.scheduled, null);
  assert.equal((await f.send(ws, { type: 'heartbeat' })).ok, true);
  assert.equal(f.storage.scheduled, 5000);
  await f.fire(5000);
  assert.equal(f.checkpoints(), baseline + 2);
});

test('alarm telemetry separates clean lobby skips from checkpoint writes across reloads', async t => {
  const f = roomFixture(t);
  async function telemetry() {
    const response = await f.room.fetch(new Request('https://room/admin/snapshot'));
    return (await response.json()).telemetry;
  }
  const fresh = await telemetry();
  assert.equal(fresh.alarmSkips, 0);
  assert.equal(fresh.alarmInvocations, 0);

  async function checkAlarm(ms, state, writes) {
    const before = await telemetry();
    const checkpoints = f.checkpoints();
    await f.fire(ms);
    assert.equal(f.room.core.state, state);
    const after = await telemetry();
    assert.equal(f.checkpoints(), checkpoints + writes);
    assert.equal(after.sqliteWrites, before.sqliteWrites + writes);
    assert.equal(after.alarmInvocations, before.alarmInvocations + writes);
    assert.equal(after.alarmSkips, before.alarmSkips + (writes ? 0 : 1));
    assert.ok(after.sqliteWrites >= after.alarmInvocations);
  }

  await f.post('round', round);
  for (const ms of [1000, 2000]) await checkAlarm(ms, 'LOBBY', 0);
  await f.join();
  await checkAlarm(3000, 'LOBBY', 1);
  for (const ms of [4000, 5000]) await checkAlarm(ms, 'LOBBY', 0);
  const { startAt } = await f.post('countdown');
  await checkAlarm(startAt - 1, 'COUNTDOWN', 1);
  await checkAlarm(startAt, 'RUNNING', 1);
  await checkAlarm(f.room.core.endAt, 'SETTLING', 1);
  f.cold();
  const restored = await telemetry();
  assert.equal(restored.alarmSkips, 4);
  assert.equal(restored.alarmInvocations, 4);
  assert.ok(restored.sqliteWrites >= restored.alarmInvocations);
});

test('successful batches mark the running checkpoint dirty until the next alarm', async t => {
  const f = roomFixture(t);
  await f.post('round', round);
  const ws = await f.join();
  const { startAt } = await f.post('countdown');
  await f.fire(startAt);
  assert.equal(f.room.checkpointDirty, false);
  f.at(startAt + 5000);
  const ack = await f.send(ws, { type: 'batch', roundId: round.roundId, seq: 1, delta: 12 });
  assert.equal(ack.ok, true);
  assert.equal(f.room.checkpointDirty, true);
  await f.fire(startAt + 6000);
  assert.equal(f.room.checkpointDirty, false);
  assert.equal(f.saved().teamTotal.red, 12);
});

test('a disconnected seat gets one final flush without rescheduling', async t => {
  const f = roomFixture(t);
  await f.post('round', round);
  (await f.join()).close();
  await f.fire(1000);
  assert.equal(f.saved().seats.size, 1);
  assert.equal(f.checkpoints(), 2);
  assert.equal(f.storage.scheduled, null);
});

test('cold lobby recovers a newer attachment and avoids rewriting it on subsequent wakes', async t => {
  const f = roomFixture(t);
  await f.post('round', round);
  await f.join();
  f.cold();
  await f.fire(1000);
  assert.equal(f.saved().seats.size, 1);
  f.cold();
  await f.fire(2000);
  assert.equal(f.checkpoints(), 2);
  assert.equal(f.storage.scheduled, null);
});

test('countdown wakes parked lobby and respects short boundaries through publication', async t => {
  const f = roomFixture(t);
  await f.post('round', { ...round, countdownMs: 250, durationMs: 1500, graceMs: 500 });
  await f.fire(1000);
  assert.equal(f.storage.scheduled, null);
  await f.post('countdown');
  for (const [ms, state] of [[1250, 'RUNNING'], [2250, 'RUNNING'], [2750, 'SETTLING'], [3250, 'SEALED']]) {
    assert.equal(f.storage.scheduled, ms);
    await f.fire(ms);
    assert.equal(f.saved().state, state);
  }
  assert.equal(f.storage.scheduled, null);
  await f.post('publish');
  assert.equal(f.saved().state, 'PUBLISHED');
});

function retained(f) {
  return f.db.prepare('SELECT op_id FROM admin_ops ORDER BY created_at').all().map(row => row.op_id);
}

test('same-time admin operations retain the latest 500 across rounds and cold loads', async t => {
  const f = roomFixture(t);
  const ops = [];
  for (let i = 1; i <= 520; i++) {
    if (i === 501) f.cold();
    const name = i === 1 ? 'revoke' : i % 2 ? 'abort' : 'round';
    const body = { opId: 'op-' + i };
    if (name === 'round') body.roundId = 'round-' + i;
    if (name === 'revoke') Object.assign(body, { seatNonce: seat.seatNonce, minVer: 2 });
    ops.push([name, body, await f.post(name, body)]);
  }
  assert.equal(ADMIN_OPS_MAX_ROWS, 500);
  assert.deepEqual(retained(f), ops.slice(20).map(([, body]) => body.opId));
  const writes = f.checkpoints();
  for (const [name, body, result] of ops.slice(20)) assert.deepEqual(await f.post(name, body), result);
  assert.equal(f.checkpoints(), writes);
  assert.equal(f.db.prepare('SELECT min_ver FROM revocations WHERE seat_nonce=?').get(seat.seatNonce).min_ver, 2);
  assert.equal(f.saved().revokedMinVer.get(seat.seatNonce), 2);
  assert.equal(f.db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='index'").get().n, 0);
});

test('checkpoint failure rolls back pruning, invalidates metadata and restores dirty lobby', async t => {
  const f = roomFixture(t);
  for (const bad of ['0', '-1', '1.5', 'abc', '9007199254740992']) {
    f.room.env.ADMIN_OPS_MAX_ROWS = bad;
    assert.equal(f.room.maxAdminOps(), 500);
  }
  f.room.env.ADMIN_OPS_MAX_ROWS = '2';
  await f.post('reset');
  await f.post('round', round);
  await f.join();
  f.storage.failCheckpoint = true;
  await assert.rejects(f.post('abort'), /checkpoint failed/);
  assert.deepEqual(retained(f), ['op-1', 'op-2']);
  assert.equal(f.room.checkpointDirty, true);
  assert.equal(f.room.core.state, 'LOBBY');
  assert.equal(f.room.adminOpsCount, null);
  assert.equal(f.room.lastAdminOpAt, null);
  f.storage.failCheckpoint = false;
  await f.post('abort', { opId: 'op-3' });
  assert.deepEqual(retained(f), ['op-2', 'op-3']);
  assert.equal(f.room.adminOpsCount, 2);
  assert.equal(f.room.lastAdminOpAt, 3);
  assert.equal(f.room.checkpointDirty, false);
  assert.equal(f.storage.scheduled, null);
});

const ping = { type: 'ping' };

for (const reason of ['RATE_LIMITED', 'TOO_MANY_INVALID_FRAMES']) {
  test(reason + ' persists across reconnects and blocks upgrades until cooldown expires', async t => {
    const f = roomFixture(t);
    await f.post('round', round);
    f.at(100);
    const first = await f.join();
    const rate = reason === 'RATE_LIMITED';
    const count = rate ? WS_BUCKET_CAPACITY : WS_MAX_INVALID_FRAMES - 1;
    const frame = rate ? ping : '{';
    for (let i = 0; i < count; i++) await f.send(first, frame);
    assert.equal(first.readyState, 1);
    first.close();
    const second = await f.join();
    if (rate) {
      for (let i = 0; i < 2; i++) {
        assert.equal((await f.send(second, ping)).code, reason);
        assert.equal(second.readyState, 1);
      }
    }
    await f.send(second, frame);
    assert.deepEqual(second.closed, { code: 1008, reason });
    await f.fire(1000);
    f.at(100 + WS_PENALTY_COOLDOWN_MS - 1);
    const rejected = await f.join();
    assert.deepEqual(rejected.closed, second.closed);
    assert.deepEqual(rejected.tags, []);
    assert.equal(rejected.messages.length, 0);
    assert.equal(f.room.core.telemetry.wsAccepted, 2);
    assert.equal(f.room.core.seats.get(seat.seatNonce).connEpoch, 2);
    assert.equal(f.room.checkpointDirty, false);
    f.at(100 + WS_PENALTY_COOLDOWN_MS);
    assert.equal((await f.join()).messages[0].type, 'hello');
  });
}

test('reconnect storm is isolated by seat and recovers at the window boundary', async t => {
  const f = roomFixture(t);
  await f.post('round', round);
  for (let i = 0; i < WS_RECONNECT_MAX_PER_WINDOW; i++) {
    const ws = await f.join();
    assert.equal(ws.readyState, 1);
    ws.close();
  }
  assert.deepEqual((await f.join()).closed, { code: 1008, reason: 'RATE_LIMITED' });
  assert.equal((await f.join('red', 'seat_02')).readyState, 1);
  f.at(WS_RECONNECT_WINDOW_MS);
  assert.equal((await f.join()).readyState, 1);
});

test('token refill and clean-window expiry preserve and then clear both violation counters', async t => {
  const f = roomFixture(t);
  await f.post('round', round);
  f.at(100);
  const ws = await f.join();
  await f.send(ws, '{');
  for (let i = 0; i < WS_BUCKET_CAPACITY; i++) await f.send(ws, ping);
  const limit = f.room.seatLimits.get(seat.seatNonce);
  assert.equal(limit.tokens, 0);
  f.at(600);
  assert.equal((await f.send(ws, ping)).type, 'pong');
  assert.equal(limit.tokens, 0);
  f.at(100 + SEAT_LIMIT_WINDOW_MS - 1);
  await f.send(ws, ping);
  assert.deepEqual([limit.invalidFrames, limit.rateViolations], [1, 1]);
  f.at(100 + SEAT_LIMIT_WINDOW_MS);
  await f.send(ws, ping);
  assert.deepEqual([limit.invalidFrames, limit.rateViolations], [0, 0]);
});

test('seat limits evict least recently used entries and sweep expired seats at capacity', () => {
  const room = new RaceRoom({}, {});
  for (let i = 0; i < SEAT_LIMIT_MAX_ENTRIES; i++) room.getSeatLimit('seat_' + i, 0);
  room.getSeatLimit('seat_0', 1);
  room.getSeatLimit('overflow', 1);
  assert.equal(room.seatLimits.size, 2048);
  assert.ok(room.seatLimits.has('seat_0'));
  assert.ok(!room.seatLimits.has('seat_1'));
  room.getSeatLimit('another', SEAT_LIMIT_WINDOW_MS);
  assert.deepEqual([...room.seatLimits.keys()], ['seat_0', 'overflow', 'another']);
});
