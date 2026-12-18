import { openConvertedInput } from "./voiceInput";
const { decodedMotion } = require("./cueBeats.cjs");

const SFX_DUCK_GAIN = 10 ** (-8 / 20); // -8 dB ducking during MC speech
const MAX_SFX_CACHE = 32;
const SAFE_SFX_NAME = /^[a-z0-9][a-z0-9_-]{0,63}(?:\.(?:wav|mp3|ogg))?$/i;

const AUDIO_ERROR_MESSAGES = Object.freeze({
  NotAllowedError: "未授權使用音訊輸出裝置，請在主投影核對權限",
  NotFoundError: "找不到所選音訊輸出裝置，請核對裝置連線",
  NotReadableError: "未能存取音訊輸出裝置，請檢查是否被其他程式佔用",
  AbortError: "音訊裝置操作已中斷，請重新選擇或重試",
  InvalidStateError: "音效裝置狀態無效或已關閉，請在主投影重新啟用音訊",
  OverconstrainedError: "音訊裝置不支援目前設定，請核對選擇",
  SecurityError: "瀏覽器安全設定拒絕存取音訊裝置，請核對主投影權限",
  EncodingError: "語音檔解碼失敗，請核對音庫檔案"
});

function formatAudioError(error, fallback = "請先喺主投影按一下啟用音訊") {
  if (!error) return fallback;
  const rawMsg = typeof error.message === "string" ? error.message.trim() : "";
  const name = typeof error.name === "string" ? error.name : "";
  if (/[\u3400-\u9FFF]/.test(rawMsg)) return rawMsg;
  if (Object.hasOwn(AUDIO_ERROR_MESSAGES, name)) return AUDIO_ERROR_MESSAGES[name];
  if (name === "TypeError" && /^(?:failed to fetch|networkerror|load failed)/i.test(rawMsg)) {
    return "未能連線讀取音訊資源，請核對伺服器連線";
  }
  if ((typeof DOMException === "function" && error instanceof DOMException) ||
      /DOMException/i.test(name) || (name && name !== "Error" && name.endsWith("Error"))) {
    return fallback;
  }
  return rawMsg || fallback;
}

function createAudioContext() {
  try {
    return new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
  } catch {
    try {
      return new AudioContext({ latencyHint: "interactive", sampleRate: 44100 });
    } catch {
      return new AudioContext({ latencyHint: "interactive" });
    }
  }
}

// Separated 3-branch Web Audio graph:
//   (a) speechSource / live -> limiter -> speechGain -> speechAnalyser (mouth RMS ONLY) -> emergencyOutputGain
//   (b) sfxSource -> sfxGain (independent volume/mute, -8 dB speech ducking) -> emergencyOutputGain
//   (c) emergencyOutputGain -> outputMonitor -> ctx.destination
// SFX NEVER feeds speechAnalyser, and panicCut() unconditionally silences all branches.
export function createMcAudio({ report, frame, status, selected, isOutput, audioUnlocked = () => true }) {
  let ctx;
  let speechGain;
  let speechAnalyser;
  let sfxGain;
  let emergencyOutputGain;
  let outputMonitor;
  let sink = "";
  let pendingRoute;
  let current = null;
  let generation = 0;
  let workletLoaded = null;
  let testedRoute = "";
  let panicked = false;
  let sfxMuted = false;
  let sfxVolume = 0.75;
  let sfxGen = 0;
  const activeSfx = new Set();
  const pendingSfx = new Set();
  const sfxCache = new Map();
  const routeId = voiceId => {
    const { port, input, output, voiceTrim, aecNs } = selected();
    return JSON.stringify([voiceId, port, input, output, voiceTrim?.[voiceId] ?? 0, aecNs !== false]);
  };
  let raf = 0;
  let timer = 0;
  const outputActive = () => audioUnlocked() && !isClosedContext(ctx) && ctx.state === "running";
  const isCurrent = item => current === item && item.gen === generation && isOutput();
  const speechAudible = () => Boolean(current && !current.cue.silent);
  const samples = new Float32Array(512);
  const S = { audioReady: false, silent: true, engine: "" };
  const update = info => {
    if (info.liveReady === false && !info.profileRevision) S.profileRevision = "";
    Object.assign(S, info);
    status(S);
  };

  const isClosedContext = c => !c || c.state === "closed";
  const safeTime = (value = ctx?.currentTime) => Number.isFinite(value) && value >= 0 ? value : 0;
  const safeGain = (value, fallback = 0) => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
  const safeDurationMs = sec => Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0;

  function scheduleGain(param, value, { time, rampSec = 0, immediate = false } = {}) {
    if (!param) return;
    const t = safeTime(time);
    const v = safeGain(value);
    const ramp = safeTime(rampSec);
    try { param.cancelScheduledValues(t); } catch {}
    if (!immediate && v > 0 && ramp > 0) {
      try {
        if (param.setTargetAtTime) {
          param.setTargetAtTime(v, t, ramp);
          return;
        }
      } catch {}
      try {
        if (param.linearRampToValueAtTime) {
          param.setValueAtTime(safeGain(param.value), t);
          param.linearRampToValueAtTime(v, safeTime(t + ramp));
          return;
        }
      } catch {}
    }
    try { param.setValueAtTime?.(v, t); } catch {}
    try { param.value = v; } catch {}
  }

  function prepareSpeechStart(item) {
    item.start = safeTime(ctx.currentTime);
    const param = speechGain.gain;
    try { param.cancelScheduledValues(item.start); } catch {}
    try { param.setValueAtTime?.(1, item.start); } catch {}
  }

  function enforcePanicSilence() {
    for (const node of [emergencyOutputGain, sfxGain, speechGain]) {
      scheduleGain(node?.gain, 0, { immediate: true });
    }
  }

  function releaseSource(source) {
    if (!source) return;
    try { source.onended = null; } catch {}
    try { source.stop(); } catch {}
    try { source.disconnect(); } catch {}
    try { source.buffer = null; } catch {}
  }

  async function decodeWithAbort(targetCtx, rawBytes, signal) {
    if (signal?.aborted || isClosedContext(targetCtx)) throw new Error("音效裝置未就緒，請在主投影重新啟用");
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(new Error("音訊播放已中斷"));
      signal?.addEventListener("abort", onAbort);
    });
    let decode;
    try {
      decode = Promise.resolve(targetCtx.decodeAudioData(rawBytes));
      return await Promise.race([decode, aborted]);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) decode?.catch(() => {});
    }
  }

  function targetSfxLevel() {
    if (!outputActive() || panicked || sfxMuted || activeSfx.size === 0 || sfxVolume <= 0) return 0;
    return sfxVolume * (speechAudible() ? SFX_DUCK_GAIN : 1);
  }

  function applySfxGain(immediate = false) {
    scheduleGain(sfxGain?.gain, targetSfxLevel(), { immediate, rampSec: 0.03 });
  }

  function invalidateCheck(voiceId, { trimOnly = false } = {}) {
    if (voiceId && testedRoute === routeId(voiceId)) return;
    if (current?.checking && current.route !== routeId(voiceId)) cut();
    testedRoute = "";
    // A trim edit requires a new sound check, but still belongs to the verified model.
    if (S.liveReady || (S.profileRevision && S.profileVoiceId !== voiceId)) {
      update({ liveReady: false, profileRevision: trimOnly && S.profileVoiceId === voiceId ? S.profileRevision : "",
        glitches: undefined, vcMs: undefined, vcPeakMs: undefined });
    }
  }

  function cutSpeech(keepLive = false) {
    if (keepLive && current?.live) return;
    // Close the speech branch synchronously before cancelling requests, animation or status.
    scheduleGain(speechGain?.gain, 0);
    const previous = current;
    current = null;
    generation++;
    cancelAnimationFrame(raf);
    clearTimeout(timer);
    previous?.abort.abort();
    if (previous) {
      try { previous.release?.(); } catch {}
      try { previous.liveNode?.disconnect?.(); } catch {}
      releaseSource(previous.source);
      previous.source = previous.liveNode = previous.release = null;
    }
    if (previous && !previous.done) frame(previous.cue, "interrupted", 0, 0, 0);
    if (previous) update({ silent: true });
    if (!panicked) applySfxGain();
  }

  // Routine speech replacement / completion. Never kills active SFX stingers.
  function cut(keepLive = false) {
    cutSpeech(keepLive);
  }

  function stopSfx() {
    sfxGen++;
    scheduleGain(sfxGain?.gain, 0);
    for (const pending of [...pendingSfx]) {
      clearTimeout(pending.timer);
      pending.abort.abort();
    }
    pendingSfx.clear();
    for (const source of activeSfx) releaseSource(source);
    activeSfx.clear();
  }

  // Unconditional emergency mute: synchronously zeroes emergencyOutputGain, sfxGain,
  // and speechGain, stops active SFX & live mic, cancels automation/decodes/callbacks.
  function panicCut() {
    panicked = true;
    enforcePanicSilence();
    stopSfx();
    cutSpeech(false);
    if (!S.silent) update({ silent: true });
  }

  function clearPanic() {
    panicked = false;
    if (!isClosedContext(ctx)) scheduleGain(emergencyOutputGain?.gain, 1, { immediate: true });
  }

  function resetClosedContext() {
    ctx.onstatechange = null;
    stopSfx();
    if (current && !current.cue.silent) fail(current, new Error("音效裝置已關閉，請在主投影重新啟用音訊"));
    if (current) cutSpeech();
    for (const node of [speechGain?.input, speechGain, speechAnalyser, sfxGain, emergencyOutputGain, outputMonitor]) {
      try { node?.disconnect(); } catch {}
    }
    sfxCache.clear();
    workletLoaded = pendingRoute = null;
    sink = "";
    ctx = speechGain = speechAnalyser = sfxGain = emergencyOutputGain = outputMonitor = null;
  }

  function fail(item, error) {
    if (!isCurrent(item)) return;
    const detail = formatAudioError(error, "請先喺主投影按一下啟用音訊");
    cut();
    update({ warning: detail, ...(item.live ? { liveReady: false } : {}) });
    void Promise.resolve(report(item.cue, item.live ? "live-error" : "failed", { detail })).catch(() => {});
  }

  function unlock() {
    if (!isOutput() || !audioUnlocked()) return;
    if (ctx?.state === "closed") resetClosedContext();
    if (!ctx) {
      try {
        ctx = createAudioContext();
      } catch (err) {
        ctx = null;
        update({ audioReady: false, warning: formatAudioError(err, "未能啟動音效裝置") });
        return { ready: false, panicked };
      }
      speechGain = ctx.createGain();
      speechGain.gain.value = 0;
      speechAnalyser = ctx.createAnalyser();
      speechAnalyser.fftSize = samples.length;
      speechAnalyser.stageMonitor = "speech";
      sfxGain = ctx.createGain();
      sfxGain.gain.value = 0;
      emergencyOutputGain = ctx.createGain();
      if (panicked) enforcePanicSilence();
      else emergencyOutputGain.gain.value = 1;
      outputMonitor = ctx.createAnalyser();
      outputMonitor.fftSize = samples.length;
      outputMonitor.stageMonitor = "mixed";
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -6;
      limiter.knee.value = 3;
      limiter.ratio.value = 14;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.12;
      limiter.connect(speechGain).connect(speechAnalyser).connect(emergencyOutputGain);
      sfxGain.connect(emergencyOutputGain);
      emergencyOutputGain.connect(outputMonitor).connect(ctx.destination);
      const targetCtx = ctx;
      ctx.onstatechange = () => {
        if (ctx !== targetCtx) return;
        if (panicked) enforcePanicSilence();
        if (targetCtx.state === "closed") resetClosedContext();
        else {
          if (!outputActive() && current && !current.cue.silent) fail(current, new Error("音效裝置已暫停，請在投影重新啟用"));
          applySfxGain();
        }
        update({ audioReady: outputActive() });
      };
      speechGain.input = limiter;
    }
    const targetCtx = ctx;
    if (panicked) enforcePanicSilence();
    if (ctx.state === "suspended" || ctx.state === "interrupted") {
      void targetCtx.resume().then(() => {
        if (ctx !== targetCtx || isClosedContext(targetCtx)) return;
        if (panicked) enforcePanicSilence();
        if (!outputActive()) return;
        if (!panicked && activeSfx.size) applySfxGain();
        if (!S.audioReady) update({ audioReady: true });
        return syncRouteBestEffort();
      }).catch(err => {
        if (ctx === targetCtx && !isClosedContext(targetCtx)) {
          update({ warning: formatAudioError(err, "未能啟動音效裝置") });
        }
      });
    } else if (outputActive()) {
      if (!S.audioReady) update({ audioReady: true });
      void syncRouteBestEffort();
    }
    return { ready: outputActive(), panicked };
  }

  function syncRouteBestEffort() {
    if (!outputActive() || (!pendingRoute && (selected().output || "") === sink)) return Promise.resolve();
    return route().catch(() => {});
  }

  async function route() {
    if (!outputActive()) throw new Error("請先喺主投影按一下啟用音訊");
    const targetCtx = ctx;
    // Re-read the selection after each wait. Multiple callers can wake together.
    while (ctx === targetCtx && outputActive()) {
      const id = selected().output || "";
      if (pendingRoute?.ctx === targetCtx) {
        if (pendingRoute.id === id) await pendingRoute.promise;
        else await pendingRoute.promise.catch(() => {});
        continue;
      }
      if (id === sink) break;
      if (typeof targetCtx.setSinkId !== "function") throw new Error("此瀏覽器只支援系統預設輸出");
      const promise = Promise.resolve().then(() => {
        if (ctx !== targetCtx || !outputActive()) throw new Error("請先喺主投影按一下啟用音訊");
        return targetCtx.setSinkId(id);
      }).catch(err => {
        const mapped = formatAudioError(err, "未能切換音訊輸出裝置");
        if (mapped !== err?.message) throw new Error(mapped);
        throw err;
      }).then(() => {
        if (ctx === targetCtx && !isClosedContext(targetCtx)) sink = id;
      }).finally(() => {
        if (pendingRoute?.promise === promise) pendingRoute = undefined;
      });
      pendingRoute = { ctx: targetCtx, id, promise };
      await promise;
    }
    if (ctx !== targetCtx || !outputActive()) throw new Error("請先喺主投影按一下啟用音訊");
    update({ audioReady: true, audioLatencyMs: safeTime((safeTime(ctx.baseLatency ?? 0) + safeTime(ctx.outputLatency ?? 0)) * 1000) });
  }

  function tick(item) {
    if (!isCurrent(item)) return;
    let t = item.cue.silent ? performance.now() - item.start : (ctx.currentTime - item.start) * 1000;
    let level = 0;
    if (!item.cue.silent) {
      // ONLY speechAnalyser feeds mascot mouth RMS; SFX never animates the mouth.
      speechAnalyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      level = safeGain(Math.sqrt(sum / samples.length) * 5.2);
    }
    t = Number.isFinite(t) ? Math.max(0, t) : 0;
    frame(item.cue, "playing", t, item.durationMs, level);
    raf = requestAnimationFrame(() => tick(item));
  }

  function begin(cue, live = false) {
    if (!isClosedContext(ctx) || cue.silent) clearPanic();
    cut();
    const item = { gen: generation, abort: new AbortController(), cue, live, done: false };
    current = item;
    return item;
  }

  async function play(cue) {
    const item = begin(cue);
    try {
      if (!cue.silent) {
        await route();
        if (!isCurrent(item)) return;
        const decodeCtx = ctx;
        const canDecode = () => {
          if (!isCurrent(item)) return false;
          if (ctx !== decodeCtx || isClosedContext(decodeCtx)) throw new Error("音效裝置未就緒，請在主投影重新啟用");
          return true;
        };
        const url = new URL(cue.audioUrl, location.href);
        if (url.origin !== location.origin || !url.pathname.startsWith("/api/avatar/audio/")) throw new Error("音檔來源無效");
        const response = await fetch(url, { signal: item.abort.signal, cache: "no-store" });
        if (!response.ok) throw new Error("讀取語音失敗，請核對音庫");
        if (!canDecode()) return;
        const rawBytes = await response.arrayBuffer();
        if (!canDecode()) return;
        const buffer = await decodeWithAbort(decodeCtx, rawBytes, item.abort.signal);
        if (!canDecode()) return;
        if (!outputActive() || buffer.length < 1) throw new Error("未能啟動播音");
        item.source = ctx.createBufferSource();
        item.source.buffer = buffer;
        item.source.connect(speechGain.input);
        item.durationMs = safeDurationMs(buffer.duration);
        // Plan once on the decoded signal, before the audio clock starts.
        // An unrecognised cadence keeps the usual authored gesture.
        item.motion = decodedMotion(cue, buffer);
      } else item.durationMs = Math.max(100, Math.min(cue.durationMs || 800, 15000));
      const finish = async () => {
        if (!isCurrent(item)) return;
        releaseSource(item.source);
        item.source = null;
        item.done = true;
        cancelAnimationFrame(raf);
        frame(cue, "ended", item.durationMs, item.durationMs, 0);
        // Only a real ended event may release the server queue. Very short
        // buffers can end before the start acknowledgement returns.
        let ack;
        try { ack = await item.started; } catch { ack = false; }
        if (!isCurrent(item)) return;
        if (!ack) return fail(item, new Error("未能確認開始播音"));
        cut();
        await report(cue, "ended");
      };
      if (cue.silent) {
        item.start = performance.now();
        timer = setTimeout(finish, item.durationMs);
      } else {
        item.source.onended = finish;
        prepareSpeechStart(item);
        speechGain.gain.value = 1;
        applySfxGain();
        item.source.start(safeTime(item.start));
      }
      update({ silent: !!cue.silent, warning: "" });
      frame(cue, "started", 0, item.durationMs, 0, item.motion);
      item.started = Promise.resolve(report(cue, "started", { durationMs: item.durationMs }));
      void item.started.then(ok => {
        if (!ok && isCurrent(item)) cut();
      }, err => {
        if (!item.done) fail(item, err);
      }).catch(() => {});
      tick(item);
    } catch (err) { fail(item, err); }
  }

  function resolveSfxUrl(nameOrUrl) {
    if (typeof nameOrUrl !== "string") return null;
    const raw = nameOrUrl.trim();
    if (!raw) return null;
    if (SAFE_SFX_NAME.test(raw)) {
      const file = /\.(wav|mp3|ogg)$/i.test(raw) ? raw.toLowerCase() : raw.toLowerCase() + ".wav";
      return new URL("/api/sfx/" + encodeURIComponent(file), location.href);
    }
    try {
      const url = new URL(raw, location.href);
      if (url.origin === location.origin && url.pathname.startsWith("/api/sfx/") && !url.pathname.includes("..")) {
        return url;
      }
    } catch { /* Invalid URL */ }
    return null;
  }

  async function playSfx(nameOrUrl, { replay = false, delayMs = 0 } = {}) {
    if (!isOutput() || panicked || replay || sfxMuted || sfxVolume <= 0 || !outputActive()) {
      return { ok: false, skipped: true };
    }
    const url = resolveSfxUrl(nameOrUrl);
    if (!url) return { ok: false, error: "無效的音效路徑" };
    const targetCtx = ctx;
    const token = sfxGen;
    const entry = { abort: new AbortController(), timer: null };
    pendingSfx.add(entry);
    const valid = () => ctx === targetCtx && token === sfxGen && !panicked && isOutput() && !sfxMuted && sfxVolume > 0 && outputActive();
    try {
      if (delayMs > 0) {
        const signal = entry.abort.signal;
        let onAbort;
        try {
          await new Promise(resolve => {
            onAbort = resolve;
            signal.addEventListener("abort", onAbort);
            entry.timer = setTimeout(resolve, Math.min(delayMs, 10000));
          });
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
        if (!valid()) return { ok: false, skipped: true };
      }
      let buffer = sfxCache.get(url.pathname);
      if (!buffer) {
        const res = await fetch(url, { signal: entry.abort.signal, cache: "force-cache" });
        if (!res.ok) return { ok: false, error: "讀取音效失敗" };
        if (!valid()) return { ok: false, skipped: true };
        const rawBytes = await res.arrayBuffer();
        if (!valid()) return { ok: false, skipped: true };
        buffer = await decodeWithAbort(targetCtx, rawBytes, entry.abort.signal);
        if (!valid()) return { ok: false, skipped: true };
        if (!(buffer?.length > 0)) return { ok: false, skipped: true };
        sfxCache.set(url.pathname, buffer);
        if (sfxCache.size > MAX_SFX_CACHE) sfxCache.delete(sfxCache.keys().next().value);
      }
      if (!valid() || !buffer || buffer.length < 1) return { ok: false, skipped: true };
      if (pendingRoute || (selected().output || "") !== sink) {
        await syncRouteBestEffort();
        if (!valid()) return { ok: false, skipped: true };
      }
      const source = ctx.createBufferSource();
      const finish = () => {
        activeSfx.delete(source);
        releaseSource(source);
        if (!activeSfx.size) scheduleGain(sfxGain?.gain, 0);
      };
      try {
        source.buffer = buffer;
        source.connect(sfxGain);
        activeSfx.add(source);
        source.onended = finish;
        applySfxGain(true);
        source.start(safeTime(ctx.currentTime));
      } catch (error) {
        finish();
        throw error;
      }
      return { ok: true, durationMs: safeDurationMs(buffer.duration) };
    } catch {
      return { ok: false, skipped: true };
    } finally {
      clearTimeout(entry.timer);
      pendingSfx.delete(entry);
    }
  }

  function setSfxMuted(muted) {
    sfxMuted = Boolean(muted);
    if (sfxMuted) stopSfx();
    else applySfxGain(true);
    return { sfxMuted, sfxVolume };
  }

  function setSfxVolume(volume) {
    sfxVolume = safeGain(volume, sfxVolume);
    if (sfxVolume === 0) stopSfx();
    else applySfxGain(true);
    return { sfxMuted, sfxVolume };
  }

  async function live(cue, checkOnly = false) {
    if (checkOnly && current) return;
    const item = begin({ ...cue, live: true }, true);
    item.checking = checkOnly;
    item.route = routeId(cue.voiceId);
    update({ profileRevision: "", glitches: 0, vcMs: undefined, vcPeakMs: undefined, maxGapMs: 0, queueDrops: 0, reserveMs: undefined });
    try {
      await route();
      if (!isCurrent(item)) return;
      const targetCtx = ctx;
      const requireActive = () => {
        if (ctx !== targetCtx || !outputActive()) throw new Error("音效裝置未就緒，請在主投影重新啟用");
      };
      requireActive();
      if (!workletLoaded) {
        workletLoaded = ctx.audioWorklet.addModule("/mc-voice-worklet.js")
          .catch(error => { if (ctx === targetCtx) workletLoaded = null; throw error; });
      }
      await workletLoaded;
      if (!isCurrent(item)) return;
      requireActive();
      const liveInput = await openConvertedInput({
        ctx, cue, ...selected(), checkOnly, signal: item.abort.signal,
        engine: selected().engine || cue?.engine || S.engine,
        onError: err => fail(item, err), onMetrics: telemetry => {
          if (isCurrent(item)) update(telemetry);
        }
      });
      if (!isCurrent(item)) return liveInput.close();
      item.release = liveInput.close;
      requireActive();
      const profile = { engine: liveInput.engine, profileRevision: liveInput.profileRevision || "", profileVoiceId: cue.voiceId };
      if (checkOnly) {
        cut();
        testedRoute = item.route;
        update({ liveReady: true, warning: "", ...profile });
        return;
      }
      item.durationMs = 0;
      liveInput.converted.connect(speechGain.input);
      item.liveNode = liveInput.converted;
      const primed = await liveInput.primed;
      if (!isCurrent(item)) return;
      if (!primed) throw new Error("未能啟動即時變聲輸入，請核對咪高峰及變聲服務");
      requireActive();
      prepareSpeechStart(item);
      speechGain.gain.value = 1;
      applySfxGain();
      testedRoute = item.route;
      update({ silent: false, liveReady: true, warning: "", ...profile });
      frame(item.cue, "started", 0, 0, 0);
      tick(item);
      if (!await report(cue, "live-started") && isCurrent(item)) {
        fail(item, new Error("主控未確認接手，已切斷變聲，請重新接手"));
      }
    } catch (err) {
      if (checkOnly && isCurrent(item)) {
        cut();
        update({ liveReady: false, warning: formatAudioError(err, "變聲自檢失敗") });
      } else fail(item, err);
    }
  }

  function endLive(cue) {
    if (current && current.cue.cueId !== cue.cueId) return;
    cut();
    void report(cue, "live-ended");
  }

  function deviceLost() {
    if (current) fail(current, new Error("指定裝置已離線，請核對後重新選擇"));
    update({ liveReady: false, warning: "指定裝置已離線" });
  }

  return {
    unlock, cut, panicCut, clearPanic, play, playSfx, stopSfx, setSfxMuted, setSfxVolume,
    live, endLive, deviceLost, route, invalidateCheck,
    active: () => current,
    sfxState: () => ({ muted: sfxMuted, volume: sfxVolume, activeCount: activeSfx.size, pendingCount: pendingSfx.size }),
    quiet: () =>
      !current &&
      activeSfx.size === 0 &&
      pendingSfx.size === 0 &&
      (!speechGain || speechGain.gain.value === 0) &&
      (!sfxGain || sfxGain.gain.value === 0) &&
      (!panicked || !emergencyOutputGain || emergencyOutputGain.gain.value === 0),
    hide: () => {
      panicCut();
      update({ audioReady: false });
      if (ctx?.state === "running") void ctx.suspend().catch(() => {});
    }
  };
}
