import { createRaceRenderer } from './raceRenderer.js';
import { createGameAudioController } from './gameAudio.js';

const sections = new Set(['standby', 'leaderboard', 'draw', 'raceStage']);
const hasValidSeq = value => Number.isSafeInteger(value) && value >= 0;

function safeCall(fn) {
  try {
    const result = fn();
    if (typeof result?.then === 'function') Promise.resolve(result).catch(() => {});
    return result;
  } catch {
    return null;
  }
}

function trackEventTarget(target, removers) {
  if (!target) return undefined;
  return new Proxy(target, {
    get(obj, key) {
      if (key === 'addEventListener') return (...args) => {
        obj.addEventListener?.(...args);
        removers.push(() => obj.removeEventListener?.(...args));
      };
      const value = obj[key];
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });
}

export function createAudioGuard(rawAudioEl) {
  let stopEpoch = 0, sinkEpoch = 0, muted = false, destroyed = false;
  function hardStop() {
    if (!rawAudioEl) return;
    safeCall(() => { rawAudioEl.onended = null; });
    safeCall(() => { rawAudioEl.onerror = null; });
    safeCall(() => rawAudioEl.pause());
    safeCall(() => { rawAudioEl.currentTime = 0; });
    safeCall(() => { rawAudioEl.srcObject = null; });
  }
  function emergencyStop(mute = true) {
    stopEpoch++;
    muted = Boolean(mute);
    hardStop();
  }
  const stale = epoch => destroyed || muted || epoch !== stopEpoch;
  const element = rawAudioEl && {
    pause: () => safeCall(() => rawAudioEl.pause()),
    load: () => rawAudioEl.load(),
    play() {
      if (destroyed || muted) {
        hardStop();
        return Promise.resolve();
      }
      const epoch = stopEpoch;
      let pending;
      try {
        pending = Promise.resolve(rawAudioEl.play());
      } catch (err) {
        pending = Promise.reject(err);
      }
      return pending.then(() => {
        if (stale(epoch)) hardStop();
      }, err => {
        if (stale(epoch)) return hardStop();
        if (err?.name !== 'AbortError') throw err;
        // An aborted clip won't emit ended, so release the cue queue here.
        const ended = rawAudioEl.onended;
        hardStop();
        safeCall(() => ended?.());
      });
    },
    setSinkId(id) {
      if (destroyed) return Promise.resolve();
      if (typeof rawAudioEl.setSinkId !== 'function') {
        return id ? Promise.reject(new Error('No output selection')) : Promise.resolve();
      }
      const mySinkEpoch = ++sinkEpoch;
      const epoch = stopEpoch;
      let pending;
      try {
        pending = Promise.resolve(rawAudioEl.setSinkId(id));
      } catch (err) {
        pending = Promise.reject(err);
      }
      return pending.then(() => {
        if (stale(epoch)) hardStop();
      }, err => {
        if (!destroyed && mySinkEpoch === sinkEpoch && err?.name !== 'AbortError') throw err;
      });
    },
  };
  if (element) {
    for (const key of ['src', 'srcObject', 'volume', 'currentTime', 'paused', 'onended', 'onerror']) {
      Object.defineProperty(element, key, {
        get: () => rawAudioEl[key],
        set(value) {
          if (key === 'currentTime') safeCall(() => { rawAudioEl.currentTime = value; });
          else rawAudioEl[key] = value;
        },
      });
    }
  }
  return {
    element, hardStop, emergencyStop,
    setMuted(value) { if (!destroyed) muted = Boolean(value); },
    destroy() { destroyed = true; emergencyStop(true); },
  };
}

export function isZeroWidthContainer(el) {
  if (!el || el.hidden === true) return true;
  return [el, el.querySelector?.('.track')].some(node => {
    if (!node) return false;
    const rect = node.getBoundingClientRect?.();
    const invalid = width => !Number.isFinite(width) || width <= 0;
    return node.hidden === true || (rect && 'width' in rect && invalid(rect.width)) ||
      ['clientWidth', 'offsetWidth'].some(key => key in node && invalid(node[key]));
  });
}

export function isRapidPhaseTransition(prevRace, nextRace) {
  if (prevRace && nextRace && prevRace.roundId !== nextRace.roundId) return true;
  return prevRace?.state !== nextRace?.state &&
    (['ABORTED', 'PUBLISHED'].includes(nextRace?.state) ||
      ['COUNTDOWN', 'SETTLING', 'SEALED'].includes(prevRace?.state));
}

function sanitize(vars) {
  const clean = { ...vars };
  for (const [key, value] of Object.entries(clean)) {
    if (typeof value === 'number' && !Number.isFinite(value)) clean[key] = 0;
    if (typeof value === 'string' && /^[+-]?(NaN|Infinity)%$/.test(value)) clean[key] = '0%';
  }
  return clean;
}

export function createGuardedGsap(rawGsap, getMode) {
  const targets = new Set();
  const kill = target => safeCall(() => rawGsap.killTweensOf?.(target));
  function animate(method, target, vars, from) {
    const mode = getMode();
    if (!target || mode.destroyed || mode.inactive) return null;
    targets.add(target);
    const clean = sanitize(vars);
    if (mode.zeroWidth || mode.snap) {
      kill(target);
      clean.overwrite = true;
      if (mode.zeroWidth || mode.phase === 'ABORTED' || method === 'to') clean.duration = 0;
    }
    try {
      return method === 'fromTo'
        ? rawGsap.fromTo(target, sanitize(from), clean)
        : rawGsap[method](target, clean);
    } catch {
      return null;
    }
  }
  return Object.assign(Object.create(rawGsap), {
    to: (target, vars) => animate('to', target, vars),
    fromTo: (target, from, vars) => animate('fromTo', target, vars, from),
    set: (target, vars) => animate('set', target, vars),
    killTweensOf: kill,
    killAll(extraTargets = []) {
      for (const target of extraTargets) if (target) targets.add(target);
      for (const target of targets) kill(target);
      targets.clear();
    },
  });
}

function collectStageTargets(stage) {
  if (!stage) return [];
  // The renderer skips unchanged destinations even when a tween stopped midway.
  for (const node of stage.querySelectorAll?.('[data-progress]') ?? []) {
    if (node.dataset) delete node.dataset.progress;
  }
  return [stage, ...(stage.querySelectorAll?.('*') ?? [])];
}

function createTimedRenderer(stage, intervals, createRace) {
  const original = globalThis.setInterval;
  try {
    globalThis.setInterval = (...args) => {
      const id = original.apply(globalThis, args);
      intervals.add(id);
      return id;
    };
    return createRace(stage);
  } finally {
    globalThis.setInterval = original;
  }
}

export function createProjectionController({
  doc = document, stream = new EventSource('/api/interaction/events'),
  race, createRace = createRaceRenderer, audio,
  windowObj = typeof window !== 'undefined' ? window : undefined,
  mediaDevices = windowObj?.navigator?.mediaDevices ?? globalThis.navigator?.mediaDevices,
  audioEl = doc?.getElementById?.('gameAudio') ?? null,
  audioGuard = createAudioGuard(audioEl),
  gsapObj = windowObj?.gsap ?? globalThis.gsap ?? null,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
} = {}) {
  const connection = doc.getElementById('connection');
  const stageEl = doc.getElementById('raceStage');
  const intervals = new Set(), removers = [];
  const gsapMode = { destroyed: false, zeroWidth: true, snap: false, inactive: true };
  const originalGsap = windowObj && Object.getOwnPropertyDescriptor(windowObj, 'gsap');
  const guardedGsap = gsapObj && createGuardedGsap(gsapObj, () => gsapMode);
  const killStage = () => safeCall(() => guardedGsap?.killAll(collectStageTargets(stageEl)));
  let destroyed = false, lastStopSeq = 0, lastAudioRevision = -1;
  race ??= createTimedRenderer(stageEl, intervals, createRace);
  if (!audio) {
    audio = createGameAudioController({
      documentObj: doc, audioEl: audioGuard.element,
      windowObj: trackEventTarget(windowObj ?? {}, removers),
      mediaDevices: trackEventTarget(mediaDevices, removers),
    });
    const button = doc.getElementById('audioUnlockBtn');
    removers.push(() => { if (button?.onclick === audio.unlock) button.onclick = null; });
  }
  if (windowObj && guardedGsap) windowObj.gsap = guardedGsap;
  let baseline = true;
  let currentSection = 'standby';
  let lastRace = null;
  let drawKey = null;
  let rotation = null;

  const $ = id => doc.getElementById(id);
  function label(tag, text) {
    const node = doc.createElement(tag);
    node.textContent = text ?? '';
    return node;
  }

  function leaderboard({ top10, stats, settingsSummary }) {
    $('mode').textContent = settingsSummary?.rankMode === 'weighted' ? '加權分數' : '按答對題數、原始分排名';
    $('leaders').replaceChildren(...(Array.isArray(top10) ? top10 : []).filter(Boolean).map(row => {
      const entry = doc.createElement('div');
      entry.className = row.rank <= 3 ? 'entry leading' : 'entry';
      entry.append(label('b', row.rank), label('span', row.codeGrouped), label('strong', row.displayScore));
      return entry;
    }));
    $('cutoff').textContent = '入圍 ' + (stats?.qualifiedCount ?? 0) + ' 人　·　入圍分數 ' + (stats?.cutoffScoreDisplay ?? '—');
  }

  function stopRotation() {
    const id = rotation;
    rotation = null;
    if (id !== null) safeCall(() => clearIntervalFn(id));
  }

  function draw(winners) {
    stopRotation();
    let index = 0;
    const pages = Math.ceil(winners.length / 6);
    function showPage() {
      $('page').textContent = pages > 1 ? (index + 1) + ' / ' + pages : '飯糰知識王';
      $('cards').replaceChildren(...winners.slice(index * 6, index * 6 + 6).map(winner => {
        const card = doc.createElement('div');
        card.className = 'card';
        card.append(label('b', 'No. ' + (winner?.order ?? '')), label('strong', winner?.codeGrouped),
          label('span', winner?.claimed ? '✓ 已簽領' : '請領獎'));
        return card;
      }));
      index = (index + 1) % pages;
    }
    showPage();
    if (pages > 1) rotation = setIntervalFn(showPage, 8000);
  }

  function handleError() {
    if (destroyed) return;
    audioGuard.emergencyStop(true);
    safeCall(() => audio.stopNow());
    killStage();
    baseline = true;
    connection.textContent = '重新連線中';
    connection.dataset.state = 'reconnecting';
    if (currentSection === 'raceStage' && lastRace) race({ ...lastRace, connected: false }, true);
  }

  function handleEvent(event) {
    if (destroyed) return;
    let state;
    try {
      state = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!state || typeof state !== 'object' || Array.isArray(state)) return;

    const audioState = state.audio && typeof state.audio === 'object' && !Array.isArray(state.audio) ? state.audio : null;
    const stopSeq = hasValidSeq(audioState?.stopSeq) ? audioState.stopSeq : 0;
    const audioRevision = hasValidSeq(audioState?.audioRevision) ? audioState.audioRevision : null;
    const staleAudio = Boolean(audioState) && !baseline && (
      (audioRevision !== null && lastAudioRevision >= 0 && audioRevision < lastAudioRevision) ||
      stopSeq < lastStopSeq
    );
    if (!staleAudio) {
      // A restarted server may reset both counters and retain old cues.
      if (baseline) {
        lastStopSeq = stopSeq;
        lastAudioRevision = audioRevision ?? -1;
      }
      const stopTriggered = !audioState || audioState.enabled !== true || (!baseline && stopSeq > lastStopSeq);
      if (stopTriggered) audioGuard.emergencyStop(audioState?.enabled !== true);
      else audioGuard.setMuted(false);
      if (!baseline) {
        lastStopSeq = Math.max(lastStopSeq, stopSeq);
        if (audioRevision !== null) lastAudioRevision = Math.max(lastAudioRevision, audioRevision);
      }
      safeCall(() => audio.sync(audioState, baseline, state.race?.lastCue?.seq));
    }
    baseline = false;
    connection.textContent = '';
    delete connection.dataset.state;

    let section = state.stageView === 'race' ? 'raceStage' : state.stageView;
    if (!sections.has(section) ||
        (section === 'draw' && (!Array.isArray(state.winners) || !state.winners.length))) {
      section = 'standby';
    }
    currentSection = section;
    for (const panel of doc.querySelectorAll('section')) panel.hidden = panel.id !== section;
    const isRaceStage = section === 'raceStage';
    const zeroWidth = !isRaceStage || isZeroWidthContainer(stageEl);
    const snap = isRapidPhaseTransition(lastRace, state.race);
    if (!isRaceStage || snap || zeroWidth) killStage();
    Object.assign(gsapMode, { zeroWidth, snap, inactive: !isRaceStage, phase: state.race?.state ?? null });
    lastRace = state.race ?? null;
    try {
      race(state.race, section === 'raceStage');
    } finally {
      gsapMode.snap = false;
    }
    if (section === 'leaderboard') leaderboard(state);

    // Preserve the current page across unrelated stream updates.
    const key = section === 'draw' ? JSON.stringify(state.winners) : null;
    if (key !== drawKey) {
      if (key) draw(state.winners);
      else stopRotation();
      drawKey = key;
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    gsapMode.destroyed = true;
    audioGuard.destroy();
    stopRotation();
    if (typeof race?.destroy === 'function') safeCall(() => race.destroy());
    else for (const id of intervals) safeCall(() => clearInterval(id));
    killStage();
    if (windowObj && guardedGsap) safeCall(() => {
      if (originalGsap) Object.defineProperty(windowObj, 'gsap', originalGsap);
      else delete windowObj.gsap;
    });
    safeCall(() => windowObj?.removeEventListener?.('pagehide', handlePageHide));
    for (const remove of removers) safeCall(remove);
    safeCall(() => stream.removeEventListener?.('projection', handleEvent));
    safeCall(() => { stream.onerror = null; });
    safeCall(() => stream.close?.());
    safeCall(() => audio?.destroy?.());
    safeCall(() => audio?.stopNow?.());
    audioGuard.hardStop();
  }

  const handlePageHide = () => destroy();
  windowObj?.addEventListener?.('pagehide', handlePageHide);
  stream.onerror = handleError;
  stream.addEventListener('projection', handleEvent);
  return { handleEvent, handleError, destroy };
}

if (typeof document !== 'undefined' && typeof EventSource !== 'undefined') {
  createProjectionController();
}
