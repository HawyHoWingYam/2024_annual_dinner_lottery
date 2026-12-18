// B3 owns playback. Neither the operator console nor the formal stage plays these cues.
export function createGameAudioController({
  documentObj = document, windowObj = window,
  audioEl = documentObj.getElementById('gameAudio'),
  AudioContextCtor = windowObj.AudioContext || windowObj.webkitAudioContext,
  mediaDevices = windowObj.navigator?.mediaDevices ?? globalThis.navigator?.mediaDevices,
} = {}) {
  const unlockBtn = documentObj.getElementById('audioUnlockBtn');
  const badge = documentObj.getElementById('audioStatus');
  let enabled = false, unlocked = false, busy = false, pending = null;
  let lastStopSeq = 0, lastManualCueSeq = 0, lastRaceCueSeq = 0;
  let lastAudioRevision = -1;
  let context, destination, oscillator, gain, generation = 0;
  let recheckRouting = false;
  let sinkId = '', routed = true, routingInFlight = false, routing = Promise.resolve();

  function status(message = '') {
    badge.textContent = enabled ? (routed ? message : 'PA 輸出未就緒') : '';
    unlockBtn.hidden = !enabled || unlocked;
  }

  function stopNow() {
    generation++;
    pending = null;
    busy = false;
    audioEl.onended = audioEl.onerror = null;
    audioEl.pause();
    audioEl.currentTime = 0;
    if (audioEl.srcObject) audioEl.srcObject = null;
    if (oscillator) {
      oscillator.onended = null;
      oscillator.stop();
      oscillator.disconnect();
      gain.disconnect();
      oscillator = gain = null;
    }
  }

  function route(id, force = false, { preservePending = false, verify = false } = {}) {
    if (id === sinkId && (routed || routingInFlight) && !force) return;
    // An active output stays live while we verify it after a device change.
    if (!preservePending) stopNow();
    sinkId = id;
    if (!verify) routed = false;
    recheckRouting = false;
    routingInFlight = true;
    status();
    // Serialize changes so a slow device switch cannot supersede a newer selection.
    routing = routing.then(async () => {
      if (sinkId !== id) return;
      try {
        if (typeof audioEl.setSinkId === 'function') await audioEl.setSinkId(id);
        else if (id) throw new Error('No output selection');
        if (sinkId !== id) return;
        routed = true;
        routingInFlight = false;
        if (verify && recheckRouting) {
          recheckRouting = false;
          return route(id, true, { preservePending: true, verify: true });
        }
        recheckRouting = false;
        status();
        pump();
      } catch {
        if (sinkId !== id) return;
        routingInFlight = false;
        if (verify) {
          stopNow();
          routed = false;
        }
        if (recheckRouting) {
          route(id, true, { preservePending: true });
        } else {
          pending = null;
          status();
        }
      }
    });
  }

  function handleDeviceChange() {
    if (!sinkId) return;
    if (routingInFlight) {
      recheckRouting = true;
      return;
    }
    route(sinkId, true, { preservePending: true, verify: routed });
  }

  async function unlock() {
    if (!enabled || unlocked || unlockBtn.disabled) return;
    unlockBtn.disabled = true;
    try {
      if (AudioContextCtor) {
        context ??= new AudioContextCtor();
        destination ??= context.createMediaStreamDestination?.();
        const resumed = context.resume();
        // Prime the actual PA element with a silent stream during the gesture.
        if (destination) audioEl.srcObject = destination.stream;
        await Promise.all([resumed, destination && audioEl.play()]);
      } else {
        audioEl.load();
      }
      unlocked = true;
      status();
    } catch {
      status('請再按解鎖音訊');
    } finally {
      unlockBtn.disabled = false;
      audioEl.pause();
      if (audioEl.srcObject) audioEl.srcObject = null;
    }
  }

  async function chime(token) {
    if (!context || (!destination && sinkId)) throw new Error('No routed soundcheck');
    await context.resume();
    if (token !== generation) return;
    if (destination) {
      audioEl.srcObject = destination.stream;
      await audioEl.play();
      if (token !== generation) return;
    }
    const start = context.currentTime;
    oscillator = context.createOscillator();
    gain = context.createGain();
    oscillator.frequency.value = 880;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(0.18 * (destination ? 1 : audioEl.volume), start + 0.01);
    gain.gain.linearRampToValueAtTime(0, start + 0.35);
    oscillator.connect(gain);
    gain.connect(destination || context.destination);
    oscillator.onended = () => finish(token);
    oscillator.start(start);
    oscillator.stop(start + 0.35);
  }

  function finish(token, error) {
    if (token !== generation || !busy) return;
    if (error?.name === 'NotAllowedError') unlocked = false;
    const next = pending;
    stopNow();
    if (error) status(unlocked ? '音訊未能播放' : '請再按解鎖音訊');
    pending = next;
    pump();
  }

  async function pump() {
    if (!enabled || !unlocked || !routed || busy || !pending) return;
    const id = pending;
    pending = null;
    busy = true;
    const token = ++generation;
    status();
    try {
      if (id === 'soundcheck') {
        await chime(token);
      } else {
        audioEl.src = '/api/interaction/audio/clip/' + encodeURIComponent(id);
        audioEl.onended = () => finish(token);
        audioEl.onerror = () => finish(token, new Error('Clip unavailable'));
        await audioEl.play();
      }
    } catch (error) {
      finish(token, error);
    }
  }

  function enqueue(id) {
    if (!enabled || !unlocked || typeof id !== 'string' || !/^[a-z0-9_]+$/.test(id)) return;
    pending = id;
    pump();
  }

  function raceCue({ detail: cue }) {
    if (!(cue?.seq > lastRaceCueSeq)) return;
    lastRaceCueSeq = cue.seq;
    enqueue(cue.id === 'leader_change' ? 'leader_' + cue.teamId : cue.id);
  }

  const hasValidSeq = seq => Number.isSafeInteger(seq) && seq >= 0;
  const validSeq = seq => hasValidSeq(seq) ? seq : 0;
  function sync(audio, baseline = false, raceCueSeq = 0) {
    const cue = audio?.manualCue;
    const rev = hasValidSeq(audio?.audioRevision) ? audio.audioRevision : null;
    const incomingStopSeq = validSeq(audio?.stopSeq);
    if (audio && !baseline && ((rev !== null && lastAudioRevision >= 0 && rev < lastAudioRevision) ||
        incomingStopSeq < lastStopSeq)) return;
    if (baseline) {
      const seq = validSeq(raceCueSeq);
      lastRaceCueSeq = seq;
      lastManualCueSeq = validSeq(cue?.seq);
      lastAudioRevision = rev ?? -1;
      if (typeof CustomEvent === 'function') {
        windowObj.dispatchEvent?.(new CustomEvent('interaction:race-baseline', { detail: { seq } }));
      }
    } else if (rev !== null) {
      lastAudioRevision = Math.max(lastAudioRevision, rev);
    }
    if (!audio) {
      enabled = false;
      stopNow();
      return status();
    }
    enabled = audio.enabled === true;
    const stopped = !enabled || incomingStopSeq > lastStopSeq;
    if (stopped) stopNow();
    lastStopSeq = Math.max(lastStopSeq, incomingStopSeq);
    audioEl.volume = audio.volume;
    route(audio.sinkId);
    unlockBtn.hidden = !enabled || unlocked;
    if (!enabled || !routed) status();
    if (!baseline && cue?.seq > lastManualCueSeq) {
      lastManualCueSeq = cue.seq;
      if (!stopped) enqueue(cue.id);
    }
  }

  unlockBtn.onclick = unlock;
  windowObj.addEventListener('interaction:race-cue', raceCue);
  mediaDevices?.addEventListener?.('devicechange', handleDeviceChange);
  status();
  return { sync, stopNow, unlock };
}
