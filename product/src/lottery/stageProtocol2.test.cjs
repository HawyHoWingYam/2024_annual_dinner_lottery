const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { resolveAvatarStageViewModel, STAGE_PHASES, resolveKeyAction, shouldSwallowKey } = require("./stageStateMachine.cjs");

test("interactive controls keep native keys unless the draw lock owns them", () => {
  for (const phase of [STAGE_PHASES.STANDBY, STAGE_PHASES.HOLDING, STAGE_PHASES.DRAWING, STAGE_PHASES.ANIMATING]) {
    for (const stageMode of ["lottery", "award"]) {
      for (const videoFullscreen of [false, true]) {
        const context = { stageMode, videoFullscreen };
        const locked = { ...context, drawKeyLocked: true };
        for (const code of ["Space", "Enter", "Escape", "ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown"]) {
          const key = { code, isInteractiveTarget: true };
          assert.equal(resolveKeyAction(phase, key, context), "ignore");
          assert.equal(shouldSwallowKey(phase, key, context), false);
          assert.equal(shouldSwallowKey(phase, key, locked), true);
        }
        assert.equal(shouldSwallowKey(phase, { code: "KeyX", shiftKey: true, isInteractiveTarget: true }, locked), false);
      }
    }
  }
});

const defaultUrl = "http://127.0.0.1:5173/?mode=pet&character=onigiri_mc&stage=1&externalAudio=1&role=stage_primary";

function avatarView(avatar) {
  return resolveAvatarStageViewModel({
    stageState: { avatar: { enabled: true, online: true, ...avatar }, video: { active: false } }
  });
}

test("missing and null Studio URLs default to Protocol 2 standby", () => {
  for (const avatar of [{}, { embedUrl: undefined }, { embedUrl: null }]) {
    const view = avatarView(avatar);
    assert.equal(view.embedUrl, defaultUrl);
    assert.equal(view.shouldMountIframe, true);
    assert.equal(view.visible, true);
    assert.equal(view.pauseRender, false);
    assert.equal(view.slot, "standby");
  }
});

test("S09 blank Studio URLs prevent mounting even with manual standby", () => {
  for (const embedUrl of ["", "   "]) {
    for (const override of [{}, { mode: "manual", slotOverride: "standby" }]) {
      assert.deepEqual(avatarView({ embedUrl, ...override, speakingText: "hello", activeAwardHighlightIndex: 2 }), {
        embedUrl: "", shouldMountIframe: false, visible: false, pauseRender: true,
        slot: "hidden", speakingText: "", activeAwardHighlightIndex: -1
      });
    }
  }
});

test("explicit Studio URL keeps its query after trimming", () => {
  const url = defaultUrl + "&inference=cpu";
  assert.equal(avatarView({ embedUrl: "  " + url + " " }).embedUrl, url);
});

const source = fs.readFileSync(require.resolve("./projection.js"), "utf8")
  .replace(/^import .*createMcAudio.*$/m, "")
  .replace("export function createProjection", "function createProjection");

const noop = () => {};

function eventTarget() {
  const listeners = new EventEmitter();
  return {
    addEventListener: listeners.on.bind(listeners),
    removeEventListener: listeners.off.bind(listeners),
    emit: listeners.emit.bind(listeners),
    remaining: () => listeners.eventNames().reduce((sum, name) => sum + listeners.listenerCount(name), 0)
  };
}

async function mountedProjection({ realMeter = false, ready = true, route = noop, now = () => 100 } = {}) {
  const events = [];
  const window = eventTarget();
  const document = eventTarget();
  const mediaDevices = eventTarget();
  mediaDevices.enumerateDevices = async () => [];
  const stream = eventTarget();
  const timers = new Set();
  function schedule(kind) {
    return (callback, delay) => {
      const handle = { kind, callback, delay };
      timers.add(handle);
      return handle;
    };
  }
  const clear = kind => handle => {
    if (handle?.kind === kind) timers.delete(handle);
  };
  const cleanup = [];
  const channel = {
    postMessage: message => cleanup.push([message.type, message.token, message.reason]),
    close() {
      assert.equal(this.onmessage, null);
      cleanup.push("close");
    }
  };
  const iframe = {
    ...eventTarget(),
    contentWindow: {
      postMessage(message) {
        if (message.type === "AVATAR_STAGE_STOP") events.push(message);
      }
    }
  };
  const lease = { primary: true, instanceId: "server", seq: 0, leaseMs: 5000 };
  let presenceStats;
  async function drainPresence() {
    const timer = [...timers].find(t => t.kind === "timeout" && t.delay === 36);
    assert.ok(timer, "expected a pending announce timer");
    timers.delete(timer);
    presenceStats = undefined;
    await timer.callback();
    assert.ok(presenceStats, "expected fresh presence stats");
    return presenceStats;
  }
  const createProjection = vm.runInNewContext(source + "\ncreateProjection", {
    require: id => id === "./frameMeter.cjs" && !realMeter
      ? { frameMeter: () => () => cleanup.push("meter") } : require(id),
    createMcAudio: () => ({
      route,
      active: () => null, quiet: () => true, hide: noop, cut: noop,
      panicCut: () => events.push("panicCut")
    }),
    window, document, navigator: { mediaDevices }, location: { search: "" },
    crypto: { randomUUID: () => "stage" }, performance: { now, getEntriesByType: () => [] },
    URL, URLSearchParams, AbortController, AbortSignal: { timeout: noop },
    BroadcastChannel: class { constructor() { return channel; } },
    fetch: async (url, options) => {
      if (url === "/api/stage/presence") presenceStats = JSON.parse(options.body).stats;
      return { ok: true, json: async () => lease };
    },
    // Drive events directly without scheduling heartbeats or renderer retries.
    setInterval: schedule("interval"), clearInterval: clear("interval"),
    setTimeout: schedule("timeout"), clearTimeout: clear("timeout"),
    requestAnimationFrame: schedule("frame"), cancelAnimationFrame: clear("frame")
  });
  const projection = createProjection({
    iframe, phase: () => "standby", onOwner: noop, onRefresh: noop, onRig: noop,
    onPanic() {
      events.push("onPanic");
      projection.embed("");
    }
  });
  projection.connect(stream);
  stream.emit("connected");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(projection.owns(), true);
  projection.sync({ avatar: { enabled: true }, showSeq: 1 });
  projection.embed(defaultUrl);
  iframe.emit("load");
  function studioMessage(type, status, extra = {}) {
    window.emit("message", {
      source: iframe.contentWindow, origin: new URL(defaultUrl).origin,
      data: {
        ...extra, type, status, protocol: 2, role: "stage_primary",
        characterId: "onigiri_mc", externalAudio: true, stageInstance: "studio"
      }
    });
  }
  if (ready) studioMessage("AVATAR_STAGE_READY");
  let seq = 0;
  function send(message) {
    stream.emit("mc", { data: JSON.stringify({
      stageId: projection.stageId, instanceId: lease.instanceId, seq: ++seq, showSeq: 2, ...message
    }) });
  }
  return { projection, events, send, iframe, window, document, mediaDevices, stream, timers, cleanup, channel, studioMessage, drainPresence };
}

test("device refresh pairs local outputs with Studio camera IDs and retains both selections", async () => {
  const stage = await mountedProjection();
  const camera = { kind: "videoinput", id: "studio", label: "Camera" };
  stage.studioMessage("AVATAR_STAGE_STATUS", "camera-devices", { devices: [camera] });
  stage.mediaDevices.enumerateDevices = async () => [
    { kind: "audiooutput", deviceId: "pa", label: "PA" },
    { kind: "videoinput", deviceId: "different-origin", label: "Camera" },
    { kind: "unknown", deviceId: "other" }
  ];
  stage.send({ type: "operator", action: "refresh-devices" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual((await stage.drainPresence()).devices, [
    { kind: "audiooutput", id: "pa", label: "PA" }, camera
  ]);
  stage.send({ type: "operator", action: "set-devices", output: "pa", camera: "studio" });
  await new Promise(resolve => setImmediate(resolve));
  const stats = await stage.drainPresence();
  assert.deepEqual(stats.selected, { output: "pa", camera: "studio" });
  assert.equal(stats.output, "PA");
});

async function setDevicesWarning(stage) {
  stage.send({ type: "operator", action: "set-devices", output: "pa" });
  await new Promise(resolve => setImmediate(resolve));
  return (await stage.drainPresence()).warning;
}

test("set-devices translates browser routing errors by name", async () => {
  for (const [name, message, expected] of [
    ["NotAllowedError", "Permission denied", "未授權切換播音輸出裝置，請在主投影核對瀏覽器權限"],
    ["NotFoundError", "Requested device not found", "找不到所選播音輸出裝置，請重新掃描裝置"],
    ["NotReadableError", "Device busy", "無法啟用所選播音輸出裝置，請檢查是否被其他程式佔用"],
    ["AbortError", "Operation aborted", "切換播音輸出裝置已中斷，請再試一次"],
    ["InvalidStateError", "Invalid state", "播音輸出裝置狀態未就緒，請先在主投影啟用音訊再重試"]
  ]) {
    const stage = await mountedProjection({ async route() { throw new DOMException(message, name); } });
    const warning = await setDevicesWarning(stage);
    assert.equal(warning, expected, name);
    assert.doesNotMatch(warning, /[a-z]/i);
  }
});

test("set-devices preserves local audio guidance", async () => {
  for (const message of ["請先喺主投影按一下啟用音訊", "此瀏覽器只支援系統預設輸出"]) {
    const stage = await mountedProjection({ async route() { throw new Error(message); } });
    assert.equal(await setDevicesWarning(stage), message);
  }
});

test("set-devices uses safe fallback for unknown errors and clears it on success", async () => {
  for (const err of [new Error("Unknown Chromium sink failure"), new DOMException("Oops", "UnknownError"), null, undefined, {}]) {
    let fail = true;
    const stage = await mountedProjection({ async route() { if (fail) throw err; } });
    assert.equal(await setDevicesWarning(stage), "切換播音輸出裝置失敗，請核對裝置及權限");
    fail = false;
    assert.equal(await setDevicesWarning(stage), "");
  }
});

async function checkNotReady(status, detail, warning) {
  const stage = await mountedProjection();
  stage.studioMessage("AVATAR_STAGE_NOT_READY", status, { detail });
  const stats = await stage.drainPresence();
  assert.equal(stats.rigReady, false);
  assert.equal(stats.warning, warning, status + " / " + String(detail));
}

test("NOT_READY distinguishes renderer interruption and reload from generic failure", async () => {
  await checkNotReady("context-lost", undefined, "角色畫面中斷，等候首幀");
  await checkNotReady("unloading", undefined, "角色重新載入，等候首幀");
  await checkNotReady("registration-reconnecting", undefined, "角色載入失敗");
});

test("registration reconnect and recovery keep the renderer running", async () => {
  const stage = await mountedProjection();
  for (const status of ["ready", "registration-restored"]) {
    stage.studioMessage("AVATAR_STAGE_STATUS", "registration-reconnecting", { detail: "attempt-1" });
    const reconnecting = await stage.drainPresence();
    assert.equal(reconnecting.warning, "角色連線中斷，正在自動重連");
    assert.equal(reconnecting.rigReady, true);
    stage.studioMessage("AVATAR_STAGE_STATUS", status);
    const recovered = await stage.drainPresence();
    assert.equal(recovered.warning, "");
    assert.equal(recovered.rigReady, true);
    assert.equal(stage.events.some(event => event.type === "AVATAR_STAGE_STOP"), false);
  }
});

test("ready status preserves unrelated renderer failures", async () => {
  const stage = await mountedProjection();
  stage.studioMessage("AVATAR_STAGE_NOT_READY", "error", { detail: "duplicate-primary" });
  stage.studioMessage("AVATAR_STAGE_STATUS", "ready");
  const stats = await stage.drainPresence();
  assert.equal(stats.warning, "角色載入失敗（duplicate-primary）");
  assert.equal(stats.rigReady, false);
});

test("registration loss escalates a reconnect warning to renderer failure", async () => {
  const stage = await mountedProjection();
  stage.studioMessage("AVATAR_STAGE_STATUS", "registration-reconnecting");
  assert.equal((await stage.drainPresence()).rigReady, true);
  stage.studioMessage("AVATAR_STAGE_NOT_READY", "error", { detail: "registration-lost" });
  const stats = await stage.drainPresence();
  assert.equal(stats.rigReady, false);
  assert.equal(stats.warning, "角色載入失敗（registration-lost）");
});

test("presence preserves Studio error codes through the 40-character limit", async () => {
  for (const detail of ["duplicate-primary", "registration-lost", "registration-failed",
    "rig-timeout", "render-failed", "rig-load-failed", "unknown-character", "a".repeat(40)]) {
    await checkNotReady("error", detail, "角色載入失敗（" + detail + "）");
  }
});

test("presence omits invalid error details and details on unknown statuses", async () => {
  for (const detail of ["", "a".repeat(41), "<script>x</script>", "UPPER-CASE", "under_score",
    "bad · sep", "bad space", "code1", null, undefined, 123, {}]) {
    await checkNotReady("error", detail, "角色載入失敗");
  }
  await checkNotReady("unknown", "duplicate-primary", "角色載入失敗");
});

test("presence combines hidden tab and rig warnings, then clears on visible READY", async () => {
  const stage = await mountedProjection();
  stage.document.hidden = true;
  stage.studioMessage("AVATAR_STAGE_NOT_READY", "error", { detail: "duplicate-primary" });
  const failed = await stage.drainPresence();
  assert.equal(failed.rigReady, false);
  assert.equal(failed.warning, "主投影分頁已隱藏，請切回舞台畫面 · 角色載入失敗（duplicate-primary）");
  stage.document.hidden = false;
  stage.studioMessage("AVATAR_STAGE_READY");
  const recovered = await stage.drainPresence();
  assert.equal(recovered.rigReady, true);
  assert.equal(recovered.warning, "");
});

for (const reason of ["pagehide", "manual"]) {
  test(reason + " releases projection resources exactly once", async () => {
    const stage = await mountedProjection();
    const { projection, window, document, iframe, mediaDevices, stream, timers, channel, cleanup } = stage;
    const other = eventTarget();
    projection.connect(other);
    const targets = [window, document, iframe, mediaDevices, stream, other];
    assert.deepEqual(targets.map(target => target.remaining()), [2, 1, 1, 1, 3, 3]);
    const preview = reason === "pagehide";
    if (preview) {
      stage.studioMessage("AVATAR_STAGE_STATUS", "camera-started");
      channel.onmessage({ data: { type: "preview-heartbeat", enabled: true, token: "preview1" } });
    } else {
      stage.send({ type: "operator", action: "preload-tracking" });
    }
    stage.send({ type: "play", page: 3 });
    const delays = kind => [...timers].filter(t => t.kind === kind).map(t => t.delay).sort((a, b) => a - b);
    assert.deepEqual(delays("interval"), [250]);
    assert.deepEqual(delays("timeout"), preview ? [36, 2200, 2500, 4650] : [36, 2500, 4650, 20000]);
    if (preview) window.emit("pagehide");
    else projection.destroy(reason);
    const expected = preview ? [["preview-stopped", "preview1", reason], "meter", "close"] : ["meter", "close"];
    function assertReleased() {
      assert.equal(projection.owns(), false);
      assert.equal(timers.size, 0);
      assert.deepEqual(cleanup, expected);
      assert.equal(channel.onmessage, null);
      for (const target of targets) assert.equal(target.remaining(), 0);
    }
    assertReleased();
    projection.destroy();
    projection.connect(other);
    assertReleased();
  });
}

test("destroy ends the local panic wait without aborting the server request", async () => {
  const { projection, timers } = await mountedProjection();
  let signal;
  const pending = projection.panic(requestSignal => {
    signal = requestSignal;
    return new Promise(noop);
  });
  assert.ok([...timers].some(t => t.delay === 4500));
  projection.destroy();
  assert.equal(timers.size, 0);
  await pending;
  assert.equal(signal.aborted, false);
});

test("destroy cancels the pending iframe probe and the real meter without a disposer", async () => {
  const { projection, timers, document } = await mountedProjection({ realMeter: true, ready: false });
  assert.equal(document.remaining(), 2);
  const frame = [...timers].find(t => t.kind === "frame");
  assert.ok(frame);
  assert.ok([...timers].some(t => t.delay === 3700));
  projection.destroy();
  assert.equal(document.remaining(), 0);
  assert.equal(timers.size, 0);
  frame.callback(100);
  assert.equal(timers.size, 0);
});

for (const [name, trigger] of [
  ["local panic", ({ projection }) => projection.panic()],
  ["disabled snapshot", ({ projection }) => projection.sync({ avatar: { enabled: false }, showSeq: 2 })],
  ["SSE panic", ({ send }) => send({ type: "stop", panic: true })]
]) {
  test(name + " posts panic stop before synchronous iframe teardown", async () => {
    const stage = await mountedProjection();
    const result = trigger(stage);
    const [cut, stop, callback] = stage.events;
    assert.equal(stage.events.length, 3);
    assert.equal(cut, "panicCut");
    assert.equal(stop.type, "AVATAR_STAGE_STOP");
    assert.equal(stop.stopCamera, true);
    assert.equal(stop.panic, true);
    assert.equal(stop.stageInstance, "studio");
    assert.equal(callback, "onPanic");
    assert.equal(stage.iframe.src, "about:blank");
    await result;
  });
}

for (const [name, message, stopCamera] of [
  ["ordinary SSE stop", { type: "stop", panic: false }, false],
  ["noRig", { type: "config", config: { noRig: true } }, true],
  ["lease revocation", { type: "revoke" }, true]
]) {
  test(name + " omits the panic flag", async () => {
    const { events, send } = await mountedProjection();
    send(message);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "AVATAR_STAGE_STOP");
    assert.equal(events[0].stopCamera, stopCamera);
    assert.equal(Object.hasOwn(events[0], "panic"), false);
  });
}

test("tracking only forwards bounded scalars, expires stalled cues and clears on camera loss", async () => {
  let time = 100;
  const h = await mountedProjection({ now: () => time });
  const status = (status, tracking) => h.studioMessage("AVATAR_STAGE_STATUS", status, { tracking });
  const sample = { activeGesture: "wave", activeGestureLabel: "揮\0手", activeFaceCue: "wink",
    activeFaceCueLabel: "a".repeat(60), autoGestureSwap: false, micLocked: true, previewMode: "video",
    fps: [12345], frameAgeMs: 16, hands: [12345], bytes: [12345], landmarks: [12345], overlayLandmarks: [12345] };
  status("camera-started");
  status("tracking", sample);
  const stats = await h.drainPresence();
  assert.equal(stats.activeGestureLabel, "揮手");
  assert.equal(stats.activeFaceCueLabel.length, 48);
  assert.equal(stats.autoGestureSwap, false);
  assert.equal(stats.micLocked, true);
  assert.equal(stats.previewMode, "video");
  assert.doesNotMatch(JSON.stringify(stats), /12345|landmarks|bytes/);
  time += 2501;
  h.studioMessage("AVATAR_STAGE_STATUS", "camera-devices", { devices: [] });
  assert.equal((await h.drainPresence()).activeGesture, "");
  for (const extra of [{ frameAgeMs: 1501 }, { active: false }, { activeGesture: "?", activeFaceCue: "bad id" }]) {
    status("tracking", sample);
    status("tracking", { ...sample, ...extra });
    const stale = await h.drainPresence();
    assert.equal(stale.activeGestureLabel, "");
    assert.equal(stale.activeFaceCue, "");
  }
  status("camera-error", sample);
  const stopped = await h.drainPresence();
  assert.equal(stopped.previewMode, "");
  assert.equal(stopped.activeGesture, "");
  assert.equal(stopped.micLocked, undefined);
});

test("late tracking after renderer loss cannot repopulate cleared telemetry", async () => {
  const stage = await mountedProjection();
  const tracking = { activeFaceCue: "wink", activeFaceCueLabel: "眨眼", previewMode: "video", micLocked: true };
  stage.studioMessage("AVATAR_STAGE_STATUS", "camera-started", { tracking });
  assert.equal((await stage.drainPresence()).activeFaceCue, "wink");
  stage.studioMessage("AVATAR_STAGE_NOT_READY", "context-lost");
  stage.studioMessage("AVATAR_STAGE_STATUS", "camera-started", { tracking });
  const lost = await stage.drainPresence();
  assert.equal(lost.cameraActive, false);
  assert.equal(lost.previewMode, "");
  assert.equal(lost.activeFaceCue, "");
  assert.equal(lost.micLocked, undefined);
});
