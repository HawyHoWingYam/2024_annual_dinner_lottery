"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { mcShortcut } = require("./mcKeys.cjs");

const read = file => fs.readFileSync(path.join(__dirname, file), "utf8");
const audio = read("mcAudio.js")
  .replace(/^import \{ openConvertedInput \} from "\.\/voiceInput";\r?\n/, "")
  .replace("export function createMcAudio", "function createMcAudio");
const stage = read("index.js");
const handlers = ["setButtonHidden", "videoAudioAllowed", "setAutoplayMuted", "handleAudioUnlockGesture", "unlockStageAudio"]
  .map(name => {
    const start = stage.indexOf("function " + name + "(");
    assert.ok(start >= 0, name);
    return stage.slice(start, stage.indexOf("\n}", start) + 2);
  }).join("\n");

function setup() {
  const contexts = [];
  class Node {
    connect(target) {
      if (target.stageMonitor === "mixed") contexts[0].emergencyOutputGain = this;
      return target;
    }
  }
  class AudioContext {
    constructor() {
      this.state = "suspended";
      this.currentTime = 0;
      this.destination = new Node();
      contexts.push(this);
    }
    async resume() { this.state = "running"; }
    createGain() { return Object.assign(new Node(), { gain: { value: 1, cancelScheduledValues() {} } }); }
    createAnalyser() { return new Node(); }
    createDynamicsCompressor() {
      return Object.assign(new Node(), { threshold: {}, knee: {}, ratio: {}, attack: {}, release: {} });
    }
  }

  const state = {
    stageAudioUnlocked: false, requiresFreshUnlock: false, autoplayMuted: true,
    videoVisible: true, latestVideoState: { muted: false, volume: 0.75 }
  };
  const dom = { stageVideo: { muted: true }, stageUnlockBtn: { blur() {} }, lineStatus: { textContent: "" } };
  const status = { audioReady: false };
  const createMcAudio = vm.runInNewContext(audio + "\ncreateMcAudio", {
    AudioContext, require, cancelAnimationFrame() {}, clearTimeout
  });
  const mc = createMcAudio({
    isOutput: () => true, audioUnlocked: () => state.stageAudioUnlocked,
    selected: () => ({ output: "" }), status: info => Object.assign(status, info)
  });
  const projection = { owns: () => true, panicked: () => false, unlock: () => mc.unlock() };
  const sandbox = { state, dom, projection, mcShortcut, document: { activeElement: null }, pendingUnlockUntil: 0, sendVideoTelemetry() {} };
  vm.runInNewContext(handlers, sandbox);
  return { state, dom, projection, contexts, status, mc, gesture: sandbox.handleAudioUnlockGesture };
}

test("pointerdown after reload during panic restores readiness with silent output", async () => {
  const { state, dom, projection, contexts, status, mc, gesture } = setup();
  mc.panicCut();
  projection.panicked = () => true;
  state.requiresFreshUnlock = true;
  assert.equal(contexts.length, 0);
  assert.equal(status.audioReady, false);
  gesture({ type: "pointerdown", isTrusted: true });
  await Promise.resolve(); // Let the resume callback report readiness.
  assert.equal(contexts.length, 1);
  assert.equal(status.audioReady, true);
  assert.equal(contexts[0].emergencyOutputGain.gain.value, 0);
  assert.equal(mc.quiet(), true);
  assert.equal(dom.stageVideo.muted, true);
  assert.equal(state.autoplayMuted, true);
  assert.equal(state.requiresFreshUnlock, false);
  assert.equal(dom.stageUnlockBtn.hidden, false);
  mc.clearPanic();
  projection.panicked = () => false;
  assert.equal(contexts[0].emergencyOutputGain.gain.value, 1);
});

test("modifiers, Shift+X and fresh-unlock keydowns leave audio locked and video muted", () => {
  const { state, dom, contexts, status, gesture } = setup();
  const key = fields => gesture({ type: "keydown", isTrusted: true, ...fields });
  for (const event of [{ key: "Shift" }, { code: "ShiftLeft" }, { key: "Control" },
    { key: "Alt" }, { code: "MetaLeft" }, { key: "X", code: "KeyX", shiftKey: true }]) key(event);
  state.requiresFreshUnlock = true;
  key({ key: "a" });
  assert.equal(state.stageAudioUnlocked, false);
  assert.equal(state.autoplayMuted, true);
  assert.equal(dom.stageVideo.muted, true);
  assert.equal(contexts.length, 0);
  assert.equal(status.audioReady, false);
});

test("trusted click outside panic unlocks output and restores video volume", async () => {
  const { state, dom, contexts, status, gesture } = setup();
  gesture({ type: "click", isTrusted: true });
  await Promise.resolve();
  assert.equal(status.audioReady, true);
  assert.equal(contexts[0].emergencyOutputGain.gain.value, 1);
  assert.equal(state.autoplayMuted, false);
  assert.equal(dom.stageVideo.muted, false);
  assert.equal(dom.stageVideo.volume, 0.75);
});
