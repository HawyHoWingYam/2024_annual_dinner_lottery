import test from 'node:test';
import assert from 'node:assert/strict';
import { verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import { createStore } from '../server/store.mjs';
import { createAudioService } from '../server/audioService.mjs';
import { createInteractionApp } from '../server/app.mjs';
import { createBackup, verifyBackup, purgeData } from '../scripts/interactionBackup.mjs';
import { createGameAudioController } from '../web/gameAudio.js';

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'interaction-audio-'));
  const cleanups = [];
  t.after(async () => {
    let firstError;
    try {
      for (const fn of cleanups.reverse()) {
        try {
          await fn();
        } catch (err) {
          firstError ??= err;
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    if (firstError) throw firstError;
  });
  const store = createStore(path.join(root, 'data'));
  const events = [];
  const service = createAudioService({ store, now: () => 123, onProjection: event => events.push(event) });
  await service.ready;
  return { root, store, service, events, onCleanup: fn => cleanups.push(fn) };
}

function wav() {
  const bytes = Buffer.alloc(60);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

const defaults = { enabled: false, volume: 0.9, sinkId: '', stopSeq: 0, manualCue: null, audioRevision: 0 };
test('13 unique ADR-0001-safe offline slots, empty default state and strict partial updates', async t => {
  const { store, service, events } = await setup(t);
  const { clips, totalCount } = service.getAdminState();
  assert.equal(totalCount, 13);
  assert.deepEqual(clips.map(c => c.id), ['countdown', 'start', 'leader_red', 'leader_orange',
    'leader_yellow', 'leader_green', 'leader_blue', 'leader_purple', 'final_sprint', 'settling',
    'winner', 'coop_unlock', 'prize_poll_intro']);
  for (const c of clips) {
    assert.equal(c.basename, c.id);
    assert.equal(c.filename, c.id + '.wav');
    assert.ok(c.label && c.scriptZhHk);
    assert.doesNotMatch(c.label + c.scriptZhHk, /頭獎|特等獎|[一二三]等獎|[大小]獎|Grand|Large|Medium|Small/i);
  }
  assert.deepEqual(service.getPublicAudioView(), defaults);
  await assert.rejects(service.triggerCue({ cueId: 'start' }), { status: 409, code: 'AUDIO_DISABLED' });
  for (const patch of [{ enabled: 1 }, { enabled: null }, { volume: -1 }, { volume: 1.1 },
    { volume: NaN }, { volume: Infinity }, { volume: '1' }, { sinkId: [] }, { sinkId: 'x'.repeat(201) }]) {
    await assert.rejects(service.updateSettings(patch), { status: 400 });
  }
  await assert.rejects(service.stopAll('AV', 'false'), { status: 400 });
  assert.equal(events.length, 0);
  await service.updateSettings({ volume: 0, enabled: true, sinkId: 'x'.repeat(200) });
  await service.updateSettings({ volume: 1 });
  await service.updateSettings({ enabled: false });
  await service.updateSettings({ enabled: false });
  assert.deepEqual(events.at(-1), { ...defaults, volume: 1, stopSeq: 1, sinkId: 'x'.repeat(200), audioRevision: 4 });
  assert.equal((await store.read('audio')).stopSeq, 1);
});

test('concurrent commands serialize and survive restarts without leaking audit or file details', async t => {
  const { store, service, events } = await setup(t);
  await Promise.all([
    service.updateSettings({ enabled: true, actor: 'Private', sinkId: 'PA1' }),
    service.triggerCue({ cueId: 'soundcheck' }), service.stopAll('AV', false),
    service.triggerCue({ cueId: 'prize_poll_intro' }), service.stopAll('AV'),
  ]);
  assert.equal(events[2].enabled, true);
  assert.deepEqual(events[3], { ...defaults, enabled: true, stopSeq: 1, sinkId: 'PA1', audioRevision: 4,
    manualCue: { seq: 2, id: 'prize_poll_intro', at: 123 } });
  const restart = createAudioService({ store });
  await restart.ready;
  assert.deepEqual(restart.getPublicAudioView(), { ...events[3], enabled: false, stopSeq: 2, audioRevision: 0 });
  const audit = (await readFile(path.join(store.dir, 'audit.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(audit.map(a => a.action), ['AUDIO_SETTINGS', 'AUDIO_CUE', 'AUDIO_STOP', 'AUDIO_CUE', 'AUDIO_STOP']);
  assert.equal(audit[0].actor, 'Private');
  assert.doesNotMatch(JSON.stringify(audit), /PA1/);
});

test('malformed saved scalars cannot expose objects or enable playback on restart', async t => {
  const { store, service } = await setup(t);
  await service.updateSettings({ enabled: true });
  const saved = await store.read('audio');
  for (const patch of [{ sinkId: { name: 'Private' } }, { volume: 10 },
    { lastManualCue: { id: '../private', seq: 1, at: 123 } },
    { lastManualCue: { id: 'start', seq: 1, at: { actor: 'Private' } } }]) {
    await store.write('audio', { ...saved, ...patch });
    const restart = createAudioService({ store });
    await restart.ready;
    assert.deepEqual(restart.getPublicAudioView(), defaults);
  }
});

test('inventory prefers local WAV, selects MP3 and refuses traversal, directories and junctions', async t => {
  const { store, service, root } = await setup(t);
  const dir = store.audioDir();
  await mkdir(dir);
  await writeFile(path.join(dir, 'start.mp3'), Buffer.alloc(0));
  await mkdir(path.join(dir, 'start.wav'));
  assert.equal(service.resolveClip('start').contentType, 'audio/mpeg');
  await rm(path.join(dir, 'start.wav'), { recursive: true });
  await writeFile(path.join(dir, 'start.wav'), wav());
  assert.deepEqual(service.resolveClip('start'), { filePath: path.join(dir, 'start.wav'), contentType: 'audio/wav' });
  const admin = service.getAdminState();
  assert.ok(admin.clips.find(c => c.id === 'start').available);
  assert.equal(admin.availableCount, admin.clips.filter(c => c.available).length);
  for (const id of ['../start', '..\\start', 'start.wav', 'start\0', 'constructor', '__proto__', 'soundcheck', ['start']]) {
    assert.equal(service.resolveClip(id), null);
  }
  const other = path.join(root, 'other');
  await mkdir(other);
  await writeFile(path.join(other, 'start.wav'), wav());
  await rm(dir, { recursive: true });
  await symlink(other, dir, 'junction');
  assert.notEqual(service.resolveClip('start')?.filePath, path.join(dir, 'start.wav'));
});

test('backup verifies clips and settings, purge signs all removed files and removes the audio tree', async t => {
  const { store, root, service } = await setup(t);
  await service.updateSettings({ volume: 0.25 });
  await mkdir(path.join(store.audioDir(), 'takes', 'empty'), { recursive: true });
  await writeFile(path.join(store.audioDir(), 'start.wav'), wav());
  await writeFile(path.join(store.audioDir(), 'takes', 'notes.txt'), 'test');
  const copy = path.join(root, 'backup');
  const { files } = await createBackup(store.dir, copy);
  assert.ok(files.some(f => f.name === 'audio.json'));
  assert.ok(files.some(f => f.name === 'audio/start.wav'));
  const clipCopy = path.join(copy, 'audio', 'start.wav');
  assert.deepEqual(await readFile(clipCopy), wav());
  assert.ok((await verifyBackup(copy)).ok);
  await writeFile(clipCopy, 'tampered');
  await assert.rejects(verifyBackup(copy), /CHECKSUM_MISMATCH/);
  await writeFile(clipCopy, wav());
  await writeFile(path.join(copy, 'audio.json'), '{}');
  await assert.rejects(verifyBackup(copy), /CHECKSUM_MISMATCH/);
  const tmp = 'audio.json.123.abcd.tmp.bak';
  await writeFile(path.join(store.dir, tmp), '{}');
  await assert.rejects(purgeData(store.dir, 'owner', path.join(store.dir, 'audio.json')), /INVALID_RECEIPT_PATH/);
  await assert.rejects(purgeData(store.dir, 'owner', path.join(store.audioDir(), 'receipt.json')), /INVALID_RECEIPT_PATH/);
  const { receipt } = await purgeData(store.dir, 'owner');
  const { signature, ...record } = JSON.parse(await readFile(receipt, 'utf8'));
  assert.ok(verify(null, Buffer.from(JSON.stringify(record)), record.publicKey, Buffer.from(signature, 'base64')));
  await assert.rejects(stat(store.audioDir()), { code: 'ENOENT' });
  for (const name of ['audio.json', 'audio.json.bak', tmp, 'audio/start.wav', 'audio/takes/notes.txt']) {
    assert.ok(record.deletedFiles.includes(name));
    await assert.rejects(readFile(path.join(store.dir, name)), { code: 'ENOENT' });
  }
});

test('HTTP clip bytes, CSP, invalid commands, sanitized initial and live SSE for audio, quiz and race', async t => {
  const { store, onCleanup } = await setup(t);
  await mkdir(store.audioDir());
  await writeFile(path.join(store.audioDir(), 'start.wav'), wav());
  const app = createInteractionApp({ store });
  const server = app.listen(0, '127.0.0.1');
  onCleanup(async () => {
    await Promise.all([
      new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
      app.locals.close?.(),
    ]);
  });
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/interaction/';
  const request = async (route, body, status = 200) => {
    const response = await fetch(url + route, body && {
      method: route === 'audio/settings' ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor: 'Private', ...body }),
    });
    assert.equal(response.status, status, route);
    return response.json();
  };
  const clip = await fetch(url + 'audio/clip/start');
  assert.match(clip.headers.get('content-type'), /^audio\/wav/);
  assert.match(clip.headers.get('content-security-policy'), /default-src 'self'/);
  assert.deepEqual(Buffer.from(await clip.arrayBuffer()), wav());
  assert.equal((await request('audio/clip/countdown', null, 404)).code, 'CLIP_NOT_RECORDED');
  for (const id of ['..%2Fsecrets.json', '..%5Csecrets.json', 'unknown', 'soundcheck', 'start.wav']) {
    assert.equal((await request('audio/clip/' + id, null, 404)).code, 'CLIP_NOT_FOUND');
  }
  assert.equal((await request('audio/state')).totalCount, 13);
  assert.equal((await request('audio/cue', { cueId: 'start' }, 409)).error, 'AUDIO_DISABLED');
  assert.equal((await request('audio/cue', { cueId: 'bad' }, 400)).error, 'UNKNOWN_CUE');
  await request('audio/settings', { volume: 10 }, 400);
  const response = await fetch(url + 'events', { signal: AbortSignal.timeout(8000) });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function next() {
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read();
      assert.ok(!done);
      buffer += value;
    }
    const frame = buffer.slice(0, buffer.indexOf('\n\n'));
    buffer = buffer.slice(frame.length + 2);
    assert.match(frame, /^event: projection\ndata: /);
    assert.doesNotMatch(frame, /Private|filePath|scriptZhHk|lastManualCue|clips|secret/i);
    return JSON.parse(frame.split('data: ')[1]).audio;
  }
  assert.deepEqual(await next(), defaults);
  await request('audio/settings', { enabled: true, volume: 0.4, sinkId: 'pa' });
  const enabled = { ...defaults, enabled: true, volume: 0.4, sinkId: 'pa', audioRevision: 1 };
  assert.deepEqual(await next(), enabled);
  await request('quiz/stage', { view: 'race' });
  assert.deepEqual(await next(), enabled);
  await request('race/round', {});
  assert.deepEqual(await next(), enabled);
  const { lastManualCue } = await request('audio/cue', { cueId: 'soundcheck' });
  assert.deepEqual(await next(), { ...enabled, manualCue: lastManualCue, audioRevision: 2 });
  await request('audio/stop', {});
  const stopped = await next();
  assert.deepEqual(stopped, { ...enabled, manualCue: lastManualCue, enabled: false, stopSeq: 1, audioRevision: 3 });
  assert.deepEqual((await request('public/projection')).audio, stopped);
  await reader.cancel();
});

function player(mediaDevices) {
  const windowObj = new EventTarget();
  const plays = [], sinks = [], tones = [];
  const audioEl = {
    currentTime: 0, paused: true,
    async play() { this.paused = false; plays.push(this.srcObject || this.src); },
    pause() { this.paused = true; },
    async setSinkId(id) {
      sinks.push(id);
      if (id === 'missing') throw new Error('not connected');
    },
  };
  const stream = {};
  class AudioContextCtor {
    currentTime = 1;
    async resume() {}
    createMediaStreamDestination() { return { stream }; }
    createGain() {
      return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {} },
        connect(dest) { assert.equal(dest.stream, stream); }, disconnect() {} };
    }
    createOscillator() {
      const tone = { frequency: {}, connect() {}, disconnect() {}, start() {},
        stop(time) { this.stopAt = time; } };
      tones.push(tone);
      return tone;
    }
  }
  const nodes = { audioStatus: {}, audioUnlockBtn: {} };
  const controller = createGameAudioController({ audioEl, AudioContextCtor, windowObj, mediaDevices,
    documentObj: { getElementById: id => nodes[id] } });
  const race = (seq, id, teamId) => windowObj.dispatchEvent(
    new CustomEvent('interaction:race-cue', { detail: { seq, id, teamId } }));
  const sync = (patch, ...args) => controller.sync({ ...defaults, enabled: true, ...patch }, ...args);
  return { ...nodes, sync, race, audioEl, tones, sinks, plays, stream, windowObj };
}

for (const fails of [false, true]) {
  test('devicechange preserves queued audio during routing ' + (fails ? 'failure and retry' : 'success'), async () => {
    const devices = new EventTarget();
    const { sync, audioUnlockBtn, audioEl, plays, sinks } = player(devices);
    sync({});
    await audioUnlockBtn.onclick();
    plays.length = 0;
    const first = Promise.withResolvers();
    audioEl.setSinkId = async id => {
      sinks.push(id);
      if (sinks.length === 1) await first.promise;
    };
    sync({ sinkId: 'usb-pa', manualCue: { seq: 1, id: 'prize_poll_intro' } });
    await tick();
    assert.deepEqual(sinks, ['usb-pa']);
    devices.dispatchEvent(new Event('devicechange'));
    assert.equal(plays.length, 0);
    if (fails) first.reject(new Error('USB disconnected'));
    else first.resolve();
    await tick();
    assert.deepEqual(sinks, fails ? ['usb-pa', 'usb-pa'] : ['usb-pa']);
    assert.deepEqual(plays, ['/api/interaction/audio/clip/prize_poll_intro']);
  });
}

test('a device change during active sink verification rechecks the output before trusting it', async () => {
  const devices = new EventTarget();
  const { sync, audioEl, audioStatus, sinks } = player(devices);
  sync({ sinkId: 'usb-pa' });
  await tick();
  assert.deepEqual(sinks, ['usb-pa']);
  const verifying = Promise.withResolvers();
  audioEl.setSinkId = async id => {
    sinks.push(id);
    if (sinks.length === 2) return verifying.promise;
    throw new Error('USB disconnected');
  };
  devices.dispatchEvent(new Event('devicechange'));
  await tick();
  assert.equal(sinks.length, 2);
  devices.dispatchEvent(new Event('devicechange'));
  verifying.resolve();
  await tick();
  assert.deepEqual(sinks, ['usb-pa', 'usb-pa', 'usb-pa']);
  assert.equal(audioStatus.textContent, 'PA 輸出未就緒');
});

test('reconnect quietly lowers both cue sequences and announces the race baseline', async () => {
  const { windowObj, sync, race, audioUnlockBtn, audioEl, plays } = player();
  const baselines = [];
  windowObj.addEventListener('interaction:race-baseline', e => baselines.push(e.detail.seq));
  const manual = seq => ({ manualCue: { id: 'prize_poll_intro', seq } });
  sync(manual(100), true, 200);
  await audioUnlockBtn.onclick();
  plays.length = 0;
  sync(manual(3), true, 5);
  sync(manual(3));
  race(5, 'countdown');
  assert.deepEqual(plays, []);
  race(6, 'start');
  audioEl.onended();
  sync(manual(4));
  assert.deepEqual(plays, ['/api/interaction/audio/clip/start', '/api/interaction/audio/clip/prize_poll_intro']);
  sync({}, true, -1);
  assert.deepEqual(baselines, [200, 5, 0]);
});

test('B3 drops locked, replayed and displaced cues, routes once per sink and clears synchronously', async () => {
  const { audioUnlockBtn, race, sync, audioEl, plays, sinks } = player();
  assert.ok(audioUnlockBtn.hidden);
  race(1, 'countdown');
  sync({ volume: 0.3, sinkId: 'PA' });
  assert.equal(audioEl.volume, 0.3);
  assert.equal(audioUnlockBtn.hidden, false);
  race(2, 'start');
  await audioUnlockBtn.onclick();
  assert.ok(audioUnlockBtn.hidden);
  plays.length = 0;
  sync({ sinkId: 'PA' });
  race(2, 'start');
  assert.deepEqual(plays, []);
  race(3, 'leader_change', 'orange');
  race(4, 'final_sprint');
  race(5, 'settling');
  assert.deepEqual(plays, ['/api/interaction/audio/clip/leader_orange']);
  audioEl.onended();
  assert.equal(plays[1], '/api/interaction/audio/clip/settling');
  race(6, 'winner');
  const stale = audioEl.onended;
  audioEl.currentTime = 1;
  sync({ stopSeq: 1, sinkId: 'PA' });
  assert.ok(audioEl.paused);
  assert.equal(audioEl.currentTime, 0);
  stale();
  assert.equal(plays.length, 2);
  assert.deepEqual(sinks, ['PA']);
  race(7, 'coop_unlock');
  assert.equal(plays.length, 3);
  sync({ enabled: false, stopSeq: 2 });
  race(8, 'countdown');
  assert.ok(audioEl.paused && audioUnlockBtn.hidden);
  await tick();
  assert.deepEqual(sinks, ['PA', '']);
});

test('B3 soundcheck uses routed media stream, stops oscillator and ignores late completions', async () => {
  const { sync, audioUnlockBtn, tones, plays, audioEl, stream, race } = player();
  const settings = { sinkId: 'PA', manualCue: { id: 'soundcheck', seq: 1 } };
  sync(settings, true);
  await audioUnlockBtn.onclick();
  sync(settings);
  await tick();
  assert.equal(tones.length, 0);
  settings.manualCue.seq++;
  sync(settings);
  sync(settings);
  await tick();
  assert.equal(tones.length, 1);
  assert.equal(tones[0].frequency.value, 880);
  assert.equal(tones[0].stopAt, 1.35);
  assert.equal(audioEl.srcObject, stream);
  race(1, 'start');
  const late = tones[0].onended;
  sync({ ...settings, enabled: false, stopSeq: 1 });
  assert.equal(tones[0].stopAt, undefined);
  assert.equal(audioEl.srcObject, null);
  assert.ok(audioEl.paused);
  late();
  assert.ok(plays.every(p => p === stream));
  sync({ ...settings, stopSeq: 1, manualCue: { id: 'prize_poll_intro', seq: 3 } });
  assert.equal(plays.at(-1), '/api/interaction/audio/clip/prize_poll_intro');
  sync({ ...settings, stopSeq: 1, manualCue: { id: 'soundcheck', seq: 4 } }, true, 4);
  race(4, 'winner');
  audioEl.onended();
  await tick();
  assert.equal(tones.length, 1);
  assert.ok(audioEl.paused);
});

test('B3 handles a missing output, a failed clip, blocked autoplay and a stop during chime startup', async () => {
  const { sync, audioEl, audioUnlockBtn, audioStatus, race, tones } = player();
  sync({ sinkId: 'missing' });
  await audioUnlockBtn.onclick();
  await tick();
  assert.match(audioStatus.textContent, /PA/);
  sync({ enabled: false, sinkId: 'missing' });
  assert.equal(audioStatus.textContent, '');
  sync({ sinkId: 'missing' });
  assert.match(audioStatus.textContent, /PA/);
  race(1, 'start');
  assert.ok(audioEl.paused);
  sync({});
  await tick();
  race(2, 'countdown');
  audioEl.onerror();
  assert.match(audioStatus.textContent, /未能播放/);
  sync({ manualCue: { seq: 1, id: 'soundcheck' } });
  sync({ stopSeq: 1 });
  await tick();
  assert.equal(tones.length, 0);
  audioEl.play = async () => { throw new DOMException('blocked', 'NotAllowedError'); };
  race(3, 'start');
  await tick();
  assert.equal(audioUnlockBtn.hidden, false);
});

test('A3 safely lists outputs, saves manual ID and level, sends both cues and panic mute', async () => {
  const nodes = new Map(), requests = [];
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, {
      dataset: {}, children: [], classList: { toggle() {} }, setAttribute() {}, focus() {},
      replaceChildren(...items) { this.children = items; }, add(item) { this.children.push(item); },
      get length() { return this.children.length; },
    });
    return nodes.get(id);
  }
  node('quizRules').elements = { rankMode: {} };
  const state = { ...defaults, totalCount: 13, availableCount: 1,
    clips: [{ id: 'prize_poll_intro', available: true }] };
  const context = {
    document: { getElementById: node, querySelectorAll: () => [], querySelector: () => null },
    navigator: { mediaDevices: { enumerateDevices: async () => [
      { kind: 'audiooutput', deviceId: 'pa', label: '<PA>' }, { kind: 'audioinput', deviceId: 'mic' },
    ] } },
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    EventSource: class { addEventListener() {} }, setInterval() {},
    async fetch(url, options) {
      if (url.endsWith('/config')) return new Promise(() => {});
      const body = JSON.parse(options.body || '{}');
      requests.push([url, options.method, body]);
      if (url.endsWith('/settings')) Object.assign(state, body);
      if (url.endsWith('/stop')) state.enabled = false;
      return { ok: true, json: () => ({ ...state }) };
    },
  };
  const source = await readFile(new URL('../web/console.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML/);
  context.HTMLMediaElement = class {};
  const messages = runInNewContext(source + '\nmessages', context);
  const capability = node('sinkCapability').textContent;
  assert.match(capability, /setSinkId.*僅可使用「系統預設」.*PA 輸出未就緒.*暫停播放/);
  assert.doesNotMatch(capability, /將使用系統預設/);
  assert.match(messages.ROSTER_NOT_LOCKED, /請先鎖定參加者名單/);
  assert.match(messages.QUIZ_ROSTER_CHANGED, /參加者名單資格已變更/);
  await node('audioRefresh').onclick();
  assert.equal(node('audioSink').length, 3);
  assert.equal(node('audioSink').children[1].text, '<PA>');
  assert.equal(node('clipCount').textContent, '離線聲帶 1 / 13');
  assert.ok(node('pollIntro').disabled);
  await node('audioToggle').onclick();
  assert.equal(node('pollIntro').disabled, false);
  node('audioVolume').value = '30';
  await node('audioVolume').onchange();
  assert.equal(state.volume, 0.3);
  node('audioSink').selectedIndex = 2;
  await node('audioSink').onchange();
  assert.equal(node('customSink').hidden, false);
  node('sinkId').value = 'usb';
  await node('customSink').onsubmit();
  assert.equal(state.sinkId, 'usb');
  await node('soundcheck').onclick();
  await node('pollIntro').onclick();
  await node('audioStop').onclick();
  assert.deepEqual(requests.slice(-3).map(r => r[2].cueId ?? r[2].mute), ['soundcheck', 'prize_poll_intro', true]);
  assert.equal(state.enabled, false);
});
