import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, verify } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { assertSafeCardOutput, checkParticipantCardSafety } from '../server/cardSafety.mjs';
import { renderSingleCardHtml } from '../server/cardRenderer.mjs';
import { CORE_STATE_FILES, createStore, defaults } from '../server/store.mjs';
import { createBackup, purgeData, verifyBackup } from '../scripts/interactionBackup.mjs';
import { computeVerdict, drill, options } from '../scripts/single-pc-occlusion-drill.mjs';

const participant = {
  participantId: 'FFT-001', name: '<安全>', department: 'Operations', tableNo: '44',
  teamId: 'red', seatNonce: '0123456789abcdef', tokenVersion: 1, gameCode: '583723',
};
const render = p => renderSingleCardHtml(p, { ...defaults, purgeDate: '2027-01-15' }, 'test1788');
const unsafe = { code: 'UNSAFE_CARD_OUTPUT', status: 422 };

test('#16 raw fields and escaped cards reject compatibility forms and fake markup', async () => {
  for (const name of ['Ｇｕｅｓｔ', 'ＦＦＴ－001', 'ＰＴ', 'Ｇｒａｎｄ', '<style>PT</style>',
    '<svg>Grand</svg>', '<b title="Guest">ok</b>', '<article><style>.x{}PT</style></article>']) {
    const p = { ...participant, name };
    assert.deepEqual(checkParticipantCardSafety(p), ['name']);
    assert.throws(() => assertSafeCardOutput(name), unsafe);
    await assert.rejects(render(p), unsafe);
  }
  assert.throws(() => assertSafeCardOutput('<article><style>PT</style></article>'), unsafe);
  assert.throws(() => assertSafeCardOutput('<article><style>.x{PT}</style></article>'), unsafe);
  assert.throws(() => assertSafeCardOutput('<article><svg>Grand</svg></article>'), unsafe);
  assert.deepEqual(checkParticipantCardSafety(participant), []);
  assert.match(await render(participant), /&lt;安全&gt;/);
});

test('#16 template and team collisions are detected before lock', async () => {
  for (const participantId of ['red', '紅隊', '三文魚飯糰', 'https://', '#t=', '&c=', 'Mentimeter',
    'Cloudflare', 'Menti', '遊戲代號', '入口失效？直接參加 Menti', '收集個人資料聲明（摘要）']) {
    assert.deepEqual(checkParticipantCardSafety({ ...participant, participantId }), ['participantId']);
  }
  const blue = { ...participant, participantId: 'red', teamId: 'blue' };
  assert.deepEqual(checkParticipantCardSafety(blue), []);
  await render(blue);
});

test('#212 S12 configured URL collisions are reported once before lock and rejected on render', async () => {
  const mentiJoinUrl = 'https://www.menti.com/abc';
  const portalBaseUrl = 'https://example.workers.dev';
  for (const [participantId, options] of [
    ['10', { mentiJoinUrl: 'https://www.menti.com/10' }],
    ['１０', { mentiJoinUrl: 'https://www.menti.com/10' }],
    ['abc', { mentiJoinUrl }],
    ['2F', { mentiJoinUrl }],
    ['44', { portalBaseUrl: 'https://event-44.workers.dev' }],
    ['workers', { portalBaseUrl }],
    ['abc', { portalBaseUrl: 'https://abc.workers.dev', mentiJoinUrl }],
    ['red', { mentiJoinUrl: 'https://www.menti.com/red' }],
  ]) {
    const p = { ...participant, participantId, seatNonce: '0123456789000def' };
    assert.deepEqual(checkParticipantCardSafety(p, options), ['participantId'], participantId);
    await assert.rejects(renderSingleCardHtml(p, { ...defaults, ...options }, 'test1788'), unsafe);
  }
});

test('#212 S12 omitted URLs and generated percent escapes do not cause collisions', async () => {
  for (const participantId of ['10', 'workers']) {
    const p = { ...participant, participantId };
    assert.deepEqual(checkParticipantCardSafety(p), []);
    assert.deepEqual(checkParticipantCardSafety(p, undefined), []);
    assert.deepEqual(checkParticipantCardSafety(p, null), []);
  }
  assert.deepEqual(checkParticipantCardSafety({ ...participant, participantId: '2F' }, defaults), []);
  const config = { ...defaults, portalBaseUrl: 'https://example.workers.dev', mentiJoinUrl: 'https://www.menti.com/abc' };
  for (const participantId of ['2', '3', 'FFT-001']) {
    const p = { ...participant, participantId };
    assert.deepEqual(checkParticipantCardSafety(p, config), []);
    await renderSingleCardHtml(p, config, 'test1788');
  }
});

test('#8 short numeric tokens and normalized IDs cannot hide in printed fields', async () => {
  for (const [participantId, field, value] of [
    ['123456', 'name', 'Sue (123456)'], ['123456', 'name', 'Sue (１２３４５６)'],
    ['44', 'name', '陳大文 44'], ['４４', 'name', '第 44 枱'], ['44', 'department', 'Ops (44)'],
    ['123456', 'department', 'Ops (123456)'], ['EMP-42', 'name', 'ＥＭＰ－４２'],
  ]) {
    const p = { ...participant, participantId, [field]: value };
    assert.deepEqual(checkParticipantCardSafety(p), [field]);
    assert.throws(() => assertSafeCardOutput(value, p), unsafe);
    await assert.rejects(render(p), unsafe);
  }
  assert.deepEqual(checkParticipantCardSafety({ participantId: '44', tableNo: 'ＰＴ' }), ['tableNo']);
  assertSafeCardOutput('1442', { participantId: '44' });
});

test('#8 only the badge, generated code, dates, clause numbers and opaque token are exempt', async () => {
  for (const participantId of ['44', '583', '723', '583723', '1', '2', '3', '4', '2027', '15']) {
    const p = { ...participant, participantId };
    assert.deepEqual(checkParticipantCardSafety(p), []);
    await render(p);
  }
  const url = 'https://example.org/#t=red.abcdef44abcdefab.1.a44b&c=583723';
  const p = { participantId: '44' };
  assertSafeCardOutput(url, p);
  assertSafeCardOutput(url + '&m=bad%zz', p);
  assert.throws(() => assertSafeCardOutput(url + '&m=bad%zz44', p), unsafe);
  assert.throws(() => assertSafeCardOutput(url + '&m=%34%34', p), unsafe);
  for (const value of [url + '&m=abc44', url.replace('org/', 'org/44/'), url.replace('a44b', 'FT-x')]) {
    assert.throws(() => assertSafeCardOutput(value, p), unsafe);
  }
});

async function fixture(t, initialize = true) {
  const root = await mkdtemp(join(tmpdir(), 'interaction-safety-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'data');
  await mkdir(dir);
  const store = initialize ? createStore(dir) : null;
  await store?.ready;
  return { dir: store?.dir ?? dir, store, backup: join(root, 'backup'), receipt: join(root, 'receipt.json') };
}

for (const [key, backup] of [['secrets', true], ['secrets', false], ['roster', true], ['roster', 'corrupt']]) {
  test('#22 missing ' + key + ' with backup=' + backup + ' never recreates primary', async t => {
    const { dir } = await fixture(t);
    const file = join(dir, key + '.json');
    const bytes = backup === 'corrupt' ? Buffer.from('{') : await readFile(file);
    if (backup) await writeFile(file + '.bak', bytes);
    await unlink(file);
    await assert.rejects(createStore(dir).ready, { code: 'PRIMARY_STATE_MISSING', status: 500,
      stateFile: key + '.json', backupFile: key + '.json.bak' });
    assert.equal(existsSync(file), false);
    if (backup) assert.deepEqual(await readFile(file + '.bak'), bytes);
  });
}

test('#22 invalid secrets preserve recovery bytes', async t => {
  const { dir, store } = await fixture(t);
  const file = join(dir, 'secrets.json');
  const bytes = await readFile(file);
  await store.write('secrets', { playerHmacSecret: ' ' });
  await assert.rejects(createStore(dir).ready, { code: 'INVALID_SECRETS_STATE', status: 500 });
  assert.deepEqual(await readFile(file + '.bak'), bytes);
});

async function seed(dir, names) {
  for (const name of names) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), 'keep');
  }
}
const purge = dir => purgeData(dir, 'Operator');
const invalid = { code: 'INVALID_DATA_DIRECTORY' };

test('#10 audit alone cannot authorize purge or backup', async t => {
  const { dir, backup } = await fixture(t, false);
  await seed(dir, ['audit.ndjson', 'finance/payroll.xlsx', 'docs/plan.pdf']);
  const before = await readdir(dir, { recursive: true });
  await assert.rejects(purge(dir), invalid);
  await assert.rejects(createBackup(dir, backup), invalid);
  assert.deepEqual(await readdir(dir, { recursive: true }), before);
});

test('#10 purge scope and receipt guards include mixed-case audio', async t => {
  const { dir } = await fixture(t);
  const keep = ['other/secret.xlsx', 'finance/budget.pdf', 'exports/nested/deep.xlsx',
    'imports/nested/deep.xlsx', 'notes.txt', 'unowned.xlsx', 'custom.json'];
  const owned = ['quiz.json.bak', 'config.json.12.ab.tmp.bak', 'audit.ndjson.12.ab.tmp', 'cards.pdf',
    'imports/book.xlsx', 'imports/a.xlsx.1.af.tmp', 'exports/a.xlsx', 'exports/b.pdf.bak',
    'Audio/start.wav', 'Audio/sub/clip.mp3'];
  await seed(dir, [...keep, ...owned]);
  for (const name of ['Audio/receipt.json', 'AUDIO.JSON', 'quiz.json.bak', 'exports/a.xlsx']) {
    await assert.rejects(purgeData(dir, 'Owner', join(dir, name)), { code: 'INVALID_RECEIPT_PATH' });
  }
  await purge(dir);
  for (const name of [...owned, 'Audio', 'audit.ndjson', ...CORE_STATE_FILES.map(k => k + '.json')]) {
    assert.equal(existsSync(join(dir, name)), false, name);
  }
  for (const name of keep) assert.equal(await readFile(join(dir, name), 'utf8'), 'keep');
});

const json = async file => JSON.parse(await readFile(file, 'utf8'));
const save = (file, data) => writeFile(file, JSON.stringify(data));

test('#23 reject backup directories, missing files, malformed JSON and invalid core schemas', async t => {
  const { dir, backup } = await fixture(t);
  await createBackup(dir, backup);
  await assert.rejects(purge(backup), invalid);
  for (const key of CORE_STATE_FILES) {
    const file = join(dir, key + '.json');
    const bytes = await readFile(file);
    await unlink(file);
    await assert.rejects(createBackup(dir, backup), invalid);
    for (const value of ['{}', '{']) {
      await writeFile(file, value);
      await assert.rejects(purge(dir), invalid);
      await assert.rejects(createBackup(dir, backup), invalid);
    }
    await writeFile(file, bytes);
  }
  const file = join(backup, 'race.json');
  const manifest = join(backup, 'manifest.json');
  const data = await json(manifest);
  const entry = data.files.find(f => f.name === 'race.json');
  await writeFile(file, '{}');
  await assert.rejects(verifyBackup(backup), { code: 'CHECKSUM_MISMATCH' });
  entry.size = 2;
  entry.sha256 = createHash('sha256').update('{}').digest('hex');
  await save(manifest, data);
  await assert.rejects(verifyBackup(backup), { code: 'INCOMPLETE_BACKUP' });
  await unlink(file);
  await assert.rejects(verifyBackup(backup), { code: 'MISSING_FILE' });
  data.files.splice(data.files.indexOf(entry), 1);
  await save(manifest, data);
  await assert.rejects(verifyBackup(backup), { code: 'INCOMPLETE_BACKUP' });
});

test('#23 quiz import must exist in both live inventory and verified manifest', async t => {
  const { dir, store, backup } = await fixture(t);
  const quiz = await store.read('quiz');
  for (const savedFile of ['../a.xlsx', '.', 'a.xlsx']) {
    await store.write('quiz', { ...quiz, lastImport: { savedFile } });
    await assert.rejects(createBackup(dir, backup), { code: 'MISSING_IMPORT_FILE' });
  }
  await seed(dir, ['imports/a.xlsx']);
  const manifest = await createBackup(dir, backup);
  await unlink(join(backup, 'imports/a.xlsx'));
  manifest.files = manifest.files.filter(f => f.name !== 'imports/a.xlsx');
  await save(join(backup, 'manifest.json'), manifest);
  await assert.rejects(verifyBackup(backup), { code: 'MISSING_IMPORT_FILE' });
});

test('#10 pending plans bind to the directory, resume partial deletion and sign only the original plan', async t => {
  const { dir, receipt, backup } = await fixture(t);
  const pending = { schemaVersion: 1, status: 'PENDING', owner: 'A', dataDir: dir,
    plannedFiles: [...CORE_STATE_FILES.map(k => k + '.json'), 'audit.ndjson', 'removed.pdf'].sort() };
  const run = () => purgeData(dir, 'A', receipt);
  for (const changes of [{ dataDir: backup }, { signature: 'signed' }, { owner: '  ' }, { plannedFiles: ['a.pdf'] },
    { plannedFiles: ['roster.json', 'audio/../notes.txt'] }, { plannedFiles: ['roster.json', 'notes.txt'] }]) {
    await save(receipt, { ...pending, ...changes });
    await assert.rejects(run(), { code: 'RECEIPT_EXISTS' });
  }
  await save(receipt, pending);
  await unlink(join(dir, 'roster.json'));
  await save(join(dir, 'manifest.json'), {});
  await assert.rejects(run(), { code: 'RECEIPT_EXISTS' });
  await unlink(join(dir, 'manifest.json'));
  const config = join(dir, 'config.json');
  const original = await readFile(config);
  await save(config, {});
  await assert.rejects(run(), { code: 'RECEIPT_EXISTS' });
  await writeFile(config, original);
  await seed(dir, ['new.pdf']);
  await assert.rejects(purgeData(dir, 'B', receipt), { code: 'PURGE_OWNER_MISMATCH', status: 409 });
  await assert.rejects(run(), { code: 'PURGE_PLAN_CHANGED', status: 409 });
  await unlink(join(dir, 'new.pdf'));
  await run();
  const { signature, ...record } = await json(receipt);
  assert.ok(verify(null, Buffer.from(JSON.stringify(record)), record.publicKey, Buffer.from(signature, 'base64')));
  assert.deepEqual(record.deletedFiles, pending.plannedFiles);
  assert.deepEqual(await readdir(dir), []);
  await assert.rejects(run(), { code: 'RECEIPT_EXISTS' });
});

test('#10 default pending receipt survives resumed purge inside the data directory', async t => {
  const { dir } = await fixture(t);
  const receipt = join(dir, 'purge-receipt.json');
  const plannedFiles = [...CORE_STATE_FILES.map(k => k + '.json'), 'audit.ndjson'].sort();
  await save(receipt, { schemaVersion: 1, status: 'PENDING', owner: 'Operator', dataDir: dir, plannedFiles });
  await unlink(join(dir, 'roster.json'));
  await assert.rejects(purgeData(dir, 'B'), { code: 'PURGE_OWNER_MISMATCH', status: 409 });
  await seed(dir, ['new.pdf']);
  await assert.rejects(purgeData(dir, 'Operator'), { code: 'PURGE_PLAN_CHANGED', status: 409 });
  await unlink(join(dir, 'new.pdf'));
  await purgeData(dir, 'Operator');
  assert.deepEqual(await readdir(dir), ['purge-receipt.json']);
  const { signature, ...record } = await json(receipt);
  assert.deepEqual(record.deletedFiles, plannedFiles);
  assert.ok(verify(null, Buffer.from(JSON.stringify(record)), record.publicKey, Buffer.from(signature, 'base64')));
});

const panicRevision = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';
function simulation() {
  const posts = [];
  const state = { director: { rehearsal: true, live: 'off', stage: { connected: false }, panicRevision: null },
    serverEpoch: 7, records: [], drawKeyLocked: false, avatar: { enabled: true }, stageMode: 'lottery', nextPrize: {} };
  function respond(body) {
    if (!body) return state;
    posts.push(body);
    if (body.action === 'set-draw-key-lock') state.drawKeyLocked = body.locked;
    if (body.action === 'restore' && body.panicRevision === state.director.panicRevision) {
      state.avatar.enabled = true;
      state.director.panicRevision = null;
    }
    return { ok: true, state, drawKeyLocked: state.drawKeyLocked };
  }
  return { state, posts, respond };
}

async function rehearsal(t) {
  const { state, posts, respond } = simulation();
  const server = createServer(async (req, res) => {
    let bytes = '';
    for await (const chunk of req) bytes += chunk;
    res.end(JSON.stringify(respond(bytes && JSON.parse(bytes))));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { state, posts, config: { origin, duration: 0.03, interval: 1 } };
}

test('#11 API and CLI refuse live servers before launch or POST', async t => {
  const { state, posts, config } = await rehearsal(t);
  const script = fileURLToPath(new URL('../scripts/single-pc-occlusion-drill.mjs', import.meta.url));
  for (const rehearsal of [false, undefined]) {
    state.director.rehearsal = rehearsal;
    const args = ['--url', config.origin];
    const report = await drill(options(args), { launchImpl() { throw Error('unexpected launch'); } });
    assert.equal(report.exitCode, 1);
    assert.equal(report.verdict, 'SETUP ERROR');
    assert.match(report.errors[0], /non-rehearsal/);
    await assert.rejects(promisify(execFile)(process.execPath, [script, ...args]), e =>
      e.code === 1 && /SETUP ERROR/.test(e.stdout) && /non-rehearsal/.test(e.stderr));
  }
  state.director.rehearsal = true;
  delete state.serverEpoch;
  assert.match((await drill(config)).errors[0], /serverEpoch/);
  assert.deepEqual(posts, []);
});

test('#11 injected fetch rejects a live baseline without browser or controls', async () => {
  const { state, posts, respond } = simulation();
  state.director.rehearsal = false;
  const report = await drill(options([]), {
    fetchImpl: (_, req) => Response.json(respond(req.body)),
    launchImpl: () => assert.fail('unexpected launch'),
  });
  assert.match(report.errors[0], /non-rehearsal/);
  assert.equal(report.exitCode, 1);
  assert.deepEqual(posts, []);
});

const page = {
  call() {}, front() {},
  window: () => ({ bounds: { windowState: 'fullscreen', top: 0, left: 0, width: 960, height: 640 } }),
  evaluate: expr => expr.includes('...window.drill') ? {
    primary: true, locked: true, drops: 0, keys: ['Space', 'Enter', 'ArrowRight', 'KeyD'],
  } : true,
};

test('#24 drill completes panic and cleanup but cannot clear one PC without a rig', async () => {
  const { state, respond } = simulation();
  const report = await drill({ ...options([]), duration: 0.03 }, {
    fetchImpl: (_, req) => Response.json(respond(req.body && JSON.parse(req.body))),
    launchImpl() {
      state.director.stage = { connected: true, lastSeen: Date.now(), rigReady: false };
      return page;
    },
    coverImpl: () => page,
    pressImpl(_, code) {
      if (code === 'KeyX') {
        state.avatar.enabled = false;
        state.director.panicRevision = panicRevision;
      }
    },
    sleepImpl() {},
  });
  assert.deepEqual(report.errors, []);
  assert.equal(report.panicVerified, true);
  assert.equal(state.avatar.enabled, true);
  assert.equal(state.drawKeyLocked, false);
  assert.equal(report.rigObserved, false);
  assert.equal(report.exitCode, 1);
  assert.match(report.verdict, /^INCOMPLETE/);
});

for (const [scenario, injected] of [
  ['restart', false], ['delayed panic', false], ['restart', true], ['delayed panic', true],
  ['exit rehearsal', true], ['unlock retry', true],
]) {
  test('#11 Shift+X interrupted during ' + scenario + (injected ? ' (injected)' : ' (HTTP)'), async t => {
    const { state, posts, respond, config } = injected ? simulation() : await rehearsal(t);
    let signal;
    const report = await drill(config ?? { ...options([]), duration: 0.03 }, {
      fetchImpl: injected ? (_, req) => {
        const body = req.body && JSON.parse(req.body);
        if (scenario === 'unlock retry' && body?.locked === false) {
          posts.push(body);
          state.serverEpoch++;
          return new Response(null, { status: 503 });
        }
        return Response.json(respond(body));
      } : fetch,
      launchImpl() {
        state.director.stage = { connected: true, lastSeen: Date.now(), rigReady: true };
        return page;
      },
      coverImpl: () => page,
      pressImpl(_, code) {
        if (code !== 'KeyX') return;
        signal = 'SIGINT';
        if (scenario === 'restart') state.serverEpoch++;
      },
      isInterrupted: () => signal,
      sleepImpl() {
        if (signal) {
          if (scenario === 'exit rehearsal') state.director.rehearsal = false;
          state.avatar.enabled = false;
          state.director.panicRevision = panicRevision;
        }
      },
    });
    assert.equal(report.exitCode, 2);
    assert.match(report.errors[0], /SIGINT/);
    const lock = { action: 'set-draw-key-lock', locked: true };
    assert.equal(report.errors.some(e => e.includes('serverEpoch mismatch')), scenario !== 'delayed panic');
    if (scenario === 'restart' || scenario === 'exit rehearsal') {
      assert.deepEqual(posts, [lock]);
    } else {
      assert.deepEqual(posts, [lock, { action: 'restore', panicRevision }, { ...lock, locked: false }]);
    }
  });
}

test('#24 only a full run with an observed rig clears one PC', () => {
  const report = { errors: [], rigObserved: false };
  const verdict = duration => computeVerdict(report, { started: true, duration });
  assert.equal(verdict(600).exitCode, 1);
  assert.match(verdict(600).verdict, /^INCOMPLETE/);
  assert.match(report.incompleteReason, /watchdog/);
  report.rigObserved = true;
  assert.deepEqual(verdict(599), { exitCode: 0, verdict: 'SMOKE PASS (Short Run — Repeat 600s for 1 PC Clearance)' });
  assert.deepEqual(verdict(600), { exitCode: 0, verdict: 'PASS (1 PC Cleared)' });
  report.errors.push('failure');
  assert.equal(verdict(600).exitCode, 2);
});
