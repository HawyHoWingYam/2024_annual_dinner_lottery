import { TEAM_IDS, validSeat } from './hmac.js';

const defaults = {
  countdownMs: 5000, durationMs: 30000, batchIntervalMs: 5000, graceMs: 3000,
  batchCount: 6, minTeamDenom: 1, chargeTarget: 120, coopTarget: 100000,
  maxTapsPerBatch: 100, maxTapsPerRound: 600, heartbeatTtlMs: 15000,
};
const byTeam = fn => Object.fromEntries(TEAM_IDS.map(id => [id, fn(id)]));
const zeros = () => byTeam(() => 0);
const fail = code => ({ ok: false, code });
const validTime = n => Number.isSafeInteger(n) && n >= 0;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const maxTime = BigInt(Number.MAX_SAFE_INTEGER);
const sealDelay = config => BigInt(config.countdownMs) + BigInt(config.durationMs) + BigInt(config.graceMs);
const batchSpan = config => BigInt(config.batchCount) * BigInt(config.batchIntervalMs);
const positive = n => Number.isSafeInteger(n) && n > 0;
const ack = seat => ({
  confirmedTaps: seat.confirmedTaps,
  ackedSeqs: [...seat.acceptedBatches.keys()].sort((a, b) => a - b),
});

function freezeResult(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freezeResult(item);
    Object.freeze(value);
  }
  return value;
}

// Comparisons never use the rounded, display-only average.
function compare(a, b, mode) {
  if (mode === 'charge' && (a.reachedSeq !== null || b.reachedSeq !== null)) {
    return (a.reachedSeq ?? Infinity) - (b.reachedSeq ?? Infinity);
  }
  const left = a.totalTaps * BigInt(b.denom);
  const right = b.totalTaps * BigInt(a.denom);
  return left === right ? 0 : left > right ? -1 : 1;
}

export class RaceCore {
  #teamTotalExact;
  #teamCheckpointDeltaExact;

  #credit(id, n, value) {
    const deltas = this.#teamCheckpointDeltaExact[id];
    deltas[n] = (deltas[n] ?? 0n) + BigInt(value);
    this.#teamTotalExact[id] += BigInt(value);
    this.teamCheckpointDelta[id][n] = Number(deltas[n]);
    this.teamTotal[id] = Number(this.#teamTotalExact[id]);
  }

  constructor() {
    this.revokedMinVer = new Map();
    this.revocationOps = new Map();
    this.telemetry = {
      wsAccepted: 0, wsMessagesIn: 0, sqliteWrites: 0, alarmWrites: 0, alarmInvocations: 0,
      clampedBatches: 0, conflictBatches: 0, staleConnRejects: 0, lateRejects: 0,
      revocationCount: 0, connectedSockets: 0,
    };
    this.state = 'IDLE';
    this.reset();
  }

  reset() {
    if (!['IDLE', 'PUBLISHED', 'ABORTED'].includes(this.state)) return fail('INVALID_STATE');
    this.state = 'IDLE';
    this.roundId = null;
    this.mode = 'race';
    Object.assign(this, defaults);
    this.allowEmptyTeams = false;
    this.countdownStartAt = this.startAt = this.endAt = this.sealAt = null;
    this.seats = new Map();
    this.lockedSeats = new Set();
    this.lockedDenom = null;
    this.lockedCounts = null;
    this.#teamTotalExact = byTeam(() => 0n);
    this.#teamCheckpointDeltaExact = byTeam(() => []);
    this.teamTotal = zeros();
    this.teamCheckpointDelta = byTeam(() => []);
    this.sealedResult = null;
    this.abortReason = null;
    this.lastConflict = null;
    this.recoveryThrough = 0;
    this.lastCheckpointAt = null;
    this.recoveryWatermark = null;
    return { ok: true };
  }

  createRound(options = {}) {
    if (!isRecord(options)) return fail('INVALID_ROUND');
    const { roundId, mode = 'race', allowEmptyTeams = false } = options;
    if (typeof roundId !== 'string' || !/^[\w.:-]{1,96}$/.test(roundId)) return fail('INVALID_ROUND');
    if (!['race', 'charge', 'coop'].includes(mode)) return fail('INVALID_MODE');
    const config = {};
    for (const [key, value] of Object.entries(defaults)) {
      config[key] = options[key] === undefined ? value : options[key];
      if (!positive(config[key])) return fail('INVALID_CONFIG');
    }
    if (typeof allowEmptyTeams !== 'boolean' || config.batchCount > 1024) return fail('INVALID_CONFIG');
    if (sealDelay(config) > maxTime || batchSpan(config) > maxTime) return fail('INVALID_CONFIG');
    const reset = this.reset();
    if (!reset.ok) return reset;
    Object.assign(this, config, { roundId, mode, allowEmptyTeams });
    this.teamCheckpointDelta = byTeam(() => Array(this.batchCount + 1).fill(0));
    this.state = 'LOBBY';
    return { ok: true, roundId };
  }

  claimSeat(seatNonce, teamId, ver, nowMs) {
    if (!validTime(nowMs)) return fail('INVALID_TIME');
    if (!TEAM_IDS.includes(teamId) || !validSeat(seatNonce, ver)) return fail('INVALID_SEAT');
    if (ver < (this.revokedMinVer.get(seatNonce) ?? 1)) return fail('TOKEN_REVOKED');
    this.advanceClock(nowMs);
    if (!this.active) return fail('ROUND_CLOSED');
    if (this.state !== 'LOBBY' && !this.lockedSeats.has(seatNonce)) return fail('LATE_JOIN_SPECTATE');
    let seat = this.seats.get(seatNonce);
    if (seat && seat.teamId !== teamId) return fail('TEAM_MISMATCH');
    if (!seat) {
      seat = { teamId, connEpoch: 0, confirmedTaps: 0, acceptedBatches: new Map(), rawBatches: new Map() };
      this.seats.set(seatNonce, seat);
    }
    const previousEpoch = seat.connEpoch;
    Object.assign(seat, { ver, revoked: false, connEpoch: previousEpoch + 1, lastHeartbeatAt: nowMs });
    return { ok: true, previousEpoch, connEpoch: seat.connEpoch, ...ack(seat) };
  }

  heartbeat(seatNonce, connEpoch, nowMs) {
    if (!validTime(nowMs)) return fail('INVALID_TIME');
    const seat = this.seats.get(seatNonce);
    if (seat?.revoked) return fail('TOKEN_REVOKED');
    if (!seat || seat.connEpoch !== connEpoch) {
      this.telemetry.staleConnRejects++;
      return fail('STALE_CONN');
    }
    seat.lastHeartbeatAt = nowMs;
    return { ok: true };
  }

  activeSeats(nowMs) {
    const counts = zeros();
    const active = new Set();
    for (const [nonce, seat] of this.seats) {
      if (seat.revoked || nowMs - seat.lastHeartbeatAt > this.heartbeatTtlMs) continue;
      counts[seat.teamId]++;
      active.add(nonce);
    }
    return { counts, active };
  }

  startCountdown(nowMs) {
    if (!validTime(nowMs) || BigInt(nowMs) + sealDelay(this) > maxTime ||
        BigInt(nowMs) + BigInt(this.countdownMs) + batchSpan(this) > maxTime) return fail('INVALID_CONFIG');
    if (this.state !== 'LOBBY') return fail('INVALID_STATE');
    const { counts, active } = this.activeSeats(nowMs);
    const emptyTeams = TEAM_IDS.filter(id => !counts[id]);
    if (!this.allowEmptyTeams && emptyTeams.length) return { ...fail('ZERO_TEAM_BLOCKED'), emptyTeams };
    this.lockedSeats = active;
    this.lockedCounts = Object.freeze(counts);
    this.lockedDenom = Object.freeze(byTeam(id => Math.max(counts[id], this.minTeamDenom)));
    this.countdownStartAt = nowMs;
    this.startAt = nowMs + this.countdownMs;
    this.endAt = this.startAt + this.durationMs;
    this.sealAt = this.endAt + this.graceMs;
    this.state = 'COUNTDOWN';
    return { ok: true, ...this.clock(nowMs) };
  }

  get active() {
    return ['LOBBY', 'COUNTDOWN', 'RUNNING', 'SETTLING'].includes(this.state);
  }

  advanceClock(nowMs) {
    if (!Number.isFinite(nowMs)) return this.state;
    if (this.state === 'COUNTDOWN' && nowMs >= this.startAt) this.state = 'RUNNING';
    if (this.state === 'RUNNING' && nowMs >= this.endAt) this.state = 'SETTLING';
    if (this.state === 'SETTLING' && nowMs >= this.sealAt) {
      if (this.recoveryThrough > 0 && !this.canSafelySettleAfterRecovery()) {
        this.abort('RECOVERY_SCORE_SWING_UNSAFE');
        return this.state;
      }
      this.sealedResult = this.settle();
      this.state = 'SEALED';
    }
    return this.state;
  }

  canSafelySettleAfterRecovery() {
    const limit = Math.min(this.batchCount, this.recoveryThrough);
    if (limit <= 0) return true;

    const { teams, coopTotal } = this.#exactStats(this.sealAt);
    const batchCap = BigInt(this.maxTapsPerBatch);
    const roundCap = BigInt(this.maxTapsPerRound);
    const charge = this.mode === 'charge';
    const delta = byTeam(() => 0n);
    const lower = charge && byTeam(id => [...teams[id].checkpointTotals]);
    const upper = charge && byTeam(id => [...lower[id]]);
    for (const nonce of this.lockedSeats) {
      const seat = this.seats.get(nonce);
      if (!seat || seat.revoked) continue;
      const { teamId, acceptedBatches } = seat;
      let missing = 0n;
      for (let n = 1; n <= limit; n++) {
        if (!acceptedBatches.has(n)) missing++;
      }
      if (!missing) continue;
      const confirmed = BigInt(seat.confirmedTaps);
      if (!charge) {
        const remaining = roundCap > confirmed ? roundCap - confirmed : 0n;
        const potential = missing * batchCap;
        delta[teamId] += potential < remaining ? potential : remaining;
        continue;
      }

      // Either side of a checkpoint could have consumed the round budget first.
      let prefix = 0n;
      let missingPrefix = 0n;
      for (let m = 1; m <= this.batchCount; m++) {
        prefix += BigInt(acceptedBatches.get(m) ?? 0);
        if (m <= limit && !acceptedBatches.has(m)) missingPrefix++;
        const possible = prefix + missingPrefix * batchCap;
        upper[teamId][m] += (possible < roundCap ? possible : roundCap) - prefix;
        const missingAfter = missing - missingPrefix;
        if (missingAfter > 0n) {
          const after = confirmed - prefix + missingAfter * batchCap;
          const budget = after < roundCap ? roundCap - after : 0n;
          if (budget < prefix) lower[teamId][m] -= prefix - budget;
        }
      }
    }

    if (this.mode === 'coop') {
      const total = coopTotal;
      const target = BigInt(this.coopTarget);
      return total >= target || TEAM_IDS.reduce((sum, id) => sum + delta[id], total) < target;
    }

    const bounds = byTeam(id => {
      const denom = BigInt(teams[id].denom);
      const total = teams[id].totalTaps;
      // Race uses the same average comparison as two charge non-finishers.
      if (!charge) return { denom, low: total, high: total + delta[id],
        earliest: Infinity, latest: Infinity, observed: Infinity };
      const threshold = BigInt(this.chargeTarget) * denom;
      const firstReach = totals => {
        for (let m = 1; m <= this.batchCount; m++) {
          if (totals[m] >= threshold) return m;
        }
        return Infinity;
      };
      return { denom, low: lower[id][this.batchCount], high: upper[id][this.batchCount],
        earliest: firstReach(upper[id]), latest: firstReach(lower[id]),
        observed: teams[id].reachedSeq ?? Infinity };
    });
    const alwaysAhead = (a, b) => a.latest < b.earliest ||
      (b.earliest === Infinity && a.low * b.denom > b.high * a.denom);
    const fixedTie = team => team.observed === Infinity
      ? team.earliest === Infinity && team.low === team.high
      : team.earliest === team.observed && team.latest === team.observed;

    for (const [i, a] of TEAM_IDS.entries()) {
      for (const b of TEAM_IDS.slice(i + 1)) {
        const order = compare(teams[a], teams[b], this.mode);
        if (order < 0 && !alwaysAhead(bounds[a], bounds[b])) return false;
        if (order > 0 && !alwaysAhead(bounds[b], bounds[a])) return false;
        if (order === 0 && !(fixedTie(bounds[a]) && fixedTie(bounds[b]))) return false;
      }
    }
    return true;
  }

  publish() {
    if (this.state !== 'SEALED') return fail('INVALID_STATE');
    this.state = 'PUBLISHED';
    return { ok: true };
  }

  abort(reason = null) {
    if (!this.active && this.state !== 'SEALED') return fail('INVALID_STATE');
    this.state = 'ABORTED';
    this.sealedResult = null;
    this.abortReason = typeof reason === 'string' && reason ? reason : null;
    return { ok: true, ...(this.abortReason ? { abortReason: this.abortReason } : {}) };
  }

  submitBatch(envelope, nowMs) {
    if (!isRecord(envelope)) return fail('INVALID_BATCH');
    if (!validTime(nowMs)) return fail('INVALID_TIME');
    const { seatNonce, connEpoch, roundId, seq, delta, missedBatches = [] } = envelope;
    this.advanceClock(nowMs);
    if (roundId !== this.roundId) return fail('ROUND_MISMATCH');
    if (this.sealAt !== null && nowMs >= this.sealAt) {
      this.telemetry.lateRejects++;
      return fail('CUTOFF_PASSED');
    }
    if (!['RUNNING', 'SETTLING'].includes(this.state)) return fail('NOT_RUNNING');
    if (!this.lockedSeats.has(seatNonce)) return fail('LATE_JOIN_SPECTATE');
    const seat = this.seats.get(seatNonce);
    if (!seat) return fail('LATE_JOIN_SPECTATE');
    if (seat.revoked) return fail('TOKEN_REVOKED');
    if (seat.connEpoch !== connEpoch) {
      this.telemetry.staleConnRejects++;
      return fail('STALE_CONN');
    }
    if (!Array.isArray(missedBatches) || missedBatches.length > this.batchCount) return fail('INVALID_BATCH');
    const entries = [...missedBatches, { seq, delta }];
    for (const batch of entries) {
      if (!positive(batch?.seq) || batch.seq > this.batchCount) return fail('INVALID_SEQ');
      if (!Number.isSafeInteger(batch.delta) || batch.delta < 0) return fail('INVALID_DELTA');
      if (BigInt(nowMs) < BigInt(this.startAt) + BigInt(batch.seq) * BigInt(this.batchIntervalMs) - 500n) return fail('EARLY_BATCH');
    }

    // Stage the entire envelope first. Old values never get clipped again against
    // the remaining budget, even if a retry arrives after the cap was reached.
    const pending = new Map();
    let remaining = Math.max(0, this.maxTapsPerRound - seat.confirmedTaps);
    let clamped = false;
    for (const { seq: n, delta: raw } of entries.sort((a, b) => a.seq - b.seq)) {
      const previous = pending.get(n)?.value ?? seat.acceptedBatches.get(n);
      if (previous !== undefined) {
        const original = pending.get(n)?.raw ?? seat.rawBatches.get(n) ?? previous;
        if (raw !== original && raw !== previous) {
          this.telemetry.conflictBatches++;
          this.lastConflict = { seatNonce, seq: n, at: nowMs, original, raw };
          return { ...fail('CONFLICT_BATCH'), seq: n, ...ack(seat) };
        }
        clamped ||= raw !== previous;
        continue;
      }
      const value = Math.min(raw, this.maxTapsPerBatch, remaining);
      pending.set(n, { raw, value });
      remaining -= value;
    }
    for (const [n, { raw, value }] of pending) {
      if (raw !== value) {
        this.telemetry.clampedBatches++;
        seat.rawBatches.set(n, raw);
        clamped = true;
      }
      seat.acceptedBatches.set(n, value);
      seat.confirmedTaps += value;
      this.#credit(seat.teamId, n, value);
    }
    return { ok: true, ...ack(seat), clamped };
  }

  applyRevocation(input, nowMs) {
    if (!isRecord(input)) return fail('INVALID_REVOCATION');
    if (!validTime(nowMs)) return fail('INVALID_TIME');
    const { opId, seatNonce, minVer } = input;
    if (!validSeat(seatNonce, minVer) || typeof opId !== 'string' || !opId) return fail('INVALID_REVOCATION');
    if (this.revocationOps.has(opId)) return this.revocationOps.get(opId);
    const version = Math.max(this.revokedMinVer.get(seatNonce) ?? 1, minVer);
    this.revokedMinVer.set(seatNonce, version);
    const seat = this.seats.get(seatNonce);
    if (seat && seat.ver < version) seat.revoked = true;
    this.telemetry.revocationCount++;
    const result = { ok: true, opId, minVer: version, updatedAt: nowMs };
    this.revocationOps.set(opId, result);
    return result;
  }

  #exactStats(nowMs) {
    const counts = this.lockedCounts ?? this.activeSeats(nowMs).counts;
    let coopTotal = 0n;
    const teams = byTeam(id => {
      const totalTaps = this.#teamTotalExact[id];
      coopTotal += totalTaps;
      const denom = this.lockedDenom?.[id] ?? Math.max(counts[id], this.minTeamDenom);
      const checkpointTotals = [0n]; // Index by 1-based batch sequence.
      let reachedSeq = null;
      for (let n = 1; n <= this.batchCount; n++) {
        checkpointTotals[n] = checkpointTotals[n - 1] + (this.#teamCheckpointDeltaExact[id][n] ?? 0n);
        if (reachedSeq === null && checkpointTotals[n] >= BigInt(this.chargeTarget) * BigInt(denom)) {
          reachedSeq = n;
        }
      }
      return { activeCount: counts[id], denom, totalTaps, checkpointTotals, reachedSeq };
    });
    return { teams, coopTotal };
  }

  #displayStats({ teams, coopTotal }) {
    const display = byTeam(id => {
      const team = teams[id];
      const totalTaps = Number(team.totalTaps);
      return { ...team, totalTaps, checkpointTotals: team.checkpointTotals.map(Number),
        avgDisplay: (totalTaps / team.denom).toFixed(2) };
    });
    return { teams: display, coopTotal: Number(coopTotal), coopTarget: this.coopTarget,
      coopUnlocked: coopTotal >= BigInt(this.coopTarget) };
  }

  stats(nowMs) {
    return this.#displayStats(this.#exactStats(nowMs));
  }

  settle() {
    const stats = this.#exactStats(this.sealAt);
    const ranking = [];
    if (this.mode !== 'coop') {
      const order = (a, b) => compare(stats.teams[a], stats.teams[b], this.mode);
      const sorted = [...TEAM_IDS].sort(order);
      let rank = 1;
      sorted.forEach((teamId, index) => {
        if (index && order(sorted[index - 1], teamId) !== 0) rank = index + 1;
        ranking.push({ teamId, rank });
      });
    }
    return freezeResult({ roundId: this.roundId, mode: this.mode, sealAt: this.sealAt,
      version: this.roundId + '@' + this.sealAt, ...this.#displayStats(stats), ranking });
  }

  clock(nowMs) {
    const { roundId, mode, state, countdownStartAt, startAt, endAt, sealAt, batchIntervalMs,
      batchCount, chargeTarget, coopTarget } = this;
    return { roundId, mode, state, countdownStartAt, startAt, endAt, sealAt,
      batchIntervalMs, batchCount, chargeTarget, coopTarget, serverNow: nowMs };
  }

  getPublicSnapshot(nowMs) {
    return {
      ...this.clock(nowMs),
      ...this.stats(nowMs),
      abortReason: this.abortReason,
      sealedResult: this.state === 'PUBLISHED' ? this.sealedResult : null,
    };
  }

  getAdminSnapshot(nowMs) {
    return {
      ...this.clock(nowMs),
      ...this.stats(nowMs),
      allowEmptyTeams: Boolean(this.allowEmptyTeams),
      minTeamDenom: this.minTeamDenom,
      abortReason: this.abortReason,
      sealedResult: this.sealedResult,
      telemetry: { ...this.telemetry },
    };
  }

  toCheckpointJson() {
    const { seats, lockedSeats, revokedMinVer, revocationOps, ...round } = this;
    return JSON.stringify({
      ...round,
      lastCheckpointAt: Number.isSafeInteger(this.lastCheckpointAt) ? this.lastCheckpointAt : null,
      revokedMinVer: [...revokedMinVer], revocationOps: [...revocationOps],
      seats: Array.from(seats, ([nonce, seat]) => [
        nonce, seat.teamId, seat.ver, seat.connEpoch, seat.lastHeartbeatAt, seat.revoked,
        lockedSeats.has(nonce), [...seat.acceptedBatches], [...seat.rawBatches],
      ]),
    });
  }

  static fromCheckpointJson(json) {
    const { seats, revokedMinVer, revocationOps, ...round } = JSON.parse(json);
    const core = Object.assign(new RaceCore(), round);
    if (!Number.isSafeInteger(core.lastCheckpointAt)) core.lastCheckpointAt = null;
    core.revokedMinVer = new Map(revokedMinVer);
    core.revocationOps = new Map(revocationOps);
    for (const [nonce, teamId, ver, connEpoch, lastHeartbeatAt, revoked, locked, batches, raw] of seats) {
      core.seats.set(nonce, { teamId, ver, connEpoch, lastHeartbeatAt, revoked,
        acceptedBatches: new Map(batches), rawBatches: new Map(raw),
        confirmedTaps: batches.reduce((total, [, value]) => total + value, 0) });
      for (const [n, value] of batches) core.#credit(teamId, n, value);
      if (locked) core.lockedSeats.add(nonce);
    }
    if (core.lockedDenom) {
      Object.freeze(core.lockedDenom);
      Object.freeze(core.lockedCounts);
    }
    freezeResult(core.sealedResult);
    return core;
  }
}
