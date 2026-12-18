import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import WebSocket from 'ws';
import { TEAM_IDS } from '../cloud/src/hmac.js';
import { parseCliOptions as parseA, dryValidate } from '../scripts/p0a-inspect-menti-xlsx.mjs';
import { parseCliOptions as parseB, assertPostSealedSnapshots, evaluateP0BGates,
  summarizeLatencies, expected, LoadRun } from '../scripts/p0b-loadtest.mjs';

const dir = await mkdtemp(join(tmpdir(), 'p0-scripts-'));
after(() => rm(dir, { recursive: true, force: true }));
const a = fileURLToPath(new URL('../scripts/p0a-inspect-menti-xlsx.mjs', import.meta.url));
const b = fileURLToPath(new URL('../scripts/p0b-loadtest.mjs', import.meta.url));
const secrets = { ADMIN_BEARER_SECRET: 'admin-canary', PLAYER_HMAC_SECRET: 'hmac-canary' };
const out = join(dir, 'unwritten.json');

// Use separate files for stdout and stderr even on Windows runners without pipes.
function cli(script, args, status = 0, env = secrets) {
  const paths = ['stdout', 'stderr'].map(name => join(dir, name));
  const fds = paths.map(path => openSync(path, 'w'));
  let result;
  try {
    result = spawnSync(process.execPath, [script, ...args], {
      env: { ...process.env, ADMIN_BEARER_SECRET: '', PLAYER_HMAC_SECRET: '', ...env },
      stdio: ['ignore', ...fds], timeout: 15000,
    });
  } finally {
    fds.forEach(fd => closeSync(fd));
  }
  if (result.error) throw result.error;
  const [stdout, stderr] = paths.map(path => readFileSync(path, 'utf8').trim());
  assert.doesNotMatch(stdout + stderr, /admin-canary|hmac-canary/);
  assert.equal(result.status, status, stdout + stderr);
  assert.equal(existsSync(out), false);
  if (status && !args.includes('--json')) {
    assert.equal(stdout, '');
    assert.match(stderr, script === a ? /^P0A: / : /^P0B FAIL: /);
    assert.doesNotMatch(stderr, /\n\s+at /);
    return stderr;
  }
  assert.equal(stderr, '');
  if (!args.includes('--json')) return stdout;
  const data = JSON.parse(stdout);
  if (status) {
    assert.ok(data.error);
    assert.deepEqual(data, { [script === a ? 'ok' : 'pass']: false, error: data.error });
  }
  return data;
}

test('help bypasses argument validation, files and secret lookup', () => {
  for (const script of [a, b]) {
    assert.match(cli(script, ['--out', out, '--unknown', '--help'], 0, {}), /--dry-run/);
  }
  assert.deepEqual(parseB(['--help'], null), { help: true });
});

test('P0A validates readable files and JSON objects without decoding or writing XLSX', async () => {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('Quiz').addRows([['ID', 'Name', 'Score', 'Correct'], ['a', 'guest', 500, 1]]);
  const path = join(dir, 'quiz.xlsx');
  await book.xlsx.writeFile(path);
  const mapping = join(dir, 'mapping.json');
  const key = join(dir, 'key.json');
  await writeFile(mapping, '\uFEFF{"sheet":"Quiz"}');
  await writeFile(key, '{"Q1":"A"}');
  const args = [path, '--dry-run', '--mapping', mapping, '--answer-key', key, '--questions', '3', '--out', out];
  assert.match(cli(a, args), /dry-run OK/);
  const summary = cli(a, [...args, '--json']);
  assert.equal(summary.config.questionCount, 3);
  assert.deepEqual(summary, { dryRun: true, ok: true, config: summary.config, xlsxPath: path,
    outPath: out, hasMapping: true, hasAnswerKey: true });
  assert.equal((await dryValidate(parseA([key, '--dry-run']))).ok, true);
  await assert.rejects(dryValidate(parseA([dir, '--dry-run'])), /file|EACCES/);
  for (const collision of [path, mapping, key]) {
    assert.match(cli(a, [...args.slice(0, -1), collision], 1), /--out/);
  }
  await writeFile(mapping, '{');
  assert.match(cli(a, [...args, '--json'], 1).error, /--mapping.*mapping.json/);
  await writeFile(key, '[]');
  assert.match(cli(a, [path, '--answer-key', key, '--dry-run'], 1), /--answer-key.*key.json/);
});

test('P0A rejects malformed options before opening the workbook', () => {
  const missing = join(dir, 'missing.xlsx');
  for (const args of [[], [missing, missing], ...[
    ['--unknown'], ['--questions', ''], ['--questions', '0'], ['--questions', '1.5'],
    ['--weight', ''], ['--weight', '11'], ['--out', ''], ['--mapping', ''], ['--answer-key', ''],
  ].map(flags => [missing, ...flags])]) {
    assert.throws(() => parseA(args));
    cli(a, args, 1);
  }
  for (const flag of ['--questions', '--weight']) {
    for (const value of [' ', '1e2', '-1', '1.0']) assert.throws(() => parseA([missing, flag, value]));
  }
  assert.match(cli(a, [missing, '--dry-run', '--json'], 1).error, /missing.xlsx/);
  assert.match(cli(a, ['--json'], 1).error, /exactly one/);
});

test('P0B dry-run reports settings and limits without contacting the origin or exposing secrets', () => {
  const args = ['--url', 'http://127.0.0.1:1', '--dry-run', '--out', out, '--zero-team'];
  assert.match(cli(b, args), /dry-run PASS/);
  for (const fast of [false, true]) {
    const settings = fast
      ? { countdownMs: 1500, durationMs: 6000, batchIntervalMs: 1000, graceMs: 1500 }
      : { countdownMs: 5000, durationMs: 30000, batchIntervalMs: 5000, graceMs: 3000 };
    assert.deepEqual(cli(b, [...args, '--json', ...(fast ? ['--fast'] : [])]), {
      dryRun: true, pass: true, origin: args[1], players: 700, rounds: 3, mode: 'race', fast,
      zeroTeam: true, out, settings, latencyLimits: { p95LimitMs: 1000, maxLimitMs: fast ? 1500 : 3000 },
      secretsConfigured: { admin: true, hmac: true },
    });
  }
  const custom = cli(b, [...args, '--json', '--max-p95-ms', '80', '--max-ack-ms', '200',
    '--admin-secret', 'admin-canary', '--hmac-secret', 'hmac-canary'], 0, {});
  assert.deepEqual(custom.latencyLimits, { p95LimitMs: 80, maxLimitMs: 200 });
});

test('P0B rejects unsafe origins, invalid limits and missing credentials', () => {
  function reject(args, env = secrets) {
    assert.throws(() => parseB(args, env));
    cli(b, ['--dry-run', '--json', ...args], 1, env);
  }
  for (const url of ['bad', 'http://example.org', 'https://example.org/path', 'https://example.org?q',
    'https://example.org#frag', 'https://user:admin-canary@example.org']) reject(['--url', url]);
  for (const args of [['--players', '5'], ['--players', ''], ['--players', '7e2'], ['--rounds', '0'],
    ['--mode', 'bad'], ['--out', ''], ['--max-p95-ms', '0'], ['--max-ack-ms', 'abc'], ['--unknown'],
    ['--admin-secret', ' '], ['--hmac-secret', '']]) reject(args);
  for (const key of Object.keys(secrets)) {
    for (const value of [undefined, ' ']) reject([], { ...secrets, [key]: value });
  }
  assert.match(cli(b, ['--url', 'bad'], 1), /Invalid --url/);
});

const expectedResult = { roundId: 'round', mode: 'race', teams: { red: { totalTaps: 30 } } };
const phases = ['COUNTDOWN', 'RUNNING', 'SETTLING', 'SEALED', 'PUBLISHED'];
const payload = state => ({ type: 'state', state, sealedResult: state === 'PUBLISHED' ? expectedResult : null });
function snapshots() {
  return {
    adminSealed: { ...expectedResult, state: 'SEALED', sealedResult: expectedResult },
    publicSealed: payload('SEALED'), publicPublished: payload('PUBLISHED'), adminPublished: payload('PUBLISHED'),
    playerStatePayloads: [new Map(phases.map(state => [state, payload(state)]))], expectedResult,
  };
}

test('P0B enforces the publication boundary for every audience', () => {
  const valid = snapshots();
  assertPostSealedSnapshots(valid);
  valid.playerStatePayloads[0].delete('PUBLISHED');
  assertPostSealedSnapshots(valid);
  for (const key of ['adminSealed', 'adminPublished', 'publicPublished']) {
    for (const sealedResult of [null, { ...expectedResult, mode: 'coop' }]) {
      const data = snapshots();
      data[key].sealedResult = sealedResult;
      assert.throws(() => assertPostSealedSnapshots(data));
    }
  }
  const leak = snapshots();
  leak.publicSealed.sealedResult = expectedResult;
  assert.throws(() => assertPostSealedSnapshots(leak));
  for (const state of phases) {
    const data = snapshots();
    const messages = data.playerStatePayloads[0];
    messages.get(state).sealedResult = state === 'PUBLISHED' ? null : expectedResult;
    assert.throws(() => assertPostSealedSnapshots(data));
    messages.delete(state);
    if (state !== 'PUBLISHED') assert.throws(() => assertPostSealedSnapshots(data));
  }
  for (const key of ['publicSealed', 'publicPublished', ...phases]) {
    for (const field of ['telemetry', 'seatNonce', 'revokedMinVer', 'connEpoch']) {
      const data = snapshots();
      const msg = data[key] ?? data.playerStatePayloads[0].get(key);
      msg[field] = null;
      assert.throws(() => assertPostSealedSnapshots(data));
    }
  }
});

const counts = { workerRequests: 4999, doBillableRequests: 4999, rowsWritten: 1499 };
const gates = overrides => evaluateP0BGates({ counts, seconds: 1.234, latencies: [1000], ...overrides });

test('P0B hard quota limits and advisory write target are independent', () => {
  const { cloudflareFreeQuota: quota, overallPass } = gates();
  assert.equal(overallPass, true);
  assert.equal(quota.activeDurationGBsUpperEstimate, 0.154);
  assert.equal(quota.rowsUnderTarget, true);
  for (const rowsWritten of [1500, 2000]) {
    const q = gates({ counts: { ...counts, rowsWritten } }).cloudflareFreeQuota;
    assert.equal(q.rowsUnderTarget, false);
    assert.equal(q.underFivePercent, true);
    assert.equal(q.pass, true);
  }
  for (const key of Object.keys(counts)) {
    assert.equal(gates({ counts: { ...counts, [key]: 5000 } }).overallPass, false);
    assert.equal(gates({ counts: { ...counts, [key]: 100001 } }).cloudflareFreeQuota.underDailyCaps, false);
  }
  assert.equal(gates({ seconds: 104000 }).overallPass, false);
});

test('P0B nearest-rank latency rounds up without mutation and requires both limits', () => {
  const samples = Array.from({ length: 20 }, (_, i) => 20.1 - i);
  const copy = [...samples];
  assert.deepEqual(summarizeLatencies(samples), { sampleCount: 20, p50Ms: 11, p95Ms: 20, maxMs: 21 });
  assert.deepEqual(samples, copy);
  assert.deepEqual(summarizeLatencies([]), { sampleCount: 0, p50Ms: null, p95Ms: null, maxMs: null });
  assert.equal(gates({ latencies: [] }).latency.pass, false);
  assert.equal(gates({ maxP95Ms: 999 }).overallPass, false);
  const latencies = [...Array(19).fill(1), 1501];
  assert.equal(gates({ latencies }).overallPass, true);
  assert.equal(gates({ latencies, fast: true }).latency.maxPass, false);
  assert.equal(gates({ latencies, maxAckMs: 1500 }).overallPass, false);
});

function runWithAlarmSkips(baseline, final) {
  const run = new LoadRun(parseB(['--rounds', '1'], secrets));
  run.http = run.invalidToken = async () => {};
  run.round = async () => {
    run.roomRequests = 3;
    run.frames = 21;
    run.latency.push(1);
  };
  run.snapshot = async () => {
    const n = run.latency.length;
    const alarmSkips = n ? final : baseline;
    const telemetry = { wsMessagesIn: run.frames, wsAccepted: n, alarmInvocations: n,
      sqliteWrites: n, alarmWrites: n };
    if (alarmSkips !== undefined) telemetry.alarmSkips = alarmSkips;
    return { state: 'IDLE', telemetry };
  };
  return run.run();
}

const baseDoRequests = 3 + Math.ceil(21 / 20) + 1;

test('LoadRun preserves DO estimates for omitted or zero alarmSkips', async () => {
  for (const value of [undefined, 0]) {
    const report = await runWithAlarmSkips(value, value);
    assert.equal(report.telemetry.alarmSkips, 0);
    assert.equal(report.quotaEstimate.doBillableRequests, baseDoRequests);
  }
});

test('LoadRun counts skipped alarms as DO requests without requiring SQLite checkpoints', async () => {
  const report = await runWithAlarmSkips(2, 9);
  assert.equal(report.pass, true);
  assert.equal(report.telemetry.alarmSkips, 7);
  assert.equal(report.telemetry.sqliteWrites, 1);
  assert.equal(report.quotaEstimate.rowsWritten, 2);
  assert.equal(report.quotaEstimate.doBillableRequests, baseDoRequests + 7);
  assert.equal(report.gates.cloudflareFreeQuota.doBillableRequests, baseDoRequests + 7);
});

test('LoadRun fails the DO quota gate when skipped alarms bring requests to 5000', async () => {
  const report = await runWithAlarmSkips(0, 5000 - baseDoRequests);
  const quota = report.gates.cloudflareFreeQuota;
  assert.equal(report.gates.latency.pass, true);
  assert.equal(quota.doBillableRequests, 5000);
  assert.equal(quota.doUnderFivePercent, false);
  assert.equal(quota.pass, false);
  assert.equal(report.pass, false);
});

test('LoadRun rejects negative alarmSkips deltas', async () => {
  await assert.rejects(runWithAlarmSkips(9, 2), /invalid alarmSkips telemetry/);
});

test('LoadRun keeps the legacy report and fails on latency alone', async () => {
  const run = new LoadRun(parseB(['--rounds', '1', '--max-ack-ms', '9'], secrets));
  run.http = run.invalidToken = async () => {};
  run.round = async () => { run.latency.push(9.5); };
  run.snapshot = async () => {
    const n = run.latency.length;
    return { state: 'IDLE', telemetry: { wsMessagesIn: 0, wsAccepted: 0, alarmInvocations: n,
      sqliteWrites: n, alarmWrites: n } };
  };
  const report = await run.run();
  assert.equal(report.pass, false);
  assert.equal(report.gates.overallPass, false);
  assert.equal(report.gates.cloudflareFreeQuota.pass, true);
  assert.equal(report.gates.latency.maxPass, false);
  assert.deepEqual(report.batchAckMs, { p50: 10, p95: 10, max: 10 });
  assert.equal(report.quotaEstimate.rowsWritten, 2);
  assert.equal(report.quotaEstimate.activeDurationGBsUpperEstimate, report.seconds * 0.125);
  assert.equal(report.telemetry.alarmInvocations, 1);
});

test('P0B oracle compares fractions, clamps each batch and ranks first checkpoint reached', () => {
  const player = (teamId, first, second, third) => ({ teamId, taps: [0, first, second, third, 0, 0, 0] });
  const players = TEAM_IDS.map(id => player(id, 50, 50, 20));
  players[0] = player('red', 250, 20, 0);
  players.push(player('red', 100, 20, 0));
  players[1] = player('orange', 50, 50, 21);
  const race = expected(players, 'race');
  assert.equal(race.teams.red.totalTaps, 240);
  assert.deepEqual(race.ranking.map(t => t.rank), [1, 2, 2, 2, 2, 2]);
  assert.equal(race.ranking[0].teamId, 'orange');
  const charge = expected(players, 'charge');
  assert.equal(charge.teams.red.reachedSeq, 2);
  assert.equal(charge.teams.orange.reachedSeq, 3);
  assert.equal(charge.ranking[0].teamId, 'red');
  const coop = Array.from({ length: 200 }, (_, i) =>
    ({ teamId: TEAM_IDS[i % 6], taps: [0, 100, 100, 100, 100, 100, 0] }));
  assert.equal(expected(coop, 'coop').coopUnlocked, true);
  coop[0].taps[1]--;
  assert.equal(expected(coop, 'coop').coopUnlocked, false);
});

test('P0B reports the path and status for HTML responses', async t => {
  const server = createServer((req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const run = new LoadRun({ origin: 'http://127.0.0.1:' + server.address().port, admin: 'local' });
  const message = '/api/admin/snapshot returned non-JSON body (HTTP 200)';
  try {
    await run.snapshot();
    assert.fail('HTML accepted as a snapshot');
  } catch (error) {
    if (error.cause?.code !== 'EACCES' || error.cause.address !== '127.0.0.1') {
      assert.equal(error.message, message);
      return;
    }
    t.diagnostic('Loopback denied (EACCES). Testing the same HTML response with in-process fetch.');
    t.mock.method(globalThis, 'fetch', async () => new Response('<html>', { headers: { 'Content-Type': 'text/html' } }));
    await assert.rejects(run.snapshot(), { message });
  }
});

test('P0B stores state broadcasts separately from replies', async t => {
  t.mock.method(Math, 'random', () => 0);
  const run = new LoadRun({});
  run.roundId = expectedResult.roundId;
  run.socket = () => {
    const ws = new EventEmitter();
    ws.readyState = WebSocket.OPEN;
    const receive = msg => ws.emit('message', Buffer.from(JSON.stringify(msg)));
    queueMicrotask(() => receive({ type: 'hello', state: 'LOBBY', roundId: run.roundId, confirmedTaps: 0 }));
    ws.send = () => {
      for (const phase of phases) receive(payload(phase));
      receive({ type: 'ack', ok: true });
    };
    return ws;
  };
  const players = TEAM_IDS.map(teamId => ({ teamId, token: teamId }));
  run.snapshot = async () => ({ telemetry: { connectedSockets: players.length },
    teams: Object.fromEntries(TEAM_IDS.map(id => [id, { activeCount: 1 }])) });
  await run.join(players);
  const playerStatePayloads = players.map(p => p.peer.statePayloads);
  for (const messages of playerStatePayloads) assert.deepEqual([...messages.keys()], phases);
  assertPostSealedSnapshots({ ...snapshots(), playerStatePayloads });
});
