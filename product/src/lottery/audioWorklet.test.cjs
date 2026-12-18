"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const { levels20ms, decodedMotion } = require("./cueBeats.cjs");
const { createRoundClient } = require("./roundClient.cjs");
const source = file => fs.readFileSync(require.resolve("./" + file), "utf8");

function audio(rate, blockSize, linked = true) {
  let Processor;
  const clock = {
    sampleRate: rate, currentFrame: 0, ArrayBuffer, Float32Array,
    AudioWorkletProcessor: class { port = { postMessage() {} }; },
    registerProcessor(name, type) { Processor = type; }
  };
  vm.runInNewContext(source("voiceWorklet.js"), clock);
  const w = blockSize === undefined ? new Processor() :
    new Processor({ processorOptions: { blockSize, trimDb: 6 } });
  const sent = [], transfer = w.txTransfer;
  const port = {
    close() {},
    postMessage(message, list) {
      assert.equal(list, transfer);
      assert.equal(list[0], message.buffer);
      sent.push(structuredClone(message, { transfer: list }));
    }
  };
  if (linked) w.port.onmessage({ data: { port } });
  function render(n, input, expected = true) {
    const out = new Float32Array(n).fill(NaN);
    assert.equal(w.process([[input]], [[out]]), expected);
    clock.currentFrame += n;
    assert.ok(out.every(x => Number.isFinite(x) && Math.abs(x) <= 4));
    assert.equal(transfer[0], null);
    return out;
  }
  function reply(value) {
    const wet = value instanceof Float32Array ? value : new Float32Array(blockSize).fill(value);
    port.onmessage({ data: wet.buffer });
  }
  return { w, sent, render, reply };
}

const silent = x => x === 0;
for (const rate of [48000, 44100]) {
  test(rate + " Hz sanitizes both paths and recovers through a long gap", () => {
    const { w, render, reply, sent } = audio(rate, 416);
    const spikes = [NaN, Infinity, -Infinity, 1e30, -1e30];
    const mic = new Float32Array(128).fill(.25);
    mic.set(spikes, 123);
    render(128, mic);
    const tail = Array.from(spikes, (_, i) => w.inHist[(w.inHead + w.inTaps - 4 + i) % w.inTaps]);
    assert.deepEqual(tail, [0, 0, 0, 1, -1]);
    render(1300, new Float32Array(1300).fill(.25));
    const dry = new Float32Array(sent[0].buffer);
    assert.ok(dry.every(Number.isFinite));
    assert.ok(Math.abs(dry.at(-1) - .25) < 1e-5);
    const wet = new Float32Array(416).fill(.5);
    wet.set(spikes);
    reply(wet);
    assert.deepEqual(wet.slice(0, 5), Float32Array.of(0, 0, 0, 1.01, -1.01));
    render(w.prebuffer);
    // Only whole device frames fit before the next wet sample is needed.
    const out = render(Math.floor(416 * rate / 16000));
    assert.ok(Math.abs(out.at(-1) - .5 * w.gain) < 1e-5);
    const normal = x => x === 0 || Math.abs(x) >= 1e-24;
    for (let i = 0; i < 650; i++) {
      render(1);
      assert.ok(normal(w.last) && w.outHist.every(normal));
    }
    assert.equal(w.last, 0);
    assert.ok(w.outHist.every(silent));
    reply(-.25);
    assert.ok(Math.abs(render(256).at(-1) + .25 * w.gain) < 1e-5);
    w.gain = 100;
    assert.equal(render(128).at(-1), -4);
    w.gain = Infinity;
    assert.ok(render(1500).every(silent));
  });

  test(rate + " Hz partial overrun and silence drain retain exact rational phase", () => {
    const { w, render, reply } = audio(rate, 416);
    w.prebuffer = 0;
    reply(.5);
    const gap = 1801;
    render(Math.floor(416 * rate / 16000) + gap);
    assert.equal(w.excessSub, gap * w.outDown);
    reply(.5);
    render(107);
    const remaining = 416 - w.outPos;
    assert.ok(remaining > 0 && remaining < 416);
    for (let i = 0; i < 6; i++) reply(0);
    assert.equal(w.queueDrops, 1);
    const debt = gap * w.outDown - remaining * w.outUp;
    assert.equal(w.excessSub, debt);
    render(3000);
    assert.equal(w.excessSub, debt % w.outUp);
    const phase = w.outPhase, position = w.outPos, queued = w.queue.length;
    // 5 blocks are exactly 130 ms at either rate.
    for (let cycle = 0; cycle < 32; cycle++) {
      for (let i = 0; i < 5; i++) {
        render(Math.floor((i + 1) * rate * .026) - Math.floor(i * rate * .026));
        reply(0);
      }
      assert.equal(w.excessSub, debt % w.outUp);
      assert.equal(w.outPhase, phase);
      assert.equal(w.outPos, position);
      assert.equal(w.queue.length, queued);
    }
    assert.equal(w.queueDrops, 1);
    assert.equal(w.underruns, 2);
  });
}

test("invalid, unlinked, starved and stopped processors clear reused output", () => {
  for (const size of [undefined, 0, -1, NaN, 1.5, 4000]) {
    const { w, render } = audio(48000, size);
    assert.equal(w.blockSize, 1);
    assert.ok(render(128, null, false).every(silent));
  }
  const idle = audio(48000, 416, false);
  assert.ok(idle.render(128).every(silent));
  idle.w.stop();
  assert.ok(idle.render(128, null, false).every(silent));
  assert.ok(audio(48000, 416).render(28801, null, false).every(silent));
});

test("non-sending quanta reuse storage and unmatched sends retain at most 64 timestamps", () => {
  const { w, sent, render } = audio(48000, 64);
  const input = new Float32Array(128);
  const block = w.block;
  render(128, input);
  assert.equal(w.block, block);
  assert.equal(sent.length, 0);
  for (let i = 0; i < 140; i++) render(128, input);
  assert.equal(w.inFlight.length, 64);
  assert.deepEqual(Array.from(w.inFlight), sent.slice(-64).map(m => m.sentFrame));
});

test("30 minutes of frames reuse one bounded percentile array and stop cleanly", () => {
  // Instrument only the meter's isolated realm, without changing the production API.
  const realm = { module: {}, arrays: new Set(), sizes: [] };
  vm.runInNewContext(`
    const sort = Array.prototype.sort;
    Array.prototype.sort = function(compare) {
      arrays.add(this);
      sizes.push(this.length);
      return sort.call(this, compare);
    };
    ${source("frameMeter.cjs")}
  `, realm);
  let tick, listener, scheduled = 0, cancelled;
  const doc = {
    addEventListener(type, fn) { listener = fn; },
    removeEventListener(type, fn) {
      assert.equal(type, "visibilitychange");
      assert.equal(listener, fn);
      listener = null;
    }
  };
  const stats = {};
  const stop = realm.module.exports.frameMeter(stats, null, doc,
    fn => { tick = fn; return ++scheduled; }, id => { cancelled = id; });
  tick(0);
  for (let window = 0; window < 1200; window++) {
    for (let i = 1; i <= 90; i++) tick(window * 1500 + Math.round(i * 1000 / 60));
    assert.deepEqual(stats, { stageFps: 60, stageP95: 17, stageP99: 17, stageMax: 17, stageStalls: 0 });
  }
  assert.equal(realm.sizes.length, 1200);
  listener();
  for (let i = 0; i <= 4000; i++) tick(i / 4);
  tick(1500);
  assert.equal(realm.arrays.size, 1);
  assert.equal(Math.max(...realm.sizes), 2048);
  assert.equal(stats.stageFps, 4001 * 1000 / 1500);
  assert.equal(stats.stageMax, 500);
  assert.equal(stats.stageStalls, 1);
  stop();
  assert.equal(listener, null);
  assert.equal(cancelled, scheduled);
  tick(4500);
  assert.equal(cancelled, scheduled);
  assert.equal(stats.stageMax, 500);
});

function buffer(samples) {
  return { length: 19200, sampleRate: 8000, numberOfChannels: 1, getChannelData: () => samples };
}

test("cue analysis rejects invalid channel lengths and non-finite audio", () => {
  for (const bad of [null, [], new Float32Array(15999), { length: 80001, get 0() { assert.fail(); } }]) {
    assert.equal(levels20ms(buffer(bad)), undefined);
  }
  for (const bad of [NaN, Infinity, -Infinity]) {
    const samples = new Float32Array(19200);
    samples[19199] = bad;
    assert.equal(levels20ms(buffer(samples)), undefined);
  }
});

test("automatic calls keep measured motion without malformed vowel text", () => {
  const samples = new Float32Array(19200).fill(.2, 80 * 8, 660 * 8).fill(.2, 940 * 8, 2060 * 8);
  for (const text of [undefined, 42, null]) {
    const segments = [{ lang: "yue", text, startMs: 0, endMs: 2400 }];
    const motion = decodedMotion({ phrase: "auto_single", motionPreset: "congrats_bow", text, segments }, buffer(samples));
    assert.equal(motion.marks.answer, 940);
    assert.equal(motion.segments, undefined);
  }
});

const ready = { serverEpoch: 10, version: 5, showSeq: 1, nextRoundId: "r1", selectedPrizeId: "p" };
const success = data => ({ ok: true, status: 200, json: async () => ({ ok: true, ...data }) });
const broken = status => ({ ok: status === 200, status, async json() { throw new SyntaxError(); } });

function storageMock() {
  const map = new Map();
  return { getItem: key => map.get(key), setItem: (key, v) => map.set(key, v),
    removeItem: key => map.delete(key), get size() { return map.size; } };
}

test("only ambiguous non-JSON draws survive reload, and epoch rollback clears them", async () => {
  for (const status of [400, 409, 502, 200]) {
    const storage = storageMock();
    const options = { storage, fetchImpl: async () => broken(status), makeRequestId: () => "id" };
    const client = createRoundClient(options);
    const uncertain = status === 502 || status === 200;
    assert.equal((await client.draw(ready)).uncertain, uncertain);
    assert.equal(Boolean(client.pendingRequest), uncertain);
    const reload = createRoundClient(options);
    await reload.sync(ready);
    assert.deepEqual(reload.pendingRequest, client.pendingRequest);
    await reload.sync({ ...ready, serverEpoch: 20, version: 0 });
    assert.equal(reload.pendingRequest, null);
    assert.equal(storage.size, 0);
  }
});

test("a retry click that first observes rollback cannot submit the old draw or start a new one", async () => {
  let requests = 0;
  const client = createRoundClient({ makeRequestId: () => "id", fetchImpl: async () => {
    requests++;
    return broken(502);
  } });
  await client.draw(ready);
  const result = await client.draw({ ...ready, serverEpoch: 20, version: 0 });
  assert.equal(result.ok, false);
  assert.equal(client.pendingRequest, null);
  assert.equal(requests, 1);
});

test("locked Stage draws are blocked while Admin can draw without browser crypto", async () => {
  const realm = { module: {}, require, AbortController, setTimeout, clearTimeout, crypto: undefined };
  vm.runInNewContext(source("roundClient.cjs"), realm);
  const ids = [];
  const options = { isPrimary: () => true, fetchImpl: async (_, init) => {
    ids.push(JSON.parse(init.body).requestId);
    return success();
  }};
  const locked = { ...ready, drawKeyLocked: true };
  const stage = createRoundClient({ ...options, stageId: "s" });
  assert.equal((await stage.draw(locked)).ok, false);
  assert.equal(ids.length, 0);
  const admin = realm.module.exports.createRoundClient(options);
  for (let i = 1; i <= 2; i++) {
    assert.equal((await admin.draw(locked)).ok, true);
    assert.ok(ids.at(-1).endsWith("-" + i));
  }
});

function stageHarness(onState) {
  let view = ready, seq = 0;
  const statuses = [], storage = storageMock();
  const client = createRoundClient({
    stageId: "s", isPrimary: () => true, storage, makeRequestId: () => "id" + ++seq,
    onOpen() {}, onState, onError: assert.fail,
    async fetchImpl(url, init) {
      if (url === "/api/draw") {
        const { roundId } = JSON.parse(init.body);
        view = { ...view, version: view.version + 1, nextRoundId: "r" + (seq + 1),
          round: { roundId, attempt: 1, status: "pending" } };
      } else if (url.endsWith("/ack")) {
        const { status } = JSON.parse(init.body);
        statuses.push(status);
        view = { ...view, version: view.version + 1, round: { ...view.round, status } };
      } else {
        return success({ round: view.round, prize: {}, winners: [{}] });
      }
      return success({ state: view, round: view.round });
    }
  });
  return { client, statuses, storage, get view() { return view; } };
}

for (const deferred of [false, true]) {
  test("completion from revealed onState needs no poll, deferred=" + deferred, async () => {
    let completion;
    const h = stageHarness(view => {
      if (view.round.status !== "revealed") return;
      const finish = () => { completion = h.client.activeTicket.completed(); };
      if (deferred) queueMicrotask(finish);
      else finish();
    });
    await h.client.draw(ready);
    await h.client.sync(h.view);
    await h.client.activeTicket.visible();
    assert.equal(await completion, true);
    assert.deepEqual(h.statuses, ["started", "revealed", "completed"]);
    assert.equal(h.client.activeTicket, null);
  });
}

test("30 simulated minutes at 1.5 seconds per poll leave no draw or ticket behind", async () => {
  const h = stageHarness();
  const { client } = h;
  for (let poll = 0; poll < 1200; poll++) {
    if (poll % 10 === 0) assert.equal((await client.draw(h.view)).ok, true);
    await client.sync(h.view);
    if (poll % 10 === 0) {
      const ticket = client.activeTicket;
      await ticket.visible();
      await ticket.completed();
      assert.deepEqual(h.statuses.splice(0), ["started", "revealed", "completed"]);
    }
    assert.equal(client.activeTicket, null);
    assert.equal(client.pendingRequest, null);
    assert.equal(client.busy, false);
    assert.equal(h.storage.size, 0);
  }
});
