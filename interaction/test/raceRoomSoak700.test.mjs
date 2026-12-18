import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { TEAM_IDS } from '../cloud/src/hmac.js';
import { RaceCore } from '../cloud/src/raceCore.js';
import { RaceRoom } from '../cloud/src/raceRoom.js';

const rejections = [];
const record = reason => rejections.push(reason);
process.on('unhandledRejection', record);
after(async () => {
  await new Promise(resolve => setImmediate(resolve));
  process.off('unhandledRejection', record);
  assert.deepEqual(rejections, []);
});

const counts = { red: 117, orange: 117, yellow: 117, green: 117, blue: 116, purple: 116 };
const timing = { countdownMs: 5000, durationMs: 30000, batchIntervalMs: 5000, graceMs: 3000, batchCount: 6 };
const ended = { code: 1000, reason: 'ROUND_ENDED' };

class Socket {
  readyState = 1;
  messages = [];
  serializeAttachment(value) { this.identity = structuredClone(value); }
  deserializeAttachment() { return structuredClone(this.identity); }
  send(text) {
    if (this.readyState !== 1) throw new Error('closed');
    this.messages.push(JSON.parse(text));
  }
  close(code, reason) {
    this.closed ??= { code, reason };
    this.readyState = 3;
  }
}

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  const sockets = [];
  const ticks = [];
  const seals = [];
  let now = 0, op = 0, roomRequests = 0, sqliteWrites = 0, alarmWrites = 0, messages = 0;
  const storage = {
    sql: {
      exec(sql, ...args) {
        const stmt = db.prepare(sql);
        if (/^SELECT/i.test(sql)) return { toArray: () => stmt.all(...args) };
        const { changes } = stmt.run(...args);
        // sqlite3_changes retains the previous DML count across DDL on cold load.
        const rowsWritten = /^CREATE/i.test(sql) ? 0 : changes;
        sqliteWrites += rowsWritten;
        return { rowsWritten };
      },
    },
    transactionSync(fn) {
      db.exec('BEGIN');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async setAlarm(time) { alarmWrites++; this.scheduled = time; },
    async deleteAlarm() { alarmWrites++; this.scheduled = null; },
  };
  const ctx = {
    storage,
    acceptWebSocket(ws, tags = []) {
      ws.tags = tags;
      sockets.push(ws);
    },
    getWebSockets(tag) {
      return sockets.filter(ws => ws.readyState === 1 && (!tag || ws.tags.includes(tag)));
    },
  };
  t.mock.method(Date, 'now', () => now);
  const { Response, WebSocketPair } = globalThis;
  globalThis.WebSocketPair = class {
    constructor() { return { 0: {}, 1: new Socket() }; }
  };
  globalThis.Response = class extends Response {
    constructor(body, init) {
      if (init?.status === 101) return init;
      super(body, init);
    }
  };
  t.after(() => {
    globalThis.Response = Response;
    if (WebSocketPair) globalThis.WebSocketPair = WebSocketPair;
    else delete globalThis.WebSocketPair;
    db.close();
  });

  let room = new RaceRoom(ctx, {});
  async function request(path, init, status = 200) {
    roomRequests++;
    const res = await room.fetch(new Request('https://room/' + path, init));
    assert.equal(res.status, status, path);
    if (status !== 101) return res.json();
  }
  return {
    storage, ticks, seals,
    get core() { return room.core; },
    cold() { room = new RaceRoom(ctx, {}); },
    saved() {
      return RaceCore.fromCheckpointJson(db.prepare("SELECT v FROM kv_checkpoint WHERE k='state'").get().v);
    },
    snapshot(admin = true) { return request(admin ? 'admin/snapshot' : 'public/state'); },
    post(name, body = {}, status = 200) {
      return request('admin/' + name, {
        method: 'POST', body: JSON.stringify({ opId: 'op-' + ++op, ...body }),
      }, status);
    },
    async connect({ teamId, seatNonce }) {
      const before = sockets.length;
      await request('ws/player', { headers: {
        Upgrade: 'websocket', 'X-Seat': JSON.stringify({ teamId, seatNonce, ver: 1 }),
      } }, 101);
      assert.equal(sockets.length, before + 1);
      return sockets.at(-1);
    },
    async join(player, epoch = 1) {
      player.ws = await this.connect(player);
      const [hello] = player.ws.messages;
      assert.equal(hello.type, 'hello');
      assert.equal(hello.ok, true);
      assert.equal(hello.roundId, this.roundId);
      assert.equal(hello.state, 'LOBBY');
      assert.equal(hello.connEpoch, epoch);
      assert.deepEqual(hello.ackedSeqs, []);
    },
    async send({ ws }, frame) {
      // Like workerd, only dispatch incoming messages on an open transport.
      if (ws.readyState !== 1) throw new Error('socket closed');
      const before = sqliteWrites;
      const length = ws.messages.length;
      messages++;
      await room.webSocketMessage(ws, typeof frame === 'string' ? frame : JSON.stringify(frame));
      assert.equal(sqliteWrites, before, 'WS ingestion must stay in RAM');
      return ws.messages[length];
    },
    async tick(state) {
      now += 1000;
      assert.equal(storage.scheduled, now);
      storage.scheduled = null;
      const start = performance.now();
      await room.alarm();
      const elapsed = performance.now() - start;
      ticks.push(elapsed);
      if (state === 'SEALED' || state === 'ABORTED') seals.push(elapsed);
      assert.ok(elapsed < 1000, state + ' alarm took ' + elapsed + 'ms');
      assert.equal(room.core.state, state);
    },
    async budget(limits = {}) {
      const { maxRowsWritten = 500, maxBillableRequests = 5000 } = limits;
      const { telemetry } = await this.snapshot();
      assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type = 'index'").get().n, 0);
      assert.equal(telemetry.sqliteWrites, sqliteWrites);
      assert.equal(telemetry.alarmWrites, alarmWrites);
      const alarmSkips = telemetry.alarmSkips ?? 0;
      const totalAlarms = telemetry.alarmInvocations + alarmSkips;
      assert.equal(totalAlarms, ticks.length);
      assert.ok(telemetry.sqliteWrites >= telemetry.alarmInvocations);
      assert.equal(telemetry.wsMessagesIn, messages);
      const rowsWritten = sqliteWrites + alarmWrites;
      const doBillableRequests = roomRequests + Math.ceil(messages / 20) + totalAlarms;
      assert.ok(rowsWritten <= maxRowsWritten);
      assert.ok(doBillableRequests < maxBillableRequests);
      return { sqliteWrites, alarmWrites, alarmInvocations: telemetry.alarmInvocations, alarmSkips,
        rowsWritten, doBillableRequests };
    },
  };
}

async function start(f, roundId, mode = 'race', { takeovers = false, walkIns = false } = {}) {
  f.roundId = roundId;
  f.mode = mode;
  const lobby = await f.post('round', { roundId, mode, ...timing });
  assert.equal(lobby.state, 'LOBBY');
  f.players = Array.from({ length: 700 }, (_, i) => ({
    i, teamId: TEAM_IDS[i % 6], seatNonce: 'player_' + i, batches: new Map(),
  }));
  for (const p of f.players) {
    await f.join(p);
    if (takeovers && p.i % 137 === 0) {
      const old = p.ws;
      await f.join(p, 2);
      assert.deepEqual(old.closed, { code: 4009, reason: 'SESSION_TAKEN_OVER' });
    }
  }
  const snapshot = await f.snapshot();
  assert.equal(snapshot.telemetry.connectedSockets, 700);
  for (const id of TEAM_IDS) assert.equal(snapshot.teams[id].activeCount, counts[id]);
  await f.tick('LOBBY');
  f.teamCounts = counts;
  if (walkIns) {
    await f.tick('LOBBY');
    const skips = snapshot.telemetry.alarmSkips;
    if (skips !== undefined) {
      assert.equal(f.storage.scheduled, null);
      assert.equal(f.core.telemetry.alarmSkips, skips + 1);
    } else {
      assert.equal(f.storage.scheduled, Date.now() + 1000);
    }
    for (let k = 0; k < 12; k++) {
      const player = { i: f.players.length, teamId: TEAM_IDS[k % 6],
        seatNonce: 'walkin_' + roundId + '_' + k, batches: new Map() };
      await f.join(player);
      f.players.push(player);
      assert.equal(f.storage.scheduled, Date.now() + 1000);
    }
    f.teamCounts = Object.fromEntries(TEAM_IDS.map(id =>
      [id, f.players.filter(p => p.teamId === id).length]));
    const expanded = await f.snapshot();
    assert.equal(expanded.telemetry.connectedSockets, 712);
    for (const id of TEAM_IDS) {
      assert.equal(f.teamCounts[id], counts[id] + 2);
      assert.equal(expanded.teams[id].activeCount, f.teamCounts[id]);
    }
  }
  const countdown = await f.post('countdown');
  assert.equal(countdown.state, 'COUNTDOWN');
  f.sealAt = Date.now() + 38000;
  assert.equal(countdown.sealAt, f.sealAt);
  assert.equal(f.core.lockedSeats.size, f.players.length);
  assert.ok(Object.isFrozen(f.core.lockedCounts));
  assert.deepEqual(f.core.lockedCounts, f.teamCounts);
  for (const p of f.players) assert.equal(p.ws.messages.at(-1).state, 'COUNTDOWN');
  if (walkIns) {
    for (const teamId of TEAM_IDS) {
      const ws = await f.connect({ teamId, seatNonce: 'late_' + roundId + '_' + teamId });
      assert.deepEqual(ws.closed, { code: 4004, reason: 'LATE_JOIN_SPECTATE' });
      assert.equal(f.core.lockedSeats.size, f.players.length);
      assert.deepEqual(f.core.lockedCounts, f.teamCounts);
      assert.equal((await f.snapshot()).telemetry.connectedSockets, f.players.length);
    }
  }
  for (let s = 1; s <= 5; s++) await f.tick(s === 5 ? 'RUNNING' : 'COUNTDOWN');
}

async function play(f, wave, terminal = 'SEALED', afterCheckpoint) {
  for (let s = 1; s <= 33; s++) {
    await f.tick(s < 30 ? 'RUNNING' : s < 33 ? 'SETTLING' : terminal);
    if (s === 6) await afterCheckpoint?.();
    if (s % 5 === 0) await wave(s / 5);
  }
  assert.equal(Date.now(), f.sealAt);
  assert.equal(f.storage.scheduled, null);
  assert.deepEqual(f.core.lockedCounts, f.teamCounts);
}

async function submit(f, p, seq, delta, missedBatches = []) {
  const frame = { type: 'batch', roundId: f.roundId, seq, delta, missedBatches };
  const ack = await f.send(p, frame);
  const entries = [...missedBatches, { seq, delta }];
  for (const b of entries) p.batches.set(b.seq, Math.min(100, b.delta));
  assert.deepEqual(ack, {
    type: 'ack', roundId: f.roundId, serverNow: Date.now(), seq, ok: true,
    confirmedTaps: [...p.batches.values()].reduce((a, b) => a + b, 0),
    ackedSeqs: [...p.batches.keys()].sort((a, b) => a - b),
    clamped: entries.some(b => b.delta > 100),
  });
}

// Build cumulative scores from the submitted inputs alone. At this scale
// distinct rational averages are separated by much more than Number precision.
function oracle({ players, teamCounts, roundId, mode, sealAt }) {
  const teams = {};
  let coopTotal = 0;
  for (const id of TEAM_IDS) {
    const denom = teamCounts[id];
    const checkpointTotals = Array(7).fill(0);
    for (const p of players.filter(p => p.teamId === id)) {
      for (const [seq, taps] of p.batches) {
        for (let n = seq; n <= 6; n++) checkpointTotals[n] += taps;
      }
    }
    const totalTaps = checkpointTotals[6];
    coopTotal += totalTaps;
    const hit = checkpointTotals.findIndex(total => total >= 120 * denom);
    teams[id] = { activeCount: denom, denom, checkpointTotals, totalTaps,
      reachedSeq: hit < 0 ? null : hit, avgDisplay: (totalTaps / denom).toFixed(2) };
  }
  // Finishers score above any non-finisher and tie on the same checkpoint.
  function score(id) {
    const team = teams[id];
    if (mode === 'charge' && team.reachedSeq) return 1000 - team.reachedSeq;
    return team.totalTaps / team.denom;
  }
  const ranking = mode === 'coop' ? [] : TEAM_IDS.map(teamId => ({
    teamId, rank: 1 + TEAM_IDS.filter(id => score(id) > score(teamId)).length,
  })).sort((a, b) => a.rank - b.rank);
  return { roundId, mode, sealAt, version: roundId + '@' + sealAt, teams, ranking,
    coopTotal, coopTarget: 100000, coopUnlocked: coopTotal >= 100000 };
}

async function publish(f, online = f.players) {
  const expected = oracle(f);
  const admin = await f.snapshot();
  assert.equal(admin.state, 'SEALED');
  assert.equal(admin.abortReason, null);
  assert.equal(admin.telemetry.connectedSockets, online.length);
  assert.deepEqual(admin.sealedResult, expected);
  assert.deepEqual(f.saved().sealedResult, expected);
  const hidden = await f.snapshot(false);
  assert.equal(hidden.state, 'SEALED');
  assert.equal(hidden.sealedResult, null);
  for (const key of ['teams', 'coopTotal', 'coopUnlocked']) {
    assert.deepEqual(admin[key], expected[key]);
    assert.deepEqual(hidden[key], expected[key]);
  }
  for (const { ws } of online) {
    assert.equal(ws.readyState, 1);
    assert.equal(ws.messages.at(-1).sealedResult, null);
  }
  assert.equal((await f.post('publish')).state, 'PUBLISHED');
  const visible = await f.snapshot(false);
  assert.equal(visible.state, 'PUBLISHED');
  assert.deepEqual(visible.sealedResult, expected);
  for (const { ws } of online) {
    assert.deepEqual(ws.messages.filter(m => m.type === 'state').map(m => m.state),
      ['COUNTDOWN', 'RUNNING', 'SETTLING', 'SEALED', 'PUBLISHED']);
    assert.deepEqual(ws.closed, ended);
  }
}

async function playAndPublish(f) {
  const delta = (i, seq) => (i + seq) % 71 === 0 ? 150 : 62 - 10 * (i % 6) + (i + seq) % 4;
  await play(f, async seq => {
    for (const p of f.players) {
      const { i } = p;
      const delayed = i % 13 === 0;
      if (delayed && seq === 2) continue;
      const missed = { seq: 2, delta: delta(i, 2) };
      const catchUp = delayed && seq === 3;
      const piggyback = catchUp && i % 2 === 0;
      await submit(f, p, seq, delta(i, seq), piggyback ? [missed] : []);
      if (catchUp && !piggyback) await submit(f, p, 2, missed.delta);
      if (i % 41 === 0) await submit(f, p, seq, delta(i, seq));
    }
  });
  for (const p of f.players) assert.equal(p.batches.size, 6);
  await publish(f);
}

const ms = value => Number(value.toFixed(3));
function alarmMetrics(f) {
  const sorted = [...f.ticks].sort((a, b) => a - b);
  return {
    maxAlarmTickMs: ms(sorted.at(-1)),
    medianAlarmTickMs: ms(sorted[Math.floor(sorted.length / 2)]),
    sealTickMs: f.seals.map(ms),
  };
}

test('700 seats across race, charge and coop stay within the Free Tier budget', async t => {
  const begin = performance.now();
  const f = fixture(t);
  for (const mode of ['race', 'charge', 'coop']) {
    await start(f, 'soak-' + mode, mode, { takeovers: true });
    await playAndPublish(f);
  }
  const budget = await f.budget();
  t.diagnostic(JSON.stringify({ ...budget, ...alarmMetrics(f), totalSoakMs: ms(performance.now() - begin) }));
});

function checkAbort(value) {
  assert.equal(value.state, 'ABORTED');
  assert.equal(value.sealedResult, null);
  assert.equal(value.abortReason, 'RECOVERY_SCORE_SWING_UNSAFE');
}

test('cold reload aborts a 24-seat blue swing but seals with one isolated purple loss', async t => {
  const f = fixture(t);
  for (const unsafe of [true, false]) {
    await start(f, unsafe ? 'unsafe' : 'safe');
    const offline = f.players.filter(p => unsafe ? p.teamId === 'blue' : p.teamId === 'purple')
      .slice(0, unsafe ? 24 : 1);
    const online = f.players.filter(p => !offline.includes(p));
    assert.equal(online.length, unsafe ? 676 : 699);
    const swing = totals => {
      assert.ok(totals.red > totals.blue && totals.red - totals.blue < 2400);
      assert.ok(totals.red / 117 > totals.blue / 116);
      assert.ok(totals.red / 117 < (totals.blue + 2400) / 116);
    };
    await play(f, async seq => {
      for (const p of online) {
        const taps = unsafe ? [50, 36, 28, 20, seq === 1 ? 55 : 62, 10] : [60, 50, 40, 30, 20, 10];
        await submit(f, p, seq, taps[p.i % 6]);
      }
    }, unsafe ? 'ABORTED' : 'SEALED', async () => {
      const saved = f.saved();
      for (const p of online) assert.ok(saved.seats.get(p.seatNonce).acceptedBatches.has(1));
      if (unsafe) swing(saved.teamTotal);
      else assert.ok(saved.teamTotal.blue - saved.teamTotal.purple > 100);
      for (const p of offline) {
        await submit(f, p, 1, 100);
        p.ws.close(1006, 'offline');
        p.batches.clear(); // lost before checkpoint, never replayed
      }
      if (unsafe) assert.ok(f.core.teamTotal.blue > f.core.teamTotal.red);
      f.cold();
      await f.snapshot();
      assert.equal(f.core.recoveryThrough, 1);
      assert.deepEqual(f.core.teamTotal, saved.teamTotal);
      for (const p of offline) assert.equal(f.core.seats.get(p.seatNonce).acceptedBatches.size, 0);
    });
    if (unsafe) {
      swing(f.saved().teamTotal);
      checkAbort(f.saved());
      checkAbort(await f.snapshot());
      checkAbort(await f.snapshot(false));
      for (const { ws } of online) {
        assert.equal(ws.messages.at(-1).type, 'state');
        checkAbort(ws.messages.at(-1));
        assert.deepEqual(ws.closed, ended);
      }
      assert.equal((await f.post('publish', {}, 409)).ok, false);
      await f.post('reset');
    } else {
      assert.ok(f.core.teamTotal.blue - f.core.teamTotal.purple > 100);
      await publish(f, online);
    }
  }
});

test('ten abusive sockets are isolated while 690 honest players finish', async t => {
  const f = fixture(t);
  await start(f, 'attacks');
  const honest = f.players.slice(10);
  await play(f, async seq => {
    if (seq === 1) {
      for (const p of f.players.slice(0, 10)) {
        const flood = p.i < 5;
        if (flood) {
          for (let n = 0; n < 12; n++) assert.equal((await f.send(p, { type: 'ping' })).type, 'pong');
          for (let n = 0; n < 2; n++) {
            const ack = await f.send(p, { type: 'ping' });
            assert.equal(ack.type, 'ack');
            assert.equal(ack.ok, false);
            assert.equal(ack.code, 'RATE_LIMITED');
          }
          assert.equal(await f.send(p, { type: 'ping' }), undefined);
        } else {
          const victim = honest[p.i];
          const spoof = await f.send(p, { type: 'batch', roundId: f.roundId, seq, delta: 0,
            seatNonce: victim.seatNonce, connEpoch: 999 });
          assert.equal(spoof.ok, true);
          assert.deepEqual(spoof.ackedSeqs, [1]);
          assert.equal(f.core.seats.get(p.seatNonce).acceptedBatches.get(1), 0);
          assert.equal(f.core.seats.get(victim.seatNonce).acceptedBatches.size, 0);
          const oversized = JSON.stringify({ type: 'ping', padding: 'x'.repeat(8193) });
          for (const frame of ['{', oversized, { type: 'unknown' }, 'null', 'bad']) {
            const ack = await f.send(p, frame);
            assert.equal(ack.type, 'ack');
            assert.equal(ack.ok, false);
            assert.equal(ack.code, 'INVALID_MESSAGE');
          }
        }
        assert.deepEqual(p.ws.closed, { code: 1008, reason: flood ? 'RATE_LIMITED' : 'TOO_MANY_INVALID_FRAMES' });
      }
    }
    for (const p of f.players.slice(0, 10)) {
      await assert.rejects(f.send(p, { type: 'batch', roundId: f.roundId, seq, delta: 100 }), /socket closed/);
      assert.equal(f.core.seats.get(p.seatNonce).confirmedTaps, 0);
    }
    for (const p of honest) await submit(f, p, seq, 30 + p.i % 17);
  });
  await publish(f, honest);
  t.diagnostic(JSON.stringify(await f.budget()));
});

test('six-round marathon wakes idle lobbies and rejects late walk-ins within daily quotas', async t => {
  const begin = performance.now();
  const f = fixture(t);
  const modes = ['race', 'charge', 'coop', 'race', 'charge', 'coop'];
  const rounds = modes.length;
  for (const [index, mode] of modes.entries()) {
    await start(f, 'r' + (index + 1), mode, { walkIns: true });
    await playAndPublish(f);
  }
  const budget = await f.budget({ maxRowsWritten: 1000, maxBillableRequests: 10000 });
  const dailyRowWritePct = Number((budget.rowsWritten / 100000 * 100).toFixed(3));
  const dailyDoRequestPct = Number((budget.doBillableRequests / 100000 * 100).toFixed(3));
  const projectedDailyHeadroomRounds = Math.floor(100000 /
    Math.max(budget.rowsWritten / rounds, budget.doBillableRequests / rounds));
  assert.ok(dailyRowWritePct < 1);
  assert.ok(dailyDoRequestPct < 10);
  assert.ok(projectedDailyHeadroomRounds >= 80);
  t.diagnostic(JSON.stringify({ rounds, ...budget, dailyRowWritePct, dailyDoRequestPct,
    projectedDailyHeadroomRounds, ...alarmMetrics(f), totalMarathonMs: ms(performance.now() - begin) }));
});
