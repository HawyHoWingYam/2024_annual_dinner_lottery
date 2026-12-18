import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import worker from '../src/worker.js';
import { MAX_ADMIN_BODY_BYTES, RaceRoom } from '../src/raceRoom.js';
import { signSeatToken } from '../src/hmac.js';

const host = 'https://example.test';
const state = '/api/public/state';
const snapshot = '/api/admin/snapshot';
const round = '/api/admin/round';
const player = '/ws/player';
const admin = 'routing-secret';
const auth = { Authorization: 'Bearer ' + admin };
const secret = 'seat-secret';
const seat = { teamId: 'blue', seatNonce: 'seat_22', ver: 2 };
const signed = player + '?token=' + await signSeatToken(seat, secret);
const upgrade = { Origin: host, Upgrade: 'websocket' };
const canary = 'CANARY_SECRET_XYZ SQLITE_CORRUPT C:\\secret\\path\n    at privateFunction (worker.js:1:2)';

function request(path, method = 'GET', headers = {}, body) {
  const url = host + path;
  if (method === 'TRACE') return { url, method, headers: new Headers(headers) };
  return new Request(url, { method, headers, body, duplex: 'half' });
}

function fixture(fetch = () => Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } })) {
  const calls = [];
  const forwarded = [];
  const env = {
    ADMIN_BEARER_SECRET: admin,
    PLAYER_HMAC_SECRET: secret,
    RACE_ROOM: {
      idFromName(name) { calls.push('id'); return name; },
      get() {
        calls.push('get');
        return { fetch(req) { forwarded.push(req); return fetch(req); } };
      },
    },
    ASSETS: {
      fetch(req) { calls.push('assets'); return new Response(new URL(req.url).pathname); },
    },
  };
  return { env, calls, forwarded };
}

function realRoom(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const storage = {
    sql: {
      exec(sql, ...args) {
        const stmt = db.prepare(sql);
        if (stmt.columns().length) {
          const rows = stmt.all(...args);
          return { toArray: () => rows, rowsWritten: 0 };
        }
        return { rowsWritten: stmt.run(...args).changes };
      },
    },
    transactionSync(fn) {
      db.exec('BEGIN');
      try {
        fn();
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    async setAlarm() {},
  };
  const room = new RaceRoom({ storage, getWebSockets: () => [] }, {});
  return { room, ...fixture(req => room.fetch(req)) };
}

async function json(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.match(response.headers.get('Content-Type'), /^application\/json\b/i);
  const raw = await response.text();
  assert.doesNotMatch(raw, /CANARY_SECRET_XYZ|SQLITE_CORRUPT|C:|secret\\|privateFunction|\bat |\.js:\d|stack/i);
  const value = JSON.parse(raw);
  if (code) assert.deepEqual(value, { ok: false, code });
  return value;
}

async function reject(req, status, code, config = {}) {
  const { env, calls } = fixture();
  const response = await worker.fetch(req, { ...env, ...config });
  assert.deepEqual(calls, [], req.method + ' ' + req.url);
  await json(response, status, code);
}

// WHATWG URL parsing collapses encoded dot segments just like literal ones.
for (const path of ['/api/public/../admin/snapshot', '/ws/../api/admin/snapshot',
  '/api/admin\\snapshot', '/ws/%2e%2e/api/admin/snapshot']) {
  test(path + ' normalizes to protected snapshot', async () => {
    const req = request(path);
    assert.equal(req.url, host + snapshot);
    await reject(req, 401, 'UNAUTHORIZED');
  });
}

for (const path of ['/api/admin/../public/state', '/api/admin/%2e%2e/public/state']) {
  test(path + ' only reaches public state', async t => {
    const { env, forwarded } = realRoom(t);
    for (const headers of [{}, auth]) {
      await json(await worker.fetch(request(path, 'GET', headers), env), 200);
    }
    assert.deepEqual(forwarded.map(r => [r.method, r.url, r.headers.has('Authorization')]),
      Array(2).fill(['GET', 'https://room/public/state', false]));
  });
}

for (const path of ['/api/..%2fadmin/snapshot', '/api/unknown', '/ws/unknown',
  '/api/admin/%2e%2e/reset', '/ws/%252e%252e/api/admin/snapshot']) {
  test(path + ' stays outside known routes', async () => {
    for (const headers of [{}, auth]) await reject(request(path, 'GET', headers), 404, 'NOT_FOUND');
  });
}

for (const path of ['/api/admin/round%2f..%2freset', '/api/admin/%252e%252e/public/state',
  '/api/admin/%252e%252e/reset']) {
  test(path + ' requires auth and remains unknown in RaceRoom', async t => {
    const { env, forwarded } = realRoom(t);
    for (const method of ['GET', 'POST']) {
      await reject(request(path, method), 401, 'UNAUTHORIZED');
      await json(await worker.fetch(request(path, method, auth), env), 404, 'NOT_FOUND');
    }
    assert.deepEqual(forwarded.map(r => r.url), Array(2).fill('https://room' + path.slice(4)));
  });
}

for (const [path, asset] of [['//api/admin/snapshot', '//api/admin/snapshot'],
  ['/api/%2e%2e/admin/snapshot', '/admin/snapshot']]) {
  test(path + ' routes only to assets', async () => {
    const { env, calls } = fixture();
    const response = await worker.fetch(request(path), env);
    assert.deepEqual(calls, ['assets']);
    assert.equal(await response.text(), asset);
  });
}

const unsupported = ['PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD', 'TRACE'];
for (const method of ['GET', 'POST', ...unsupported]) {
  test(method + ' obeys route and authentication gates', async () => {
    if (method !== 'GET') {
      for (const path of [state, player]) await reject(request(path, method), 404, 'NOT_FOUND');
    }
    for (const path of [snapshot, round]) await reject(request(path, method), 401, 'UNAUTHORIZED');
  });
}

for (const method of unsupported) {
  test('authenticated ' + method + ' cannot execute admin commands', async t => {
    const { room, env, forwarded, calls } = realRoom(t);
    for (const path of [snapshot, round]) {
      const response = await worker.fetch(request(path, method, auth), env);
      if (method === 'TRACE') {
        // Node rejects TRACE when forward() constructs its own Request.
        await json(response, 500, 'INTERNAL_ERROR');
        assert.equal(forwarded.length, 0);
        await json(await room.fetch(request(path.slice(4), method)), 405, 'METHOD_NOT_ALLOWED');
      } else {
        await json(response, 405, 'METHOD_NOT_ALLOWED');
        assert.equal(forwarded.at(-1).method, method);
      }
    }
    assert.deepEqual(calls, ['id', 'get', 'id', 'get']);
  });
}

test('configuration checks precede authorization and origin checks', async () => {
  await reject(request(snapshot), 503, 'NOT_CONFIGURED', { ADMIN_BEARER_SECRET: undefined });
  await reject(request(player, 'GET', { Origin: 'null' }), 503, 'NOT_CONFIGURED', { PLAYER_HMAC_SECRET: undefined });
});

test('only the exact Bearer credential passes', async () => {
  for (const Authorization of ['', 'Bearer', admin, 'Basic ' + admin, 'bearer ' + admin,
    'Bearer  ' + admin, 'Bearer\t' + admin, auth.Authorization + '0', auth.Authorization.slice(0, -1),
    auth.Authorization.slice(0, -1) + 'x']) {
    await reject(request(snapshot, 'GET', { Authorization }), 401, 'UNAUTHORIZED');
  }
  // Headers only accepts ByteString values.
  const headers = { get: key => key.toLowerCase() === 'authorization' ? 'Bearer \ud800' : null };
  await reject({ url: host + snapshot, method: 'GET', headers }, 401, 'UNAUTHORIZED');
});

test('origin rejection takes precedence over invalid tokens', async () => {
  const invalid = player + '?token=bad';
  for (const REQUIRE_WS_ORIGIN of [true, 'true', '1']) {
    await reject(request(invalid), 403, 'FORBIDDEN_ORIGIN', { REQUIRE_WS_ORIGIN });
  }
  for (const Origin of ['null', '', 'https://evil.test', 'http://example.test', host + '/',
    host + '/a', host + '?a=1', host + '#a', 'https://u:p@example.test', host + '\\evil',
    'javascript:alert(1)', 'ftp://example.test']) {
    for (const path of [invalid, signed]) {
      await reject(request(path, 'GET', { ...upgrade, Origin }), 403, 'FORBIDDEN_ORIGIN');
    }
  }
  for (const [base, Origin] of [['http://127.0.0.1:8787', 'http://127.0.0.1:9999'],
    ['http://example.test', 'http://example.test']]) {
    await reject(new Request(base + invalid, { headers: { Origin } }), 403, 'FORBIDDEN_ORIGIN');
  }
});

test('explicit origin list replaces same-origin default', async () => {
  const config = { ALLOWED_WS_ORIGINS: 'https://example.test/a, https://OTHER.test:443' };
  await reject(request(signed, 'GET', upgrade), 403, 'FORBIDDEN_ORIGIN', config);
  const { env, forwarded } = fixture();
  const req = request(signed, 'GET', { ...upgrade, Origin: 'https://other.test' });
  await json(await worker.fetch(req, { ...env, ...config }), 200);
  assert.equal(forwarded.length, 1);
});

test('verified seat required before checking upgrade', async () => {
  for (const path of [player, player + '?token=bad', signed.replace('blue.', 'red.')]) {
    await reject(request(path, 'GET', upgrade), 401, 'UNAUTHORIZED');
  }
  for (const headers of [{ Origin: host }, { Origin: host, Upgrade: 'h2c' }]) {
    await reject(request(signed, 'GET', headers), 426, 'UPGRADE_REQUIRED');
  }
});

test('upgrade forwards only verified identity and preserves either upgrade indicator', async () => {
  for (const result of [{ status: 101 }, { status: 200, webSocket: {} }]) {
    const { env, forwarded } = fixture(() => result);
    const req = request(signed + '&debug=yes', 'GET', {
      ...upgrade, ...auth, Cookie: 'session=private', 'X-Seat': '{"teamId":"red"}',
    });
    assert.equal(await worker.fetch(req, env), result);
    assert.equal(forwarded.length, 1);
    const [inner] = forwarded;
    assert.equal(inner.url, 'https://room/ws/player');
    assert.deepEqual(Object.fromEntries(inner.headers), { upgrade: 'websocket', 'x-seat': JSON.stringify(seat) });
  }
});

test('worker adds nosniff to room JSON while preserving no-store and status', async () => {
  for (const path of [state, snapshot]) {
    for (const status of [200, 409]) {
      const payload = status === 200 ? { marker: path } : { ok: false, code: 'OP_ID_REUSED' };
      const { env } = fixture(() => Response.json(payload, { status, headers: { 'Cache-Control': 'no-store' } }));
      assert.deepEqual(await json(await worker.fetch(request(path, 'GET', auth), env), status), payload);
    }
  }
});

const exact = JSON.stringify({ opId: 'limit', roundId: 'race-1', allowEmptyTeams: true }).padEnd(65536);
const post = (body, headers) => request(round, 'POST', { ...auth, ...headers }, body);

test('64 KiB reaches RaceRoom intact and conflicting operation IDs return 409', async t => {
  assert.equal(MAX_ADMIN_BODY_BYTES, 65536);
  const { room } = realRoom(t);
  let received;
  const { env, forwarded } = fixture(async req => {
    received = await req.clone().arrayBuffer();
    return room.fetch(req);
  });
  const result = await json(await worker.fetch(post(exact), env), 200);
  assert.deepEqual(new Uint8Array(received), new TextEncoder().encode(exact));
  assert.equal(result.ok, true);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].url, 'https://room/admin/round');
  await json(await worker.fetch(post('{"opId":"limit"}'), env), 409, 'OP_ID_REUSED');
});

test('one byte over the limit fails even with absent or understated length', async () => {
  await reject(post(exact + ' '), 413, 'PAYLOAD_TOO_LARGE');
  for (const headers of [{}, { 'Content-Length': '10' }]) {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(32768));
        controller.enqueue(new Uint8Array(32768));
        controller.enqueue(new Uint8Array(1));
      },
      pull(controller) { controller.close(); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    await reject(post(body, headers), 413, 'PAYLOAD_TOO_LARGE');
    assert.equal(cancelled, true);
  }
});

test('oversized declared length cancels before reading even a tiny body', async () => {
  const headers = { 'Content-Length': '99999999' };
  const events = [];
  const body = new ReadableStream({
    pull(controller) {
      events.push('read');
      controller.enqueue(new Uint8Array(1));
      controller.close();
    },
    cancel() { events.push('cancel'); },
  }, { highWaterMark: 0 });
  await reject(post(body, headers), 413, 'PAYLOAD_TOO_LARGE');
  assert.deepEqual(events, ['cancel']);
  await reject(post(undefined, headers), 413, 'PAYLOAD_TOO_LARGE');
});

test('broken stream after first chunk returns sanitized INVALID_JSON', async () => {
  let pulls = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (++pulls === 1) controller.enqueue(new Uint8Array([123]));
      else throw new Error(canary);
    },
  }, { highWaterMark: 0 });
  await reject(post(body), 400, 'INVALID_JSON');
  assert.equal(pulls, 2);
});

function fail() { throw new Error(canary); }

for (const stage of ['idFromName', 'get']) {
  test('synchronous ' + stage + ' failure is sanitized', async () => {
    const { env } = fixture();
    env.RACE_ROOM[stage] = fail;
    await json(await worker.fetch(request(state), env), 500, 'INTERNAL_ERROR');
  });
}

for (const path of [state, snapshot, signed]) {
  test('room rejection is sanitized on ' + path.split('?')[0], async () => {
    const { env, forwarded } = fixture(async () => fail());
    await json(await worker.fetch(request(path, 'GET', { ...auth, ...upgrade }), env), 500, 'INTERNAL_ERROR');
    assert.equal(forwarded.length, 1);
  });
}

test('asset rejection, absent room and malformed URLs are sanitized', async () => {
  const { env } = fixture();
  env.ASSETS.fetch = async () => fail();
  await json(await worker.fetch(request('/index.html'), env), 500, 'INTERNAL_ERROR');
  await reject(request(state), 500, 'INTERNAL_ERROR', { RACE_ROOM: undefined });
  await reject({ url: 'invalid ' + canary }, 500, 'INTERNAL_ERROR');
});
