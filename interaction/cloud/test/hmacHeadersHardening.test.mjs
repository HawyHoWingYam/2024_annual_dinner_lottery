import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TEAM_IDS, TEAMS, isWithinClockSkew, signSeatToken, timingSafeEqualStr, verifySeatToken,
} from '../src/hmac.js';

const secret = '飯糰密鑰';
const seat = { teamId: 'red', seatNonce: 'Az_-09', ver: 1 };
const malformed = ['\uD800', '\uD801', '\uDC00', '\uDC00\uD800'];
const nonFinite = [NaN, Infinity, -Infinity, null, '1', false, {}, 1n];

function independentToken(payload, key = secret) {
  const digest = createHmac('sha256', key).update(payload).digest();
  return payload + '.' + digest.subarray(0, 12).toString('base64url');
}

test('team IDs and every team record are frozen', () => {
  assert.deepEqual(TEAM_IDS, ['red', 'orange', 'yellow', 'green', 'blue', 'purple']);
  assert.ok(Object.isFrozen(TEAM_IDS));
  assert.ok(Object.isFrozen(TEAMS));
  for (const id of TEAM_IDS) assert.ok(Object.isFrozen(TEAMS[id]));
});

test('96-bit unpadded HMAC matches Node for every team and UTF-8 key', async () => {
  for (const teamId of TEAM_IDS) {
    for (const key of [secret, '🍙']) {
      const claims = { teamId, seatNonce: 'A'.repeat(32), ver: Number.MAX_SAFE_INTEGER };
      const token = await signSeatToken(claims, key);
      assert.equal(token, independentToken([teamId, claims.seatNonce, claims.ver].join('.'), key));
      assert.match(token.split('.')[3], /^[A-Za-z0-9_-]{16}$/);
      assert.deepEqual(await verifySeatToken(token, key), claims);
    }
  }
  assert.equal(await signSeatToken({ teamId: 'red', seatNonce: seat.seatNonce }, secret),
    independentToken('red.Az_-09.1'));
});

test('invalid claims fail even when the original payload has a matching MAC', async () => {
  for (const value of [null, undefined, 'red', 0, true, Symbol(), Object.assign(() => {}, seat)]) {
    await assert.rejects(signSeatToken(value, secret), { name: 'TypeError', message: 'Invalid seat' });
  }
  const invalid = {
    teamId: ['__proto__', 'constructor', 'toString', 'réd', ' red'],
    seatNonce: ['short', 'a'.repeat(33), '飯糰1234', 'abcde١', 'abcde ', ...malformed],
    ver: ['0', '-1', '01', '+1', '1e2', '1.0', '١', '9007199254740992', '10000000000000000', '1 '],
  };
  for (const [field, values] of Object.entries(invalid)) {
    for (const value of values) {
      const claims = { ...seat, [field]: value };
      await assert.rejects(signSeatToken(claims, secret), TypeError);
      const payload = [claims.teamId, claims.seatNonce, claims.ver].join('.');
      assert.equal(await verifySeatToken(independentToken(payload), secret), null, payload);
    }
  }
  for (const ver of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    await assert.rejects(signSeatToken({ ...seat, ver }, secret), TypeError);
  }
});

test('only exact ASCII base64url signatures and four clean segments reach WebCrypto', async t => {
  const token = await signSeatToken(seat, secret);
  const prefix = token.slice(0, -16);
  const sig = token.slice(-16);
  const macCalls = t.mock.method(crypto.subtle, 'importKey');
  const invalid = [null, 1, {}, 'x'.repeat(81), token + '.', prefix, token + '=', token + 'A',
    token.slice(0, -1), ...['+', '/', '=', 'é', '١'].map(c => prefix + c + sig.slice(1))];
  for (const c of [' ', '\0', '\r', '\n', '\uFEFF', ...malformed]) {
    invalid.push(c + token, token + c);
    for (const i of [0, 1, 2, 3]) {
      const parts = token.split('.');
      parts[i] = c + parts[i].slice(1);
      invalid.push(parts.join('.'));
    }
  }
  for (const value of invalid) assert.equal(await verifySeatToken(value, secret), null);
  assert.equal(macCalls.mock.callCount(), 0);
});

test('secrets cannot alias the replacement character through UTF-8 encoding', async () => {
  for (const key of ['', null, 42, undefined, ...malformed]) {
    await assert.rejects(signSeatToken(seat, key), TypeError);
    const token = await signSeatToken(seat, typeof key === 'string' && key ? key.toWellFormed() : secret);
    assert.equal(await verifySeatToken(token, key), null);
  }
});

for (const native of [true, false]) {
  test('UTF-8 equality with ' + (native ? 'native comparison' : 'XOR fallback'), t => {
    const subtle = crypto.subtle;
    const original = Object.getOwnPropertyDescriptor(subtle, 'timingSafeEqual');
    const compare = t.mock.fn(timingSafeEqual);
    Object.defineProperty(subtle, 'timingSafeEqual', { configurable: true, value: native ? compare : undefined });
    t.after(() => {
      if (original) Object.defineProperty(subtle, 'timingSafeEqual', original);
      else delete subtle.timingSafeEqual;
    });
    for (const value of ['', 'abc', 'é', '飯糰', '🍙', 'a\0b']) assert.ok(timingSafeEqualStr(value, value));
    for (const [a, b] of [['abc', 'abd'], ['é', 'ab'], ['', 'a'], ['a', 'a\0'], ['a\0b', 'a\0c'],
      [null, ''], [0, '0'], [undefined, 'undefined'], ['\uD800', '\uD801']]) {
      assert.equal(timingSafeEqualStr(a, b), false);
      assert.equal(timingSafeEqualStr(b, a), false);
    }
    assert.equal(compare.mock.callCount() > 0, native);
    compare.mock.resetCalls();
    for (const value of malformed) {
      assert.equal(timingSafeEqualStr(value, value), false);
      assert.equal(timingSafeEqualStr(value, value.toWellFormed()), false);
      assert.equal(timingSafeEqualStr(value.toWellFormed(), value), false);
    }
    assert.equal(compare.mock.callCount(), 0);
  });
}

test('clock skew is symmetric, finite and inclusive', () => {
  const now = 100000;
  for (const sign of [-1, 1]) {
    assert.ok(isWithinClockSkew(now + sign * 30000, now));
    assert.equal(isWithinClockSkew(now + sign * 30001, now), false);
    assert.ok(isWithinClockSkew(now + sign * 10, now, 10));
    assert.equal(isWithinClockSkew(now + sign * 11, now, 10), false);
  }
  assert.ok(isWithinClockSkew(now, now, 0));
  assert.equal(isWithinClockSkew(now, now, -1), false);
  for (const value of nonFinite) {
    assert.equal(isWithinClockSkew(value, 1), false);
    assert.equal(isWithinClockSkew(1, value), false);
    assert.equal(isWithinClockSkew(1, 1, value), false);
  }
});

test('only explicit time bounds consult the clock and both endpoints include skew', async t => {
  const clock = t.mock.method(Date, 'now', () => 100000);
  const token = await signSeatToken(seat, secret);
  const verify = options => verifySeatToken(token, secret, options);
  assert.deepEqual(await verifySeatToken(token, secret), seat);
  assert.deepEqual(await verify({}), seat);
  assert.equal(clock.mock.callCount(), 0);
  assert.deepEqual(await verify({ notBeforeMs: 130000 }), seat);
  assert.deepEqual(await verify({ expiresAtMs: 70000 }), seat);
  assert.equal(await verify({ notBeforeMs: 130001 }), null);
  assert.equal(await verify({ expiresAtMs: 69999 }), null);
  const window = { notBeforeMs: 100, expiresAtMs: 200, maxSkewMs: 5 };
  for (const nowMs of [94, 95, 150, 205, 206]) {
    assert.deepEqual(await verify({ ...window, nowMs }), nowMs === 94 || nowMs === 206 ? null : seat);
  }
  assert.equal(await verify({ ...window, nowMs: 99, maxSkewMs: 0 }), null);
  assert.equal(await verify({ ...window, nowMs: 150, maxSkewMs: -1 }), null);
  for (const value of nonFinite) {
    for (const field of ['nowMs', 'maxSkewMs', 'notBeforeMs', 'expiresAtMs']) {
      assert.equal(await verify({ ...window, nowMs: 150, [field]: value }), null);
    }
  }
  for (const options of [false, 1, '']) assert.equal(await verify(options), null);
  assert.equal(await verifySeatToken(token, 'wrong', { ...window, nowMs: 150 }), null);
  assert.deepEqual(await verifySeatToken(token, secret), seat);
});

const file = path => new URL('../' + path, import.meta.url);

test('cloud npm runner always runs raceCore and discovers local test files when present', async t => {
  const { scripts } = JSON.parse(await readFile(file('package.json'), 'utf8'));
  assert.match(scripts.test, /^node -e "[^"$\r\n]+"$/);
  const root = await mkdtemp(join(tmpdir(), 'cloud runner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'cloud');
  const local = join(cwd, 'test');
  await mkdir(cwd);
  await mkdir(join(root, 'test'));
  const fixture = name => "import test from 'node:test'; test('" + name + "', () => {});";
  await writeFile(join(root, 'test', 'raceCore.test.mjs'), fixture('fixture core'));

  // Start an independent test runner, outside the parent node:test context.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  function run() {
    const result = spawnSync(scripts.test, { cwd, env, shell: true, encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /fixture core/);
    return result.stdout;
  }
  run();
  await mkdir(local);
  run();
  await writeFile(join(local, 'mobileUx.test.mjs'), fixture('fixture mobile'));
  await writeFile(join(local, 'hmacHeadersHardening.test.mjs'), fixture('fixture headers'));
  await writeFile(join(local, 'ignored.mjs'), "throw new Error('unexpected fixture');");
  const output = run();
  assert.match(output, /fixture headers/);
  assert.match(output, /fixture mobile/);
});

test('one wildcard section applies five strict headers to all static assets', async () => {
  const bytes = await readFile(file('public/_headers'));
  assert.equal(bytes.subarray(0, 3).toString('hex') === 'efbbbf', false);
  const [section, ...lines] = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    .replace(/\r?\n$/, '').split(/\r?\n/);
  assert.equal(section, '/*');
  assert.equal(lines.length, 5);
  const headers = new Map();
  for (const line of lines) {
    assert.ok(line.length < 2000);
    const match = /^  ([A-Za-z-]+): (\S.*)$/.exec(line);
    assert.ok(match, line);
    headers.set(match[1], match[2]);
  }
  assert.equal(headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(headers.get('X-Frame-Options'), 'DENY');
  assert.equal(headers.get('Referrer-Policy'), 'no-referrer');
  const csp = headers.get('Content-Security-Policy');
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*|upgrade-insecure-requests/i);
  assert.deepEqual(csp.split(/;\s*/).sort(), [
    "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
    "font-src 'self'", "connect-src 'self' ws: wss:", "object-src 'none'", "base-uri 'none'",
    "form-action 'none'", "frame-ancestors 'none'",
  ].sort());
  const permissions = headers.get('Permissions-Policy');
  assert.doesNotMatch(permissions, /clipboard-write\s*=\s*\(\s*\)/i);
  assert.deepEqual(permissions.split(/,\s*/).sort(),
    ['camera=()', 'geolocation=()', 'microphone=()', 'payment=()', 'usb=()']);
});

test('portal loads local scripts, styles and fonts without inline code', async () => {
  const html = await readFile(file('public/index.html'), 'utf8');
  const css = await readFile(file('public/styles.css'), 'utf8');
  assert.doesNotMatch(html, /<style\b|\s(?:on\w+|style)\s*=/i);
  const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi);
  assert.ok(scripts?.length);
  for (const script of scripts) {
    assert.match(script, /^<script\b[^>]*\ssrc=["']\/app\.js["'][^>]*>\s*<\/script>$/i);
  }
  assert.match(html, /<link\b[^>]*href=["']\/styles\.css["']/i);
  for (const link of html.match(/<link\b[^>]*>/gi)) {
    assert.match(link, /\shref=["'](?:\/(?![\/\\])[^"']*|data:,)["']/i);
  }
  assert.doesNotMatch(css, /@import\b|url\(\s*["']?\s*(?:[a-z][\w+.-]*:|[\/\\]{2})/i);
});

test('Wrangler allows only the public assets, one SQLite room and a room name', async () => {
  const config = await readFile(file('wrangler.toml'), 'utf8');
  assert.doesNotMatch(config, /secret|token|account_id|zone_id|observability|run_worker_first|[a-z]:[\\/]|\/(?:Users|home|tmp)\//i);
  // Allowlist this file's simple TOML subset, rejecting duplicate keys and tables.
  const sections = { root: {} };
  let section = sections.root;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      assert.ok(!Object.hasOwn(sections, line));
      section = sections[line] = {};
      continue;
    }
    const match = /^(\w+)\s*=\s*(.+)$/.exec(line);
    assert.ok(match, line);
    const [, key, value] = match;
    assert.ok(!Object.hasOwn(section, key));
    Object.defineProperty(section, key, { value: JSON.parse(value), enumerable: true });
  }
  const { name, compatibility_date: date } = sections.root;
  assert.match(name, /^[a-z0-9-]+$/);
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(new Date(date).toISOString().slice(0, 10), date);
  const room = sections['[vars]'].ROOM_NAME;
  assert.match(room, /^[\w-]+$/);
  const tag = sections['[[migrations]]'].tag;
  assert.match(tag, /^v\d+$/);
  assert.deepEqual(sections, {
    root: { name, main: 'src/worker.js', compatibility_date: date },
    '[assets]': { directory: './public', binding: 'ASSETS' },
    '[[durable_objects.bindings]]': { name: 'RACE_ROOM', class_name: 'RaceRoom' },
    '[[migrations]]': { tag, new_sqlite_classes: ['RaceRoom'] },
    '[vars]': { ROOM_NAME: room },
  });
});
