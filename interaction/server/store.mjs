import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { appendFile, copyFile, lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const CORE_STATE_FILES = Object.freeze(['roster', 'config', 'audio', 'race', 'quiz', 'secrets']);
export const audioDefaults = Object.freeze({
  schemaVersion: 1, enabled: false, volume: 0.9, sinkId: '', stopSeq: 0, lastManualCue: null,
});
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

const TRANSIENT_FS_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);

export async function retryTransientFs(fn, { maxAttempts = 6, baseDelayMs = 15 } = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!TRANSIENT_FS_ERRORS.has(err?.code) || attempt === maxAttempts) throw err;
      await sleep(baseDelayMs * attempt);
    }
  }
}

export async function writeJsonAtomic(filePath, obj, { keepBackup = true } = {}) {
  return writeAtomic(filePath, JSON.stringify(obj, null, 2) + '\n', keepBackup);
}

async function writeAtomic(filePath, data, keepBackup) {
  const file = outsideRepo(filePath);
  const temp = file + '.' + process.pid + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (keepBackup) {
      try {
        await retryTransientFs(() => copyFile(file, temp + '.bak'));
        await retryTransientFs(() => rename(temp + '.bak', file + '.bak'));
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    await retryTransientFs(() => rename(temp, file));
  } finally {
    await Promise.all([temp, temp + '.bak'].map(f =>
      retryTransientFs(() => rm(f, { force: true }), { maxAttempts: 3, baseDelayMs: 10 }).catch(() => {})));
  }
}

const queues = new Map();
export function createStore(dataDir) {
  const dir = resolveDataDir(dataDir);
  const file = name => outsideRepo(path.join(dir, name));
  const importsDir = () => file('imports');
  const audioDir = () => file('audio');
  const importPath = name => {
    if (!/^[a-f0-9]{12}-[\p{L}\p{N}_. -]+\.xlsx$/u.test(name)) throw problem('INVALID_IMPORT_NAME');
    return outsideRepo(path.join(importsDir(), name));
  };
  const saveImport = async (name, bytes) => {
    await mkdir(importsDir(), { recursive: true, mode: 0o700 });
    await writeAtomic(importPath(name), bytes, false);
  };
  function withLock(fn) {
    const task = (queues.get(dir) || Promise.resolve()).then(fn);
    const tail = task.catch(() => {}).finally(() => {
      if (queues.get(dir) === tail) queues.delete(dir);
    });
    queues.set(dir, tail);
    return task;
  }
  const read = async name => JSON.parse(await readFile(file(name + '.json'), 'utf8'));
  const write = async (name, value) => {
    // A participant-only update must retain the roster's lock and schema metadata.
    if (name === 'roster' && Array.isArray(value?.participants) && Object.keys(value).length === 1) {
      value = { ...await read(name), participants: value.participants };
    }
    return writeJsonAtomic(file(name + '.json'), value);
  };
  const audit = (action, actor, details) => appendFile(file('audit.ndjson'),
    JSON.stringify({ ts: new Date().toISOString(), action,
      actor: typeof actor === 'string' && actor.trim() ? actor.trim().slice(0, 100) : 'A3', details }) + '\n',
    { mode: 0o600, flush: true });

  async function init() {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const initial = new Set((await readdir(dir)).map(name => name.toLowerCase()));
    const initialized = initial.has('audit.ndjson') || CORE_STATE_FILES.some(name =>
      initial.has(name + '.json') || initial.has(name + '.json.bak'));
    const ensure = async (name, value) => {
      try { return await read(name); }
      catch (e) {
        if (name === 'secrets' && e instanceof SyntaxError) throw problem('INVALID_SECRETS_STATE', 500);
        if (e.code !== 'ENOENT') throw e;
        const stateFile = name + '.json';
        const backupFile = stateFile + '.bak';
        const backup = await lstat(file(backupFile)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (backup || initial.has(backupFile) || (name === 'secrets' && initialized)) {
          throw Object.assign(problem('PRIMARY_STATE_MISSING', 500), { stateFile, backupFile });
        }
        await write(name, value);
        return value;
      }
    };
    await ensure('roster', { schemaVersion: 1, locked: false, lockedAt: null, sourceCsvSha256: null, participants: [] });
    await ensure('config', defaults);
    await ensure('audio', audioDefaults);
    await ensure('race', {
      schemaVersion: 1, sourceMode: 'local-sim', fallbackMode: 'none', lastSnapshot: null, history: [],
    });
    await ensure('quiz', {
      schemaVersion: 1, settingsLocked: false, settingsLockedAt: null,
      settings: {
        questionCount: 6, sessionBlocks: 1, speedWeight: 15, rankMode: 'weighted',
        topN: 50, prizeCount: 3, minCorrect: 1, allowGuests: true, allowIneligible: true,
        downloadsDir: '', mapping: null, answerKey: null,
      },
      rankingLocked: false, rankingLockedAt: null, stageView: 'standby',
      importedHashes: [], lastImport: null, ranked: [], qualifiedTopN: [],
      cutoffRank: null, cutoffScoreDisplay: null, quarantined: [], winners: [],
    });
    const generate = () => randomBytes(32).toString('hex');
    const secrets = await ensure('secrets', { playerHmacSecret: generate(), adminBearerSecret: '', cloudBaseUrl: '' });
    if (!secrets || typeof secrets !== 'object' || typeof secrets.playerHmacSecret !== 'string' ||
        !secrets.playerHmacSecret.trim()) throw problem('INVALID_SECRETS_STATE', 500);
    await appendFile(file('audit.ndjson'), '', { mode: 0o600 });
  }
  const ready = withLock(init);
  return { dir, ready, read, write, audit, withLock, importPath, saveImport, audioDir };
}
