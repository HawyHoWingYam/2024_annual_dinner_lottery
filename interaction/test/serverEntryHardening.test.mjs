import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { duplexPair } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createInteractionApp } from '../server/app.mjs';
import {
  DEFAULT_HOST, DEFAULT_PORT, DEFAULT_SHUTDOWN_TIMEOUT_MS, isMainModule,
  parsePort, parseHost, validateDataDir, sanitizeErrorMessage, startInteractionServer,
} from '../server/index.mjs';

const entry = new URL('../server/index.mjs', import.meta.url);
const repo = fileURLToPath(new URL('../../', import.meta.url));

function flipDriveCase(file) {
  const drive = file[0];
  return (drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()) + file.slice(1);
}

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interaction-entry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));
  return fs.realpathSync.native(dir);
}

function options(t) {
  return {
    env: {}, port: 0, allowEphemeral: true, dataDir: temp(t), processObj: new EventEmitter(),
    logger: { log: t.mock.fn(), error: t.mock.fn() },
  };
}

function mockApp(t, handler) {
  return {
    locals: { store: { ready: Promise.resolve() }, close: t.mock.fn() },
    listen: t.mock.fn((port, host) => http.createServer(handler).listen(port, host)),
  };
}

async function getHealth(t, server) {
  const request = async createConnection => {
    const req = http.get({
      host: DEFAULT_HOST, port: server.address().port, path: '/api/interaction/health',
      headers: { Connection: 'keep-alive' }, createConnection,
    });
    t.after(() => req.destroy());
    const [response] = await once(req, 'response');
    return response;
  };
  try {
    return await request();
  } catch (err) {
    if (err.code !== 'EACCES' || err.syscall !== 'connect') throw err;
    t.diagnostic('Loopback connect denied. Exercising Node HTTP over an in-memory stream pair.');
  }
  const [client, peer] = duplexPair();
  peer.once('close', () => client.destroy());
  client.once('close', () => peer.destroy());
  // Injected sockets bypass net.Server's connection counter. Wait for this one too.
  const closed = once(peer, 'close');
  const stop = server.close.bind(server);
  server.close = callback => stop(err => closed.then(() => callback(err)));
  server.emit('connection', peer);
  return request(() => client);
}

test('CLI guard isolates imports and reports invalid configuration without a stack', () => {
  const file = fileURLToPath(entry);
  assert.equal(isMainModule(entry.href, file), true);
  if (process.platform === 'win32') assert.equal(isMainModule(entry.href, flipDriveCase(file)), true);
  assert.equal(isMainModule(entry.href, 123), false);
  assert.equal(isMainModule(entry.href, undefined), false);
  assert.equal(isMainModule(entry.href, fileURLToPath(import.meta.url)), false);
  const run = args => spawnSync(process.execPath, [...process.execArgv, ...args], {
    encoding: 'utf8', timeout: 10000, env: { ...process.env, INTERACTION_PORT: 'invalid' },
  });
  const imported = run(['--input-type=module', '-e',
    'const before = process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");' +
    'await import(' + JSON.stringify(entry.href) + ');' +
    'if (before !== process.listenerCount("SIGINT") + process.listenerCount("SIGTERM")) process.exitCode = 2;']);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout + imported.stderr, '');
  const direct = run([file]);
  assert.equal(direct.status, 1);
  assert.equal(direct.stderr.trim(), '[interaction] startup failed: INVALID_PORT');
});

test('port accepts only bounded decimal integers and explicit ephemeral binding', () => {
  assert.equal(DEFAULT_PORT, 18890);
  assert.equal(DEFAULT_SHUTDOWN_TIMEOUT_MS, 5000);
  for (const value of [undefined, null, '', '   ', '18890', 18890]) assert.equal(parsePort(value), 18890);
  assert.equal(parsePort(' 8080 '), 8080);
  assert.equal(parsePort('00001'), 1);
  assert.equal(parsePort(65535), 65535);
  for (const value of [0, '0']) assert.equal(parsePort(value, { allowEphemeral: true }), 0);
  for (const value of [0, '0', '65536', 65536, '-1', -1, 1.5, '000001', '0x49ca', '1e4',
    '+18890', '18890.0', '18890\n', '\t', 'NaN', NaN, Infinity, {}, false]) {
    assert.throws(() => parsePort(value), { message: 'INVALID_PORT' });
  }
});

test('host allowlist normalizes only loopback addresses', () => {
  assert.equal(DEFAULT_HOST, '127.0.0.1');
  for (const value of [undefined, null, '', '  ', DEFAULT_HOST, 'localhost', 'LOCALHOST', ' localhost ']) {
    assert.equal(parseHost(value), DEFAULT_HOST);
  }
  for (const value of ['::1', '[::1]']) assert.equal(parseHost(value), '::1');
  for (const value of ['0.0.0.0', '::', '192.168.1.10', 'evil.example', '127.0.0.1\r\n', 123]) {
    assert.throws(() => parseHost(value), { message: 'INVALID_HOST' });
  }
});

test('data directory precedence, canonicalization and fallback checks', t => {
  const dir = temp(t);
  const env = { LOCALAPPDATA: dir, INTERACTION_DATA_DIR: path.join(dir, 'configured') };
  if (process.platform === 'win32') {
    const alternate = { INTERACTION_DATA_DIR: flipDriveCase(dir) };
    assert.equal(path.relative(dir, validateDataDir(undefined, { env: alternate })), '');
  }
  assert.equal(validateDataDir(' ' + dir + ' ', { env }), dir);
  for (const value of [null, undefined]) assert.equal(validateDataDir(value, { env }), env.INTERACTION_DATA_DIR);
  const fallback = path.join(dir, 'HanaMusubiInteractionData');
  assert.equal(validateDataDir('   ', { env }), fallback);
  assert.equal(validateDataDir(undefined, { env: { LOCALAPPDATA: dir } }), fallback);
  assert.equal(validateDataDir(null, { env: {} }), path.join(fs.realpathSync.native(os.tmpdir()), 'HanaMusubiInteractionData'));
  assert.throws(() => validateDataDir(null, { env: { LOCALAPPDATA: repo } }), { code: 'PATH_INSIDE_REPO' });
  assert.throws(() => validateDataDir(null, { env: { LOCALAPPDATA: '//remote/share' } }), { code: 'INVALID_DATA_DIR' });
  fs.writeFileSync(fallback, '');
  for (const value of [' ', fallback, path.join(fallback, 'child'), '\\\\server\\share\\dir', '//server/share/dir',
    ' \\\\?\\C:\\temp', '\\\\.\\pipe\\x', 'a\0b', 'a\nb', '\t', '\x7f', 1, {}]) {
    assert.throws(() => validateDataDir(value, { env }), { code: 'INVALID_DATA_DIR' });
  }
  for (const value of [repo, path.join(repo, 'interaction', 'missing'), 'interaction/../missing']) {
    assert.throws(() => validateDataDir(value), { code: 'PATH_INSIDE_REPO' });
  }
});

test('junctions to external and repository directories are rejected even above missing components', t => {
  const dir = temp(t);
  const target = path.join(dir, 'target');
  fs.mkdirSync(target);
  for (const [name, dest] of [['external', target], ['repo', repo]]) {
    const link = path.join(dir, name);
    fs.symlinkSync(dest, link, 'junction');
    for (const value of [link, path.join(link, 'sub', 'data')]) {
      assert.throws(() => validateDataDir(value), { code: 'UNSAFE_LINK' });
    }
  }
});

test('diagnostics redact secrets before truncation, flatten controls and omit stack frames', () => {
  const err = Object.assign(new Error('Authorization: Bearer private\r\nnext\0line\x7f'), { code: 'EFAIL' });
  assert.equal(sanitizeErrorMessage(err), '[EFAIL] Authorization: Bearer [REDACTED]  next line ');
  assert.equal(sanitizeErrorMessage('Bearer private'), 'Bearer [REDACTED]');
  for (const key of ['adminBearerSecret', 'playerHmacSecret', 'x-admin-secret', 'authorization',
    'secret', 'token', 'password', 'api_key', 'api-key', 'apiKey', 'hmac']) {
    assert.equal(sanitizeErrorMessage(key + ': "private"'), key + ': "[REDACTED]"');
  }
  const url = '?token=x&sig=x#t=x&c=x&m=x&auth=x&key=x&secret=x&password=x';
  assert.equal(sanitizeErrorMessage(url), url.replaceAll('=x', '=[REDACTED]'));
  assert.equal(sanitizeErrorMessage('a'.repeat(400)).length, 300);
  assert.equal(sanitizeErrorMessage(err.stack).includes('    at '), false);
  const circular = {};
  circular.self = circular;
  for (const value of [null, undefined, 1, false, Symbol(), circular, Object.create(null),
    { get message() { throw Error(); } }, { get code() { throw Error(); } }]) {
    assert.equal(typeof sanitizeErrorMessage(value), 'string');
  }
});

test('invalid environment fails before app creation', async t => {
  const createApp = t.mock.fn();
  for (const [key, value, message] of [
    ['INTERACTION_PORT', '0', 'INVALID_PORT'], ['INTERACTION_HOST', '::', 'INVALID_HOST'],
    ['INTERACTION_DATA_DIR', repo, 'PATH_INSIDE_REPO'],
  ]) {
    await assert.rejects(startInteractionServer({ env: { [key]: value }, createApp }), { message });
  }
  assert.equal(createApp.mock.callCount(), 0);
});

test('real app serves health and cleans up once across signals and manual shutdown', async t => {
  const opts = options(t);
  let close;
  opts.createApp = config => {
    assert.deepEqual(config, { dataDir: opts.dataDir });
    const app = createInteractionApp(config);
    close = t.mock.fn(app.locals.close);
    app.locals.close = close;
    return app;
  };
  const result = await startInteractionServer(opts);
  t.after(() => result.shutdown());
  const { host, port, dataDir, server, shutdown } = result;
  assert.equal(host, DEFAULT_HOST);
  assert.equal(dataDir, opts.dataDir);
  assert.ok(port > 0);
  const url = 'http://127.0.0.1:' + port;
  assert.deepEqual(opts.logger.log.mock.calls[0].arguments, ['A3 ' + url]);
  const response = await getHealth(t, server);
  assert.equal(response.statusCode, 200);
  let body = '';
  for await (const chunk of response) body += chunk;
  assert.equal(JSON.parse(body).ok, true);
  const stop = t.mock.method(server, 'close');
  assert.equal(opts.processObj.listenerCount('SIGTERM'), 1);
  assert.ok(opts.processObj.emit('SIGINT'));
  opts.processObj.emit('SIGTERM');
  assert.equal(opts.processObj.listenerCount('SIGINT'), 0);
  assert.equal(opts.processObj.listenerCount('SIGTERM'), 0);
  const pending = shutdown();
  assert.equal(pending, shutdown());
  await pending;
  assert.equal(close.mock.callCount(), 1);
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(server.listening, false);
  assert.equal(opts.logger.error.mock.callCount(), 0);
});

test('SIGTERM forces a stalled keep-alive response closed after the grace period', { timeout: 5000 }, async t => {
  const opts = options(t);
  const app = mockApp(t, (_, res) => res.write('pending'));
  const close = app.locals.close;
  const { server, shutdown } = await startInteractionServer({ ...opts, createApp: () => app, shutdownTimeoutMs: 0 });
  t.after(() => shutdown());
  const idle = t.mock.method(server, 'closeIdleConnections');
  const force = t.mock.method(server, 'closeAllConnections');
  const response = await getHealth(t, server);
  response.resume();
  const closed = once(response.socket, 'close');
  assert.ok(opts.processObj.emit('SIGTERM'));
  await Promise.all([shutdown(), closed]);
  // Node's HTTP server may also reap idle sockets inside close().
  assert.ok(idle.mock.callCount() >= 1);
  assert.equal(force.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
});

test('IPv6 logging, disabled signals and bounded shutdown timer', async t => {
  const opts = options(t);
  const app = mockApp(t);
  const server = new EventEmitter();
  server.address = () => null;
  let finish;
  server.close = callback => { finish = callback; };
  server.closeIdleConnections = t.mock.fn();
  server.closeAllConnections = t.mock.fn(() => finish());
  app.listen = t.mock.fn(() => {
    queueMicrotask(() => server.emit('listening'));
    return server;
  });
  const { shutdown } = await startInteractionServer({
    ...opts, env: { INTERACTION_HOST: '[::1]', INTERACTION_PORT: '8080' }, port: undefined,
    installSignalHandlers: false, shutdownTimeoutMs: 999999, createApp: () => app,
  });
  assert.deepEqual(app.listen.mock.calls[0].arguments, [8080, '::1']);
  assert.deepEqual(opts.logger.log.mock.calls[0].arguments, ['A3 http://[::1]:8080']);
  assert.deepEqual(opts.processObj.eventNames(), []);
  assert.deepEqual(server.eventNames(), []);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = shutdown();
  await Promise.resolve();
  assert.equal(server.closeIdleConnections.mock.callCount(), 1);
  t.mock.timers.tick(59999);
  assert.equal(server.closeAllConnections.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await pending;
  assert.equal(server.closeAllConnections.mock.callCount(), 1);
});

test('ready rejection preserves the primary error and awaits cleanup without listening', async t => {
  const opts = options(t);
  const app = mockApp(t);
  const error = Error('ready');
  app.locals.store.ready = Promise.reject(error);
  app.locals.close = t.mock.fn(async () => { throw Error('secondary'); });
  await assert.rejects(startInteractionServer({ ...opts, createApp: () => app }), error);
  assert.equal(app.locals.close.mock.callCount(), 1);
  assert.equal(app.listen.mock.callCount(), 0);
  assert.deepEqual(opts.processObj.eventNames(), []);
});

test('real EADDRINUSE releases app resources and temporary listeners', async t => {
  const opts = options(t);
  const busy = http.createServer().listen(0, DEFAULT_HOST);
  t.after(() => new Promise(resolve => busy.close(resolve)));
  await once(busy, 'listening');
  const app = mockApp(t);
  await assert.rejects(startInteractionServer({ ...opts, port: busy.address().port, createApp: () => app }),
    { code: 'EADDRINUSE' });
  const server = app.listen.mock.calls[0].result;
  assert.equal(server.listenerCount('error'), 0);
  assert.deepEqual(server.listeners('listening'), busy.listeners('listening'));
  assert.equal(app.locals.close.mock.callCount(), 1);
  assert.deepEqual(opts.processObj.eventNames(), []);
});

test('signal errors are sanitized and reported after HTTP shutdown', async t => {
  const opts = options(t);
  const app = mockApp(t);
  app.locals.close = () => { throw Error('password=private\nBearer hidden'); };
  const { server } = await startInteractionServer({ ...opts, createApp: () => app });
  const reported = Promise.withResolvers();
  opts.logger.error.mock.mockImplementation(reported.resolve);
  opts.processObj.emit('SIGTERM');
  await reported.promise;
  assert.equal(server.listening, false);
  assert.equal(opts.processObj.exitCode, 1);
  assert.deepEqual(opts.logger.error.mock.calls[0].arguments,
    ['[interaction] shutdown failed:', 'password=[REDACTED] Bearer [REDACTED]']);
});
