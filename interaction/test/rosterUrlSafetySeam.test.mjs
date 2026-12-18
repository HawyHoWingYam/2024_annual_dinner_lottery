import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEAM_IDS } from '../cloud/src/hmac.js';
import { createInteractionApp } from '../server/app.mjs';
import { renderSingleCardHtml } from '../server/cardRenderer.mjs';
import { createRosterService, validateRoster } from '../server/rosterService.mjs';
import { createStore, defaults } from '../server/store.mjs';

const safe = { ...defaults, portalBaseUrl: 'https://cards.example.org', mentiJoinUrl: 'https://www.menti.com/safe' };
const numeric = { ...safe, mentiJoinUrl: 'https://www.menti.com/10' };
const unsafe = { code: 'UNSAFE_CARD_OUTPUT', status: 422 };
const blocked = { code: 'ROSTER_NOT_READY', status: 409 };

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'roster-url-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore(join(dir, 'data'));
  await store.ready;
  return { store, service: createRosterService({ store }) };
}

function fixture(firstId) {
  const ids = TEAM_IDS.map((_, i) => i ? 'person-' + i : firstId);
  return {
    participantsCsvText: 'participant_id,name,department,role,eligible\n' +
      ids.map(id => id + ',Amy,Sales,FT,Y').join('\n'),
    seatingCsvText: 'participant_id,table_no\n' + ids.map((id, i) => id + ',' + (i + 1)).join('\n'),
    teamMapCsvText: 'table_no,team_id\n' + TEAM_IDS.map((team, i) => (i + 1) + ',' + team).join('\n'),
  };
}

function checkValidation(validation, id) {
  assert.deepEqual(validation.unsafeCardParticipants, id ? [{ participantId: id, fields: ['participantId'] }] : []);
  assert.equal(validation.readyToLock, !id);
}

test('both config forms match rendered cards while config-free validation ignores URLs', async t => {
  const { store, service } = await setup(t);
  await service.importRoster(fixture('person-0'));
  const { participants } = await store.read('roster');
  const { playerHmacSecret } = await store.read('secrets');
  const abc = { ...safe, mentiJoinUrl: 'https://www.menti.com/abc' };
  for (const [id, config] of [
    ['workers', defaults], ['44', { ...safe, portalBaseUrl: 'https://event-44.workers.dev' }],
    ['10', numeric], ['１０', numeric], ['abc', abc], ['2F', abc],
  ]) {
    const flagged = { ...participants[0], participantId: id };
    const roster = { participants: [flagged, ...participants.slice(1)] };
    checkValidation(validateRoster(roster));
    checkValidation(validateRoster(roster, config), id);
    checkValidation(validateRoster({ ...roster, config }), id);
    await assert.rejects(renderSingleCardHtml(flagged, config, playerHmacSecret), unsafe);

    checkValidation(validateRoster({ participants }, config));
    assert.match(await renderSingleCardHtml(participants[0], config, playerHmacSecret), /<article/);
  }
});

for (const [id, config] of [['workers', defaults], ['10', numeric]]) {
  test('import and lock use current URLs across config changes for ' + id, async t => {
    const { store, service } = await setup(t);
    await store.write('config', config);
    checkValidation((await service.importRoster(fixture(id))).validation, id);
    await assert.rejects(service.lockRoster(), blocked);
    await store.write('config', safe);
    checkValidation((await service.summary()).validation);
    await store.write('config', config);
    checkValidation((await service.summary()).validation, id);
    await assert.rejects(service.lockRoster(), blocked);
    await store.write('config', safe);
    const result = await service.lockRoster();
    assert.equal(result.locked, true);
    checkValidation(result.validation);
  });
}

test('forced lock audits the override and retains the URL warning', async t => {
  const { store, service } = await setup(t);
  await store.write('config', numeric);
  await service.importRoster(fixture('10'));
  const result = await service.lockRoster({ force: true, actor: 'operator' });
  assert.equal(result.locked, true);
  checkValidation(result.validation, '10');
  const audit = await readFile(join(store.dir, 'audit.ndjson'), 'utf8');
  const entry = JSON.parse(audit.trim().split('\n').at(-1));
  assert.equal(entry.action, 'ROSTER_LOCK');
  assert.equal(entry.actor, 'operator');
  assert.equal(entry.details.force, true);
});

test('walk-in checks required fields, card safety and table conflicts in order', async t => {
  const { store, service } = await setup(t);
  await store.write('config', safe);
  await service.importRoster(fixture('person-0'));
  const conflict = { name: 'Kim', department: 'Sales', tableNo: '1', teamId: TEAM_IDS[1] };
  await assert.rejects(service.registerWalkIn({ ...conflict, name: '', department: 'Guest' }),
    { code: 'INVALID_WALKIN', status: 400 });
  for (const fields of [{ name: 'Guest' }, { department: 'FT' }, { tableNo: 'TKT-9' }]) {
    await assert.rejects(service.registerWalkIn({ ...conflict, ...fields }), unsafe);
  }
  await assert.rejects(service.registerWalkIn(conflict), { code: 'TABLE_TEAM_CONFLICT', status: 409 });
  const view = await service.registerWalkIn({ ...conflict, teamId: TEAM_IDS[0] });
  const { participants } = await store.read('roster');
  assert.equal(participants.length, TEAM_IDS.length + 1);
  const p = participants.at(-1);
  assert.equal(p.participantId, view.participantId);
  assert.match(p.participantId, /^WALKIN-[a-f0-9]{16}$/);
  assert.equal(p.teamId, TEAM_IDS[0]);
  const { playerHmacSecret } = await store.read('secrets');
  assert.match(await renderSingleCardHtml(p, safe, playerHmacSecret), /<article/);
});

test('walk-in checks the generated ID against both stored URLs before saving', async t => {
  const { store } = await setup(t);
  const read = t.mock.method(store, 'read');
  const service = createRosterService({ store });
  const bytes = Buffer.from('0123456789abcdef', 'hex');
  const id = 'WALKIN-' + bytes.toString('hex');
  const walkIn = { name: 'Kim', tableNo: '1', teamId: TEAM_IDS[0] };
  // Update the named crypto import in rosterService only for this test.
  const random = t.mock.method(crypto, 'randomBytes', () => bytes);
  syncBuiltinESMExports();
  try {
    for (const config of [
      { ...safe, portalBaseUrl: 'https://cards.example.org/' + id },
      { ...safe, mentiJoinUrl: 'https://www.menti.com/' + id },
    ]) {
      await store.write('config', config);
      read.mock.resetCalls();
      await assert.rejects(service.registerWalkIn(walkIn), unsafe);
      assert.ok(read.mock.calls.some(call => call.arguments[0] === 'config'));
      assert.deepEqual((await store.read('roster')).participants, []);
    }
  } finally {
    random.mock.restore();
    syncBuiltinESMExports();
  }
});

test('HTTP roster summary and lock follow Menti config changes through printing', async t => {
  const { store } = await setup(t);
  const server = createInteractionApp({ store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/interaction/';
  async function request(method, path, body, status = 200) {
    const response = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, status, method + ' ' + path);
    return response.headers.get('content-type').includes('application/json') ? response.json() : response.text();
  }

  await request('PUT', 'config', { mentiJoinUrl: numeric.mentiJoinUrl });
  const { participantsCsvText, seatingCsvText, teamMapCsvText } = fixture('10');
  await request('POST', 'roster/import', {
    participantsCsv: participantsCsvText, seatingCsv: seatingCsvText, teamMapCsv: teamMapCsvText,
  });
  checkValidation((await request('GET', 'roster/summary')).validation, '10');
  assert.equal((await request('POST', 'roster/lock', {}, 409)).error, 'ROSTER_NOT_READY');
  await request('PUT', 'config', { mentiJoinUrl: safe.mentiJoinUrl });
  checkValidation((await request('GET', 'roster/summary')).validation);
  assert.equal((await request('POST', 'roster/lock', {})).locked, true);
  assert.match(await request('GET', 'cards/print'), /<article/);
});
