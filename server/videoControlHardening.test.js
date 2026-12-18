const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");
const {
  createDefaultShowState, applyVideoControl, applyAvatarControl, applyVideoTelemetry,
  buildStageVideoView, reconcileVideoStateWithPlaylist
} = require("./showController");

const playlist = ["a", "b"].map(filename => ({ filename, title: filename, url: "/" + filename }));
const control = (state, action, fields = {}, context) =>
  applyVideoControl(state, playlist, { action, seekTargetSec: 12, ...fields }, context);
const avatar = (state, action, enabled) => applyAvatarControl(state, { action, enabled }).showState;
const playing = control(createDefaultShowState(), "load-play").showState;
const guarded = ["play", "toggle", "load-play", "next", "prev", "seek"];

function assertStale(result) {
  assert.equal(result.ok, false);
  assert.equal(result.conflict, true);
  assert.equal(result.status, 409);
  assert.equal(result.code, "STALE_VIDEO_COMMAND");
}

for (const before of [playing, control(playing, "pause").showState, control(playing, "stop").showState]) {
  test("panic and restore invalidate commands from " + before.video.status, () => {
    const panic = avatar(before, "panic-hide");
    const restored = avatar(panic, "restore");
    for (const [prev, next] of [[before, panic], [panic, restored]]) {
      assert.equal(next.showSeq, prev.showSeq + 1);
      assert.equal(next.video.commandSeq, prev.video.commandSeq + 1);
      assert.equal(next.telemetry.commandSeq, next.video.commandSeq);
      assert.equal(next.video.seekTargetSec, null);
      assert.notEqual(next.video.status, "playing");
    }
    assert.equal(panic.video.commandType, before.video.active ? "pause" : "none");
    assert.equal(restored.video.commandType, "none");
    const context = { playbackRevision: "after" };
    const fresh = { expectedVideoCommandSeq: restored.video.commandSeq, expectedPlaybackRevision: "after" };
    for (const action of guarded) {
      if (action !== "seek") assert.match(control(panic, action).error, /緊急停止/);
      for (const expectedVideoCommandSeq of [before.video.commandSeq, panic.video.commandSeq, null, String(fresh.expectedVideoCommandSeq)]) {
        assertStale(control(restored, action, { expectedVideoCommandSeq }));
      }
      for (const expectedPlaybackRevision of ["before", "panic", null]) {
        assertStale(control(restored, action, { ...fresh, expectedPlaybackRevision }, context));
        assertStale(control({ ...restored, ...context }, action, { expectedPlaybackRevision }));
      }
      const allowed = action !== "seek" || restored.video.active;
      assert.equal(control(restored, action, fresh, context).ok, allowed);
      assert.equal(control(restored, action, fresh).ok, allowed);
      assert.equal(control(restored, action).ok, allowed);
    }
    for (const action of ["pause", "stop", "config"]) {
      for (const state of [panic, restored]) {
        const result = control(state, action, { expectedVideoCommandSeq: null, expectedPlaybackRevision: null }, context);
        assert.equal(result.ok, true);
        assert.notEqual(result.showState.video.status, "playing");
      }
    }
  });
}

test("revision precedence and enabled transitions", () => {
  const state = { ...playing, director: { playbackRevision: "old" } };
  const fields = { expectedPlaybackRevision: "now" };
  assertStale(control(state, "toggle", fields));
  assert.equal(control(state, "toggle", fields, { playbackRevision: "now" }).ok, true);
  const off = avatar(state, "set-enabled", false);
  assert.equal(off.video.status, "paused");
  assert.equal(off.video.commandSeq, state.video.commandSeq + 1);
  assert.equal(avatar(off, "set-enabled", false).video.commandSeq, off.video.commandSeq);
  assert.equal(avatar(off, "set-enabled", true).video.commandSeq, off.video.commandSeq + 1);
});

test("rejected telemetry leaves the exact original state and telemetry untouched", () => {
  function ignored(state, payload) {
    const snapshot = structuredClone(state);
    const result = applyVideoTelemetry(state, { currentTime: 100, ...payload });
    assert.equal(result.ignored, true);
    assert.equal(result.stateChanged, false);
    assert.equal(result.showState, state);
    assert.equal(result.showState.telemetry, state.telemetry);
    assert.deepEqual(state, snapshot);
  }
  for (const commandSeq of [0, 42, "invalid"]) ignored(playing, { commandSeq, ended: true });
  ignored(playing, { filename: "b" });
  const stopped = control(playing, "stop").showState;
  ignored(stopped, { ended: true });
  for (const status of ["playing", "paused", "autoplay-muted", "ended-hold"]) ignored(stopped, { status });
  const { showState } = applyVideoTelemetry(playing, { commandSeq: String(playing.video.commandSeq), currentTime: 13 });
  assert.equal(showState.telemetry.commandSeq, playing.video.commandSeq);
  assert.equal(showState.telemetry.currentTime, 13);
});

test("config preserves a pending seek until a transport boundary clears it", () => {
  const sought = control(playing, "seek").showState;
  const configured = control(sought, "config", { muted: true, endBehavior: "auto-hide" }).showState;
  for (const video of [configured.video, buildStageVideoView(configured, playlist)]) {
    assert.equal(video.commandType, "config");
    assert.equal(video.commandSeq, sought.video.commandSeq);
    assert.equal(video.seekSeq, playing.video.seekSeq + 1);
    assert.equal(video.seekTargetSec, 12);
  }
  for (const state of [control(configured, "stop").showState, avatar(configured, "panic-hide"),
    avatar(configured, "restore"), reconcileVideoStateWithPlaylist(configured, []),
    applyVideoTelemetry(configured, { ended: true }).showState]) {
    assert.equal(state.video.seekTargetSec, null);
    assert.equal(state.video.seekSeq, sought.video.seekSeq);
    assert.equal(state.telemetry.commandSeq, state.video.commandSeq);
  }
});

const source = name => fs.readFileSync(path.join(__dirname, "../product/src", name, "index.js"), "utf8");
const stage = source("lottery");
const admin = source("admin");
function fn(src, name) {
  const start = src.search(new RegExp("^(?:async )?function " + name + "\\(", "m"));
  assert.ok(start >= 0, name);
  return src.slice(start, src.indexOf("\n}", start) + 2);
}

test("frontend entry points parse as modules", () => {
  for (const input of [stage, admin]) {
    if (vm.SourceTextModule) new vm.SourceTextModule(input);
    else execFileSync(process.execPath, ["--input-type=module", "--check"], { input });
  }
});

test("capture ignores modifiers, shortcuts and takeover keys but unlocks silently during panic", () => {
  let unlocks = 0;
  const state = { videoVisible: true, latestVideoState: { muted: false } };
  const dom = { stageUnlockBtn: { blur() {} }, stageVideo: { muted: true }, lineStatus: { textContent: "" } };
  const projection = { owns: () => true, panicked: () => false, unlock: () => unlocks++ };
  const functions = ["setButtonHidden", "videoAudioAllowed", "setAutoplayMuted", "unlockStageAudio", "handleAudioUnlockGesture"];
  const gesture = vm.runInNewContext(functions.map(name => fn(stage, name)).join("\n") + "\nhandleAudioUnlockGesture", {
    state, projection, dom, document: { activeElement: null }, mcShortcut: e => e.key === "x", pendingUnlockUntil: 0, sendVideoTelemetry() {}
  });
  const key = extra => gesture({ type: "keydown", isTrusted: true, ...extra });
  for (const event of [{ key: "Shift" }, { code: "MetaLeft" }, { key: "x", shiftKey: true },
    { key: "x" }, { repeat: true }, { isComposing: true }, { keyCode: 229 }, { ctrlKey: true }]) key(event);
  state.requiresFreshUnlock = true;
  key({ key: "a" });
  assert.equal(unlocks, 0);
  gesture({ type: "pointerdown", isTrusted: true });
  assert.equal(unlocks, 1);
  projection.panicked = () => true;
  state.autoplayMuted = true;
  dom.stageVideo.muted = true;
  gesture({ type: "click", isTrusted: true });
  assert.equal(unlocks, 2);
  assert.equal(state.autoplayMuted, true);
  assert.equal(dom.stageVideo.muted, true);
});

test("finished clips stay hidden or held until a new seek, even through config", () => {
  for (const endBehavior of ["auto-hide", "hold-frame"]) {
    let plays = 0, retries = 0;
    const state = { endedVideoCommandSeq: 5, endedVideoFilename: "a", currentVideoFilename: "a",
      lastVideoCommandSeq: 5, lastVideoSeekSeq: 1, videoVisible: endBehavior === "hold-frame" };
    const video = { paused: true, getAttribute: () => "/a" };
    const noop = () => {};
    const sync = vm.runInNewContext(fn(stage, "resetEndedVideo") + "\n(" + fn(stage, "syncVideoLayer") + ")", {
      state, clearTimeout, projection: { panicked: () => false }, reportVideoEnded: () => retries++,
      dom: { stageVideo: video, videoStage: { classList: { remove: noop }, setAttribute: noop } },
      gsap: { set: noop, fromTo: noop }, isReducedMotion: noop, applyVideoLayout: noop, syncVideoMute: noop,
      attemptVideoPlay: () => plays++, sendVideoTelemetry: noop
    });
    const view = { active: true, filename: "a", url: "/a", status: "playing", endBehavior, commandSeq: 5, seekSeq: 1 };
    sync(view);
    assert.equal(state.videoVisible, endBehavior === "hold-frame");
    assert.equal(plays, 0);
    assert.equal(retries, 1);
    sync({ ...view, commandSeq: 6, seekSeq: 2, commandType: "config", seekTargetSec: 12 });
    assert.equal(video.currentTime, 12);
    assert.equal(state.lastVideoSeekSeq, 2);
    assert.equal(plays, 1);
  }
});

test("scheduled ended retry bypasses poll throttle at 1199ms and retains clip identity", async () => {
  let now = 2000, retry;
  const reports = [];
  const state = {
    endedVideoCommandSeq: 7, endedVideoFilename: "a", lastEndedRetryAt: 0,
    latestVideoState: { status: "playing", endBehavior: "auto-hide" }
  };
  const report = vm.runInNewContext("(" + fn(stage, "reportVideoEnded") + ")", {
    state, projection: { panicked: () => false }, Date: { now: () => now },
    setTimeout(callback, delay) {
      assert.equal(delay, 1200);
      retry = callback;
      return 1;
    },
    sendVideoTelemetry(payload) {
      reports.push({ ...payload });
      return reports.length > 1;
    }
  });
  await report();
  now += 1199;
  retry();
  await Promise.resolve();
  const expected = { status: "stopped", ended: true, commandSeq: 7, filename: "a" };
  assert.deepEqual(reports, [expected, expected]);
  assert.equal(state.endedReportInFlight, false);
  await report();
  assert.equal(reports.length, 2);
  state.latestVideoState = null;
  now += 1200;
  await report();
  assert.equal(reports.length, 3);
});

test("fresh Stage consumes historical seek on load and restarts an already-playing clip", () => {
  let loads = 0, plays = 0, reports = 0;
  const state = { currentVideoFilename: "", lastVideoCommandSeq: -1, lastVideoSeekSeq: 0 };
  const video = { paused: true, currentTime: 0, getAttribute: () => video.src, load: () => loads++ };
  const noop = () => {};
  const sync = vm.runInNewContext(fn(stage, "resetEndedVideo") + "\n(" + fn(stage, "syncVideoLayer") + ")", {
    state, clearTimeout, projection: { panicked: () => false },
    dom: { stageVideo: video, videoStage: { classList: { remove: noop }, setAttribute: noop } },
    gsap: { set: noop, fromTo: noop }, isReducedMotion: noop, applyVideoLayout: noop, syncVideoMute: noop,
    attemptVideoPlay() { plays++; video.paused = false; },
    sendVideoTelemetry() { reports++; }
  });
  const view = { active: true, filename: "a", url: "/a", status: "playing",
    commandSeq: 5, commandType: "config", seekSeq: 2, seekTargetSec: 12 };
  sync(view);
  assert.equal(video.src, "/a");
  assert.equal(loads, 1);
  assert.equal(state.lastVideoSeekSeq, 2);
  assert.equal(plays, 1);
  assert.equal(video.currentTime, 0);
  assert.equal(reports, 0);
  video.currentTime = 9;
  sync({ ...view, commandSeq: 6, commandType: "load-play", seekTargetSec: 0 });
  assert.equal(video.currentTime, 0);
  assert.equal(plays, 2);
  assert.equal(loads, 1);
});

test("Admin refreshes explicit transport buttons and releases replaced seek controls", () => {
  const deck = fn(admin, "renderVideosSection");
  for (const section of [deck, fn(admin, "renderLiveDock")]) {
    assert.ok(section.includes('data-cmd="${isPlaying ? "pause" : "play"}"'));
  }
  assert.match(deck, /ui\.isSeeking = false;\s+deck\.innerHTML/);
  assert.match(deck, /skipTable \|\| !tbody/);
  assert.match(fn(admin, "patchVideoTelemetryUi"), /rangeEl\.disabled\) ui\.isSeeking = false/);
  assert.match(fn(admin, "applyAdminState"), /renderVideosSection\({ skipTable: editing }\)[\s\S]*renderLiveDock\(\)[\s\S]*patchVideoTelemetryUi\(\)/);
  assert.match(admin, /Number\(tel.commandSeq\) < Number\(active.commandSeq\)/);
});

test("Admin sends guards only for transport and reconciles rejected commands", async () => {
  let body, refreshes = 0;
  const send = vm.runInNewContext(fn(admin, "videoExpectation") + "\n(" + fn(admin, "handleVideoControl") + ")", {
    ui: { state: { director: { playbackRevision: "r" }, videos: { active: { commandSeq: 3 } } } },
    apiRequest: (_, options) => {
      body = JSON.parse(options.body);
      return { httpOk: false, status: 409 };
    },
    showToast() {}, fetchAdminState({ forceRender }) { if (forceRender) refreshes++; }
  });
  for (const action of guarded) {
    await send({ action });
    assert.deepEqual(body, { action, expectedPlaybackRevision: "r", expectedVideoCommandSeq: 3 });
  }
  assert.equal(refreshes, guarded.length);
  for (const action of ["pause", "stop", "config"]) {
    await send({ action });
    assert.deepEqual(body, { action });
  }
});

test("Admin fences linked award playback and refreshes on either conflict signal", async () => {
  const state = { showSeq: 12, director: { playbackRevision: "r" }, videos: { active: { commandSeq: 0 } } };
  let body, response, refreshes = 0;
  const present = vm.runInNewContext(["awardExpectation", "videoExpectation", "handlePresentAward"]
    .map(name => fn(admin, name)).join("\n") + "\nhandlePresentAward", {
    ui: { state },
    apiRequest(url, options) {
      assert.equal(url, "/api/admin/awards/present");
      body = JSON.parse(options.body);
      return response;
    },
    showToast() {}, fetchAdminState({ forceRender }) { if (forceRender) refreshes++; }
  });
  response = { status: 409 };
  await present({ sectionId: "A1", playLinkedVideo: true });
  assert.equal(body.expectedShowSeq, 12);
  assert.equal(body.expectedPlaybackRevision, "r");
  assert.equal(body.expectedVideoCommandSeq, 0);
  assert.equal(refreshes, 1);
  response = { status: 400, data: { code: "STALE_VIDEO_COMMAND" } };
  state.videos.active = null;
  state.director = null;
  await present({ sectionId: "A1" });
  assert.equal(body.expectedPlaybackRevision, null);
  assert.ok(!Object.hasOwn(body, "expectedVideoCommandSeq"));
  assert.equal(refreshes, 2);
});

test("deadlines stay active while a response body stalls", async () => {
  const sandbox = {
    AbortController, setTimeout, clearTimeout,
    fetch: async (_, { signal }) => ({
      ok: true, headers: { get: () => "application/json" },
      json: () => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
    })
  };
  const stageClientSeams = fs.readFileSync(path.join(__dirname, "../product/src/lottery/stageClientSeams.cjs"), "utf8");
  const get = vm.runInNewContext(fn(stageClientSeams, "fetchJson") + "\n(" + fn(stage, "getJson") + ")", sandbox);
  await assert.rejects(get("/", { timeoutMs: 5 }), { code: "REQUEST_TIMEOUT" });
  const request = vm.runInNewContext("(" + fn(admin, "apiRequest") + ")", sandbox);
  const result = await request("/", { timeoutMs: 5 });
  assert.equal(result.timedOut, true);
  assert.equal(result.status, 0);
  assert.match(fn(admin, "handleAvatarPrebake"), /timeoutMs: 180000/);
  assert.match(fn(stage, "sendVideoTelemetry"), /6000/);
  assert.match(stage, /projection\.panic\([\s\S]*?timeoutMs: 6000/);
});

test("reveal SFX respect effective stage and video suppression", () => {
  const sfx = fn(stage, "triggerStageSfx");
  for (const guard of ["projection.panicked()", "getEffectiveAvatarStageState(state.machine)",
    "stageState.avatar?.suppressedByVideo", "state.latestVideoState?.active", '["video", "human"]']) {
    assert.ok(sfx.includes(guard));
  }
});
