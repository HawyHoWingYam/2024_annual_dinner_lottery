const test = require("node:test");
const assert = require("node:assert/strict");
const {
  STAGE_PHASES,
  LOCKOUT_DURATION_MS,
  REDUCED_MOTION_LOCKOUT_MS,
  getLockoutDurationMs,
  isStageBusy,
  createStageMachine,
  transitionPhase,
  receiveStageState,
  canStartDraw,
  canSelectPrize,
  resolveKeyAction,
  shouldSwallowKey,
  resolveOverlayClickAction,
  directionForAction,
  formatNextDrawViewModel,
  formatRevealViewModel
} = require("./stageStateMachine.cjs");

test("draw key lock swallows stage controls across phases, repeats and award mode", () => {
  for (const phase of Object.values(STAGE_PHASES)) {
    for (const stageMode of ["lottery", "award"]) {
      const context = { drawKeyLocked: true, stageMode };
      for (const code of ["Space", "Enter", "NumpadEnter", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]) {
        assert.equal(resolveKeyAction(phase, { code }, context), "ignore");
        assert.equal(shouldSwallowKey(phase, { code }, context), true);
        assert.equal(shouldSwallowKey(phase, { code, repeat: true }, context), true);
        assert.equal(shouldSwallowKey(phase, { code, isEditableTarget: true }, context), true);
      }
      assert.equal(shouldSwallowKey(phase, { code: "KeyX", shiftKey: true }, context), false);
      assert.equal(shouldSwallowKey(phase, { code: "KeyA" }, context), false);
    }
  }
});

test("draw lock leaves modified browser shortcuts alone in every phase and mode", () => {
  const shortcuts = [
    { code: "ArrowLeft", altKey: true }, { code: "ArrowRight", altKey: true },
    { code: "Space", ctrlKey: true }, { code: "Enter", ctrlKey: true },
    { code: "Space", metaKey: true }, { code: "Escape", metaKey: true }
  ];
  for (const phase of Object.values(STAGE_PHASES)) {
    for (const stageMode of ["lottery", "award"]) {
      const context = { drawKeyLocked: true, stageMode };
      for (const event of shortcuts) {
        assert.equal(shouldSwallowKey(phase, event, context), false);
        assert.equal(resolveKeyAction(phase, event, context), "ignore");
      }
      assert.equal(shouldSwallowKey(phase, null, context), false);
      assert.equal(shouldSwallowKey(phase, undefined, context), false);
    }
  }
});

test("lock alone blocks draw and selection, including the manual reminder exception", () => {
  const phase = STAGE_PHASES.STANDBY;
  const ready = { nextPrize: { itemName: "禮物", count: 1 }, drawKeyLocked: false };
  const locked = { ...ready, drawKeyLocked: true };
  assert.equal(canStartDraw(phase, ready), true);
  assert.equal(canSelectPrize(phase, ready), true);
  assert.equal(canStartDraw(phase, locked), false);
  assert.equal(formatNextDrawViewModel(locked).drawDisabled, true);
  assert.equal(canSelectPrize(phase, locked), false);
  assert.equal(canSelectPrize(phase, { ...locked, voidPrompt: "manual", selectPrizeBlocked: false }), false);
});

test("lock-only diffs apply immediately even while the next prize is deferred", () => {
  const initial = { version: 1, showSeq: 5, drawKeyLocked: false, selectedPrizeId: "A" };
  const locked = { ...initial, drawKeyLocked: true };
  const update = receiveStageState(createStageMachine(initial), locked);
  assert.equal(update.applied, true);
  assert.equal(receiveStageState(update.machine, locked).applied, false);
  assert.equal(receiveStageState(update.machine, initial).applied, true);
  const holding = { ...update.machine, phase: STAGE_PHASES.HOLDING };
  const next = { ...initial, showSeq: 6, selectedPrizeId: "B" };
  const { machine, deferred } = receiveStageState(holding, next);
  assert.equal(deferred, true);
  assert.equal(machine.stageState.drawKeyLocked, false);
  assert.equal(machine.stageState.selectedPrizeId, "A");
  assert.equal(machine.pendingStageState, next);
  assert.equal(receiveStageState(machine, locked).machine, machine);
});

test("standby keyboard mapping triggers draw, prize navigation, and ignores destructive shortcuts", () => {
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "Space" }), "draw");
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "Enter" }), "draw");
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "NumpadEnter" }), "draw");

  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "ArrowRight" }), "next-prize");
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "ArrowDown" }), "next-prize");
  assert.equal(directionForAction("next-prize"), 1);

  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "ArrowLeft" }), "prev-prize");
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "ArrowUp" }), "prev-prize");
  assert.equal(directionForAction("prev-prize"), -1);

  for (const code of ["KeyR", "KeyS", "KeyV", "Escape", "Backspace"]) {
    assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code }), "ignore");
  }
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "Space", repeat: true }), "ignore");
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "Enter", ctrlKey: true }), "ignore");
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "Space", isEditableTarget: true }), "ignore");
});

test("drawing, animating, lockout, and fading phases ignore all keys and overlay clicks", () => {
  const lockedPhases = [
    STAGE_PHASES.DRAWING,
    STAGE_PHASES.ANIMATING,
    STAGE_PHASES.LOCKOUT,
    STAGE_PHASES.FADING
  ];
  const keys = ["Space", "Enter", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "KeyR", "KeyS"];

  for (const phase of lockedPhases) {
    assert.equal(isStageBusy(phase), true);
    assert.equal(resolveOverlayClickAction(phase), "ignore");
    for (const code of keys) {
      assert.equal(resolveKeyAction(phase, { code }), "ignore");
    }
    assert.equal(shouldSwallowKey(phase, { code: "Space" }), true);
    assert.equal(shouldSwallowKey(phase, { code: "Enter" }), true);
    assert.equal(shouldSwallowKey(phase, { code: "Escape" }), true);
    assert.equal(shouldSwallowKey(phase, { code: "KeyR" }), false);
    assert.equal(shouldSwallowKey(phase, { code: "Space", metaKey: true }), false);
  }
});

test("holding phase accepts Space, Enter, Escape, and overlay click to dismiss", () => {
  assert.equal(resolveKeyAction(STAGE_PHASES.HOLDING, { code: "Space" }), "dismiss");
  assert.equal(resolveKeyAction(STAGE_PHASES.HOLDING, { code: "Enter" }), "dismiss");
  assert.equal(resolveKeyAction(STAGE_PHASES.HOLDING, { code: "Escape" }), "dismiss");
  assert.equal(resolveOverlayClickAction(STAGE_PHASES.HOLDING), "dismiss");

  assert.equal(resolveKeyAction(STAGE_PHASES.HOLDING, { code: "ArrowRight" }), "ignore");
  assert.equal(resolveKeyAction(STAGE_PHASES.HOLDING, { code: "KeyR" }), "ignore");
  assert.equal(resolveKeyAction(STAGE_PHASES.HOLDING, { code: "Space", repeat: true }), "ignore");
  assert.equal(getLockoutDurationMs(false), LOCKOUT_DURATION_MS);
  assert.equal(getLockoutDurationMs(true), REDUCED_MOTION_LOCKOUT_MS);
});

test("two-phase reveal lifecycle enforces valid transitions and defers polled state until standby", () => {
  const stateV1 = {
    version: 1,
    selectedPrizeId: "P1",
    nextPrize: { prizeId: "P1", displayLabel: "第 1 輪", itemName: "氣炸鍋", count: 2, validCount: 0, remaining: 2, nextDrawCount: 2, isRedraw: false },
    undrawnCount: 5,
    allCompleted: false,
    healthOk: true
  };
  const stateV2 = {
    version: 2,
    selectedPrizeId: "P2",
    nextPrize: { prizeId: "P2", displayLabel: "第 2 輪", itemName: "降噪耳機", count: 1, validCount: 0, remaining: 1, nextDrawCount: 1, isRedraw: false },
    undrawnCount: 3,
    allCompleted: false,
    healthOk: true
  };
  const stateV3Redraw = {
    version: 3,
    selectedPrizeId: "P1",
    nextPrize: { prizeId: "P1", displayLabel: "第 1 輪", itemName: "氣炸鍋", count: 2, validCount: 1, remaining: 1, nextDrawCount: 1, isRedraw: true },
    undrawnCount: 4,
    allCompleted: false,
    healthOk: true
  };

  let machine = createStageMachine();
  let update = receiveStageState(machine, stateV1);
  assert.equal(update.applied, true);
  assert.equal(update.deferred, false);
  machine = update.machine;
  assert.equal(canStartDraw(machine.phase, machine.stageState), true);
  assert.equal(canSelectPrize(machine.phase, machine.stageState), true);

  // Same version poll is a no-op
  assert.equal(receiveStageState(machine, stateV1).applied, false);

  machine = transitionPhase(machine, STAGE_PHASES.DRAWING);
  assert.equal(canStartDraw(machine.phase, machine.stageState), false);
  assert.equal(canSelectPrize(machine.phase, machine.stageState), false);

  // Post-draw state is deferred while busy
  update = receiveStageState(machine, stateV2);
  assert.equal(update.applied, false);
  assert.equal(update.deferred, true);
  machine = update.machine;
  assert.equal(machine.stageState.version, 1);
  assert.equal(machine.pendingStageState.version, 2);

  machine = transitionPhase(machine, STAGE_PHASES.ANIMATING);
  assert.throws(() => transitionPhase(machine, STAGE_PHASES.HOLDING));

  machine = transitionPhase(machine, STAGE_PHASES.LOCKOUT);
  machine = transitionPhase(machine, STAGE_PHASES.HOLDING);
  assert.throws(() => transitionPhase(machine, STAGE_PHASES.STANDBY));

  // Admin void occurs while holding -> newest deferred state overwrites pendingStageState
  update = receiveStageState(machine, stateV3Redraw);
  assert.equal(update.applied, false);
  assert.equal(update.deferred, true);
  machine = update.machine;
  assert.equal(machine.stageState.version, 1);
  assert.equal(machine.pendingStageState.version, 3);

  // Manual dismiss fades out and promotes pendingStageState on return to standby
  machine = transitionPhase(machine, STAGE_PHASES.FADING);
  machine = transitionPhase(machine, STAGE_PHASES.STANDBY);
  assert.equal(machine.phase, STAGE_PHASES.STANDBY);
  assert.equal(machine.stageState.version, 3);
  assert.equal(machine.pendingStageState, null);
});

test("next-draw and reveal view models format normal, redraw, blank label, and completed states", () => {
  const normal = formatNextDrawViewModel({
    version: 1,
    allCompleted: false,
    nextPrize: { prizeId: "P1", displayLabel: "第 1 輪", itemName: "無線降噪耳機", count: 5, remaining: 5, nextDrawCount: 5, isRedraw: false }
  }, STAGE_PHASES.STANDBY);
  assert.equal(normal.visible, true);
  assert.equal(normal.badge, "接下來抽出");
  assert.equal(normal.label, "第 1 輪");
  assert.equal(normal.itemName, "無線降噪耳機");
  assert.equal(normal.countText, "抽出 5 名");
  assert.equal(normal.isRedraw, false);
  assert.equal(normal.drawDisabled, false);

  const redraw = formatNextDrawViewModel({
    version: 2,
    allCompleted: false,
    nextPrize: { prizeId: "P1", displayLabel: "", itemName: "無線降噪耳機", count: 5, remaining: 1, nextDrawCount: 1, isRedraw: true }
  }, STAGE_PHASES.STANDBY);
  assert.equal(redraw.visible, true);
  assert.equal(redraw.badge, "接下來補抽");
  assert.equal(redraw.label, "");
  assert.equal(redraw.countText, "補抽 1 名");
  assert.equal(redraw.isRedraw, true);
  assert.equal(redraw.drawDisabled, false);

  const completed = formatNextDrawViewModel({
    version: 3,
    allCompleted: true,
    nextPrize: null
  }, STAGE_PHASES.STANDBY);
  assert.equal(completed.visible, false);
  assert.equal(completed.itemName, "");
  assert.equal(completed.completed, true);
  assert.equal(completed.drawDisabled, true);
  assert.equal(canStartDraw(STAGE_PHASES.STANDBY, { allCompleted: true, nextPrize: null }), false);

  const revealWithLabel = formatRevealViewModel({ itemName: "無線降噪耳機", displayLabel: "第 8 輪" });
  assert.deepEqual(revealWithLabel, { title: "無線降噪耳機" });

  const revealBlankLabel = formatRevealViewModel({ itemName: "雙人機票", displayLabel: "   " });
  assert.deepEqual(revealBlankLabel, { title: "雙人機票" });

  const revealFallback = formatRevealViewModel({ itemName: "  " });
  assert.deepEqual(revealFallback, { title: "幸運得獎名單" });
});

test("aborting a failed draw returns to standby and applies any deferred state", () => {
  const v1 = { version: 1, allCompleted: false, nextPrize: { prizeId: "P1", itemName: "A", nextDrawCount: 1 } };
  const v2 = { version: 2, allCompleted: false, nextPrize: { prizeId: "P2", itemName: "B", nextDrawCount: 2 } };
  let machine = createStageMachine(v1);
  machine = transitionPhase(machine, STAGE_PHASES.DRAWING);
  machine = receiveStageState(machine, v2).machine;
  assert.equal(machine.stageState.version, 1);
  assert.equal(machine.pendingStageState.version, 2);

  machine = transitionPhase(machine, STAGE_PHASES.STANDBY);
  assert.equal(machine.phase, STAGE_PHASES.STANDBY);
  assert.equal(machine.stageState.version, 2);
  assert.equal(machine.pendingStageState, null);
});

test("receiveStageState detects showSeq changes even when lottery version stays identical", () => {
  const s1 = { version: 1, showSeq: 1, stageMode: "lottery", nextPrize: { prizeId: "P1", itemName: "A", nextDrawCount: 1 } };
  const s2 = { version: 1, showSeq: 2, stageMode: "award", nextPrize: { prizeId: "P1", itemName: "A", nextDrawCount: 1 } };
  let machine = createStageMachine(s1);
  const res = receiveStageState(machine, s2);
  assert.equal(res.applied, true);
  assert.equal(res.machine.stageState.stageMode, "award");
  assert.equal(res.machine.stageState.showSeq, 2);
});

test("redraw speech holds the draw and only its scheduled form owns the next prize", () => {
  const phase = STAGE_PHASES.STANDBY;
  const view = { version: 2, showSeq: 4, nextPrize: { nextDrawCount: 1 }, drawBlocked: true };
  const automatic = { ...view, voidPrompt: "auto", selectPrizeBlocked: true };
  const manual = { ...view, voidPrompt: "manual", selectPrizeBlocked: false };
  for (const s of [view, automatic, manual]) assert.equal(canStartDraw(phase, s), false);
  assert.equal(canSelectPrize(phase, manual), true);
  for (const s of [view, automatic, { ...manual, selectPrizeBlocked: undefined },
    { ...manual, healthOk: false }, { ...manual, selectPrizeBlocked: true },
    { ...manual, round: {status:"pending"} }, { ...manual, stageMode: "award" }]) {
    assert.equal(canSelectPrize(phase, s), false);
  }
  const next = receiveStageState(createStageMachine(automatic), manual);
  assert.equal(next.applied, true);
  assert.equal(next.machine.stageState.voidPrompt, "manual");
  assert.equal(canStartDraw(phase, { ...manual, voidPrompt: null, drawBlocked: false }), true);
});

test("award mode and fullscreen video protect against accidental lottery draw keys", () => {
  const awardStage = {
    version: 1,
    showSeq: 2,
    stageMode: "award",
    allCompleted: false,
    nextPrize: { prizeId: "P1", itemName: "A", nextDrawCount: 1 }
  };
  assert.equal(canStartDraw(STAGE_PHASES.STANDBY, awardStage), false);
  assert.equal(canSelectPrize(STAGE_PHASES.STANDBY, awardStage), false);
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "Space" }, { stageMode: "award" }), "award-advance");
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "ArrowRight" }, { stageMode: "award" }), "award-next");
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "ArrowLeft" }, { stageMode: "award" }), "award-prev");
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "Escape" }, { stageMode: "award" }), "ignore");
  assert.equal(shouldSwallowKey(STAGE_PHASES.STANDBY, { code: "Escape" }, { stageMode: "award" }), true);

  // Fullscreen video blocks all draw/award keyboard triggers
  const videoStage = {
    version: 1,
    showSeq: 3,
    stageMode: "lottery",
    allCompleted: false,
    nextPrize: { prizeId: "P1", itemName: "A", nextDrawCount: 1 },
    video: { active: true, mode: "fullscreen" }
  };
  assert.equal(canStartDraw(STAGE_PHASES.STANDBY, videoStage), false);
  assert.equal(canSelectPrize(STAGE_PHASES.STANDBY, videoStage), false);
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "Space" }, { videoFullscreen: true }), "ignore");
  assert.equal(resolveKeyAction(STAGE_PHASES.STANDBY, { code: "ArrowRight" }, { videoFullscreen: true }), "ignore");
  assert.equal(shouldSwallowKey(STAGE_PHASES.STANDBY, { code: "Space" }, { videoFullscreen: true }), true);
});

test("resolveAvatarStageViewModel defaults omitted embed URLs, keeps explicit empty unmounted, and preserves server URLs", () => {
  const { resolveAvatarStageViewModel } = require("./stageStateMachine.cjs");
  const fallback = "http://127.0.0.1:5173/?mode=pet&character=onigiri_mc&stage=1&externalAudio=1&role=stage_primary";
  const serverUrl = "https://studio.example/?stage=1&inference=cpu";
  const resolveVm = (avatar) => resolveAvatarStageViewModel({ stageState: { avatar } });

  assert.equal(resolveVm({}).embedUrl, fallback);
  const emptyVm = resolveVm({ enabled: true, embedUrl: "" });
  assert.equal(emptyVm.embedUrl, "");
  assert.equal(emptyVm.shouldMountIframe, false);
  assert.equal(emptyVm.visible, false);
  assert.equal(resolveVm({ embedUrl: serverUrl }).embedUrl, serverUrl);
});

test("resolveAvatarStageViewModel pauses WebGL during fullscreen rain/video and picks safe non-obstructing slots", () => {
  const { resolveAvatarStageViewModel } = require("./stageStateMachine.cjs");
  const baseAvatar = {
    enabled: true,
    suppressedByVideo: false,
    mode: "auto",
    slotOverride: null,
    activeAwardHighlightIndex: -1,
    speakingText: "",
    embedUrl: "http://127.0.0.1:5173/?mode=pet&character=onigiri_mc&stage=1"
  };

  // Standby
  const standbyVm = resolveAvatarStageViewModel({
    stageState: { stageMode: "lottery", avatar: baseAvatar },
    phase: STAGE_PHASES.STANDBY
  });
  assert.equal(standbyVm.visible, true);
  assert.equal(standbyVm.pauseRender, false);
  assert.equal(standbyVm.slot, "standby");

  // Fullscreen rice-rain pauses WebGL render loop for modest PCs
  const rainVm = resolveAvatarStageViewModel({
    stageState: { stageMode: "lottery", avatar: baseAvatar },
    phase: STAGE_PHASES.ANIMATING,
    revealSubStage: "rain"
  });
  assert.equal(rainVm.visible, false);
  assert.equal(rainVm.pauseRender, true);

  // 1-winner vs 10-winner reveal slot selection
  const singleWinnerVm = resolveAvatarStageViewModel({
    stageState: { stageMode: "lottery", avatar: baseAvatar },
    phase: STAGE_PHASES.HOLDING,
    revealSubStage: "cards",
    revealWinnerCount: 1
  });
  assert.equal(singleWinnerVm.slot, "reveal-single-side");

  const multiWinnerVm = resolveAvatarStageViewModel({
    stageState: { stageMode: "lottery", avatar: baseAvatar },
    phase: STAGE_PHASES.HOLDING,
    revealSubStage: "cards",
    revealWinnerCount: 10
  });
  assert.equal(multiWinnerVm.slot, "corner-right");

  // Video active (backup Corner PiP or fullscreen) immediately hides & pauses AI MC
  const videoSuppressed = resolveAvatarStageViewModel({
    stageState: {
      stageMode: "award",
      video: { active: true, mode: "corner" },
      avatar: baseAvatar
    },
    phase: STAGE_PHASES.STANDBY
  });
  assert.equal(videoSuppressed.visible, false);
  assert.equal(videoSuppressed.pauseRender, true);
  assert.equal(videoSuppressed.shouldMountIframe, true);

  // Offline Live2D studio cleanly unmounts/hides iframe so no ERR_CONNECTION_REFUSED appears
  const offlineVm = resolveAvatarStageViewModel({
    stageState: {
      stageMode: "lottery",
      avatar: { ...baseAvatar, online: false }
    },
    phase: STAGE_PHASES.HOLDING,
    revealSubStage: "cards",
    revealWinnerCount: 1
  });
  assert.equal(offlineVm.visible, false);
  assert.equal(offlineVm.shouldMountIframe, false);
  assert.equal(offlineVm.slot, "hidden");

  // Pending stage state during HOLDING immediately propagates PANIC HIDE and Video Deck state
  const { getEffectiveAvatarStageState } = require("./stageStateMachine.cjs");
  let holdingMachine = createStageMachine({
    version: 1,
    showSeq: 1,
    stageMode: "lottery",
    avatar: baseAvatar,
    video: { active: false }
  });
  holdingMachine = transitionPhase(holdingMachine, STAGE_PHASES.DRAWING);
  holdingMachine = transitionPhase(holdingMachine, STAGE_PHASES.ANIMATING);
  holdingMachine = transitionPhase(holdingMachine, STAGE_PHASES.LOCKOUT);
  holdingMachine = transitionPhase(holdingMachine, STAGE_PHASES.HOLDING);
  const deferred = receiveStageState(holdingMachine, {
    version: 1,
    showSeq: 2,
    stageMode: "lottery",
    avatar: { ...baseAvatar, enabled: false },
    video: { active: true, mode: "corner" }
  });
  const effectiveDuringHolding = getEffectiveAvatarStageState(deferred.machine);
  const panicDuringHoldingVm = resolveAvatarStageViewModel({
    stageState: effectiveDuringHolding,
    phase: deferred.machine.phase,
    revealSubStage: "cards",
    revealWinnerCount: 1
  });
  assert.equal(panicDuringHoldingVm.visible, false);
  assert.equal(panicDuringHoldingVm.shouldMountIframe, false);
  assert.equal(panicDuringHoldingVm.pauseRender, true);
});
