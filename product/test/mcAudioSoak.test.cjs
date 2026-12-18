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
const cue = { cueId: "speech", voiceId: "mc", audioUrl: "/api/avatar/audio/test.wav" };
const messages = {
  NotAllowedError: "未授權使用音訊輸出裝置，請在主投影核對權限",
  NotFoundError: "找不到所選音訊輸出裝置，請核對裝置連線",
  NotReadableError: "未能存取音訊輸出裝置，請檢查是否被其他程式佔用",
  AbortError: "音訊裝置操作已中斷，請重新選擇或重試",
  InvalidStateError: "音效裝置狀態無效或已關閉，請在主投影重新啟用音訊",
  OverconstrainedError: "音訊裝置不支援目前設定，請核對選擇",
  SecurityError: "瀏覽器安全設定拒絕存取音訊裝置，請核對主投影權限"
};
const names = [...Object.keys(messages), "NotSupportedError"];
const closed = "音效裝置已關閉，請在主投影重新啟用音訊";
const network = "未能連線讀取音訊資源，請核對伺服器連線";
const exception = name => new DOMException("Unknown device failure", name);

function harness() {
  const h = {
    output: "", sinks: [], statuses: [], reports: [], signals: [], contexts: [], sources: [],
    timers: new Set(), frames: new Set(), inputs: new Set(), primed: true
  };
  class Controller extends AbortController {
    constructor() {
      super();
      h.signals.push(this.signal);
    }
  }
  class Node {
    connect(dest) { return dest; }
    disconnect() {}
    getFloatTimeDomainData(data) { data.fill(0); }
    start() {}
    stop() {}
  }
  class Context {
    constructor() {
      if (h.constructError) throw h.constructError;
      h.ctx = this;
      h.contexts.push(this);
      this.state = h.initialState || "running";
      this.currentTime = 1;
      this.destination = new Node();
      this.audioWorklet = { addModule: async () => {
        if (h.workletError) throw h.workletError;
      } };
    }
    close() {
      this.state = "closed";
      this.onstatechange();
    }
    async resume() {
      if (h.resumeError) throw h.resumeError;
      this.state = "running";
    }
    setSinkId(id) {
      h.sinks.push(id);
      return h.sink?.(id);
    }
    createGain() {
      return Object.assign(new Node(), { gain: { setValueAtTime(v) { this.value = v; } } });
    }
    createAnalyser() { return new Node(); }
    createDynamicsCompressor() {
      return Object.assign(new Node(), { threshold: {}, knee: {}, ratio: {}, attack: {}, release: {} });
    }
    createBufferSource() {
      const source = new Node();
      h.sources.push(source);
      return source;
    }
    async decodeAudioData() {
      if (h.decodeError) throw h.decodeError;
      return { length: 480, duration: 0.01 };
    }
  }
  let id = 0;
  const schedule = set => () => {
    set.add(++id);
    return id;
  };
  const createMcAudio = script.runInNewContext({
    DOMException, AbortController: Controller, AudioContext: Context,
    URL, location: new URL("https://example.test/"),
    require: () => ({ decodedMotion: () => null }),
    setTimeout: schedule(h.timers), clearTimeout: key => h.timers.delete(key),
    requestAnimationFrame: schedule(h.frames), cancelAnimationFrame: key => h.frames.delete(key),
    fetch: async () => {
      if (h.fetchError) throw h.fetchError;
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
    },
    openConvertedInput: async () => {
      if (h.inputError) throw h.inputError;
      const converted = new Node();
      h.inputs.add(converted);
      return { converted, primed: Promise.resolve(h.primed), close: () => h.inputs.delete(converted) };
    }
  });
  h.mc = createMcAudio({
    selected: () => ({ output: h.output }), isOutput: () => true, frame() {},
    status: s => h.statuses.push({ ...s }),
    report: (_, event, data) => {
      h.reports.push({ event, detail: data?.detail });
      return true;
    }
  });
  return h;
}

function assertClean(h) {
  assert.equal(h.mc.quiet(), true);
  for (const set of [h.timers, h.frames, h.inputs]) assert.equal(set.size, 0);
  for (const signal of h.signals) assert.equal(getEventListeners(signal, "abort").length, 0);
  for (const source of h.sources) assert.equal(source.onended, null);
  for (const ctx of h.contexts) if (ctx.state === "closed") assert.equal(ctx.onstatechange, null);
  for (const { warning } of h.statuses) assert.doesNotMatch(warning || "", /[a-z]/i);
  for (const { detail } of h.reports) assert.doesNotMatch(detail || "", /[a-z]/i);
}

function assertFailure(h, detail, event = "failed") {
  assert.equal(h.statuses.at(-1).warning, detail);
  assert.deepEqual(h.reports.at(-1), { event, detail });
  assertClean(h);
}

for (const name of names) {
  for (const sync of [true, false]) {
    for (const plain of [true, false]) {
      test(["route", name, sync ? "throw" : "reject", plain ? "object" : "DOMException"].join(" "), async () => {
        const h = harness();
        h.mc.unlock();
        h.output = "PA";
        const message = name === "NotAllowedError" ? "Permission denied" :
          name === "NotFoundError" ? "Requested device not found" : "Unknown device failure";
        const error = plain ? { name, message } : new DOMException(message, name);
        h.sink = () => {
          if (sync) throw error;
          return Promise.reject(error);
        };
        await assert.rejects(h.mc.route(), { message: messages[name] || "未能切換音訊輸出裝置" });
        h.sink = undefined;
        await h.mc.route();
        h.output = "";
        await h.mc.route();
        assert.deepEqual(h.sinks, ["PA", "PA", ""]);
        assertClean(h);
      });
    }
  }

  test("constructor failure and retry " + name, () => {
    const h = harness();
    h.mc.panicCut();
    h.constructError = exception(name);
    assert.deepEqual({ ...h.mc.unlock() }, { ready: false, panicked: true });
    assert.equal(h.statuses.at(-1).audioReady, false);
    assert.equal(h.statuses.at(-1).warning, messages[name] || "未能啟動音效裝置");
    h.constructError = null;
    assert.deepEqual({ ...h.mc.unlock() }, { ready: true, panicked: true });
    assert.equal(h.statuses.at(-1).audioReady, true);
    assertClean(h);
  });

  test("resume rejection " + name, async () => {
    const h = harness();
    h.initialState = "suspended";
    h.resumeError = exception(name);
    assert.equal(h.mc.unlock().ready, false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.statuses.at(-1).warning, messages[name] || "未能啟動音效裝置");
    assertClean(h);
  });
}

for (const [key, error, expected] of [
  ["decodeError", exception("EncodingError"), "語音檔解碼失敗，請核對音庫檔案"],
  ["decodeError", exception("InvalidStateError"), messages.InvalidStateError],
  ["fetchError", new TypeError("Failed to fetch"), network],
  ["fetchError", new TypeError("NetworkError when attempting to fetch resource"), network],
  ["fetchError", new TypeError("Load failed"), network]
]) {
  test("play " + key + " " + error, async () => {
    const h = harness();
    h.mc.unlock();
    h[key] = error;
    await h.mc.play(cue);
    assertFailure(h, expected);
  });
}

test("context closes during playback", async () => {
  const h = harness();
  h.mc.unlock();
  await h.mc.play(cue);
  assert.equal(h.reports.at(-1).event, "started");
  h.ctx.close();
  assertFailure(h, closed);
});

for (const checkOnly of [true, false]) {
  for (const [key, error, expected] of [
    ["sink", exception("NotFoundError"), messages.NotFoundError],
    ["workletError", exception("SecurityError"), messages.SecurityError],
    ["inputError", exception("NotReadableError"), messages.NotReadableError],
    ["inputError", new DOMException("取消接手", "AbortError"), "取消接手"],
    ["workletError", exception("Unmapped"), checkOnly ? "變聲自檢失敗" : "請先喺主投影按一下啟用音訊"]
  ]) {
    test([checkOnly ? "check" : "live", key, error.name].join(" "), async () => {
      const h = harness();
      h.mc.unlock();
      if (key === "sink") {
        h.output = "PA";
        h.sink = async () => { throw error; };
      } else h[key] = error;
      await h.mc.live(cue, checkOnly);
      assert.equal(h.statuses.at(-1).liveReady, false);
      if (checkOnly) {
        assert.equal(h.statuses.at(-1).warning, expected);
        assert.deepEqual(h.reports, []);
        assertClean(h);
      } else assertFailure(h, expected, "live-error");
    });
  }
}

test("live input fails to prime", async () => {
  const h = harness();
  h.mc.unlock();
  h.primed = false;
  await h.mc.live(cue);
  assertFailure(h, "未能啟動即時變聲輸入，請核對咪高峰及變聲服務", "live-error");
});

test("repeated sink recovery, context replacement and panic during speech and live input", async () => {
  const h = harness();
  for (let i = 0; i < 24; i++) {
    h.output = "";
    assert.equal(h.mc.unlock().ready, true);
    h.output = "PA";
    const name = names[i % names.length];
    h.sink = async () => { throw exception(name); };
    await h.mc.play(cue);
    assertFailure(h, messages[name] || "未能切換音訊輸出裝置");
    h.sink = undefined;
    await h.mc.play(cue);
    assert.equal(h.reports.at(-1).event, "started");
    assert.equal((await h.mc.playSfx("bell")).ok, true);
    if (i % 2) {
      h.mc.panicCut();
      assertClean(h);
      h.mc.clearPanic();
      await h.mc.play(cue);
    }
    h.ctx.close();
    assertFailure(h, closed);

    h.output = "";
    assert.equal(h.mc.unlock().ready, true);
    await h.mc.live(cue);
    assert.equal(h.reports.at(-1).event, "live-started");
    assert.equal((await h.mc.playSfx("bell")).ok, true);
    const pending = h.mc.playSfx("delayed", { delayMs: 500 });
    assert.equal(h.timers.size, 1);
    assert.equal(h.frames.size, 1);
    assert.equal(h.inputs.size, 1);
    h.mc.panicCut();
    assert.equal((await pending).skipped, true);
    assertClean(h);
    h.mc.clearPanic();
    h.ctx.close();
    assertClean(h);
  }
});
