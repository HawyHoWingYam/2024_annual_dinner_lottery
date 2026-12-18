import { randomUUID, createHash } from 'node:crypto';
import { RaceCore } from '../cloud/src/raceCore.js';
import { TEAM_IDS } from '../cloud/src/hmac.js';
import { problem } from './store.mjs';

const active = state => ['LOBBY', 'COUNTDOWN', 'RUNNING', 'SETTLING'].includes(state);
const unfinished = state => active(state) || state === 'SEALED';
const terminal = state => ['PUBLISHED', 'ABORTED'].includes(state);
const modes = ['race', 'charge', 'coop'];
const fallbacks = ['none', 'menti-100-points', 'offline-easter-egg'];
const defaults = new RaceCore();
const count = (v, fallback = 0) => Number.isSafeInteger(v) && v >= 0 ? v : fallback;
const validRound = id => typeof id === 'string' && /^[\w.:-]{1,96}$/.test(id) &&
  !/seatNonce|participantId|name|secret|token|ticket_?no|(?:FFT|SPT|GST)-/i.test(id);

function cloudUrl(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return '';
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return '';
  return url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)) ? url.origin : '';
}

function roundOptions(body, opId) {
  const options = {
    roundId: body.roundId === undefined ? 'r-' + createHash('sha256').update(opId).digest('hex').slice(0, 24) : body.roundId,
    mode: body.mode === undefined ? 'race' : body.mode,
    allowEmptyTeams: body.allowEmptyTeams === undefined ? false : body.allowEmptyTeams,
  };
  if (!validRound(options.roundId)) throw problem('INVALID_ROUND');
  for (const key of ['durationMs', 'countdownMs', 'graceMs', 'chargeTarget', 'coopTarget', 'minTeamDenom']) {
    options[key] = body[key] === undefined ? defaults[key] : body[key];
  }
  const check = new RaceCore().createRound(options);
  if (!check.ok) throw problem(check.code);
  if (options.durationMs !== defaults.durationMs) {
    options.batchIntervalMs = Math.max(1, Math.floor(options.durationMs / defaults.batchCount));
  }
  return options;
}

// Rebuild even nested results from numeric fields. Neither cloud JSON nor
// restored files are safe to spread into a projection.
function sanitize(raw, config = {}) {
  const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isRecord(raw) || !isRecord(raw.teams)) throw problem('INVALID_SNAPSHOT', 502);
  const { roundId, state, mode } = raw;
  if ((!unfinished(state) && !terminal(state) && state !== 'IDLE') || !modes.includes(mode) ||
      (state === 'IDLE' ? roundId !== null : !validRound(roundId))) throw problem('INVALID_SNAPSHOT', 502);
  const startAt = count(raw.startAt, null);
  const endAt = count(raw.endAt, null);
  const sealAt = count(raw.sealAt, null);
  const teams = TEAM_IDS.map(teamId => {
    const t = raw.teams[teamId];
    if (!isRecord(t)) throw problem('INVALID_SNAPSHOT', 502);
    const totalTaps = count(t.totalTaps);
    const denom = Math.max(1, count(t.denom));
    return { teamId, activeCount: count(t.activeCount), denom, totalTaps, avgDisplay: (totalTaps / denom).toFixed(2),
      reachedSeq: Number.isInteger(t.reachedSeq) && t.reachedSeq >= 1 && t.reachedSeq <= 6 ? t.reachedSeq : null,
      checkpointTotals: Array.from({ length: 7 }, (_, i) => count(t.checkpointTotals?.[i])) };
  });
  const stats = { coopTotal: count(raw.coopTotal), coopTarget: count(raw.coopTarget, defaults.coopTarget),
    coopUnlocked: raw.coopUnlocked === true };
  let sealedResult = null;
  if (state === 'PUBLISHED') {
    if (!isRecord(raw.sealedResult) || !Array.isArray(raw.sealedResult.ranking)) throw problem('INVALID_SNAPSHOT', 502);
    const ranking = raw.sealedResult.ranking.map(entry => {
      if (!isRecord(entry)) throw problem('INVALID_SNAPSHOT', 502);
      const { teamId, rank } = entry;
      if (!TEAM_IDS.includes(teamId) || !count(rank) || rank > 6) throw problem('INVALID_SNAPSHOT', 502);
      return { teamId, rank };
    });
    sealedResult = { roundId, mode, sealAt, version: roundId + '@' + sealAt, ranking, ...stats,
      teams: Object.fromEntries(teams.map(({ teamId, ...values }) => [teamId, values])) };
  }
  return { roundId, state, mode, startAt, endAt, sealAt, serverNow: count(raw.serverNow),
    countdownMs: startAt === null ? count(config.countdownMs, defaults.countdownMs) : startAt - count(raw.countdownStartAt),
    durationMs: endAt === null ? count(config.durationMs, defaults.durationMs) : endAt - startAt,
    graceMs: sealAt === null ? count(config.graceMs, defaults.graceMs) : sealAt - endAt,
    chargeTarget: count(raw.chargeTarget, defaults.chargeTarget), teams, ...stats, sealedResult };
}

function summary(view) {
  const { roundId, mode, state, serverNow, sourceMode, coopTotal, coopUnlocked, sealedResult } = view;
  return { roundId, mode, state, sourceMode, at: serverNow, coopTotal, coopUnlocked: state === 'PUBLISHED' && coopUnlocked,
    winners: sealedResult?.ranking.filter(r => r.rank === 1).map(r => r.teamId) ?? [] };
}

function readHistory(records) {
  return records.map(({ roundId, mode, state, sourceMode, at, coopTotal, coopUnlocked, winners }) => {
    if (!validRound(roundId) || !modes.includes(mode) || !terminal(state) ||
        !['local-sim', 'cloud'].includes(sourceMode)) throw problem('INVALID_RACE_HISTORY', 500);
    return { roundId, mode, state, sourceMode, at: count(at), coopTotal: count(coopTotal),
      coopUnlocked: coopUnlocked === true, winners: winners.filter(id => TEAM_IDS.includes(id)) };
  });
}

function leader(view) {
  if (view.mode === 'coop') return null;
  const compare = (a, b) => {
    if (view.mode === 'charge' && (a.reachedSeq || b.reachedSeq)) {
      return (a.reachedSeq ?? 7) - (b.reachedSeq ?? 7);
    }
    return Number(BigInt(b.totalTaps) * BigInt(a.denom) - BigInt(a.totalTaps) * BigInt(b.denom));
  };
  const [first, second] = [...view.teams].sort(compare);
  return compare(first, second) < 0 ? first.teamId : null;
}

function simulateRoundTraffic(core, now, autoTap) {
  if (core.state === 'LOBBY') {
    for (const [nonce, seat] of core.seats) core.heartbeat(nonce, seat.connEpoch, now);
  }
  core.advanceClock(now);
  if (!autoTap || !['RUNNING', 'SETTLING'].includes(core.state)) return;
  for (const [seatNonce, seat] of core.seats) {
    for (let seq = seat.acceptedBatches.size + 1; seq <= 6; seq++) {
      // Stagger arrivals within each legal submission window, including
      // the last batch in the grace period. Never backdate a late batch.
      const boundary = core.startAt + seq * core.batchIntervalMs;
      const spread = seq === 6 ? Math.min(2000, core.graceMs * .7) : core.batchIntervalMs * .45;
      if (now < boundary + spread * seat.jitter) break;
      const delta = 16 + Math.floor(Math.random() * 26);
      core.telemetry.wsMessagesIn++;
      core.submitBatch({ seatNonce, connEpoch: seat.connEpoch, roundId: core.roundId, seq, delta }, now);
    }
  }
}

export function createRaceService({ store, onProjection = () => {}, now = Date.now, fetchImpl = fetch }) {
  let data, credentials, config = {}, core = new RaceCore(), autoTap = true;
  let view, telemetry, timer, closed = false, polling = false;
  let lastLeader, lastChange, sprint, seq = now() * 1000;
  const stop = new AbortController();
  const operations = new Map();

  function configure(secrets) {
    credentials = { url: cloudUrl(secrets.cloudBaseUrl), bearer: secrets.adminBearerSecret };
  }
  const configured = () => Boolean(credentials.url && credentials.bearer);
  const getPublicRaceView = () => structuredClone(view);
  function getAdminState() {
    return structuredClone({ ...view, telemetry, history: data.history, hasCloudConfig: configured(),
      cloudBaseUrl: credentials.url, allowEmptyTeams: config.allowEmptyTeams === true,
      minTeamDenom: count(config.minTeamDenom, 1),
      pendingCloudAbortRoundId: data.pendingCloudAbortRoundId ?? null });
  }

  async function cloud(path, body) {
    if (!configured()) throw problem('CLOUD_NOT_CONFIGURED', 409);
    try {
      const response = await fetchImpl(credentials.url + '/api/admin/' + path, {
        method: body ? 'POST' : 'GET', redirect: 'error',
        headers: { Authorization: 'Bearer ' + credentials.bearer, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body), signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]),
      });
      const reply = await response.json();
      if (!response.ok || reply?.ok === false) {
        const known = ['INVALID_STATE', 'ROUND_MISMATCH', 'ZERO_TEAM_BLOCKED', 'OP_ID_REUSED', 'UNAUTHORIZED'];
        throw problem(known.includes(reply?.code) ? reply.code : 'CLOUD_REJECTED', 409);
      }
      if (body && (reply.ok !== true || reply.opId !== body.opId)) throw problem('INVALID_ACK', 502);
      return reply;
    } catch (err) {
      if (err.status === 409) throw err;
      throw problem('CLOUD_UNAVAILABLE', 502);
    }
  }

  function detect(previous, next) {
    const cues = [];
    const { state, serverNow: at } = next;
    const emit = (id, teamId) => cues.push({ seq: ++seq, id, ...(teamId && { teamId }), at });
    const entered = previous?.state !== state || previous.roundId !== next.roundId;
    if (entered && state === 'COUNTDOWN') emit('countdown');
    if (state === 'RUNNING') {
      if (entered) {
        lastLeader = null;
        lastChange = -Infinity;
        sprint = false;
        emit('start');
      }
      const first = leader(next);
      if (first && lastLeader && first !== lastLeader && at - lastChange >= 4000) {
        emit('leader_change', first);
        lastChange = at;
      }
      if (first) lastLeader = first;
      if (!sprint && next.endAt - at <= 5000) {
        emit('final_sprint');
        sprint = true;
      }
    }
    if (entered && state === 'SETTLING') emit('settling');
    if (entered && state === 'PUBLISHED') {
      const [winner] = summary(next).winners;
      if (winner) emit('winner', winner);
      if (next.coopUnlocked) emit('coop_unlock');
    }
    return cues;
  }

  function schedule(reconcile = false) {
    if (timer || closed || (!reconcile && !active(view.state))) return;
    const simInterval = Math.max(5, Math.min(250, Math.floor(
      Math.min(core.countdownMs, core.batchIntervalMs, core.graceMs) / 5)));
    const current = setInterval(() => {
      if (polling) return;
      polling = true;
      run(() => current === timer && refresh()).catch(() => {}).finally(() => { polling = false; });
    }, data.sourceMode === 'cloud' ? 500 : simInterval);
    timer = current;
    timer.unref();
  }
  function cancel() {
    clearInterval(timer);
    timer = null;
  }

  async function accept(raw, actor, { persist = true, silent = false } = {}) {
    if (closed) return;
    const previous = view;
    const roundConfig = raw?.roundId === previous?.roundId || raw?.roundId === config.roundId ? config : {};
    const snapshot = sanitize(raw, roundConfig);
    config = roundConfig;
    const changed = previous?.roundId !== snapshot.roundId || previous?.state !== snapshot.state;
    const next = { sourceMode: data.sourceMode, fallbackMode: data.fallbackMode, connected: true, ...snapshot,
      lastCue: previous?.roundId === snapshot.roundId && unfinished(snapshot.state) ? previous.lastCue : null };
    const cues = silent ? [] : detect(previous, next);
    const record = terminal(next.state) && !data.history.some(h =>
      h.sourceMode === next.sourceMode && h.roundId === next.roundId && h.state === next.state) ? summary(next) : null;
    await store.withLock(async () => {
      if (persist || changed) {
        // Persist only a whitelist, with team keys in the engine's format.
        const lastSnapshot = { ...snapshot, countdownStartAt: count(raw.countdownStartAt, null),
          teams: Object.fromEntries(snapshot.teams.map(t => [t.teamId, t])),
          allowEmptyTeams: config.allowEmptyTeams === true, minTeamDenom: count(config.minTeamDenom, 1) };
        const saved = { ...data, lastSnapshot, history: record ? [...data.history, record] : data.history };
        await store.write('race', saved);
        data = saved;
        if (record) await store.audit('RACE_' + next.state, actor, record);
      }
      telemetry = Object.fromEntries(Object.keys(defaults.telemetry).map(k => [k, count(raw.telemetry?.[k])]));
      view = next;
      if (!silent) {
        for (const cue of cues.length ? cues : [next.lastCue]) {
          view = { ...next, lastCue: cue };
          await onProjection(getPublicRaceView());
        }
      }
    });
    if (active(next.state) || (data.sourceMode === 'cloud' && data.pendingCloudAbortRoundId)) {
      schedule(Boolean(data.pendingCloudAbortRoundId));
    } else cancel();
  }

  async function clearPendingCloudAbort(roundId, actor, reason) {
    await store.withLock(async () => {
      if (data.pendingCloudAbortRoundId !== roundId) return;
      const saved = { ...data };
      delete saved.pendingCloudAbortRoundId;
      await store.write('race', saved);
      data = saved;
      await store.audit('RACE_CLOUD_ABORT_RECONCILED', actor, { roundId, reason });
    });
  }

  async function reconcilePendingCloudAbort(actor) {
    const roundId = data.pendingCloudAbortRoundId;
    if (!roundId) return;
    try {
      await cloud('abort', { opId: 'fallback-abort-' + roundId, roundId });
      await clearPendingCloudAbort(roundId, actor, 'aborted');
    } catch (err) {
      if (err.status === 409 && ['INVALID_STATE', 'ROUND_MISMATCH'].includes(err.code)) {
        await clearPendingCloudAbort(roundId, actor, err.code);
        return;
      }
      throw err;
    }
  }

  async function disconnected(reconcile = false) {
    if (closed) return;
    if (view.connected) {
      view = { ...view, connected: false };
      await store.withLock(() => onProjection(getPublicRaceView()));
    }
    // A command may have committed even if its ACK or subsequent read
    // was lost. Reconcile with the room before deciding to stop polling.
    schedule(reconcile);
  }

  async function refresh(actor, persist = false) {
    if (closed) return;
    if (data.sourceMode === 'local-sim') {
      const time = now();
      simulateRoundTraffic(core, time, autoTap);
      if (terminal(core.state)) core.telemetry.connectedSockets = 0;
      return accept(core.getAdminSnapshot(time), actor, { persist });
    }
    const hadPendingAbort = Boolean(data.pendingCloudAbortRoundId);
    try {
      if (hadPendingAbort) await reconcilePendingCloudAbort(actor);
      const raw = await cloud('snapshot');
      await accept(raw, actor, { persist: persist || hadPendingAbort });
    } catch (error) {
      await disconnected(persist || hadPendingAbort || Boolean(data.pendingCloudAbortRoundId));
      throw error;
    }
  }

  const ready = store.ready.then(async () => {
    data = await store.read('race');
    if (!['local-sim', 'cloud'].includes(data.sourceMode) || !fallbacks.includes(data.fallbackMode) ||
        (data.pendingCloudAbortRoundId !== undefined && data.pendingCloudAbortRoundId !== null &&
          !validRound(data.pendingCloudAbortRoundId))) {
      throw problem('INVALID_RACE_STORE', 500);
    }
    data.history = readHistory(data.history);
    configure(await store.read('secrets'));
    if (closed) return;
    const saved = data.lastSnapshot;
    config = saved ?? {};
    const raw = saved ?? core.getAdminSnapshot(now());
    view = { sourceMode: data.sourceMode, fallbackMode: data.fallbackMode, connected: data.sourceMode === 'local-sim',
      ...sanitize(raw, config), lastCue: null };
    telemetry = { ...defaults.telemetry };
    if (data.sourceMode === 'cloud') {
      schedule(Boolean(data.pendingCloudAbortRoundId));
      await refresh().catch(() => {});
    } else if (saved && unfinished(saved.state)) {
      // An interrupted rehearsal has no surviving seat engine. Never invent a result.
      await accept({ ...saved, state: 'ABORTED', serverNow: now() }, 'restart', { silent: true });
    }
  });
  // Serialize commands with polls without holding the shared quiz/roster lock over HTTP.
  let tail = ready;
  function run(fn) {
    const task = tail.then(async () => {
      await ready;
      if (closed) throw problem('RACE_CLOSED', 409);
      return fn();
    });
    tail = task.catch(() => {});
    return task;
  }

  async function updateCloudConfig(body) {
    const patch = {};
    if (body.cloudBaseUrl !== undefined) {
      patch.cloudBaseUrl = cloudUrl(body.cloudBaseUrl);
      if (!patch.cloudBaseUrl) throw problem('INVALID_CLOUD_URL');
    }
    for (const key of ['adminBearerSecret', 'playerHmacSecret']) {
      if (!Object.hasOwn(body, key)) continue;
      if (typeof body[key] !== 'string' || !/^[!-~]{1,4096}$/.test(body[key])) throw problem('INVALID_CREDENTIAL');
      patch[key] = body[key];
    }
    if (unfinished(view.state) && data.sourceMode === 'cloud' && patch.cloudBaseUrl &&
        patch.cloudBaseUrl !== credentials.url) throw problem('ROUND_ACTIVE', 409);
    await store.withLock(async () => {
      const secrets = { ...await store.read('secrets'), ...patch };
      await store.write('secrets', secrets);
      configure(secrets);
      await store.audit('RACE_CLOUD_CONFIG', body.actor, { updated: Object.keys(patch).length });
    });
    if (data.sourceMode === 'cloud') await refresh(body.actor, true);
    return getAdminState();
  }

  async function source(sourceMode, actor, force = false) {
    if (!['local-sim', 'cloud'].includes(sourceMode)) throw problem('INVALID_SOURCE_MODE');
    if (data.sourceMode === sourceMode) {
      if (sourceMode === 'cloud') await refresh(actor, true);
      return getAdminState();
    }
    const forced = force === true && data.sourceMode === 'cloud' && sourceMode === 'local-sim' &&
      unfinished(view.state) && !view.connected;
    if (unfinished(view.state) && !forced) throw problem('ROUND_ACTIVE', 409);
    const abandonedRoundId = forced ? view.roundId : null;
    if (sourceMode === 'cloud' && data.pendingCloudAbortRoundId) {
      await reconcilePendingCloudAbort(actor);
    }
    const raw = sourceMode === 'cloud' ? await cloud('snapshot') : new RaceCore().getAdminSnapshot(now());
    sanitize(raw);
    cancel();
    config = {};
    core = new RaceCore();
    data.sourceMode = sourceMode;
    data.fallbackMode = 'none';
    if (abandonedRoundId) data.pendingCloudAbortRoundId = abandonedRoundId;
    await accept(raw, actor);
    await store.audit('RACE_SOURCE', actor, { sourceMode, ...(forced && { forced: true, abandonedRoundId }) });
    return getAdminState();
  }

  async function populate({ perTeam = 20, autoTap: tap = true, actor }) {
    if (data.sourceMode !== 'local-sim' || core.state !== 'LOBBY') throw problem('INVALID_STATE', 409);
    if (!count(perTeam) || perTeam > 1000 || typeof tap !== 'boolean') throw problem('INVALID_CONFIG');
    core.seats.clear();
    autoTap = tap;
    const time = now();
    for (const team of TEAM_IDS) {
      for (let i = 0; i < perTeam; i++) {
        const nonce = 'sim_' + team + '_' + i;
        core.claimSeat(nonce, team, 1, time);
        core.seats.get(nonce).jitter = Math.random();
      }
    }
    core.telemetry.wsAccepted += core.seats.size;
    core.telemetry.connectedSockets = core.seats.size;
    await refresh(actor, true);
    return getAdminState();
  }

  async function command(name, body) {
    const { actor, opId = randomUUID() } = body;
    if (typeof opId !== 'string' || !/^[\w.:-]{1,128}$/.test(opId)) throw problem('INVALID_OP');
    const saved = operations.get(opId);
    const args = name === 'round' ? roundOptions(body, opId) :
      { roundId: body.roundId === undefined ? (saved ? saved.roundId : view.roundId) : body.roundId };
    const key = JSON.stringify([data.sourceMode, name, args]);
    if (saved) {
      if (saved.key !== key) throw problem('OP_ID_REUSED', 409);
      return { ...getAdminState(), opId, replayed: true };
    }
    if (name !== 'round' && args.roundId !== view.roundId) throw problem('ROUND_MISMATCH', 409);
    if (name === 'publish' && data.sourceMode === 'cloud' && data.pendingCloudAbortRoundId &&
        args.roundId === data.pendingCloudAbortRoundId) {
      throw problem('INVALID_STATE', 409);
    }
    if (name === 'round' && data.history.some(h => h.roundId === args.roundId && h.sourceMode === data.sourceMode)) {
      throw problem('ROUND_ID_REUSED', 409);
    }
    if (data.sourceMode === 'cloud') {
      const payload = { opId, ...args };
      try {
        await cloud(name, payload);
      } catch (err) {
        if (closed || err.status !== 502) throw err;
        // Retry an ambiguous write with exactly the same RaceRoom operation key.
        try { await cloud(name, payload); }
        catch (retryError) {
          await disconnected(true);
          throw retryError;
        }
      }
    } else {
      const time = now();
      simulateRoundTraffic(core, time, autoTap);
      const result = {
        round: () => core.createRound(args),
        countdown: () => core.startCountdown(time), publish: () => core.publish(),
        abort: () => core.abort(), reset: () => core.reset(),
      }[name]();
      if (!result.ok) throw problem(result.code, 409);
    }
    if (name === 'round' || name === 'reset') {
      config = args;
      data.fallbackMode = 'none';
    }
    await refresh(actor, true);
    operations.set(opId, { key, roundId: args.roundId });
    return { ...getAdminState(), opId };
  }

  async function fallback(mode, actor, abortActive) {
    if (!fallbacks.includes(mode)) throw problem('INVALID_FALLBACK');
    let pendingCloudAbort = null;
    if (mode !== 'none' && unfinished(view.state)) {
      if (abortActive !== true) throw problem('ROUND_ACTIVE', 409);
      if (data.sourceMode === 'cloud' && data.pendingCloudAbortRoundId === view.roundId) {
        pendingCloudAbort = view.roundId;
      } else {
        try {
          await command('abort', { actor });
          if (view.state !== 'ABORTED') throw problem('ROUND_ACTIVE', 409);
        } catch (err) {
          if (data.sourceMode !== 'cloud' || err.status !== 502) throw err;
          pendingCloudAbort = view.roundId;
        }
      }
    }
    await store.withLock(async () => {
      data.fallbackMode = mode;
      if (pendingCloudAbort) data.pendingCloudAbortRoundId = pendingCloudAbort;
      await store.write('race', data);
      await store.audit('RACE_FALLBACK', actor, {
        fallbackMode: mode, roundId: view.roundId,
        ...(pendingCloudAbort && { pendingCloudAbortRoundId: pendingCloudAbort }),
      });
      view = { ...view, fallbackMode: mode, ...(pendingCloudAbort && { connected: false }), lastCue: null };
      await onProjection(getPublicRaceView());
    });
    if (pendingCloudAbort) schedule(true);
    return getAdminState();
  }

  return {
    ready, getPublicRaceView, getAdminState,
    updateCloudConfig: body => run(() => updateCloudConfig(body)),
    setSourceMode: (mode, actor, force = false) => run(() => source(mode, actor, force)),
    createRound: (body = {}) => run(() => command('round', body)),
    populate: (body = {}) => run(() => populate(body)),
    startCountdown: (body = {}) => run(() => command('countdown', body)),
    publish: (body = {}) => run(() => command('publish', body)),
    abort: (body = {}) => run(() => command('abort', body)),
    reset: (body = {}) => run(() => command('reset', body)),
    setFallbackMode: (mode, actor, abortActive = false) => run(() => fallback(mode, actor, abortActive)),
    refresh: () => run(refresh),
    close() {
      closed = true;
      cancel();
      stop.abort();
      return tail;
    },
  };
}
