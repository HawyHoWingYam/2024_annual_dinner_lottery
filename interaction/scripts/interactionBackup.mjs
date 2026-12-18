import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { CORE_STATE_FILES, contains, outsideRepo, problem, resolveDataDir, retryTransientFs, writeJsonAtomic } from '../server/store.mjs';

const usage = [
  'Stop the interaction server first. Store backups securely outside the repository.',
  'interactionBackup.mjs create --out <backupDir> [--data-dir <dir>] [--verify] [--dry-run]',
  'interactionBackup.mjs verify --from <backupDir> | verify --receipt <file>',
  'interactionBackup.mjs verify-receipt --receipt <file>',
  'interactionBackup.mjs restore --from <backupDir> [--data-dir <dir>] [--verify] [--dry-run]',
  'interactionBackup.mjs purge --confirm-owner <ownerName> [--data-dir <dir>] [--out-receipt <file>] [--dry-run]',
  'Purge removes local data and secrets. Clean up backup copies and cloud data separately.',
].join('\n');

function directory(value) {
  if (!value?.trim()) throw problem('MISSING_DIRECTORY');
  const dir = outsideRepo(value);
  if (contains(dir, fileURLToPath(import.meta.url))) throw problem('UNSAFE_DIRECTORY');
  return dir;
}

function safeName(name) {
  return typeof name === 'string' && name.split('/').every(part =>
    part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f]/.test(part));
}

async function assertSafeFile(rootDir, relativeName) {
  if (!safeName(relativeName)) throw problem('UNSAFE_LINK');
  const file = path.join(rootDir, relativeName);
  const stat = await lstat(file);
  if (stat.isSymbolicLink() || !stat.isFile() ||
      !contains(await realpath(rootDir), await realpath(file))) throw problem('UNSAFE_LINK');
  return file;
}

async function checkDirectory(root, dir) {
  const stat = await lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || !contains(root, await realpath(dir))) {
    throw problem('UNSAFE_LINK');
  }
}

async function inventory(dir, prefix = '', directories) {
  await checkDirectory(dir, path.join(dir, prefix));
  const files = [];
  for (const entry of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (!safeName(name) || entry.isSymbolicLink()) throw problem('UNSAFE_LINK');
    if (entry.isDirectory()) {
      files.push(...await inventory(dir, name + '/', directories));
      directories?.push(name); // Children first, including empty directories.
    } else if (entry.isFile()) files.push(name);
    else throw problem('UNSAFE_LINK');
  }
  return files.sort();
}

async function describe(dir, name) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const data of createReadStream(await assertSafeFile(dir, name))) {
    hash.update(data);
    size += data.length;
  }
  return { name, size, sha256: hash.digest('hex') };
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isSha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const schemas = {
  roster: v => v.schemaVersion === 1 && typeof v.locked === 'boolean' && Array.isArray(v.participants),
  config: v => ['eventTitle', 'portalBaseUrl', 'mentiJoinUrl'].every(key => typeof v[key] === 'string'),
  audio: v => v.schemaVersion === 1 && typeof v.enabled === 'boolean' && typeof v.volume === 'number',
  race: v => v.schemaVersion === 1 && typeof v.sourceMode === 'string' && Array.isArray(v.history),
  quiz: v => v.schemaVersion === 1 && object(v.settings) && Array.isArray(v.ranked) && Array.isArray(v.winners) &&
    Array.isArray(v.qualifiedTopN) && v.qualifiedTopN.length <= v.ranked.length &&
    (v.lastImport === null || v.lastImport === undefined || object(v.lastImport)) &&
    (v.importedHashes === undefined || (Array.isArray(v.importedHashes) && v.importedHashes.every(isSha256))),
  secrets: v => typeof v.playerHmacSecret === 'string' && v.playerHmacSecret.trim().length > 0,
};
const isCore = name => CORE_STATE_FILES.some(key => name.toLowerCase() === key + '.json');

async function validateState(dir, names, { partial = false, backup = false } = {}) {
  const error = partial ? 'RECEIPT_EXISTS' : backup ? 'INCOMPLETE_BACKUP' : 'INVALID_DATA_DIRECTORY';
  const files = new Map();
  for (const name of names) {
    const key = name.toLowerCase();
    if (files.has(key) && isCore(key)) throw problem(error);
    files.set(key, name);
  }
  if (files.has('manifest.json') || (!partial && !files.has('audit.ndjson'))) throw problem(error);
  let lastImport;
  for (const key of CORE_STATE_FILES) {
    const name = files.get(key + '.json');
    if (!name && partial) continue;
    if (!name) throw problem(error);
    const file = await assertSafeFile(dir, name);
    let value;
    try { value = JSON.parse(await readFile(file, 'utf8')); }
    catch { throw problem(error); }
    if (!object(value) || !schemas[key](value)) throw problem(error);
    if (key === 'quiz') lastImport = value.lastImport;
  }
  if (!partial && object(lastImport)) {
    const { savedFile: saved, sha256: expectedSha } = lastImport;
    if (expectedSha !== undefined) {
      if (!isSha256(expectedSha)) throw problem(error);
      if (typeof saved !== 'string' || !saved) throw problem('MISSING_IMPORT_FILE');
    }
    if (typeof saved !== 'string' || !saved) return;
    if (/[/\\]/.test(saved) || saved === '.' || saved === '..') throw problem('MISSING_IMPORT_FILE');
    const target = 'imports/' + saved;
    const importName = process.platform === 'win32' ? files.get(target.toLowerCase()) :
      (names.includes(target) ? target : null);
    if (!importName) throw problem('MISSING_IMPORT_FILE');
    if (expectedSha !== undefined) {
      const prefix = /^([a-f0-9]{12})-/.exec(saved);
      if (prefix && !expectedSha.startsWith(prefix[1])) throw problem('IMPORT_CHECKSUM_MISMATCH');
      if ((await describe(dir, importName)).sha256 !== expectedSha) throw problem('IMPORT_CHECKSUM_MISMATCH');
    }
  }
}

function isOwnedPurgeFile(name) {
  return /^(?:(?:roster|quiz|race|audio|secrets|config)\.json|audit\.ndjson)(?:\.bak|\.\d+\.[a-f0-9]+\.tmp(?:\.bak)?)?$/i.test(name) ||
    /^[^/]+\.pdf(?:\.bak)?$/i.test(name) ||
    /^imports\/[^/]+\.xlsx(?:\.bak|\.\d+\.[a-f0-9]+\.tmp(?:\.bak)?)?$/i.test(name) ||
    /^exports\/[^/]+\.(?:xlsx|pdf)(?:\.bak)?$/i.test(name) || /^audio\//i.test(name);
}

async function pendingReceipt(receipt, dir, expectedOwner) {
  let existing;
  try { existing = JSON.parse(await readFile(receipt, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw problem('RECEIPT_EXISTS');
  }
  const plan = existing?.plannedFiles;
  if (existing?.schemaVersion !== 1 || existing.status !== 'PENDING' || existing.signature ||
      existing.dataDir !== dir || typeof existing.owner !== 'string' || !existing.owner.trim() ||
      !Array.isArray(plan) || new Set(plan).size !== plan.length ||
      !plan.every(name => safeName(name) && isOwnedPurgeFile(name)) ||
      !plan.some(isCore)) throw problem('RECEIPT_EXISTS');
  const digests = existing.plannedDigests;
  if (digests !== undefined) {
    if (!object(digests) || Object.keys(digests).length !== plan.length) throw problem('RECEIPT_EXISTS');
    for (const name of plan) {
      const entry = digests[name];
      if (!object(entry) || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
          !isSha256(entry.sha256)) throw problem('RECEIPT_EXISTS');
    }
  }
  if (existing.owner !== expectedOwner) throw problem('PURGE_OWNER_MISMATCH', 409);
  return existing;
}

function separate(source, target) {
  if (contains(source, target) || contains(target, source)) throw problem('OVERLAPPING_DIRECTORIES');
}

async function emptyDestination(dir, code) {
  const stat = await lstat(dir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return false;
  if (stat.isSymbolicLink()) throw problem('UNSAFE_LINK');
  if (!stat.isDirectory() || (await readdir(dir)).length) {
    throw problem(code, code === 'TARGET_NOT_EMPTY' ? 409 : 400);
  }
  return true;
}

async function publish(target, existed, suffix, populate) {
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await checkDirectory(parent, parent);
  const stage = target + '.' + process.pid + '.' + randomBytes(8).toString('hex') + suffix;
  await mkdir(stage, { mode: 0o700 });
  let promoted = false;
  try {
    const result = await populate(stage);
    await checkDirectory(parent, parent);
    await checkDirectory(stage, stage);
    if (existed) {
      await checkDirectory(target, target);
      await retryTransientFs(() => rmdir(target)); // Only succeeds if still empty.
    }
    try {
      await retryTransientFs(() => rename(stage, target));
      promoted = true;
    } catch (error) {
      if (existed) await retryTransientFs(() => mkdir(target, { mode: 0o700 })).catch(e => {
        if (e.code !== 'EEXIST') throw e;
      });
      throw error;
    }
    return result;
  } finally {
    if (!promoted) await retryTransientFs(() => rm(stage, { recursive: true, force: true }));
  }
}

async function copyEntry(source, stage, name) {
  const file = await assertSafeFile(source, name);
  const target = path.join(stage, name);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await checkDirectory(stage, path.dirname(target));
  await copyFile(file, target, constants.COPYFILE_EXCL);
  await chmod(await assertSafeFile(stage, name), 0o600);
  return describe(stage, name);
}

export async function createBackup(dataDir, out, { dryRun = false, verify: runVerify = false } = {}) {
  const dir = directory(resolveDataDir(dataDir));
  const backup = directory(out);
  separate(dir, backup);
  const names = await inventory(dir);
  await validateState(dir, names);
  if (new Set(names.map(name => name.toLowerCase())).size !== names.length) throw problem('INVALID_MANIFEST');
  const existed = await emptyDestination(backup, 'BACKUP_NOT_EMPTY');
  if (dryRun) return { ok: true, dryRun: true, count: names.length, files: names, out: backup };

  const manifest = await publish(backup, existed, '.tmp', async stage => {
    const files = [];
    for (const name of names) files.push(await copyEntry(dir, stage, name));
    const record = { schemaVersion: 1, createdAt: new Date().toISOString(), files };
    await writeJsonAtomic(path.join(stage, 'manifest.json'), record, { keepBackup: false });
    return record;
  });
  if (!runVerify) return manifest;
  await verifyBackup(backup);
  return { ...manifest, verified: true };
}

function checkDigest(expected, actual) {
  if (actual.size !== expected.size || actual.sha256 !== expected.sha256) throw problem('CHECKSUM_MISMATCH');
}

async function readJson(file, code) {
  const text = await readFile(file, 'utf8');
  try { return JSON.parse(text); }
  catch { throw problem(code); }
}

async function verifiedManifest(dir) {
  const actual = new Set(await inventory(dir));
  if (!actual.delete('manifest.json')) throw problem('MISSING_MANIFEST');
  const manifest = await readJson(await assertSafeFile(dir, 'manifest.json'), 'INVALID_MANIFEST');
  if (manifest?.schemaVersion !== 1 || typeof manifest.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(manifest.createdAt)) || !Array.isArray(manifest.files) || !manifest.files.length) {
    throw problem('INVALID_MANIFEST');
  }
  const seen = new Set();
  for (const entry of manifest.files) {
    const { name, size, sha256 } = entry ?? {};
    if (!safeName(name) || seen.has(name.toLowerCase()) ||
        name.toLowerCase() === 'manifest.json' || !Number.isSafeInteger(size) || size < 0 ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw problem('INVALID_MANIFEST');
    seen.add(name.toLowerCase());
  }
  for (const entry of manifest.files) {
    const { name } = entry;
    if (!actual.delete(name)) throw problem('MISSING_FILE');
    checkDigest(entry, await describe(dir, name));
  }
  if (actual.size) throw problem('UNEXPECTED_FILE');
  await validateState(dir, manifest.files.map(f => f.name), { backup: true });
  return manifest;
}

export async function verifyBackup(from) {
  const manifest = await verifiedManifest(directory(from));
  return { ok: true, count: manifest.files.length };
}

export async function restoreBackup(from, dataDir, { dryRun = false, verify: runVerify = true } = {}) {
  const source = directory(from);
  const target = directory(resolveDataDir(dataDir));
  separate(source, target);
  // Keep the verified snapshot in memory so a replacement manifest cannot redirect copies.
  const { files } = await verifiedManifest(source);
  const names = files.map(f => f.name);
  const existed = await emptyDestination(target, 'TARGET_NOT_EMPTY');
  if (dryRun) return { ok: true, dryRun: true, from: source, target, count: files.length, files: names };

  await publish(target, existed, '.restore.tmp', async stage => {
    for (const entry of files) checkDigest(entry, await copyEntry(source, stage, entry.name));
    await validateState(stage, names);
  });
  if (runVerify) {
    for (const entry of files) checkDigest(entry, await describe(target, entry.name));
    await validateState(target, names);
  }
  return { ok: true, count: files.length, target, verified: Boolean(runVerify) };
}

const tasks = [
  'Local backups, downloads, prints and print queues',
  'Mentimeter presentation, responses and exports',
  'Cloudflare secrets, Durable Object state and identifiable logs',
];

export async function purgeData(dataDir, owner, outReceipt, { dryRun = false } = {}) {
  if (!owner?.trim() || owner.startsWith('--')) throw problem('OWNER_REQUIRED');
  const dir = directory(resolveDataDir(dataDir));
  const receipt = outsideRepo(outReceipt || path.join(dir, 'purge-receipt.json'));
  const relative = path.relative(dir, receipt).split(path.sep).join('/');
  const base = path.basename(receipt);
  if (!relative || /^(?:audio|imports|exports)(?:\/|$)/i.test(relative) || isOwnedPurgeFile(relative) || /\.(xlsx|pdf)$/i.test(base) ||
      isCore(base) || /^audit\.ndjson$/i.test(base) || /^manifest\.json$/i.test(relative)) {
    throw problem('INVALID_RECEIPT_PATH');
  }
  const existing = await pendingReceipt(receipt, dir, owner.trim());
  const directories = [];
  const names = await inventory(dir, '', directories);
  const remainingFiles = names.filter(isOwnedPurgeFile);
  if (existing) {
    const plannedSet = new Set(existing.plannedFiles);
    if (remainingFiles.some(name => !plannedSet.has(name))) throw problem('PURGE_PLAN_CHANGED', 409);
    if (existing.plannedDigests) {
      for (const name of remainingFiles) {
        const expected = existing.plannedDigests[name];
        const actual = await describe(dir, name);
        if (actual.size !== expected.size || actual.sha256 !== expected.sha256) {
          throw problem('PURGE_PLAN_CHANGED', 409);
        }
      }
    }
  }
  await validateState(dir, names, { partial: Boolean(existing) });
  const deletedFiles = existing ? [...existing.plannedFiles].sort() : remainingFiles;
  const manualChecklist = tasks.map(task => ({ task, confirmed: false }));
  if (dryRun) return {
    ok: true, dryRun: true, owner: owner.trim(), count: deletedFiles.length,
    plannedFiles: deletedFiles, receipt, manualChecklist,
  };
  await mkdir(path.dirname(receipt), { recursive: true, mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const time = new Date();
  const record = {
    schemaVersion: 1, owner: owner.trim(), deletedFiles, utc: time.toISOString(),
    hkt: new Date(time.getTime() + 8 * 3600000).toISOString().replace('Z', '+08:00'),
    manualChecklist,
    algorithm: 'Ed25519', publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
  };
  // Reserve the destination and flush the unsigned plan before deleting anything.
  // Publish the signed record only after every unlink succeeds.
  if (!existing) {
    const entries = await Promise.all(deletedFiles.map(name => describe(dir, name)));
    const pending = {
      schemaVersion: 1, status: 'PENDING', dataDir: dir, owner: record.owner,
      startedAt: record.utc, plannedFiles: deletedFiles,
      plannedDigests: Object.fromEntries(entries.map(({ name, size, sha256 }) => [name, { size, sha256 }])),
    };
    const reservation = await open(receipt, 'wx', 0o600).catch(e => {
      if (e.code === 'EEXIST') throw problem('RECEIPT_EXISTS');
      throw e;
    });
    try {
      await reservation.writeFile(JSON.stringify(pending));
      await reservation.sync();
    } finally {
      await reservation.close();
    }
  }
  for (const name of remainingFiles) {
    try { await unlink(await assertSafeFile(dir, name)); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  for (const name of directories) {
    if (!/^audio(?:\/|$)/i.test(name) && !/^imports$/i.test(name)) continue;
    await checkDirectory(dir, path.join(dir, name));
    await rmdir(path.join(dir, name)).catch(e => {
      if (e.code !== 'ENOENT' && !(e.code === 'ENOTEMPTY' && /^imports$/i.test(name))) throw e;
    });
  }
  const signature = sign(null, Buffer.from(JSON.stringify(record)), privateKey).toString('base64');
  await writeJsonAtomic(receipt, { ...record, signature }, { keepBackup: false });
  return { ok: true, count: deletedFiles.length, receipt };
}

function validTimes(utc, hkt) {
  if (typeof utc !== 'string' || typeof hkt !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(utc) ||
      !hkt.endsWith('+08:00')) return false;
  const time = Date.parse(utc);
  if (!Number.isFinite(time) || time !== Date.parse(hkt)) return false;
  const iso = value => new Date(value).toISOString().replace('.000Z', 'Z');
  return iso(time) === utc.replace('.000Z', 'Z') &&
    iso(time + 8 * 3600000) === hkt.replace('+08:00', 'Z').replace('.000Z', 'Z');
}

export async function verifyPurgeReceipt(receiptPath) {
  if (!receiptPath?.trim()) throw problem('INVALID_RECEIPT');
  const file = outsideRepo(receiptPath);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw problem('UNSAFE_LINK');
  const parsed = await readJson(file, 'INVALID_RECEIPT');
  if (!object(parsed)) throw problem('INVALID_RECEIPT');
  if (parsed.status === 'PENDING') throw problem('PENDING_RECEIPT', 409);
  const { signature, ...record } = parsed;
  const { owner, utc, hkt, deletedFiles, manualChecklist, publicKey } = record;
  if (record.schemaVersion !== 1 || typeof owner !== 'string' || !owner.trim() ||
      !validTimes(utc, hkt) || !Array.isArray(deletedFiles) || !deletedFiles.every(safeName) ||
      !Array.isArray(manualChecklist) || manualChecklist.length !== tasks.length ||
      !tasks.every(task => manualChecklist.some(item => item?.task === task && typeof item.confirmed === 'boolean')) ||
      record.algorithm !== 'Ed25519' || typeof publicKey !== 'string' ||
      !/^-----BEGIN PUBLIC KEY-----\s+[\w+/=\s]+-----END PUBLIC KEY-----\s*$/.test(publicKey) ||
      typeof signature !== 'string' || !signature || Buffer.from(signature, 'base64').toString('base64') !== signature) {
    throw problem('INVALID_RECEIPT');
  }
  let valid;
  try {
    const key = createPublicKey(publicKey);
    valid = key.asymmetricKeyType === 'ed25519' &&
      verify(null, Buffer.from(JSON.stringify(record)), key, Buffer.from(signature, 'base64'));
  } catch { throw problem('INVALID_SIGNATURE'); }
  if (!valid) throw problem('INVALID_SIGNATURE');
  return {
    ok: true, owner, utc, hkt, count: deletedFiles.length, deletedFiles, manualChecklist,
    publicKeySha256: createHash('sha256').update(publicKey).digest('hex'),
  };
}

export async function main(args) {
  if (args.includes('--help') || !args.length) return usage;
  const [command, ...rest] = args;
  const flags = {
    create: ['out', 'data-dir', 'verify', 'dry-run'],
    restore: ['from', 'data-dir', 'verify', 'dry-run'],
    verify: ['from', 'receipt'],
    'verify-receipt': ['receipt'],
    purge: ['data-dir', 'confirm-owner', 'out-receipt', 'dry-run'],
  };
  if (!Object.hasOwn(flags, command)) throw problem('UNKNOWN_COMMAND');
  const options = Object.fromEntries(flags[command].map(key =>
    [key, { type: ['dry-run', 'verify'].includes(key) ? 'boolean' : 'string' }]));
  let v;
  try { v = parseArgs({ args: rest, options, allowPositionals: false }).values; }
  catch (error) {
    if (error.code?.startsWith('ERR_PARSE_ARGS_')) throw problem('INVALID_ARGUMENTS');
    throw error;
  }
  const opts = { dryRun: v['dry-run'], verify: v.verify };
  switch (command) {
    case 'create': return createBackup(v['data-dir'], v.out, opts);
    case 'restore': return restoreBackup(v.from, v['data-dir'], opts);
    case 'verify':
      if (v.receipt === undefined) return verifyBackup(v.from);
      if (v.from !== undefined) throw problem('INVALID_ARGUMENTS');
      return verifyPurgeReceipt(v.receipt);
    case 'verify-receipt':
      if (!v.receipt) throw problem('INVALID_ARGUMENTS');
      return verifyPurgeReceipt(v.receipt);
    case 'purge': return purgeData(v['data-dir'], v['confirm-owner'], v['out-receipt'], opts);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(await main(process.argv.slice(2))); }
  catch (err) {
    console.error(err.code || 'BACKUP_FAILED');
    process.exitCode = 1;
  }
}
