import { randomBytes } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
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
  if (typeof input !== 'string' || !input.trim() || input.includes('\0') || /^(?:\\\\|\/\/)/.test(input)) {
    throw problem('UNSAFE_PATH');
  }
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

const defaultsFs = { open, copyFile, rename, rm, readFile, appendFile, mkdir };

export async function writeJsonAtomic(filePath, obj, { keepBackup = true, fsOps } = {}) {
  const json = JSON.stringify(obj, null, 2);
  if (json === undefined) throw problem('INVALID_JSON_VALUE');
  return writeAtomic(filePath, json + '\n', keepBackup, fsOps);
}

async function writeAtomic(filePath, data, keepBackup, fsOps) {
  const fs = { ...defaultsFs, ...fsOps };
  const file = outsideRepo(filePath);
  const cleanup = f => retryTransientFs(() => fs.rm(f, { force: true }),
    { maxAttempts: 3, baseDelayMs: 10 }).catch(() => {});

  for (let attempt = 1; ; attempt++) {
    const temp = file + '.' + process.pid + '.' + randomBytes(8).toString('hex') + '.tmp';
    const backup = temp + '.bak';
    let tempCreated = false;
    let bakCreated = false;
    try {
      try {
        const handle = await fs.open(temp, 'wx', 0o600);
        tempCreated = true;
        try {
          await handle.writeFile(data);
          await handle.sync();
        } finally {
          await handle.close();
        }
      } catch (err) {
        if (attempt >= 6 || !(TRANSIENT_FS_ERRORS.has(err.code) || err.code === 'EEXIST')) throw err;
        await sleep(15 * attempt);
        continue;
      }
      if (keepBackup) {
        try {
          await retryTransientFs(() => fs.copyFile(file, backup, constants.COPYFILE_EXCL));
          bakCreated = true;
        } catch (err) {
          if (err.code === 'EEXIST' && attempt < 6) continue;
          if (err.code !== 'ENOENT') throw err;
        }
        if (bakCreated) {
          await retryTransientFs(async () => {
            const handle = await fs.open(backup, 'r+');
            try { await handle.sync(); }
            finally { await handle.close(); }
          });
          await retryTransientFs(() => fs.rename(backup, file + '.bak'));
          bakCreated = false;
        }
      }
      await retryTransientFs(() => fs.rename(temp, file));
      tempCreated = false;
      return;
    } finally {
      if (tempCreated) await cleanup(temp);
      if (bakCreated) await cleanup(backup);
    }
  }
}

const queues = new Map();
export function createStore(dataDir, { fsOps } = {}) {
  const { mkdir, appendFile, readFile } = { ...defaultsFs, ...fsOps };
  const dir = resolveDataDir(dataDir);
  function file(name, suffix = '') {
    if (typeof name !== 'string' || !name.trim() || name.includes('\0')) throw problem('UNSAFE_PATH');
    const candidate = path.resolve(dir, name + suffix);
    if (!contains(dir, candidate)) throw problem('UNSAFE_PATH');
    let segment = dir;
    for (const part of ['', ...path.relative(dir, candidate).split(path.sep)]) {
      segment = path.join(segment, part);
      const stat = lstatSync(segment, { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isSymbolicLink()) throw problem('UNSAFE_LINK');
    }
    const canonical = outsideRepo(candidate);
    if (!contains(dir, canonical)) throw problem('UNSAFE_PATH');
    return canonical;
  }
  const importsDir = () => file('imports');
  const audioDir = () => file('audio');
  const importPath = name => {
    if (typeof name !== 'string' || !/^[a-f0-9]{12}-[\p{L}\p{N}_. -]+\.xlsx$/u.test(name)) throw problem('INVALID_IMPORT_NAME');
    return file(path.join('imports', name));
  };
  const saveImport = async (name, bytes) => {
    await mkdir(importsDir(), { recursive: true, mode: 0o700 });
    await writeAtomic(importPath(name), bytes, false, fsOps);
  };
  function withLock(fn) {
    const task = (queues.get(dir) || Promise.resolve()).then(fn);
    const tail = task.catch(() => {}).finally(() => {
      if (queues.get(dir) === tail) queues.delete(dir);
    });
    queues.set(dir, tail);
    return task;
  }
  const read = async name => JSON.parse(await retryTransientFs(() => readFile(file(name, '.json'), 'utf8')));
  const write = async (name, value) => {
    // A participant-only update must retain the roster's lock and schema metadata.
    if (name === 'roster' && Array.isArray(value?.participants) && Object.keys(value).length === 1) {
      value = { ...await read(name), participants: value.participants };
    }
    return writeJsonAtomic(file(name, '.json'), value, { fsOps });
  };
  const audit = (action, actor, details) => retryTransientFs(() => appendFile(file('audit.ndjson'),
    JSON.stringify({ ts: new Date().toISOString(), action,
      actor: typeof actor === 'string' && actor.trim() ? actor.trim().slice(0, 100) : 'A3', details }) + '\n',
    { mode: 0o600, flush: true }));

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
