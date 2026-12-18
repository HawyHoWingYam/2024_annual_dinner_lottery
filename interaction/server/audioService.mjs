import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { audioDefaults, problem } from './store.mjs';

const bundled = fileURLToPath(new URL('../audio/', import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(bundled, 'manifest.json'), 'utf8'));
const cues = new Map(manifest.map(cue => [cue.id, cue]));
const formats = [['.wav', 'audio/wav'], ['.mp3', 'audio/mpeg']];
const knownCue = id => id === 'soundcheck' || cues.has(id);
const validVolume = value => Number.isFinite(value) && value >= 0 && value <= 1;
const validSink = value => typeof value === 'string' && value.length <= 200;

// Never let malformed saved fields publish nested data or enable the PA on startup.
function loadState(saved) {
  const { schemaVersion, enabled, volume, sinkId, stopSeq, lastManualCue: cue } = saved ?? {};
  if (schemaVersion !== 1 || typeof enabled !== 'boolean' || !validVolume(volume) || !validSink(sinkId) ||
      !Number.isSafeInteger(stopSeq) || stopSeq < 0 || (cue !== null &&
        (!knownCue(cue?.id) || !Number.isSafeInteger(cue.seq) || cue.seq < 1 || !Number.isFinite(cue.at)))) {
    return audioDefaults;
  }
  const lastManualCue = cue && { id: cue.id, seq: cue.seq, at: cue.at };
  return { schemaVersion, enabled, volume, sinkId, stopSeq, lastManualCue };
}

export function createAudioService({ store, onProjection = () => {}, onStop, now = Date.now }) {
  let state = audioDefaults;
  const ready = store.ready.then(async () => { state = loadState(await store.read('audio')); });

  let tail = ready;
  function serialize(fn) {
    const task = tail.then(async () => {
      await ready;
      return fn();
    });
    tail = task.catch(() => {});
    return task;
  }

  function resolveClip(cueId) {
    const cue = cues.get(cueId);
    if (!cue || !/^[a-z0-9_]+$/.test(cue.basename)) return null;
    for (const directory of [store.audioDir, () => bundled]) {
      try {
        const dir = directory();
        // Reject junctions and symbolic links at both levels, including the optional fallback.
        if (!lstatSync(path.resolve(dir), { throwIfNoEntry: false })?.isDirectory()) continue;
        for (const [extension, contentType] of formats) {
          const filePath = path.join(dir, cue.basename + extension);
          if (lstatSync(filePath, { throwIfNoEntry: false })?.isFile()) return { filePath, contentType };
        }
      } catch {
        // Missing or inaccessible media must never prevent a mute or a projection update.
      }
    }
    return null;
  }

  function getPublicAudioView() {
    const { enabled, volume, sinkId, stopSeq, lastManualCue } = state;
    const manualCue = lastManualCue && { ...lastManualCue };
    return { enabled, volume, sinkId, stopSeq, manualCue };
  }

  function getAdminState() {
    const clips = manifest.map(c => ({ ...c, available: Boolean(resolveClip(c.id)) }));
    return { ...structuredClone(state), clips, availableCount: clips.filter(c => c.available).length, totalCount: clips.length };
  }

  function change(action, actor, apply) {
    return serialize(async () => {
      const next = { ...state };
      const details = apply(next);
      await store.write('audio', next);
      state = next;
      await onProjection(getPublicAudioView());
      await store.audit(action, actor, details);
      return getAdminState();
    });
  }

  function updateSettings({ enabled, volume, sinkId, actor }) {
    return change('AUDIO_SETTINGS', actor, next => {
      if (enabled !== undefined) {
        if (typeof enabled !== 'boolean') throw problem('INVALID_AUDIO_ENABLED');
        if (next.enabled && !enabled) next.stopSeq++;
        next.enabled = enabled;
      }
      if (volume !== undefined) {
        if (!validVolume(volume)) throw problem('INVALID_AUDIO_VOLUME');
        next.volume = volume;
      }
      if (sinkId !== undefined) {
        if (!validSink(sinkId)) throw problem('INVALID_AUDIO_SINK');
        next.sinkId = sinkId;
      }
      return { enabled: next.enabled, volume: next.volume, sinkChanged: next.sinkId !== state.sinkId };
    });
  }

  async function stopAll(actor, mute = true) {
    if (typeof mute !== 'boolean') throw problem('INVALID_AUDIO_MUTE');
    return serialize(async () => {
      const next = { ...state, stopSeq: state.stopSeq + 1 };
      if (mute) next.enabled = false;
      state = next;
      await (onStop ?? onProjection)(getPublicAudioView());
      await store.write('audio', next);
      await store.audit('AUDIO_STOP', actor, { stopSeq: next.stopSeq, mute });
      return getAdminState();
    });
  }

  function triggerCue({ cueId, actor }) {
    return change('AUDIO_CUE', actor, next => {
      if (!knownCue(cueId)) throw problem('UNKNOWN_CUE');
      if (!next.enabled) throw problem('AUDIO_DISABLED', 409);
      next.lastManualCue = { seq: (next.lastManualCue?.seq ?? 0) + 1, id: cueId, at: now() };
      return next.lastManualCue;
    });
  }

  return { ready, getAdminState, getPublicAudioView, resolveClip, updateSettings, stopAll, triggerCue };
}
