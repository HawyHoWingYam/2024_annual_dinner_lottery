"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const script = new vm.Script(fs.readFileSync(path.join(__dirname, "../src/lottery/mcAudio.js"), "utf8")
  .replace(/^import \{ openConvertedInput \} from "\.\/voiceInput";\r?\n/, "")
  .replace("export function createMcAudio", "function createMcAudio") + "\ncreateMcAudio");
const turn = () => new Promise(resolve => setImmediate(resolve));
const cue = { cueId: "speech", audioUrl: "/api/avatar/audio/test.wav" };
const buffer = { length: 480, duration: 0.01 };

function harness({ linear = false } = {}) {
  const h = {
    contexts: [], signals: [], frames: [], reports: [], statuses: [], timers: new Map(),
    invalid: [], closedCalls: [], output: "", decode: () => ({ ...buffer }),
    fetch: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }),
    report: async () => true
  };
  class Param {
    constructor() {
      this.calls = [];
      this.level = 1;
      if (linear) this.setTargetAtTime = undefined;
    }
    record(method, value, ...times) {
      const call = { method, value, times };
      this.calls.push(call);
      if (![value, ...times].every(x => Number.isFinite(x) && x >= 0) || value > 1) {
        h.invalid.push(call);
        throw new RangeError("invalid automation");
      }
      if (h.fault && method !== "value") throw new Error("automation unavailable");
      if (method !== "cancel") this.level = value;
    }
    get value() { return this.level; }
    set value(v) { this.record("value", v); }
    cancelScheduledValues(t) { this.record("cancel", 0, t); }
    setValueAtTime(v, t) { this.record("set", v, t); }
    setTargetAtTime(v, t, ramp) { this.record("target", v, t, ramp); }
    linearRampToValueAtTime(v, t) { this.record("linear", v, t); }
  }
  class Node {
    connect(dest) {
      this.output = dest;
      this.atConnect = this.gain?.value;
      return dest;
    }
    disconnect() { this.disconnected = true; }
    getFloatTimeDomainData(samples) { samples.fill(h.sample ?? 0); }
    start(t) {
      if (!Number.isFinite(t) || t < 0) h.invalid.push(t);
      if (h.throwStart) throw new Error("start failed");
      this.started = true;
    }
    stop() { this.stopped = true; }
  }
  class Context {
    constructor() {
      h.contexts.push(this);
      h.ctx = this;
      this.state = "running";
      this.currentTime = 1;
      this.gains = [];
      this.analysers = [];
      this.sources = [];
      this.destination = new Node();
      this.decodes = 0;
      this.sinks = [];
      this.audioWorklet = { addModule: async () => this.check("worklet") };
    }
    check(method) {
      if (this.state === "closed") h.closedCalls.push(method);
    }
    change(state) {
      this.state = state;
      this.onstatechange?.();
    }
    async resume() {
      this.check("resume");
      this.atResume = this.gains.map(n => n.gain.value);
      if (h.resume) return h.resume();
      this.change("running");
    }
    async suspend() { this.check("suspend"); this.change("suspended"); }
    async setSinkId(id) { this.check("sink"); this.sinks.push(id); }
    createDynamicsCompressor() {
      return this.limiter = Object.assign(new Node(), {
        threshold: {}, knee: {}, ratio: {}, attack: {}, release: {}
      });
    }
    createGain() {
      const node = Object.assign(new Node(), { gain: new Param() });
      this.gains.push(node);
      return node;
    }
    createAnalyser() {
      const node = new Node();
      this.analysers.push(node);
      return node;
    }
    createBufferSource() {
      this.check("source");
      const node = new Node();
      this.sources.push(node);
      return node;
    }
    decodeAudioData() {
      this.check("decode");
      this.decodes++;
      return h.decode();
    }
  }
  let id = 0;
  const create = script.runInNewContext({
    require: () => ({ decodedMotion: () => undefined }),
    openConvertedInput: async () => ({
      converted: h.live = new Node(), primed: true, close() { throw new Error("close failed"); }
    }),
    AudioContext: Context, URL, location: new URL("https://stage.test/"),
    AbortController: class extends AbortController {
      constructor() { super(); h.signals.push(this.signal); }
    },
    fetch: (...args) => h.fetch(...args),
    requestAnimationFrame(fn) { h.tick = fn; return 1; }, cancelAnimationFrame() {},
    setTimeout(fn) { h.timers.set(++id, fn); return id; },
    clearTimeout(key) { h.timers.delete(key); }
  });
  h.mc = create({
    selected: () => ({ output: h.output }), isOutput: () => true,
    report(c, event) { h.reports.push(event); return h.report(event); },
    status(s) { h.statuses.push({ ...s }); },
    frame(...args) { h.frames.push(args); }
  });
  return h;
}

function clean(h) {
  assert.equal(h.mc.active(), null);
  assert.equal(h.mc.sfxState().activeCount, 0);
  assert.equal(h.mc.sfxState().pendingCount, 0);
  assert.equal(h.mc.quiet(), true);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.closedCalls, []);
  assert.deepEqual(h.invalid, []);
  for (const signal of h.signals) assert.equal(getEventListeners(signal, "abort").length, 0);
  for (const c of h.contexts) {
    assert.equal(c.gains.length, 3);
    assert.equal(c.analysers.length, 2);
    for (const source of c.sources) {
      assert.equal(source.disconnected, true);
      assert.equal(source.onended, null);
      assert.equal(source.buffer, null);
      assert.equal(source.stopped, true);
    }
  }
}

for (const state of ["fresh", "suspended", "interrupted"]) {
  test(`panic keeps every output write zero during ${state} unlock`, async () => {
    const h = harness();
    const { mc } = h;
    if (state !== "fresh") {
      mc.unlock();
      h.ctx.change(state);
      h.ctx.gains[2].gain.calls.length = 0;
    }
    mc.panicCut();
    const result = mc.unlock();
    const output = h.ctx.gains[2];
    if (state === "fresh") assert.equal(output.atConnect, 0);
    else assert.deepEqual(h.ctx.atResume, [0, 0, 0]);
    const beforeThen = output.gain.calls.length;
    await turn();
    if (state !== "fresh") assert.ok(output.gain.calls.length > beforeThen);
    assert.equal(result.ready, true);
    assert.equal(result.panicked, true);
    assert.equal(h.statuses.at(-1).audioReady, true);
    assert.ok(output.gain.calls.some(c => c.method === "set"));
    assert.ok(output.gain.calls.every(c => c.value === 0));
    clean(h);
  });
}

test("panic pins output independently before resume, at state change and after resolution", async () => {
  const h = harness();
  h.mc.unlock();
  const gate = Promise.withResolvers();
  const output = h.ctx.gains[2].gain;
  h.ctx.change("suspended");
  h.mc.panicCut();
  output.calls.length = 0;
  h.resume = () => {
    h.resumeWrites = output.calls.length;
    return gate.promise;
  };
  assert.equal(h.mc.unlock().ready, false);
  assert.ok(h.resumeWrites > 0);
  const beforeState = output.calls.length;
  h.ctx.change("running");
  assert.ok(output.calls.length > beforeState);
  const beforeResolution = output.calls.length;
  gate.resolve();
  await turn();
  assert.ok(output.calls.length > beforeResolution);
  assert.equal(h.statuses.at(-1).audioReady, true);
  assert.equal(h.mc.unlock().ready, true);
  assert.ok(output.calls.every(c => c.value === 0));
  clean(h);
});

test("interrupt and suspend fail speech, mute effects and recover on resume", async () => {
  const h = harness();
  h.mc.unlock();
  await h.mc.playSfx("bell");
  for (const state of ["interrupted", "suspended"]) {
    await h.mc.play(cue);
    h.ctx.change(state);
    assert.equal(h.reports.at(-1), "failed");
    assert.equal(h.statuses.at(-1).audioReady, false);
    assert.equal(h.mc.active(), null);
    assert.equal(h.ctx.gains[1].gain.value, 0);
    h.mc.unlock();
    await turn();
    assert.equal(h.statuses.at(-1).audioReady, true);
    assert.ok(h.ctx.gains[1].gain.value > 0);
  }
  h.mc.stopSfx();
  clean(h);
});

test("closed graph drops sources, cache and sink, ignores stale callbacks and preserves panic", async () => {
  const h = harness();
  const { mc } = h;
  h.output = "desk";
  mc.unlock();
  const old = h.ctx;
  const stale = old.onstatechange;
  await mc.play(cue);
  await mc.playSfx("bell");
  const delayed = mc.playSfx("later", { delayMs: 20 });
  old.change("closed");
  await delayed;
  assert.equal(h.reports.at(-1), "failed");
  assert.equal(old.onstatechange, null);
  assert.ok([...old.gains, ...old.analysers, old.limiter].every(n => n.disconnected));
  clean(h);
  mc.unlock();
  await mc.playSfx("bell");
  assert.equal(h.ctx.decodes, 1);
  assert.deepEqual(h.ctx.sinks, ["desk"]);
  stale();
  assert.equal(mc.sfxState().activeCount, 1);
  mc.panicCut();
  h.ctx.state = "closed";
  mc.unlock();
  assert.equal(h.contexts.length, 3);
  assert.equal(h.ctx.gains[2].atConnect, 0);
  clean(h);
});

test("closure before queued routing or resume completion cannot affect a new graph", async () => {
  const h = harness();
  const { mc } = h;
  mc.unlock();
  h.output = "monitor";
  const route = mc.route();
  h.ctx.state = "closed";
  await assert.rejects(route);
  await mc.play(cue);
  await mc.live(cue);
  await mc.playSfx("bell");
  mc.hide();
  mc.unlock();
  const gate = Promise.withResolvers();
  h.resume = () => gate.promise;
  h.ctx.change("interrupted");
  assert.equal(mc.unlock().ready, false);
  h.ctx.change("closed");
  mc.unlock();
  await turn();
  const count = h.ctx.gains[2].gain.calls.length;
  gate.resolve();
  await turn();
  assert.equal(h.ctx.gains[2].gain.calls.length, count);
  clean(h);
});

test("rejected and empty decodes leave the cache retryable and bounded", async () => {
  const h = harness();
  const { mc } = h;
  mc.unlock();
  h.decode = async () => { throw new Error("bad bytes"); };
  await mc.play(cue);
  assert.equal((await mc.playSfx("bell")).ok, false);
  clean(h);
  h.decode = () => ({ length: 0 });
  assert.equal((await mc.playSfx("bell")).ok, false);
  h.decode = () => buffer;
  for (const name of ["bell", "bell", ...Array.from({ length: 32 }, (_, i) => "fx" + i), "bell"]) {
    assert.equal((await mc.playSfx(name)).ok, true);
    h.ctx.sources.at(-1).onended();
  }
  assert.equal(h.ctx.decodes, 3 + 34);
  clean(h);
});

test("panic settles hanging decodes before late rejection and removes all listeners", async () => {
  const h = harness();
  const { mc } = h;
  mc.unlock();
  const gate = Promise.withResolvers();
  h.decode = () => gate.promise;
  const jobs = [mc.play(cue), mc.playSfx("bell")];
  await turn();
  assert.equal(h.ctx.decodes, 2);
  mc.panicCut();
  await Promise.all(jobs);
  assert.equal(h.ctx.sources.length, 0);
  clean(h);
  gate.reject(new Error("late rejection"));
  await turn();
  clean(h);
});

test("panic while reading bytes skips both decoders", async () => {
  const h = harness();
  h.mc.unlock();
  const gate = Promise.withResolvers();
  h.fetch = async () => ({ ok: true, arrayBuffer: () => gate.promise });
  const jobs = [h.mc.play(cue), h.mc.playSfx("bell")];
  await turn();
  h.mc.panicCut();
  gate.resolve(new ArrayBuffer(1));
  await Promise.all(jobs);
  assert.equal(h.ctx.decodes, 0);
  clean(h);
});

test("failed starts release both source types and zero their gains", async () => {
  const h = harness();
  h.mc.unlock();
  h.throwStart = true;
  await h.mc.play(cue);
  assert.equal(h.reports.at(-1), "failed");
  clean(h);
  assert.equal((await h.mc.playSfx("bell")).ok, false);
  assert.equal(h.ctx.sources.length, 2);
  clean(h);
});

test("ended releases speech before a rejected start acknowledgement", async () => {
  const h = harness();
  h.mc.unlock();
  const gate = Promise.withResolvers();
  h.report = event => event === "started" ? gate.promise : true;
  await h.mc.play(cue);
  const source = h.ctx.sources[0];
  const ending = source.onended();
  assert.equal(source.buffer, null);
  assert.equal(h.mc.active().source, null);
  gate.reject(new Error("offline"));
  await ending;
  assert.deepEqual(h.reports, ["started", "failed"]);
  clean(h);
});

for (const linear of [false, true]) {
  test(`finite gain, latency, clock and RMS with ${linear ? "linear" : "target"} automation`, async () => {
    const h = harness({ linear });
    const { mc } = h;
    mc.unlock();
    for (const bad of [NaN, -5, Infinity, -Infinity]) {
      h.ctx.currentTime = h.ctx.baseLatency = h.ctx.outputLatency = bad;
      h.sample = bad;
      h.decode = () => ({ length: 1, duration: bad });
      await mc.route();
      assert.equal(h.statuses.at(-1).audioLatencyMs, 0);
      mc.setSfxVolume(0.7);
      assert.equal((await mc.playSfx("bell")).durationMs, 0);
      await mc.play(cue);
      assert.equal(mc.active().start, 0);
      h.tick();
      const [, event, elapsed, duration, level] = h.frames.at(-1);
      assert.equal(event, "playing");
      assert.equal(elapsed, 0);
      assert.equal(duration, 0);
      assert.ok(Number.isFinite(level) && level >= 0 && level <= 1);
      for (const v of [NaN, Infinity, -1]) mc.setSfxVolume(v);
      mc.panicCut();
      clean(h);
      mc.clearPanic();
    }
    assert.ok(h.ctx.gains[1].gain.calls.some(c => c.method === (linear ? "linear" : "target")));
  });
}

test("throwing automation and live close still allow emergency teardown", async () => {
  const h = harness();
  h.mc.unlock();
  h.fault = true;
  h.ctx.currentTime = NaN;
  await h.mc.playSfx("bell");
  await h.mc.live(cue);
  const item = h.mc.active();
  assert.equal(item.start, 0);
  assert.equal(item.liveNode, h.live);
  h.mc.panicCut();
  assert.equal(h.live.disconnected, true);
  assert.equal(item.liveNode, null);
  assert.equal(item.release, null);
  clean(h);
});

test("500 overlapping cue cycles release every source, timer and abort listener", async () => {
  const h = harness();
  const { mc } = h;
  mc.unlock();
  const { fetch, decode } = h;
  for (let i = 0; i < 500; i++) {
    assert.equal((await mc.playSfx("bell")).ok, true);
    const first = h.ctx.sources.at(-1);
    const delayed = mc.playSfx("bell", { delayMs: 50 });
    h.timers.values().next().value();
    assert.equal((await delayed).ok, true);
    const second = h.ctx.sources.at(-1);
    assert.equal(mc.sfxState().activeCount, 2);
    const gate = Promise.withResolvers();
    if (i % 4 === 1) h.fetch = () => gate.promise;
    if (i % 4 === 2) h.decode = () => gate.promise;
    const speech = mc.play(cue);
    await turn();
    h.fetch = fetch;
    h.decode = decode;
    if (i % 4 !== 0) {
      await mc.play({ ...cue, cueId: "replacement" });
      gate.resolve(i % 4 === 1 ? await fetch() : buffer);
    }
    await speech;
    assert.ok(mc.active().source.started);
    if (i % 3) {
      await mc.active().source.onended();
      first.onended();
      second.onended();
    } else {
      mc.panicCut();
      mc.clearPanic();
    }
    assert.equal(mc.quiet(), true);
  }
  assert.equal(h.ctx.sources.length, 1625);
  assert.equal(h.contexts.length, 1);
  assert.equal(h.ctx.state, "running");
  clean(h);
});
