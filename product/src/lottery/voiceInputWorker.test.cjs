const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = file => fs.readFileSync(path.join(__dirname, file), "utf8");
const input = source("voiceInput.js");
const worker = source("voiceWorker.js");

function openMic(getUserMedia, { signal, dom = true } = {}) {
  const events = [];
  const timers = new Map();
  const env = {
    DOMException: dom ? DOMException : undefined,
    navigator: { mediaDevices: { getUserMedia } },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    Worker: class {
      postMessage({ type, sessionId }) {
        events.push(type);
        if (type === "open") this.onmessage({ data: { type: "ready", sessionId } });
      }
      terminate() { events.push("terminate"); }
    }
  };
  vm.runInNewContext(input.replace("export async function", "async function"), env);
  const opening = env.openConvertedInput({
    ctx: { sampleRate: 48000 }, cue: { voiceId: "test" }, input: "default", signal
  });
  return {
    opening,
    checkCleanup() {
      assert.deepEqual([...timers.values()], [250]);
      for (const fn of timers.keys()) fn();
      assert.deepEqual(events, ["open", "stop", "terminate"]);
    }
  };
}

const fallback = "未能開啟咪高峰，請核對裝置及權限";
for (const [name, raw, message] of [
  ["NotAllowedError", "Permission denied", "未授權使用咪高峰，請在主投影核對權限"],
  ["SecurityError", "Permission denied", "未授權使用咪高峰，請在主投影核對權限"],
  ["NotFoundError", "Requested device not found", "找不到所選咪高峰，請核對裝置"],
  ["NotReadableError", "Could not start audio source", "未能讀取咪高峰，請檢查是否被其他程式佔用"],
  ["OverconstrainedError", "Constraints not satisfied", "咪高峰不支援此設定，請核對選擇"],
  ["AbortError", "The operation was aborted", "咪高峰啟動已取消，請重試"],
  ["UnknownError", "Unexpected device failure", fallback]
]) {
  for (const mode of ["throw", "reject"]) {
    test(`getUserMedia ${mode} maps ${name} and releases the worker`, async () => {
      const original = new DOMException(raw, name);
      const mic = openMic(() => {
        if (mode === "throw") throw original;
        return Promise.reject(original);
      });
      await assert.rejects(mic.opening, error => {
        assert.equal(error.name, name);
        assert.equal(error.message, message);
        assert.ok(!error.message.includes(raw));
        if (name === "AbortError") assert.ok(error instanceof DOMException);
        else assert.equal(error.cause, original);
        return true;
      });
      mic.checkCleanup();
    });
  }
}

for (const reason of [new Error("Could not start audio source"), "Permission denied", null]) {
  test(`getUserMedia hides generic rejection (${typeof reason}, ${reason?.name ?? "unnamed"})`, async () => {
    const mic = openMic(() => Promise.reject(reason));
    await assert.rejects(mic.opening, { name: "Error", message: fallback, cause: reason });
    mic.checkCleanup();
  });
}

test("mic abort preserves its name without a DOMException constructor", async () => {
  const mic = openMic(() => Promise.reject({ name: "AbortError" }), { dom: false });
  await assert.rejects(mic.opening, { name: "AbortError", message: "咪高峰啟動已取消，請重試" });
  mic.checkCleanup();
});

for (const name of ["NotAllowedError", "AbortError"]) {
  test(`explicit cancellation takes precedence over late ${name}`, async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const mic = openMic(() => new Promise((resolve, reject) => started.resolve(reject)),
      { signal: controller.signal });
    const rejectMic = await started.promise;
    controller.abort();
    rejectMic(new DOMException("Permission denied", name));
    await assert.rejects(mic.opening, { name: "AbortError", message: "取消接手" });
    mic.checkCleanup();
  });
}

test("321 ms conversion reports HK timeout and closes port, socket and worker", () => {
  let now = 100;
  let socket, packet;
  const messages = [];
  const closed = [];
  const port = {
    postMessage(value) { messages.push(value); },
    close() { closed.push("port"); }
  };
  const env = {
    ArrayBuffer, Uint8Array,
    performance: { now: () => now },
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {},
    postMessage(message) { messages.push({ ...message }); },
    self: { close() { closed.push("self"); } },
    WebSocket: class {
      static OPEN = 1;
      constructor(url, protocol) {
        socket = this;
        this.protocol = protocol;
        this.readyState = 1;
      }
      send(data) { packet = data; }
      close() { closed.push("socket"); }
    }
  };
  vm.runInNewContext(worker, env);
  env.onmessage({ data: { type: "open", sessionId: 1, voiceId: "test", port: 19982 } });
  socket.onopen();
  socket.onmessage({ data: JSON.stringify({
    ready: true, engine: "LLVC", voiceId: "test", sampleRate: 16000, blockSize: 80
  }) });
  assert.equal(messages.shift().type, "ready");
  env.onmessage({ data: { type: "link", port } });
  port.onmessage({ data: { sessionId: 1, buffer: new ArrayBuffer(80 * 4) } });
  now += 321;
  socket.onmessage({ data: packet.buffer });
  assert.deepEqual(messages, ["stop", { type: "error", detail: "變聲回傳逾時" }]);
  assert.deepEqual(closed.sort(), ["port", "self", "socket"]);
});

test("voice sources use HK timeout wording and Traditional Chinese", () => {
  for (const code of [input, worker]) {
    assert.doesNotMatch(code, /超時/);
    // Simplified forms of characters used in these two modules.
    assert.doesNotMatch(code, /[权请对选装读检占设择启动试开变声传时连机务测讯关场浏览将预为后绪联断处缓冲区块换长误无应线过经号错并]/u);
  }
});
