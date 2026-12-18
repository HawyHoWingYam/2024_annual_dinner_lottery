import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { audioDefaults, contains, problem } from './store.mjs';

const bundled = fileURLToPath(new URL('../audio/', import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(bundled, 'manifest.json'), 'utf8'));
const cues = new Map(manifest.map(cue => [cue.id, cue]));
const formats = [['.wav', 'audio/wav'], ['.mp3', 'audio/mpeg']];
const knownCue = id => id === 'soundcheck' || cues.has(id);
const validVolume = value => Number.isFinite(value) && value >= 0 && value <= 1;
const validSink = value => typeof value === 'string' && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value);

export const MAX_CLIP_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_RANGE_BYTES = 4 * 1024 * 1024;

export function parseByteRange(rangeHeader, totalSize, { maxSpanBytes = DEFAULT_MAX_RANGE_BYTES } = {}) {
  const invalid = { ok: false, status: 416, code: 'RANGE_NOT_SATISFIABLE', contentRange: 'bytes */' + totalSize };
  if (!Number.isSafeInteger(totalSize) || totalSize < 0 ||
      !Number.isSafeInteger(maxSpanBytes) || maxSpanBytes <= 0) return invalid;
  if (rangeHeader == null || rangeHeader === '') {
    return { ok: true, status: 200, start: 0, end: totalSize - 1, length: totalSize, totalSize, contentRange: null };
  }
  const match = typeof rangeHeader === 'string' && /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
  if (!match || !totalSize || (!match[1] && !Number(match[2]))) return invalid;
  const start = match[1] ? Number(match[1]) : Math.max(0, totalSize - Number(match[2]));
  const requestedEnd = match[1] && match[2] ? Number(match[2]) : totalSize - 1;
  if (start >= totalSize || start > requestedEnd) return invalid;
  const end = Math.min(requestedEnd, totalSize - 1, start + (maxSpanBytes - 1));
  return {
    ok: true, status: 206, start, end, length: end - start + 1, totalSize,
    contentRange: 'bytes ' + start + '-' + end + '/' + totalSize,
    clamped: end < requestedEnd || (!match[1] && Number(match[2]) > totalSize),
  };
}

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
  let inFlightSerialize = false;
  let audioRevision = 0;
  let lastBroadcastRevision = 0;
  function serialize(fn) {
    const task = tail.then(async () => {
      await ready;
      inFlightSerialize = true;
      try { return await fn(); }
      finally { inFlightSerialize = false; }
    });
    tail = task.catch(() => {});
    return task;
  }

  function resolveClip(cueId) {
    if (typeof cueId !== 'string' || !/^[a-z0-9_]+$/.test(cueId)) return null;
    const cue = cues.get(cueId);
    if (!cue || !/^[a-z0-9_]+$/.test(cue.basename)) return null;
    for (const directory of [store.audioDir, () => bundled]) {
      try {
        const dir = path.resolve(directory());
        const directoryStat = lstatSync(dir);
        if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) continue;
        const realDir = realpathSync.native(dir);
        for (const [extension, contentType] of formats) {
          const filePath = path.join(dir, cue.basename + extension);
          const stat = lstatSync(filePath, { throwIfNoEntry: false });
          if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CLIP_BYTES) continue;
          if (contains(realDir, realpathSync.native(filePath))) return { filePath, contentType };
        }
      } catch {
        // Missing or inaccessible media must never prevent a mute or a projection update.
      }
    }
    return null;
  }

  async function readClipRange(cueId, rangeHeader, { maxSpanBytes = DEFAULT_MAX_RANGE_BYTES } = {}) {
    const clip = resolveClip(cueId);
    if (!clip) return null;
    const { filePath, contentType } = clip;
    let fh;
    try {
      fh = await open(filePath, 'r');
      const stat = await fh.stat();
      const current = lstatSync(filePath);
      if (!stat.isFile() || stat.size > MAX_CLIP_BYTES || current.isSymbolicLink() ||
          current.dev !== stat.dev || current.ino !== stat.ino || resolveClip(cueId)?.filePath !== filePath) return null;
      const { status, code, start, end, length, totalSize, contentRange } =
        parseByteRange(rangeHeader, stat.size, { maxSpanBytes });
      if (status === 416) return { status, code, contentRange, contentType };
      const bytes = Buffer.alloc(length);
      for (let offset = 0; offset < length;) {
        const { bytesRead } = await fh.read(bytes, offset, length - offset, start + offset);
        if (!bytesRead) return null;
        offset += bytesRead;
      }
      return { status, contentType, bytes, start, end, length, totalSize, contentRange };
    } catch (err) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(err.code)) return null;
      throw err;
    } finally {
      await fh?.close();
    }
  }

  function getPublicAudioView() {
    const { enabled, volume, sinkId, stopSeq, lastManualCue } = state;
    const manualCue = lastManualCue && { ...lastManualCue };
    return { enabled, volume, sinkId, stopSeq, manualCue, audioRevision };
  }

  function getAdminState() {
    const clips = manifest.map(c => ({ ...c, available: Boolean(resolveClip(c.id)) }));
    return { ...structuredClone(state), audioRevision, clips, availableCount: clips.filter(c => c.available).length, totalCount: clips.length };
  }

  let stopGen = 0;

  // Invoke listeners in order, but observe failures immediately while persistence runs.
  function broadcast(listener, view = getPublicAudioView(), myGen = stopGen) {
    if (view.audioRevision < audioRevision || view.audioRevision <= lastBroadcastRevision || myGen !== stopGen) {
      return Promise.resolve();
    }
    lastBroadcastRevision = view.audioRevision;
    let projection;
    try { projection = Promise.resolve(listener(view)); }
    catch (err) { projection = Promise.reject(err); }
    projection.catch(() => {});
    return projection;
  }

  async function change(action, actor, apply) {
    const myGen = stopGen;
    let projection;
    const result = await serialize(async () => {
      if (myGen !== stopGen) return getAdminState();
      const next = { ...state };
      const details = apply(next);
      if (myGen !== stopGen) return getAdminState();
      await store.write('audio', next);
      if (myGen !== stopGen) return getAdminState();
      state = next;
      audioRevision++;
      projection = broadcast(onProjection, getPublicAudioView(), myGen);
      await store.audit(action, actor, details);
      return getAdminState();
    });
    if (projection && myGen === stopGen) await projection;
    return result;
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
    const preempt = mute && inFlightSerialize;
    let projection;
    let next;
    function stop() {
      next = { ...state, stopSeq: state.stopSeq + 1 };
      if (mute) next.enabled = false;
      state = next;
      audioRevision++;
      projection = broadcast(onStop ?? onProjection);
    }
    if (preempt) {
      stopGen++;
      stop();
    }
    const result = await serialize(async () => {
      if (!preempt) stop();
      await store.write('audio', preempt ? state : next);
      await store.audit('AUDIO_STOP', actor, { stopSeq: next.stopSeq, mute });
      return getAdminState();
    });
    await projection;
    return result;
  }

  function triggerCue({ cueId, actor }) {
    return change('AUDIO_CUE', actor, next => {
      if (!knownCue(cueId)) throw problem('UNKNOWN_CUE');
      if (!next.enabled) throw problem('AUDIO_DISABLED', 409);
      next.lastManualCue = { seq: (next.lastManualCue?.seq ?? 0) + 1, id: cueId, at: now() };
      return next.lastManualCue;
    });
  }

  return { ready, getAdminState, getPublicAudioView, resolveClip, readClipRange, updateSettings, stopAll, triggerCue };
}
