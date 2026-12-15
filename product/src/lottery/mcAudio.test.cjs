"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadMcAudio({ fail48k = false, liveOpen, audioUnlocked } = {}) {
  const src = fs.readFileSync(path.join(__dirname, "mcAudio.js"), "utf8")
    .replace(/^import \{ openConvertedInput \} from "\.\/voiceInput";\r?\n/, "")
    .replace("export function createMcAudio", "function createMcAudio");

  const contexts = [];
  const frames = [];
  const reports = [];
  const statuses = [];
  const fetches = [];
  const decodeQueue = [];
  let primary = true;
  let sel = { port: 19982, input: "mic-1", output: "", voiceTrim: {}, aecNs: true };

  class FakeGainParam {
    constructor(v = 1) { this.value = v; this.cancelled = 0; this.targets = []; }
    cancelScheduledValues() { this.cancelled++; }
    setTargetAtTime(v) { this.targets.push(v); this.value = v; }
  }
  class FakeNode {
    constructor(kind) { this.kind = kind; this.outputs = []; this.disconnected = false; }
    connect(dest) { this.outputs.push(dest); return dest; }
    disconnect() { this.disconnected = true; }
  }
  class FakeGainNode extends FakeNode {
    constructor() { super("gain"); this.gain = new FakeGainParam(1); }
  }
  class FakeAnalyserNode extends FakeNode {
    constructor() { super("analyser"); this.fftSize = 256; this.fillValue = 0; }
    getFloatTimeDomainData(buf) { buf.fill(this.fillValue); }
  }
  class FakeCompressorNode extends FakeNode {
    constructor() {
      super("compressor");
      this.threshold = { value: 0 }; this.knee = { value: 0 };
      this.ratio = { value: 1 }; this.attack = { value: 0 }; this.release = { value: 0 };
    }
  }
  class FakeBufferSource extends FakeNode {
    constructor() { super("source"); this.started = false; this.stopped = false; this.onended = null; }
    start() { this.started = true; }
    stop() { this.stopped = true; }
  }
  class FakeAudioContext {
    constructor(opts = {}) {
      if (fail48k && opts.sampleRate === 48000) throw new Error("48k unsupported");
      this.sampleRate = opts.sampleRate || 48000;
      this.state = "running";
      this.currentTime = 0;
      this.baseLatency = 0.005;
      this.outputLatency = 0.01;
      this.destination = new FakeNode("destination");
      this.gains = [];
      this.analysers = [];
      this.sources = [];
      this.suspended = false;
      this.audioWorklet = { async addModule() {} };
      contexts.push(this);
    }
    createGain() { const n = new FakeGainNode(); this.gains.push(n); return n; }
    createAnalyser() { const n = new FakeAnalyserNode(); this.analysers.push(n); return n; }
    createDynamicsCompressor() { return new FakeCompressorNode(); }
    createBufferSource() { const n = new FakeBufferSource(); this.sources.push(n); return n; }
    async resume() { this.state = "running"; }
    async suspend() { this.suspended = true; this.state = "suspended"; }
    async setSinkId() {}
    async decodeAudioData() {
      if (decodeQueue.length) return decodeQueue.shift()();
      return { length: 24000, duration: 0.5, sampleRate: this.sampleRate, numberOfChannels: 1, getChannelData: () => new Float32Array(24000) };
    }
  }

  const context = {
    AudioContext: FakeAudioContext,
    Float32Array,
    AbortController,
    URL,
    location: { href: "http://127.0.0.1:8090/", origin: "http://127.0.0.1:8090" },
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    require: id => {
      if (id === "./cueBeats.cjs") return { decodedMotion: () => undefined };
      return require(id);
    },
    openConvertedInput: liveOpen || (async opts => ({
      engine: "LLVC · CPU",
      converted: new FakeNode("worklet"),
      primed: Promise.resolve(true),
      close() {}
    })),
    fetch: async (url, opts = {}) => {
      fetches.push({ url: String(url), signal: opts.signal });
      return { ok: true, async arrayBuffer() { return new ArrayBuffer(16); } };
    }
  };
  vm.runInNewContext(src, context);
  const mc = context.createMcAudio({
    report: async (cue, event, extra) => { reports.push({ cue, event, extra }); return true; },
    frame: (cue, status, t, dur, level) => frames.push({ cue, status, t, dur, level }),
    status: s => statuses.push({ ...s }),
    selected: () => sel,
    audioUnlocked, isOutput: () => primary
  });
  return {
    mc, contexts, frames, reports, statuses, fetches, decodeQueue,
    setPrimary: v => { primary = v; },
    setSelected: patch => { sel = { ...sel, ...patch }; }
  };
}

test("H8 3-branch audio graph isolates SFX from speechAnalyser, ducks -8 dB during speech, and keeps SFX alive across routine cut()", async () => {
  const h = loadMcAudio();
  h.mc.unlock();
  const ctx = h.contexts[0];
  assert.equal(ctx.sampleRate, 48000);
  // 3 gains: [speechGain, sfxGain, emergencyOutputGain]; 2 analysers: [speechAnalyser, outputMonitor]
  assert.equal(ctx.gains.length, 3);
  assert.equal(ctx.analysers.length, 2);
  const [speechGain, sfxGain, emergencyOutputGain] = ctx.gains;
  const [speechAnalyser, outputMonitor] = ctx.analysers;
  assert.equal(speechAnalyser.fftSize, 512);
  assert.equal(outputMonitor.fftSize, 512);
  // Verify exact graph topology: speech -> speechAnalyser -> emergencyOutputGain; sfx -> emergencyOutputGain (NEVER speechAnalyser!)
  assert.deepEqual(speechGain.outputs, [speechAnalyser]);
  assert.deepEqual(speechAnalyser.outputs, [emergencyOutputGain]);
  assert.deepEqual(sfxGain.outputs, [emergencyOutputGain]);
  assert.deepEqual(emergencyOutputGain.outputs, [outputMonitor]);
  assert.deepEqual(outputMonitor.outputs, [ctx.destination]);

  // Play SFX alone
  const sfxRes = await h.mc.playSfx("winner_reveal");
  assert.equal(sfxRes.ok, true);
  assert.equal(h.mc.sfxState().activeCount, 1);
  assert.equal(sfxGain.gain.value, 0.75);
  assert.equal(h.mc.quiet(), false);

  // Start speech -> SFX automatically ducks by -8 dB (~0.3981 * 0.75 ≈ 0.2986)
  // Loud signal on outputMonitor (from SFX) while speechAnalyser is silent MUST report mouth level = 0!
  outputMonitor.fillValue = 0.9;
  speechAnalyser.fillValue = 0;
  await h.mc.play({ cueId: "c1", audioUrl: "/api/avatar/audio/a.wav", silent: false });
  const playingFrame = h.frames.find(f => f.status === "playing");
  assert.equal(playingFrame.level, 0);
  const expectedDucked = 0.75 * (10 ** (-8 / 20));
  assert.ok(Math.abs(sfxGain.gain.value - expectedDucked) < 1e-4);
  assert.equal(speechGain.gain.value, 1);

  // Routine cut() stops speech and unducks SFX WITHOUT killing active SFX stinger!
  h.mc.cut();
  assert.equal(speechGain.gain.value, 0);
  assert.equal(h.mc.sfxState().activeCount, 1);
  assert.ok(Math.abs(sfxGain.gain.value - 0.75) < 1e-4);
  // quiet() truthfully reports false while SFX is still audible!
  assert.equal(h.mc.quiet(), false);

  // Ending the SFX source zeroes sfxGain and returns quiet() to true
  ctx.sources[0].onended();
  assert.equal(h.mc.sfxState().activeCount, 0);
  assert.equal(sfxGain.gain.value, 0);
  assert.equal(h.mc.quiet(), true);
});

test("H8 panicCut() unconditionally silences speech, live mic, active SFX, and pending SFX decodes, verified by quiet()", async () => {
  const h = loadMcAudio();
  h.mc.unlock();
  const ctx = h.contexts[0];
  const [speechGain, sfxGain, emergencyOutputGain] = ctx.gains;

  // Start active SFX + live mic + a pending slow-decoding SFX
  await h.mc.playSfx("roof_open");
  await h.mc.live({ cueId: "live-1", voiceId: "female_lively" });
  let resolveDecode;
  h.decodeQueue.push(() => new Promise(r => { resolveDecode = r; }));
  const pendingPromise = h.mc.playSfx("rain_swoosh");
  // Wait a macrotask so playSfx is actively suspended inside ctx.decodeAudioData()
  await new Promise(r => setImmediate(r));
  assert.equal(typeof resolveDecode, "function");
  // Also schedule a delayed SFX
  const delayedPromise = h.mc.playSfx("award_chime", { delayMs: 5000 });
  assert.equal(h.mc.sfxState().activeCount, 1);
  assert.equal(h.mc.sfxState().pendingCount, 2);

  // Routine cut(true) (keepLive) keeps BOTH live mic and SFX running!
  h.mc.cut(true);
  assert.ok(h.mc.active()?.live);
  assert.equal(h.mc.sfxState().activeCount, 1);

  // Unconditional panicCut() kills EVERYTHING synchronously!
  h.mc.panicCut();
  assert.equal(emergencyOutputGain.gain.value, 0);
  assert.equal(sfxGain.gain.value, 0);
  assert.equal(speechGain.gain.value, 0);
  assert.equal(h.mc.active(), null);
  assert.equal(h.mc.sfxState().activeCount, 0);
  assert.equal(h.mc.sfxState().pendingCount, 0);
  assert.equal(ctx.sources[0].stopped, true);
  assert.equal(h.mc.quiet(), true);

  // Late decode completion or delayed timer after panicCut() NEVER starts audio!
  resolveDecode({ length: 12000, duration: 0.25 });
  assert.equal((await pendingPromise).ok, false);
  assert.equal((await delayedPromise).ok, false);
  assert.equal(h.mc.sfxState().activeCount, 0);

  // playSfx is blocked while panicked, on replay, when not primary, or when muted
  assert.equal((await h.mc.playSfx("award_chime")).ok, false);
  h.mc.clearPanic();
  assert.equal(emergencyOutputGain.gain.value, 1);
  assert.equal((await h.mc.playSfx("award_chime", { replay: true })).ok, false);
  h.setPrimary(false);
  assert.equal((await h.mc.playSfx("award_chime")).ok, false);
  h.setPrimary(true);
  h.mc.setSfxMuted(true);
  assert.equal((await h.mc.playSfx("award_chime")).ok, false);
  h.mc.setSfxMuted(false);
  assert.equal((await h.mc.playSfx("award_chime")).ok, true);
  h.mc.stopSfx();
  assert.equal(h.mc.quiet(), true);
});

test("mcAudio falls back to 44.1 kHz when 48 kHz AudioContext fails and invalidates liveReady on AEC/NS toggle", async () => {
  const seenOpts = [];
  const h = loadMcAudio({
    fail48k: true,
    liveOpen: async opts => {
      seenOpts.push(opts);
      return { engine: "LLVC · CPU", profileRevision: "a".repeat(64), close() {} };
    }
  });
  h.mc.unlock();
  assert.equal(h.contexts[0].sampleRate, 44100);

  await h.mc.live({ cueId: "chk-1", voiceId: "female_lively" }, true);
  assert.equal(seenOpts[0].aecNs, true);
  assert.equal(h.statuses.at(-1).profileRevision, "a".repeat(64));
  assert.equal(h.statuses.at(-1).liveReady, true);

  // Toggling aecNs changes routeId and invalidates liveReady!
  h.setSelected({ aecNs: false });
  h.mc.invalidateCheck("female_lively");
  assert.equal(h.statuses.at(-1).liveReady, false);
  assert.equal(h.statuses.at(-1).profileRevision, "");

  await h.mc.live({ cueId: "chk-2", voiceId: "female_lively" }, true);
  assert.equal(seenOpts[1].aecNs, false);
  assert.equal(h.statuses.at(-1).liveReady, true);
  h.setSelected({ voiceTrim: { female_lively: 3 } });
  h.mc.invalidateCheck("female_lively", { trimOnly: true });
  assert.equal(h.statuses.at(-1).liveReady, false);
  assert.equal(h.statuses.at(-1).profileRevision, "a".repeat(64));
  h.mc.invalidateCheck("male_host");
  assert.equal(h.statuses.at(-1).profileRevision, "");
});

test("a running context cannot play after takeover until this owner unlocks", async () => {
  let unlocked = true;
  const h = loadMcAudio({ audioUnlocked: () => unlocked });
  h.mc.unlock();
  h.mc.hide();
  unlocked = false;
  h.contexts[0].state = "running";
  h.mc.clearPanic();
  await assert.rejects(h.mc.route());
  assert.equal((await h.mc.playSfx("winner_reveal")).ok, false);
  assert.equal(h.contexts[0].sources.length, 0);
  unlocked = true;
  h.mc.unlock();
  assert.equal((await h.mc.playSfx("winner_reveal")).ok, true);
  h.mc.hide();
});
