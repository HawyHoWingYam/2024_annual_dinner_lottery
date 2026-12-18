const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");

// Run the entry points' own functions with small browser substitutes, without booting either app.
function entry(name) {
  const filename = join(__dirname, "..", name, "index.js");
  const source = readFileSync(filename, "utf8").replace(/\r\n/g, "\n");
  // Top-level declarations and their closing braces start in column one.
  const functions = new Map();
  for (const match of source.matchAll(/^(?:async )?function (\w+)\(/gm)) {
    const end = source.indexOf("\n}", match.index);
    assert.notEqual(end, -1, match[1]);
    functions.set(match[1], source.slice(match.index, end + 2));
  }
  function load(names, globals, extra = "") {
    const body = names.map(name => functions.get(name)).join("\n");
    return Function(...Object.keys(globals), `"use strict";\n${body}\nreturn {${names.join(",")}${extra}};`)(...Object.values(globals));
  }
  return { source, functions, load };
}

const stage = entry("lottery");
const admin = entry("admin");

test("Node parses both entry points as ES modules", () => {
  for (const { source } of [stage, admin]) {
    execFileSync(process.execPath, ["--input-type=module", "--check"], { input: source });
  }
});

test("F03 hides and blurs focused controls and classifies keyboard targets", () => {
  const document = { body: {}, documentElement: {} };
  const { setButtonHidden } = stage.load(["setButtonHidden"], { document });
  for (const id of ["stageUnlockBtn", "stageTakeoverBtn"]) {
    let blurred = 0;
    const btn = { id, blur() { blurred++; } };
    document.activeElement = btn;
    setButtonHidden(btn, false);
    assert.equal(btn.hidden, false);
    assert.equal(blurred, 0);
    setButtonHidden(btn, 1);
    assert.equal(btn.hidden, true);
    document.activeElement = document.body;
    setButtonHidden(btn, true);
    assert.equal(blurred, 1);
  }
  assert.doesNotMatch(stage.source, /dom\.stageUnlockBtn\.hidden\s*=/);
  assert.match(stage.functions.get("updateTakeoverButton"), /setButtonHidden\(btn, true\)/);
  const handler = stage.functions.get("bindEvents");
  const code = handler.slice(handler.indexOf("const activeElement = document.activeElement"), handler.indexOf("const keyContext ="));
  const classify = Function("document", "event", code + "\nreturn keyInfo;");
  for (const tagName of ["BUTTON", "A", "SUMMARY", "DIV", "INPUT"]) {
    document.activeElement = { tagName };
    const info = classify(document, {});
    assert.equal(info.isInteractiveTarget, ["BUTTON", "A", "SUMMARY"].includes(tagName));
    assert.equal(info.isEditableTarget, tagName === "INPUT");
  }
  for (const el of [document.body, document.documentElement, {}]) {
    document.activeElement = Object.assign(el, { getAttribute: key => key === "role" ? "button" : null });
    assert.equal(classify(document, {}).isInteractiveTarget, el !== document.body && el !== document.documentElement);
  }
});

test("#329 connection retry reloads via a click listener only", async () => {
  assert.doesNotMatch(stage.source, /\bonclick\s*=/i);
  let click;
  let reloads = 0;
  const shell = { querySelector: id => id === "#connectionReloadBtn" ? {
    addEventListener(type, fn) { assert.equal(type, "click"); click = fn; }
  } : {} };
  const { initialize } = stage.load(["initialize"], {
    preloadWorkerSprites() { throw Error("offline"); },
    document: { querySelector: () => shell }, window: { location: { reload() { reloads++; } } }
  });
  await initialize();
  assert.match(shell.innerHTML, /id="connectionReloadBtn"/);
  assert.equal(reloads, 0);
  click();
  assert.equal(reloads, 1);
});

for (const [app, name, owner, bind, schedule] of [
  [stage, "Stage", "state", "bindEvents", "scheduleStagePoll"],
  [admin, "Admin", "ui", "init", "scheduleNextPoll"]
]) {
  test(name + " pagehide closes the stream, cancels timers and prevents poll rearming", () => {
    const teardown = "teardown" + name + "Resources";
    assert.ok(app.functions.get(bind).includes(`window.addEventListener("pagehide", ${teardown})`));
    const intervals = app === stage ? ["avatarGazeTimer", "telemetryTimer"] : [];
    const timeouts = app === stage ? ["pollTimer", "endedRetryTimer", "lockoutTimer", "toastTimer"] : ["pollTimer"];
    let closed = 0;
    const state = { eventSource: { close() { closed++; } } };
    for (const key of [...intervals, ...timeouts]) state[key] = key;
    const cleared = [];
    const clearTimeout = key => cleared.push("timeout:" + key);
    const api = app.load([teardown, schedule], {
      [owner]: state, clearTimeout, clearInterval: key => cleared.push("interval:" + key),
      setTimeout: assert.fail, window: { clearTimeout, setTimeout: assert.fail }
    });
    api[teardown]();
    api[schedule]();
    assert.equal(closed, 1);
    assert.equal(state.tornDown, true);
    assert.equal(state.eventSource, null);
    for (const key of [...intervals, ...timeouts]) assert.equal(state[key], null);
    assert.deepEqual(cleared.sort(), [...intervals.map(k => "interval:" + k), ...timeouts.map(k => "timeout:" + k)].sort());
  });
}

test("#352 hidden scene retries and zero queue spacing yields a finite exit", () => {
  const scene = { clientWidth: 0 };
  const worker = { getBoundingClientRect: () => ({ width: 10 }), classList: { add() {}, remove() {} } };
  const state = { workers: [worker, worker], currentRack: {}, restockCycles: 0 };
  let duration;
  const { runRestockCycle } = stage.load(["runRestockCycle"], {
    state, dom: { workerLine: { closest: () => scene }, lineStatus: {} },
    isRestockPausedByOverlay: () => false, getWorkerFrames: () => ({ put: [1], holding: [1], waveExit: [1] }),
    WALK_FRAME_RATE: 10, workerQueueX: () => 0, setWorkerFrame() {}, createQueuedWorker: () => worker,
    frameUpdater() {}, createWorkerExit(w, x, seconds) { duration = seconds; },
    gsap: { delayedCall: (delay, fn) => ({ delay, fn }), set() {},
      timeline: () => ({ to() {}, call(fn) { fn(); return this; } }) }
  });
  runRestockCycle();
  assert.equal(state.workersNeedResize, true);
  assert.deepEqual(state.restockTimeline, { delay: 0.5, fn: runRestockCycle });
  scene.clientWidth = 100;
  state.restockTimeline.fn();
  assert.ok(Number.isFinite(duration) && duration > 0);
});

test("audio unlock ignores guarded keys and respects video audio permission", () => {
  for (const allowed of [false, true]) {
    let unlocks = 0;
    const state = { videoVisible: true, latestVideoState: { muted: false, volume: 0.6 } };
    const dom = { stageUnlockBtn: {}, lineStatus: { textContent: "" }, stageVideo: { muted: true } };
    const { handleAudioUnlockGesture } = stage.load(["handleAudioUnlockGesture", "unlockStageAudio"], {
      state, dom, pendingUnlockUntil: 0,
      projection: { panicked: () => false, owns: () => true, unlock() { unlocks++; } },
      mcShortcut: event => event.key === "x",
      videoAudioAllowed: () => allowed,
      setAutoplayMuted() {}, sendVideoTelemetry() {}
    });
    const key = { type: "keydown", isTrusted: true, key: "Enter", code: "Enter", target: {} };
    for (const guard of [
      { key: "Shift" }, { code: "ControlLeft" }, { shiftKey: true }, { ctrlKey: true },
      { altKey: true }, { metaKey: true }, { key: "x" }, { repeat: true }, { isComposing: true }
    ]) {
      handleAudioUnlockGesture({ ...key, ...guard });
      assert.equal(unlocks, 0, JSON.stringify(guard));
    }
    state.requiresFreshUnlock = true;
    handleAudioUnlockGesture(key);
    assert.equal(unlocks, 0);
    state.requiresFreshUnlock = false;
    handleAudioUnlockGesture(key);
    assert.equal(unlocks, 1);
    assert.equal(dom.stageVideo.muted, !allowed);
    if (allowed) assert.equal(dom.stageVideo.volume, 0.6);
  }
});

test("F06 clear presented checks count, confirmation, mutation locks and cleanup", async () => {
  const awards = { presentedSectionIds: [], presentedIds: ["old"] };
  const ui = { state: { awards } };
  const btn = {};
  const calls = [];
  const prompts = [];
  let toast, refresh = 0, answer = false;
  const { handleClearPresentedAwards: clear } = admin.load(["handleClearPresentedAwards"], {
    ui, document: { getElementById: id => id === "btn-clear-presented" && btn },
    showToast(...args) { toast = args; }, openConfirmModal(opts) { prompts.push(opts); return answer; },
    fetchAdminState() { refresh++; },
    apiRequest(...args) {
      assert.ok(ui.isMutating && ui.clearPresentedSubmitting && btn.disabled);
      calls.push(args);
      return { networkError: "offline" };
    }
  });
  await clear();
  assert.deepEqual(toast, ["目前沒有「已頒發」標記", "info", 2200]);
  assert.equal(prompts.length, 0);
  awards.presentedSectionIds = ["a", "b"];
  for (const key of ["clearPresentedSubmitting", "isMutating", "confirmModal"]) {
    ui[key] = true;
    await clear();
    ui[key] = false;
  }
  assert.equal(prompts.length, 0);
  await clear();
  assert.equal(prompts[0].variant, "danger");
  assert.equal(prompts[0].kind, "clear-presented");
  assert.match(prompts[0].message, /2 個/);
  assert.equal(calls.length, 0);
  answer = true;
  const pending = clear();
  ui.isMutating = true;
  await pending;
  ui.isMutating = false;
  await Promise.all([clear(), clear()]);
  assert.deepEqual(calls, [["/api/admin/awards/clear-presented", { method: "POST", body: "{}" }]]);
  assert.equal(refresh, 1);
  assert.deepEqual([ui.clearPresentedSubmitting, ui.isMutating, btn.disabled], [false, false, false]);
});

function modalFixture() {
  const ui = { state: { records: [{ recordId: 1, status: "VALID" }] } };
  const nodes = {};
  const background = [{}, {}, {}];
  const document = {
    getElementById: id => nodes[id],
    querySelectorAll(selector) {
      assert.equal(selector, "header.admin-header, main.admin-shell, #live-dock");
      return background;
    }
  };
  class HTMLElement {
    constructor(id) {
      nodes[id] = this;
      this.id = id;
      this.isConnected = true;
      this.dataset = {};
    }
    closest() { return null; }
    focus() {
      assert.ok(background.every(el => el.inert === this.id.includes("-modal-")), this.id);
      document.activeElement = this;
    }
  }
  document.activeElement = new HTMLElement("trigger");
  new HTMLElement("record-search");
  for (const id of ["void-modal", "confirm-modal"]) {
    const modal = new HTMLElement(id);
    modal.hidden = true;
    const buttons = [{ disabled: true }, new HTMLElement(id + "-cancel"), new HTMLElement(id + "-confirm"),
      { hidden: true }, { closest: () => modal }];
    modal.querySelectorAll = () => buttons;
  }
  const listener = admin.functions.get("bindEvents").match(/document.addEventListener\("keydown", (event => \{[\s\S]*?\n  \})\);/)[1];
  const api = admin.load(["openVoidModal", "closeVoidModal", "getActiveModal", "getModalFocusableElements",
    "setAdminBackgroundInert", "openConfirmModal", "closeConfirmModal", "handleConfirmModalProceed", "renderConfirmModalStep"],
    { ui, document, HTMLElement, editExpectation: () => ({}) }, ",keydown:" + listener);
  function key(key, shiftKey = false) {
    let prevented = false;
    api.keydown({ key, shiftKey, preventDefault() { prevented = true; } });
    return prevented;
  }
  return { api, nodes, document, ui, key, background };
}

test("F07 void opens on Cancel and restores focus after releasing inert, with search fallback", () => {
  const { api, nodes, document, ui, key } = modalFixture();
  api.openVoidModal(1);
  assert.equal(document.activeElement, nodes["void-modal-cancel"]);
  assert.equal(key("Tab", true), true);
  assert.equal(document.activeElement, nodes["void-modal-confirm"]);
  ui.voidSubmitting = true;
  api.closeVoidModal();
  assert.equal(nodes["void-modal"].hidden, false);
  ui.voidSubmitting = false;
  key("Escape");
  assert.equal(document.activeElement, nodes.trigger);
  assert.equal(ui.voidPreviousFocus, null);
  api.openVoidModal(1);
  nodes.trigger.isConnected = false;
  api.closeVoidModal();
  assert.equal(document.activeElement, nodes["record-search"]);
});

test("F08 Tab wraps only inside modals and reset keeps background inert through step two", async () => {
  const { api, nodes, document, key, background } = modalFixture();
  assert.equal(key("Tab"), false);
  assert.equal(key("Escape"), false);
  assert.equal(document.activeElement, nodes.trigger);
  const result = api.openConfirmModal({ kind: "reset", steps: [{}, {}] });
  const first = nodes["confirm-modal-cancel"];
  const last = nodes["confirm-modal-confirm"];
  assert.equal(document.activeElement, first);
  assert.equal(key("Tab"), false);
  assert.equal(key("Tab", true), true);
  assert.equal(document.activeElement, last);
  assert.equal(key("Tab"), true);
  assert.equal(document.activeElement, first);
  for (const shift of [false, true]) {
    document.activeElement = nodes.trigger;
    assert.equal(key("Tab", shift), true);
    assert.equal(document.activeElement, shift ? last : first);
  }
  api.handleConfirmModalProceed();
  assert.deepEqual(nodes["confirm-modal"].dataset, { confirmKind: "reset", confirmStep: "2" });
  assert.ok(background.every(el => el.inert));
  api.handleConfirmModalProceed();
  assert.equal(await result, true);
  assert.equal(document.activeElement, nodes.trigger);
  const cancel = api.openConfirmModal();
  key("Escape");
  assert.equal(await cancel, false);
  assert.equal(document.activeElement, nodes.trigger);
});

test("F12 visual clock ticks without repeating live status until state or version changes", () => {
  const shell = admin.functions.get("mountShell");
  assert.doesNotMatch(shell.match(/<div id="sync-pill"[^>]*>/)[0], /aria-live/);
  assert.match(shell, /id="sync-live-status" class="sr-only" role="status" aria-live="polite" style="position:absolute;[^"]*clip:rect/);
  const ui = {};
  const writes = [];
  const nodes = {
    "sync-pill": { classList: { toggle() {} } }, "sync-text": {},
    "sync-live-status": { set textContent(value) { writes.push(value); } }
  };
  const { updateSyncPill: sync } = admin.load(["updateSyncPill"], {
    ui, document: { getElementById: id => nodes[id] }, showContext: () => ({}), formatClock: String
  });
  sync();
  sync();
  ui.connectionError = "offline";
  sync();
  sync();
  ui.connectionError = null;
  ui.state = { version: 3 };
  ui.lastSyncAt = 1;
  sync();
  ui.lastSyncAt = 2;
  sync();
  assert.equal(nodes["sync-text"].textContent, "即時同步 v3 · 2");
  ui.state.version++;
  sync();
  ui.connectionError = "offline";
  sync();
  ui.connectionError = "timeout";
  sync();
  ui.connectionError = null;
  sync();
  assert.deepEqual(writes, ["連線中…", "連線中斷：offline", "已同步至第 3 版", "已同步至第 4 版",
    "同步中斷（上次 v4）· 自動重試中", "已同步至第 4 版"]);
});

test("L05 toast stack retains the six newest nodes", () => {
  const children = [];
  const stack = { children, get firstElementChild() { return children[0]; }, appendChild(el) { children.push(el); } };
  const { showToast } = admin.load(["showToast"], {
    document: { getElementById: () => stack, createElement: () => ({ remove() { children.splice(children.indexOf(this), 1); } }) },
    window: { setTimeout() {} }
  });
  for (let i = 0; i < 10; i++) showToast(String(i));
  assert.deepEqual(children.map(el => el.textContent), ["4", "5", "6", "7", "8", "9"]);
});
