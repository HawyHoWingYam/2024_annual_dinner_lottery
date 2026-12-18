const test = require("node:test");
const assert = require("node:assert/strict");
const sm = require("./stageStateMachine.cjs");
const { MODES, isEditableTarget, mcShortcut, cueAllowed } = require("./mcKeys.cjs");
const admin = require("../admin/directorStatus.cjs");

const phases = ["standby", "drawing", "animating", "lockout", "holding", "fading"];
const modes = ["face", "upper", "full", "manual", "auto", "audio", "video", "human"];
const directorModes = [...modes, "live"];
const liveStates = ["off", "starting", "on", "stopping", "returning"];
const targets = [
  ...["", "text", "search", "email", "password", "url", "tel", "number", "date"]
    .map(type => ({ tagName: "input", type })),
  { tagName: "input" }, { tagName: "textarea" }, { tagName: "select" },
  { tagName: "div", isContentEditable: true }
].map(target => ({ target, editable: true })).concat([
  ...["range", "checkbox", "radio", "button", "submit", "reset", "color", "file"]
    .map(type => ({ tagName: "input", type })),
  { tagName: "button" }, { tagName: "div" }, { tagName: "span" }, null
].map(target => ({ target, editable: false })));

const panic = { action: "panic-hide" };
const shortcuts = [
  ["KeyX", "X", panic],
  ...modes.map((mode, i) => ["Digit" + (i + 1), "!@#$%^&*"[i], { action: "set-mode", mode }]),
  ["Digit9", "(", null], ["Numpad9", "9", null], ["KeyM", "M", null], ["KeyB", "B", null],
  ["KeyV", "V", { action: "speak-preset", presetId: "void_redraw" }]
];
const controls = ["Space", "Enter", "Escape", "ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown"];

function checkKeys(phase, context, { target, editable }, exhaustive = false) {
  assert.equal(isEditableTarget(target), editable);
  assert.equal(admin.editingField(target), editable);
  const base = {
    target, isEditableTarget: editable, ctrlKey: false, altKey: false, metaKey: false,
    repeat: false, isComposing: false, defaultPrevented: false
  };
  for (const [code, key, command] of exhaustive ? shortcuts : [shortcuts[0]]) {
    const keyCode = code.startsWith("Digit") ? code.charCodeAt(5) : key.charCodeAt(0);
    const event = { ...base, code, key, shiftKey: true, keyCode };
    assert.deepEqual(mcShortcut(event), editable ? null : command);
    assert.equal(sm.resolveKeyAction(phase, event, context), "ignore");
    assert.equal(sm.shouldSwallowKey(phase, event, context), false);
  }

  const { drawKeyLocked, videoFullscreen, stageMode } = context;
  const award = stageMode === "award";
  for (const code of controls) {
    const event = { ...base, code, key: code === "Space" ? " " : code, shiftKey: false };
    const arrow = code.startsWith("Arrow");
    let action = "ignore";
    if (!drawKeyLocked && !videoFullscreen && !editable) {
      if (phase === "holding" && !arrow) action = "dismiss";
      if (phase === "standby" && code !== "Escape") {
        const next = code === "ArrowRight" || code === "ArrowDown";
        if (award) action = !arrow ? "award-advance" : next ? "award-next" : "award-prev";
        else action = !arrow ? "draw" : next ? "next-prize" : "prev-prize";
      }
    }
    const swallow = drawKeyLocked || (!editable &&
      (videoFullscreen || award || phase !== "standby" || code !== "Escape"));
    assert.equal(mcShortcut(event), null);
    assert.equal(sm.resolveKeyAction(phase, event, context), action);
    assert.equal(sm.shouldSwallowKey(phase, event, context), swallow);
    if (drawKeyLocked && !exhaustive) {
      for (const modifier of ["ctrlKey", "metaKey", "altKey"]) {
        assert.equal(sm.shouldSwallowKey(phase, { ...event, [modifier]: true }, context), false);
      }
    }
  }
}

function mulberry32(seed) {
  return () => {
    let n = seed = (seed + 0x6D2B79F5) | 0;
    n = Math.imul(n ^ n >>> 15, n | 1);
    n ^= n + Math.imul(n ^ n >>> 7, n | 61);
    return ((n ^ n >>> 14) >>> 0) / 4294967296;
  };
}

const internal = {
  tier: "Grand", pool: "Office FT", role: "FT", group: "OFFICE",
  ticketNo: "TKT-0042", winnerQuota: 30, allowedTiers: ["Grand"], isFt: true
};
const prize = { ...internal, prizeId: "p1", itemName: "Camera", displayLabel: "A", count: 2 };
const forbidden = /"(?:tier|pool|role|group|ticketNo|winnerQuota|allowedTiers|isFt)":|Small|Medium|Large|Grand|\b(?:FT|PT|Guest)\b|TKT-|頭獎|特等獎|[一二三]等獎|[大小]獎/i;
const roles = [
  { voiceId: "a", personality: "lively", emotion: "neutral" },
  { voiceId: "a", personality: "lively", emotion: "excited" },
  { voiceId: "a", personality: "playful", emotion: "playful" },
  { voiceId: "b", personality: "lively", emotion: "neutral" }
];

function checkRoles(d, pick) {
  const installed = admin.installedRoles(d);
  const expected = d.mode === "audio" || d.rehearsal?.demoVoices || !d.pack.roles.length
    ? null : d.pack.roles;
  assert.deepEqual(installed, expected);
  const current = pick(roles);
  for (const preset of admin.QUICK_PRESETS) {
    const available = !expected || expected.some(r => r.voiceId === current.voiceId &&
      r.personality === preset.personality && r.emotion === preset.emotion);
    assert.equal(admin.presetAvailable(d, current.voiceId, preset), available);
  }
  if (!installed) return;
  const from = pick(installed);
  for (const field of ["voiceId", "personality", "emotion"]) {
    const value = pick(roles)[field];
    const result = admin.selectInstalledRole(installed, from, field, value);
    const candidates = installed.filter(r => r[field] === value &&
      (field === "voiceId" || r.voiceId === from.voiceId) &&
      (field !== "emotion" || r.personality === from.personality));
    if (candidates.length) assert.ok(candidates.includes(result));
    else assert.ok(!result);
  }
}

const regressions = {
  serverEpoch: s => ({ serverEpoch: s.serverEpoch - 1, version: s.version + 1 }),
  version: s => ({ version: s.version - 1 }),
  showSeq: s => ({ showSeq: s.showSeq - 1 }),
  attempt: s => ({ round: { ...s.round, attempt: s.round.attempt - 1 } }),
  status: s => ({ round: { ...s.round, status: "pending" } }),
  director: s => ({ director: { ...s.director, revision: s.director.revision - 1 } }),
  stage: s => ({ director: { ...s.director, stage: {
    ...s.director.stage, revision: s.director.stage.revision - 1
  } } })
};

function checkMachine(machine, regression) {
  const { phase, stageState, pendingStageState } = machine;
  const latest = pendingStageState ?? stageState;
  assert.ok(Object.values(sm.STAGE_PHASES).includes(phase));
  if (phase === "standby") assert.equal(pendingStageState, null);
  const before = JSON.stringify(machine);
  assert.throws(() => sm.transitionPhase(machine, phase), /Invalid stage phase transition/);
  let probe = machine;
  for (let i = 0; i < 5 && probe.phase !== "standby"; i++) {
    probe = sm.transitionPhase(probe, phases[(phases.indexOf(probe.phase) + 1) % phases.length]);
  }
  for (const end of [probe, sm.cancelStageReveal(machine)]) {
    assert.equal(end.phase, "standby");
    assert.equal(end.pendingStageState, null);
    assert.equal(end.stageState, latest);
  }
  const stale = { ...latest, ...regressions[regression](latest), drawKeyLocked: !latest.drawKeyLocked };
  assert.equal(sm.isOlderStageState(latest, stale), true);
  const rejected = sm.receiveStageState(machine, stale);
  assert.equal(rejected.applied, false);
  assert.equal(rejected.deferred, false);
  assert.equal(rejected.machine, machine);
  assert.equal(machine.stageState, stageState);
  assert.equal(machine.pendingStageState, pendingStageState);
  assert.equal(JSON.stringify(machine), before);
}

function checkUI(machine, subStage, focus, disconnected, draft, pick, hit) {
  const { phase, stageState: s } = machine;
  const full = machine.pendingStageState ?? s;
  const effective = sm.getEffectiveAvatarStageState(machine);
  const { director: d, avatar, video } = full;
  const { stage } = d;
  assert.deepEqual(effective.avatar, avatar);
  assert.deepEqual(effective.director, d);
  assert.deepEqual(effective.video, video);
  const videoFullscreen = sm.isVideoFullscreenActive(s);
  assert.equal(videoFullscreen, s.video.active && s.video.mode === "fullscreen");
  checkKeys(phase, { drawKeyLocked: s.drawKeyLocked, stageMode: s.stageMode, videoFullscreen }, focus);
  const ready = phase === "standby" && !s.drawKeyLocked && !videoFullscreen &&
    s.stageMode === "lottery" && s.round.status === "completed";
  assert.equal(sm.canStartDraw(phase, s), ready);
  assert.equal(sm.canSelectPrize(phase, s), ready);

  const view = sm.resolveAvatarStageViewModel({
    stageState: effective, phase, revealSubStage: subStage, revealWinnerCount: pick([1, 3])
  });
  const guide = admin.liveVoiceGuide(full, draft);
  const context = admin.showContext(d, disconnected);
  if (disconnected) assert.deepEqual(context, { kind: "unknown", label: "場次待核對" });
  const outputs = [sm.formatNextDrawViewModel(s, phase), sm.formatRevealViewModel(s.nextPrize),
    view, admin.roundNotice(full), context, guide];
  assert.doesNotMatch(JSON.stringify(outputs), forbidden);

  assert.equal(cueAllowed(full, panic), true);
  if (!avatar.enabled) {
    if (avatar.mode === "manual") hit("manual panic");
    assert.equal(view.shouldMountIframe, false);
    assert.equal(cueAllowed(full, { action: "speak-preset" }), false);
    assert.equal(cueAllowed(full, { action: "set-expression" }), false);
    assert.deepEqual([guide.tone, guide.action, guide.disabled], ["blocked", null, true]);
  }
  if (!avatar.enabled || !avatar.online || d.noRig || video.active ||
      avatar.suppressedByVideo || subStage === "rain") {
    assert.deepEqual([view.visible, view.pauseRender, view.slot, view.speakingText,
      view.activeAwardHighlightIndex], [false, true, "hidden", "", -1]);
  } else if (phase === "standby" && s.stageMode === "award" && avatar.mode === "auto") {
    assert.equal(view.slot, s.award.step === "cover" ? "award-cover-side" :
      s.award.winners.length === 1 ? "reveal-single-side" : "corner-right");
  }

  const { input, output } = stage.selected;
  const effectiveInput = draft.input ?? input;
  // Empty draft input with a changed output is tracked separately at directorStatus.cjs:202.
  const mismatch = effectiveInput && (effectiveInput !== input || (draft.output ?? output) !== output);
  if (!stage.connected || !avatar.enabled || full.videos.active.active || d.voiceDisabled ||
      (d.rehearsal && !d.rehearsal.enableDevices) || !stage.audioReady || d.noRig ||
      !input || !stage.liveReady || mismatch) {
    assert.notEqual(guide.action, "takeover");
  }
  if (guide.action === "takeover") hit("takeover");
  checkRoles(d, pick);
}

test("1,000 seeded show steps preserve stage, MC and director invariants", () => {
  const random = mulberry32(0x4f17a);
  const pick = values => values[Math.floor(random() * values.length)];
  const counts = new Map();
  const hit = key => counts.set(key, (counts.get(key) || 0) + 1);
  const choices = admin.roleChoices();
  let release;
  let subStage = "idle";
  let machine = sm.createStageMachine({
    ...internal, serverEpoch: 2, version: 10, showSeq: 10, stageMode: "lottery",
    nextPrize: prize, stats: { prizes: [prize] }, currentRoundPrizeId: prize.prizeId,
    round: { roundId: "round-01", attempt: 2, status: "completed" },
    drawKeyLocked: false, video: { active: false }, videos: { active: { active: false } },
    avatar: { enabled: true, online: true, mode: "auto", suppressedByVideo: false },
    director: { revision: 10, mode: "face", live: "off", offline: false, pack: { roles },
      stage: { revision: 10, connected: true, audioReady: true, liveReady: true,
        selected: { input: "mic", output: "pa" } } }
  });

  function receive(next) {
    const busy = machine.phase !== "standby";
    const old = machine.stageState;
    const result = sm.receiveStageState(machine, next);
    assert.equal(result.applied, !busy);
    assert.equal(result.deferred, busy);
    machine = result.machine;
    assert.equal(machine.pendingStageState, busy ? next : null);
    if (busy) assert.deepEqual(machine.stageState, { ...old, drawKeyLocked: next.drawKeyLocked });
    else assert.equal(machine.stageState, next);
  }

  for (let step = 1; step <= 1000; step++) {
    try {
      const { phase, stageState } = machine;
      const busy = phase !== "standby";
      const s = machine.pendingStageState ?? stageState;
      const roll = random();
      if (busy && roll < 0.07) {
        hit("cancel " + phase);
        machine = sm.cancelStageReveal(machine);
        subStage = "idle";
      } else if (roll < 0.46 && (busy || sm.canStartDraw(phase, s))) {
        if (subStage === "roof") subStage = "rain";
        else if (subStage === "rain") subStage = "cards";
        else {
          const next = phases[(phases.indexOf(phase) + 1) % phases.length];
          machine = sm.transitionPhase(machine, next);
          subStage = next === "animating" ? "roof" : "idle";
        }
      } else if (roll < 0.56 && roll >= 0.46) {
        receive({ ...s, drawKeyLocked: !s.drawKeyLocked });
        if (busy) hit("busy lock only");
      } else {
        const event = pick(["panic", "restore", "award", "video", "director", "reset", "reset"]);
        const enabled = event === "panic" ? false : event === "restore" ? true : s.avatar.enabled;
        const mode = event === "video" ? pick(["corner", "fullscreen"]) : null;
        const video = { active: !!mode, mode };
        const award = event === "award" ? {
          step: pick(["cover", "page"]), winners: pick([["Ana"], ["Ana", "Bo"]])
        } : null;
        const avatar = {
          enabled, online: random() > 0.15, suppressedByVideo: video.active,
          mode: pick(["manual", "auto"]), slotOverride: "corner-right",
          speakingText: "Hello", activeAwardHighlightIndex: 0
        };
        const director = {
          revision: s.director.revision + 1, mode: pick(directorModes), live: pick(["off", "off", ...liveStates]),
          offline: random() < 0.5, noRig: random() < 0.12, pendingLive: random() < 0.2,
          readingName: random() < 0.3, active: pick([null, { kind: "name" }, { kind: "preset" }]),
          studioDisabled: random() < 0.2, voiceDisabled: random() < 0.12,
          rehearsal: pick([null, null, { enableDevices: true }, { enableDevices: false, demoVoices: true }]),
          pack: { roles: pick([roles, roles.slice(1), []]), edgeRoles: pick([[], roles.slice(0, 1)]) },
          stage: {
            revision: s.director.stage.revision + 1, connected: random() > 0.1,
            audioReady: random() > 0.1, liveReady: random() > 0.2,
            selected: { input: random() < 0.15 ? "" : "mic", output: "pa" }
          }
        };
        const next = {
          ...s, version: s.version + Number(event === "reset"), showSeq: s.showSeq + 1,
          stageMode: award ? "award" : "lottery", award, video, videos: { active: video },
          avatar, director, drawKeyLocked: event !== "reset" && random() < 0.3,
          round: { ...s.round, status: event === "director" ? "started" : "completed" }
        };
        receive(next);
        if (busy && next.drawKeyLocked !== s.drawKeyLocked) hit("busy mixed lock");
        if (enabled !== s.avatar.enabled) hit((busy ? "busy " : "idle ") + event);
      }

      const local = pick(roles).voiceId;
      const previous = release;
      release = choices.begin("voiceId", local);
      if (previous) previous();
      assert.equal(choices.waiting("voiceId"), true);
      assert.equal(choices.value("voiceId", "server"), local);
      if (random() < 0.3) {
        release();
        release = null;
        assert.equal(choices.waiting("voiceId"), false);
        assert.equal(choices.value("voiceId", "server"), "server");
      }

      const stale = pick(Object.keys(regressions));
      checkMachine(machine, stale);
      const focus = pick(targets);
      const disconnected = random() < 0.2;
      const draft = pick([{}, { input: "mic" }, { output: "pa" }, { input: "other" },
        { output: "" }, { input: "", output: "other-pa" }]);
      checkUI(machine, subStage, focus, disconnected, draft, pick, hit);

      const { director, avatar, video, award, drawKeyLocked } = machine.stageState;
      hit(machine.phase);
      hit(subStage);
      hit(director.mode);
      hit("live " + director.live);
      hit("stale " + stale);
      hit(focus.editable ? "editable" : "noneditable");
      if (drawKeyLocked) hit("locked");
      if (video.active) hit(video.mode);
      if (award) hit(award.step === "cover" ? "cover" : "page " + award.winners.length);
      if (!avatar.online) hit("offline");
      if (director.noRig) hit("noRig");
      if (!director.stage.connected) hit("stage disconnected");
      if (disconnected) hit("disconnected");
    } catch (error) {
      error.message = "Step " + step + " (" + machine.phase + ") " + error.message;
      throw error;
    }
  }

  for (const key of [...phases, ...directorModes, ...liveStates.map(v => "live " + v),
    ...Object.keys(regressions).map(v => "stale " + v), ...phases.slice(1).map(v => "cancel " + v),
    "roof", "rain", "cards", "idle panic", "idle restore", "busy panic", "busy restore",
    "manual panic", "locked", "busy lock only", "busy mixed lock", "fullscreen", "corner",
    "cover", "page 1", "page 2", "offline", "noRig", "stage disconnected", "disconnected",
    "editable", "noneditable", "takeover"]) {
    assert.ok(counts.get(key) > 0, "Missing coverage for " + key);
  }
});

test("MC shortcuts and stage controls across every focus, phase, lock, video and stage mode", () => {
  assert.deepEqual(Object.values(sm.STAGE_PHASES), phases);
  assert.deepEqual(MODES.map(([mode]) => mode), modes);
  for (const focus of targets) {
    for (const phase of phases) {
      for (const drawKeyLocked of [false, true]) {
        for (const videoFullscreen of [false, true]) {
          for (const stageMode of ["lottery", "award"]) {
            checkKeys(phase, { drawKeyLocked, videoFullscreen, stageMode }, focus, true);
          }
        }
      }
    }
  }
});
