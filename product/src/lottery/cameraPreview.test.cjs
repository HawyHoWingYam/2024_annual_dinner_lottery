"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { classifyTrackingRegions, createCameraPreviewController } = require("../admin/cameraPreview.js");

const fresh = { face: true, pose: true, leftHand: true, rightHand: true, leftFoot: true, rightFoot: true };
const classify = (mode, changes) => classifyTrackingRegions(mode, { ...fresh, ...changes }, true);
const channelName = "onigiri.admin.camera-preview.v1";

test("tracking distinguishes unused, missing, fresh and latched regions", () => {
  const face = classify("face", { rearm: ["pose"] });
  assert.deepEqual(face.regions.map(r => r.state), ["ok", "unused", "unused", "unused"]);
  assert.equal(face.latched, false);
  assert.match(face.hint, /追蹤正常/);
  assert.match(classify("face", { face: false }).hint, /未偵測到面部/);
  assert.match(classify("upper", { pose: false }).hint, /未偵測到雙肩/);
  assert.match(classify("upper", { rightHand: false }).hint, /未偵測到右手/);
  assert.match(classify("upper", { rightHand: false, leftHand: false }).hint, /左手／右手/);
  const full = classify("full", { leftFoot: false });
  assert.deepEqual(full.regions.map(r => r.label), ["面部", "雙肩", "左手", "右手", "左腳", "右腳"]);
  assert.equal(full.regions[4].state, "stale");
  assert.match(full.hint, /左腳/);
  assert.match(classify("full").hint, /校正姿勢/);
  for (const id of ["face", "pose", "frame"]) {
    const result = classify("full", { rearm: [id] });
    assert.equal(result.latched, true);
    assert.match(result.hint, /重連鏡頭/);
    for (const r of result.regions) assert.equal(r.state, id === "frame" || id === r.id ? "latched" : "ok");
  }
  const off = classifyTrackingRegions("upper", fresh, false);
  assert.match(off.hint, /鏡頭未啟動/);
  assert.ok(off.regions.every(r => r.state !== "ok"));
});

test("recalibration needs visible face, shoulders and full-mode feet, but not hands", () => {
  const lowered = { leftHand: false, rightHand: false };
  for (const signal of [{ recalibrateRequired: true }, { warning: "recalibrate-required" },
    { warning: "recalibrate-required,low-fps" }]) {
    for (const mode of ["face", "upper", "full"]) {
      const result = classify(mode, { ...signal, ...lowered });
      assert.equal(result.recalibrateRequired, true);
      assert.equal(result.hint, "鏡頭畫面比例已變更，請按「校正姿勢」重設正面基準");
    }
  }
  const missing = { ...lowered, recalibrateRequired: true, leftFoot: false, rightFoot: false };
  const off = classifyTrackingRegions("full", { ...missing, rearm: ["frame"] }, false);
  assert.equal(off.recalibrateRequired, false);
  assert.match(off.hint, /鏡頭未啟動/);
  assert.match(classify("full", { ...missing, face: false, rearm: ["pose"] }).hint, /追蹤已鎖定/);
  assert.match(classify("full", { ...missing, face: false, pose: false }).hint, /未偵測到面部/);
  assert.match(classify("full", { ...missing, pose: false }).hint, /未偵測到雙肩/);
  assert.equal(classify("full", missing).hint, "未偵測到左腳／右腳，請稍微站遠一點讓雙腳入鏡");
  assert.match(classify("full", { ...missing, recalibrateRequired: false }).hint, /左手／右手/);
  assert.match(classify("full", { warning: "recalibrate-required-extra" }).hint, /追蹤正常/);
});

function monitor(decodeBitmap, channelOverrides = {}) {
  const messages = [], statuses = [], draws = [], clears = [], timers = new Map();
  let channel, time = 0, serial = 0, closed = 0;
  const ctx = { drawImage: (...args) => draws.push(args), clearRect: (...args) => clears.push(args) };
  const canvas = { width: 320, height: 180, getContext: () => ctx };
  const controller = createCameraPreviewController({
    canvas,
    onStatus: status => statuses.push(status),
    createChannel(name) {
      assert.equal(name, channelName);
      channel = { postMessage: m => messages.push(m), close: () => closed++, ...channelOverrides };
      return channel;
    },
    createToken: () => "private-" + ++serial,
    decodeBitmap, now: () => time,
    setInterval(fn, ms) { timers.set(fn, ms); return fn; },
    clearInterval(fn) { timers.delete(fn); }
  });
  return {
    ...controller, messages, draws, clears, timers, canvas, get channel() { return channel; },
    opened: () => !!channel, closed: () => closed, status: () => statuses.at(-1),
    tick(ms) {
      for (let i = 0; i < ms; i++) {
        time++;
        for (const [fn, period] of timers) if (time % period === 0) fn();
      }
    },
    send: (fields = {}) => channel.onmessage({ data: {
      type: "preview-frame", token: "private-1", bytes: new ArrayBuffer(8), tracking: fresh, ...fields
    } })
  };
}

test("monitor is opt-in, renews at 900 ms, accepts only its token and clears stale frames", async () => {
  let closed = 0;
  const bitmap = { close() { closed++; } };
  const h = monitor(async blob => {
    assert.equal(blob.type, "image/jpeg");
    assert.equal(blob.size, 8);
    return bitmap;
  });
  h.tick(900);
  assert.equal(h.opened(), false);
  assert.equal(h.timers.size, 0);
  h.start();
  h.start();
  const beat = { type: "preview-heartbeat", enabled: true, token: "private-1", previewMode: "skeleton" };
  h.tick(899);
  assert.deepEqual(h.messages, [beat]);
  h.tick(1);
  assert.deepEqual(h.messages, [beat, beat]);
  await h.send({ token: "wrong-token" });
  await h.send({ bytes: new ArrayBuffer(262145) });
  assert.equal(h.draws.length, 0);
  assert.equal(closed, 0);
  await h.send();
  assert.deepEqual(h.draws, [[bitmap, 0, 0, 320, 180]]);
  assert.equal(closed, 1);
  assert.equal(h.status().tracking, fresh);
  h.tick(2499);
  assert.equal(h.status().receiving, true);
  h.tick(201);
  assert.equal(h.status().receiving, false);
  assert.deepEqual(h.clears.at(-1), [0, 0, 320, 180]);
  h.stop();
  assert.deepEqual(h.messages.at(-1), { type: beat.type, token: beat.token, enabled: false });
  assert.equal(h.timers.size, 0);
  assert.equal(h.closed(), 1);
});

test("camera off pauses requests, resume rotates tokens, panic and disconnect invalidate decodes", async () => {
  let resolve, closed = 0;
  const h = monitor(() => new Promise(done => { resolve = done; }));
  const sync = fields => h.syncContext({ connected: true, cameraActive: true, ...fields });
  h.start();
  const pending = h.send();
  sync({ cameraActive: false });
  assert.equal(h.status().enabled, true);
  assert.equal(h.messages.at(-1).enabled, false);
  assert.equal(h.timers.size, 0);
  sync({});
  assert.equal(h.messages.at(-1).token, "private-2");
  resolve({ close() { closed++; } });
  await pending;
  assert.equal(closed, 1);
  assert.equal(h.draws.length, 0);
  const next = h.send({ token: "private-2" });
  sync({ panic: true });
  resolve({ close() { closed++; } });
  await next;
  assert.equal(closed, 2);
  assert.equal(h.draws.length, 0);
  assert.deepEqual(h.status(), { enabled: false, receiving: false, reason: "stopped", previewMode: "skeleton" });
  assert.deepEqual(h.clears.at(-1), [0, 0, 320, 180]);
  sync({});
  h.start();
  sync({ connected: false });
  assert.equal(h.closed(), 2);
  assert.equal(h.timers.size, 0);
});

test("a stopped relay clears its last frame and a superseded monitor stays closed", async () => {
  const h = monitor(async () => ({ close() {} }));
  h.start();
  await h.send();
  const before = h.clears.length;
  await h.send({ type: "preview-stopped", reason: "camera-stopped" });
  assert.equal(h.clears.length, before + 1);
  assert.equal(h.status().receiving, false);
  await h.send({ type: "preview-stopped", reason: "replaced" });
  assert.equal(h.closed(), 1);
  h.tick(2700);
  assert.equal(h.messages.length, 2);
  assert.equal(h.messages.at(-1).enabled, false);
});

test("an unavailable local channel leaves preview off without starting timers", () => {
  let status;
  const controller = createCameraPreviewController({
    createChannel() { throw new Error("unavailable"); },
    onStatus: value => { status = value; },
    setInterval: () => assert.fail("unexpected heartbeat")
  });
  controller.start();
  assert.deepEqual(status, { enabled: false, receiving: false, reason: "unsupported", previewMode: "skeleton" });
});

const source = file => fs.readFileSync(path.join(__dirname, file), "utf8");
const projection = source("projection.js");

test("stop and panic invalidate frames even when channel and canvas teardown fail", async () => {
  for (const panic of [false, true]) for (const lost of [false, true]) {
    let decoded = 0;
    const h = monitor(async () => { decoded++; return { close() {} }; });
    h.start();
    const receive = h.channel.onmessage;
    const calls = [];
    h.channel.postMessage = msg => { calls.push(msg); throw new Error("closed"); };
    h.channel.close = () => { calls.push("close"); throw new Error("closed"); };
    h.canvas.getContext = () => lost ? null : { clearRect() { throw new Error("lost"); } };
    if (panic) h.syncContext({ connected: true, cameraActive: true, panic });
    else h.stop("stopped");
    assert.deepEqual(calls, [{ type: "preview-heartbeat", enabled: false, token: "private-1" }, "close"]);
    assert.equal(h.channel.onmessage, null);
    assert.equal(h.timers.size, 0);
    await receive({ data: { type: "preview-frame", token: "private-1", bytes: new ArrayBuffer(8) } });
    assert.equal(decoded, 0);
    assert.deepEqual(h.status(), { enabled: false, receiving: false, reason: "stopped", previewMode: "skeleton" });
  }
});

test("lost drawing context releases the decoded bitmap and reports decode-error", async () => {
  let closed = 0;
  const h = monitor(async () => ({ close() { closed++; } }));
  h.start();
  h.canvas.getContext = () => null;
  await h.send();
  assert.equal(closed, 1);
  assert.deepEqual(h.status(), { enabled: true, receiving: false, reason: "decode-error", previewMode: "skeleton" });
});

test("heartbeat failure on start, renewal or resume shuts down preview", () => {
  for (const phase of ["start", "renew", "resume"]) {
    const fail = () => { throw new Error("closed"); };
    const h = monitor(undefined, phase === "start" ? { postMessage: fail } : {});
    h.start();
    if (phase === "resume") h.syncContext({ connected: true, cameraActive: false });
    h.channel.postMessage = fail;
    if (phase === "resume") h.syncContext({ connected: true, cameraActive: true });
    if (phase === "renew") h.tick(900);
    assert.equal(h.closed(), 1);
    assert.equal(h.timers.size, 0);
    assert.deepEqual(h.status(), { enabled: false, receiving: false, reason: "unsupported", previewMode: "skeleton" });
  }
});

test("panic dispatches control before guarded preview cleanup", async () => {
  const director = source("../admin/director.js");
  const apply = director.slice(director.indexOf("async function apply(cmd)"), director.indexOf("\n  }", director.indexOf("async function apply(cmd)")) + 4);
  const calls = [];
  const dispatch = vm.runInNewContext("(" + apply + ")", {
    state: () => ({ director: {} }), cueAllowed: () => true,
    control(cmd) { calls.push(cmd.action); return "sent"; },
    preview: { stop(reason) { calls.push(reason); throw new Error("broken preview"); } }
  });
  assert.equal(await dispatch({ action: "panic-hide" }), "sent");
  assert.deepEqual(calls, ["panic-hide", "stopped"]);
});

test("only the private relay handles preview bytes and no host opens a video device", () => {
  const branch = projection.slice(projection.indexOf('if (m?.type === "AVATAR_STAGE_CAMERA_PREVIEW")'),
    projection.indexOf('m.role !== "stage_primary"'));
  assert.match(branch, /m\.stageInstance === stageInstance/);
  assert.match(branch, /m\.token === previewToken/);
  assert.match(branch, /canPreview\(\)/);
  assert.match(projection, /canPreview = \(\) => owns\(\) && rigReady && stats\.cameraActive/);
  assert.match(branch, /previewChannel\.postMessage/);
  assert.doesNotMatch(branch, /stats|fetch|storage|document|canvas/i);
  assert.doesNotMatch(projection.replace(branch, ""), /m\.bytes/);
  assert.match(projection, /AVATAR_STAGE_PREVIEW", enabled: false, token: ""/);
  for (const file of ["../admin/cameraPreview.js", "../admin/director.js"]) {
    assert.doesNotMatch(source(file), /getUserMedia/);
  }
  assert.doesNotMatch(projection, /getUserMedia/);
});

// Run the real ownership, message and shutdown handlers with local browser doubles.
async function stageRelay() {
  const events = {}, posts = [], broadcasts = [], timers = new Map(), requests = [];
  const origin = "https://studio.invalid", token = "private-token";
  const listen = (name, fn) => { events[name] = fn; };
  let channel, time = 0;
  const iframe = { addEventListener() {}, contentWindow: { postMessage: m => posts.push(m) } };
  const context = {
    window: { addEventListener: listen }, document: { addEventListener() {} },
    navigator: { sendBeacon() {} }, location: {}, crypto: { randomUUID: () => "stage-id" },
    URL, URLSearchParams, Blob, ArrayBuffer, AbortSignal,
    performance: { now: () => time, getEntriesByType: () => [] },
    setInterval() {}, setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    BroadcastChannel: class {
      constructor(name) { assert.equal(name, channelName); channel = this; }
      postMessage(m) { broadcasts.push(m); }
    },
    require: id => id === "./frameMeter.cjs" ? { frameMeter() {} } : require(id),
    createMcAudio: () => ({
      active: () => null, quiet: () => true, hide() {}, panicCut() {}
    }),
    async fetch(url, options) {
      requests.push(options.body);
      return { ok: true, json: () => ({ primary: true, instanceId: "server", seq: 0, leaseMs: 5200 }) };
    }
  };
  vm.runInNewContext(projection.replace(/^import .*$/m, "").replace("export function", "function"), context);
  const stage = context.createProjection({
    iframe, onOwner() {}, onRefresh() {}, onRig() {}, phase: () => "idle"
  });
  stage.connect({ addEventListener: listen });
  events.connected();
  await new Promise(resolve => setImmediate(resolve));
  stage.sync({ avatar: { enabled: true }, director: { mode: "face" } });
  stage.embed(origin);
  const send = (data, event) => events.message({ source: iframe.contentWindow, origin, data: {
    protocol: 2, characterId: "onigiri_mc", stageInstance: "rig", ...data
  }, ...event });
  const rig = (type, status) => send({ type, status, externalAudio: true, role: "stage_primary" });
  const heartbeat = (value = token, enabled = true, previewMode) =>
    channel.onmessage({ data: { type: "preview-heartbeat", token: value, enabled, previewMode } });
  const frame = (fields, event) => send({
    type: "AVATAR_STAGE_CAMERA_PREVIEW", token, width: 320, height: 180, mime: "image/jpeg",
    bytes: new ArrayBuffer(8), tracking: fresh, at: 123, ...fields
  }, event);
  rig("AVATAR_STAGE_READY");
  heartbeat();
  assert.ok(!posts.some(m => m.type === "AVATAR_STAGE_PREVIEW"));
  rig("AVATAR_STAGE_STATUS", "camera-started");
  return {
    stage, posts, broadcasts, requests, heartbeat, frame, rig, events,
    timer: ms => [...timers].find(([, delay]) => delay === ms)?.[0],
    expireLease() { time = 5200; }
  };
}

test("relay filters origins, instances, leases, tokens and byte sizes before forwarding", async () => {
  const h = await stageRelay();
  for (const invalid of [null, 12345678, "short", "x".repeat(129)]) h.heartbeat(invalid);
  assert.ok(!h.posts.some(m => m.type === "AVATAR_STAGE_PREVIEW"));
  h.heartbeat();
  const enable = h.posts.at(-1);
  assert.equal(enable.type, "AVATAR_STAGE_PREVIEW");
  assert.equal(enable.stageInstance, "rig");
  assert.equal(enable.enabled, true);
  assert.equal(enable.previewMode, "skeleton");
  h.heartbeat("other-token", false);
  h.frame({}, { origin: "https://other.invalid" });
  h.frame({}, { source: {} });
  for (const invalid of [{ protocol: 1 }, { characterId: "other" }, { stageInstance: "old" },
    { token: "old-token" }, { bytes: [] }, { bytes: new ArrayBuffer(0) }, { bytes: new ArrayBuffer(262145) }]) {
    h.frame(invalid);
  }
  assert.equal(h.broadcasts.length, 0);
  h.frame();
  assert.equal(h.broadcasts.length, 1);
  assert.equal(h.broadcasts[0].type, "preview-frame");
  for (const key of Object.keys(fresh)) assert.equal(h.broadcasts[0].tracking[key], true);
  assert.equal(h.broadcasts[0].bytes.byteLength, 8);
  await h.timer(36)();
  assert.doesNotMatch(h.requests.join(""), /private-token|bytes|tracking|preview-frame/);
  h.expireLease();
  h.frame();
  assert.equal(h.broadcasts.length, 1);
});

test("expiry, close, camera loss, renderer loss, panic, revoke and pagehide disable Studio", async () => {
  for (const shutdown of [
    h => h.timer(2200)(), h => h.heartbeat("private-token", false),
    h => h.rig("AVATAR_STAGE_STATUS", "camera-error"), h => h.rig("AVATAR_STAGE_STATUS", "camera-stopped"),
    h => h.rig("AVATAR_STAGE_NOT_READY", "context-lost"), h => h.stage.panic(),
    h => h.events.mc({ data: JSON.stringify({ type: "revoke", stageId: "stage-id", instanceId: "server", seq: 1 }) }),
    h => h.events.pagehide()
  ]) {
    const h = await stageRelay();
    h.heartbeat();
    const first = h.timer(2200);
    h.heartbeat();
    assert.notEqual(first, h.timer(2200));
    await shutdown(h);
    const off = h.posts.filter(m => m.type === "AVATAR_STAGE_PREVIEW").at(-1);
    assert.equal(off.enabled, false);
    assert.equal(off.token, "");
    assert.equal(off.stageInstance, "rig");
    assert.equal(h.timer(2200), undefined);
    h.frame();
    assert.equal(h.broadcasts.length, 1);
    assert.equal(h.broadcasts[0].type, "preview-stopped");
    assert.equal(h.broadcasts[0].token, "private-token");
  }
});

test("switching modes rotates tokens, paints black and discards delayed video decodes", async () => {
  let finish, decoded = 0, disposed = 0;
  const h = monitor(() => { decoded++; return new Promise(resolve => { finish = resolve; }); });
  const ctx = h.canvas.getContext();
  const paints = [];
  ctx.fillRect = (...args) => paints.push([ctx.fillStyle, ...args]);
  assert.equal(h.getPreviewMode(), "skeleton");
  h.start();
  assert.equal(h.setPreviewMode("video"), "video");
  assert.equal(h.messages[1].enabled, false);
  assert.equal(h.messages[2].token, "private-2");
  assert.equal(h.messages[2].previewMode, "video");
  const pending = h.send({ token: "private-2", tracking: { previewMode: "video" } });
  assert.equal(h.setPreviewMode("unknown"), "skeleton");
  assert.equal(h.messages[3].enabled, false);
  assert.equal(h.messages[4].token, "private-3");
  assert.equal(h.messages[4].previewMode, "skeleton");
  h.setPreviewMode("skeleton");
  assert.equal(h.messages.length, 5);
  assert.equal(paints.length, 3);
  assert.deepEqual(paints.at(-1), ["#000000", 0, 0, 320, 180]);
  finish({ close() { disposed++; } });
  await pending;
  await h.send({ token: "private-3", tracking: { previewMode: "video" } });
  await h.send({ token: "private-2" });
  assert.equal(decoded, 1);
  assert.equal(disposed, 1);
  assert.equal(h.draws.length, 0);
  h.stop();
});

test("camera-stopped retires video before SSE catches up without an immediate heartbeat", async () => {
  let finish, decoded = 0;
  const bitmap = new Promise(resolve => { finish = resolve; });
  const h = monitor(() => { decoded++; return bitmap; });
  h.start();
  h.setPreviewMode("video");
  const { token } = h.messages.at(-1);
  const before = h.messages.length;
  const ctx = h.canvas.getContext();
  const paints = [];
  ctx.fillRect = (...args) => paints.push([ctx.fillStyle, ...args]);
  const pending = h.send({ token, tracking: { previewMode: "video" } });

  await h.send({ type: "preview-stopped", reason: "camera-stopped", token });
  assert.equal(h.messages.length, before);
  assert.equal(h.getPreviewMode(), "skeleton");
  assert.deepEqual(h.status(), {
    enabled: true, receiving: false, reason: "camera-stopped", previewMode: "skeleton"
  });
  assert.deepEqual(paints, [["#000000", 0, 0, 320, 180]]);
  finish({ close() {} });
  await pending;
  // No mode tag, so only the retired token can block this late frame.
  await h.send({ token });
  assert.equal(decoded, 1);
  assert.equal(h.draws.length, 0);
  h.tick(900);
  assert.equal(h.messages.length, before + 1);
  assert.notEqual(h.messages.at(-1).token, token);
  assert.equal(h.messages.at(-1).previewMode, "skeleton");
  h.stop();
});

test("video never survives a stop, replacement, panic, camera exit or disconnection", async () => {
  for (const stop of [h => h.stop(), h => h.send({ type: "preview-stopped", reason: "replaced", token: "private-2" }),
    ...[{ panic: true }, { connected: false }, { cameraActive: false }].map(extra =>
      h => h.syncContext({ connected: true, cameraActive: true, ...extra }))]) {
    const h = monitor();
    h.start();
    h.setPreviewMode("video");
    await stop(h);
    assert.equal(h.getPreviewMode(), "skeleton");
    assert.equal(h.status().previewMode, "skeleton");
    assert.equal(h.timers.size, 0);
    h.stop();
  }
  const h = monitor();
  h.setPreviewMode("video");
  h.stop();
  assert.equal(h.status().previewMode, "skeleton");
});

test("relay blocks late video frames and forwards only safe preview tracking", async () => {
  const h = await stageRelay();
  h.heartbeat(undefined, true, "video");
  assert.equal(h.posts.at(-1).previewMode, "video");
  h.frame({ tracking: { previewMode: "video" } });
  h.heartbeat(undefined, true, "invalid");
  h.frame({ tracking: { previewMode: "video" } });
  assert.equal(h.broadcasts.length, 1);
  h.frame({ tracking: { landmarks: [1], pose: [2], overlayLandmarks: [3], hands: [], bytes: {}, face: true,
    activeGesture: "thumbs_up", activeGestureLabel: "\n讚", rearm: ["pose", {}], delegates: { pose: "CPU", face: [] } } });
  const tr = h.broadcasts.at(-1).tracking;
  assert.equal(tr.face, true);
  assert.equal(tr.activeGestureLabel, "讚");
  assert.deepEqual([...tr.rearm], ["pose"]);
  assert.deepEqual({ ...tr.delegates }, { pose: "CPU" });
  for (const key of ["landmarks", "pose", "hands", "overlayLandmarks", "bytes"]) assert.ok(!(key in tr));
});
