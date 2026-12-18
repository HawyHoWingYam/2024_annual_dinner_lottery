import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TEAM_IDS } from '../cloud/src/hmac.js';
import { createInteractionApp } from '../server/app.mjs';
import { createRosterService } from '../server/rosterService.mjs';
import { createStore } from '../server/store.mjs';

const input = { participantId: 'P1', opId: 'reissue-1' };
const ack = { ok: true, opId: input.opId, minVer: 2 };
const changed = { code: 'REISSUE_CONFIG_CHANGED', status: 409 };
const origin = 'https://a.example';
const swap = { cloudBaseUrl: 'https://b.example' };
const rotation = { playerHmacSecret: 'rotated-secret-'.repeat(4) };

async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'reissue-config-'));
  t.after(async () => {
    t.mock.reset();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  });
  const store = createStore(dir);
  await store.ready;
  const secrets = { ...await store.read('secrets'), cloudBaseUrl: origin, adminBearerSecret: 'test-admin-secret' };
  const configure = patch => store.withLock(() => store.write('secrets', { ...secrets, ...patch }));
  await configure({});
  const service = createRosterService({ store });
  await service.importRoster({
    participantsCsvText: 'ticket_no,participant_id,name,department,group,role,eligible\nT1,P1,Amy,Store,G,FT,y',
    seatingCsvText: 'participant_id,table_no\nP1,1',
    teamMapCsvText: 'table_no,team_id\n1,' + TEAM_IDS[0],
  });
  const participant = async () => (await store.read('roster')).participants[0];
  const hash = createHash('sha256').update(secrets.playerHmacSecret).digest('hex');
  return { store, service, configure, participant, secrets, hash };
}

async function withFetch(t, revoke, run) {
  const mock = t.mock.method(globalThis, 'fetch', async url => Response.json(await revoke(url)));
  try {
    await run();
  } finally {
    mock.mock.restore();
  }
}

async function assertPending({ participant, hash }) {
  const p = await participant();
  assert.equal(p.tokenVersion, 1);
  assert.deepEqual(p.reissueOpIds, []);
  assert.ok(!p.lastReissueOpId);
  assert.deepEqual(p.pendingReissue, {
    opId: input.opId, targetVer: 2, requestedAt: p.pendingReissue.requestedAt,
    cloudOrigin: origin, playerSecretHash: hash, lastError: changed.code,
  });
}

test('origin swap rejects both callers and keeps the binding private', { timeout: 10000 }, async t => {
  const fixture = await setup(t);
  const { store, service, configure, secrets, hash } = fixture;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  await withFetch(t, url => {
    calls++;
    started.resolve(url);
    return release.promise;
  }, async () => {
    const first = service.reissueCard(input);
    try {
      assert.equal(await started.promise, origin + '/api/admin/revoke');
      await configure(swap);
      const second = service.reissueCard(input);
      // Queue behind the duplicate's Phase 1 so it joins before the ACK arrives.
      await store.withLock(() => {});
      release.resolve(ack);
      await Promise.all([assert.rejects(first, changed), assert.rejects(second, changed)]);
    } finally {
      release.resolve(ack);
    }
  });
  assert.equal(calls, 1);
  await assertPending(fixture);
  const [view] = await service.searchParticipants();
  assert.deepEqual(view.pendingReissue, {
    opId: input.opId, targetVer: 2, requestedAt: (await fixture.participant()).pendingReissue.requestedAt,
    lastError: changed.code,
  });
  const audit = await readFile(path.join(store.dir, 'audit.ndjson'), 'utf8');
  for (const value of [secrets.playerHmacSecret, secrets.adminBearerSecret, hash]) assert.ok(!audit.includes(value));
  const events = audit.trim().split('\n').map(line => JSON.parse(line)).filter(e => e.action === changed.code);
  assert.deepEqual(events.map(e => e.details), [{
    ...input, targetVer: 2, expectedOrigin: origin, currentOrigin: swap.cloudBaseUrl,
  }]);
});

for (const [label, patch] of [['cleared endpoint', { cloudBaseUrl: '' }], ['rotated secret', rotation]]) {
  test(label + ' invalidates a fetch ACK', async t => {
    const fixture = await setup(t);
    await withFetch(t, async () => {
      await fixture.configure(patch);
      return ack;
    }, () => assert.rejects(fixture.service.reissueCard(input), changed));
    await assertPending(fixture);
  });
}

for (const [label, patch] of [['endpoint', swap], ['secret', rotation]]) {
  test('retry blocks changed ' + label + ' before revoke and recovers after restoration', async t => {
    const fixture = await setup(t);
    const { service, configure } = fixture;
    let revokeCalls = 0;
    await withFetch(t, () => {
      revokeCalls++;
      return ack;
    }, async () => {
      const offline = createRosterService({ store: fixture.store, cloudAdminClient: { revokeSeat: () => ({ ok: false }) } });
      assert.equal((await offline.reissueCard(input)).status, 'PENDING_CLOUD_REVOKE');
      await configure(patch);
      await assert.rejects(service.reissueCard(input), changed);
      assert.equal(revokeCalls, 0);
      await assertPending(fixture);
      await configure({});
      const result = await service.reissueCard(input);
      assert.equal(revokeCalls, 1);
      assert.equal(result.status, 'ACKED');
      assert.equal(result.tokenVersion, 2);
      assert.equal((await fixture.participant()).pendingReissue, null);
    });
  });
}

test('trailing slash preserves the revoke origin', async t => {
  const { service, configure } = await setup(t);
  await withFetch(t, async () => {
    await configure({ cloudBaseUrl: origin + '/' });
    return ack;
  }, async () => {
    const result = await service.reissueCard(input);
    assert.equal(result.status, 'ACKED');
    assert.equal(result.tokenVersion, 2);
  });
});

test('legacy intent is bound on disk before cloudAdminClient rotates the secret', async t => {
  const fixture = await setup(t);
  const { store, participant, configure, hash } = fixture;
  const roster = await store.read('roster');
  const legacy = { opId: input.opId, targetVer: 2, requestedAt: '2026-01-01T00:00:00Z', lastError: null };
  roster.participants[0].pendingReissue = legacy;
  await store.write('roster', roster);
  let beforeRotation;
  const service = createRosterService({ store, cloudAdminClient: { async revokeSeat() {
    beforeRotation = (await participant()).pendingReissue;
    await configure(rotation);
    return ack;
  } } });
  await assert.rejects(service.reissueCard(input), changed);
  assert.deepEqual(beforeRotation, { ...legacy, cloudOrigin: origin, playerSecretHash: hash });
  await assertPending(fixture);
});

test('POST /api/interaction/reissue returns 409 without a card on secret rotation', async t => {
  const fixture = await setup(t);
  const app = createInteractionApp({ store: fixture.store, cloudAdminClient: { async revokeSeat() {
    await fixture.configure(rotation);
    return ack;
  } } });
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/interaction/reissue', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { ok: false, error: changed.code, code: changed.code });
    await assertPending(fixture);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
