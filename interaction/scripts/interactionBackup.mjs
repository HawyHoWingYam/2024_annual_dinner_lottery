import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, mkdir, open, readdir, readFile, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { contains, outsideRepo, problem, resolveDataDir, writeJsonAtomic } from '../server/store.mjs';

const usage = [
  'Stop the interaction server first. Store backups securely outside the repository.',
  'interactionBackup.mjs create --out <backupDir> [--data-dir <dir>]',
  'interactionBackup.mjs verify --from <backupDir>',
  'interactionBackup.mjs purge --confirm-owner <ownerName> [--data-dir <dir>] [--out-receipt <file>]',
  'Purge removes local data and secrets. Clean up backup copies and cloud data separately.',
].join('\n');

function directory(value) {
  if (!value?.trim()) throw problem('MISSING_DIRECTORY');
  const dir = outsideRepo(value);
  if (contains(dir, fileURLToPath(import.meta.url))) throw problem('UNSAFE_DIRECTORY');
  return dir;
}

async function inventory(dir, prefix = '', directories) {
  const files = [];
  for (const entry of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const name = prefix + entry.name;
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
  for await (const data of createReadStream(path.join(dir, name))) {
    hash.update(data);
    size += data.length;
  }
  return { name, size, sha256: hash.digest('hex') };
}

export async function createBackup(dataDir, out) {
  const dir = directory(resolveDataDir(dataDir));
  const backup = directory(out);
  if (contains(dir, backup) || contains(backup, dir)) throw problem('OVERLAPPING_DIRECTORIES');
  const names = await inventory(dir);
  if (!names.length || names.includes('manifest.json')) throw problem('INVALID_DATA_DIRECTORY');
  await mkdir(backup, { recursive: true, mode: 0o700 });
  if ((await readdir(backup)).length) throw problem('BACKUP_NOT_EMPTY');
  const files = [];
  for (const name of names) {
    const target = path.join(backup, name);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(path.join(dir, name), target);
    await chmod(target, 0o600);
    files.push(await describe(backup, name));
  }
  const manifest = { schemaVersion: 1, createdAt: new Date().toISOString(), files };
  await writeJsonAtomic(path.join(backup, 'manifest.json'), manifest);
  return manifest;
}

export async function verifyBackup(from) {
  const dir = directory(from);
  const actual = new Set(await inventory(dir));
  if (!actual.delete('manifest.json')) throw problem('MISSING_MANIFEST');
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  if (manifest?.schemaVersion !== 1 || typeof manifest.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(manifest.createdAt)) || !Array.isArray(manifest.files) || !manifest.files.length) {
    throw problem('INVALID_MANIFEST');
  }
  const seen = new Set();
  for (const entry of manifest.files) {
    const { name, size, sha256 } = entry ?? {};
    if (typeof name !== 'string' || name.split('/').some(s => !s || s === '.' || s === '..' || /[\\:]/.test(s)) ||
        seen.has(name) || name === 'manifest.json' || !Number.isSafeInteger(size) || size < 0 ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw problem('INVALID_MANIFEST');
    seen.add(name);
    if (!actual.delete(name)) throw problem('MISSING_FILE');
    const check = await describe(dir, name);
    if (check.size !== size || check.sha256 !== sha256) throw problem('CHECKSUM_MISMATCH');
  }
  if (actual.size) throw problem('UNEXPECTED_FILE');
  return { ok: true, count: seen.size };
}

export async function purgeData(dataDir, owner, outReceipt) {
  if (!owner?.trim() || owner.startsWith('--')) throw problem('OWNER_REQUIRED');
  const dir = directory(resolveDataDir(dataDir));
  const receipt = outsideRepo(outReceipt || path.join(dir, 'purge-receipt.json'));
  if (contains(path.join(dir, 'audio'), receipt)) throw problem('INVALID_RECEIPT_PATH');
  const directories = [];
  const names = await inventory(dir, '', directories);
  if (!names.includes('roster.json') && !names.includes('audit.ndjson')) throw problem('INVALID_DATA_DIRECTORY');
  const deletedFiles = names.filter(name =>
    name.startsWith('audio/') ||
    /^(?:(?:roster|quiz|race|audio|secrets|config)\.json|audit\.ndjson)(?:\.bak|\.\d+\.[a-f0-9]+\.tmp(?:\.bak)?)?$/i.test(name) ||
    /^imports\/[^/]+\.xlsx\.\d+\.[a-f0-9]+\.tmp$/i.test(name) ||
    /\.(?:xlsx|pdf)(?:\.bak)?$/i.test(name));
  if (/\.(?:xlsx|pdf)$/i.test(receipt) || /^(roster|quiz|race|audio|secrets|config)\.json$|^audit\.ndjson$/i.test(path.basename(receipt))) {
    throw problem('INVALID_RECEIPT_PATH');
  }
  await mkdir(path.dirname(receipt), { recursive: true, mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const time = new Date();
  const record = {
    schemaVersion: 1, owner: owner.trim(), deletedFiles, utc: time.toISOString(),
    hkt: new Date(time.getTime() + 8 * 3600000).toISOString().replace('Z', '+08:00'),
    manualChecklist: [
      { task: 'Local backups, downloads, prints and print queues', confirmed: false },
      { task: 'Mentimeter presentation, responses and exports', confirmed: false },
      { task: 'Cloudflare secrets, Durable Object state and identifiable logs', confirmed: false },
    ],
    algorithm: 'Ed25519', publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
  };
  // Reserve the destination and flush the unsigned plan before deleting anything.
  // Publish the signed record only after every unlink succeeds.
  const reservation = await open(receipt, 'wx', 0o600).catch(e => {
    if (e.code === 'EEXIST') throw problem('RECEIPT_EXISTS');
    throw e;
  });
  try {
    await reservation.writeFile(JSON.stringify({ status: 'PENDING', owner: record.owner, plannedFiles: deletedFiles }));
    await reservation.sync();
  } finally {
    await reservation.close();
  }
  for (const name of deletedFiles) await unlink(path.join(dir, name));
  for (const name of directories) {
    if (name === 'audio' || name.startsWith('audio/')) await rmdir(path.join(dir, name));
  }
  await rmdir(path.join(dir, 'imports')).catch(e => {
    if (!['ENOENT', 'ENOTEMPTY'].includes(e.code)) throw e;
  });
  const signature = sign(null, Buffer.from(JSON.stringify(record)), privateKey).toString('base64');
  await writeJsonAtomic(receipt, { ...record, signature }, { keepBackup: false });
  return { ok: true, count: deletedFiles.length, receipt };
}

export async function main(args) {
  if (args.includes('--help') || !args.length) return usage;
  const [command, ...rest] = args;
  const flags = { create: ['out', 'data-dir'], verify: ['from'], purge: ['data-dir', 'confirm-owner', 'out-receipt'] };
  if (!Object.hasOwn(flags, command)) throw problem('UNKNOWN_COMMAND');
  const { values: v } = parseArgs({ args: rest, options: Object.fromEntries(
    flags[command].map(key => [key, { type: 'string' }])) });
  switch (command) {
    case 'create': return createBackup(v['data-dir'], v.out);
    case 'verify': return verifyBackup(v.from);
    case 'purge': return purgeData(v['data-dir'], v['confirm-owner'], v['out-receipt']);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(await main(process.argv.slice(2))); }
  catch (err) {
    console.error(err.code || 'BACKUP_FAILED');
    process.exitCode = 1;
  }
}
