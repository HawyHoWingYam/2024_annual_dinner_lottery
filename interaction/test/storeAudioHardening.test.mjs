import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore, outsideRepo, writeJsonAtomic } from '../server/store.mjs';
import { createAudioService, MAX_CLIP_BYTES, parseByteRange } from '../server/audioService.mjs';
import { createGameAudioController } from '../web/gameAudio.js';

async function fixture(t, fsOps) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'store-audio-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const store = createStore(path.join(root, 'data'), { fsOps });
  await store.ready;
  return { root, store };
}

const failure = code => Object.assign(new Error(code), { code });

test('reject unsafe inputs, escapes and junctions even above an existing child', async t => {
  const { root, store } = await fixture(t);
  for (const input of [null, 1, '', ' ', 'a\0b', '\\\\server\\share\\x', '//server/share/x',
    '\\\\?\\C:\\tmp', '\\\\.\\pipe\\x']) {
    assert.throws(() => outsideRepo(input), { code: 'UNSAFE_PATH' });
  }
  assert.throws(() => outsideRepo(process.cwd()), { code: 'PATH_INSIDE_REPO' });
  for (const name of ['../escape', path.join(root, 'escape'), '', 1, 'a\0b']) {
    await assert.rejects(store.read(name), { code: 'UNSAFE_PATH' });
    await assert.rejects(store.write(name, {}), { code: 'UNSAFE_PATH' });
  }
  assert.throws(() => store.importPath('../escape.xlsx'), { code: 'INVALID_IMPORT_NAME' });
  const link = path.join(store.dir, 'imports');
  await fs.writeFile(path.join(root, 'child.json'), '{}');
  await fs.symlink(root, link, 'junction');
  assert.throws(() => outsideRepo(link), { code: 'UNSAFE_LINK' });
  await assert.rejects(store.read('imports/child'), { code: 'UNSAFE_LINK' });
  await assert.rejects(store.write('imports/child', {}), { code: 'UNSAFE_LINK' });
  assert.throws(() => store.importPath('123456789abc-test.xlsx'), { code: 'UNSAFE_LINK' });
});

test('transient locks retry complete writes, backup sync, reads and audit', async t => {
  const faults = new Map();
  function check(op) {
    const code = faults.get(op);
    if (faults.delete(op)) throw failure(code);
  }
  const ops = {
    async open(file, ...args) {
      check('open');
      const fh = await fs.open(file, ...args);
      return {
        async writeFile(data) {
          await fh.writeFile(data);
          check('writeFile');
        },
        sync() {
          check(file.endsWith('.bak') ? 'backupSync' : 'sync');
          return fh.sync();
        },
        close: () => fh.close(),
      };
    },
  };
  for (const op of ['copyFile', 'rename', 'readFile', 'appendFile', 'rm']) {
    ops[op] = (...args) => {
      check(op);
      return fs[op](...args);
    };
  }
  const { store } = await fixture(t, ops);
  const previous = await store.read('audio');
  [...Object.keys(ops), 'sync', 'backupSync', 'writeFile'].forEach((op, i) =>
    faults.set(op, ['EPERM', 'EBUSY', 'EACCES'][i % 3]));
  await store.write('audio', { value: 1 });
  assert.deepEqual(await store.read('audio'), { value: 1 });
  await store.audit('TEST', 'AV', {});
  assert.equal(JSON.parse(await fs.readFile(path.join(store.dir, 'audit.ndjson'))).action, 'TEST');
  assert.equal(faults.size, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(store.dir, 'audio.json.bak'))), previous);
  assert.deepEqual((await fs.readdir(store.dir)).filter(f => f.includes('.tmp')), []);
});

test('exclusive creates never clean up foreign temps or backup collisions', async t => {
  const { root } = await fixture(t);
  const file = path.join(root, 'target');
  await fs.writeFile(file, 'old');
  let foreign, backup;
  await writeJsonAtomic(file, 42, { fsOps: {
    async open(name, ...args) {
      if (!foreign) await fs.writeFile(foreign = name, 'foreign');
      return fs.open(name, ...args);
    },
    async copyFile(src, dst, flags) {
      if (!backup) await fs.writeFile(backup = dst, 'foreign');
      return fs.copyFile(src, dst, flags);
    },
  } });
  for (const name of [foreign, backup]) assert.equal(await fs.readFile(name, 'utf8'), 'foreign');
  assert.equal(await fs.readFile(file, 'utf8'), '42\n');
  assert.equal(await fs.readFile(file + '.bak', 'utf8'), 'old');
});

for (const op of ['writeFile', 'rename']) {
  test('exhausted ' + op + ' preserves target and removes owned temps', async t => {
    const { root } = await fixture(t);
    const file = path.join(root, 'target');
    await fs.writeFile(file, 'old');
    let attempts = 0;
    function fail() { attempts++; throw failure('EPERM'); }
    const fsOps = op === 'rename' ? { rename: fail } : {
      async open(...args) {
        const fh = await fs.open(...args);
        return { writeFile: fail, close: () => fh.close() };
      },
    };
    await assert.rejects(writeJsonAtomic(file, {}, { fsOps }), { code: 'EPERM' });
    assert.equal(attempts, 6);
    assert.equal(await fs.readFile(file, 'utf8'), 'old');
    await assert.rejects(writeJsonAtomic(file, undefined, { fsOps: { open: assert.fail } }),
      { code: 'INVALID_JSON_VALUE' });
    assert.deepEqual((await fs.readdir(root)).sort(), ['data', 'target']);
  });
}

test('single byte ranges validate bounds, suffixes and span caps', () => {
  for (const header of [undefined, null, '']) {
    assert.deepEqual(parseByteRange(header, 0), { ok: true, status: 200, start: 0, end: -1,
      length: 0, totalSize: 0, contentRange: null });
  }
  for (const [header, start, end, clamped] of [
    ['bytes=0-15', 0, 15, false], ['bytes=10-', 10, 19, false], ['bytes=-8', 12, 19, false],
    ['bytes=0-', 0, 15, true], ['BYTES=18-30', 18, 19, true],
  ]) {
    assert.deepEqual(parseByteRange(header, 20, { maxSpanBytes: 16 }), {
      ok: true, status: 206, start, end, length: end - start + 1, totalSize: 20,
      contentRange: 'bytes ' + start + '-' + end + '/20', clamped,
    });
  }
  for (const header of [false, 'bytes=0-1, 2-3', 'bytes=10-5', 'bytes=100-', 'bytes=-0', 'bytes=-', 'bad']) {
    assert.deepEqual(parseByteRange(header, 20), { ok: false, status: 416,
      code: 'RANGE_NOT_SATISFIABLE', contentRange: 'bytes */20' });
  }
  assert.equal(parseByteRange('bytes=0-', 0).status, 416);
  for (const n of [-1, 1.5, Infinity, 2 ** 53]) {
    assert.equal(parseByteRange('', n).status, 416);
    assert.equal(parseByteRange('', 20, { maxSpanBytes: n }).status, 416);
  }
});

test('clip inventory, bounded reads and sink validation', async t => {
  const { store, root } = await fixture(t);
  const service = createAudioService({ store });
  await service.ready;
  for (const sinkId of ['\r', '\n', '\0', '\x7f']) {
    await assert.rejects(service.updateSettings({ sinkId }), { status: 400, code: 'INVALID_AUDIO_SINK' });
  }
  for (const id of ['../start', '..\\start', 'start\0', ['start']]) assert.equal(service.resolveClip(id), null);
  const dir = store.audioDir();
  await fs.mkdir(dir);
  const mp3 = path.join(dir, 'start.mp3');
  const wav = path.join(dir, 'start.wav');
  await fs.writeFile(mp3, '');
  assert.deepEqual(service.resolveClip('start'), { filePath: mp3, contentType: 'audio/mpeg' });
  assert.equal((await service.readClipRange('start')).length, 0);
  await fs.unlink(mp3);
  const bytes = Buffer.from('0123456789');
  await fs.writeFile(wav, bytes);
  assert.deepEqual(service.resolveClip('start'), { filePath: wav, contentType: 'audio/wav' });
  assert.deepEqual(await service.readClipRange('start'), { status: 200, contentType: 'audio/wav',
    bytes, start: 0, end: 9, length: 10, totalSize: 10, contentRange: null });
  assert.deepEqual(await service.readClipRange('start', 'bytes=3-', { maxSpanBytes: 3 }), {
    status: 206, contentType: 'audio/wav', bytes: bytes.subarray(3, 6), start: 3, end: 5,
    length: 3, totalSize: 10, contentRange: 'bytes 3-5/10',
  });
  assert.deepEqual(await service.readClipRange('start', 'bytes=10-'), { status: 416,
    contentType: 'audio/wav', code: 'RANGE_NOT_SATISFIABLE', contentRange: 'bytes */10' });
  await fs.truncate(wav, MAX_CLIP_BYTES + 1);
  assert.equal(service.resolveClip('start'), null);
  await fs.unlink(wav);
  await fs.rmdir(dir);
  await fs.writeFile(path.join(root, 'start.wav'), bytes);
  await fs.symlink(root, dir, 'junction');
  assert.equal(service.resolveClip('start'), null);
  assert.equal(await service.readClipRange('start'), null);
});

test('file symlinks are never playable', async t => {
  const { store, root } = await fixture(t);
  const service = createAudioService({ store });
  await service.ready;
  await fs.mkdir(store.audioDir());
  const target = path.join(root, 'clip');
  await fs.writeFile(target, 'bytes');
  try { await fs.symlink(target, path.join(store.audioDir(), 'start.wav'), 'file'); }
  catch (err) {
    if (process.platform === 'win32' && err.code === 'EPERM') return t.skip('file symlink privilege unavailable');
    throw err;
  }
  assert.equal(service.resolveClip('start'), null);
  assert.equal(await service.readClipRange('start'), null);
});

test('a pending projection adds no delay to mute with immediate storage', async () => {
  const pending = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let saved;
  const service = createAudioService({
    store: {
      ready: Promise.resolve(), read: async () => undefined,
      write: async (_, value) => { saved = value; }, audit: async () => {},
      audioDir: () => os.tmpdir(),
    },
    onProjection() { entered.resolve(); return pending.promise; },
    onStop() {},
  });
  const change = service.updateSettings({ enabled: true });
  await entered.promise;
  const start = performance.now();
  try {
    await service.stopAll('AV');
    assert.ok(performance.now() - start < 100);
    assert.equal(saved.enabled, false);
  } finally {
    pending.resolve();
    await change;
  }
});

for (const stall of ['projection', 'write', 'audit']) {
  test('emergency mute bypasses stalled ' + stall, { timeout: 5000 }, async t => {
    const { store } = await fixture(t);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const events = [];
    const audit = store.audit;
    store.audit = async (...args) => {
      if (stall === 'audit' && args[0] === 'AUDIO_SETTINGS') {
        entered.resolve();
        await release.promise;
      }
      return audit(...args);
    };
    const write = store.write;
    store.write = async (name, value) => {
      if (stall === 'write' && value.enabled) {
        entered.resolve();
        await release.promise;
      }
      return write(name, value);
    };
    const service = createAudioService({ store,
      onProjection(view) {
        events.push(view.enabled);
        if (stall === 'projection') {
          entered.resolve();
          return release.promise;
        }
      },
      onStop(view) { events.push(view.enabled); },
    });
    await service.ready;
    const change = service.updateSettings({ enabled: true });
    await entered.promise;
    const before = service.getPublicAudioView();
    const start = performance.now();
    const stop = service.stopAll('AV', true);
    try {
      if (stall === 'projection') await stop;
      else assert.ok(performance.now() - start < 100);
      assert.deepEqual(service.getPublicAudioView(), {
        ...before, enabled: false, stopSeq: 1, audioRevision: before.audioRevision + 1,
      });
      assert.equal(events.at(-1), false);
    } finally {
      release.resolve();
      await Promise.all([change, stop]);
    }
    assert.deepEqual(events, stall === 'write' ? [false] : [true, false]);
    assert.equal(service.getPublicAudioView().enabled, false);
    assert.equal((await store.read('audio')).enabled, false);
    assert.match(await fs.readFile(path.join(store.dir, 'audit.ndjson'), 'utf8'), /AUDIO_STOP/);
  });
}

test('mute during audit cancels queued changes and detaches the pending projection', { timeout: 5000 }, async t => {
  const { store } = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const projection = Promise.withResolvers();
  const writes = [], audits = [], views = [];
  const service = createAudioService({
    store: {
      ...store,
      write(name, value) { writes.push(value); return store.write(name, value); },
      async audit(action, ...args) {
        audits.push(action);
        if (action === 'AUDIO_SETTINGS') {
          entered.resolve();
          await release.promise;
        }
        return store.audit(action, ...args);
      },
    },
    onProjection(view) { views.push(view); return projection.promise; },
    onStop() {},
  });
  const first = service.updateSettings({ enabled: true });
  await entered.promise;
  const queued = service.updateSettings({ enabled: true, volume: 0.2 });
  const cue = service.triggerCue({ cueId: 'start' });
  const stop = service.stopAll('AV');
  release.resolve();
  try {
    const results = await Promise.all([first, queued, cue, stop]);
    for (const result of results) assert.equal(result.audioRevision, 2);
    assert.deepEqual(views.map(v => v.audioRevision), [1]);
    assert.deepEqual(writes.map(v => v.enabled), [true, false]);
    assert.deepEqual(audits, ['AUDIO_SETTINGS', 'AUDIO_STOP']);
    assert.deepEqual(service.getPublicAudioView(), { ...views[0], enabled: false, stopSeq: 1, audioRevision: 2 });
    assert.equal('audioRevision' in await store.read('audio'), false);
  } finally {
    projection.reject(Error('superseded projection'));
  }
});

test('B3 ignores delayed enables after mute and re-anchors revisions on reconnect', { timeout: 5000 }, async t => {
  const { store } = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const button = {}, played = [];
  let raceCue, loads = 0;
  const audioEl = { pause() {}, load() { loads++; }, play() { played.push(this.src); } };
  const game = createGameAudioController({
    audioEl,
    documentObj: { getElementById: id => id === 'audioUnlockBtn' ? button : {} },
    windowObj: { addEventListener(name, fn) { if (name === 'interaction:race-cue') raceCue = fn; } },
  });
  const service = createAudioService({
    store,
    async onProjection(view) {
      if (view.audioRevision === 1) {
        entered.resolve(view);
        await release.promise;
        game.sync(view);
        delivered.resolve();
      } else game.sync(view);
    },
    onStop(view) { game.sync(view); },
  });
  const change = service.updateSettings({ enabled: true });
  const early = await entered.promise;
  assert.deepEqual([early.audioRevision, early.enabled, early.stopSeq], [1, true, 0]);
  await service.stopAll('AV', true);
  const muted = service.getPublicAudioView();
  assert.deepEqual([muted.audioRevision, muted.enabled, muted.stopSeq], [2, false, 1]);
  release.resolve();
  await Promise.all([change, delivered.promise]);
  const manualCue = { id: 'start', seq: 1 };
  async function assertMuted() {
    assert.equal(button.hidden, true);
    assert.equal(audioEl.volume, muted.volume);
    await game.unlock();
    assert.equal(loads, 0);
  }
  await assertMuted();
  game.sync({ ...early, stopSeq: 1, volume: 0.1, manualCue });
  await assertMuted();
  game.sync({ enabled: true, stopSeq: 0, volume: 0.2, sinkId: '', manualCue });
  await assertMuted();
  raceCue({ detail: { id: 'countdown', seq: 1 } });
  assert.deepEqual(played, []);
  const current = await service.updateSettings({ enabled: true });
  assert.deepEqual([current.audioRevision, current.enabled, current.stopSeq], [3, true, 1]);
  assert.equal(button.hidden, false);
  await game.unlock();
  game.sync({ ...service.getPublicAudioView(), manualCue });
  assert.deepEqual(played, ['/api/interaction/audio/clip/start']);

  // With an unlocked PA, stale snapshots must still leave both cue paths silent.
  game.sync({ ...muted, stopSeq: 2, audioRevision: 4 });
  game.sync({ ...early, stopSeq: 2, manualCue: { ...manualCue, seq: 2 } });
  raceCue({ detail: { id: 'countdown', seq: 2 } });
  assert.equal(played.length, 1);
  game.sync({ ...muted, audioRevision: 0 }, true, 0);
  game.sync({ ...early, stopSeq: 1, manualCue });
  assert.equal(played.length, 1);
  game.sync({ ...early, stopSeq: 2, manualCue });
  assert.equal(played.length, 2);
});

test('stop persists and audits before propagating broadcast failure', async t => {
  const { store } = await fixture(t);
  const service = createAudioService({ store, onStop() { throw Error('broken SSE'); } });
  await service.updateSettings({ enabled: true });
  await assert.rejects(service.stopAll('AV'), /broken SSE/);
  assert.equal((await store.read('audio')).enabled, false);
  const lines = (await fs.readFile(path.join(store.dir, 'audit.ndjson'), 'utf8')).trim().split('\n');
  assert.equal(JSON.parse(lines.at(-1)).action, 'AUDIO_STOP');
});
