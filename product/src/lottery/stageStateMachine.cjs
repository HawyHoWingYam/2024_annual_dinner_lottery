const STAGE_PHASES = Object.freeze({
  STANDBY: "standby",
  DRAWING: "drawing",
  ANIMATING: "animating",
  LOCKOUT: "lockout",
  HOLDING: "holding",
  FADING: "fading"
});

const LOCKOUT_DURATION_MS = 300;
const REDUCED_MOTION_LOCKOUT_MS = 100;
const STAGE_POLL_INTERVAL_MS = 1500;

const VALID_TRANSITIONS = Object.freeze({
  [STAGE_PHASES.STANDBY]: Object.freeze([STAGE_PHASES.DRAWING]),
  [STAGE_PHASES.DRAWING]: Object.freeze([STAGE_PHASES.ANIMATING, STAGE_PHASES.STANDBY]),
  [STAGE_PHASES.ANIMATING]: Object.freeze([STAGE_PHASES.LOCKOUT, STAGE_PHASES.STANDBY]),
  [STAGE_PHASES.LOCKOUT]: Object.freeze([STAGE_PHASES.HOLDING, STAGE_PHASES.STANDBY]),
  [STAGE_PHASES.HOLDING]: Object.freeze([STAGE_PHASES.FADING]),
  [STAGE_PHASES.FADING]: Object.freeze([STAGE_PHASES.STANDBY])
});

function getLockoutDurationMs(reducedMotion) {
  return reducedMotion ? REDUCED_MOTION_LOCKOUT_MS : LOCKOUT_DURATION_MS;
}

function isStageBusy(phase) {
  return phase !== STAGE_PHASES.STANDBY;
}

function createStageMachine(initialStageState = null) {
  return {
    phase: STAGE_PHASES.STANDBY,
    stageState: initialStageState,
    pendingStageState: null
  };
}

function transitionPhase(machine, nextPhase) {
  const allowed = VALID_TRANSITIONS[machine.phase];
  if (!allowed || !allowed.includes(nextPhase)) {
    throw new Error(`Invalid stage phase transition: ${machine.phase} -> ${nextPhase}`);
  }
  if (nextPhase === STAGE_PHASES.STANDBY && machine.pendingStageState !== null) {
    return {
      phase: STAGE_PHASES.STANDBY,
      stageState: machine.pendingStageState,
      pendingStageState: null
    };
  }
  return {
    ...machine,
    phase: nextPhase
  };
}

function receiveStageState(machine, incomingState) {
  if (!incomingState || typeof incomingState !== "object") {
    return { machine, applied: false, deferred: false };
  }
  const latestKnown = machine.pendingStageState ?? machine.stageState;
  const sameVersion =
    latestKnown && incomingState.version !== undefined && latestKnown.version === incomingState.version;
  const sameShowSeq =
    latestKnown && incomingState.showSeq === latestKnown.showSeq;
  if (latestKnown && sameVersion && sameShowSeq) {
    return { machine, applied: false, deferred: false };
  }
  if (machine.phase === STAGE_PHASES.STANDBY) {
    return {
      machine: {
        ...machine,
        stageState: incomingState,
        pendingStageState: null
      },
      applied: true,
      deferred: false
    };
  }
  return {
    machine: {
      ...machine,
      pendingStageState: incomingState
    },
    applied: false,
    deferred: true
  };
}

function resolveNextDrawCount(nextPrize) {
  if (!nextPrize) return 0;
  if (Number.isFinite(nextPrize.nextDrawCount)) return Math.max(0, nextPrize.nextDrawCount);
  if (Number.isFinite(nextPrize.remaining)) return Math.max(0, nextPrize.remaining);
  if (Number.isFinite(nextPrize.count)) return Math.max(0, nextPrize.count);
  return 0;
}

function isVideoFullscreenActive(stageState) {
  return Boolean(stageState?.video?.active && stageState?.video?.mode === "fullscreen");
}

function canStartDraw(phase, stageState) {
  if (phase !== STAGE_PHASES.STANDBY || !stageState || stageState.allCompleted || !stageState.nextPrize) {
    return false;
  }
  if (stageState.stageMode === "award" || isVideoFullscreenActive(stageState)) {
    return false;
  }
  return resolveNextDrawCount(stageState.nextPrize) > 0;
}

function canSelectPrize(phase, stageState) {
  if (stageState?.stageMode === "award" || isVideoFullscreenActive(stageState)) {
    return false;
  }
  return phase === STAGE_PHASES.STANDBY && Boolean(stageState && !stageState.allCompleted && stageState.nextPrize);
}

function isSpaceKey(event) {
  return event.code === "Space" || event.key === " " || event.key === "Spacebar";
}

function isEnterKey(event) {
  return event.code === "Enter" || event.code === "NumpadEnter" || event.key === "Enter";
}

function isEscapeKey(event) {
  return event.code === "Escape" || event.key === "Escape" || event.key === "Esc";
}

function isNextArrowKey(event) {
  return event.code === "ArrowRight" || event.code === "ArrowDown"
    || event.key === "ArrowRight" || event.key === "ArrowDown";
}

function isPrevArrowKey(event) {
  return event.code === "ArrowLeft" || event.code === "ArrowUp"
    || event.key === "ArrowLeft" || event.key === "ArrowUp";
}

function isControlledStageKey(event) {
  return isSpaceKey(event) || isEnterKey(event) || isEscapeKey(event)
    || isNextArrowKey(event) || isPrevArrowKey(event);
}

function resolveKeyAction(phase, keyEvent = {}, context = {}) {
  if (!keyEvent || keyEvent.altKey || keyEvent.ctrlKey || keyEvent.metaKey || keyEvent.repeat || keyEvent.isEditableTarget) {
    return "ignore";
  }
  if (context?.videoFullscreen) {
    return "ignore";
  }
  if (phase === STAGE_PHASES.STANDBY) {
    if (context?.stageMode === "award") {
      if (isSpaceKey(keyEvent) || isEnterKey(keyEvent)) return "award-advance";
      if (isNextArrowKey(keyEvent)) return "award-next";
      if (isPrevArrowKey(keyEvent)) return "award-prev";
      return "ignore";
    }
    if (isSpaceKey(keyEvent) || isEnterKey(keyEvent)) return "draw";
    if (isNextArrowKey(keyEvent)) return "next-prize";
    if (isPrevArrowKey(keyEvent)) return "prev-prize";
    return "ignore";
  }
  if (phase === STAGE_PHASES.HOLDING) {
    if (isSpaceKey(keyEvent) || isEnterKey(keyEvent) || isEscapeKey(keyEvent)) return "dismiss";
    return "ignore";
  }
  return "ignore";
}

function shouldSwallowKey(phase, keyEvent = {}, context = {}) {
  if (!keyEvent || keyEvent.altKey || keyEvent.ctrlKey || keyEvent.metaKey || keyEvent.isEditableTarget) {
    return false;
  }
  if (context?.videoFullscreen) {
    return isControlledStageKey(keyEvent);
  }
  if (resolveKeyAction(phase, keyEvent, context) !== "ignore") {
    return true;
  }
  if (phase === STAGE_PHASES.STANDBY && context?.stageMode === "award") {
    return isControlledStageKey(keyEvent);
  }
  return isStageBusy(phase) && isControlledStageKey(keyEvent);
}

function resolveOverlayClickAction(phase) {
  return phase === STAGE_PHASES.HOLDING ? "dismiss" : "ignore";
}

function directionForAction(action) {
  if (action === "next-prize") return 1;
  if (action === "prev-prize") return -1;
  return 0;
}

function formatNextDrawViewModel(stageState, phase = STAGE_PHASES.STANDBY) {
  const busy = isStageBusy(phase);
  if (!stageState) {
    return {
      visible: false,
      badge: "接下來抽出",
      label: "",
      itemName: "",
      countText: "",
      isRedraw: false,
      completed: false,
      drawDisabled: true,
      buttonText: "開始抽獎　✦"
    };
  }
  if (stageState.allCompleted) {
    return {
      visible: false,
      badge: "抽獎完成",
      label: "",
      itemName: "",
      countText: "",
      isRedraw: false,
      completed: true,
      drawDisabled: true,
      buttonText: "全部抽出 ✦"
    };
  }
  const nextPrize = stageState.nextPrize;
  const drawCount = resolveNextDrawCount(nextPrize);
  const itemName = String(nextPrize?.itemName || "").trim();
  if (!nextPrize || drawCount <= 0 || !itemName) {
    return {
      visible: false,
      badge: "接下來抽出",
      label: "",
      itemName: "",
      countText: "",
      isRedraw: false,
      completed: false,
      drawDisabled: true,
      buttonText: "開始抽獎　✦"
    };
  }
  const isRedraw = Boolean(nextPrize.isRedraw);
  return {
    visible: true,
    badge: isRedraw ? "接下來補抽" : "接下來抽出",
    label: String(nextPrize.displayLabel || "").trim(),
    itemName,
    countText: `${isRedraw ? "補抽" : "抽出"} ${drawCount} 名`,
    isRedraw,
    completed: false,
    drawDisabled: busy || drawCount <= 0,
    buttonText: busy ? "正在揭曉…" : "開始抽獎　✦"
  };
}

function formatRevealViewModel(prize) {
  const title = String(prize?.itemName || "").trim() || "幸運得獎名單";
  return {
    title
  };
}

function getEffectiveAvatarStageState(machine) {
  const base = machine?.stageState || null;
  const pending = machine?.pendingStageState || null;
  if (!pending) return base;
  if (!base) return pending;
  return {
    ...base,
    video: pending.video !== undefined ? pending.video : base.video,
    avatar: pending.avatar !== undefined ? pending.avatar : base.avatar
  };
}

function resolveAvatarStageViewModel({
  stageState,
  phase = STAGE_PHASES.STANDBY,
  revealSubStage = "idle",
  revealWinnerCount = 0
} = {}) {
  const av = stageState?.avatar;
  const isOffline = av?.online === false;
  const shouldMountIframe = Boolean(av && av.enabled && !isOffline);
  const videoActive = Boolean(stageState?.video?.active || av?.suppressedByVideo);
  const embedUrl = av?.embedUrl || "http://127.0.0.1:5173/?mode=pet&character=onigiri_mc&stage=1";
  const highlightIdx = Number.isInteger(av?.activeAwardHighlightIndex)
    ? av.activeAwardHighlightIndex
    : -1;
  const speakingText = String(av?.speakingText || "").trim();

  if (!av || !av.enabled || isOffline || videoActive) {
    return {
      visible: false,
      shouldMountIframe,
      pauseRender: true,
      slot: "hidden",
      activeAwardHighlightIndex: -1,
      speakingText: "",
      embedUrl
    };
  }

  if (revealSubStage === "rain") {
    return {
      visible: false,
      shouldMountIframe,
      pauseRender: true,
      slot: "hidden",
      activeAwardHighlightIndex: -1,
      speakingText: "",
      embedUrl
    };
  }

  if (av.mode === "manual" && av.slotOverride) {
    if (av.slotOverride === "hidden") {
      return {
        visible: false,
        shouldMountIframe,
        pauseRender: true,
        slot: "hidden",
        activeAwardHighlightIndex: -1,
        speakingText: "",
        embedUrl
      };
    }
    return {
      visible: true,
      shouldMountIframe,
      pauseRender: false,
      slot: av.slotOverride,
      activeAwardHighlightIndex: highlightIdx,
      speakingText,
      embedUrl
    };
  }

  if (phase === STAGE_PHASES.DRAWING || (phase === STAGE_PHASES.ANIMATING && revealSubStage === "roof")) {
    return {
      visible: true,
      shouldMountIframe,
      pauseRender: false,
      slot: "roof-hype",
      activeAwardHighlightIndex: -1,
      speakingText: "",
      embedUrl
    };
  }

  if (
    phase === STAGE_PHASES.HOLDING ||
    phase === STAGE_PHASES.LOCKOUT ||
    (phase === STAGE_PHASES.ANIMATING && revealSubStage === "cards")
  ) {
    return {
      visible: true,
      shouldMountIframe,
      pauseRender: false,
      slot: revealWinnerCount === 1 ? "reveal-single-side" : "corner-right",
      activeAwardHighlightIndex: -1,
      speakingText: "",
      embedUrl
    };
  }

  if (phase === STAGE_PHASES.STANDBY && stageState?.stageMode === "award" && stageState?.award) {
    if (stageState.award.step === "cover") {
      return {
        visible: true,
        shouldMountIframe,
        pauseRender: false,
        slot: "award-cover-side",
        activeAwardHighlightIndex: -1,
        speakingText,
        embedUrl
      };
    }
    const pageWinners = Array.isArray(stageState.award.winners) ? stageState.award.winners.length : 0;
    return {
      visible: true,
      shouldMountIframe,
      pauseRender: false,
      slot: pageWinners === 1 ? "reveal-single-side" : "corner-right",
      activeAwardHighlightIndex: highlightIdx,
      speakingText,
      embedUrl
    };
  }

  return {
    visible: true,
    shouldMountIframe,
    pauseRender: false,
    slot: "standby",
    activeAwardHighlightIndex: -1,
    speakingText: "",
    embedUrl
  };
}

module.exports = {
  STAGE_PHASES,
  LOCKOUT_DURATION_MS,
  REDUCED_MOTION_LOCKOUT_MS,
  STAGE_POLL_INTERVAL_MS,
  getLockoutDurationMs,
  isStageBusy,
  isVideoFullscreenActive,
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
  formatRevealViewModel,
  getEffectiveAvatarStageState,
  resolveAvatarStageViewModel
};
