"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { classifyTrackingRegions, createCameraPreviewController } = require("../src/admin/cameraPreview.js");

const unhandled = [];
const recordRejection = reason => unhandled.push(reason);
process.on("unhandledRejection", recordRejection);
test.after(() => {
  process.off("unhandledRejection", recordRejection);
  assert.deepEqual(unhandled, []);
});

const oldToken = "token-old-001";
const newToken = "token-new-002";
const active = { connected: true, panic: false, cameraActive: true };
const inactive = { ...active, cameraActive: false };
const panic = { ...active, panic: true };
const rect = [0, 0, 640, 360];
const jpeg = () => Uint8Array.of(0xff, 0xd8, 0xff, 0xd9).buffer;
const receiving = { enabled: true, receiving: true, tracking: undefined, previewMode: "skeleton" };
const idle = (reason, enabled = true) => ({ enabled, receiving: false, reason, previewMode: "skeleton" });
const heartbeat = (token, enabled = true) => ({
  type: "preview-heartbeat", enabled, token, ...(enabled === true ? { previewMode: "skeleton" } : {})
});

function fixture({ fault, decode, defaultToken = false, start = true } = {}) {
  let time = 0;
  const timers = new Map();
  const log = {
    statuses: [], messages: [], clears: [], draws: [], blobs: [], channels: [],
    closed: 0, detached: 0, tokens: 0, ticks: 0, intervals: [], cancelled: []
  };
  function fail(operation) {
    if (fault === operation) throw new Error(operation);
  }
  function advance(ms) {
    const end = time + ms;
    while (timers.size) {
      const next = Math.min(...Array.from(timers.values(), timer => timer.due));
      if (next > end) break;
      time = next;
      for (const timer of timers.values()) {
        if (timer.due !== time) continue;
        timer.due += timer.delay;
        log.ticks++;
        timer.run();
      }
    }
    time = end;
  }
  const context = {
    drawImage: (...args) => log.draws.push(args),
    clearRect(...args) {
      log.clears.push(args);
      fail("clearRect");
    }
  };
  const channel = {
    set onmessage(fn) {
      if (fn === null) {
        log.detached++;
        fail("onmessage");
      }
      this.handler = fn;
    },
    get onmessage() { return this.handler; },
    postMessage(message) {
      log.messages.push(message);
      if (!message.enabled) fail("postMessage");
    },
    close() {
      log.closed++;
      fail("close");
    }
  };
  const bitmap = { closes: 0, close() { this.closes++; } };
  const controller = createCameraPreviewController({
    canvas: fault === "canvas" ? null : {
      width: rect[2], height: rect[3],
      getContext: type => type === "2d" && fault !== "context" ? context : null
    },
    onStatus: status => log.statuses.push(status),
    createChannel(name) {
      log.channels.push(name);
      return channel;
    },
    createToken: defaultToken ? undefined : () => ++log.tokens === 1 ? oldToken : newToken,
    decodeBitmap(blob) {
      log.blobs.push(blob);
      return decode ? decode(blob, bitmap) : Promise.resolve(bitmap);
    },
    now: () => time,
    setInterval(run, delay) {
      const id = log.intervals.push(delay);
      timers.set(id, { run, delay, due: time + delay });
      return id;
    },
    clearInterval(id) {
      log.cancelled.push(id);
      timers.delete(id);
    }
  });
  if (start) controller.start();
  // Keep the original callback to simulate messages already queued before teardown.
  const handler = channel.onmessage;
  const send = data => handler({ data });
  const frame = (overrides = {}) => send({ type: "preview-frame", token: oldToken, bytes: jpeg(), ...overrides });
  return { log, timers, channel, controller, advance, send, frame, bitmap };
}

test("256 KiB is decoded as JPEG, drawn at canvas size and released", async () => {
  const { frame, log, bitmap } = fixture();
  await frame({ bytes: new ArrayBuffer(262144) });
  assert.equal(log.blobs.length, 1);
  const [blob] = log.blobs;
  assert.ok(blob instanceof Blob);
  assert.equal(blob.type, "image/jpeg");
  assert.equal(blob.size, 262144);
  assert.deepEqual(log.draws, [[bitmap, ...rect]]);
  assert.equal(bitmap.closes, 1);
  assert.deepEqual(log.statuses.at(-1), receiving);
});

test("empty, oversized, malformed and unrelated messages never reach the decoder", async () => {
  const { frame, send, log } = fixture();
  for (const bytes of [
    new ArrayBuffer(0), new ArrayBuffer(262145), new ArrayBuffer(524288),
    "data:image/jpeg;base64,/9j/4AAQ", "data:image/png;base64,iVBORw0KGgo=",
    "data:text/html,<script>alert(1)</script>", new Uint8Array(jpeg()), Buffer.from(jpeg()),
    new Blob([jpeg()]), [255, 216], { byteLength: 4 }, null, undefined
  ]) await frame({ bytes });
  for (const type of ["preview-heartbeat", "frame", null, undefined]) await frame({ type });
  await send(null);
  assert.deepEqual(log.blobs, []);
  assert.deepEqual(log.draws, []);
  assert.deepEqual(log.statuses, [idle("waiting")]);
});

for (const [format, bytes] of [
  ["PNG", Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10).buffer],
  ["SVG", new TextEncoder().encode("<svg/>").buffer],
  ["corrupt", Uint8Array.of(0xff, 0xd8, 0).buffer]
]) {
  test(format + " decode failure clears the canvas and allows immediate recovery", async () => {
    const { frame, log, bitmap } = fixture({
      async decode(blob, result) {
        if (blob.size === bytes.byteLength) throw new Error(format);
        return result;
      }
    });
    await frame({ bytes });
    assert.equal(log.blobs.length, 1);
    assert.deepEqual(log.statuses.at(-1), idle("decode-error"));
    assert.deepEqual(log.clears, [rect, rect]);
    assert.deepEqual(log.draws, []);
    await frame();
    assert.equal(log.blobs.length, 2);
    assert.deepEqual(log.draws, [[bitmap, ...rect]]);
    assert.equal(bitmap.closes, 1);
    assert.deepEqual(log.statuses.at(-1), receiving);
  });
}

for (const [name, invalidate] of [
  ["2500 ms", f => f.advance(2500)],
  ["2501 ms", f => f.advance(2501)],
  ["stop", f => f.controller.stop()],
  ["inactive camera", f => f.controller.syncContext(inactive)],
  ["panic", f => f.controller.syncContext(panic)]
]) {
  test("in-flight decode drops overlaps and releases without drawing after " + name, async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const f = fixture({ decode: () => pending });
    const first = f.frame();
    const overlap = f.frame();
    assert.equal(f.log.blobs.length, 1);
    invalidate(f);
    const count = f.log.statuses.length;
    finish(f.bitmap);
    await Promise.all([first, overlap]);
    assert.equal(f.bitmap.closes, 1);
    assert.deepEqual(f.log.draws, []);
    assert.equal(f.log.statuses.length, count);
  });
}

test("default token is a whitespace-free UUID within protocol limits", () => {
  const { log } = fixture({ defaultToken: true });
  const { token } = log.messages[0];
  assert.equal(typeof token, "string");
  assert.match(token, /^\S{8,128}$/);
  assert.match(token, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
});

test("malformed, inactive, superseded and post-stop tokens cannot authorize frames", async () => {
  const { frame, controller, log } = fixture();
  for (const token of [
    "", "a", "1234567", "x".repeat(129), "        ", " " + oldToken, oldToken + " ",
    "token with space", "token\t12345", "token\n12345", null, undefined, 12345678, {}
  ]) await frame({ token });
  controller.syncContext(inactive);
  await frame({ token: "" });
  await frame();
  controller.syncContext(active);
  assert.deepEqual(log.messages, [heartbeat(oldToken), heartbeat(oldToken, false), heartbeat(newToken)]);
  await frame();
  assert.equal(log.blobs.length, 0);
  assert.equal(log.draws.length, 0);
  await frame({ token: newToken });
  assert.deepEqual(log.statuses.at(-1), receiving);
  controller.stop();
  await frame({ token: "" });
  await frame({ token: newToken });
  assert.equal(log.blobs.length, 1);
  assert.equal(log.draws.length, 1);
});

const ids = ["face", "pose", "leftHand", "rightHand", "leftFoot", "rightFoot"];
const fresh = Object.fromEntries(ids.map(id => [id, true]));
const forbidden = /tier|pool|ticket|small|medium|large|grand|guest|\b(?:FT|PT)\b|頭獎|特等獎|[一二三]等獎|大獎|小獎|票號/i;
function classify(mode, changes, cameraActive = true) {
  const result = classifyTrackingRegions(mode, { ...fresh, ...changes }, cameraActive);
  assert.doesNotMatch(result.hint, forbidden);
  for (const region of result.regions) assert.doesNotMatch(region.label, forbidden);
  assert.deepEqual(result.regions.map(r => r.id), ids.slice(0, mode === "full" ? 6 : 4));
  return result;
}

for (const mode of ["face", "upper", "full"]) {
  const activeIds = ids.slice(0, { face: 1, upper: 4, full: 6 }[mode]);
  test(mode + " camera off suppresses rearm and recalibration", () => {
    const result = classify(mode, {
      rearm: ["frame"], recalibrateRequired: true, warning: "recalibrate-required"
    }, false);
    assert.equal(result.latched, false);
    assert.equal(result.recalibrateRequired, false);
    assert.match(result.hint, /鏡頭未啟動/);
    for (const r of result.regions) assert.equal(r.state, activeIds.includes(r.id) ? "stale" : "unused");
  });

  test(mode + " frame and individual latches apply only to active regions and outrank stale hints", () => {
    for (const target of ["frame", "leftHand", "leftFoot"]) {
      const result = classify(mode, { face: false, rearm: [target], recalibrateRequired: true });
      const expected = target === "frame" ? activeIds : activeIds.filter(id => id === target);
      assert.equal(result.latched, expected.length > 0);
      assert.equal(result.recalibrateRequired, true);
      assert.match(result.hint, expected.length ? /追蹤已鎖定/ : /未偵測到面部/);
      for (const { id, state } of result.regions) {
        if (!activeIds.includes(id)) assert.equal(state, "unused");
        else if (expected.includes(id)) assert.equal(state, "latched");
        else assert.equal(state, id === "face" ? "stale" : "ok");
      }
    }
  });

  test(mode + " recalibration requires a boolean or an exact comma-separated warning", () => {
    for (const signal of [{ recalibrateRequired: true }, { warning: "low-fps,recalibrate-required,face" }]) {
      const result = classify(mode, { ...signal, leftHand: false, rightHand: false });
      assert.equal(result.recalibrateRequired, true);
      assert.match(result.hint, /鏡頭畫面比例已變更/);
    }
    const result = classify(mode, { warning: "not-recalibrate-required" });
    assert.equal(result.recalibrateRequired, false);
    assert.match(result.hint, /追蹤正常/);
  });
}

test("only literal true makes each tracking region fresh", () => {
  for (const value of [null, undefined, 1, "true"]) {
    const result = classify("full", { ...Object.fromEntries(ids.map(id => [id, value])), recalibrateRequired: value });
    assert.equal(result.recalibrateRequired, false);
    for (const region of result.regions) assert.equal(region.state, "stale", region.id);
  }
});

test("full tracking hint priority accounts for simultaneous missing hands and feet", () => {
  const hands = { leftHand: false, rightHand: false };
  const feet = { leftFoot: false, rightFoot: false };
  const recalibrate = { recalibrateRequired: true };
  for (const [changes, hint] of [
    [{ ...hands, ...feet, ...recalibrate, face: false, pose: false }, /^未偵測到面部/],
    [{ ...hands, ...feet, ...recalibrate, pose: false }, /^未偵測到雙肩/],
    [{ ...hands, ...feet, ...recalibrate }, /^未偵測到左腳／右腳/],
    [feet, /^未偵測到左腳／右腳/],
    [{ ...hands, ...recalibrate }, /^鏡頭畫面比例已變更/],
    [{ ...hands, ...feet }, /^未偵測到左手／右手/],
    [hands, /^未偵測到左手／右手/],
    [{}, /^追蹤正常/]
  ]) assert.match(classify("full", changes).hint, hint);
});

test("stale check waits until exactly 2500 ms and the same channel can recover", async () => {
  const { frame, log, advance, timers, channel } = fixture();
  await frame();
  advance(2499);
  assert.deepEqual(log.statuses, [idle("waiting"), receiving]);
  assert.deepEqual(log.clears, [rect]);
  advance(1);
  assert.deepEqual(log.statuses, [idle("waiting"), receiving, idle("waiting")]);
  assert.deepEqual(log.clears, [rect, rect]);
  assert.equal(log.closed, 0);
  assert.equal(timers.size, 2);
  await channel.onmessage({ data: { type: "preview-frame", token: oldToken, bytes: jpeg() } });
  assert.deepEqual(log.statuses.at(-1), receiving);
  assert.equal(log.draws.length, 2);
});

function assertStopped({ log, timers, channel }, reason) {
  assert.equal(timers.size, 0);
  assert.equal(channel.onmessage, null);
  assert.equal(log.closed, 1);
  assert.deepEqual(log.messages.at(-1), heartbeat(oldToken, false));
  assert.deepEqual(log.clears, [rect, rect]);
  assert.deepEqual(log.statuses.at(-1), idle(reason, false));
}

for (const reason of ["stopped", "replaced", "pagehide"]) {
  test("terminal preview-stopped tears down on " + reason, async () => {
    const f = fixture();
    await f.frame();
    await f.send({ type: "preview-stopped", token: oldToken, reason });
    assertStopped(f, reason);
  });
}

for (const reason of ["camera-stopped", "camera-error", "expired"]) {
  test("non-terminal preview-stopped keeps subscription on " + reason, async () => {
    const { frame, send, log, timers, channel, advance } = fixture();
    await frame();
    await send({ type: "preview-stopped", token: oldToken, reason });
    assert.deepEqual(log.statuses.at(-1), idle(reason));
    assert.deepEqual(log.clears, [rect, rect]);
    assert.equal(log.closed, 0);
    assert.equal(typeof channel.onmessage, "function");
    assert.equal(timers.size, 2);
    advance(900);
    assert.deepEqual(log.messages, [heartbeat(oldToken), heartbeat(oldToken)]);
    await frame();
    assert.deepEqual(log.statuses.at(-1), receiving);
  });
}

test("stop cancels both intervals and repeated stops have no side effects", () => {
  const f = fixture();
  const { controller, log, advance } = f;
  assert.deepEqual(log.intervals, [900, 250]);
  controller.stop();
  assertStopped(f, "closed");
  assert.deepEqual(log.cancelled, [1, 2]);
  assert.deepEqual(log.messages, [heartbeat(oldToken), heartbeat(oldToken, false)]);
  assert.deepEqual(log.statuses, [idle("waiting"), idle("closed", false)]);
  const snapshot = structuredClone(log);
  controller.stop();
  controller.stop();
  advance(10000);
  assert.deepEqual(log, snapshot);
});

test("unchanged contexts preserve tokens and timer registrations across pause and resume", () => {
  const { controller, log, timers } = fixture();
  for (const context of [active, inactive, active]) {
    controller.syncContext(context);
    const snapshot = structuredClone(log);
    controller.syncContext({ ...context });
    controller.start();
    assert.deepEqual(log, snapshot);
    assert.equal(timers.size, context.cameraActive ? 2 : 0);
  }
  assert.equal(log.tokens, 2);
  assert.deepEqual(log.intervals, [900, 250, 900, 250]);
});

for (const context of [{ connected: false }, { panic: true }, panic]) {
  test(JSON.stringify(context) + " blocks start and stops active preview once", () => {
    const blocked = fixture({ start: false });
    blocked.controller.syncContext(context);
    blocked.controller.start();
    assert.deepEqual(blocked.log.channels, []);
    assert.deepEqual(blocked.log.intervals, []);
    const f = fixture();
    f.controller.syncContext(context);
    assertStopped(f, "stopped");
    const snapshot = structuredClone(f.log);
    f.controller.syncContext(context);
    f.controller.start();
    assert.deepEqual(f.log, snapshot);
  });
}

for (const fault of ["postMessage", "onmessage", "close", "canvas", "context", "clearRect"]) {
  for (const method of ["stop", "panic"]) {
    test(method + " completes teardown despite " + fault + " failure", async () => {
      const { controller, log, timers, frame, advance } = fixture({ fault });
      assert.equal(timers.size, 2);
      assert.doesNotThrow(() => {
        if (method === "stop") controller.stop();
        else controller.syncContext(panic);
      });
      assert.equal(timers.size, 0);
      assert.equal(log.closed, 1);
      assert.equal(log.detached, 1);
      assert.deepEqual(log.messages, [heartbeat(oldToken), heartbeat(oldToken, false)]);
      assert.deepEqual(log.clears, ["canvas", "context"].includes(fault) ? [] : [rect, rect]);
      assert.deepEqual(log.statuses, [idle("waiting"), idle(method === "stop" ? "closed" : "stopped", false)]);
      const snapshot = structuredClone(log);
      await frame();
      await frame({ token: "" });
      advance(10000);
      assert.deepEqual(log, snapshot);
    });
  }
}
