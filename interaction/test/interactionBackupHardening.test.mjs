import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs, { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createStore } from '../server/store.mjs';
import {
  createBackup, main, purgeData, restoreBackup, verifyBackup, verifyPurgeReceipt,
} from '../scripts/interactionBackup.mjs';

const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const save = (file, value) => writeFile(file, JSON.stringify(value));
const dry = { dryRun: true };

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'interaction-backup-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const dir = join(root, 'data');
  const store = createStore(dir);
  await store.ready;
  const savedFile = '0123456789ab-results.xlsx';
  await store.saveImport(savedFile, Buffer.from([0, 255, 1]));
  await save(join(dir, 'quiz.json'), { ...await store.read('quiz'), lastImport: { savedFile } });
  await mkdir(join(dir, 'audio'));
  await writeFile(join(dir, 'audio', 'cue.wav'), Buffer.from([255, 0, 4]));
  await writeFile(join(dir, 'audit.ndjson'), '{}\n');
  const names = [...(await readdir(dir)).filter(n => n.endsWith('.json')),
    'audio/cue.wav', 'audit.ndjson', 'imports/' + savedFile].sort();
  return { root, dir, names, backup: join(root, 'backup'), target: join(root, 'target'),
    receipt: join(root, 'receipts', 'signed.json') };
}

test('create plans without writes and verifies into an empty directory', async t => {
  const { root, dir, backup, names } = await fixture(t);
  const out = join(backup, 'nested');
  assert.deepEqual(await createBackup(dir, out, dry), { ok: true, ...dry, count: names.length, files: names, out });
  assert.deepEqual(await readdir(root), ['data']);
  await mkdir(backup);
  const { verified, ...manifest } = await createBackup(dir, backup, { verify: true });
  assert.equal(verified, true);
  assert.deepEqual(manifest, await readJson(join(backup, 'manifest.json')));
  assert.deepEqual(manifest.files.map(f => f.name), names);
  await assert.rejects(createBackup(dir, backup, dry), { code: 'BACKUP_NOT_EMPTY' });
  await assert.rejects(createBackup(dir, join(dir, 'out')), { code: 'OVERLAPPING_DIRECTORIES' });
});

// Replace a built-in only for the duration of one serial test operation.
async function inject(t, method, replacement, operation) {
  const mock = t.mock.method(fs, method, replacement(fs[method]));
  syncBuiltinESMExports();
  try { await operation(); }
  finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
}

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('A-F03 interrupted purge binds the original owner, paths and bytes before any further deletion', async t => {
  const { dir, receipt, names } = await fixture(t);
  let removed = 0;
  await inject(t, 'unlink', unlink => async file => {
    if (removed) throw new Error('interrupted');
    await unlink(file);
    removed++;
  }, () => assert.rejects(purgeData(dir, 'Owner A', receipt), /interrupted/));
  assert.equal(removed, 1);
  assert.equal(existsSync(join(dir, names[0])), false);
  const pending = await readJson(receipt);
  assert.equal(pending.status, 'PENDING');
  assert.equal(pending.owner, 'Owner A');
  assert.deepEqual(pending.plannedFiles, names);
  assert.deepEqual(Object.keys(pending.plannedDigests).sort(), names);
  const cue = join(dir, 'audio/cue.wav');
  const bytes = await readFile(cue);
  assert.deepEqual(pending.plannedDigests['audio/cue.wav'], { size: bytes.length, sha256: sha(bytes) });

  async function refused(owner, code, extra = []) {
    const files = [receipt, ...names.slice(1).map(name => join(dir, name)), ...extra];
    const snapshot = () => Promise.all(files.map(file => readFile(file)));
    const before = await snapshot();
    for (const dryRun of [true, false]) {
      await assert.rejects(purgeData(dir, owner, receipt, { dryRun }), { code, status: 409 });
      assert.deepEqual(await snapshot(), before);
    }
  }
  await refused('Owner B', 'PURGE_OWNER_MISMATCH');
  const added = join(dir, 'new.pdf');
  await writeFile(added, 'new');
  await refused('Owner A', 'PURGE_PLAN_CHANGED', [added]);
  await fs.unlink(added);
  await writeFile(cue, Buffer.from(bytes).reverse());
  await refused('Owner A', 'PURGE_PLAN_CHANGED');
  await writeFile(cue, bytes);

  const digests = pending.plannedDigests;
  const { [names[0]]: first, ...missing } = digests;
  for (const changes of [
    { plannedFiles: [...names, names[0]] },
    { plannedDigests: missing },
    { plannedDigests: { ...digests, 'extra.pdf': first } },
    { plannedDigests: { ...digests, [names[0]]: { ...first, size: -1 } } },
    { plannedDigests: { ...digests, [names[0]]: { ...first, sha256: 'bad' } } },
  ]) {
    await save(receipt, { ...pending, ...changes });
    await assert.rejects(purgeData(dir, 'Owner A', receipt), { code: 'RECEIPT_EXISTS' });
  }
  await save(receipt, pending);
  await writeFile(join(dir, 'notes.txt'), 'keep');
  await purgeData(dir, ' Owner A ', receipt);
  assert.deepEqual(await readdir(dir), ['notes.txt']);
  const verified = await verifyPurgeReceipt(receipt);
  assert.equal(verified.owner, 'Owner A');
  assert.deepEqual(verified.deletedFiles, names);
  await assert.rejects(purgeData(dir, 'Owner A', receipt), { code: 'RECEIPT_EXISTS' });
});

test('A-F16 quiz state and import hashes are checked independently of manifest integrity', async t => {
  const { dir, backup, target } = await fixture(t);
  const quiz = await readJson(join(dir, 'quiz.json'));
  const original = quiz.lastImport.savedFile;
  const bytes = await readFile(join(dir, 'imports', original));
  const sha256 = sha(bytes);
  const savedFile = sha256.slice(0, 12) + '-results.xlsx';
  await writeFile(join(dir, 'imports', savedFile), bytes);
  quiz.lastImport = { savedFile, sha256 };
  quiz.importedHashes = [sha256];
  await save(join(dir, 'quiz.json'), quiz);
  const manifest = await createBackup(dir, backup);
  assert.ok((await verifyBackup(backup)).ok);
  assert.ok((await restoreBackup(backup, target)).verified);

  async function rejects(changes, code) {
    const data = Buffer.from(JSON.stringify({ ...quiz, ...changes }));
    await writeFile(join(dir, 'quiz.json'), data);
    await assert.rejects(createBackup(dir, backup + '-bad'), { code: code ?? 'INVALID_DATA_DIRECTORY' });
    await writeFile(join(backup, 'quiz.json'), data);
    const entry = manifest.files.find(f => f.name === 'quiz.json');
    Object.assign(entry, { size: data.length, sha256: sha(data) });
    await save(join(backup, 'manifest.json'), manifest);
    await assert.rejects(verifyBackup(backup), { code: code ?? 'INCOMPLETE_BACKUP' });
    await assert.rejects(restoreBackup(backup, target + '-bad'), { code: code ?? 'INCOMPLETE_BACKUP' });
  }
  for (const qualifiedTopN of [undefined, {}, [{}]]) await rejects({ ranked: [], qualifiedTopN });
  await rejects({ lastImport: [] });
  await rejects({ importedHashes: ['invalid'] });
  for (const invalid of ['', 'not-a-hash']) await rejects({ lastImport: { savedFile, sha256: invalid } });
  await rejects({ lastImport: { sha256 } }, 'MISSING_IMPORT_FILE');
  await rejects({ lastImport: { savedFile: original, sha256 } }, 'IMPORT_CHECKSUM_MISMATCH');
  const wrong = sha256.slice(0, -1) + (sha256.endsWith('0') ? '1' : '0');
  await rejects({ lastImport: { savedFile, sha256: wrong } }, 'IMPORT_CHECKSUM_MISMATCH');
});

test('failed promotion recreates empty output and removes the populated stage', async t => {
  const { root, dir, backup } = await fixture(t);
  await mkdir(backup);
  await inject(t, 'rename', rename => async (src, dest) => {
    if (dest === backup) throw new Error('promotion failed');
    return rename(src, dest);
  }, () => assert.rejects(createBackup(dir, backup), /promotion failed/));
  assert.deepEqual(await readdir(backup), []);
  assert.deepEqual((await readdir(root)).sort(), ['backup', 'data']);
});

test('restore detects corruption during copy even with post-verify disabled and cleans stage', async t => {
  const { root, dir, backup, target } = await fixture(t);
  await createBackup(dir, backup);
  await inject(t, 'copyFile', copy => async (src, dest, mode) => {
    await copy(src, dest, mode);
    if (src.endsWith('quiz.json')) await writeFile(dest, 'changed');
  }, () => assert.rejects(restoreBackup(backup, target, { verify: false }), { code: 'CHECKSUM_MISMATCH' }));
  assert.deepEqual((await readdir(root)).sort(), ['backup', 'data']);
});

test('restore plans and copies every byte into new and empty targets without the manifest', async t => {
  const { dir, backup, names, target } = await fixture(t);
  const manifest = await createBackup(dir, backup);
  assert.deepEqual(Object.keys(manifest), ['schemaVersion', 'createdAt', 'files']);
  assert.deepEqual(await restoreBackup(backup, target, dry),
    { ok: true, ...dry, from: backup, target, count: names.length, files: names });
  assert.equal(existsSync(target), false);
  for (const dest of [target, target + '-empty']) {
    if (dest !== target) await mkdir(dest);
    assert.deepEqual(await restoreBackup(backup, dest), { ok: true, count: names.length, target: dest, verified: true });
    for (const name of names) assert.deepEqual(await readFile(join(dest, name)), await readFile(join(dir, name)));
    assert.equal(existsSync(join(dest, 'manifest.json')), false);
  }
  await writeFile(join(target, 'roster.json'), 'live');
  await assert.rejects(restoreBackup(backup, target), { code: 'TARGET_NOT_EMPTY', status: 409 });
  assert.equal(await readFile(join(target, 'roster.json'), 'utf8'), 'live');
});

test('restore refuses overlap, repository, tampering and missing core state before creating target', async t => {
  const { dir, backup, target } = await fixture(t);
  const manifest = await createBackup(dir, backup);
  await assert.rejects(restoreBackup(backup, join(backup, 'child')), { code: 'OVERLAPPING_DIRECTORIES' });
  await assert.rejects(restoreBackup(backup, process.cwd()), { code: 'PATH_INSIDE_REPO' });
  const roster = join(backup, 'roster.json');
  await writeFile(roster, '{}');
  await assert.rejects(restoreBackup(backup, target), { code: 'CHECKSUM_MISMATCH' });
  await rm(roster);
  manifest.files = manifest.files.filter(f => f.name !== 'roster.json');
  await save(join(backup, 'manifest.json'), manifest);
  await assert.rejects(restoreBackup(backup, target), { code: 'INCOMPLETE_BACKUP' });
  assert.equal(existsSync(target), false);
});

test('manifest validation precedes lookup, including case collisions and corrupt JSON', async t => {
  const { dir, backup } = await fixture(t);
  const manifest = await createBackup(dir, backup);
  const file = join(backup, 'manifest.json');
  for (const name of ['../x', 'a\\b', 'a\0b', 'a\tb', 'C:x', './x', 'a//b', 'Roster.json']) {
    await save(file, { ...manifest, files: [{ ...manifest.files[0], name }, ...manifest.files] });
    await assert.rejects(verifyBackup(backup), { code: 'INVALID_MANIFEST' });
  }
  await writeFile(file, '{');
  await assert.rejects(verifyBackup(backup), { code: 'INVALID_MANIFEST' });
});

test('junctions and symlinks block create, purge, verify and restore', async t => {
  const { root, dir, backup, target } = await fixture(t);
  const link = join(dir, 'junction');
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  const outside = join(root, 'outside');
  await mkdir(outside);
  try { await symlink(outside, link, type); }
  catch (error) {
    if (['EPERM', 'ENOSYS', 'EACCES'].includes(error.code)) return t.skip(error.code);
    throw error;
  }
  const unsafe = { code: 'UNSAFE_LINK' };
  await assert.rejects(createBackup(dir, backup), unsafe);
  await assert.rejects(purgeData(dir, 'Owner'), unsafe);
  assert.deepEqual((await readdir(root)).sort(), ['data', 'outside']);
  await rm(link);
  await createBackup(dir, backup);
  const linked = join(backup, 'junction');
  await symlink(outside, linked, type);
  await assert.rejects(verifyBackup(backup), unsafe);
  await assert.rejects(restoreBackup(backup, target), unsafe);
  await assert.rejects(purgeData(dir, 'Owner', linked), unsafe);
  await assert.rejects(verifyPurgeReceipt(linked), unsafe);
  assert.equal(existsSync(target), false);
});

test('purge preview preserves bytes and signed receipt covers three manual tasks', async t => {
  const { dir, names, receipt } = await fixture(t);
  for (const folder of ['imports', 'exports']) {
    await assert.rejects(purgeData(dir, 'Owner', join(dir, folder, 'receipt.json'), dry),
      { code: 'INVALID_RECEIPT_PATH' });
  }
  const snapshot = () => Promise.all(names.map(name => readFile(join(dir, name))));
  const before = await snapshot();
  const plan = await purgeData(dir, ' Owner ', receipt, dry);
  assert.deepEqual(plan, { ok: true, ...dry, owner: 'Owner', count: names.length, plannedFiles: names,
    receipt, manualChecklist: plan.manualChecklist });
  assert.deepEqual(await snapshot(), before);
  assert.equal(existsSync(dirname(receipt)), false);
  await purgeData(dir, 'Owner', receipt);
  const record = await readJson(receipt);
  const result = await verifyPurgeReceipt(receipt);
  assert.equal(result.ok, true);
  assert.equal(result.owner, 'Owner');
  assert.equal(result.utc, record.utc);
  assert.equal(result.hkt, record.hkt);
  assert.equal(Date.parse(result.utc), Date.parse(result.hkt));
  assert.equal(result.count, names.length);
  assert.deepEqual(result.deletedFiles, names);
  assert.deepEqual(result.manualChecklist, plan.manualChecklist);
  assert.deepEqual(result.manualChecklist.map(item => item.task.split(' ')[0]), ['Local', 'Mentimeter', 'Cloudflare']);
  assert.match(result.publicKeySha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(await readdir(dir), []);
});

test('receipt distinguishes malformed or pending records from signature failures', async t => {
  const { dir, receipt } = await fixture(t);
  await purgeData(dir, 'Owner', receipt);
  const record = await readJson(receipt);
  const checklist = record.manualChecklist;
  for (const change of [{ owner: 'Other' }, { deletedFiles: [] },
    { manualChecklist: [{ ...checklist[0], confirmed: true }, ...checklist.slice(1)] }]) {
    await save(receipt, { ...record, ...change });
    await assert.rejects(verifyPurgeReceipt(receipt), { code: 'INVALID_SIGNATURE' });
  }
  for (const change of [{ manualChecklist: checklist.slice(1) }, { deletedFiles: ['../x'] },
    { manualChecklist: [checklist[0], checklist[0], checklist[2]] },
    { hkt: '2000-01-01T00:00:00.000+08:00' }, { signature: '!' }]) {
    await save(receipt, { ...record, ...change });
    await assert.rejects(verifyPurgeReceipt(receipt), { code: 'INVALID_RECEIPT' });
  }
  await save(receipt, { status: 'PENDING' });
  await assert.rejects(verifyPurgeReceipt(receipt), { code: 'PENDING_RECEIPT', status: 409 });
  await writeFile(receipt, '{');
  await assert.rejects(verifyPurgeReceipt(receipt), { code: 'INVALID_RECEIPT' });
});

test('CLI routes verification, previews and live commands and rejects invalid options', async t => {
  const { dir, backup, target, receipt } = await fixture(t);
  const create = ['create', '--data-dir', dir, '--out', backup];
  const restore = ['restore', '--from', backup, '--data-dir', target];
  const purge = ['purge', '--confirm-owner', 'Owner', '--data-dir', target, '--out-receipt', receipt];
  assert.ok((await main([...create, '--dry-run'])).dryRun);
  assert.ok((await main([...create, '--verify'])).verified);
  assert.ok((await main(['verify', '--from', backup])).ok);
  assert.ok((await main([...restore, '--dry-run'])).dryRun);
  assert.ok((await main([...restore, '--verify'])).verified);
  assert.ok((await main([...purge, '--dry-run'])).dryRun);
  assert.ok((await main(purge)).ok);
  for (const command of ['verify', 'verify-receipt']) assert.ok((await main([command, '--receipt', receipt])).ok);
  const usage = await main(['--help']);
  for (const flag of ['restore', 'verify-receipt', '--verify', '--dry-run']) assert.ok(usage.includes(flag));
  await assert.rejects(main(['unknown']), { code: 'UNKNOWN_COMMAND' });
  for (const args of [['create', '--bad'], ['restore', '--from'], ['purge', 'extra'], ['purge', '--verify'],
    ['verify', '--from', backup, '--receipt', receipt]]) {
    await assert.rejects(main(args), { code: 'INVALID_ARGUMENTS' });
  }
});
