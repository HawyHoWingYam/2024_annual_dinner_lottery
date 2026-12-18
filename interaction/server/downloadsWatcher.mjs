import { createHash } from 'node:crypto';
import { watch, statSync } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contains, outsideRepo, problem } from './store.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
export const MAX_WATCH_FILE_BYTES = 15 * 1024 * 1024;

export function safeWatchDir(input) {
  if (typeof input !== 'string' || !input.trim()) throw problem('WATCH_DIR_INVALID');
  const dir = outsideRepo(input);
  if (path.dirname(dir) === dir || contains(dir, repoRoot)) throw problem('WATCH_DIR_INVALID');
  return dir;
}

export function createDownloadsWatcher({
  onFileReady, hasImported = () => false, pollIntervalMs = 250, settleMs = 300, maxFileBytes = MAX_WATCH_FILE_BYTES,
}) {
  let active, pending = Promise.resolve();
  const processed = new Set();
  const status = () => ({
    running: Boolean(active), dirPath: active?.dir || '', lastError: active?.error ?? null,
    lastScanAt: active?.lastScanAt ?? null,
  });

  async function inspect(session, fileName, filePath, info) {
    if (!info.isFile() || !info.size) {
      session.files.delete(fileName);
      return;
    }
    const { size, mtimeMs } = info;
    let record = session.files.get(fileName);
    if (record?.size !== size || record.mtimeMs !== mtimeMs) {
      record = { size, mtimeMs, firstStableAt: performance.now() };
      session.files.set(fileName, record);
    }
    if (record.done) return;
    if (size > maxFileBytes) {
      record.failed = record.done = true;
      throw problem('BODY_TOO_LARGE', 413);
    }
    if (performance.now() - record.firstStableAt < settleMs) return;
    const buffer = await readFile(filePath);
    const after = await lstat(filePath);
    if (session !== active || !after.isFile() || after.size !== size ||
        after.mtimeMs !== mtimeMs || buffer.length !== size) return;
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
    processed.add(sha256);
    record.done = true;
  }

  async function scan(session, manual) {
    if (session !== active) return;
    // An operator can rescan after fixing a mapping without renaming the workbook.
    if (manual) {
      for (const record of session.files.values()) if (record.failed) record.done = false;
    }
    const files = await readdir(outsideRepo(session.dir), { withFileTypes: true });
    const names = new Set(files.filter(f => f.isFile() && !/^(?:\.|~\$)/.test(f.name) &&
      /\.xlsx$/i.test(f.name)).map(f => f.name));
    for (const key of session.files.keys()) if (!names.has(key)) session.files.delete(key);
    const entries = [];
    for (const name of names) {
      if (session !== active) return;
      try {
        const filePath = outsideRepo(path.join(session.dir, name));
        const info = await lstat(filePath);
        entries.push({ name, filePath, info });
      } catch (err) {
        if (err.code !== 'ENOENT') session.error = err.code || 'WATCH_READ_FAILED';
      }
    }
    entries.sort((a, b) => (a.info.mtimeMs - b.info.mtimeMs) || a.name.localeCompare(b.name));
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

  function stop() {
    const session = active;
    active = null;
    session?.handle?.close();
    clearInterval(session?.timer);
    return pending.then(status);
  }

  async function start(dirPath) {
    let dir;
    try {
      dir = safeWatchDir(dirPath);
      if (!statSync(dir).isDirectory()) throw problem('WATCH_DIR_INVALID');
    } catch { throw problem('WATCH_DIR_INVALID'); }
    stop();
    const session = active = { dir, files: new Map() };
    function schedule() {
      if (active !== session || session.scheduled) return;
      session.scheduled = true;
      scanNow(false).finally(() => { session.scheduled = false; });
    }
    try {
      session.handle = watch(dir, { persistent: false }, schedule);
      session.handle.on('error', () => session.handle.close());
    } catch { /* Polling also works on filesystems without watch support. */ }
    session.timer = setInterval(schedule, pollIntervalMs);
    session.timer.unref();
    return scanNow();
  }

  return { start, stop, scanNow, status };
}
