import { createHash } from 'node:crypto';
import { watch, lstatSync, constants as fsConstants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contains, outsideRepo, problem } from './store.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
export const MAX_WATCH_FILE_BYTES = 15 * 1024 * 1024;

const networkPath = /^[\\/]{2}/;
const mtimeNs = info => info.mtimeNs ?? BigInt(Math.round(info.mtimeMs * 1e6));
const id = value => value == null ? undefined : BigInt(value);

function sameIdentity(a, b) {
  // Minimal stats (e.g. test doubles) may omit identity; real filesystems always report it.
  if (a.ino == null || b.ino == null) return true;
  if (typeof a.ino === 'bigint' && typeof b.ino === 'bigint') {
    return id(a.dev) === id(b.dev) && a.ino === b.ino;
  }
  // NTFS 64-bit inodes exceed Number.MAX_SAFE_INTEGER; match float64 precision if either stat lacked { bigint: true }.
  return id(a.dev) === id(b.dev) && Number(a.ino) === Number(b.ino);
}

// Handles may report float millisecond mtimes while bigint lstat reports exact nanoseconds
// (whose BigInt mtimeMs truncates, whereas float mtimeMs rounds near .9999ms).
const toMs = info => info.mtimeNs != null ? Number(info.mtimeNs) / 1e6 : Number(info.mtimeMs);
const sameMtime = (a, b) => a.mtimeNs != null && b.mtimeNs != null
  ? a.mtimeNs === b.mtimeNs
  : Math.abs(toMs(a) - toMs(b)) < 0.5;

export function safeWatchDir(input) {
  if (typeof input !== 'string' || input.length > 500 || /[\0\r\n]/.test(input) || !input.trim() ||
      networkPath.test(input) || networkPath.test(input.trim())) throw problem('WATCH_DIR_INVALID');
  let dir;
  try { dir = outsideRepo(input); }
  catch (err) {
    if (err.code === 'UNSAFE_LINK') throw problem('WATCH_DIR_INVALID');
    throw err;
  }
  if (networkPath.test(dir) || path.dirname(dir) === dir || contains(dir, repoRoot)) throw problem('WATCH_DIR_INVALID');
  return dir;
}

export function createDownloadsWatcher({
  onFileReady, hasImported = () => false, pollIntervalMs = 250, settleMs = 300, maxFileBytes = MAX_WATCH_FILE_BYTES,
  fsOps = null,
}) {
  // Bind lazily so injected doubles and module-level mocks both take effect.
  const op = name => fsOps?.[name] ?? ({ watch, lstatSync, lstat, open, readdir })[name];
  let active, pending = Promise.resolve();
  const processed = new Set();
  const status = () => ({
    running: Boolean(active), dirPath: active?.dir || '', lastError: active?.error ?? null,
    lastScanAt: active?.lastScanAt ?? null,
  });

  async function inspect(session, fileName, filePath, info) {
    if (info.isSymbolicLink?.() || !info.isFile() || BigInt(info.size) <= 0n) {
      session.files.delete(fileName);
      return;
    }
    const size = BigInt(info.size), modified = mtimeNs(info);
    let record = session.files.get(fileName);
    if (record?.size !== size || record.modified !== modified || !sameIdentity(record, info)) {
      record = { size, modified, dev: id(info.dev), ino: id(info.ino), firstStableAt: performance.now() };
      session.files.set(fileName, record);
    }
    if (record.done) return;
    if (size > BigInt(maxFileBytes)) {
      record.failed = record.done = true;
      throw problem('BODY_TOO_LARGE', 413);
    }
    if (performance.now() - record.firstStableAt < settleMs) return;
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    let fh, buffer;
    try {
      fh = await op('open')(filePath, openFlags);
    } catch (err) {
      session.files.delete(fileName);
      if (err.code === 'ELOOP') throw problem('UNSAFE_LINK');
      throw err;
    }
    try {
      const handleStat = await fh.stat({ bigint: true });
      if (!handleStat.isFile() || BigInt(handleStat.size) <= 0n) {
        session.files.delete(fileName);
        return;
      }
      if (BigInt(handleStat.size) > BigInt(maxFileBytes)) {
        record.failed = record.done = true;
        throw problem('BODY_TOO_LARGE', 413);
      }
      if (session !== active || BigInt(handleStat.size) !== size ||
          !sameMtime(handleStat, info) || !sameIdentity(handleStat, info)) {
        session.files.delete(fileName);
        return;
      }
      // Windows may lack O_NOFOLLOW. Check the path again with the handle pinned.
      const currentLink = await op('lstat')(filePath, { bigint: true });
      if (session !== active || currentLink.isSymbolicLink?.() || !currentLink.isFile() ||
          !sameIdentity(currentLink, handleStat)) {
        session.files.delete(fileName);
        return;
      }
      buffer = await fh.readFile();
      const after = await fh.stat({ bigint: true });
      if (session !== active || !after.isFile() || BigInt(after.size) !== size ||
          !sameMtime(after, info) || BigInt(buffer.length) !== size ||
          BigInt(buffer.length) > BigInt(maxFileBytes)) {
        session.files.delete(fileName);
        return;
      }
    } finally {
      await fh.close();
    }
    if (session !== active) return;
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    if (!processed.has(sha256) && !await hasImported(sha256)) {
      if (session !== active) return;
      try {
        await onFileReady({ filePath, fileName, buffer, sha256 });
        session.error = null;
      } catch (err) {
        // Avoid repeatedly parsing an unchanged invalid workbook on every poll.
        record.failed = record.done = err.status === 422 || err.status === 409;
        throw err;
      }
    }
    if (!processed.has(sha256)) {
      if (processed.size >= 1000) processed.delete(processed.values().next().value);
      processed.add(sha256);
    }
    record.done = true;
  }

  async function scan(session, manual) {
    if (session !== active) return;
    // An operator can rescan after fixing a mapping without renaming the workbook.
    if (manual) {
      for (const record of session.files.values()) if (record.failed) record.done = false;
    }
    const dir = safeWatchDir(session.dir);
    const dirInfo = await op('lstat')(dir);
    if (dirInfo.isSymbolicLink?.() || (typeof dirInfo.isDirectory === 'function' && !dirInfo.isDirectory())) {
      throw problem('WATCH_DIR_INVALID');
    }
    const files = await op('readdir')(dir, { withFileTypes: true });
    const names = new Set(files.filter(f => !f.isSymbolicLink?.() && f.isFile() && !/^(?:\.|~\$)/.test(f.name) &&
      /\.xlsx$/i.test(f.name)).map(f => f.name));
    for (const key of session.files.keys()) if (!names.has(key)) session.files.delete(key);
    const entries = [];
    for (const name of names) {
      if (session !== active) return;
      try {
        const filePath = outsideRepo(path.join(dir, name));
        const info = await op('lstat')(filePath, { bigint: true });
        if (info.isSymbolicLink?.() || !info.isFile()) {
          session.files.delete(name);
          continue;
        }
        entries.push({ name, filePath, info, modified: mtimeNs(info) });
      } catch (err) {
        session.files.delete(name);
        if (err.code !== 'ENOENT') session.error = err.code || 'WATCH_READ_FAILED';
      }
    }
    entries.sort((a, b) => a.modified === b.modified ? a.name.localeCompare(b.name) :
      a.modified < b.modified ? -1 : 1);
    for (const { name, filePath, info } of entries) {
      if (session !== active) return;
      try { await inspect(session, name, filePath, info); }
      catch (err) {
        if (err.code !== 'ENOENT') session.error = err.code || 'WATCH_READ_FAILED';
      }
    }
    session.lastScanAt = new Date().toISOString();
  }

  function scanNow(manual = true) {
    const session = active;
    if (!session) return Promise.reject(problem('WATCH_NOT_RUNNING', 409));
    pending = pending.then(() => scan(session, manual)).catch(err => {
      session.error = err.code || 'WATCH_SCAN_FAILED';
    });
    return pending.then(status);
  }

  function closeWatch(session) {
    try { session?.handle?.close(); } catch { /* Already closed or unavailable. */ }
  }

  function stop() {
    const session = active;
    active = null;
    closeWatch(session);
    clearInterval(session?.timer);
    return pending.then(status);
  }

  async function start(dirPath) {
    let dir;
    try {
      dir = safeWatchDir(dirPath);
      for (const candidate of [path.resolve(dirPath), dir]) {
        const info = op('lstatSync')(candidate);
        if (info.isSymbolicLink?.() || !info.isDirectory()) throw problem('WATCH_DIR_INVALID');
      }
    } catch { throw problem('WATCH_DIR_INVALID'); }
    stop();
    const session = active = { dir, files: new Map() };
    function schedule() {
      if (active !== session || session.scheduled) return;
      session.scheduled = true;
      scanNow(false).finally(() => { session.scheduled = false; });
    }
    try {
      session.handle = op('watch')(dir, { persistent: false }, schedule);
      session.handle.on('error', () => closeWatch(session));
    } catch { /* Polling also works on filesystems without watch support. */ }
    session.timer = setInterval(schedule, pollIntervalMs);
    session.timer.unref();
    return scanNow();
  }

  return { start, stop, scanNow, status };
}
