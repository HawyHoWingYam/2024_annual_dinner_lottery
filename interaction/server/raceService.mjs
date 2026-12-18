import { randomUUID, createHash } from 'node:crypto';
import { RaceCore } from '../cloud/src/raceCore.js';
import { TEAM_IDS } from '../cloud/src/hmac.js';
import { problem } from './store.mjs';

const active = state => ['LOBBY', 'COUNTDOWN', 'RUNNING', 'SETTLING'].includes(state);
const unfinished = state => active(state) || state === 'SEALED';
const terminal = state => ['PUBLISHED', 'ABORTED'].includes(state);
const abortReasons = new Set(['RECOVERY_SCORE_SWING_UNSAFE']);
const readAbortReason = (state, value) => state === 'ABORTED' && abortReasons.has(value) ? value : null;
const modes = ['race', 'charge', 'coop'];
const fallbacks = ['none', 'menti-100-points', 'offline-easter-egg'];
const defaults = new RaceCore();
const count = (v, fallback = 0) => Number.isSafeInteger(v) && v >= 0 ? v : fallback;
const positive = v => Number.isSafeInteger(v) && v > 0;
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
  const durationMs = endAt === null ? count(config.durationMs, defaults.durationMs) : endAt - startAt;
  const fallbackBatchIntervalMs = Math.max(1, Math.floor(durationMs / defaults.batchCount));
  const rawBatchIntervalMs = count(raw.batchIntervalMs, 0);
  const configBatchIntervalMs = count(config.batchIntervalMs, 0);
  const batchIntervalMs = rawBatchIntervalMs >= 1 ? rawBatchIntervalMs :
    configBatchIntervalMs >= 1 ? configBatchIntervalMs : fallbackBatchIntervalMs;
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
    abortReason: readAbortReason(state, raw.abortReason),
    countdownMs: startAt === null ? count(config.countdownMs, defaults.countdownMs) : startAt - count(raw.countdownStartAt),
    durationMs, batchIntervalMs,
    graceMs: sealAt === null ? count(config.graceMs, defaults.graceMs) : sealAt - endAt,
    chargeTarget: count(raw.chargeTarget, defaults.chargeTarget), teams, ...stats, sealedResult };
}

function summary(view) {
  const { roundId, mode, state, serverNow, sourceMode, coopTotal, coopUnlocked, sealedResult } = view;
  return { roundId, mode, state, sourceMode, at: serverNow, coopTotal, coopUnlocked: state === 'PUBLISHED' && coopUnlocked,
    abortReason: readAbortReason(state, view.abortReason),
    winners: sealedResult?.ranking.filter(r => r.rank === 1).map(r => r.teamId) ?? [] };
}

function readHistory(records) {
  return records.map(({ roundId, mode, state, sourceMode, at, coopTotal, coopUnlocked, winners, abortReason }) => {
    if (!validRound(roundId) || !modes.includes(mode) || !terminal(state) ||
        !['local-sim', 'cloud'].includes(sourceMode)) throw problem('INVALID_RACE_HISTORY', 500);
    return { roundId, mode, state, sourceMode, at: count(at), coopTotal: count(coopTotal),
      abortReason: readAbortReason(state, abortReason),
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

export function createRaceService({ store, onProjection = () => {}, now = Date.now, monotonicNow, fetchImpl = fetch, cloudTimeoutMs = 4000 }) {
  const readMonotonic = typeof monotonicNow === 'function' ? monotonicNow :
    (now === Date.now ? () => performance.now() : now);
  let data, credentials, config = {}, core = new RaceCore(), autoTap = true;
  let view, telemetry, timer, immediate, bgAbort, closed = false;
  let abortReason = null;
  let lastLeader, lastChange, sprint, seq = now() * 1000;
  const stop = new AbortController();
  const operations = new Map();

  function configure(secrets) {
    credentials = { url: cloudUrl(secrets.cloudBaseUrl), bearer: secrets.adminBearerSecret };
  }
  const configured = () => Boolean(credentials.url && credentials.bearer);
  const getPublicRaceView = () => structuredClone(view);
  function getAdminState() {
    return structuredClone({ ...view, abortReason, telemetry, history: data.history, hasCloudConfig: configured(),
      cloudBaseUrl: credentials.url, allowEmptyTeams: config.allowEmptyTeams === true,
      minTeamDenom: positive(config.minTeamDenom) ? config.minTeamDenom : defaults.minTeamDenom,
      pendingCloudAbortUrl: data.pendingCloudAbortUrl ?? null,
      pendingCloudRoundId: data.pendingCloudRound?.roundId ?? null,
      pendingCloudRoundUrl: data.pendingCloudRound?.cloudBaseUrl ?? null,
      pendingCloudAbortRoundId: data.pendingCloudAbortRoundId ?? null });
  }

  async function cloud(path, body, { signal, baseUrl } = {}) {
    if (!configured()) throw problem('CLOUD_NOT_CONFIGURED', 409);
    const combined = AbortSignal.any([stop.signal, AbortSignal.timeout(cloudTimeoutMs), ...(signal ? [signal] : [])]);
    const { promise, reject } = Promise.withResolvers();
    // A custom transport or body reader may ignore the signal. Promise.race
    // also observes a late rejection after the abort wins.
    const abort = () => reject(combined.reason);
    let response, reply;
    try {
      combined.throwIfAborted();
      combined.addEventListener('abort', abort);
      response = await Promise.race([promise, fetchImpl((baseUrl ?? credentials.url) + '/api/admin/' + path, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: combined,
        headers: { Authorization: 'Bearer ' + credentials.bearer, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      })]);
      combined.throwIfAborted();
      if (![401, 403].includes(response.status)) {
        reply = await Promise.race([promise, response.json()]);
        combined.throwIfAborted();
      }
    } catch {
      throw problem('CLOUD_UNAVAILABLE', 502);
    } finally {
      combined.removeEventListener('abort', abort);
    }
    const { status } = response;
    if (status === 401 || status === 403) throw problem('UNAUTHORIZED', 401);
    if (status >= 500 || status === 408 || status === 429 ||
        (!response.ok && !(status >= 400 && reply && typeof reply === 'object' && !Array.isArray(reply)))) {
      throw problem('CLOUD_UNAVAILABLE', 502);
    }
    if (!response.ok || reply?.ok === false) {
      const known = ['INVALID_STATE', 'ROUND_MISMATCH', 'ZERO_TEAM_BLOCKED', 'OP_ID_REUSED'];
      throw problem(known.includes(reply?.code) ? reply.code : 'CLOUD_REJECTED', 409);
    }
    if (body && (reply?.ok !== true || reply.opId !== body.opId ||
        (baseUrl && status !== 200))) throw problem('INVALID_ACK', 502);
    return reply;
  }

  function detect(previous, next, { attach = false, alreadyPublished = false } = {}) {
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
      const monoNow = readMonotonic();
      const first = leader(next);
      if (!first) {
        lastLeader = null;
      } else if (!lastLeader) {
        lastLeader = first;
      } else if (first !== lastLeader && monoNow - lastChange >= 4000) {
        emit('leader_change', first);
        lastChange = monoNow;
        lastLeader = first;
      }
      if (!sprint && next.endAt - at <= 5000) {
        emit('final_sprint');
        sprint = true;
      }
    }
    if (entered && state === 'SETTLING') emit('settling');
    if (entered && state === 'PUBLISHED') {
      const livePublish = !attach && previous?.sourceMode === next.sourceMode &&
        previous?.roundId === next.roundId && unfinished(previous.state) && !alreadyPublished;
      if (livePublish) {
        const winners = summary(next).winners;
        if (winners.length === 1) cues.push({ seq: ++seq, id: 'winner', teamId: winners[0], winners, at });
        else if (winners.length > 1) cues.push({ seq: ++seq, id: 'winner', winners, at });
        if (next.coopUnlocked) emit('coop_unlock');
      }
    }
    return cues;
  }

  function schedule(reconcile = false) {
    if (timer || closed || (!reconcile && !active(view.state))) return;
    const simInterval = Math.max(5, Math.min(250, Math.floor(
      Math.min(core.countdownMs, core.batchIntervalMs, core.graceMs) / 5)));
    const current = setInterval(backgroundRefresh, data.sourceMode === 'cloud' ? 500 : simInterval);
    timer = current;
    timer.unref();
  }
  function scheduleImmediateRefresh() {
    clearTimeout(immediate);
    immediate = null;
    if (closed) return;
    const current = setTimeout(() => {
      if (immediate === current) immediate = null;
      backgroundRefresh();
    }, 0);
    immediate = current;
  }
  function backgroundRefresh() {
    if (bgAbort || closed) return;
    const controller = bgAbort = new AbortController();
    run(() => !controller.signal.aborted && refresh(undefined, false, { signal: controller.signal }))
      .catch(() => {}).finally(() => { if (bgAbort === controller) bgAbort = null; });
  }
  function cancel() {
    bgAbort?.abort();
    clearTimeout(immediate);
    immediate = null;
    clearInterval(timer);
    timer = null;
  }

  async function accept(raw, actor, { persist = true, silent = false, attach = false, clearFallback = false,
    nextData = clearFallback ? { ...data, fallbackMode: 'none' } : data,
    nextConfig = config, nextCore = core, nextTap = autoTap } = {}) {
    if (closed) return;
    const previous = view;
    const baseConfig = raw?.roundId === nextConfig.roundId ? nextConfig : {};
    const snapshot = sanitize(raw, baseConfig);
    const roundConfig = {
      ...baseConfig,
      roundId: snapshot.roundId,
      allowEmptyTeams: typeof raw.allowEmptyTeams === 'boolean'
        ? raw.allowEmptyTeams : baseConfig.allowEmptyTeams === true,
      minTeamDenom: positive(raw.minTeamDenom)
        ? raw.minTeamDenom : positive(baseConfig.minTeamDenom) ? baseConfig.minTeamDenom : defaults.minTeamDenom,
    };
    const { abortReason: nextAbortReason, ...publicSnapshot } = snapshot;
    const changed = previous?.roundId !== snapshot.roundId || previous?.state !== snapshot.state ||
      abortReason !== nextAbortReason;
    const prevAllowEmpty = config.allowEmptyTeams === true;
    const prevMinDenom = positive(config.minTeamDenom) ? config.minTeamDenom : defaults.minTeamDenom;
    const configChanged = prevAllowEmpty !== roundConfig.allowEmptyTeams || prevMinDenom !== roundConfig.minTeamDenom;
    const matchedPendingCreate = nextData.sourceMode === 'cloud' &&
      Boolean(nextData.pendingCloudRound && snapshot.roundId === nextData.pendingCloudRound.roundId);
    const fallbackMode = matchedPendingCreate ? 'none' : nextData.fallbackMode;
    const next = { sourceMode: nextData.sourceMode, fallbackMode, connected: true, ...publicSnapshot,
      lastCue: previous?.roundId === snapshot.roundId && unfinished(snapshot.state) ? previous.lastCue : null };
    await store.withLock(async () => {
      const recorded = terminal(next.state) && data.history.some(h =>
        h.sourceMode === next.sourceMode && h.roundId === next.roundId && h.state === next.state);
      const alreadyPublished = next.state === 'PUBLISHED' && recorded;
      const record = terminal(next.state) && !recorded ? summary({ ...next, abortReason: nextAbortReason }) : null;
      const switching = nextData.sourceMode !== data.sourceMode;
      if (persist || changed || configChanged || nextData.pendingCloudRound || nextData !== data || next.fallbackMode !== data.fallbackMode) {
        // Persist only a whitelist, with team keys in the engine's format.
        const lastSnapshot = { ...snapshot, countdownStartAt: count(raw.countdownStartAt, null),
          teams: Object.fromEntries(snapshot.teams.map(t => [t.teamId, t])),
          allowEmptyTeams: roundConfig.allowEmptyTeams === true, minTeamDenom: roundConfig.minTeamDenom };
        const saved = { ...nextData, fallbackMode, lastSnapshot, history: record ? [...data.history, record] : data.history };
        if (next.sourceMode === 'cloud') delete saved.pendingCloudRound;
        await store.write('race', saved);
        data = saved;
        abortReason = nextAbortReason;
      }
      if (switching) cancel();
      core = nextCore;
      autoTap = nextTap;
      config = roundConfig;
      const cues = silent ? [] : detect(previous, next, { attach, alreadyPublished });
      telemetry = Object.fromEntries(Object.keys(defaults.telemetry).map(k => [k, count(raw.telemetry?.[k])]));
      view = next;
      if (record) await store.audit('RACE_' + next.state, actor, record);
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

  // Caller holds the store lock. Keep the marker and its origin inseparable.
  async function clearPending(actor, reason, clearAbort = true) {
    const saved = { ...data };
    const aborting = clearAbort && data.pendingCloudAbortRoundId;
    const roundId = aborting ? data.pendingCloudAbortRoundId : data.pendingCloudRound.roundId;
    const cloudBaseUrl = aborting ? data.pendingCloudAbortUrl || credentials.url : data.pendingCloudRound.cloudBaseUrl;
    if (clearAbort) {
      delete saved.pendingCloudAbortRoundId;
      delete saved.pendingCloudAbortUrl;
    }
    if (reason === 'operator_cleared') delete saved.pendingCloudRound;
    await store.write('race', saved);
    data = saved;
    await store.audit('RACE_CLOUD_ABORT_RECONCILED', actor, { roundId, cloudBaseUrl, reason });
  }

  async function persistPendingCloudRound(pending) {
    await store.withLock(async () => {
      const saved = { ...data };
      if (pending) saved.pendingCloudRound = pending;
      else delete saved.pendingCloudRound;
      await store.write('race', saved);
      data = saved;
    });
  }

  async function reconcilePendingCloudAbort(actor, { signal } = {}) {
    const roundId = data.pendingCloudAbortRoundId;
    if (!roundId) return;
    const targetUrl = data.pendingCloudAbortUrl || credentials.url;
    if (!targetUrl || targetUrl !== credentials.url) throw problem('PENDING_CLOUD_ABORT', 409);
    let reason = 'aborted';
    try {
      await cloud('abort', { opId: 'fallback-abort-' + roundId, roundId }, { signal, baseUrl: targetUrl });
    } catch (err) {
      if (err.status !== 409 || !['INVALID_STATE', 'ROUND_MISMATCH'].includes(err.code)) throw err;
      reason = err.code;
    }
    await store.withLock(() => {
      if (data.pendingCloudAbortRoundId === roundId) return clearPending(actor, reason);
    });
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

  function copyCore() {
    const next = RaceCore.fromCheckpointJson(core.toCheckpointJson());
    for (const [nonce, seat] of core.seats) {
      const cloned = next.seats.get(nonce);
      if (cloned && seat.jitter !== undefined) cloned.jitter = seat.jitter;
    }
    return next;
  }

  async function refresh(actor, persist = false, options = {}) {
    if (closed) return;
    if (data.sourceMode === 'local-sim') {
      const time = now();
      const nextCore = options.nextCore ?? copyCore();
      simulateRoundTraffic(nextCore, time, options.nextTap ?? autoTap);
      if (terminal(nextCore.state)) nextCore.telemetry.connectedSockets = 0;
      return accept(nextCore.getAdminSnapshot(time), actor, { ...options, nextCore, persist });
    }
    const { signal } = options;
    const reconcile = persist || Boolean(data.pendingCloudAbortRoundId || data.pendingCloudRound);
    try {
      if (data.pendingCloudRound && data.pendingCloudRound.cloudBaseUrl !== credentials.url) {
        throw problem('PENDING_CLOUD_ROUND', 409);
      }
      await reconcilePendingCloudAbort(actor, { signal });
      const raw = await cloud('snapshot', undefined, { signal });
      await accept(raw, actor, { ...options, persist: reconcile });
    } catch (error) {
      if (!signal?.aborted && error.status) await disconnected(reconcile);
      throw error;
    }
  }

  const ready = store.ready.then(async () => {
    data = await store.read('race');
    const pending = data.pendingCloudRound;
    if ((data.pendingCloudAbortUrl !== undefined && (!data.pendingCloudAbortRoundId || !cloudUrl(data.pendingCloudAbortUrl))) ||
        (pending !== undefined && (!validRound(pending?.roundId) || !cloudUrl(pending.cloudBaseUrl) ||
          typeof pending.opId !== 'string' || !/^[\w.:-]{1,128}$/.test(pending.opId))) ||
        !['local-sim', 'cloud'].includes(data.sourceMode) || !fallbacks.includes(data.fallbackMode) ||
        (data.pendingCloudAbortRoundId !== undefined && data.pendingCloudAbortRoundId !== null &&
          !validRound(data.pendingCloudAbortRoundId))) {
      throw problem('INVALID_RACE_STORE', 500);
    }
    data.history = readHistory(data.history);
    configure(await store.read('secrets'));
    if (pending) pending.cloudBaseUrl = cloudUrl(pending.cloudBaseUrl);
    if (data.pendingCloudAbortRoundId) {
      data.pendingCloudAbortUrl = cloudUrl(data.pendingCloudAbortUrl) || credentials.url || undefined;
    }
    if (closed) return;
    const saved = data.lastSnapshot;
    config = saved ?? {};
    const raw = saved ?? core.getAdminSnapshot(now());
    const { abortReason: nextAbortReason, ...publicSnapshot } = sanitize(raw, config);
    abortReason = nextAbortReason;
    view = { sourceMode: data.sourceMode, fallbackMode: data.fallbackMode, connected: data.sourceMode === 'local-sim',
      ...publicSnapshot, lastCue: null };
    telemetry = { ...defaults.telemetry };
    if (data.sourceMode === 'cloud') {
      schedule(Boolean(data.pendingCloudAbortRoundId || pending));
      bgAbort = new AbortController();
      await refresh(undefined, false, { signal: bgAbort.signal, attach: true }).catch(() => {});
      bgAbort = null;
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
      if (typeof body[key] !== 'string' || !/^[!-~]{6,4096}$/.test(body[key]) || new Set(body[key]).size < 3) {
        throw problem('INVALID_CREDENTIAL');
      }
      patch[key] = body[key];
    }
    const originChanged = Boolean(patch.cloudBaseUrl && credentials.url && patch.cloudBaseUrl !== credentials.url);
    const clearedBearer = originChanged && !Object.hasOwn(patch, 'adminBearerSecret');
    if (clearedBearer) patch.adminBearerSecret = '';
    const clearAbort = body.clearPendingCloudAbort === true;
    const clearRound = clearAbort || body.clearPendingCloudRound === true;
    const url = patch.cloudBaseUrl;
    const target = data.pendingCloudAbortUrl || credentials.url;
    if (url && data.pendingCloudAbortRoundId && url !== target && !clearAbort) {
      throw problem('PENDING_CLOUD_ABORT', 409);
    }
    if (url && data.pendingCloudRound && url !== data.pendingCloudRound.cloudBaseUrl && !clearRound) {
      throw problem('PENDING_CLOUD_ROUND', 409);
    }
    if (unfinished(view.state) && data.sourceMode === 'cloud' && url && url !== credentials.url &&
        !(data.pendingCloudAbortRoundId && url === target) &&
        !(clearAbort && !view.connected && data.pendingCloudAbortRoundId === view.roundId)) {
      throw problem('ROUND_ACTIVE', 409);
    }
    await store.withLock(async () => {
      if ((clearAbort && data.pendingCloudAbortRoundId) || (clearRound && data.pendingCloudRound)) {
        await clearPending(body.actor, 'operator_cleared', clearAbort);
      }
      const secrets = { ...await store.read('secrets'), ...patch };
      await store.write('secrets', secrets);
      configure(secrets);
      await store.audit('RACE_CLOUD_CONFIG', body.actor, {
        updated: Object.keys(patch).length, ...(clearedBearer && { clearedBearer: true }),
      });
    });
    if (data.sourceMode === 'cloud') {
      if (configured()) await refresh(body.actor, true, { attach: true });
      else await disconnected(false);
    }
    return getAdminState();
  }

  function markAbort(saved) {
    if (unfinished(view.state)) {
      saved.pendingCloudAbortRoundId = view.roundId;
      saved.pendingCloudAbortUrl = (data.pendingCloudAbortRoundId === view.roundId && data.pendingCloudAbortUrl) || credentials.url;
    } else {
      saved.pendingCloudAbortRoundId = data.pendingCloudRound.roundId;
      saved.pendingCloudAbortUrl = data.pendingCloudRound.cloudBaseUrl;
    }
    delete saved.pendingCloudRound;
  }

  async function source(sourceMode, actor, force = false) {
    if (!['local-sim', 'cloud'].includes(sourceMode)) throw problem('INVALID_SOURCE_MODE');
    if (data.sourceMode === sourceMode) {
      if (sourceMode === 'cloud') await refresh(actor, true);
      return getAdminState();
    }
    const forced = force === true && data.sourceMode === 'cloud' && !view.connected &&
      (unfinished(view.state) || Boolean(data.pendingCloudRound));
    if (!forced && data.sourceMode === 'cloud' && data.pendingCloudRound) await refresh(actor, true);
    if (unfinished(view.state) && !forced) throw problem('ROUND_ACTIVE', 409);
    if (sourceMode === 'cloud') {
      if (data.pendingCloudRound && data.pendingCloudRound.cloudBaseUrl !== credentials.url) {
        throw problem('PENDING_CLOUD_ROUND', 409);
      }
      await reconcilePendingCloudAbort(actor);
    }
    const nextData = { ...data, sourceMode, fallbackMode: 'none' };
    if (forced) markAbort(nextData);
    const abandonedRoundId = nextData.pendingCloudAbortRoundId;
    const nextCore = new RaceCore();
    const raw = sourceMode === 'cloud' ? await cloud('snapshot') : nextCore.getAdminSnapshot(now());
    await accept(raw, actor, { nextData, nextCore, nextConfig: {}, attach: true });
    await store.audit('RACE_SOURCE', actor, { sourceMode, ...(forced && { forced: true, abandonedRoundId }) });
    return getAdminState();
  }

  async function populate({ perTeam = 20, autoTap: tap = true, actor }) {
    if (data.sourceMode !== 'local-sim' || core.state !== 'LOBBY') throw problem('INVALID_STATE', 409);
    if (!count(perTeam) || perTeam > 1000 || typeof tap !== 'boolean') throw problem('INVALID_CONFIG');
    const nextCore = copyCore();
    nextCore.seats.clear();
    const time = now();
    for (const team of TEAM_IDS) {
      for (let i = 0; i < perTeam; i++) {
        const nonce = 'sim_' + team + '_' + i;
        nextCore.claimSeat(nonce, team, 1, time);
        nextCore.seats.get(nonce).jitter = Math.random();
      }
    }
    nextCore.telemetry.wsAccepted += nextCore.seats.size;
    nextCore.telemetry.connectedSockets = nextCore.seats.size;
    await refresh(actor, true, { nextCore, nextTap: tap });
    return getAdminState();
  }

  async function command(name, body) {
    const { actor, opId = randomUUID() } = body;
    if (typeof opId !== 'string' || !/^[\w.:-]{1,128}$/.test(opId)) throw problem('INVALID_OP');
    const saved = operations.get(opId);
    const isCloud = data.sourceMode === 'cloud';
    const creating = name === 'round';
    const options = creating ? roundOptions(body, opId) : null;
    if (isCloud && !saved && (data.pendingCloudRound || (creating && data.pendingCloudAbortRoundId))) {
      await refresh(actor, true);
    }
    const args = options ??
      { roundId: body.roundId === undefined ? (saved ? saved.roundId : view.roundId) : body.roundId };
    const key = JSON.stringify([data.sourceMode, name, args]);
    if (saved) {
      if (saved.key !== key) throw problem('OP_ID_REUSED', 409);
      return { ...getAdminState(), opId, replayed: true };
    }
    if (['publish', 'countdown'].includes(name) && isCloud && data.pendingCloudAbortRoundId &&
        args.roundId === data.pendingCloudAbortRoundId) {
      throw problem('INVALID_STATE', 409);
    }
    if (!creating && args.roundId !== view.roundId) throw problem('ROUND_MISMATCH', 409);
    if (name === 'round' && data.history.some(h => h.roundId === args.roundId && h.sourceMode === data.sourceMode)) {
      throw problem('ROUND_ID_REUSED', 409);
    }
    const changesConfig = creating || name === 'reset';
    const staged = changesConfig ? { clearFallback: true, nextConfig: args } : {};
    if (isCloud) {
      if (!configured()) throw problem('CLOUD_NOT_CONFIGURED', 409);
      if (creating) await persistPendingCloudRound({ roundId: args.roundId, opId, cloudBaseUrl: credentials.url });
      const payload = { opId, ...args };
      for (let attempt = 1; ; attempt++) {
        try {
          await cloud(name, payload);
          break;
        } catch (err) {
          if (!closed && attempt === 1 && err.status === 502) continue;
          if (!closed && (err.status === 409 || (attempt === 1 && err.status === 401))) {
            if (creating) await persistPendingCloudRound(null);
          } else await disconnected(true);
          throw err;
        }
      }
    } else {
      const time = now();
      const nextCore = copyCore();
      staged.nextCore = nextCore;
      simulateRoundTraffic(nextCore, time, autoTap);
      const result = {
        round: () => nextCore.createRound(args),
        countdown: () => nextCore.startCountdown(time), publish: () => nextCore.publish(),
        abort: () => nextCore.abort(), reset: () => nextCore.reset(),
      }[name]();
      if (!result.ok) throw problem(result.code, 409);
    }
    await refresh(actor, true, staged);
    operations.set(opId, { key, roundId: args.roundId });
    return { ...getAdminState(), opId };
  }

  async function fallback(mode, actor, abortActive, { expectedRoundId, expectedPendingRoundId }) {
    if (!fallbacks.includes(mode)) throw problem('INVALID_FALLBACK');
    for (const id of [expectedRoundId, expectedPendingRoundId]) {
      if (id !== undefined && id !== null && !validRound(id)) throw problem('INVALID_ROUND');
    }
    if ((expectedRoundId !== undefined && expectedRoundId !== (view.roundId ?? null)) ||
        (expectedPendingRoundId !== undefined && expectedPendingRoundId !== (data.pendingCloudRound?.roundId ?? null))) {
      throw problem('ROUND_MISMATCH', 409);
    }
    const needsAbort = mode !== 'none' && (unfinished(view.state) || Boolean(data.pendingCloudRound));
    if (needsAbort && abortActive !== true) throw problem('ROUND_ACTIVE', 409);
    if (needsAbort && data.sourceMode === 'local-sim') await command('abort', { actor });
    const saved = { ...data, fallbackMode: mode };
    if (needsAbort && data.sourceMode === 'cloud') markAbort(saved);
    const pending = data.sourceMode === 'cloud' && saved.pendingCloudAbortRoundId;
    await store.withLock(async () => {
      await store.write('race', saved);
      data = saved;
      view = { ...view, fallbackMode: mode, ...(pending && { connected: false }), lastCue: null };
      await store.audit('RACE_FALLBACK', actor, {
        fallbackMode: mode, roundId: pending || view.roundId,
        ...(pending && { pendingCloudAbortRoundId: pending,
          ...(saved.pendingCloudAbortUrl && { pendingCloudAbortUrl: saved.pendingCloudAbortUrl }) }),
      });
      await onProjection(getPublicRaceView());
    });
    if (pending && !closed) {
      schedule(true);
      scheduleImmediateRefresh();
    }
    return getAdminState();
  }

  function operate(fn) {
    bgAbort?.abort();
    return run(fn);
  }

  return {
    ready, getPublicRaceView, getAdminState,
    updateCloudConfig: body => operate(() => updateCloudConfig(body)),
    setSourceMode: (mode, actor, force = false) => operate(() => source(mode, actor, force)),
    createRound: (body = {}) => operate(() => command('round', body)),
    populate: (body = {}) => operate(() => populate(body)),
    startCountdown: (body = {}) => operate(() => command('countdown', body)),
    publish: (body = {}) => operate(() => command('publish', body)),
    abort: (body = {}) => operate(() => command('abort', body)),
    reset: (body = {}) => operate(() => command('reset', body)),
    setFallbackMode(mode, actor, abortActive = false, options = {}) {
      if (mode && typeof mode === 'object') {
        options = mode;
        ({ fallbackMode: mode, actor, abortActive } = options);
      } else if (abortActive && typeof abortActive === 'object') {
        options = abortActive;
        abortActive = options.abortActive;
      }
      const { expectedRoundId, expectedPendingRoundId } = options;
      return operate(() => fallback(mode, actor, abortActive, { expectedRoundId, expectedPendingRoundId }));
    },
    refresh: () => operate(refresh),
    close() {
      closed = true;
      cancel();
      stop.abort();
      return tail.finally(() => cancel());
    },
  };
}
