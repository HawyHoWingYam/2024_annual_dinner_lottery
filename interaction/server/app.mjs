import express from 'express';
import { createDownloadsWatcher } from './downloadsWatcher.mjs';
import { createQuizService } from './quizService.mjs';
import { createRaceService } from './raceService.mjs';
import { createAudioService } from './audioService.mjs';
import audioManifest from '../audio/manifest.json' with { type: 'json' };
import { fileURLToPath } from 'node:url';
import { createStore, defaults, problem } from './store.mjs';
import { createRosterService, findParticipant, hasCloudConfig } from './rosterService.mjs';
import { renderBlankSparesHtml, renderPrintSheetHtml, renderSingleCardHtml, validateConfig } from './cardRenderer.mjs';

const configFields = Object.keys(defaults);
let gsapUrl;
try {
  gsapUrl = import.meta.resolve('gsap/dist/gsap.min.js');
} catch {
  gsapUrl = new URL('../node_modules/gsap/dist/gsap.min.js', import.meta.url);
}
const selectConfig = obj => Object.fromEntries(configFields.filter(k => Object.hasOwn(obj, k)).map(k => [k, obj[k]]));

export function createInteractionApp({
  dataDir, store = createStore(dataDir), cloudAdminClient, registerRoutes, watcherOptions, raceOptions, quizOptions,
  maxSseClients = 32, maxSseBufferedBytes = 256 * 1024,
} = {}) {
  const app = express();
  const api = express.Router();
  const service = createRosterService({ store, cloudAdminClient });
  app.locals.store = store;
  app.locals.rosterService = service;
  const sseClientLimit = Number.isSafeInteger(maxSseClients) && maxSseClients > 0 ? maxSseClients : 32;
  const sseBufferLimit = Number.isSafeInteger(maxSseBufferedBytes) && maxSseBufferedBytes > 0 ? maxSseBufferedBytes : 256 * 1024;
  const clients = new Set();
  const backpressured = new WeakSet();
  const cleanups = new WeakMap();
  const bufferedBytes = client => Math.max(client.writableLength || 0, client.socket?.writableLength || 0);
  const isDead = client => Boolean(client.writableEnded || client.destroyed || client.closed);
  function onDrain() {
    backpressured.delete(this);
  }
  function evict(client, { destroy = true } = {}) {
    cleanups.get(client)?.();
    cleanups.delete(client);
    clients.delete(client);
    backpressured.delete(client);
    if (destroy && !client.destroyed) client.destroy();
  }
  function pruneDeadClients() {
    for (const client of [...clients]) {
      if (isDead(client)) evict(client, { destroy: false });
    }
  }
  function send(client, message) {
    if (isDead(client)) return evict(client, { destroy: false });
    const bytes = Buffer.byteLength(message);
    if (backpressured.has(client) || bufferedBytes(client) + bytes > sseBufferLimit) return evict(client);
    try {
      if (client.write(message) === false) {
        if (bufferedBytes(client) > sseBufferLimit) return evict(client);
        backpressured.add(client);
        client.once('drain', onDrain);
      }
    } catch {
      evict(client);
    }
  }
  function broadcast(message) {
    for (const client of [...clients]) send(client, message);
  }
  const event = snapshot => 'event: projection\ndata: ' + JSON.stringify(snapshot) + '\n\n';
  function snapshotWithLiveState(snapshot, { raceView, audioView } = {}) {
    return { ...snapshot, race: raceView ?? race.getPublicRaceView(), audio: audioView ?? audio.getPublicAudioView() };
  }
  let lastSafeQuizSnapshot = null;
  const fallbackQuizProjection = Object.freeze({
    stageView: 'standby', rankingLocked: false,
    settingsSummary: { questionCount: 6, sessionBlocks: 1, speedWeight: 15, rankMode: 'weighted', topN: 50, prizeCount: 3 },
    stats: { totalValid: 0, qualifiedCount: 0, cutoffRank: null, cutoffScoreDisplay: null },
    top10: [], winners: [],
  });
  async function projection(overrides) {
    lastSafeQuizSnapshot = await quiz.getPublicProjectionState();
    return snapshotWithLiveState(lastSafeQuizSnapshot, overrides);
  }
  function broadcastAudioStop(audioView) {
    if (!clients.size) return;
    const snapshot = quiz.getCachedProjectionState() ?? lastSafeQuizSnapshot ?? fallbackQuizProjection;
    broadcast(event(snapshotWithLiveState(snapshot, { audioView })));
  }
  async function broadcastProjection(overrides) {
    if (clients.size) broadcast(event(await projection(overrides)));
  }
  const audio = createAudioService({ store, onStop: broadcastAudioStop,
    onProjection: audioView => broadcastProjection({ audioView }) });
  app.locals.audioService = audio;
  const quiz = createQuizService({
    ...quizOptions, store, watcherStatus: () => watcher.status(),
    onProjection(snapshot) {
      lastSafeQuizSnapshot = snapshot;
      if (clients.size) broadcast(event(snapshotWithLiveState(snapshot)));
    },
  });
  const race = createRaceService({
    ...raceOptions, store,
    onProjection: raceView => broadcastProjection({ raceView }),
  });
  app.locals.raceService = race;
  const watcher = createDownloadsWatcher({
    ...watcherOptions,
    hasImported: async sha256 => (await store.read('quiz')).importedHashes.includes(sha256),
    onFileReady: file => quiz.importXlsx({ ...file, source: 'watcher', actor: 'Downloads' }),
  });
  app.locals.quizService = quiz;
  app.locals.downloadsWatcher = watcher;
  let closing;
  let isClosing = false;
  const heartbeat = setInterval(() => {
    broadcast(': keepalive\n\n');
  }, 15000);
  heartbeat.unref();
  app.locals.close = () => {
    isClosing = true;
    if (closing) return closing;
    clearInterval(heartbeat);
    for (const client of [...clients]) {
      evict(client, { destroy: false });
      client.end();
    }
    closing = Promise.all([watcher.stop(), race.close()]);
    return closing;
  };
  // A live event stream would otherwise keep server.close() waiting indefinitely.
  const listen = app.listen.bind(app);
  app.listen = (...args) => {
    const server = listen(...args);
    const close = server.close.bind(server);
    server.close = callback => {
      app.locals.close();
      return close(callback);
    };
    return server;
  };
  app.disable('x-powered-by');
  app.use(async (req, res, next) => {
    const printStyles = req.path.startsWith('/api/interaction/cards/') ? "style-src 'self' 'unsafe-inline'; " : '';
    res.set({
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; " + printStyles +
        "form-action 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    });
    const host = req.get('host');
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) ||
        (req.get('origin') && req.get('origin') !== 'http://' + host)) throw problem('LOCAL_ONLY', 403);
    await Promise.all([race.ready, audio.ready]);
    next();
  });
  app.get('/favicon.ico', (req, res) => res.status(204).end());
  app.use('/api/interaction', api);
  api.use('/quiz/import', express.json({ limit: '15mb' }));
  api.use(express.json({ limit: '5mb' }));
  api.use((req, res, next) => {
    if (['POST', 'PUT'].includes(req.method)) {
      if (!req.is('application/json') || !req.body || Array.isArray(req.body)) throw problem('JSON_REQUIRED');
    }
    next();
  });

  async function settings(includeConfig) {
    const secrets = await store.read('secrets');
    return { ...(includeConfig ? selectConfig(await store.read('config')) : {}),
      hasCloudConfig: hasCloudConfig(secrets), hasHmacSecret: Boolean(secrets.playerHmacSecret) };
  }
  api.get('/health', async (req, res) => res.json({ ok: true, ...await settings(false) }));
  api.get('/config', async (req, res) => res.json(await settings(true)));
  api.put('/config', async (req, res) => {
    await store.withLock(async () => {
      const config = { ...defaults, ...selectConfig(await store.read('config')), ...selectConfig(req.body) };
      validateConfig(config);
      await store.write('config', config);
      await store.audit('CONFIG_UPDATE', req.body.actor, { fields: Object.keys(selectConfig(req.body)) });
    });
    res.json(await settings(true));
  });

  api.post('/roster/import', async (req, res) => {
    const { participantsCsv, useFormalSnapshot, seatingCsv, teamMapCsv, actor } = req.body;
    res.json(await service.importRoster({ participantsCsvText: participantsCsv, useFormalSnapshot,
      seatingCsvText: seatingCsv, teamMapCsvText: teamMapCsv, actor }));
  });
  api.post('/roster/lock', async (req, res) => res.json(await service.lockRoster(req.body)));
  api.get('/roster/summary', async (req, res) => res.json(await service.summary()));
  api.get('/roster/search', async (req, res) => res.json({ participants: await service.searchParticipants(req.query.q) }));
  api.post('/checkin', async (req, res) => res.json({ participant: await service.checkIn(req.body) }));
  api.post('/walkin', async (req, res) => res.json({ participant: await service.registerWalkIn(req.body) }));
  api.post('/reissue', async (req, res) => res.json(await service.reissueCard(req.body)));

  api.get('/cards/spares', async (req, res) => {
    res.send(await renderBlankSparesHtml(Number(req.query.count ?? 25), await store.read('config')));
  });
  api.get('/cards/print', async (req, res) => {
    const { team, table, pageSize } = req.query;
    const roster = await store.read('roster');
    if (roster.locked !== true) throw problem('ROSTER_NOT_LOCKED', 409);
    const participants = roster.participants.filter(p => (!team || p.teamId === team) && (!table || p.tableNo === table));
    participants.sort((a, b) => a.tableNo.localeCompare(b.tableNo, 'en', { numeric: true }));
    res.send(await renderPrintSheetHtml(participants, await store.read('config'),
      (await store.read('secrets')).playerHmacSecret, Number(pageSize ?? 4)));
  });
  api.get('/cards/reissue/:gameCode', async (req, res) => {
    const p = findParticipant(await store.read('roster'), req.params);
    if (p.pendingReissue) throw problem('PENDING_CLOUD_REVOKE', 409);
    if (!p.lastReissueOpId && !p.walkIn) throw problem('REISSUE_NOT_ACKED', 409);
    res.send(await renderSingleCardHtml(p, await store.read('config'), (await store.read('secrets')).playerHmacSecret));
  });

  api.get(['/quiz', '/quiz/state'], async (req, res) => res.json(await quiz.getAdminState()));
  api.put('/quiz/settings', async (req, res) => res.json(await quiz.updateSettings(req.body, req.body.actor)));
  api.post(['/quiz/settings/lock', '/quiz/lock-settings'], async (req, res) =>
    res.json(await quiz.lockSettings(req.body.actor)));
  api.post('/quiz/import', async (req, res) => {
    const { fileName, base64, bufferBase64, actor } = req.body;
    const data = base64 ?? bufferBase64;
    if (typeof data !== 'string' || (fileName != null && typeof fileName !== 'string')) throw problem('INVALID_REQUEST');
    res.json(await quiz.importXlsx({ buffer: Buffer.from(data, 'base64'), fileName, actor }));
  });
  api.post(['/quiz/ranking/lock', '/quiz/lock-ranking'], async (req, res) => {
    const result = Object.hasOwn(req.body, 'expectedPoolRevision')
      ? await quiz.lockRanking(req.body.actor, req.body.expectedSha256, req.body.expectedPoolRevision)
      : await quiz.lockRanking(req.body.actor, req.body.expectedSha256);
    await watcher.stop();
    res.json({ ...result, watcherStatus: watcher.status() });
  });
  api.post('/quiz/draw', async (req, res) => res.json(await quiz.drawWinners(req.body)));
  api.post('/quiz/claim', async (req, res) => res.json(await quiz.claimPrize(req.body)));
  api.post(['/quiz/stage', '/quiz/stage-view'], async (req, res) =>
    res.json(await quiz.setStageView(req.body.view, req.body.actor)));
  api.get('/quiz/watcher/status', (req, res) => res.json(watcher.status()));
  api.post('/quiz/watcher/start', async (req, res) => {
    const state = await store.read('quiz');
    if (isClosing || closing || state.rankingLocked) throw problem('QUIZ_RANKING_LOCKED', 409);
    res.json(await watcher.start(req.body.dirPath ?? req.body.downloadsDir ?? state.settings.downloadsDir));
  });
  api.post('/quiz/watcher/stop', async (req, res) => res.json(await watcher.stop()));
  api.post('/quiz/watcher/scan', async (req, res) => res.json(await watcher.scanNow()));
  app.get('/vendor/gsap.min.js', (req, res) => {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.sendFile(fileURLToPath(gsapUrl));
  });
  api.get('/audio/state', (req, res) => res.json(audio.getAdminState()));
  api.put('/audio/settings', async (req, res) => res.json(await audio.updateSettings(req.body)));
  api.post('/audio/stop', async (req, res) => res.json(await audio.stopAll(req.body.actor, req.body.mute)));
  api.post('/audio/cue', async (req, res) => res.json(await audio.triggerCue(req.body)));
  api.get('/audio/clip/:cueId', async (req, res) => {
    const canReadRange = typeof audio.readClipRange === 'function';
    const clip = canReadRange
      ? await audio.readClipRange(req.params.cueId, req.get('range'))
      : audio.resolveClip(req.params.cueId);
    if (!clip) {
      const known = audioManifest.some(cue => cue.id === req.params.cueId);
      throw problem(known ? 'CLIP_NOT_RECORDED' : 'CLIP_NOT_FOUND', 404);
    }
    if (!canReadRange) return res.type(clip.contentType).sendFile(clip.filePath, { cacheControl: false });
    if (clip.status === 416) {
      const code = clip.code || 'RANGE_NOT_SATISFIABLE';
      res.set('Content-Range', clip.contentRange);
      return res.status(416).json({ ok: false, error: code, code });
    }
    res.status(clip.status)
      .set('Accept-Ranges', 'bytes')
      .set('Content-Type', clip.contentType)
      .set('Content-Length', String(clip.length));
    if (clip.contentRange) res.set('Content-Range', clip.contentRange);
    res.end(req.method === 'HEAD' ? undefined : clip.bytes);
  });
  api.get('/race/state', (req, res) => res.json(race.getAdminState()));
  api.put('/race/cloud-config', async (req, res) => res.json(await race.updateCloudConfig(req.body)));
  api.post('/race/source-mode', async (req, res) =>
    res.json(await race.setSourceMode(req.body.sourceMode, req.body.actor, req.body.force === true)));
  for (const [path, method] of Object.entries({
    round: 'createRound', 'sim-populate': 'populate', publish: 'publish', abort: 'abort', reset: 'reset',
  })) {
    api.post('/race/' + path, async (req, res) => res.json(await race[method](req.body)));
  }
  api.post('/race/countdown', async (req, res) => {
    const result = await race.startCountdown(req.body);
    if (!result.replayed && req.body.switchStage !== false) await quiz.setStageView('race', req.body.actor);
    res.json(result);
  });
  api.post('/race/fallback', async (req, res) => {
    const { fallbackMode, actor, abortActive } = req.body;
    const options = {};
    if (Object.hasOwn(req.body, 'expectedRoundId')) options.expectedRoundId = req.body.expectedRoundId;
    if (Object.hasOwn(req.body, 'expectedPendingRoundId')) options.expectedPendingRoundId = req.body.expectedPendingRoundId;
    const result = Object.keys(options).length
      ? await race.setFallbackMode(fallbackMode, actor, abortActive, options)
      : await race.setFallbackMode(fallbackMode, actor, abortActive);
    if (fallbackMode !== 'none') await quiz.setStageView('race', actor);
    res.json(result);
  });
  api.get('/public/projection', async (req, res) => res.json(await projection()));
  api.get('/events', async (req, res) => {
    // Serialize registration with writes so an older initial snapshot cannot replace a live update.
    if (isDead(res)) return;
    if (isClosing) return res.end();
    await store.withLock(async () => {
      if (isDead(res)) return;
      if (isClosing) return res.end();
      pruneDeadClients();
      if (clients.size >= sseClientLimit) {
        res.set('Retry-After', '5');
        return res.status(503).json({ ok: false, error: 'TOO_MANY_CLIENTS', code: 'TOO_MANY_CLIENTS' });
      }
      const snapshot = await projection();
      if (isDead(res)) return;
      if (isClosing) return res.end();
      res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
      const disconnect = () => evict(res, { destroy: false });
      res.once('close', disconnect);
      res.once('error', disconnect);
      cleanups.set(res, () => {
        res.off('close', disconnect);
        res.off('error', disconnect);
        res.off('drain', onDrain);
      });
      clients.add(res);
      send(res, event(snapshot));
    });
  });

  registerRoutes?.(api, { store, service, quiz, race, audio });
  app.use(express.static(fileURLToPath(new URL('../web/', import.meta.url)), { cacheControl: false }));
  app.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status || 500;
    const error = status === 413 ? 'BODY_TOO_LARGE' : status >= 500 ? 'INTERNAL_ERROR' :
      err.expose || !err.code ? 'INVALID_REQUEST' : err.code;
    const reason = status >= 400 && status < 500 && status !== 413 && !err.expose &&
      typeof err.reason === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(err.reason) && err.reason;
    res.status(status).json({ ok: false, error, code: error, ...(reason && { reason }) });
  });
  return app;
}
