import test from 'node:test';
import assert from 'node:assert/strict';
import { RaceCore } from '../cloud/src/raceCore.js';
import { TEAM_IDS } from '../cloud/src/hmac.js';

const MAX = Number.MAX_SAFE_INTEGER;
const modes = ['race', 'charge', 'coop'];
const success = result => assert.equal(result.ok, true, result.code);
const nonce = i => 'player_' + i;
const min = (a, b) => a < b ? a : b;

function mulberry32(seed) {
  return () => {
    let t = seed = (seed + 0x6d2b79f5) | 0;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

function start(options, ids) {
  const core = new RaceCore();
  success(core.createRound({ roundId: 'round', allowEmptyTeams: true, ...options }));
  ids.forEach((id, i) => success(core.claimSeat(nonce(i), id, 1, 0)));
  success(core.startCountdown(0));
  core.advanceClock(core.startAt);
  return core;
}

function send(core, i, seq, delta, missedBatches = [], connEpoch = 1) {
  return core.submitBatch({ roundId: core.roundId, seatNonce: nonce(i), connEpoch,
    seq, delta, missedBatches }, core.endAt - 1);
}

function reload(core) {
  const json = core.toCheckpointJson();
  const copy = RaceCore.fromCheckpointJson(json);
  assert.equal(copy.toCheckpointJson(), json);
  assert.deepEqual(copy.getAdminSnapshot(0), core.getAdminSnapshot(0));
  assert.deepEqual(copy.getPublicSnapshot(0), core.getPublicSnapshot(0));
  return copy;
}

test('C-01: checkpoint timestamps round-trip without appearing in clocks or snapshots', () => {
  const core = new RaceCore();
  success(core.createRound({ roundId: 'round' }));
  for (const value of [0, 1700000000000, MAX]) {
    core.lastCheckpointAt = value;
    const copy = reload(core);
    assert.equal(copy.lastCheckpointAt, value);
    for (const race of [core, copy]) {
      for (const view of [race.clock(0), race.getPublicSnapshot(0), race.getAdminSnapshot(0)]) {
        assert.equal(Object.hasOwn(view, 'lastCheckpointAt'), false);
      }
    }
  }
});

test('C-01: missing and invalid checkpoint timestamps normalize to null', () => {
  const core = new RaceCore();
  const legacy = JSON.parse(core.toCheckpointJson());
  delete legacy.lastCheckpointAt;
  assert.equal(RaceCore.fromCheckpointJson(JSON.stringify(legacy)).lastCheckpointAt, null);

  // Keep the unsafe integer literal intact until the checkpoint parser reads it.
  const template = JSON.stringify({ ...legacy, lastCheckpointAt: 'VALUE' });
  for (const literal of ['null', '1.5', '"1700000000000"', 'true', '{}', '9007199254740993']) {
    const json = template.replace('"VALUE"', literal);
    assert.equal(RaceCore.fromCheckpointJson(json).lastCheckpointAt, null, literal);
  }
  for (const value of [undefined, NaN, Infinity, 1.5, '123', true, {}, MAX + 2]) {
    core.lastCheckpointAt = value;
    assert.equal(JSON.parse(core.toCheckpointJson()).lastCheckpointAt, null);
  }
});

test('C-01: fresh, reset and newly created rounds have no checkpoint timestamp', () => {
  const core = new RaceCore();
  assert.equal(core.lastCheckpointAt, null);
  success(core.createRound({ roundId: 'first' }));
  success(core.abort());
  core.lastCheckpointAt = 1700000000000;
  success(core.createRound({ roundId: 'second' }));
  assert.equal(core.lastCheckpointAt, null);
  success(core.abort());
  core.lastCheckpointAt = 1700000000001;
  success(core.reset());
  assert.equal(core.lastCheckpointAt, null);
});

test('recovery watermark stays private, survives reload and clears on successful reset', () => {
  const core = new RaceCore();
  assert.equal(core.recoveryWatermark, null);
  success(core.createRound({ roundId: 'first' }));
  const watermark = { roundId: 'first', maxSeenBatch: 3, lastWallMs: 1700000000000 };
  core.recoveryWatermark = { ...watermark };
  const copy = reload(core);
  assert.deepEqual(copy.recoveryWatermark, watermark);
  for (const race of [core, copy]) {
    for (const view of [race.clock(0), race.getPublicSnapshot(0), race.getAdminSnapshot(0)]) {
      assert.equal(Object.hasOwn(view, 'recoveryWatermark'), false);
    }
  }
  const legacy = JSON.parse(core.toCheckpointJson());
  delete legacy.recoveryWatermark;
  assert.equal(RaceCore.fromCheckpointJson(JSON.stringify(legacy)).recoveryWatermark, null);

  assert.equal(core.reset().code, 'INVALID_STATE');
  assert.deepEqual(core.recoveryWatermark, watermark);
  assert.equal(core.createRound({ roundId: 'second' }).code, 'INVALID_STATE');
  assert.deepEqual(core.recoveryWatermark, watermark);
  success(core.abort());
  assert.deepEqual(core.recoveryWatermark, watermark);
  success(core.createRound({ roundId: 'second' }));
  assert.equal(core.recoveryWatermark, null);

  core.recoveryWatermark = { ...watermark, roundId: 'second' };
  success(core.abort());
  assert.ok(core.recoveryWatermark);
  success(core.reset());
  assert.equal(core.recoveryWatermark, null);

  success(core.createRound({ roundId: 'third', allowEmptyTeams: true }));
  core.recoveryWatermark = { ...watermark, roundId: 'third' };
  success(core.startCountdown(0));
  core.advanceClock(core.sealAt);
  success(core.publish());
  assert.ok(core.recoveryWatermark);
  success(core.reset());
  assert.equal(core.recoveryWatermark, null);
});

test('C-16: team settings stay admin-only across round transitions, reload and reset', () => {
  let core = new RaceCore();
  const publicKeys = [
    'roundId', 'mode', 'state', 'countdownStartAt', 'startAt', 'endAt', 'sealAt',
    'batchIntervalMs', 'batchCount', 'chargeTarget', 'coopTarget', 'serverNow',
    'teams', 'coopTotal', 'coopUnlocked', 'abortReason', 'sealedResult',
  ].sort();

  function check(state, allowEmptyTeams, minTeamDenom) {
    const admin = core.getAdminSnapshot(0);
    assert.equal(admin.state, state);
    assert.equal(admin.allowEmptyTeams, allowEmptyTeams);
    assert.equal(admin.minTeamDenom, minTeamDenom);
    const pub = core.getPublicSnapshot(0);
    assert.equal(Object.hasOwn(pub, 'allowEmptyTeams'), false);
    assert.equal(Object.hasOwn(pub, 'minTeamDenom'), false);
    assert.equal(Object.hasOwn(pub, 'telemetry'), false);
    assert.deepEqual(Object.keys(pub).sort(), publicKeys);
  }

  check('IDLE', false, 1);
  success(core.createRound({ roundId: 'round', allowEmptyTeams: true, minTeamDenom: 10 }));
  check('LOBBY', true, 10);
  success(core.startCountdown(0));
  check('COUNTDOWN', true, 10);
  core.advanceClock(core.startAt);
  check('RUNNING', true, 10);
  core.advanceClock(core.sealAt);
  check('SEALED', true, 10);
  success(core.publish());
  check('PUBLISHED', true, 10);
  core = reload(core);
  check('PUBLISHED', true, 10);
  core.reset();
  check('IDLE', false, 1);
});

function frozen(value) {
  if (!value || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value));
  Object.values(value).forEach(frozen);
}

// Count strictly better teams instead of reproducing the production sort and tie loop.
function oracle(config, ledger) {
  const { roundId, mode, batchCount, minTeamDenom, chargeTarget, coopTarget } = config;
  const sealAt = config.countdownMs + config.durationMs + config.graceMs;
  const teams = {};
  const sums = {};
  let total = 0n;
  for (const id of TEAM_IDS) {
    const members = ledger.filter(s => s.id === id);
    const denom = Math.max(minTeamDenom, members.length);
    const checkpoints = Array(batchCount + 1).fill(0n);
    for (const seat of members) {
      for (const [seq, { credit }] of seat.entries) {
        for (let n = seq; n <= batchCount; n++) checkpoints[n] += credit;
      }
    }
    sums[id] = checkpoints.at(-1);
    total += sums[id];
    const first = checkpoints.findIndex(v => v >= BigInt(chargeTarget) * BigInt(denom));
    const totalTaps = Number(sums[id]);
    teams[id] = { activeCount: members.length, denom, totalTaps,
      checkpointTotals: checkpoints.map(Number), reachedSeq: first < 0 ? null : first,
      avgDisplay: (totalTaps / denom).toFixed(2) };
  }
  function beats(a, b) {
    if (mode === 'charge' && (teams[a].reachedSeq || teams[b].reachedSeq)) {
      return (teams[a].reachedSeq ?? Infinity) < (teams[b].reachedSeq ?? Infinity);
    }
    return sums[a] * BigInt(teams[b].denom) > sums[b] * BigInt(teams[a].denom);
  }
  const ranking = mode === 'coop' ? [] : TEAM_IDS.map(teamId => ({
    teamId, rank: 1 + TEAM_IDS.filter(id => beats(id, teamId)).length,
  })).sort((a, b) => a.rank - b.rank);
  return { roundId, mode, sealAt, version: roundId + '@' + sealAt, teams, ranking,
    coopTotal: Number(total), coopTarget, coopUnlocked: total >= BigInt(coopTarget) };
}

for (const [index, mode] of modes.entries()) {
  test(mode + ' - 200 seeded adversarial rounds', () => {
    const random = mulberry32(0xabc123 + index);
    const int = limit => Math.floor(random() * limit);
    const pick = array => array[int(array.length)];
    const amount = () => pick([1 + int(200), MAX, 5e15 + int(9), 1 + int(500)]);
    for (let round = 0; round < 200; round++) {
      const batchCount = 1 + int(12);
      const config = { roundId: mode + round, mode, batchCount, minTeamDenom: 1 + int(5),
        countdownMs: 10, durationMs: 2000, graceMs: 10, batchIntervalMs: 100,
        maxTapsPerBatch: amount(), maxTapsPerRound: amount(),
        chargeTarget: amount(), coopTarget: amount() };
      const ids = TEAM_IDS.flatMap(id => Array(int(5)).fill(id));
      if (!ids.length) ids.push('red');
      const ledger = ids.map(id => ({ id, epoch: 1, ver: 1, sum: 0n, entries: new Map() }));
      let core = start(config, ids);
      const now = core.endAt - 1;
      const restoreAt = int(ids.length);
      for (let step = 0; step < ids.length * 2; step++) {
        const i = step < ids.length ? step : int(ids.length);
        const seat = ledger[i];
        const key = nonce(i);
        const submit = (seq, delta, missed) => send(core, i, seq, delta, missed, seat.epoch);
        const seq = 1 + int(batchCount);
        if (int(3) === 0) {
          if (int(2)) {
            success(core.applyRevocation({ opId: key + '_' + step, seatNonce: key, minVer: ++seat.ver }, now));
            assert.equal(submit(seq, 1).code, 'TOKEN_REVOKED');
            assert.equal(core.claimSeat(key, seat.id, seat.ver - 1, now).code, 'TOKEN_REVOKED');
          }
          assert.equal(core.claimSeat(key, seat.id, seat.ver, now).connEpoch, seat.epoch + 1);
          assert.equal(submit(seq, 1).code, 'STALE_CONN');
          seat.epoch++;
        }
        const rawFor = n => seat.entries.get(n)?.raw ?? amount();
        const raw = rawFor(seq);
        const other = 1 + int(batchCount);
        const missed = int(2) ? [{ seq: other, delta: rawFor(other) }] : [];
        if (other === seq && missed.length) missed[0].delta = raw;
        if (batchCount > 1 && missed.length && int(2)) missed.push({ ...missed[0] });
        const bad = pick([-1, NaN, Infinity, -Infinity, 1.5, '5']);
        assert.equal(submit(seq, bad, missed).code, 'INVALID_DELTA');
        assert.equal(submit(seq, raw, [{ seq: other, delta: bad }]).code, 'INVALID_DELTA');
        assert.equal(submit(seq, raw, [{ seq: 0, delta: 1 }]).code, 'INVALID_SEQ');
        const before = core.seats.get(key);
        assert.equal(before.acceptedBatches.size, seat.entries.size);
        const result = submit(seq, raw, missed);
        success(result);
        for (const { seq: n, delta } of [...missed, { seq, delta: raw }].sort((a, b) => a.seq - b.seq)) {
          if (seat.entries.has(n)) continue;
          const credit = min(min(BigInt(delta), BigInt(config.maxTapsPerBatch)),
            BigInt(config.maxTapsPerRound) - seat.sum);
          seat.sum += credit;
          seat.entries.set(n, { raw: delta, credit });
        }
        assert.equal(BigInt(result.confirmedTaps), seat.sum);
        success(submit(seq, raw));
        success(submit(seq, Number(seat.entries.get(seq).credit)));
        const different = [0, 1, 2].find(v => v !== raw && BigInt(v) !== seat.entries.get(seq).credit);
        const conflict = submit(seq, different, [{ seq: other, delta: rawFor(other) }]);
        assert.equal(conflict.code, 'CONFLICT_BATCH');
        assert.equal(BigInt(conflict.confirmedTaps), seat.sum);
        assert.deepEqual(conflict.ackedSeqs, [...seat.entries.keys()].sort((a, b) => a - b));
        if (step === restoreAt) core = reload(core);
      }
      ledger.forEach((seat, i) => {
        const actual = core.seats.get(nonce(i));
        assert.equal(BigInt(actual.confirmedTaps), seat.sum);
        assert.ok(seat.sum <= BigInt(config.maxTapsPerRound));
        assert.equal(actual.acceptedBatches.size, seat.entries.size);
        for (const [n, { credit }] of seat.entries) {
          assert.ok(credit <= BigInt(config.maxTapsPerBatch));
          assert.equal(BigInt(actual.acceptedBatches.get(n)), credit);
        }
      });
      assert.equal(core.advanceClock(core.sealAt), 'SEALED');
      assert.deepEqual(core.sealedResult, oracle(config, ledger), config.roundId);
      frozen(core.sealedResult);
      success(core.publish());
      assert.equal(core.state, 'PUBLISHED');
      success(core.reset());
      assert.equal(core.state, 'IDLE');
    }
  });
}

function recover(core, safe, through = core.batchCount) {
  core.recoveryThrough = through;
  assert.equal(core.canSafelySettleAfterRecovery(), safe);
  const copy = reload(core);
  assert.equal(copy.canSafelySettleAfterRecovery(), safe);
  assert.equal(copy.advanceClock(copy.sealAt), safe ? 'SEALED' : 'ABORTED');
  assert.equal(copy.abortReason, safe ? null : 'RECOVERY_SCORE_SWING_UNSAFE');
  if (!safe) assert.equal(copy.sealedResult, null);
  return copy.sealedResult;
}

for (const mode of modes) {
  test(mode + ' - adjacent exact multi-seat totals survive reload', () => {
    const target = 5e15;
    const core = start({ mode, chargeTarget: target, coopTarget: MAX, batchCount: 1,
      maxTapsPerBatch: MAX, maxTapsPerRound: MAX }, ['red', 'red', 'blue', 'blue']);
    const offset = mode === 'charge' ? -1 : 0;
    [target, target + offset, target, target + offset + 1].forEach((value, i) =>
      success(send(core, i, 1, value)));
    const result = recover(core, true);
    assert.equal(result.teams.red.totalTaps, result.teams.blue.totalTaps);
    assert.equal(result.teams.red.reachedSeq, offset ? null : 1);
    assert.equal(result.teams.blue.reachedSeq, 1);
    if (mode === 'coop') {
      assert.deepEqual(result.ranking, []);
      assert.equal(result.coopUnlocked, true);
    } else {
      assert.deepEqual(result.ranking.slice(0, 2), [{ teamId: 'blue', rank: 1 }, { teamId: 'red', rank: 2 }]);
    }
  });
}

test('race recovery permits a missing batch on the leader despite rounded display ties', () => {
  const core = start({ batchCount: 2, maxTapsPerBatch: MAX, maxTapsPerRound: MAX },
    ['red', 'red', 'blue', 'blue']);
  for (const i of [0, 1, 2, 3]) {
    success(send(core, i, 1, 5e15 + Number(i === 3)));
    if (i !== 3) success(send(core, i, 2, 0));
  }
  recover(core, true);
});

test('race recovery distinguishes a possible tie from a one-tap lead and exhausted budgets', () => {
  for (const lead of [200, 201]) {
    const core = start({ batchCount: 3 }, ['red', 'blue']);
    success(send(core, 0, 1, 100));
    success(send(core, 0, 2, 100));
    success(send(core, 0, 3, lead - 200));
    success(send(core, 1, 1, 100));
    recover(core, lead === 201, 2);
  }
  const exhausted = start({ batchCount: 2, maxTapsPerRound: 100 }, ['blue']);
  success(send(exhausted, 0, 1, 100));
  recover(exhausted, true);
  recover(start({}, []), true);
});

test('charge recovery bounds earlier budget consumption and non-finisher ties', () => {
  for (const cap of [100, 200]) {
    const core = start({ mode: 'charge', chargeTarget: 100, maxTapsPerRound: cap,
      batchCount: 2 }, ['red', 'blue']);
    success(send(core, 0, 1, 100));
    success(send(core, 1, 2, 100));
    success(send(core, 1, 1, 0));
    recover(core, cap === 200);
  }
  const tied = start({ mode: 'charge', chargeTarget: 500, batchCount: 2 }, ['red', 'blue']);
  success(send(tied, 0, 1, 5));
  success(send(tied, 1, 1, 5));
  success(send(tied, 1, 2, 0));
  recover(tied, false);
});

test('coop recovery and unlock use inclusive target boundaries', () => {
  for (const total of [MAX - 101, MAX - 100, MAX - 1, MAX]) {
    const core = start({ mode: 'coop', coopTarget: MAX, batchCount: 1,
      maxTapsPerBatch: MAX, maxTapsPerRound: MAX }, ['red', 'blue']);
    success(send(core, 0, 1, total));
    assert.equal(core.stats(0).coopUnlocked, total === MAX);
    recover(core, total === MAX);
  }
  for (const target of [200, 201]) {
    const core = start({ mode: 'coop', coopTarget: target, batchCount: 2 }, ['red']);
    success(send(core, 0, 1, 100));
    recover(core, target === 201);
  }
});

test('malformed arguments and timestamps fail before mutation', () => {
  const core = new RaceCore();
  const idle = core.toCheckpointJson();
  for (const bad of [null, [], 1, false, 'x', 1n, () => {}]) {
    assert.equal(core.createRound(bad).code, 'INVALID_ROUND');
    assert.equal(core.submitBatch(bad, 0).code, 'INVALID_BATCH');
    assert.equal(core.applyRevocation(bad, 0).code, 'INVALID_REVOCATION');
  }
  for (const config of [{ countdownMs: MAX }, { durationMs: MAX }, { graceMs: MAX },
    { batchIntervalMs: MAX }, { batchCount: 1025 }, { allowEmptyTeams: 1 },
    { chargeTarget: Infinity }, { coopTarget: NaN }, { durationMs: 1n }]) {
    assert.equal(core.createRound({ roundId: 'x', ...config }).code, 'INVALID_CONFIG');
  }
  assert.equal(core.toCheckpointJson(), idle);
  success(core.createRound({ roundId: 'x', allowEmptyTeams: true }));
  const lobby = core.toCheckpointJson();
  for (const time of [NaN, Infinity, -Infinity, -1, 0.1, MAX + 1, null, 1n, '0']) {
    assert.equal(core.startCountdown(time).code, 'INVALID_CONFIG');
    assert.equal(core.claimSeat(nonce(0), 'red', 1, time).code, 'INVALID_TIME');
    assert.equal(core.heartbeat(nonce(0), 1, time).code, 'INVALID_TIME');
    assert.equal(core.submitBatch({}, time).code, 'INVALID_TIME');
    assert.equal(core.applyRevocation({}, time).code, 'INVALID_TIME');
    assert.equal(core.toCheckpointJson(), lobby);
  }
  success(core.startCountdown(0));
  const countdown = core.toCheckpointJson();
  for (const bad of [NaN, Infinity, -Infinity, '999999', 999999n]) {
    assert.equal(core.advanceClock(bad), 'COUNTDOWN');
    assert.equal(core.toCheckpointJson(), countdown);
  }
  const missing = start({}, ['red']);
  missing.seats.delete(nonce(0));
  assert.equal(send(missing, 0, 1, 1).code, 'LATE_JOIN_SPECTATE');
});

test('both clock limits permit equality and reject one millisecond more', () => {
  for (const batchIntervalMs of [1000, 50000]) {
    const core = new RaceCore();
    success(core.createRound({ roundId: 'x', batchCount: 1, batchIntervalMs, allowEmptyTeams: true }));
    const latest = MAX - core.countdownMs - Math.max(core.durationMs + core.graceMs, batchIntervalMs);
    const before = core.toCheckpointJson();
    assert.equal(core.startCountdown(latest + 1).code, 'INVALID_CONFIG');
    assert.equal(core.toCheckpointJson(), before);
    success(core.startCountdown(latest));
  }
  const core = new RaceCore();
  success(core.createRound({ roundId: 'x', batchCount: 1, batchIntervalMs: 30000, allowEmptyTeams: true }));
  success(core.claimSeat(nonce(0), 'red', 1, MAX - 38000));
  success(core.startCountdown(MAX - 38000));
  const batch = { roundId: 'x', seatNonce: nonce(0), seq: 1, delta: MAX, connEpoch: 1 };
  assert.equal(core.submitBatch(batch, core.endAt - 501).code, 'EARLY_BATCH');
  success(core.submitBatch(batch, core.endAt - 500));
  assert.equal(core.advanceClock(MAX), 'SEALED');
});

test('FSM matrix checks every command from every phase and repeated clock ticks', () => {
  const phases = ['IDLE', 'LOBBY', 'COUNTDOWN', 'RUNNING', 'SETTLING', 'SEALED', 'PUBLISHED', 'ABORTED'];
  const commands = {
    reset: ['IDLE', null, null, null, null, null, 'IDLE', 'IDLE'],
    createRound: ['LOBBY', null, null, null, null, null, 'LOBBY', 'LOBBY'],
    startCountdown: [null, 'COUNTDOWN'],
    publish: { 5: 'PUBLISHED' },
    abort: [null, 'ABORTED', 'ABORTED', 'ABORTED', 'ABORTED', 'ABORTED'],
  };
  const options = { roundId: 'fsm', allowEmptyTeams: true };
  const core = new RaceCore();
  for (const [i, phase] of phases.entries()) {
    if (i === 1) success(core.createRound(options));
    if (i === 2) success(core.startCountdown(0));
    if (i === 3) core.advanceClock(core.startAt);
    if (i === 4) core.advanceClock(core.endAt);
    if (i === 5) core.advanceClock(core.sealAt);
    if (i === 6) success(core.publish());
    if (i === 7) {
      success(core.createRound(options));
      success(core.startCountdown(0));
      success(core.abort());
    }
    assert.equal(core.state, phase);
    const json = core.toCheckpointJson();
    for (const [method, next] of Object.entries(commands)) {
      const copy = RaceCore.fromCheckpointJson(json);
      const result = copy[method](method === 'createRound' ? options : 0);
      if (next[i]) success(result);
      else {
        assert.equal(result.code, 'INVALID_STATE');
        assert.equal(copy.toCheckpointJson(), json);
      }
      assert.equal(copy.state, next[i] ?? phase);
    }
    for (const time of [0, core.startAt, core.endAt, MAX]) {
      const copy = RaceCore.fromCheckpointJson(json);
      const expected = i >= 2 && i <= 5
        ? phases[Math.max(i, time === MAX ? 5 : time === core.endAt ? 4 : time === core.startAt ? 3 : 2)]
        : phase;
      assert.equal(copy.advanceClock(time), expected);
      const once = copy.toCheckpointJson();
      if (expected === phase) assert.equal(once, json);
      assert.equal(copy.advanceClock(time), expected);
      assert.equal(copy.toCheckpointJson(), once);
    }
  }
});
