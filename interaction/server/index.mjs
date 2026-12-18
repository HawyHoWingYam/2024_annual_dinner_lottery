import { once } from 'node:events';
import { lstatSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInteractionApp } from './app.mjs';
import { outsideRepo, problem } from './store.mjs';

export const DEFAULT_PORT = 18890;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000;
const controls = /[\x00-\x1f\x7f]/;
const pathKey = p => process.platform === 'win32' ? p.toLowerCase() : p;
const networkPath = /^[\\/]{2}/;

export function parsePort(raw, { allowEphemeral = false } = {}) {
  if (raw == null) return DEFAULT_PORT;
  if (typeof raw === 'string') {
    if (controls.test(raw)) throw new Error('INVALID_PORT');
    raw = raw.trim();
    if (!raw) return DEFAULT_PORT;
    if (!/^\d{1,5}$/.test(raw)) throw new Error('INVALID_PORT');
    raw = Number(raw);
  }
  if (!Number.isSafeInteger(raw) || raw < (allowEphemeral ? 0 : 1) || raw > 65535) {
    throw new Error('INVALID_PORT');
  }
  return raw;
}

export function parseHost(raw) {
  if (raw == null) return DEFAULT_HOST;
  if (typeof raw !== 'string' || controls.test(raw)) throw new Error('INVALID_HOST');
  const host = raw.trim().toLowerCase();
  if (['', DEFAULT_HOST, 'localhost'].includes(host)) return DEFAULT_HOST;
  if (host === '::1' || host === '[::1]') return '::1';
  throw new Error('INVALID_HOST');
}

function localPath(value) {
  if (typeof value !== 'string' || controls.test(value) || networkPath.test(value.trim())) {
    throw problem('INVALID_DATA_DIR');
  }
  const absolute = path.resolve(value.trim());
  if (networkPath.test(absolute)) throw problem('INVALID_DATA_DIR');
  return absolute;
}

export function validateDataDir(explicitDir, { env = process.env } = {}) {
  let candidate = explicitDir ?? env.INTERACTION_DATA_DIR;
  if (candidate == null || (typeof candidate === 'string' && !controls.test(candidate) && !candidate.trim())) {
    candidate = path.join(localPath(env.LOCALAPPDATA || os.tmpdir()), 'HanaMusubiInteractionData');
  }
  const absolute = localPath(candidate);
  const prefixes = new Set();
  for (const base of [os.tmpdir(), env.LOCALAPPDATA]) {
    if (typeof base !== 'string' || !base.trim() || networkPath.test(base.trim()) || controls.test(base)) continue;
    const prefix = path.resolve(base);
    prefixes.add(pathKey(prefix));
    try {
      prefixes.add(pathKey(realpathSync.native(prefix)));
    } catch {
      // A configured prefix may not exist yet.
    }
  }
  for (let dir = absolute; ; dir = path.dirname(dir)) {
    let stat;
    try {
      stat = lstatSync(dir, { throwIfNoEntry: false });
    } catch (err) {
      if (err.code === 'ENOTDIR') throw problem('INVALID_DATA_DIR');
      throw err;
    }
    if (stat?.isSymbolicLink()) throw problem('UNSAFE_LINK');
    if (stat && !stat.isDirectory()) throw problem('INVALID_DATA_DIR');
    if (dir === path.dirname(dir) || (stat && prefixes.has(pathKey(dir)))) break;
  }
  return outsideRepo(absolute);
}

export function sanitizeErrorMessage(err) {
  try {
    const code = err?.code;
    const message = String(err?.message ?? err);
    const line = code ? '[' + code + '] ' + message : message;
    return line.split(/[\r\n]\s*at\s+/)[0]
      .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ')
      .replace(/Bearer\s+[^\s"',;}]+/gi, 'Bearer [REDACTED]')
      .replace(/([#?&](?:t|c|m|sig|token|secret|key|auth|password)=)[^&#\s]+/gi, '$1[REDACTED]')
      .replace(/((?:adminBearerSecret|playerHmacSecret|x-admin-secret|authorization|secret|token|password|api[_-]?key|hmac)["']?\s*[:=]\s*["']?)(?!Bearer \[REDACTED\]|\[REDACTED\])[^\s"',;}]+/gi, '$1[REDACTED]')
      .slice(0, 300);
  } catch {
    return 'Unknown error';
  }
}

async function closeServer(server, timeoutMs) {
  const timer = setTimeout(() => server.closeAllConnections?.(), timeoutMs);
  timer.unref();
  try {
    await new Promise((resolve, reject) => {
      server.close(err => err ? reject(err) : resolve());
      server.closeIdleConnections?.();
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function startInteractionServer({
  env = process.env, port, host, dataDir, shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  createApp = createInteractionApp, processObj = process, logger = console,
  allowEphemeral = false, installSignalHandlers = true,
} = {}) {
  const resolvedPort = parsePort(port ?? env.INTERACTION_PORT, { allowEphemeral });
  const resolvedHost = parseHost(host ?? env.INTERACTION_HOST);
  const resolvedDataDir = validateDataDir(dataDir, { env });
  const requested = Number(shutdownTimeoutMs);
  const timeoutMs = Number.isNaN(requested) ? DEFAULT_SHUTDOWN_TIMEOUT_MS : Math.min(60000, Math.max(10, requested));
  const app = createApp({ dataDir: resolvedDataDir });
  let server;
  try {
    await app.locals.store.ready;
    server = app.listen(resolvedPort, resolvedHost);
    await once(server, 'listening');
  } catch (err) {
    try {
      await app.locals.close?.();
    } catch {
      // Preserve the original startup error.
    }
    throw err;
  }

  // The app's server.close wrapper also calls locals.close for event streams.
  const closeApp = app.locals.close?.bind(app.locals);
  let stoppingApp;
  if (closeApp) app.locals.close = () => stoppingApp ??= Promise.resolve().then(closeApp);

  let closingPromise;
  function shutdown() {
    if (closingPromise) return closingPromise;
    closingPromise = Promise.resolve().then(async () => {
      const results = await Promise.allSettled([app.locals.close?.(), closeServer(server, timeoutMs)]);
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    });
    if (installSignalHandlers !== false) {
      processObj.off('SIGINT', onSignal);
      processObj.off('SIGTERM', onSignal);
    }
    return closingPromise;
  }

  function onSignal(signal) {
    shutdown(signal).catch(err => {
      processObj.exitCode = 1;
      logger.error('[interaction] shutdown failed:', sanitizeErrorMessage(err));
    });
  }

  const boundPort = server.address()?.port ?? resolvedPort;
  const urlHost = resolvedHost === '::1' ? '[::1]' : resolvedHost;
  logger.log('A3 http://' + urlHost + ':' + boundPort);
  if (installSignalHandlers !== false) {
    processObj.on('SIGINT', onSignal);
    processObj.on('SIGTERM', onSignal);
  }
  return { app, server, host: resolvedHost, port: boundPort, dataDir: resolvedDataDir, shutdown };
}

export function isMainModule(metaUrl, argv1) {
  if (typeof argv1 !== 'string' || !argv1) return false;
  return pathKey(path.resolve(fileURLToPath(metaUrl))) === pathKey(path.resolve(argv1));
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    await startInteractionServer();
  } catch (err) {
    console.error('[interaction] startup failed:', sanitizeErrorMessage(err));
    process.exitCode = 1;
  }
}
