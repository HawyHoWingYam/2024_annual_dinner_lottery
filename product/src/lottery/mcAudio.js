import { openConvertedInput } from "./voiceInput";
const { decodedMotion } = require("./cueBeats.cjs");

// Every audible MC source terminates at one gain. Video and venue music
// deliberately do not use this graph. An iframe never opens a speaker.
export function createMcAudio({ report, frame, status, selected, isOutput }) {
  let ctx;
  let master;
  let monitor;
  let sink = "";
  let current = null;
  let generation = 0;
  let workletLoaded = null;
  let testedRoute = "";
  const routeId = voiceId => {
    const { port, input, output, voiceTrim } = selected();
    return JSON.stringify([voiceId, port, input, output, voiceTrim?.[voiceId] ?? 0]);
  };
  let raf = 0;
  let timer = 0;
  const outputActive = () => ctx && ctx.state === "running";
  const isCurrent = item => current === item && item.gen === generation && isOutput();
  const samples = new Float32Array(512);
  const S = { audioReady: false, silent: true, engine: "LLVC · CPU" };
  const update = info => {
    Object.assign(S, info);
    status(S);
  };

  function invalidateCheck(voiceId) {
    if (voiceId && testedRoute === routeId(voiceId)) return;
    if (current?.checking && current.route !== routeId(voiceId)) cut();
    testedRoute = "";
    if (S.liveReady) update({ liveReady:false, glitches:undefined, vcMs:undefined, vcPeakMs:undefined });
  }

  function cut(keepLive = false) {
    if (keepLive && current?.live) return;
    // Close the physical route before cancelling requests, animation or status.
    if (master) {
      master.gain.cancelScheduledValues(ctx.currentTime);
      master.gain.value = 0;
    }
    const previous = current;
    current = null;
    generation++;
    cancelAnimationFrame(raf);
    clearTimeout(timer);
    previous?.abort.abort();
    previous?.release?.();
    if (previous?.source) {
      previous.source.onended = null;
      try { previous.source.stop(); } catch { /* Already ended */ }
      previous.source.disconnect();
    }
    if (previous && !previous.done) frame(previous.cue, "interrupted", 0, 0, 0);
    if (previous) update({ silent: true });
  }

  function fail(item, error) {
    if (!isCurrent(item)) return;
    const detail = error?.message || "請先喺主投影按一下啟用音訊";
    cut();
    update({ warning: detail, ...(item.live ? { liveReady: false } : {}) });
    void report(item.cue, item.live ? "live-error" : "failed", { detail });
  }

  function unlock() {
    if (!isOutput()) return;
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
      master = ctx.createGain();
      master.gain.value = 0;
      monitor = ctx.createAnalyser();
      monitor.fftSize = samples.length;
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -6;
      limiter.knee.value = 3;
      limiter.ratio.value = 14;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.12;
      limiter.connect(master).connect(monitor).connect(ctx.destination);
      ctx.onstatechange = () => {
        if (!outputActive() && current && !current.cue.silent) fail(current, new Error("音效裝置已暫停，請在投影重新啟用"));
        update({ audioReady: outputActive() });
      };
      master.input = limiter;
    }
    if (!outputActive()) void ctx.resume().catch(() => update({ warning: "未能啟動音效裝置" }));
    else if (!S.audioReady) update({ audioReady: true });
  }

  async function route() {
    if (!ctx || !outputActive()) throw new Error("請先喺主投影按一下啟用音訊");
    const id = selected().output || "";
    if (id !== sink) {
      if (typeof ctx.setSinkId !== "function") throw new Error("此瀏覽器只支援系統預設輸出");
      await ctx.setSinkId(id);
      sink = id;
    }
    update({ audioReady: true, audioLatencyMs: ((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000 });
  }

  function tick(item) {
    if (!isCurrent(item)) return;
    const t = item.cue.silent ? performance.now() - item.start : (ctx.currentTime - item.start) * 1000;
    let level = 0;
    if (!item.cue.silent) {
      monitor.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      level = Math.min(1, Math.sqrt(sum / samples.length) * 5.2);
    }
    frame(item.cue, "playing", Math.max(0, t), item.durationMs, level);
    raf = requestAnimationFrame(() => tick(item));
  }

  function begin(cue, live = false) {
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
        const url = new URL(cue.audioUrl, location.href);
        if (url.origin !== location.origin || !url.pathname.startsWith("/api/avatar/audio/")) throw new Error("音檔來源無效");
        const response = await fetch(url, { signal: item.abort.signal, cache: "no-store" });
        if (!response.ok) throw new Error("讀取語音失敗，請核對音庫");
        const buffer = await ctx.decodeAudioData(await response.arrayBuffer());
        if (!isCurrent(item)) return;
        if (!outputActive() || buffer.length < 1) throw new Error("未能啟動播音");
        item.source = ctx.createBufferSource();
        item.source.buffer = buffer;
        item.source.connect(master.input);
        item.durationMs = Math.round(buffer.duration * 1000);
        // Plan once on the decoded signal, before the audio clock starts.
        // An unrecognised cadence keeps the usual authored gesture.
        item.motion = decodedMotion(cue, buffer);
      } else item.durationMs = Math.max(100, Math.min(cue.durationMs || 800, 15000));
      const finish = async () => {
        if (!isCurrent(item)) return;
        item.done = true;
        frame(cue, "ended", item.durationMs, item.durationMs, 0);
        // Only a real ended event may release the server queue. Very short
        // buffers can end before the start acknowledgement returns.
        const ack = await item.started;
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
        item.start = ctx.currentTime;
        master.gain.value = 1;
        item.source.start(item.start);
      }
      update({ silent: !!cue.silent, warning: "" });
      frame(cue, "started", 0, item.durationMs, 0, item.motion?.frames);
      item.started = report(cue, "started", { durationMs: item.durationMs });
      void item.started.then(ok => { if (!ok && isCurrent(item)) cut(); });
      tick(item);
    } catch (err) { fail(item, err); }
  }

  async function live(cue, checkOnly = false) {
    if (checkOnly && current) return;
    const item = begin({ ...cue, live: true }, true);
    item.checking = checkOnly;
    item.route = routeId(cue.voiceId);
    update({ glitches:0, vcMs:undefined, vcPeakMs:undefined, maxGapMs:0, queueDrops:0, reserveMs:undefined });
    try {
      await route();
      if (!isCurrent(item)) return;
      if (!workletLoaded) {
        workletLoaded = ctx.audioWorklet.addModule("/mc-voice-worklet.js")
          .catch(error => { workletLoaded = null; throw error; });
      }
      await workletLoaded;
      if (!isCurrent(item)) return;
      const liveInput = await openConvertedInput({
        ctx, cue, ...selected(), checkOnly, signal: item.abort.signal,
        onError: err => fail(item, err), onMetrics: telemetry => {
          if (isCurrent(item)) update(telemetry);
        }
      });
      if (!isCurrent(item)) return liveInput.close();
      item.release = liveInput.close;
      if (checkOnly) {
        cut();
        testedRoute = item.route;
        update({ liveReady: true, warning: "", engine: liveInput.engine });
        return;
      }
      item.durationMs = 0;
      item.start = ctx.currentTime;
      liveInput.converted.connect(master.input);
      if (!await liveInput.primed || !isCurrent(item)) return;
      master.gain.value = 1;
      testedRoute = item.route;
      update({ silent: false, liveReady: true, warning: "", engine: liveInput.engine });
      frame(item.cue, "started", 0, 0, 0);
      tick(item);
      if (!await report(cue, "live-started") && isCurrent(item)) {
        fail(item, new Error("主控未確認接手，已切斷變聲，請重新接手"));
      }
    } catch (err) {
      if (checkOnly && isCurrent(item)) {
        cut();
        update({ liveReady: false, warning: err.message || "變聲自檢失敗" });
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

  return { unlock, cut, play, live, endLive, deviceLost, route, invalidateCheck,
    active: () => current, quiet: () => !current && (!master || master.gain.value === 0),
    hide: () => { cut(); if (ctx?.state === "running") void ctx.suspend().catch(() => {}); }
  };
}
