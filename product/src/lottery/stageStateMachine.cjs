const DEFAULT_AVATAR_EMBED_URL =
  "http://127.0.0.1:5173/?mode=pet&character=onigiri_mc&stage=1&externalAudio=1&role=stage_primary";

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

function isOlderStageState(current, incoming) {
  if (!current || !incoming) return false;
  if (current.serverEpoch && incoming.serverEpoch && current.serverEpoch !== incoming.serverEpoch) {
    return incoming.serverEpoch < current.serverEpoch;
  }
  if (current.version !== incoming.version) return incoming.version < current.version;
  if (current.showSeq !== incoming.showSeq) return incoming.showSeq < current.showSeq;
  const oldRound = current.round;
  const nextRound = incoming.round;
  if (oldRound && nextRound && oldRound.roundId === nextRound.roundId) {
    if (nextRound.attempt !== oldRound.attempt) return nextRound.attempt < oldRound.attempt;
    const progress = r => ({ pending: 0, started: r.revealedAt ? 2 : 1, completed: 3, interrupted: 4 })[r.status];
    if (progress(nextRound) < progress(oldRound)) return true;
  }
  if (incoming.director?.revision !== current.director?.revision) {
    return incoming.director?.revision < current.director?.revision;
  }
  const previous = current.director?.stage;
  const next = incoming.director?.stage;
  if (!previous || !next) return false;
  if (next.revision !== previous.revision) return next.revision < previous.revision;
  return (next.lastSeen || 0) < (previous.lastSeen || 0);
}

function cancelStageReveal(machine) {
  return createStageMachine(machine.pendingStageState ?? machine.stageState);
}

function receiveStageState(machine, incomingState) {
  if (!incomingState || typeof incomingState !== "object") {
    return { machine, applied: false, deferred: false };
  }
  const latestKnown = machine.pendingStageState ?? machine.stageState;
  if (isOlderStageState(latestKnown, incomingState)) {
    return { machine, applied: false, deferred: false };
  }
  const sameVersion =
    latestKnown && incomingState.version !== undefined && latestKnown.version === incomingState.version;
  const sameShowSeq =
    latestKnown && incomingState.showSeq === latestKnown.showSeq;
  const samePresentation = latestKnown &&
    latestKnown.serverEpoch === incomingState.serverEpoch &&
    latestKnown.director?.revision === incomingState.director?.revision &&
    latestKnown.director?.noRig === incomingState.director?.noRig &&
    latestKnown.avatar?.online === incomingState.avatar?.online &&
    latestKnown.avatar?.embedUrl === incomingState.avatar?.embedUrl &&
    latestKnown.drawBlocked === incomingState.drawBlocked &&
    latestKnown.drawKeyLocked === incomingState.drawKeyLocked &&
    latestKnown.voidPrompt === incomingState.voidPrompt &&
    latestKnown.selectPrizeBlocked === incomingState.selectPrizeBlocked &&
    latestKnown.healthOk === incomingState.healthOk &&
    latestKnown.round?.roundId === incomingState.round?.roundId &&
    latestKnown.round?.attempt === incomingState.round?.attempt &&
    latestKnown.round?.status === incomingState.round?.status &&
    latestKnown.round?.revealedAt === incomingState.round?.revealedAt;
  if (sameVersion && sameShowSeq && samePresentation) {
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
      // Defer presentation changes during a reveal, but apply input safety immediately.
      stageState: machine.stageState && machine.stageState.drawKeyLocked !== incomingState.drawKeyLocked
        ? { ...machine.stageState, drawKeyLocked: incomingState.drawKeyLocked }
        : machine.stageState,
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

function isRoundBlocked(stageState, blocked = stageState?.drawBlocked) {
  return Boolean(blocked || stageState?.healthOk === false ||
    (stageState?.round && stageState.round.status !== "completed"));
}

function canStartDraw(phase, stageState) {
  if (stageState?.drawKeyLocked || isRoundBlocked(stageState)) return false;
  if (phase !== STAGE_PHASES.STANDBY || !stageState || stageState.allCompleted || !stageState.nextPrize) {
    return false;
  }
  if (stageState.stageMode === "award" || isVideoFullscreenActive(stageState)) {
    return false;
  }
  return resolveNextDrawCount(stageState.nextPrize) > 0;
}

function canSelectPrize(phase, stageState) {
  // A manually played reminder has no associated prize. Honour the original
  // draw lock on older servers and all other blocks, including handoffs.
  const blocked = stageState?.voidPrompt === "manual" ? stageState.selectPrizeBlocked : stageState?.drawBlocked;
  if (stageState?.drawKeyLocked || isRoundBlocked(stageState, blocked)) return false;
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
  if (!keyEvent || keyEvent.altKey || keyEvent.ctrlKey || keyEvent.metaKey || keyEvent.repeat ||
      keyEvent.isEditableTarget || keyEvent.isInteractiveTarget) {
    return "ignore";
  }
  if (context?.drawKeyLocked || context?.videoFullscreen) {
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
  if (!keyEvent || keyEvent.altKey || keyEvent.ctrlKey || keyEvent.metaKey) return false;
  if (context?.drawKeyLocked) return isControlledStageKey(keyEvent);
  if (keyEvent.isEditableTarget || keyEvent.isInteractiveTarget) return false;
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
    drawDisabled: !canStartDraw(phase, stageState),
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
    director: pending.director !== undefined ? pending.director : base.director,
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
  const isOffline = av?.online === false || stageState?.director?.noRig === true;
  const hasExplicitEmbedUrl = typeof av?.embedUrl === "string";
  const embedUrl = hasExplicitEmbedUrl ? av.embedUrl.trim() : DEFAULT_AVATAR_EMBED_URL;
  const shouldMountIframe = Boolean(av && av.enabled && !isOffline && embedUrl);
  const videoActive = Boolean(stageState?.video?.active || av?.suppressedByVideo);
  const highlightIdx = Number.isInteger(av?.activeAwardHighlightIndex)
    ? av.activeAwardHighlightIndex
    : -1;
  const speakingText = String(av?.speakingText || "").trim();

  if (!av || !av.enabled || isOffline || !embedUrl || videoActive) {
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
  isOlderStageState,
  cancelStageReveal,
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
