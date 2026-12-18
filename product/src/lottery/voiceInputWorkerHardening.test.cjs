const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = name => fs.readFileSync(path.join(__dirname, name + ".js"), "utf8");

function inputFixture({ fail, blockSize = 80, permission, throwing = false } = {}) {
  const calls = [];
  const timers = new Map();
  const requested = Promise.withResolvers();
  function record(step) {
    calls.push(step);
    if (step === fail || (throwing && !["track2", "connect", "source", "node", "link", "transfer"].includes(step))) {
      throw new Error(step);
    }
  }
  const tracks = [1, 2].map(i => ({ readyState: "live", stop: () => record("track" + i) }));
  const stream = { getTracks: () => tracks, getAudioTracks: () => tracks };
  const ctx = {
    sampleRate: 48000, close: () => calls.push("context close"),
    createMediaStreamSource() {
      record("source");
      return { connect: () => record("connect"), disconnect: () => record("mic disconnect") };
    }
  };
  let worker, node, primed;
  const env = {
    DOMException,
    // Failed opens expose no handle. Observe the first explicit promise in the module.
    Promise: class extends Promise {
      constructor(executor) { super(executor); primed ??= this; }
    },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    navigator: { mediaDevices: { getUserMedia() {
      calls.push("permission");
      requested.resolve();
      return permission || stream;
    } } },
    Worker: class {
      constructor() { worker = this; }
      postMessage({ type, sessionId }) {
        if (type === "open") {
          if (fail !== "waiting") this.onmessage({ data: { type: "ready", sessionId, blockSize, engine: "RVC" } });
        } else record(type === "stop" ? "worker stop" : type);
      }
      terminate() { record("terminate"); }
    },
    MessageChannel: class {
      port1 = { close: () => record("port1") };
      port2 = { close: () => record("port2") };
    },
    AudioWorkletNode: class {
      constructor() { record("node"); node = this; }
      port = {
        postMessage: m => record(m === "stop" ? "node stop" : "transfer"),
        close: () => calls.push("diagnostics close")
      };
      disconnect() { record("node disconnect"); }
    }
  };
  vm.runInNewContext(source("voiceInput").replace("export async", "async"), env);
  async function verify(expected) {
    assert.deepEqual([...timers.values()], [250]);
    for (const fn of timers.keys()) fn();
    assert.equal(worker.onmessage, null);
    assert.equal(worker.onerror, null);
    if (node) {
      assert.equal(node.onprocessorerror, null);
      assert.equal(node.port.onmessage, null);
    }
    if (calls.includes("node")) {
      assert.equal(tracks[0].onmute, null);
      assert.equal(tracks[0].onended, null);
    }
    assert.equal(await primed, false);
    const init = ["permission", "source", "node", "link", "transfer", "connect"];
    const cleanup = calls.filter(step => !init.includes(step));
    assert.deepEqual(cleanup.sort(), [...expected, "worker stop", "terminate"].sort());
  }
  return {
    calls, tracks, stream, requested: requested.promise, verify,
    get worker() { return worker; }, get node() { return node; },
    open: opts => env.openConvertedInput({ ctx, cue: { voiceId: "v" }, input: "default", ...opts })
  };
}

const stopped = ["track1", "track2"];
const disconnected = [...stopped, "mic disconnect", "node stop", "node disconnect"];

test("missing or closed audio context fails before worker or mic allocation", async () => {
  const h = inputFixture();
  for (const ctx of [null, { state: "closed", sampleRate: 32000 }]) {
    await assert.rejects(h.open({ ctx }), /音訊裝置已關閉，請重新啟用音訊/);
  }
  assert.equal(h.worker, undefined);
  assert.deepEqual(h.calls, []);
});

test("abort during permission stops every late track even if the first stop throws", async () => {
  const permission = Promise.withResolvers();
  const h = inputFixture({ permission: permission.promise, throwing: true });
  const controller = new AbortController();
  const opening = h.open({ signal: controller.signal });
  await h.requested;
  controller.abort();
  assert.deepEqual(h.calls, ["permission", "worker stop"]);
  permission.resolve(h.stream);
  await assert.rejects(opening, { name: "AbortError", message: "取消接手" });
  await h.verify(stopped);
});

test("abort rejects pending handshake even when worker stop throws", async () => {
  const h = inputFixture({ fail: "waiting", throwing: true });
  const controller = new AbortController();
  const opening = h.open({ signal: controller.signal });
  controller.abort();
  await assert.rejects(opening, { name: "AbortError", message: "取消接手" });
  await h.verify([]);
});

for (const [fail, expected] of [
  ["source", stopped],
  ["node", [...stopped, "mic disconnect"]],
  ["link", [...disconnected, "port1", "port2"]],
  ["transfer", [...disconnected, "port2"]],
  ["connect", disconnected]
]) {
  test("partial input failure releases only owned resources at " + fail, async () => {
    const h = inputFixture({ fail, throwing: fail === "link" });
    await assert.rejects(h.open(), { message: fail });
    await h.verify(expected);
  });
}

test("invalid block sizes release the mic and report the active engine", async () => {
  for (const blockSize of [79, 80.5, 3201, "80", null]) {
    const h = inputFixture({ blockSize });
    await assert.rejects(h.open(), /本機 RVC/);
    assert.ok(!h.calls.includes("source"));
    await h.verify(stopped);
  }
});

test("close is idempotent through throwing track, node and worker cleanup", async () => {
  const h = inputFixture({ throwing: true });
  const route = await h.open();
  route.close();
  route.close();
  assert.equal(await route.primed, false);
  await h.verify(disconnected);
});

for (const event of ["onended", "onmute", "onprocessorerror", "starved"]) {
  test(event + " cuts the active route once", async () => {
    const h = inputFixture();
    const errors = [];
    const route = await h.open({ onError: e => errors.push(e) });
    if (event === "starved") h.node.port.onmessage({ data: event });
    else if (event === "onprocessorerror") h.node.onprocessorerror();
    else h.tracks[0][event]();
    assert.equal(errors.length, 1);
    await h.verify(disconnected);
    route.close();
  });
}

const frameBytes = 4 + 80 * 4;
function workerFixture({ fail, link = true, throwing = false } = {}) {
  const sent = [], messages = [], calls = [];
  const timers = new Set();
  let socket, intervals = 0;
  function cleanup(step) {
    calls.push(step);
    if (throwing) throw new Error(step);
  }
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor(url, protocol) {
      if (fail === "constructor") throw new Error(fail);
      socket = this;
      this.protocol = protocol;
    }
    send(packet) {
      if (fail === (typeof packet === "string" ? "handshake" : "send")) throw new Error(fail);
      sent.push(packet);
    }
    close() { cleanup("socket"); }
  }
  const port = {
    postMessage(packet) {
      if (packet === "stop") cleanup("stop");
      else if (fail === "delivery") throw new Error(fail);
      else calls.push("delivered");
    },
    close() { cleanup("port"); }
  };
  const env = vm.createContext({
    WebSocket: Socket, ArrayBuffer, Uint8Array, Float32Array, DataView,
    performance: { now: () => 100 },
    setTimeout(fn) { timers.add(fn); return fn; },
    setInterval(fn) { intervals++; timers.add(fn); return fn; },
    clearInterval: fn => timers.delete(fn), clearTimeout: fn => timers.delete(fn),
    postMessage(m) {
      messages.push(m);
      if (throwing && m.type === "error") throw new Error("report");
    },
    self: { close: () => cleanup("self") }
  });
  vm.runInContext(source("voiceWorker"), env);
  const dispatch = data => env.onmessage({ data });
  dispatch({ type: "open", voiceId: "v", port: 19982, sessionId: 1, engine: "RVC", checkOnly: false });
  const staleOpen = socket?.onopen, staleReady = socket?.onmessage;
  if (socket && fail !== "waiting") socket.onopen();
  if (socket && fail !== "handshake" && fail !== "waiting") {
    assert.deepEqual(JSON.parse(sent.shift()), { voiceId: "v", checkOnly: false });
    socket.onmessage({ data: JSON.stringify({
      engine: "RVC", voiceId: "v", ready: true, blockSize: 80, sampleRate: 16000
    }) });
    assert.equal(messages.shift().type, "ready");
    if (link) dispatch({ type: "link", port });
  }
  function verify(error) {
    assert.ok(vm.runInContext("closed", env));
    dispatch({ type: "stop" });
    staleOpen?.();
    staleReady?.({ data: "{}" });
    assert.equal(timers.size, 0);
    assert.ok(vm.runInContext(`closed && !pending.size && playout === null &&
      deadline === undefined && watchdog === undefined && !socket && !link`, env));
    if (socket) {
      for (const key of ["onopen", "onmessage", "onclose", "onerror"]) assert.equal(socket[key], null);
    }
    const expected = [];
    if (intervals) {
      assert.equal(port.onmessage, null);
      expected.push("stop", "port");
    }
    if (socket) expected.push("socket");
    assert.deepEqual(calls, [...expected, "self"]);
    assert.deepEqual(messages.map(m => m.type), error ? ["error"] : []);
    if (error) assert.match(messages[0].detail, error);
  }
  return {
    sent, socket, port, verify, dispatch,
    get intervals() { return intervals; },
    send: (buffer = new ArrayBuffer(320)) => port.onmessage({ data: { sessionId: 1, buffer } }),
    receive: data => socket.onmessage({ data })
  };
}

test("wire PCM and dry detector share sanitized samples and preserve valid bits", () => {
  const h = workerFixture();
  const pcm = new Float32Array(80).fill(0.123456);
  pcm.set([NaN, Infinity, -Infinity, 1e30, -1e30, -0, -1, 1, 1e-40]);
  const expected = pcm.slice();
  expected.set([0, 0, 0, 1, -1]);
  h.send(pcm.buffer);
  const [packet] = h.sent;
  assert.ok(packet instanceof Uint8Array);
  assert.equal(new DataView(packet.buffer).getUint32(0, true), 1);
  const wire = new Float32Array(packet.buffer, 4);
  assert.deepEqual(new Uint8Array(wire.buffer, 4), new Uint8Array(expected.buffer));
  h.receive(packet.buffer);
  h.verify(/未經處理/);
});

test("malformed port messages and invalid buffers never reach the socket", () => {
  for (const data of [null, 3, ...[null, {}, { byteLength: 320 }, new Float32Array(80),
    new ArrayBuffer(319), new ArrayBuffer(324)].map(buffer => ({ sessionId: 1, buffer }))]) {
    const h = workerFixture();
    h.port.onmessage({ data });
    assert.equal(h.sent.length, 0);
    h.verify(/聲音區塊長度不符/);
  }
});

test("allows twelve pending blocks and rejects the thirteenth", () => {
  const h = workerFixture();
  for (let i = 0; i < 13; i++) h.send();
  assert.equal(h.sent.length, 12);
  h.verify(/即時變聲回傳中斷/);
});

test("socket buffering above twelve frames stops even with spare pending slots", () => {
  const h = workerFixture();
  h.socket.bufferedAmount = frameBytes * 12;
  h.send();
  h.socket.bufferedAmount++;
  h.send();
  assert.equal(h.sent.length, 1);
  h.verify(/即時變聲回傳中斷/);
});

test("closed socket and throwing send release all resources despite cleanup exceptions", () => {
  for (const fail of ["closed", "send"]) {
    const h = workerFixture({ fail, throwing: true });
    if (fail === "closed") h.socket.readyState = 3;
    h.send();
    assert.equal(h.sent.length, 0);
    h.verify(/即時變聲回傳中斷/);
  }
});

test("binary reply before link shuts down safely", () => {
  const h = workerFixture({ link: false });
  h.receive(new ArrayBuffer(frameBytes));
  h.verify(/變聲串流未就緒/);
});

test("invalid returned PCM and worklet delivery failures cut the stream", () => {
  for (const sample of [NaN, Infinity, -Infinity, 1.02, -1.02, 0.25]) {
    const h = workerFixture({ fail: "delivery" });
    h.send();
    const reply = h.sent[0].buffer;
    new Float32Array(reply, 4)[0] = sample;
    h.receive(reply);
    h.verify(sample === 0.25 ? /變聲串流已中斷/ : /變聲音量無效/);
  }
});

test("stray ports close before readiness, after linking and after shutdown", () => {
  const h = workerFixture();
  let count = 0;
  const stray = { type: "link", port: { close() { count++; throw new Error("close"); } } };
  h.dispatch(null);
  h.dispatch(stray);
  assert.equal(h.intervals, 1);
  h.send();
  h.dispatch({ type: "stop" });
  h.dispatch(stray);
  h.verify();
  const early = workerFixture({ fail: "waiting" });
  early.dispatch(stray);
  assert.equal(early.intervals, 0);
  early.dispatch({ type: "stop" });
  early.verify();
  assert.equal(count, 3);
});

test("socket construction and handshake errors identify the active engine", () => {
  for (const fail of ["constructor", "handshake"]) workerFixture({ fail }).verify(/本機 RVC/);
});
