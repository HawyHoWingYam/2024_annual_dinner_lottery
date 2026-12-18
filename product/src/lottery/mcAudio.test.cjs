"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadMcAudio({ fail48k = false, liveOpen, audioUnlocked, initialState = "running", setSinkId = async () => {} } = {}) {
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
      this.audioWorklet = { async addModule() {} };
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

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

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

test("live forwards selected, cue or last confirmed engine without assuming LLVC", async () => {
  const engines = [];
  const h = loadMcAudio({ liveOpen: async opts => {
    engines.push(opts.engine);
    return { engine: "MeanVC2 · CUDA", close() {} };
  } });
  h.mc.unlock();
  const cue = { voiceId: "female_lively" };
  await h.mc.live(cue, true);
  await h.mc.live(cue, true);
  await h.mc.live({ ...cue, engine: "RVC" }, true);
  h.setSelected({ engine: "llvc" });
  await h.mc.live({ ...cue, engine: "RVC" }, true);
  assert.deepEqual(engines, ["", "MeanVC2 · CUDA", "RVC", "llvc"]);
});

const engineCases = [
  [" meanvc2 ", "MeanVC2"], [" RVC · CUDA ", "RVC"],
  ["MeanVC2 · CUDA · 限後台無返聽 (~230 ms)", "MeanVC2"], ["meanvc2-cuda", "MeanVC2"],
  ["RVC · CUDA", "RVC"], ["rvc-cuda", "RVC"], ["LLVC · CPU", "LLVC"], ["llvc", "LLVC"],
  ["MeanVC20", ""], ["", ""]
];

function openWorker(engine) {
  let socket, timeout;
  const messages = [];
  const context = {
    WebSocket: class {
      constructor(url, protocol) { this.protocol = protocol; socket = this; }
      close() {}
    },
    setTimeout(fn) { timeout = fn; }, clearTimeout() {}, clearInterval() {},
    postMessage(m) { messages.push(m); }, self: { close() {} }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "voiceWorker.js"), "utf8"), context);
  context.onmessage({ data: { type: "open", port: 19982, voiceId: "v", sessionId: 1, engine } });
  return { socket, timeout, messages };
}

test("worker names the requested engine on disconnect and timeout, then trusts the handshake", () => {
  for (const [raw, name] of engineCases) {
    for (const event of ["timeout", "disconnect"]) {
      const { socket, timeout, messages } = openWorker(raw);
      if (event === "timeout") timeout();
      else socket.onclose();
      assert.equal(messages[0].detail, name
        ? "變聲器未連接，請啟動本機 " + name + " 並測試咪高峰"
        : "變聲器未連接，請啟動本機變聲服務（MeanVC2/RVC/LLVC）並測試咪高峰");
    }
  }
  const { socket, messages } = openWorker("LLVC");
  socket.onmessage({ data: JSON.stringify({
    ready: true, voiceId: "v", engine: "MeanVC2", sampleRate: 16000, blockSize: 416
  }) });
  assert.equal(messages[0].type, "ready");
  socket.onclose();
  assert.match(messages[1].detail, /本機 MeanVC2 /);
});

function loadVoiceInput() {
  let worker, timeout;
  const context = {
    DOMException,
    navigator: { mediaDevices: { getUserMedia() { throw new Error("unexpected mic access"); } } },
    Worker: class {
      constructor() { worker = this; }
      postMessage(m) { if (m.type === "open") this.request = m; }
    },
    setTimeout(fn) { timeout = fn; }, clearTimeout() {}
  };
  const src = fs.readFileSync(path.join(__dirname, "voiceInput.js"), "utf8").replace("export async", "async");
  vm.runInNewContext(src, context);
  return {
    open: opts => context.openConvertedInput({
      ctx: { sampleRate: 48000 }, input: "default", cue: { voiceId: "v" },
      signal: new AbortController().signal, ...opts
    }),
    worker: () => worker, timeout: () => timeout()
  };
}

test("voice input normalizes engine hints for invalid ports, disconnects, timeouts and aborts", async () => {
  for (const [engine, name] of engineCases) {
    const h = loadVoiceInput();
    const message = name
      ? "變聲器未連接，請先啟動本機 " + name + " 同測試咪高峰"
      : "變聲器未連接，請先啟動本機變聲服務（MeanVC2/RVC/LLVC）同測試咪高峰";
    await assert.rejects(h.open({ port: 42, engine }), { message });
    const pending = h.open({ cue: { voiceId: "v", engine } });
    assert.equal(h.worker().request.engine, name || undefined);
    h.worker().onerror();
    await assert.rejects(pending, { message });
    const timed = h.open({ engine });
    h.timeout();
    await assert.rejects(timed, { message });
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(h.open({ engine, signal: preAborted.signal }), { message });
    const controller = new AbortController();
    const aborted = h.open({ engine, signal: controller.signal });
    controller.abort();
    await assert.rejects(aborted, { name: "AbortError", message: "取消接手" });
  }
});

test("unsupported mic rates identify the Windows and VB-Audio format fix", async () => {
  const h = loadVoiceInput();
  for (const sampleRate of [32000, 16000, 96000]) {
    await assert.rejects(h.open({ ctx: { sampleRate } }), error => {
      assert.match(error.message, /48 kHz 或 44\.1 kHz/);
      assert.ok(error.message.includes("目前 " + sampleRate + " Hz"));
      assert.match(error.message, /Windows 聲音設定.*VB-Audio Virtual Cable.*48000 Hz/);
      return true;
    });
  }
});
