import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProjectionController, createAudioGuard, createGuardedGsap,
  isZeroWidthContainer, isRapidPhaseTransition,
} from '../web/projection.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
const unhandled = [];
const record = reason => unhandled.push(reason);
process.on('unhandledRejection', record);
after(async () => {
  await flush();
  process.off('unhandledRejection', record);
  assert.deepEqual(unhandled, []);
});

function events() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    emit(type) { for (const fn of listeners.get(type) ?? []) fn(); },
  };
}

function node(id) {
  return {
    id, dataset: {}, children: [], classList: { toggle() {} },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
  };
}

function fixture(t, overrides = {}) {
  const panels = ['standby', 'draw', 'raceStage'].map(node);
  const nodes = new Map(panels.map(panel => [panel.id, panel]));
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, node(id));
    return nodes.get(id);
  };
  const doc = { getElementById: get, createElement: node, querySelectorAll: () => panels };
  const raw = Object.assign(get('gameAudio'), {
    load() {}, pause() { this.paused = true; }, play() { this.paused = false; },
  });
  const mediaDevices = events();
  const calls = [], killed = [], races = [], cleared = [];
  const gsap = {
    to(target, vars) { calls.push({ target, vars }); },
    fromTo(target, from, vars) { calls.push({ target, from, vars }); },
    killTweensOf(target) { killed.push(target); },
  };
  const win = { ...events(), navigator: { mediaDevices }, gsap, matchMedia: () => ({ matches: false }) };
  const stream = { ...events(), closes: 0, close() { this.closes++; throw Error('close'); } };
  const stage = get('raceStage');
  if (overrides.race === undefined && Object.hasOwn(overrides, 'race')) {
    const saved = new Map();
    for (const [key, value] of Object.entries({
      window: win, document: doc,
      setInterval: (fn, delay) => ({ fn, delay }),
      clearInterval: id => cleared.push(id),
    })) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      globalThis[key] = value;
    }
    t.after(() => {
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete globalThis[key];
      }
    });
    get('mascot').content = { firstElementChild: { cloneNode: () => node('runner') } };
    get('raceOverlay').querySelector = get;
    stage.querySelectorAll = () => {
      const track = get('lanes').children[0].children[1];
      return [get('coopFill'), ...track.children];
    };
  }
  const timer = globalThis.setInterval;
  const audioGuard = createAudioGuard(raw);
  const controller = createProjectionController({
    doc, stream, audioGuard, windowObj: win, race: (...args) => races.push(args),
    setIntervalFn: (fn, delay) => delay, clearIntervalFn: id => cleared.push(id),
    ...overrides,
  });
  assert.equal(globalThis.setInterval, timer);
  t.after(controller.destroy);
  const send = state => controller.handleEvent({ data: JSON.stringify(state) });
  const audio = patch => send({ audio: { enabled: true, sinkId: '', volume: .5, stopSeq: 0, ...patch } });
  return { controller, get, raw, audioGuard, win, stream, stage, send, audio, mediaDevices, gsap, calls, killed, races, cleared };
}

function playing(raw) {
  Object.assign(raw, { paused: false, currentTime: 9, srcObject: {}, onended() {}, onerror() {} });
}
function stopped(raw) {
  assert.equal(raw.paused, true);
  assert.equal(raw.currentTime, 0);
  assert.equal(raw.srcObject, null);
  assert.equal(raw.onended, null);
  assert.equal(raw.onerror, null);
}

test('pagehide delegates interval cleanup to the renderer exactly once', t => {
  let destroyCalls = 0;
  const { win, cleared } = fixture(t, {
    race: undefined,
    createRace: () => {
      const id = setInterval(() => {}, 80);
      const render = () => {};
      render.destroy = () => { destroyCalls++; clearInterval(id); };
      return render;
    },
  });
  win.emit('pagehide');
  assert.equal(destroyCalls, 1);
  assert.deepEqual(cleared.map(item => item.delay), [80]);
});

test('pagehide clears the captured interval once for a renderer without destroy', t => {
  const { win, cleared } = fixture(t, {
    race: undefined,
    createRace: () => {
      setInterval(() => {}, 80);
      return () => {};
    },
  });
  win.emit('pagehide');
  assert.deepEqual(cleared.map(item => item.delay), [80]);
});

test('pagehide releases listeners, draw timer, sound, tweens and SSE exactly once', t => {
  const { controller, win, mediaDevices, raw, gsap, killed, send, stream, races, cleared, get } = fixture(t);
  const bindings = [[win, 'pagehide'], [win, 'interaction:race-cue'], [mediaDevices, 'devicechange'], [stream, 'projection']];
  for (const [target, type] of bindings) assert.equal(target.listeners.get(type).size, 1);
  send({ stageView: 'draw', winners: Array(7).fill({}) });
  killed.length = 0;
  playing(raw);
  assert.notEqual(win.gsap, gsap);
  win.emit('pagehide');
  controller.destroy();
  controller.handleError();
  send({ stageView: 'race', race: {} });
  for (const [target, type] of bindings) assert.equal(target.listeners.get(type).size, 0);
  assert.equal(stream.onerror, null);
  assert.equal(stream.closes, 1);
  assert.equal(get('audioUnlockBtn').onclick, null);
  assert.equal(get('connection').textContent, '');
  assert.equal(races.length, 1);
  assert.deepEqual(cleared, [8000]);
  assert.equal(win.gsap, gsap);
  assert.ok(killed.includes(get('raceStage')));
  stopped(raw);
});

test('throwing cleanup and rejected audio operations cannot prevent raw mute', async t => {
  const log = [];
  const race = Object.assign(() => {}, { destroy() { log.push('race'); throw Error(); } });
  const audio = {
    sync: async () => { throw Error(); },
    destroy: async () => { log.push('audio'); throw Error(); },
    stopNow() { log.push('stop'); throw Error(); },
  };
  const f = fixture(t, { race, audio });
  f.audio();
  f.controller.handleError();
  playing(f.raw);
  f.win.emit('pagehide');
  await flush();
  assert.deepEqual(log, ['stop', 'race', 'audio', 'stop']);
  stopped(f.raw);
});

async function pendingClip(t) {
  const f = fixture(t);
  const pending = Promise.withResolvers();
  let started = false;
  f.raw.play = () => { started = true; return pending.promise; };
  f.audio();
  await f.get('audioUnlockBtn').onclick();
  f.audio({ manualCue: { seq: 1, id: 'start' } });
  await flush();
  assert.ok(started);
  return { ...f, pending };
}

function trackSync(t, f) {
  const sync = t.mock.fn();
  const spy = fixture(t, { audio: { sync, stopNow() {} } });
  const send = (audio, panels = {}) => {
    const frame = { audio, ...panels };
    spy.send(frame);
    f.send(frame);
  };
  return { sync, send };
}

for (const [reason, stale] of Object.entries({
  'older stop and revision': { stopSeq: 0, audioRevision: 1 },
  'older revision at same stop': { stopSeq: 1, audioRevision: 2 },
  'older legacy stop': { stopSeq: 0 },
})) {
  test('stale audio cannot undo emergency stop: ' + reason, async t => {
    const f = await pendingClip(t);
    const { sync, send } = trackSync(t, f);
    send({ enabled: true, stopSeq: 0, audioRevision: 1 });
    send({ enabled: false, stopSeq: 1, audioRevision: stale.stopSeq === 1 ? 3 : 2 });
    stopped(f.raw);
    const race = { state: 'RUNNING' };
    send({ enabled: true, ...stale, manualCue: { seq: 3, id: 'old' } }, { stageView: 'race', race });
    assert.equal(f.stage.hidden, false);
    assert.deepEqual(f.races.at(-1), [race, true]);
    assert.equal(sync.mock.callCount(), 2);

    playing(f.raw);
    f.pending.resolve();
    await flush();
    stopped(f.raw);
    const play = f.raw.play = t.mock.fn(() => { f.raw.paused = false; });
    await f.audioGuard.element.play();
    assert.equal(play.mock.callCount(), 0);
    stopped(f.raw);

    const winner = { enabled: true, stopSeq: 1, audioRevision: 4, manualCue: { seq: 4, id: 'winner' } };
    send(winner);
    await flush();
    assert.equal(sync.mock.callCount(), 3);
    assert.deepEqual(sync.mock.calls.at(-1).arguments, [winner, false, undefined]);
    assert.equal(play.mock.callCount(), 1);
    assert.equal(f.raw.src, '/api/interaction/audio/clip/winner');
    assert.equal(f.raw.paused, false);
  });
}

test('reconnect preserves stopSeq and resets audioRevision without replaying a persisted cue', async t => {
  const f = fixture(t);
  const send = audio => f.send({ audio });
  send({ enabled: true, stopSeq: 0, audioRevision: 0 });
  await f.get('audioUnlockBtn').onclick();
  send({ enabled: false, stopSeq: 5, audioRevision: 12 });
  f.controller.handleError();
  const play = f.raw.play = t.mock.fn(() => { f.raw.paused = false; });
  send({ enabled: true, stopSeq: 5, audioRevision: 0, manualCue: { seq: 1, id: 'old' } });
  await flush();
  assert.equal(play.mock.callCount(), 0);
  await f.audioGuard.element.play();
  assert.equal(play.mock.callCount(), 1);

  send({ enabled: false, stopSeq: 6, audioRevision: 1 });
  send({ enabled: true, stopSeq: 5, audioRevision: 0 });
  await f.audioGuard.element.play();
  assert.equal(play.mock.callCount(), 1);
  stopped(f.raw);

  send({ enabled: true, stopSeq: 6, audioRevision: 2, manualCue: { seq: 2, id: 'start' } });
  await flush();
  assert.equal(play.mock.callCount(), 2);
  assert.equal(f.raw.src, '/api/interaction/audio/clip/start');
  assert.equal(f.raw.paused, false);
});

test('projection resets both audio counters on a reconnect baseline', async t => {
  const sync = t.mock.fn();
  const spy = fixture(t, { audio: { sync, stopNow() {} } });
  const send = audio => spy.send({ audio });
  const play = spy.raw.play = t.mock.fn();
  send({ enabled: false, stopSeq: 5, audioRevision: 12 });
  spy.controller.handleError();

  const snapshot = { enabled: true, stopSeq: 0, audioRevision: 0, manualCue: { seq: 1, id: 'old' } };
  send(snapshot);
  assert.deepEqual(sync.mock.calls.at(-1).arguments, [snapshot, true, undefined]);
  await spy.audioGuard.element.play();
  assert.equal(play.mock.callCount(), 1);

  send({ enabled: false, stopSeq: 1, audioRevision: 1 });
  assert.equal(sync.mock.callCount(), 3);
  await spy.audioGuard.element.play();
  assert.equal(play.mock.callCount(), 1);

  send({ enabled: true, stopSeq: 0, audioRevision: 0 });
  assert.equal(sync.mock.callCount(), 3);
  await spy.audioGuard.element.play();
  assert.equal(play.mock.callCount(), 1);

  send({ enabled: true, stopSeq: 1, audioRevision: 2 });
  assert.equal(sync.mock.callCount(), 4);
  await spy.audioGuard.element.play();
  assert.equal(play.mock.callCount(), 2);
});

for (const [reason, stop] of Object.entries({
  stopSeq: f => { f.audio({ stopSeq: 1 }); f.audio({ stopSeq: 2 }); },
  disabled: f => f.audio({ enabled: false }),
  disconnect: f => f.controller.handleError(),
  pagehide: f => f.win.emit('pagehide'),
})) {
  test('late play cannot restart after ' + reason, async t => {
    const f = await pendingClip(t);
    stop(f);
    stopped(f.raw);
    playing(f.raw);
    f.pending.resolve();
    await flush();
    stopped(f.raw);
  });
}

for (const name of ['AbortError', 'NotAllowedError']) {
  test('active clip rejection handles ' + name, async t => {
    const { pending, get, audio, raw } = await pendingClip(t);
    pending.reject(new DOMException('aborted', name));
    await flush();
    assert.equal(get('audioUnlockBtn').hidden, name === 'AbortError');
    if (name === 'AbortError') {
      assert.equal(get('audioStatus').textContent, '');
      stopped(raw);
      raw.play = () => { raw.paused = false; };
      audio({ manualCue: { seq: 2, id: 'next' } });
      await flush();
      assert.equal(raw.src, '/api/interaction/audio/clip/next');
      assert.equal(raw.paused, false);
      raw.onended();
      stopped(raw);
      assert.equal(get('audioStatus').textContent, '');
    }
  });
}

test('media calls start synchronously and convert synchronous throws to rejections', async () => {
  const calls = [];
  const { element } = createAudioGuard({
    play() { calls.push('play'); throw Error('blocked'); },
    setSinkId(id) { calls.push(id); throw Error('unavailable'); },
  });
  const playback = assert.rejects(element.play(), /blocked/);
  const routing = assert.rejects(element.setSinkId('stage'), /unavailable/);
  assert.deepEqual(calls, ['play', 'stage']);
  await Promise.all([playback, routing]);
});

test('overlapping sink changes ignore stale and aborted failures but report active failures', async () => {
  const switches = Array.from({ length: 4 }, () => Promise.withResolvers());
  const raw = { setSinkId: i => switches[i].promise, pause() { this.paused = true; } };
  const guard = createAudioGuard(raw);
  const route = i => guard.element.setSinkId(i);
  const first = route(0), second = route(1);
  await Promise.resolve();
  switches[0].reject(Error('stale'));
  switches[1].reject(new DOMException('aborted', 'AbortError'));
  await Promise.all([first, second]);
  const third = route(2);
  await Promise.resolve();
  guard.emergencyStop(false);
  playing(raw);
  switches[2].resolve();
  await third;
  stopped(raw);
  const fourth = route(3);
  await Promise.resolve();
  switches[3].reject(Error('active'));
  await assert.rejects(fourth, /active/);
  delete raw.setSinkId;
  await guard.element.setSinkId('');
  await assert.rejects(guard.element.setSinkId('pa'), /No output selection/);
});

test('real routing completion after stopSeq cannot resume playback', async t => {
  const f = fixture(t);
  const pending = Promise.withResolvers();
  let device;
  f.raw.setSinkId = id => { device = id; return pending.promise; };
  f.audio({ sinkId: 'stage' });
  await flush();
  assert.equal(device, 'stage');
  f.audio({ sinkId: 'stage', stopSeq: 1 });
  playing(f.raw);
  pending.resolve();
  await flush();
  stopped(f.raw);
});

test('media exceptions do not block cleanup or allow play after destruction', async () => {
  let count = 0;
  const raw = {
    pause() { throw Error(); }, set currentTime(value) { throw new DOMException('', 'InvalidStateError'); },
    play() { count++; }, srcObject: {},
  };
  const guard = createAudioGuard(raw);
  guard.element.currentTime = 1;
  guard.element.pause();
  guard.destroy();
  guard.setMuted(false);
  await guard.element.play();
  assert.equal(count, 0);
  assert.equal(raw.srcObject, null);
});

test('real renderer cancels countdown, settles unchanged progress and releases its clock', t => {
  const { win, send, get, calls, killed, cleared, stage } = fixture(t, { race: undefined });
  const frame = state => send({ stageView: 'race', race: {
    roundId: 1, connected: true, state, teams: [{ teamId: 'red', totalTaps: 90, denom: 1 }],
    serverNow: 0, startAt: 5000, coopTotal: 1, coopTarget: 2,
  } });
  frame('COUNTDOWN');
  assert.equal(calls.find(c => c.target === get('strong')).vars.duration, .32);
  frame('ABORTED');
  assert.ok(killed.includes(get('strong')));
  const abort = calls.findLast(c => c.target === get('strong'));
  assert.equal(abort.vars.duration, 0);
  assert.equal(abort.vars.overwrite, true);
  frame('SEALED');
  killed.length = calls.length = 0;
  frame('PUBLISHED');
  assert.ok(killed.includes(get('strong')));
  const bar = calls.find(c => c.target === get('coopFill'));
  assert.equal(bar.vars.duration, 0);
  assert.equal(bar.vars.overwrite, true);
  const runner = calls.find(c => c.target.id === 'runner');
  assert.equal(runner.vars.left, '50%');
  assert.equal(runner.vars.duration, 0);
  assert.equal(runner.vars.overwrite, true);
  assert.equal(calls.find(c => c.target === get('celebration')).vars.overwrite, true);
  const wrapped = win.gsap;
  killed.length = 0;
  send({ stageView: 'standby', race: {} });
  assert.ok(killed.includes(stage));
  const count = calls.length;
  wrapped.to(stage, {});
  win.emit('pagehide');
  wrapped.to(stage, {});
  assert.equal(calls.length, count);
  assert.deepEqual(cleared.map(id => id.delay), [80]);
});

test('explicit invalid width forces immediate updates including clock ticks', t => {
  assert.equal(isZeroWidthContainer({}), false);
  assert.equal(isZeroWidthContainer({ hidden: true }), true);
  assert.equal(isZeroWidthContainer(null), true);
  const f = fixture(t);
  for (const metric of [
    { clientWidth: 0 }, { offsetWidth: Infinity }, { getBoundingClientRect: () => ({ width: 0 }) },
    { querySelector: () => ({ clientWidth: 0 }) },
  ]) {
    Object.assign(f.stage, metric);
    f.send({ stageView: 'race', race: { state: 'RUNNING' } });
    f.win.gsap.fromTo(f.stage, { x: NaN }, { duration: 1, left: 'NaN%', y: Infinity, top: 'Infinity%' });
    assert.ok(f.killed.includes(f.stage));
    assert.deepEqual(f.calls.at(-1).from, { x: 0 });
    assert.deepEqual(f.calls.at(-1).vars, { duration: 0, overwrite: true, left: '0%', top: '0%', y: 0 });
    for (const key of Object.keys(metric)) delete f.stage[key];
  }
});

test('round changes and settling exits snap, stable updates survive GSAP exceptions', t => {
  assert.ok(isRapidPhaseTransition({ roundId: 1 }, { roundId: 2 }));
  assert.ok(isRapidPhaseTransition({ state: 'SETTLING' }, { state: 'RUNNING' }));
  assert.equal(isRapidPhaseTransition({ state: 'RUNNING' }, { state: 'RUNNING' }), false);
  const fail = () => { throw Error('gsap'); };
  const f = fixture(t, { race: () => {
    f.win.gsap.to(f.stage, {});
    f.win.gsap.fromTo(f.stage, {}, {});
  } });
  Object.assign(f.gsap, { to: fail, fromTo: fail, killTweensOf: fail });
  f.send({ stageView: 'race', race: { state: 'ABORTED' } });
  f.controller.handleError();
  assert.equal(f.get('connection').dataset.state, 'reconnecting');
  const killed = [];
  const guarded = createGuardedGsap({ set: (_, vars) => vars, killTweensOf: x => killed.push(x) }, () => ({}));
  assert.deepEqual(guarded.set('bar', { scaleX: NaN }), { scaleX: 0 });
  guarded.killAll(['extra']);
  guarded.killAll();
  assert.deepEqual(killed, ['bar', 'extra']);
});
