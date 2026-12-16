import express from 'express';
import { fileURLToPath } from 'node:url';
import { createStore, defaults, problem } from './store.mjs';
import { createRosterService, findParticipant, hasCloudConfig } from './rosterService.mjs';
import { renderBlankSparesHtml, renderPrintSheetHtml, renderSingleCardHtml, validateConfig } from './cardRenderer.mjs';

const configFields = Object.keys(defaults);
const selectConfig = obj => Object.fromEntries(configFields.filter(k => Object.hasOwn(obj, k)).map(k => [k, obj[k]]));

export function createInteractionApp({ dataDir, store = createStore(dataDir), cloudAdminClient, registerRoutes } = {}) {
  const app = express();
  const api = express.Router();
  const service = createRosterService({ store, cloudAdminClient });
  app.locals.store = store;
  app.locals.rosterService = service;
  app.disable('x-powered-by');
  app.use(async (req, res, next) => {
    res.set({
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    });
    const host = req.get('host');
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) ||
        (req.get('origin') && req.get('origin') !== 'http://' + host)) throw problem('LOCAL_ONLY', 403);
    await store.ready;
    next();
  });
  app.use('/api/interaction', api);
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
    const participants = roster.participants.filter(p => (!team || p.teamId === team) && (!table || p.tableNo === table));
    participants.sort((a, b) => a.tableNo.localeCompare(b.tableNo, 'en', { numeric: true }));
    res.send(await renderPrintSheetHtml(participants, await store.read('config'),
      (await store.read('secrets')).playerHmacSecret, Number(pageSize ?? 4)));
  });
  api.get('/cards/reissue/:gameCode', async (req, res) => {
    const p = findParticipant(await store.read('roster'), req.params);
    if (!p.lastReissueOpId && !p.walkIn && !p.pendingReissue) throw problem('REISSUE_NOT_ACKED', 409);
    res.send(await renderSingleCardHtml(p, await store.read('config'), (await store.read('secrets')).playerHmacSecret));
  });

  registerRoutes?.(api, { store, service });
  app.use(express.static(fileURLToPath(new URL('../web/', import.meta.url)), { cacheControl: false }));
  app.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status || 500;
    const error = status === 413 ? 'BODY_TOO_LARGE' : status >= 500 ? 'INTERNAL_ERROR' :
      err.expose || !err.code ? 'INVALID_REQUEST' : err.code;
    res.status(status).json({ ok: false, error, code: error });
  });
  return app;
}
