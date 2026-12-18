import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as nextTick, setTimeout as sleep } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { RaceCore } from '../cloud/src/raceCore.js';
import { createStore, retryTransientFs } from '../server/store.mjs';
import { createRaceService } from '../server/raceService.mjs';
import { createDownloadsWatcher, MAX_WATCH_FILE_BYTES } from '../server/downloadsWatcher.mjs';
import { assertSafeCardOutput, checkParticipantCardSafety } from '../server/cardSafety.mjs';
import { createGameAudioController } from '../web/gameAudio.js';

async function raceFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'phase5b-race-'));
  const store = createStore(path.join(root, 'data'));
  let nowMs = 100000;
  const services = [];
  t.after(async () => {
    let firstError;
    try {
      for (const s of services.reverse()) {
        try {
          await s.close();
        } catch (err) {
          firstError ??= err;
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    if (firstError) throw firstError;
  });
  await store.ready;
  async function service(extra = {}) {
    const s = createRaceService({ store, now: () => nowMs, ...extra });
    services.push(s);
    await s.ready;
    return s;
  }
  return { root, store, service, tick(ms) { nowMs += ms; }, get now() { return nowMs; } };
}

test('P0-2: cloud outage fallback succeeds locally, blocks publish, survives restart and reconciles cloud abort', async t => {
  const f = await raceFixture(t);
  const core = new RaceCore();
  let offline = false;
  const cloudCalls = [];
  const fetchImpl = async (url, init) => {
    const pathname = new URL(url).pathname;
    cloudCalls.push({ pathname, body: init.body ? JSON.parse(init.body) : null });
    if (offline) throw new Error('network down');
    if (pathname.endsWith('/snapshot')) return Response.json(core.getAdminSnapshot(f.now));
    const body = JSON.parse(init.body);
    if (pathname.endsWith('/round')) return Response.json({ ...core.createRound(body), opId: body.opId });
    if (pathname.endsWith('/countdown')) return Response.json({ ...core.startCountdown(f.now), opId: body.opId });
    if (pathname.endsWith('/abort')) {
      if (body.roundId && body.roundId !== core.roundId) {
        return Response.json({ ok: false, code: 'ROUND_MISMATCH' }, { status: 409 });
      }
      const res = core.abort();
      return Response.json({ ...res, opId: body.opId }, { status: res.ok ? 200 : 409 });
    }
    if (pathname.endsWith('/publish')) return Response.json({ ...core.publish(), opId: body.opId });
    return Response.json({ ok: false, code: 'NOT_FOUND' }, { status: 404 });
  };

  const race = await f.service({ fetchImpl });
  await race.updateCloudConfig({ cloudBaseUrl: 'https://worker.test', adminBearerSecret: 'secret' });
  await race.setSourceMode('cloud', 'A3');
  const round = await race.createRound({ roundId: 'cloud-r1', allowEmptyTeams: true });
  await race.startCountdown({ roundId: round.roundId });
  f.tick(10000);
  core.advanceClock(f.now);
  await race.refresh();
  assert.equal(race.getPublicRaceView().state, 'RUNNING');

  // Venue internet drops during RUNNING; fallback MUST succeed locally instead of deadlocking on 502.
  offline = true;
  const fallbackState = await race.setFallbackMode('offline-easter-egg', 'A3', true);
  assert.equal(fallbackState.fallbackMode, 'offline-easter-egg');
  assert.equal(fallbackState.pendingCloudAbortRoundId, 'cloud-r1');
  assert.equal(race.getPublicRaceView().fallbackMode, 'offline-easter-egg');
  assert.equal(race.getPublicRaceView().connected, false);

  // Switching fallback overlay while still offline works immediately without hanging.
  const secondFallback = await race.setFallbackMode('menti-100-points', 'A3', true);
  assert.equal(secondFallback.fallbackMode, 'menti-100-points');

  // Even if cloud advances to SEALED while offline, local publish MUST stay blocked.
  f.tick(30000);
  core.advanceClock(f.now);
  assert.equal(core.state, 'SEALED');
  await assert.rejects(race.publish({ roundId: 'cloud-r1' }), { code: 'INVALID_STATE', status: 409 });

  // Survive server restart while cloud is still offline.
  await race.close();
  const restarted = await f.service({ fetchImpl });
  assert.equal(restarted.getPublicRaceView().fallbackMode, 'menti-100-points');
  assert.equal(restarted.getAdminState().pendingCloudAbortRoundId, 'cloud-r1');

  // Cloud returns: refresh reconciles abort with deterministic opId and preserves fallbackMode!
  offline = false;
  await restarted.refresh();
  assert.equal(core.state, 'ABORTED');
  assert.equal(restarted.getPublicRaceView().state, 'ABORTED');
  assert.equal(restarted.getPublicRaceView().connected, true);
  assert.equal(restarted.getPublicRaceView().fallbackMode, 'menti-100-points');
  assert.equal(restarted.getAdminState().pendingCloudAbortRoundId, null);
  assert.ok(cloudCalls.some(c => c.pathname.endsWith('/abort') && c.body?.opId === 'fallback-abort-cloud-r1'));
});

test('P0-2: operator force-switch from disconnected cloud to local-sim escapes deadlock and aborts orphaned round on return', async t => {
  const f = await raceFixture(t);
  const core = new RaceCore();
  let offline = false;
  const fetchImpl = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (offline) throw new Error('offline');
    if (pathname.endsWith('/snapshot')) return Response.json(core.getAdminSnapshot(f.now));
    const body = JSON.parse(init.body);
    if (pathname.endsWith('/round')) return Response.json({ ...core.createRound(body), opId: body.opId });
    if (pathname.endsWith('/abort')) return Response.json({ ...core.abort(), opId: body.opId });
    return Response.json({ ok: true, opId: body.opId });
  };

  const race = await f.service({ fetchImpl });
  await race.updateCloudConfig({ cloudBaseUrl: 'https://worker.test', adminBearerSecret: 'secret' });
  await race.setSourceMode('cloud', 'A3');
  await race.createRound({ roundId: 'orphan-r1', allowEmptyTeams: true });

  // While connected, even force=true is rejected.
  await assert.rejects(race.setSourceMode('local-sim', 'A3', true), { code: 'ROUND_ACTIVE', status: 409 });

  // Disconnect cloud: unforced switch still rejected, forced switch escapes cleanly to local-sim.
  offline = true;
  await assert.rejects(race.refresh(), { code: 'CLOUD_UNAVAILABLE' });
  assert.equal(race.getPublicRaceView().connected, false);
  await assert.rejects(race.setSourceMode('local-sim', 'A3', false), { code: 'ROUND_ACTIVE', status: 409 });

  const localState = await race.setSourceMode('local-sim', 'A3', true);
  assert.equal(localState.sourceMode, 'local-sim');
  assert.equal(localState.connected, true);
  assert.equal(localState.state, 'IDLE');
  assert.equal(localState.pendingCloudAbortRoundId, 'orphan-r1');

  // When cloud recovers and operator switches back to cloud, abandoned cloud round is aborted first.
  offline = false;
  const backToCloud = await race.setSourceMode('cloud', 'A3');
  assert.equal(core.state, 'ABORTED');
  assert.equal(backToCloud.state, 'ABORTED');
  assert.equal(backToCloud.pendingCloudAbortRoundId, null);
});

test('P0-2/P1-7/P2-10: console.js translates all error codes, confirms active fallback/force-switch and authorizes PA devices', async () => {
  const nodes = new Map();
  const requests = [];
  const confirms = [];
  let confirmAnswer = false;
  let stoppedTracks = 0;
  let enumerated = [];
  const make = (id = '') => ({
    id, dataset: {}, children: [], classList: { toggle() {} }, style: { setProperty() {} },
    setAttribute() {}, focus() {}, scrollIntoView() {},
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    add(item) { this.children.push(item); },
    get length() { return this.children.length; },
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, make(id));
    return nodes.get(id);
  };
  get('quizRules').elements = { rankMode: {} };
  get('roundForm').elements = { namedItem: get, allowEmptyTeams: {} };
  const fallbackBtn = make('fb-egg');
  fallbackBtn.dataset.fallback = 'offline-easter-egg';

  const context = {
    document: {
      getElementById: get,
      createElement: () => make(),
      querySelector: () => null,
      querySelectorAll: selector => selector === '[data-fallback]' ? [fallbackBtn] : [],
    },
    HTMLMediaElement: { prototype: { setSinkId() {} } },
    navigator: {
      mediaDevices: {
        async getUserMedia(constraints) {
          assert.equal(constraints.audio, true);
          enumerated = [{ kind: 'audiooutput', deviceId: 'usb-pa-1', label: 'USB PA Mixer' }];
          return { getTracks: () => [{ stop() { stoppedTracks++; } }] };
        },
        async enumerateDevices() { return enumerated; },
        addEventListener() {},
      },
    },
    confirm(msg) { confirms.push(msg); return confirmAnswer; },
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    EventSource: class { addEventListener() {} },
    crypto: { randomUUID: () => 'op-uuid-1' },
    setInterval() {},
    async fetch(url, options) {
      if (url.endsWith('/config')) return new Promise(() => {});
      const body = options?.body ? JSON.parse(options.body) : {};
      requests.push({ url, method: options?.method || 'GET', body });
      if (url.endsWith('/audio/state')) {
        return { ok: true, json: async () => ({ enabled: false, volume: 0.9, sinkId: '', stopSeq: 0, availableCount: 0, totalCount: 13, clips: [] }) };
      }
      return { ok: true, json: async () => ({ ...activeCloudState, sourceMode: body.sourceMode || 'cloud', fallbackMode: body.fallbackMode || 'none' }) };
    },
  };

  const activeCloudState = {
    sourceMode: 'cloud', connected: false, state: 'RUNNING', mode: 'race', roundId: 'r1',
    startAt: 0, endAt: 30000, serverNow: 10000, coopTotal: 0, coopTarget: 100000,
    chargeTarget: 120, minTeamDenom: 1, allowEmptyTeams: false, fallbackMode: 'none',
    pendingCloudAbortRoundId: 'r1',
    teams: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'].map(teamId => ({ teamId, activeCount: 1, avgDisplay: '0.00' })),
    telemetry: { connectedSockets: 6, wsMessagesIn: 0, sqliteWrites: 0, clampedBatches: 0, conflictBatches: 0 },
    history: [],
  };

  const source = await readFile(new URL('../web/console.js', import.meta.url), 'utf8');
  runInNewContext(source + '\nthis.__messages = messages;', context);

  // Verify all 9 required error translations exist in Chinese.
  for (const code of [
    'CLOUD_UNAVAILABLE', 'CLOUD_REJECTED', 'INVALID_ACK', 'OP_ID_REUSED',
    'ROUND_MISMATCH', 'ROUND_ID_REUSED', 'NO_QUALIFIED_ENTRANTS', 'ROSTER_NOT_READY', 'PENDING_CLOUD_REVOKE',
  ]) {
    assert.ok(context.__messages[code], 'missing translation for ' + code);
    assert.match(context.__messages[code], /[\u4e00-\u9fff]/);
  }

  // Disconnected active cloud round enables sourceMode escape hatch and disables publish.
  context.displayRace(activeCloudState);
  assert.equal(get('sourceMode').disabled, false);
  assert.equal(get('publish').disabled, true);
  assert.match(get('raceConnection').textContent, /待中止舊回合/);

  // Fallback button asks confirm() before sending abortActive: true.
  confirmAnswer = false;
  await fallbackBtn.onclick();
  assert.equal(confirms.length, 1);
  assert.equal(requests.length, 0);
  confirmAnswer = true;
  await fallbackBtn.onclick();
  assert.equal(confirms.length, 2);
  assert.equal(requests.at(-1).url, '/api/interaction/race/fallback');
  assert.equal(requests.at(-1).body.abortActive, true);

  // Force-switch to local-sim asks confirm() and sends force: true when confirmed.
  context.displayRace(activeCloudState);
  get('sourceMode').value = 'local-sim';
  confirmAnswer = false;
  await get('sourceMode').onchange();
  assert.equal(get('sourceMode').value, 'cloud');
  confirmAnswer = true;
  get('sourceMode').value = 'local-sim';
  await get('sourceMode').onchange();
  assert.equal(requests.at(-1).url, '/api/interaction/race/source-mode');
  assert.equal(requests.at(-1).body.force, true);

  // PA audio authorization calls getUserMedia, stops tracks, updates outputs and capability status.
  assert.match(get('sinkCapability').textContent, /setSinkId/);
  await get('audioRefresh').onclick();
  assert.equal(get('audioSink').length, 2); // default + custom before grant
  await get('audioAuthorize').onclick();
  assert.equal(stoppedTracks, 1);
  assert.equal(get('audioSink').length, 3); // default + USB PA Mixer + custom
  assert.equal(get('audioSink').children[1].text, 'USB PA Mixer');
  assert.match(get('sinkCapability').textContent, /已偵測 1 個/);
});

test('P1-7: gameAudio retries failed setSinkId and re-routes replugged USB PA sink on devicechange', async () => {
  const windowObj = new EventTarget();
  const mediaDevices = new EventTarget();
  let usbConnected = false;
  const sinkCalls = [];
  const plays = [];
  const audioEl = {
    currentTime: 0, paused: true, volume: 0.9,
    load() {},
    async play() { this.paused = false; plays.push(this.src); },
    pause() { this.paused = true; },
    async setSinkId(id) {
      sinkCalls.push(id);
      if (id === 'usb-pa' && !usbConnected) throw new Error('NotFoundError');
    },
  };
  const nodes = { audioStatus: {}, audioUnlockBtn: {} };
  const ctrl = createGameAudioController({
    documentObj: { getElementById: id => nodes[id] },
    windowObj, audioEl, AudioContextCtor: null, mediaDevices,
  });

  // Initial sync while USB PA unplugged fails routing -> badge shows PA 輸出未就緒.
  ctrl.sync({ enabled: true, volume: 0.9, sinkId: 'usb-pa', stopSeq: 0, manualCue: null });
  await nodes.audioUnlockBtn.onclick();
  await nextTick();
  assert.equal(nodes.audioStatus.textContent, 'PA 輸出未就緒');
  assert.deepEqual(sinkCalls, ['usb-pa']);

  // USB PA is plugged back in with the SAME deviceId -> devicechange re-routes automatically.
  usbConnected = true;
  mediaDevices.dispatchEvent(new Event('devicechange'));
  await nextTick();
  assert.deepEqual(sinkCalls, ['usb-pa', 'usb-pa']);
  assert.equal(nodes.audioStatus.textContent, '');

  // Playback now works cleanly on the replugged sink.
  windowObj.dispatchEvent(new CustomEvent('interaction:race-cue', { detail: { seq: 1, id: 'start' } }));
  assert.equal(plays.at(-1), '/api/interaction/audio/clip/start');

  // Unplugging USB PA fires devicechange -> setSinkId fails -> stops playback and flags PA 輸出未就緒.
  usbConnected = false;
  mediaDevices.dispatchEvent(new Event('devicechange'));
  await nextTick();
  assert.equal(audioEl.paused, true);
  assert.equal(nodes.audioStatus.textContent, 'PA 輸出未就緒');

  // Subsequent sync with same sinkId while !routed ALSO retries once USB is back!
  usbConnected = true;
  ctrl.sync({ enabled: true, volume: 0.9, sinkId: 'usb-pa', stopSeq: 0, manualCue: null });
  await nextTick();
  assert.equal(nodes.audioStatus.textContent, '');
});

test('P1-8: cardSafety avoids numeric participantId SVG/HTML false positives and blocks forbidden strings pre-lock', async () => {
  // Numeric IDs (1, 10, 15, 44, 190, 276, 2027) must NOT false-positive on SVG, CSS, PICS numbering or portal URLs.
  const renderedHtml = '<style>.sheet{width:190mm;height:276mm}svg{width:44mm}</style>' +
    '<article><h2>陳大文</h2><p>Operations</p><svg viewBox="0 0 37 37"><path d="M1 10 L44 15"/></svg>' +
    '<p>1. 用於報到 2027-01-15</p></article>';
  const portalUrl = 'https://example.workers.dev/#t=red.0123456789abcdef.1.AbCdEfGhIjKlMnOp&c=583723';
  for (const id of ['1', '10', '15', '44', '190', '276', '2027']) {
    const p = { participantId: id, name: '陳大文', department: 'Operations', tableNo: id };
    assert.doesNotThrow(() => assertSafeCardOutput(renderedHtml, p));
    assert.doesNotThrow(() => assertSafeCardOutput(portalUrl, p));
    assert.deepEqual(checkParticipantCardSafety(p), []);
  }

  // Real leaks and forbidden tier/role strings are still strictly blocked.
  for (const bad of ['FFT-1', 'SPT-2', 'GST-3', 'TKT-4', '頭獎', '<頭獎>', '大獎', 'Grand', 'VIP Guest', 'PT', 'private-id']) {
    assert.throws(() => assertSafeCardOutput(bad, { participantId: 'private-id' }), { code: 'UNSAFE_CARD_OUTPUT', status: 422 });
  }
  assert.deepEqual(checkParticipantCardSafety({ participantId: 'WALKIN-1', name: 'Sam', department: 'VIP Guest', tableNo: '1' }), ['department']);
  assert.deepEqual(checkParticipantCardSafety({ participantId: 'EMP-42', name: 'EMP-42', department: 'Ops', tableNo: '1' }), ['name']);
  assert.deepEqual(checkParticipantCardSafety({ participantId: 'EMP-42', name: 'Amy', department: 'Grand Hotel', tableNo: '1' }), ['department']);

  // Verify real formal participants.csv passes card safety with zero false positives.
  const csvText = await readFile(new URL('../../server/data/participants.csv', import.meta.url), 'utf8');
  const lines = csvText.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const headers = lines[0].split(',');
  const idxId = headers.indexOf('participant_id');
  const idxName = headers.indexOf('name');
  const idxDept = headers.indexOf('department');
  for (const line of lines.slice(1)) {
    const cols = line.split(',');
    const issues = checkParticipantCardSafety({ participantId: cols[idxId], name: cols[idxName], department: cols[idxDept], tableNo: '1' });
    assert.deepEqual(issues, [], 'Unexpected card safety issue for ' + cols[idxId]);
  }
});

test('P1-9: downloadsWatcher sorts by mtimeMs ascending and enforces file size cap before readFile', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'phase5b-watch-'));
  let watcher;
  t.after(async () => {
    try {
      await watcher?.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  assert.equal(MAX_WATCH_FILE_BYTES, 15 * 1024 * 1024);

  const imported = [];
  watcher = createDownloadsWatcher({
    onFileReady: async file => imported.push(file.fileName),
    pollIntervalMs: 60000,
    settleMs: 30,
    maxFileBytes: 128,
  });

  // z-older.xlsx sorts alphabetically AFTER a-newer.xlsx, but has an OLDER mtimeMs -> must import FIRST!
  const older = path.join(root, 'z-older.xlsx');
  const newer = path.join(root, 'a-newer.xlsx');
  const huge = path.join(root, 'huge.xlsx');
  await writeFile(older, Buffer.from('older-xlsx-bytes'));
  await writeFile(newer, Buffer.from('newer-xlsx-bytes'));
  await writeFile(huge, Buffer.alloc(200, 65));
  await utimes(older, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
  await utimes(newer, new Date(1_700_000_060_000), new Date(1_700_000_060_000));
  await utimes(huge, new Date(1_700_000_120_000), new Date(1_700_000_120_000));

  await watcher.start(root);
  await sleep(60);
  const status = await watcher.scanNow();
  assert.deepEqual(imported, ['z-older.xlsx', 'a-newer.xlsx']);
  assert.equal(status.lastError, 'BODY_TOO_LARGE');
});

test('P2-8: retryTransientFs retries EPERM/EBUSY/EACCES with bounded attempts and fails fast on ENOENT', async () => {
  let attempts = 0;
  const result = await retryTransientFs(async () => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    if (attempts === 2) throw Object.assign(new Error('perm'), { code: 'EPERM' });
    if (attempts === 3) throw Object.assign(new Error('access'), { code: 'EACCES' });
    return 'ok';
  }, { maxAttempts: 5, baseDelayMs: 1 });
  assert.equal(result, 'ok');
  assert.equal(attempts, 4);

  let nonRetryAttempts = 0;
  await assert.rejects(retryTransientFs(async () => {
    nonRetryAttempts++;
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  }, { maxAttempts: 5, baseDelayMs: 1 }), { code: 'ENOENT' });
  assert.equal(nonRetryAttempts, 1);

  let exhaustedAttempts = 0;
  await assert.rejects(retryTransientFs(async () => {
    exhaustedAttempts++;
    throw Object.assign(new Error('locked'), { code: 'EPERM' });
  }, { maxAttempts: 3, baseDelayMs: 1 }), { code: 'EPERM' });
  assert.equal(exhaustedAttempts, 3);
});
