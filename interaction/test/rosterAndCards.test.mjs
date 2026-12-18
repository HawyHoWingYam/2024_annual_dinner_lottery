import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, verify } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import QRCode from 'qrcode';
import { parse } from 'csv-parse/sync';
import { TEAM_IDS, verifySeatToken } from '../cloud/src/hmac.js';
import { isValidDammCode, formatGroupedCode } from '../src/scoring/codeCheck.js';
import { createInteractionApp } from '../server/app.mjs';
import { createStore, resolveDataDir, writeJsonAtomic, defaults } from '../server/store.mjs';
import { createRosterService, hasCloudConfig } from '../server/rosterService.mjs';
import { createRaceService } from '../server/raceService.mjs';
import { assertSafeCardOutput, renderPortal, renderSingleCardHtml } from '../server/cardRenderer.mjs';
import { createBackup, verifyBackup, purgeData } from '../scripts/interactionBackup.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const formal = path.join(root, 'server/data/participants.csv');
const fixture = {
  participantsCsv: '\uFEFFticket_no,participant_id,name,department,group,role,eligible\n' +
    TEAM_IDS.map((id, i) => 'TKT-' + i + ',FFT-' + i + ',' + (i < 2 ? '阿文' : 'Amy ' + i) +
      ',Store ' + i + ',hidden,' + (i === 1 ? ' guest , n ' : 'FT, y ')).join('\n'),
  seatingCsv: 'participant_id,table_no\n' + TEAM_IDS.map((id, i) => 'FFT-' + i + ',' + (i + 1)).join('\n'),
  teamMapCsv: 'table_no,team_id\n' + TEAM_IDS.map((id, i) => (i + 1) + ',' + id).join('\n'),
};
const input = { participantsCsvText: fixture.participantsCsv, seatingCsvText: fixture.seatingCsv, teamMapCsvText: fixture.teamMapCsv };

async function setup(t, cloudAdminClient) {
  const dir = await mkdtemp(path.join(tmpdir(), 'interaction-u5-'));
  const cleanups = [];
  t.after(async () => {
    let firstError;
    try {
      for (const fn of cleanups.reverse()) {
        try {
          await fn();
        } catch (err) {
          firstError ??= err;
        }
      }
    } finally {
      t.mock.reset();
      await rm(dir, { recursive: true, force: true });
    }
    if (firstError) throw firstError;
  });
  const store = createStore(path.join(dir, 'data'));
  await store.ready;
  return { dir, store, service: createRosterService({ store, cloudAdminClient }), onCleanup: fn => cleanups.push(fn) };
}

async function http(t, options, onCleanup) {
  const app = createInteractionApp(options);
  const server = app.listen(0, '127.0.0.1');
  const teardown = async () => {
    await Promise.all([
      new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
      app.locals.close?.(),
    ]);
  };
  if (onCleanup) onCleanup(teardown);
  else t.after(teardown);
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return async (url, body, status = 200, method = 'POST', headers = {}) => {
    const res = await fetch(origin + (url.startsWith('/') ? url : '/api/interaction/' + url),
      body === undefined ? {} : { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const text = await res.text();
    assert.equal(res.status, status, url + ' ' + text.slice(0, 100));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return res.headers.get('content-type').includes('application/json') ? JSON.parse(text) : text;
  };
}

test('outsideRepo stops at a missing filesystem root', () => {
  // Isolate the filesystem mock and bound the run even if the synchronous loop regresses.
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    import { outsideRepo } from './interaction/server/store.mjs';

    const input = process.platform === 'win32' ? 'Z:/backup/dir' : '/backup/dir';
    let lastPath;
    fs.lstatSync = file => {
      lastPath = file;
      throw Object.assign(new Error('missing drive'), { code: 'ENOENT' });
    };
    syncBuiltinESMExports();
    assert.throws(() => outsideRepo(input), { code: 'PATH_ROOT_MISSING' });
    assert.equal(lastPath, path.parse(path.resolve(input)).root);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root, timeout: 5000, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
  });
});

test('storage stays outside the repository, recovers the queue and retains the prior JSON', async t => {
  for (const dir of ['', '.git', 'docs', 'product/dist', 'interaction', 'server/cache', 'server/data']) {
    assert.throws(() => resolveDataDir(path.join(root, dir)), /PATH_INSIDE_REPO/);
  }
  const { store } = await setup(t);
  const secret = (await store.read('secrets')).playerHmacSecret;
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.deepEqual(await store.read('config'), defaults);
  await assert.rejects(store.withLock(() => { throw Error('simulated'); }), /simulated/);
  await store.withLock(() => store.write('config', { ...defaults, eventTitle: '新活動' }));
  assert.deepEqual(JSON.parse(await readFile(path.join(store.dir, 'config.json.bak'))), defaults);
  const cycle = {};
  cycle.self = cycle;
  await assert.rejects(writeJsonAtomic(path.join(store.dir, 'config.json'), cycle));
  assert.equal((await store.read('config')).eventTitle, '新活動');
  assert.ok(!(await readdir(store.dir)).some(n => n.includes('.tmp')));
  const restart = createStore(store.dir);
  await restart.ready;
  assert.equal((await restart.read('secrets')).playerHmacSecret, secret);
});

test('anomalies survive restart, invalid imports are rejected and force is audited', async t => {
  const { store, service } = await setup(t);
  for (const key of Object.keys(input)) {
    await assert.rejects(service.importRoster({ ...input, [key]: 'bad,header\n1,2' }), /INVALID_HEADERS/);
  }
  const { validation: v } = await service.importRoster({
    participantsCsvText: fixture.participantsCsv + '\nTKT-7,FFT-1,Another,HR,x,FT,Y',
    seatingCsvText: fixture.seatingCsv.replace('FFT-2,3', 'unknown,3') + '\nFFT-0,1',
    teamMapCsvText: fixture.teamMapCsv.replace('2,orange', '2,pink') + '\n1,green',
  });
  assert.deepEqual(v.duplicateParticipantIds, ['FFT-1']);
  assert.deepEqual(v.duplicateSeatingIds, ['FFT-0']);
  assert.deepEqual(v.unknownSeatingParticipantIds, ['unknown']);
  assert.deepEqual(v.unseatedParticipantIds, ['FFT-2']);
  assert.deepEqual(v.unmappedTables, ['2']);
  assert.equal(v.invalidTeamMappings.length, 2);
  assert.equal(v.readyToLock, false);
  const restarted = createRosterService({ store: createStore(store.dir) });
  assert.deepEqual((await restarted.summary()).validation, v);
  await assert.rejects(service.lockRoster({ force: 'true' }), /ROSTER_NOT_READY/);
  await service.lockRoster({ force: true, actor: 'test' });
  assert.match(await readFile(path.join(store.dir, 'audit.ndjson'), 'utf8'), /ROSTER_LOCK.*test.*"force":true/);
});

test('formal snapshot assigns distinct Damm codes and nonces without retaining tickets or changing source', async t => {
  const { store, onCleanup } = await setup(t);
  const api = await http(t, { store }, onCleanup);
  const source = await readFile(formal);
  const ids = parse(source, { columns: true, bom: true, skip_empty_lines: true }).map(r => r.participant_id);
  const result = await api('roster/import', { useFormalSnapshot: true, teamMapCsv: fixture.teamMapCsv,
    seatingCsv: 'participant_id,table_no\n' + ids.map((id, i) => id + ',' + (i % 6 + 1)).join('\n') });
  assert.equal(result.sourceCsvSha256, createHash('sha256').update(source).digest('hex'));
  const { participants } = await store.read('roster');
  assert.equal(participants.length, ids.length);
  assert.ok(participants.every(p => isValidDammCode(p.gameCode) && /^[a-f0-9]{16}$/.test(p.seatNonce)));
  for (const key of ['gameCode', 'seatNonce']) assert.equal(new Set(participants.map(p => p[key])).size, ids.length);
  assert.doesNotMatch(JSON.stringify(participants), /ticket_no|TKT-|"role"|"group"/);
  assert.ok(result.validation.balanceSpread <= 1);
  await api('roster/lock', {});
  const sheets = await api('cards/print');
  assert.equal(sheets.match(/<svg/g).length, ids.length * 2);
  assert.equal(sheets.match(/class="sheet"/g).length, Math.ceil(ids.length / 4) * 2);
  assert.doesNotMatch(sheets, /FFT-|SPT-|GST-|TKT-|ticket_no|participant_id/);
  t.diagnostic('Rendered ' + ids.length + ' dual-sided cards in memory');
  await api('walkin', { name: 'New', tableNo: '1', teamId: 'red' });
  assert.deepEqual(await readFile(formal), source);
});

test('HTTP console, config allowlist, local origins, lock, check-in, search and walk-in', async t => {
  const { store, onCleanup } = await setup(t);
  const api = await http(t, { store, registerRoutes(router) { router.get('/future', (req, res) => res.json({ ok: true })); } }, onCleanup);
  assert.match(await api('/'), /名單與製卡.*報到與補發/);
  assert.match(await api('/console.js'), /重試撤銷/);
  assert.match(await api('/console.css'), /@media/);
  assert.deepEqual(await api('future'), { ok: true });
  const secrets = await store.read('secrets');
  assert.equal((await api('health')).hasHmacSecret, true);
  assert.equal((await api('config')).hasCloudConfig, false);
  await api('config', { portalBaseUrl: 'javascript:alert(1)' }, 400, 'PUT');
  await api('config', { mentiJoinUrl: 'https://evil.test' }, 400, 'PUT');
  await api('config', {}, 403, 'PUT', { Origin: 'https://evil.test' });
  const cfg = await api('config', { picsContact: '何小姐', playerHmacSecret: 'bad', adminBearerSecret: 'bad' }, 200, 'PUT');
  assert.equal(cfg.picsContact, '何小姐');
  assert.deepEqual(await store.read('secrets'), secrets);
  const { validation: v } = await api('roster/import', fixture);
  assert.equal(v.readyToLock, true);
  assert.equal(v.guestCount, 1);
  assert.equal(v.ineligibleCount, 1);
  assert.equal(v.balanceSpread, 0);
  assert.deepEqual(v.duplicateNames, [{ name: '阿文', count: 2, departments: ['Store 0', 'Store 1'] }]);
  for (const result of [cfg, await api('health'), await api('roster/summary')]) {
    assert.doesNotMatch(JSON.stringify(result), /playerHmacSecret|adminBearerSecret|cloudBaseUrl/);
    assert.ok(!JSON.stringify(result).includes(secrets.playerHmacSecret));
  }
  assert.equal((await api('roster/search?q=阿文')).participants.length, 2);
  const { participants: [p] } = await api('roster/search?q=stORE%200');
  assert.doesNotMatch(JSON.stringify(p), /TKT-|ticket_no|seatNonce|eligible|isGuest/);
  const gameCode = formatGroupedCode(p.gameCode);
  assert.deepEqual((await api('roster/search?q=' + encodeURIComponent(gameCode))).participants, [p]);
  const check = await api('checkin', { gameCode });
  const again = await api('checkin', { participantId: p.participantId });
  assert.equal(check.participant.checkedInAt, again.participant.checkedInAt);
  const old = await store.read('roster');
  await api('roster/import', fixture);
  assert.deepEqual(await store.read('roster'), old);
  assert.ok((await api('roster/lock', {})).lockedAt);
  assert.equal((await api('roster/import', fixture, 409)).error, 'ROSTER_LOCKED');
  await api('walkin', { name: 'Sam', tableNo: '1', teamId: 'green' }, 409);
  const info = await api('walkin', { name: 'Sam', tableNo: '1', teamId: 'red' });
  const newcomer = (await store.read('roster')).participants.at(-1);
  assert.match(newcomer.participantId, /^WALKIN-/);
  assert.ok(newcomer.walkIn && newcomer.isGuest && !newcomer.eligible);
  assert.equal(info.participant.gameCode, newcomer.gameCode);
  assert.equal((await api('roster/summary')).validation.teamCounts.red.count, 2);
  assert.match(await api('cards/reissue/' + newcomer.gameCode), /Sam/);
});

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Timed out waiting for roster operation')), 2000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function pauseRevoke(t) {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const requests = [];
  t.after(async () => {
    release.resolve({ ok: false });
    await bounded(Promise.allSettled(requests));
  });
  return {
    revokeSeat() {
      started.resolve();
      return release.promise;
    },
    start(service, opId) {
      const request = service.reissueCard({ participantId: 'FFT-0', opId });
      request.catch(() => {});
      requests.push(request);
      return request;
    },
    revokeStarted: started.promise, releaseRevoke: release.resolve,
  };
}

test('a stalled cloud revoke leaves the store available and duplicate reissues share one fetch', async t => {
  const gate = pauseRevoke(t);
  const { store, service, onCleanup } = await setup(t);
  await service.importRoster(input);
  const cloudBaseUrl = 'https://worker.example';
  await store.write('secrets', { ...await store.read('secrets'), cloudBaseUrl, adminBearerSecret: 'test' });
  const race = createRaceService({ store, onProjection: () => {} });
  onCleanup(() => race.close());
  await race.ready;
  let fetchCalls = 0;
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    fetchCalls++;
    assert.equal(url, cloudBaseUrl + '/api/admin/revoke');
    assert.equal(options.method, 'POST');
    return Response.json(await gate.revokeSeat());
  });

  try {
    const first = gate.start(service, 'hang-op');
    await bounded(gate.revokeStarted);
    assert.equal((await store.read('roster')).participants[0].pendingReissue.opId, 'hang-op');
    await bounded(race.setFallbackMode('menti-100-points', 'operator'));
    const checked = await bounded(service.checkIn({ participantId: 'FFT-0' }));
    assert.ok(checked.checkedInAt);
    await assert.rejects(bounded(service.reissueCard({ participantId: 'FFT-0', opId: 'other-op' })),
      { code: 'REISSUE_CONFLICT', status: 409 });
    const duplicate = gate.start(service, 'hang-op');
    // This queue barrier must pass even while the duplicate waits for the original ACK.
    await bounded(store.withLock(() => {}));
    assert.equal(fetchCalls, 1);
    gate.releaseRevoke({ ok: true, opId: 'hang-op', minVer: 2 });
    const [a, b] = await bounded(Promise.all([first, duplicate]));
    assert.equal(fetchCalls, 1);
    for (const result of [a, b]) {
      assert.equal(result.status, 'ACKED');
      assert.equal(result.tokenVersion, 2);
    }
    assert.notEqual(a, b);
    assert.notEqual(a.participant, b.participant);
    assert.equal(a.portalUrl, b.portalUrl);
    assert.equal((await store.read('roster')).participants[0].checkedInAt, checked.checkedInAt);
    assert.equal(race.getAdminState().fallbackMode, 'menti-100-points');
  } finally {
    fetchMock.mock.restore();
  }
});

test('a late revoke ACK cannot overwrite a replacement pending reissue', async t => {
  const gate = pauseRevoke(t);
  const { store, service } = await setup(t, gate);
  await service.importRoster(input);
  const first = gate.start(service, 'op-a');
  await bounded(gate.revokeStarted);
  await bounded(store.withLock(async () => {
    const roster = await store.read('roster');
    roster.participants[0].pendingReissue.opId = 'op-b';
    await store.write('roster', roster);
  }));
  gate.releaseRevoke({ ok: true, opId: 'op-a', minVer: 2 });
  await assert.rejects(bounded(first), { code: 'REISSUE_CONFLICT', status: 409 });
  const p = (await store.read('roster')).participants[0];
  assert.equal(p.pendingReissue.opId, 'op-b');
  assert.equal(p.tokenVersion, 1);
});

test('serialized simultaneous check-ins, identical ACK retries and repeat import retain credentials', async t => {
  let calls = 0;
  const { store, service } = await setup(t, { async revokeSeat(body) {
    calls++;
    return { ok: true, opId: body.opId, minVer: body.minVer };
  } });
  await service.importRoster(input);
  const before = (await store.read('roster')).participants;
  const issue = () => service.reissueCard({ participantId: 'FFT-0', opId: 'same' });
  const [a, b] = await Promise.all([issue(), issue(), ...before.map(p => service.checkIn(p))]);
  assert.equal(a.portalUrl, b.portalUrl);
  assert.equal(calls, 1);
  await service.importRoster({ ...input, participantsCsvText: fixture.participantsCsv.replace('Store 0', 'New Dept') });
  const after = (await store.read('roster')).participants;
  assert.ok(after.every((p, i) => p.checkedInAt && p.gameCode === before[i].gameCode && p.seatNonce === before[i].seatNonce));
  assert.equal(after[0].department, 'New Dept');
  assert.equal(after[0].tokenVersion, 2);
});

test('only the latest completed reissue can be replayed, including after restart', async t => {
  const calls = [];
  const cloudAdminClient = { async revokeSeat({ opId, minVer }) {
    calls.push(opId);
    return { ok: true, opId, minVer };
  } };
  const { store, service } = await setup(t, cloudAdminClient);
  await service.importRoster(input);
  const a = { participantId: 'FFT-0', opId: 'A' };
  const b = { ...a, opId: 'B' };
  const conflict = { code: 'OP_ID_CONFLICT', status: 409 };
  assert.equal((await service.reissueCard(a)).tokenVersion, 2);
  assert.equal((await service.reissueCard(b)).tokenVersion, 3);
  const latest = await service.reissueCard(b);
  assert.equal(latest.status, 'ACKED');
  assert.equal(latest.tokenVersion, 3);
  await assert.rejects(service.reissueCard(a), conflict);
  await assert.rejects(service.reissueCard({ ...a, participantId: 'FFT-1' }), conflict);
  assert.deepEqual(calls, ['A', 'B']);
  const [first, second] = (await store.read('roster')).participants;
  assert.equal(first.pendingReissue, null);
  assert.equal(first.tokenVersion, 3);
  assert.deepEqual(first.reissueOpIds, ['A', 'B']);
  assert.equal(second.pendingReissue, null);

  const restarted = createRosterService({ store: createStore(store.dir), cloudAdminClient });
  await assert.rejects(restarted.reissueCard(a), conflict);
  const next = await restarted.reissueCard({ ...a, opId: 'C' });
  assert.equal(next.status, 'ACKED');
  assert.equal(next.tokenVersion, 4);
  assert.deepEqual(calls, ['A', 'B', 'C']);
});

test('a new ACK carries the last legacy operation into completed history', async t => {
  const { store, service } = await setup(t, { async revokeSeat({ opId, minVer }) {
    return { ok: true, opId, minVer };
  } });
  await service.importRoster(input);
  const roster = await store.read('roster');
  const p = roster.participants[0];
  p.tokenVersion = 2;
  p.lastReissueOpId = 'legacy-a';
  delete p.reissueOpIds;
  await store.write('roster', roster);
  const participantId = p.participantId;
  assert.equal((await service.reissueCard({ participantId, opId: 'legacy-b' })).status, 'ACKED');
  assert.deepEqual((await store.read('roster')).participants[0].reissueOpIds, ['legacy-a', 'legacy-b']);
  await assert.rejects(service.reissueCard({ participantId, opId: 'legacy-a' }), { code: 'OP_ID_CONFLICT', status: 409 });
});

test('incomplete or invalid HTTP revoke ACKs leave the same intent pending until a valid ACK', async t => {
  const { store, service } = await setup(t);
  await service.importRoster(input);
  await store.write('secrets', { ...await store.read('secrets'), cloudBaseUrl: 'https://cloud.test', adminBearerSecret: 'test' });
  const opId = 'strict-ack';
  const issue = () => service.reissueCard({ participantId: 'FFT-0', opId });
  let reply;
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  try {
    for (const invalid of [
      { ok: true }, { ok: true, opId }, { ok: true, minVer: 2 },
      { ok: true, opId, minVer: 1 }, { ok: true, opId, minVer: '2' },
      { ok: true, opId: 'wrong', minVer: 2 },
    ]) {
      reply = invalid;
      const result = await issue();
      assert.equal(result.status, 'PENDING_CLOUD_REVOKE', JSON.stringify(invalid));
      assert.equal(result.error, 'CLOUD_REVOKE_FAILED');
      const p = (await store.read('roster')).participants[0];
      assert.equal(p.tokenVersion, 1);
      assert.equal(p.pendingReissue.opId, opId);
      assert.equal(p.pendingReissue.targetVer, 2);
      assert.deepEqual(p.reissueOpIds, []);
    }
    reply = { ok: true, opId, minVer: 2 };
    const result = await issue();
    assert.equal(result.status, 'ACKED');
    assert.equal(result.tokenVersion, 2);
    assert.equal((await store.read('roster')).participants[0].pendingReissue, null);
  } finally {
    fetchMock.mock.restore();
  }
});

test('lost ACK persists intent, blocks QR handoff, replays on restart and validates the new signed token', async t => {
  const { store, service, onCleanup } = await setup(t);
  await service.importRoster(input);
  await service.lockRoster({});
  const p = (await store.read('roster')).participants[0];
  const requests = [];
  const offline = await http(t, { store, cloudAdminClient: { async revokeSeat(body) {
    requests.push(body);
    throw Error('do not expose internal error');
  } } }, onCleanup);
  const pending = await offline('reissue', { gameCode: p.gameCode });
  assert.equal(pending.status, 'PENDING_CLOUD_REVOKE');
  assert.equal(pending.backupMentiUrl, defaults.mentiJoinUrl);
  assert.doesNotMatch(JSON.stringify(pending), /qrSvg|portalUrl|internal error/);
  const waiting = (await store.read('roster')).participants[0];
  assert.equal(waiting.tokenVersion, 1);
  assert.equal(waiting.pendingReissue.opId, pending.opId);
  await offline('cards/reissue/' + p.gameCode, undefined, 409);
  assert.equal((await offline('cards/print', undefined, 409)).error, 'PENDING_CLOUD_REVOKE');
  await offline('reissue', { gameCode: p.gameCode, opId: 'different' }, 409);
  const api = await http(t, { dataDir: store.dir, cloudAdminClient: { async revokeSeat(body) {
    requests.push(body);
    return { ok: true, opId: body.opId, minVer: body.minVer };
  } } }, onCleanup);
  const ack = await api('reissue', { participantId: p.participantId });
  assert.equal(ack.status, 'ACKED');
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(ack.tokenVersion, 2);
  assert.equal(ack.participant.pendingReissue, null);
  assert.equal(ack.gameCode, p.gameCode);
  assert.match(ack.qrSvg, /^<svg/);
  const params = new URLSearchParams(new URL(ack.portalUrl).hash.slice(1));
  assert.equal(params.get('c'), p.gameCode);
  assert.deepEqual(await verifySeatToken(params.get('t'), (await store.read('secrets')).playerHmacSecret),
    { teamId: 'red', seatNonce: p.seatNonce, ver: 2 });
  assert.ok((await api('cards/reissue/' + p.gameCode)).includes(ack.qrSvg));
  const audit = await readFile(path.join(store.dir, 'audit.ndjson'), 'utf8');
  assert.match(audit, /REISSUE_PENDING[\s\S]+REISSUE_ACK/);
});

test('default revoke fails fast when unconfigured, allows loopback, checks bearer auth and accepts minVer >= targetVer', async t => {
  const { store, service } = await setup(t);
  await service.importRoster(input);
  const inputId = { participantId: 'FFT-1' };
  await assert.rejects(service.reissueCard(inputId), { code: 'CLOUD_NOT_CONFIGURED', status: 409 });
  assert.equal((await service.summary()).pendingCount, 0);
  assert.equal(hasCloudConfig({ cloudBaseUrl: 'http://127.0.0.1:8787', adminBearerSecret: 'test' }), true);
  assert.equal(hasCloudConfig({ cloudBaseUrl: 'http://localhost:8787', adminBearerSecret: 'test' }), true);
  assert.equal(hasCloudConfig({ cloudBaseUrl: 'http://example.test', adminBearerSecret: 'test' }), false);
  await store.write('secrets', { ...await store.read('secrets'), cloudBaseUrl: 'https://cloud.test/', adminBearerSecret: 'test' });
  let request;
  let reply = { ok: true, opId: 'wrong' };
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    request = { url, ...options };
    return Response.json(typeof reply === 'function' ? reply(JSON.parse(options.body)) : reply);
  });
  try {
    const pending = await service.reissueCard(inputId);
    assert.equal(pending.ok, false);
    assert.equal(pending.status, 'PENDING_CLOUD_REVOKE');
    assert.equal(request.url, 'https://cloud.test/api/admin/revoke');
    assert.equal(request.headers.Authorization, 'Bearer test');
    assert.equal(request.method, 'POST');
    assert.ok(request.signal instanceof AbortSignal);
    const body = JSON.parse(request.body);
    assert.deepEqual(Object.keys(body).sort(), ['minVer', 'opId', 'seatNonce']);
    assert.equal(body.opId, pending.opId);
    reply = reqBody => ({ ok: true, opId: reqBody.opId, minVer: reqBody.minVer + 3 });
    const acked = await service.reissueCard(inputId);
    assert.equal(acked.status, 'ACKED');
    assert.equal(acked.tokenVersion, 5);
    assert.equal((await service.summary()).pendingCount, 0);
  } finally {
    fetchMock.mock.restore();
  }
});

test('pre-lock card safety blocks unsafe roster/walkin strings and allows numeric participantId rendering', async t => {
  const { store, service } = await setup(t);
  const unsafeCsv = fixture.participantsCsv.replace('Store 0', 'VIP Guest');
  const imported = await service.importRoster({ ...input, participantsCsvText: unsafeCsv });
  assert.equal(imported.validation.readyToLock, false);
  assert.deepEqual(imported.validation.unsafeCardParticipants, [{ participantId: 'FFT-0', fields: ['department'] }]);
  await assert.rejects(service.lockRoster({}), { code: 'ROSTER_NOT_READY', status: 409 });

  await service.importRoster(input);
  await assert.rejects(service.registerWalkIn({ name: 'Sam', department: 'PT', tableNo: '1', teamId: 'red' }),
    { code: 'UNSAFE_CARD_OUTPUT', status: 422 });
  assert.equal((await store.read('roster')).participants.length, 6);

  const secret = (await store.read('secrets')).playerHmacSecret;
  const p = (await store.read('roster')).participants[0];
  const numericHtml = await renderSingleCardHtml({ ...p, participantId: '44', tableNo: '44' }, defaults, secret);
  assert.match(numericHtml, /第 44 枱/);
});

test('accidental tier-like MAC text round trips without weakening card privacy checks', async () => {
  const p = { participantId: 'FFT-42', seatNonce: '0123456789abcdef', tokenVersion: 1, teamId: 'red', gameCode: '583723' };
  const { portalUrl } = await renderPortal(p, defaults, 'test1788');
  assert.doesNotMatch(portalUrl, /\bFT\b/);
  const token = new URLSearchParams(new URL(portalUrl).hash.slice(1)).get('t');
  assert.match(token, /\.FT-/);
  assert.equal((await verifySeatToken(token, 'test1788')).seatNonce, p.seatNonce);
});

test('duplex cards mirror backs, contain only the two expected QR payloads, and guard private data', async t => {
  const { store, service, onCleanup } = await setup(t);
  await service.importRoster(input);
  const api = await http(t, { store }, onCleanup);
  const config = await api('config', { mentiJoinUrl: 'https://www.menti.com/abc', picsContact: '陳小姐',
    picsAddress: '香港九龍', purgeDate: '2027-01-15', eventTitle: '<安全>' }, 200, 'PUT');
  const [p, second] = (await store.read('roster')).participants;
  const secret = (await store.read('secrets')).playerHmacSecret;
  const portal = await renderPortal(p, config, secret);
  const params = new URLSearchParams(new URL(portal.portalUrl).hash.slice(1));
  assert.equal(params.get('m'), config.mentiJoinUrl);
  for (const route of ['cards/print', 'cards/print?team=red&table=1', 'cards/print?preview=1']) {
    const denied = await api(route, undefined, 409);
    assert.equal(denied.error, 'ROSTER_NOT_LOCKED');
    assert.doesNotMatch(JSON.stringify(denied), /<svg|portalUrl|qrSvg/);
  }
  await api('roster/lock', {});
  const single = await api('cards/print?team=red&table=1');
  assert.ok(single.includes(portal.qrSvg));
  assert.ok(single.includes(await QRCode.toString(config.mentiJoinUrl, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' })));
  assert.equal(single.match(/<svg/g).length, 2);
  assert.equal(single.split(formatGroupedCode(p.gameCode)).length, 3);
  for (const word of ['@page', '&lt;安全&gt;', '紅隊', '三文魚飯糰', '自願', 'Mentimeter', 'Cloudflare', '陳小姐', '香港九龍', '2027-01-15']) {
    assert.ok(single.includes(word), word);
  }
  assert.doesNotMatch(single, /FFT-|ticket|TKT-|eligible|hidden|<安全>/);
  assert.ok(!single.includes(secret));
  const full = await api('cards/print?pageSize=4');
  const back = full.split('<section class="sheet">')[2];
  assert.ok(back.indexOf(formatGroupedCode(second.gameCode)) < back.indexOf(formatGroupedCode(p.gameCode)));
  const spares = await api('cards/spares?count=3');
  assert.equal(spares.match(/<svg/g).length, 3);
  assert.match(spares, /姓名 ___/);
  await api('cards/spares?count=0', undefined, 400);
  for (const value of ['FFT-', 'SPT-', 'GST-', 'TKT-', '頭獎', '特等獎', '一等獎', '二等獎', '三等獎',
    '大獎', '小獎', 'Grand', 'Large', 'Medium', 'Small', 'private-id']) {
    assert.throws(() => assertSafeCardOutput(value, { participantId: 'private-id' }), /UNSAFE_CARD_OUTPUT/);
  }
  await assert.rejects(renderSingleCardHtml({ ...p, name: '頭獎' }, config, secret), /UNSAFE_CARD_OUTPUT/);
});

test('backup CLI verifies nested exports and rejects extra, tampered, missing and traversal entries', async t => {
  const { dir, store, service } = await setup(t);
  await service.importRoster(input);
  const out = path.join(dir, 'copy');
  await mkdir(path.join(store.dir, 'exports'));
  await writeFile(path.join(store.dir, 'exports', 'list.xlsx'), 'private');
  await assert.rejects(createBackup(store.dir, root), /PATH_INSIDE_REPO/);
  await assert.rejects(createBackup(store.dir, path.join(store.dir, 'copy')), /OVERLAPPING/);
  const script = path.join(root, 'interaction/scripts/interactionBackup.mjs');
  const options = { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true };
  execFileSync(process.execPath, [script, 'create', '--data-dir', store.dir, '--out', out], options);
  execFileSync(process.execPath, [script, 'verify', '--from', out], options);
  const manifest = JSON.parse(await readFile(path.join(out, 'manifest.json')));
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(manifest.files.some(e => e.name === 'exports/list.xlsx'));
  const extra = path.join(out, 'oops');
  await writeFile(extra, 'extra');
  await assert.rejects(verifyBackup(out), /UNEXPECTED_FILE/);
  await rm(extra);
  const roster = path.join(out, 'roster.json');
  await writeFile(roster, 'changed');
  await assert.rejects(verifyBackup(out), /CHECKSUM_MISMATCH/);
  await rm(roster);
  await assert.rejects(verifyBackup(out), /MISSING_FILE/);
  manifest.files[0].name = '../sensitive';
  await writeFile(path.join(out, 'manifest.json'), JSON.stringify(manifest));
  await assert.rejects(verifyBackup(out), /INVALID_MANIFEST/);
});

test('purge confirms owner, clears PII including .bak and nested exports, and signs a verifiable receipt', async t => {
  const { store, service } = await setup(t);
  await service.importRoster(input);
  await service.checkIn({ participantId: 'FFT-1' });
  await mkdir(path.join(store.dir, 'exports'));
  await writeFile(path.join(store.dir, 'exports', 'list.XLSX'), 'private');
  await writeFile(path.join(store.dir, 'sheet.pdf'), 'private');
  await writeFile(path.join(store.dir, 'notes.txt'), 'keep');
  await assert.rejects(purgeData(store.dir, ' '), /OWNER_REQUIRED/);
  await assert.rejects(purgeData(store.dir, 'owner', path.join(store.dir, 'notes.txt')), /RECEIPT_EXISTS/);
  assert.equal(await readFile(path.join(store.dir, 'notes.txt'), 'utf8'), 'keep');
  await assert.rejects(purgeData(store.dir, 'owner', path.join(root, 'test.json')), /PATH_INSIDE_REPO/);
  const { receipt } = await purgeData(store.dir, 'owner');
  const { signature, ...record } = JSON.parse(await readFile(receipt));
  assert.ok(verify(null, Buffer.from(JSON.stringify(record)), record.publicKey, Buffer.from(signature, 'base64')));
  assert.equal(record.owner, 'owner');
  assert.equal(Date.parse(record.utc), Date.parse(record.hkt));
  assert.match(JSON.stringify(record.manualChecklist), /Mentimeter.*Cloudflare/);
  assert.deepEqual((await readdir(store.dir)).sort(), ['exports', 'notes.txt', 'purge-receipt.json']);
  assert.deepEqual(await readdir(path.join(store.dir, 'exports')), []);
  assert.ok(record.deletedFiles.includes('roster.json.bak'));
});
