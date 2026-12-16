import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { appendFile, copyFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const defaults = Object.freeze({
  eventTitle: '百農社年度聚餐', portalBaseUrl: 'https://example.workers.dev',
  mentiJoinUrl: 'https://www.menti.com/', mentiPresentationId: '',
  picsContact: '[待填聯絡人]', picsAddress: '[待填地址]', purgeDate: '[待填清理日期]',
});

export function problem(code, status = 400) {
  return Object.assign(new Error(code), { code, status });
}

export function contains(parent, child) {
  const rel = path.relative(parent, child);
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

// Check the nearest existing ancestor too, including junctions and short Windows paths.
export function outsideRepo(input) {
  const absolute = path.resolve(input);
  let base = absolute;
  while (true) {
    try {
      if (lstatSync(base).isSymbolicLink()) throw problem('UNSAFE_LINK');
      break;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      const parent = path.dirname(base);
      if (parent === base) throw problem('PATH_ROOT_MISSING');
      base = parent;
    }
  }
  const canonical = path.resolve(realpathSync.native(base), path.relative(base, absolute));
  if (contains(root, absolute) || contains(realpathSync.native(root), canonical)) {
    throw problem('PATH_INSIDE_REPO');
  }
  return canonical;
}

export function resolveDataDir(explicitDir) {
  return outsideRepo(explicitDir || process.env.INTERACTION_DATA_DIR ||
    path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'HanaMusubiInteractionData'));
}

export async function writeJsonAtomic(filePath, obj, { keepBackup = true } = {}) {
  const file = outsideRepo(filePath);
  const temp = file + '.' + process.pid + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(obj, null, 2) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (keepBackup) {
      try {
        await copyFile(file, temp + '.bak');
        await rename(temp + '.bak', file + '.bak');
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    await rename(temp, file);
  } finally {
    await Promise.all([temp, temp + '.bak'].map(f => rm(f, { force: true })));
  }
}

const queues = new Map();
export function createStore(dataDir) {
  const dir = resolveDataDir(dataDir);
  const file = name => outsideRepo(path.join(dir, name));
  function withLock(fn) {
    const task = (queues.get(dir) || Promise.resolve()).then(fn);
    const tail = task.catch(() => {}).finally(() => {
      if (queues.get(dir) === tail) queues.delete(dir);
    });
    queues.set(dir, tail);
    return task;
  }
  const read = async name => JSON.parse(await readFile(file(name + '.json'), 'utf8'));
  const write = (name, value) => writeJsonAtomic(file(name + '.json'), value);
  const audit = (action, actor, details) => appendFile(file('audit.ndjson'),
    JSON.stringify({ ts: new Date().toISOString(), action,
      actor: typeof actor === 'string' && actor.trim() ? actor.trim().slice(0, 100) : 'A3', details }) + '\n',
    { mode: 0o600, flush: true });

  async function init() {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const ensure = async (name, value) => {
      try { return await read(name); }
      catch (e) {
        if (e.code !== 'ENOENT') throw e;
        await write(name, value);
        return value;
      }
    };
    await ensure('roster', { schemaVersion: 1, locked: false, lockedAt: null, sourceCsvSha256: null, participants: [] });
    await ensure('config', defaults);
    const generate = () => randomBytes(32).toString('hex');
    const secrets = await ensure('secrets', { playerHmacSecret: generate(), adminBearerSecret: '', cloudBaseUrl: '' });
    if (!secrets.playerHmacSecret) await write('secrets', { ...secrets, playerHmacSecret: generate() });
    await appendFile(file('audit.ndjson'), '', { mode: 0o600 });
  }
  const ready = withLock(init);
  return { dir, ready, read, write, audit, withLock };
}
