import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { signSeatToken, TEAM_IDS } from '../cloud/src/hmac.js';

const usage = [
  'P0B — single RaceRoom load gate (dedicated Cloudflare Free TEST account only)',
  'node interaction/scripts/p0b-loadtest.mjs [options]',
  '  --url <origin>           http://127.0.0.1:8787 (default) or https://...',
  '  --players <n>            simultaneous players, minimum 6 (default 700)',
  '  --rounds <n>             rounds in the selected mode (default 3)',
  '  --mode race|charge|coop  default race',
  '  --admin-secret <secret>  defaults to ADMIN_BEARER_SECRET',
  '  --hmac-secret <secret>   defaults to PLAYER_HMAC_SECRET',
  '  --zero-team              also attempt a countdown before anyone joins',
  '  --fast                   1.5s countdown / 6s play / 1.5s grace',
  '  --json                   output JSON only',
  '  --out <file>             also save a JSON report (no credentials)',
  '  --help                   print this message',
].join('\n');

function options() {
  const string = { type: 'string' };
  const flag = { type: 'boolean' };
  const { values } = parseArgs({ options: {
    url: string, players: string, rounds: string, mode: string, 'admin-secret': string,
    'hmac-secret': string, fast: flag, 'zero-team': flag, json: flag, out: string, help: flag,
  } });
  if (values.help) return { help: true };
  const origin = new URL(values.url ?? 'http://127.0.0.1:8787');
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
  assert(origin.protocol === 'https:' || (local && origin.protocol === 'http:'), 'Use HTTPS outside loopback');
  assert(!origin.username && !origin.password && origin.pathname === '/' && !origin.search && !origin.hash,
    'Use an origin without path, credentials, query or fragment');
  const players = Number(values.players ?? 700);
  const rounds = Number(values.rounds ?? 3);
  const mode = values.mode ?? 'race';
  assert(Number.isSafeInteger(players) && players >= 6, 'At least six players required');
  assert(Number.isSafeInteger(rounds) && rounds >= 1, 'Invalid round count');
  assert(['race', 'charge', 'coop'].includes(mode), 'Invalid mode');
  const admin = values['admin-secret'] ?? process.env.ADMIN_BEARER_SECRET;
  const hmac = values['hmac-secret'] ?? process.env.PLAYER_HMAC_SECRET;
  assert(admin && hmac, 'Set ADMIN_BEARER_SECRET and PLAYER_HMAC_SECRET (see --help)');
  return { origin: origin.origin, players, rounds, mode, admin, hmac, fast: !!values.fast,
    zeroTeam: values['zero-team'], json: values.json, out: values.out };
}

function timeout(promise, label, ms = 10000) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Timeout waiting for ' + label)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

const nonce = () => randomUUID().replaceAll('-', '');
const waitUntil = time => sleep(Math.max(0, time - Date.now()));
const batchNumbers = [1, 2, 3, 4, 5, 6];

async function makePlayer(index, round, secret) {
  const teamId = TEAM_IDS[index % 6];
  const token = await signSeatToken({ teamId, seatNonce: nonce() }, secret);
  const base = [14, 17, 23, 28, 29, 34][index % 6];
  const taps = [0, ...batchNumbers.map(seq => {
    if (index < 5 && seq === 4) return 250;
    return base + (index * 13 + seq * 7 + round) % 9 - 4;
  })];
  return { index, teamId, token, taps };
}

// Independent oracle, with no imports from the engine or reliance on its ACKs.
function expected(players, mode) {
  const teams = {};
  let coopTotal = 0;
  for (const teamId of TEAM_IDS) {
    const members = players.filter(p => p.teamId === teamId);
    const denom = members.length;
    const checkpointTotals = [0];
    for (const seq of batchNumbers) {
      const sum = members.reduce((n, p) => n + Math.min(p.taps[seq], 100), 0);
      checkpointTotals.push(checkpointTotals.at(-1) + sum);
    }
    const totalTaps = checkpointTotals.at(-1);
    coopTotal += totalTaps;
    const reachedSeq = batchNumbers.find(seq => BigInt(checkpointTotals[seq]) >= 120n * BigInt(denom)) ?? null;
    teams[teamId] = { denom, activeCount: denom, totalTaps, checkpointTotals,
      reachedSeq, avgDisplay: (totalTaps / denom).toFixed(2) };
  }
  // Competition rank = one plus the number of strictly better teams.
  function beats(a, b) {
    if (mode === 'charge' && (a.reachedSeq || b.reachedSeq)) {
      return (a.reachedSeq ?? 7) < (b.reachedSeq ?? 7);
    }
    return BigInt(a.totalTaps) * BigInt(b.denom) > BigInt(b.totalTaps) * BigInt(a.denom);
  }
  const ranking = mode === 'coop' ? [] : TEAM_IDS.map(teamId => ({
    teamId, rank: 1 + TEAM_IDS.filter(id => beats(teams[id], teams[teamId])).length,
  })).sort((a, b) => a.rank - b.rank);
  return { teams, ranking, coopTotal, coopTarget: 100000, coopUnlocked: coopTotal >= 100000 };
}

class PlayerSocket {
  constructor(run, token, states = new Set()) {
    this.run = run;
    this.ws = run.socket(token);
    this.states = states;
    this.closed = new Promise(resolve => this.ws.on('close', (code, reason) => {
      resolve({ code, reason: reason.toString() });
      this.pending?.reject(new Error('Socket closed before reply (' + code + ')'));
    }));
    this.ws.on('error', err => this.pending?.reject(err));
    this.ws.on('message', data => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'state') this.states.add(msg.state);
      else if (msg.type === 'hello' || msg.type === 'ack') this.pending?.resolve(msg);
    });
  }

  async request(frame) {
    // One outstanding request per player. State broadcasts never complete it.
    const reply = new Promise((resolve, reject) => { this.pending = { resolve, reject }; });
    const start = performance.now();
    if (frame) {
      assert.equal(this.ws.readyState, WebSocket.OPEN);
      this.run.frames++;
      this.ws.send(JSON.stringify(frame));
    }
    const result = await timeout(reply, frame?.type ?? 'hello');
    this.pending = null;
    assert.equal(result.type, frame ? 'ack' : 'hello');
    if (frame?.type === 'batch') {
      assert.equal(result.seq, frame.seq);
      this.run.latency.push(performance.now() - start);
    }
    return result;
  }
}

class LoadRun {
  constructor(config) {
    this.config = config;
    this.dynamic = 0;
    this.roomRequests = 0;
    this.frames = 0;
    this.latency = [];
    this.connections = new Set();
    this.results = [];
  }

  async http(path, body, status = 200, authenticated = true) {
    if (path !== '/') {
      this.dynamic++;
      if (authenticated) this.roomRequests++;
    }
    const headers = {};
    if (path.startsWith('/api/admin/') && authenticated) headers.Authorization = 'Bearer ' + this.config.admin;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch(this.config.origin + path, {
      method: body ? 'POST' : 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(15000),
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(response.status, status, path + ' HTTP ' + response.status + ' (expected ' + status + ')');
    if (path === '/') {
      assert.match(response.headers.get('content-type') ?? '', /text\/html/);
      assert.match(await response.text(), /飯糰大暴走/);
      return;
    }
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    return response.json();
  }

  admin(name, fields = {}, status = 200) {
    return this.http('/api/admin/' + name, { opId: randomUUID(), roundId: this.roundId, ...fields }, status);
  }

  snapshot() {
    return this.http('/api/admin/snapshot');
  }

  socket(token, valid = true) {
    this.dynamic++;
    if (valid) this.roomRequests++;
    const url = new URL('/ws/player', this.config.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('token', token);
    // Local workerd can leave TCP half-open after the server Close frame.
    // Bound that drain, and still require the exact peer-supplied code/reason.
    const ws = new WebSocket(url, { handshakeTimeout: 12000, closeTimeout: 400, perMessageDeflate: false });
    this.connections.add(ws);
    ws.on('close', () => this.connections.delete(ws));
    return ws;
  }

  async invalidToken() {
    const ws = this.socket('red.invalid.1.aaaaaaaaaaaaaaaa', false);
    const status = await timeout(new Promise((resolve, reject) => {
      ws.on('unexpected-response', (request, response) => {
        response.resume();
        resolve(response.statusCode);
        ws.terminate();
      });
      ws.on('error', reject);
      ws.on('open', () => { resolve(101); ws.terminate(); });
    }), 'invalid token rejection');
    assert.equal(status, 401);
  }

  async revocation() {
    const seatNonce = nonce();
    const token = await signSeatToken({ teamId: 'red', seatNonce }, this.config.hmac);
    const peer = new PlayerSocket(this, token);
    assert.equal((await peer.request()).ok, true);
    const op = { opId: randomUUID(), seatNonce, minVer: 2 };
    const receipt = await this.admin('revoke', op);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.minVer, 2);
    assert.deepEqual(await timeout(peer.closed, 'revocation close', 4000), { code: 4003, reason: 'TOKEN_REVOKED' });
    assert.deepEqual(await this.admin('revoke', op), receipt);
    const denied = new PlayerSocket(this, token);
    assert.equal((await timeout(denied.closed, 'revoked token refused')).code, 4003);
  }

  async join(players) {
    // A paced ramp avoids turning the lobby into a single handshake spike.
    for (let i = 0; i < players.length; i += 40) {
      const wave = players.slice(i, i + 40);
      await Promise.all(wave.map(async player => {
        const peer = player.peer = new PlayerSocket(this, player.token);
        const hello = await peer.request();
        assert.equal(hello.state, 'LOBBY');
        assert.equal(hello.roundId, this.roundId);
        assert.equal(hello.confirmedTaps, 0);
        player.epoch = hello.connEpoch;
      }));
      await sleep(65);
    }
    await Promise.all(players.map(async player => {
      await sleep(Math.random() * 1100);
      assert.equal((await player.peer.request({ type: 'heartbeat' })).ok, true);
    }));
    const lobby = await this.snapshot();
    assert.equal(lobby.telemetry.connectedSockets, players.length, 'player sockets must overlap');
    for (const team of TEAM_IDS) {
      assert.equal(lobby.teams[team].activeCount, players.filter(p => p.teamId === team).length);
    }
  }

  async play(player, clock, start) {
    const { index, taps } = player;
    const sent = new Set();
    let confirmed = 0;
    const sendBatch = (seq, delta, missedBatches) => player.peer.request({
      type: 'batch', roundId: this.roundId, seq, delta, missedBatches,
    });
    const accept = async (seq, missed = []) => {
      const ack = await sendBatch(seq, taps[seq], missed);
      assert.equal(ack.ok, true, 'batch ' + seq + ': ' + ack.code);
      for (const n of [...missed.map(m => m.seq), seq]) {
        sent.add(n);
        confirmed += Math.min(100, taps[n]);
      }
      assert.equal(ack.confirmedTaps, confirmed);
      assert.deepEqual(ack.ackedSeqs, [...sent].sort((a, b) => a - b));
      assert.equal(ack.clamped, taps[seq] > 100);
    };
    const outOfOrder = index >= 20 && index < 25;
    for (const seq of batchNumbers) {
      if ((seq === 3 && index < 20) || (seq === 1 && outOfOrder)) continue;
      const jitter = this.config.fast ? 500 : seq === 6 ? 2000 : 2500;
      await waitUntil(start + seq * clock.batchIntervalMs + Math.random() * jitter);
      if (this.cancelled) return;
      await accept(seq, seq === 4 && index < 20 ? [{ seq: 3, delta: taps[3] }] : []);
      if (seq === 2 && outOfOrder) await accept(1);
      if (seq === 2 && index < 10) {
        const previous = player.peer;
        const next = player.peer = new PlayerSocket(this, player.token, previous.states);
        const hello = await next.request();
        assert.equal(hello.state, 'RUNNING');
        assert.equal(hello.connEpoch, player.epoch + 1);
        assert.equal(hello.confirmedTaps, confirmed);
        assert.deepEqual(hello.ackedSeqs, [1, 2]);
        assert.deepEqual(await timeout(previous.closed, 'takeover close', 4000),
          { code: 4009, reason: 'SESSION_TAKEN_OVER' });
      }
      if (seq === 4 && index < 5) {
        const retry = await sendBatch(seq, taps[seq]);
        assert.equal(retry.ok, true);
        assert.equal(retry.confirmedTaps, confirmed);
        const conflict = await sendBatch(seq, 1);
        assert.equal(conflict.code, 'CONFLICT_BATCH');
        assert.equal(conflict.confirmedTaps, confirmed);
      }
    }
    assert.equal(sent.size, 6);
  }

  async round(number) {
    const config = this.config;
    const roundId = this.roundId = randomUUID();
    const settings = config.fast
      ? { countdownMs: 1500, durationMs: 6000, batchIntervalMs: 1000, graceMs: 1500 }
      : { countdownMs: 5000, durationMs: 30000, batchIntervalMs: 5000, graceMs: 3000 };
    const players = await Promise.all(Array.from({ length: config.players },
      (_, i) => makePlayer(i, number, config.hmac)));
    const oracle = expected(players, config.mode);
    const before = (await this.snapshot()).telemetry;
    const created = await this.admin('round', { mode: config.mode, ...settings });
    assert.equal(created.state, 'LOBBY');
    let published = false;
    try {
      await this.revocation();
      if (config.zeroTeam) {
        const blocked = await this.admin('countdown', {}, 409);
        assert.equal(blocked.code, 'ZERO_TEAM_BLOCKED');
        assert.deepEqual(blocked.emptyTeams, TEAM_IDS);
      }
      await this.join(players);
      const issued = Date.now();
      const clock = await this.admin('countdown');
      const offset = clock.serverNow - Math.floor((issued + Date.now()) / 2);
      assert.equal(clock.state, 'COUNTDOWN');
      assert.equal(clock.sealAt - clock.startAt, settings.durationMs + settings.graceMs);
      await Promise.all(players.map(p => this.play(p, clock, clock.startAt - offset)));
      await waitUntil(clock.sealAt - offset + 150);
      await Promise.all(players.slice(0, 5).map(async player => {
        const late = await player.peer.request({ type: 'batch', roundId, seq: 6, delta: 1 });
        assert.equal(late.code, 'CUTOFF_PASSED');
      }));

      const snapshot = await this.snapshot();
      assert.equal(snapshot.state, 'SEALED');
      assert.equal(snapshot.roundId, roundId);
      assert.equal(snapshot.mode, config.mode);
      assert.deepEqual(snapshot.teams, oracle.teams);
      assert.deepEqual(snapshot.sealedResult, {
        roundId, mode: config.mode, sealAt: clock.sealAt, version: roundId + '@' + clock.sealAt, ...oracle,
      });
      const stats = snapshot.telemetry;
      assert.equal(stats.connectedSockets, players.length);
      assert.equal(stats.clampedBatches - before.clampedBatches, 5);
      assert.equal(stats.conflictBatches - before.conflictBatches, 5);
      assert.equal(stats.lateRejects - before.lateRejects, 5);
      assert.equal(stats.revocationCount - before.revocationCount, 1);
      assert.equal(stats.wsAccepted - before.wsAccepted, players.length + Math.min(players.length, 10) + 1);
      const publicState = await this.http('/api/public/state');
      assert.equal('telemetry' in publicState, false);
      assert.doesNotMatch(JSON.stringify(publicState), /seatNonce|revokedMinVer|connEpoch/);
      assert.equal(publicState.sealedResult, null);
      const deadline = Date.now() + 2000;
      while (players.some(p => !p.peer.states.has('SEALED')) && Date.now() < deadline) await sleep(25);
      for (const player of players) {
        for (const phase of ['COUNTDOWN', 'RUNNING', 'SETTLING', 'SEALED']) {
          assert(player.peer.states.has(phase), 'missing ' + phase + ' broadcast for player ' + player.index);
        }
      }
      assert.equal((await this.admin('publish')).state, 'PUBLISHED');
      published = true;
      const publishedPublic = await this.http('/api/public/state');
      assert.deepEqual(publishedPublic.sealedResult, snapshot.sealedResult);
      this.results.push({ roundId, players: players.length, exact: true,
        takeovers: Math.min(players.length, 10), piggybacks: Math.min(players.length, 20),
        reordered: Math.min(5, Math.max(0, players.length - 20)), duplicateRetries: 5,
        conflicts: 5, clamps: 5, lateRejects: 5, ...oracle });
      if (!config.json) console.log('Round %d: PASS, %d sockets, %d taps, exact checkpoints and settlement',
        number, players.length, oracle.coopTotal);
    } finally {
      if (!published) {
        this.cancelled = true;
        // Never abort a different run, even if the endpoint changed under us.
        await this.admin('abort').catch(() => console.error('Check failed test round ' + roundId));
      }
      for (const ws of this.connections) ws.terminate();
    }
  }

  async run() {
    const { mode, rounds, players, fast } = this.config;
    const started = Date.now();
    await this.http('/');
    await this.http('/api/admin/snapshot', null, 401, false);
    await this.invalidToken();
    const baseline = await this.snapshot();
    assert(['IDLE', 'PUBLISHED', 'ABORTED'].includes(baseline.state), 'Test room already has an unfinished round');
    for (let n = 1; n <= rounds; n++) await this.round(n);
    const final = await this.snapshot();
    const delta = key => final.telemetry[key] - baseline.telemetry[key];
    const frames = delta('wsMessagesIn');
    assert.equal(frames, this.frames, 'inbound WS telemetry');
    const alarmInvocations = delta('alarmInvocations');
    const sqliteWrites = delta('sqliteWrites');
    const alarmWrites = delta('alarmWrites');
    assert(alarmInvocations >= rounds && alarmWrites >= rounds, 'missing alarm telemetry');
    assert(sqliteWrites >= alarmInvocations, 'missing SQLite checkpoints');
    const seconds = (Date.now() - started) / 1000;
    const counts = {
      workerRequests: this.dynamic,
      doBillableRequests: this.roomRequests + Math.ceil(frames / 20) + alarmInvocations,
      rowsWritten: sqliteWrites + alarmWrites,
    };
    const underFivePercent = Object.values(counts).every(n => n >= 0 && n < 5000);
    const underDailyCaps = Object.values(counts).every(n => n >= 0 && n <= 100000);
    this.latency.sort((a, b) => a - b);
    const percentile = p => Math.ceil(this.latency[Math.ceil(p * this.latency.length) - 1]);
    return {
      pass: underFivePercent && underDailyCaps, mode, rounds, players, fast, seconds,
      results: this.results, batchAckMs: { p50: percentile(.5), p95: percentile(.95), max: percentile(1) },
      telemetry: { wsAccepted: delta('wsAccepted'), wsMessagesIn: frames, alarmInvocations, sqliteWrites, alarmWrites },
      quotaEstimate: { ...counts, dailyLimitEach: 100000, underFivePercent, underDailyCaps,
        activeDurationGBsUpperEstimate: seconds * 0.125, dashboardVerificationRequired: true },
    };
  }
}

async function main() {
  const config = options();
  if (config.help) return console.log(usage);
  const load = new LoadRun(config);
  let report;
  try {
    report = await load.run();
  } catch (err) {
    report = { pass: false, mode: config.mode, players: config.players, rounds: config.rounds,
      fast: config.fast, results: load.results, error: err.message };
  }
  const output = JSON.stringify(report, null, 2);
  if (config.out) await writeFile(config.out, output + '\n', 'utf8');
  if (config.json) console.log(output);
  else if (report.error) console.error('P0B FAIL:', report.error);
  else {
    const q = report.quotaEstimate;
    const t = report.telemetry;
    console.log('Batch ACK ms', report.batchAckMs);
    console.log('Free estimates: Worker %d, DO %d (%d inbound WS / 20, %d alarms), SQLite %d SQL + %d alarm writes',
      q.workerRequests, q.doBillableRequests, t.wsMessagesIn, t.alarmInvocations, t.sqliteWrites, t.alarmWrites);
    console.log('Below 5%% of 100K each: %s. Within daily caps: %s. Confirm account usage in Cloudflare.',
      q.underFivePercent ? 'PASS' : 'FAIL', q.underDailyCaps ? 'PASS' : 'FAIL');
  }
  if (!report.pass) process.exitCode = 1;
}

main().catch(error => {
  if (process.argv.includes('--json')) console.log(JSON.stringify({ pass: false, error: error.message }));
  else console.error('P0B FAIL:', error.message);
  process.exitCode = 1;
});
