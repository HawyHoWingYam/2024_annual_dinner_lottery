"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadMcAudio({ fail48k = false, audioUnlocked, initialState = "running", setSinkId = async () => {} } = {}) {
  const src = fs.readFileSync(path.join(__dirname, "mcAudio.js"), "utf8")
    .replace("export function createMcAudio", "function createMcAudio");

  const contexts = [];
  const frames = [];
  const reports = [];
  const statuses = [];
  const fetches = [];
  const decodeQueue = [];
  let primary = true;
  let sel = { output: "" };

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
      this.state = initialState;
      this.setSinkId = setSinkId;
      this.currentTime = 0;
      this.baseLatency = 0.005;
      this.outputLatency = 0.01;
      this.destination = new FakeNode("destination");
      this.gains = [];
      this.analysers = [];
      this.sources = [];
      this.suspended = false;
      contexts.push(this);
    }
    createGain() { const n = new FakeGainNode(); this.gains.push(n); return n; }
    createAnalyser() { const n = new FakeAnalyserNode(); this.analysers.push(n); return n; }
    createDynamicsCompressor() { return new FakeCompressorNode(); }
    createBufferSource() { const n = new FakeBufferSource(); this.sources.push(n); return n; }
    async resume() { this.state = "running"; }
    async suspend() { this.suspended = true; this.state = "suspended"; }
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

test("H8 panicCut() unconditionally silences speech, active SFX, and pending SFX decodes, verified by quiet()", async () => {
  const h = loadMcAudio();
  h.mc.unlock();
  const ctx = h.contexts[0];
  const [speechGain, sfxGain, emergencyOutputGain] = ctx.gains;

  // Start active SFX + speech + a pending slow-decoding SFX
  await h.mc.playSfx("roof_open");
  await h.mc.play({ cueId: "line", audioUrl: "/api/avatar/audio/a.wav" });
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

  assert.equal(h.mc.active().cue.cueId, "line");
  // Unconditional panicCut() kills EVERYTHING synchronously!
  h.mc.panicCut();
  assert.equal(emergencyOutputGain.gain.value, 0);
  assert.equal(sfxGain.gain.value, 0);
  assert.equal(speechGain.gain.value, 0);
  assert.equal(h.mc.active(), null);
  assert.equal(h.mc.sfxState().activeCount, 0);
  assert.equal(h.mc.sfxState().pendingCount, 0);
  assert.equal(ctx.sources.length, 2);
  assert.ok(ctx.sources.every(source => source.stopped));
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

test("mcAudio falls back to 44.1 kHz when 48 kHz AudioContext fails", async () => {
  const h = loadMcAudio({ fail48k: true });
  h.mc.unlock();
  assert.equal(h.contexts[0].sampleRate, 44100);
});

test("a running context cannot play after a projector lease change until this owner unlocks", async () => {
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

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test("same-origin recordings use speech RMS and -8 dB ducking until pause", async () => {
  const h = loadMcAudio();
  h.mc.unlock();
  const ctx = h.contexts[0];
  await h.mc.playSfx("winner_reveal");
  ctx.analysers[0].fillValue = 0.125;
  ctx.analysers[1].fillValue = 0.95;
  for (const ext of ["wav", "mp3", "ogg"]) {
    const audioUrl = "/api/recorded-clips/files/sample-1234567890ab." + ext + "?v=abc";
    await h.mc.play({ cueId: ext, audioUrl, segments: [], text: "" });
    assert.equal(h.fetches.at(-1).url, "http://127.0.0.1:8090" + audioUrl);
    assert.equal(h.reports.at(-1).event, "started");
    assert.equal(h.frames.at(-1).level, 0.65);
    assert.ok(Math.abs(ctx.gains[1].gain.value - 0.75 * 10 ** (-8 / 20)) < 1e-6);
    h.mc.cut();
    assert.equal(ctx.sources.at(-1).stopped, true);
    assert.equal(ctx.gains[0].gain.value, 0);
    assert.equal(ctx.gains[1].gain.value, 0.75);
    assert.equal(h.mc.active(), null);
  }
  await h.mc.play({ cueId: "live", audioUrl: "/api/recorded-clips/files/clip_0123456789abcdef?v=abc" });
  assert.equal(h.mc.active().cue.cueId, "live");
  h.mc.panicCut();
  assert.equal(ctx.gains[2].gain.value, 0);
  assert.ok(ctx.sources.every(source => source.stopped));
  assert.equal(h.mc.active(), null);
});

test("recordings reject non-file paths and foreign origins before fetch", async () => {
  const h = loadMcAudio();
  h.mc.unlock();
  for (const audioUrl of ["/api/recorded-clips/other.wav", "/api/recorded-clips/files/../other.wav",
    "https://example.org/api/recorded-clips/files/other.wav", "/api/sfx/other.wav"]) {
    await h.mc.play({ cueId: "invalid", audioUrl });
    assert.equal(h.reports.at(-1).event, "failed");
    assert.equal(h.mc.active(), null);
  }
  assert.equal(h.fetches.length, 0);
});

test("panic aborts a recording during decode and ignores late completion", async () => {
  const h = loadMcAudio();
  h.mc.unlock();
  let finish;
  h.decodeQueue.push(() => new Promise(resolve => { finish = resolve; }));
  const pending = h.mc.play({ cueId: "slow", audioUrl: "/api/recorded-clips/files/clip_0123456789abcdef" });
  await nextTurn();
  assert.equal(typeof finish, "function");
  h.mc.panicCut();
  assert.equal(h.fetches[0].signal.aborted, true);
  assert.equal(h.mc.active(), null);
  assert.equal(h.contexts[0].gains[2].gain.value, 0);
  finish({ length: 12000, duration: 0.25 });
  await pending;
  await nextTurn();
  assert.equal(h.contexts[0].sources.length, 0);
  assert.deepEqual(h.reports, []);
  assert.equal(h.mc.quiet(), true);
});

for (const initialState of ["running", "suspended"]) {
  test("unlock routes preselected PA once before early SFX from " + initialState, async () => {
    const calls = [];
    const gate = Promise.withResolvers();
    const h = loadMcAudio({ initialState, setSinkId(id) {
      calls.push([this.state, id]);
      return gate.promise;
    } });
    h.setSelected({ output: "PA" });
    h.mc.unlock();
    await nextTurn();
    assert.deepEqual(calls, [["running", "PA"]]);
    assert.equal(h.statuses.at(-1).audioReady, true);
    const playing = h.mc.playSfx("winner_reveal");
    await nextTurn();
    assert.equal(h.contexts[0].sources.length, 0);
    gate.resolve();
    assert.equal((await playing).ok, true);
    assert.equal(h.contexts[0].sources[0].started, true);
    assert.equal(calls.length, 1);
  });
}

test("early SFX waits for a pending PA switch and the return to default", async () => {
  const calls = [];
  const pa = Promise.withResolvers();
  const restored = Promise.withResolvers();
  const h = loadMcAudio({ setSinkId(id) {
    calls.push(id);
    return id === "PA" ? pa.promise : restored.promise;
  } });
  h.setSelected({ output: "PA" });
  h.mc.unlock();
  await nextTurn();
  assert.deepEqual(calls, ["PA"]);
  h.setSelected({ output: "" });
  const playing = h.mc.playSfx("roof_open");
  await nextTurn();
  assert.equal(h.contexts[0].sources.length, 0);
  pa.resolve();
  await nextTurn();
  assert.deepEqual(calls, ["PA", ""]);
  assert.equal(h.contexts[0].sources.length, 0);
  restored.resolve();
  assert.equal((await playing).ok, true);
  assert.equal(h.contexts[0].sources[0].started, true);
  assert.deepEqual(calls, ["PA", ""]);
});

test("late SFX routing serializes changes and skips superseded outputs", async () => {
  const calls = [];
  const first = Promise.withResolvers();
  const last = Promise.withResolvers();
  const h = loadMcAudio({ setSinkId(id) {
    calls.push(id);
    return id === "first" ? first.promise : last.promise;
  } });
  h.mc.unlock();
  h.setSelected({ output: "first" });
  const playing = h.mc.playSfx("roof_open");
  await nextTurn();
  h.setSelected({ output: "second" });
  const routing = h.mc.route();
  h.setSelected({ output: "latest" });
  assert.deepEqual(calls, ["first"]);
  first.resolve();
  await nextTurn();
  assert.deepEqual(calls, ["first", "latest"]);
  assert.equal(h.contexts[0].sources.length, 0);
  last.resolve();
  await routing;
  assert.equal((await playing).ok, true);
  assert.equal(h.contexts[0].sources[0].started, true);
});

test("unsupported and rejected sinks preserve default SFX without a resume warning", async () => {
  const fail = () => { throw new Error("unavailable"); };
  for (const setSinkId of [null, fail, async () => fail()]) {
    const h = loadMcAudio({ initialState: "suspended", setSinkId });
    h.setSelected({ output: "PA" });
    h.mc.unlock();
    await nextTurn();
    assert.equal((await h.mc.playSfx("roof_open")).ok, true);
    await assert.rejects(h.mc.route(), /unavailable|只支援系統預設輸出/);
    h.contexts[0].setSinkId = async () => {};
    await h.mc.route();
    assert.equal(h.statuses.some(s => s.warning === "未能啟動音效裝置"), false);
  }
});

test("panicCut cancels SFX during a late sink change", async () => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const h = loadMcAudio({ setSinkId() { entered.resolve(); return gate.promise; } });
  h.mc.unlock();
  h.setSelected({ output: "PA" });
  const playing = h.mc.playSfx("roof_open");
  await entered.promise;
  h.mc.panicCut();
  gate.resolve();
  const result = await playing;
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(h.contexts[0].sources.length, 0);
  assert.equal(h.mc.quiet(), true);
});
