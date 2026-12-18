const { randomUUID } = require("node:crypto");
const path = require("node:path");
const bridge = require("./avatarBridge");
const show = require("./showController");
const tts = require("./ttsService");
const { automaticPhrase } = require("./edgeScripts");
const { buildClipUrl } = require("./recordedClipsStore");

const MODES = ["auto", "manual", "face", "upper", "full", "audio", "video", "human"];
const CAMERA = new Set(["face", "upper", "full"]);
const NO_RIG = new Set(["audio", "video", "human"]);
const NO_SPEECH = new Set(["video", "human"]);
const ok = extra => ({ ok: true, ...extra });
const fail = error => ({ ok: false, error });
const cleanError = value => String(value || "播放未確認").slice(0, 160);
const emotionFaces = {
  happy: "happy", excited: "starry", surprised: "shocked", tense: "focused", touched: "cry", playful: "wink"
};

// All clocks below are failure deadlines or deliberate pauses. Only an output
// acknowledgement can mark a name read or advance a queue.
function createDirector({
  channel, service, getShow, setShow, getAwards, changed, initial, interruptedRoundId, demoVoices = false,
  pauseMs = 420, startTimeout = 6500, synthesisTimeout = 10000, blankNameSpeechText = false, recordedClips = null
}) {
  let mode = MODES.includes(initial?.mode) ? initial.mode : "auto";
  let personality = initial?.personality ?? "lively";
  let emotion = initial?.emotion ?? "neutral";
  let autoGestureSwap = true;
  let micLocked = false;
  let pendingRole = null;
  let pendingRoleId = null;
  // An interrupted draw still owns its role. Never reconstruct a cue or
  // a previous pending change from disk.
  let segment = interruptedRoundId ? { kind: "draw", id: interruptedRoundId, cancelled: true } : null;
  let sequence = null;
  let active = null;
  let lastFailed = null;
  let pendingInsert = null;
  let pendingMode = null;
  let paused = false;
  let revision = 0;
  let generation = 0;
  let guard = null;
  let gap = null;
  let mute = { status: initial?.avatar?.enabled === false ? "unknown" : "idle", seq: 0 };
  let panicRevision = initial?.avatar?.enabled === false ? randomUUID() : null;
  let message = "";
  let lastEnded = "";
  let playbackRevision = randomUUID();
  let muteDeadline = null;
  let closed = false;
  let sfxMuted = false;
  let sfxVolume = 0.75;
  const av = () => getShow().avatar;
  const role = () => ({ voiceId: av().voiceId, personality, emotion });
  const blocked = () => !av().enabled || av().slotOverride === "hidden" || getShow().video.active;
  const automatic = () => !NO_SPEECH.has(mode) && mode !== "manual";
  const enabled = () => !blocked() && !NO_SPEECH.has(mode);
  const failureAtPosition = () => Boolean(lastFailed && sequence?.items[sequence.next] === lastFailed.item);
  const view = () => ({
    mode, autoGestureSwap, micLocked, noRig: NO_RIG.has(mode), personality, emotion, pendingRole, pendingRoleId,
    playbackRevision, pendingMode, paused, revision, message,
    segment: segment?.kind || null, mute: mute.status, panicRevision, lastEnded,
    sfxMuted, sfxVolume,
    active: active ? { id: active.id, kind: active.item.kind, status: active.status, text: active.item.text } : null,
    failed: lastFailed ? { id: lastFailed.id, text: lastFailed.item.text,
      kind: lastFailed.item.kind, atPosition: failureAtPosition() } : null,
    queued: pendingInsert?.kind === "recorded" ? "自訂預錄聲音" : pendingInsert?.text || "",
    progress: sequence ? {
      sectionId: sequence.sectionId, step: sequence.step, page: sequence.page,
      next: sequence.next, total: sequence.items.length,
      completed: sequence.completed.size, completedIndexes: [...sequence.completed].sort((a,b) => a-b),
      displayOnly: sequence.displayOnly,
      titles: sequence.items.map(i => i.text), revision: sequence.revision, needsReview: sequence.needsReview
    } : null
  });
  function notify(reason = "mc-status") {
    if (closed) return;
    revision++;
    changed(reason);
  }
  function updateAvatar(command) {
    const r = show.applyAvatarControl(getShow(), command);
    if (r.ok) setShow(r.showState);
    return r;
  }
  function highlight(index = -1, text = "") {
    if (av().activeAwardHighlightIndex !== index || av().speakingText !== text) {
      updateAvatar({ action: "set-award-highlight", index, text });
    }
  }
  function configure(options = {}) {
    const config = {
      mode: NO_RIG.has(mode) ? "manual" : mode,
      noRig: NO_RIG.has(mode), ...role(), autoGestureSwap, micLocked,
      // Studio interprets null as explicit neutral. Release overrides with inherit.
      leftEye: av().leftEye ?? "inherit", rightEye: av().rightEye ?? "inherit", mouth: av().mouth ?? "inherit",
      expression: bridge.mapLogicalExpressionToStudio(emotionFaces[emotion] || av().expression),
      ...options
    };
    channel.send("config", { config });
    return config;
  }
  function activePackRoles() {
    if (demoVoices) return null;
    const status = service?.getPackStatus?.();
    if (!status || !status.activeVersion || !Array.isArray(status.roles) || status.roles.length === 0) return null;
    return status.roles;
  }
  function activeEdgeVoices() {
    const status = service?.getPackStatus?.();
    if (!status || !status.edgeVersion || !Array.isArray(status.edgeRoles) || status.edgeRoles.length === 0) return null;
    return new Set(status.edgeRoles.map(r => r.voiceId));
  }
  function sameRoleTuple(a, b) {
    return a.voiceId === b.voiceId && a.personality === b.personality && a.emotion === b.emotion;
  }
  function isRoleCovered(candidate) {
    if (mode === "audio") {
      const edgeVoices = activeEdgeVoices();
      return !edgeVoices || edgeVoices.has(candidate.voiceId);
    }
    const roles = activePackRoles();
    if (!roles) return true;
    return roles.some(r => sameRoleTuple(r, candidate));
  }
  const unsupportedRole = () => fail("目前音庫未包含此聲線及角色組合，請選擇已安裝預設組合");
  function pickSupportedRole(roles, preferredVoiceId) {
    return roles.find(r => r.voiceId === preferredVoiceId && r.personality === "lively" && r.emotion === "neutral")
      || roles.find(r => r.voiceId === preferredVoiceId)
      || roles.find(r => r.voiceId === "female_lively" && r.personality === "lively" && r.emotion === "neutral")
      || roles.find(r => r.personality === "lively" && r.emotion === "neutral")
      || roles[0];
  }
  function reconcilePackRoles({ notifyChange = true, sendConfig = true } = {}) {
    if (closed) return false;
    const edge = mode === "audio" ? activeEdgeVoices() : null;
    if (mode === "audio" && !edge) return false;
    const roles = edge ? Array.from(edge, voiceId => ({ voiceId, personality, emotion })) : activePackRoles();
    if (!roles) return false;
    let updated = false;
    if (pendingRole) {
      const queued = {
        voiceId: pendingRole.voiceId,
        personality: pendingRole.personality,
        emotion: pendingRole.emotion ?? emotion
      };
      if (edge ? !edge.has(queued.voiceId) : !roles.some(r => sameRoleTuple(r, queued))) {
        pendingRole = null;
        pendingRoleId = null;
        message = "音庫已更新，待切角色組合已不再支援，請重新選擇";
        updated = true;
      }
    }
    const current = role();
    const idle = !segment && !active;
    if (idle && !roles.some(r => sameRoleTuple(r, current))) {
      const fallback = pickSupportedRole(roles, edge ? "female_lively" : current.voiceId);
      personality = fallback.personality;
      emotion = fallback.emotion;
      if (fallback.voiceId !== av().voiceId) {
        updateAvatar({ action: "set-voice", voiceId: fallback.voiceId });
      }
      message = "目前角色組合不喺已安裝音庫，已自動切至支援嘅預設組合";
      if (sendConfig && !closed && av().enabled && channel.view().connected) configure();
      updated = true;
    }
    if (updated && notifyChange) notify("mc-pack-reconcile");
    return updated;
  }
  function applyRole(sendConfig = true) {
    if (segment || active) return;
    // A pointer may have changed since this role was queued.
    if (!pendingRole || !isRoleCovered({ emotion, ...pendingRole })) {
      reconcilePackRoles({ notifyChange: false, sendConfig });
      return;
    }
    const next = pendingRole;
    pendingRole = null;
    pendingRoleId = null;
    personality = next.personality;
    if (Object.hasOwn(next, "emotion") && next.emotion !== undefined) {
      emotion = next.emotion;
    }
    if (next.voiceId !== av().voiceId) updateAvatar({ action: "set-voice", voiceId: next.voiceId });
    if (sendConfig) configure();
  }
  function setRole(cmd) {
    const base = pendingRole || role();
    const next = {
      voiceId: cmd.voiceId ?? base.voiceId,
      personality: cmd.personality ?? base.personality
    };
    if (typeof next.voiceId !== "string" || !Object.hasOwn(tts.VOICE_PROFILES, next.voiceId) ||
        !tts.PERSONALITIES?.some(p => p.id === next.personality)) return fail("無效聲線或性格");
    const nextPending = pendingRole && Object.hasOwn(pendingRole, "emotion")
      ? { ...next, emotion: pendingRole.emotion }
      : next;
    if (!isRoleCovered({ emotion, ...nextPending })) return unsupportedRole();
    const sameAsCurrent = nextPending.voiceId === av().voiceId &&
      nextPending.personality === personality &&
      (!Object.hasOwn(nextPending, "emotion") || nextPending.emotion === emotion);
    pendingRole = sameAsCurrent ? null : nextPending;
    pendingRoleId = pendingRole && randomUUID();
    applyRole();
    notify("mc-role");
    return ok();
  }
  function setPreset(cmd) {
    reconcilePackRoles({ notifyChange: false, sendConfig: false });
    const base = pendingRole
      ? { voiceId: pendingRole.voiceId, personality: pendingRole.personality, emotion: pendingRole.emotion ?? emotion }
      : role();
    const next = {
      voiceId: cmd.voiceId ?? base.voiceId,
      personality: cmd.personality ?? base.personality,
      emotion: cmd.emotion ?? base.emotion
    };
    if (typeof next.voiceId !== "string" || !Object.hasOwn(tts.VOICE_PROFILES, next.voiceId) ||
        !tts.PERSONALITIES?.some(p => p.id === next.personality) ||
        !tts.EMOTIONS?.some(e => e.id === next.emotion)) {
      return fail("無效聲線、性格或情緒預設");
    }
    if (!isRoleCovered(next)) return unsupportedRole();
    pendingRole = next.voiceId === av().voiceId && next.personality === personality && next.emotion === emotion
      ? null
      : next;
    pendingRoleId = pendingRole && randomUUID();
    applyRole();
    notify("mc-role");
    return ok();
  }
  reconcilePackRoles({ notifyChange: false, sendConfig: false });
  function deadline(fn, ms) {
    if (closed) return null;
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  }
  function rememberFailure(item) {
    if (item.kind === "recorded" && lastFailed?.item.kind === "name") return;
    // The cursor does not move for an interjection. Two different failures
    // can therefore have the same page revision and next position.
    lastFailed = { id: randomUUID(), item, held: Boolean(sequence && (sequence.hold || paused || !automatic())) };
  }
  function stop(reason, { hold = true, panic = false, remember = false } = {}) {
    if (closed) return;
    generation++;
    clearTimeout(guard);
    guard = null;
    clearTimeout(gap);
    gap = null;
    if (remember && active) rememberFailure(active.item);
    else if (!remember) lastFailed = null;
    active = null;
    pendingInsert = null;
    if (panic || pendingMode) playbackRevision = randomUUID();
    pendingMode = null;
    paused = hold;
    if (sequence && hold) sequence.hold = true;
    message = reason;
    highlight();
    const seq = channel.send("stop", { panic, ...(panic && { showSeq: getShow().showSeq }) });
    clearTimeout(muteDeadline);
    muteDeadline = null;
    if (panic) {
      mute = { status: "pending", seq };
      muteDeadline = deadline(() => {
        muteDeadline = null;
        if (mute.seq === seq && mute.status === "pending") {
          mute.status = "unknown";
          notify("mc-mute-timeout");
        }
      }, 1000);
    }
    if (!panic && mute.status === "pending") mute.status = "unknown";
    if (segment?.kind === "draw") segment.cancelled = true;
    // A standalone clip might be interrupted instead of
    // reporting ended. The next performance must pick up the requested role.
    if (!panic && av().enabled) applyRole();
    notify("mc-stop");
  }
  function lost(reason) {
    if (closed) return;
    stop(reason, { remember: true });
    if (!av().enabled) mute.status = "unknown";
    notify("mc-offline");
  }
  function playbackFailure(id, reason) {
    if (active?.id !== id) return;
    stop(cleanError(reason), { remember: true });
  }
  function canServe() {
    if (closed || blocked()) return "主持暫停、隱藏或正播放影片";
    if (NO_SPEECH.has(mode)) return "目前為影片或純舞台，請先手動選擇播音模式";
    if (!channel.view().connected) return "未連接正式主投影";
    return "";
  }
  function clipUrl(clip) {
    const rel = path.relative(service.cacheDir, clip.filePath).split(path.sep);
    if (rel.some(part => !part || part === "..") || !/\.(wav|mp3)$/i.test(rel.at(-1))) return "";
    return "/api/avatar/audio/" + rel.map(encodeURIComponent).join("/") + "?v=" +
      encodeURIComponent(clip.sha256 || clip.version || generation);
  }
  function visual(item, clip) {
    const isName = item.kind === "name";
    const choreography = !NO_RIG.has(mode) && !isName && clip?.choreography ? clip.choreography : null;
    const preset = item.motionPreset || clip?.motionPreset || choreography?.motionPreset || choreography?.fallbackPreset;
    const phrase = !NO_RIG.has(mode) && automaticPhrase(item, clip?.spokenText);
    const card = (item.kind === "insert" || (item.kind === "void" && item.clipKey === "soundboard_void_redraw")) &&
      /^soundboard_(countdown|congrats|bonus_hype|claim_remind|void_redraw)$/.exec(item.clipKey || "")?.[1];
    const expression = isName ? "focused" : emotionFaces[emotion] || item.expression || choreography?.expression || "happy";
    const keyframes = bridge.MOTION_PRESETS[preset] ||
      (choreography?.fallbackPreset ? bridge.MOTION_PRESETS[choreography.fallbackPreset] : null) || [];
    const propList = Array.isArray(item.props) && item.props.length > 0
      ? item.props
      : (choreography?.props || item.props || []);
    return {
      expression: bridge.mapLogicalExpressionToStudio(expression),
      motionPreset: preset, keyframes,
      ...(card ? { card } : {}),
      ...(phrase ? { phrase } : {}),
      ...(choreography ? { choreography: { ...choreography, props: [...choreography.props] } } : {}),
      props: bridge.buildAvatarPartsPatch(propList),
      nameReading: isName,
      segments: Array.isArray(clip?.segments)
        ? clip.segments.map(({ lang, startMs, endMs, text, visemes }) => ({
            lang, startMs, endMs, text: isName ? "" : text,
            ...(Array.isArray(visemes) && visemes.length > 0
              ? { visemes: visemes.map(({ startMs: s, endMs: e, viseme }) => ({ startMs: s, endMs: e, viseme })) }
              : {})
          }))
        : []
    };
  }
  function resolveRecordedClip(id) {
    return typeof recordedClips === "function" ? recordedClips(id) : recordedClips?.getClip?.(id);
  }
  function isRecordedClipProtected(clipId) {
    return typeof clipId === "string" && [active?.item, pendingInsert, lastFailed?.item]
      .some(item => item?.kind === "recorded" && item.clipId === clipId);
  }
  function recordedBlock() {
    if (lastFailed?.item.kind === "name") {
      return { ...fail("請先處理未完成的讀名"), status: 409, code: "UNRESOLVED_NAME_FAILURE" };
    }
    if (closed) return { ...fail("主持服務已關閉"), status: 503 };
    if (mode === "audio") return { ...fail("3A 核音備援只播已核對的 Edge 音檔，不能播放自訂預錄聲音"), status: 409 };
    if (pendingMode) return { ...fail("演出模式即將切換，請稍後再插播"), status: 409 };
    if (!enabled()) return { ...fail("請確認主持已啟用、可見且處於播音模式，並停止影片"), status: 409 };
    return null;
  }
  async function playRecordedClip(clipId) {
    const rejection = recordedBlock();
    if (rejection) return rejection;
    if (typeof clipId !== "string" || !/^clip_[a-f0-9]{16}$/.test(clipId)) {
      return { ...fail("無效預錄聲音編號"), status: 400, code: "INVALID_CLIP_ID" };
    }
    const clip = resolveRecordedClip(clipId);
    if (!clip || clip.id !== clipId) return { ...fail("找不到預錄聲音"), status: 404, code: "NOT_FOUND" };
    return speak({
      kind: "recorded", clipId, clipKey: "recorded:" + clipId, text: "",
      expression: "happy", props: [], synthesizeIfMissing: false
    });
  }
  async function dispatch(item) {
    const recorded = item.kind === "recorded";
    if (recorded) {
      const rejection = recordedBlock();
      if (rejection) return rejection;
    }
    const error = canServe();
    if (error) {
      rememberFailure(item);
      if (sequence) sequence.hold = true;
      paused = true;
      message = error;
      notify();
      return fail(error);
    }
    if (active) return fail("上一句仍未完成");
    const id = randomUUID();
    const token = generation;
    active = { id, item, status: "loading" };
    lastFailed = null;
    message = "";
    notify("mc-loading");
    const current = () => !closed && active?.id === id && token === generation && !blocked();
    guard = deadline(() => {
      guard = null;
      playbackFailure(id, "準備語音逾時");
    }, synthesisTimeout);
    try {
      let clip = null, recording = null;
      if (recorded) {
        // Recheck after queueing or retry. Never send the catalog's filename-bearing URL to Stage.
        recording = resolveRecordedClip(item.clipId);
        if (!recording || recording.id !== item.clipId || typeof recording.url !== "string" ||
            !recording.url.startsWith("/api/recorded-clips/files/") ||
            !Number.isFinite(recording.durationMs) || recording.durationMs <= 0) {
          throw new Error("預錄聲音不可用，請重新掃描");
        }
      } else {
        const opts = { ...role(), text: item.text, clipKey: item.clipKey, winner: item.winner,
          edgeOnly: mode === "audio", nameReading: item.kind === "name" };
        clip = item.silent ? null : service.resolveCachedClip(opts);
        if (!clip && !item.silent && item.synthesizeIfMissing && !opts.edgeOnly) {
          clip = await service.synthesizeToCache({ ...opts, timeoutMs: 4500 });
        }
        if (!current()) return fail("播報已取消");
        if (!item.silent && (!clip || (opts.edgeOnly && !clip.verified))) {
          throw new Error(opts.edgeOnly ? "未有符合本次名單及聲線嘅已核音備援" : "本機缺少對應語音，請核對名單及音庫");
        }
      }
      const cues = visual(item, clip);
      const durationMs = recording?.durationMs || clip?.durationMs || Math.round((cues.keyframes.at(-1)?.t || 0.8) * 1000);
      const audioUrl = recorded ? buildClipUrl(item.clipId, recording.version) : clip && clipUrl(clip);
      if (!item.silent && !audioUrl) throw new Error("本地音訊不可用");
      if (!current()) return fail("播報已取消");
      clearTimeout(guard);
      guard = null;
      active.status = "sent";
      active.durationMs = durationMs;
      const isName = item.kind === "name";
      const playText = isName && blankNameSpeechText ? "" : (clip?.spokenText || item.text);
      const sentSeq = channel.send("play", {
        ...((isName || item.kind === "cover") && sequence ? {
          awardRevision: sequence.revision, page: sequence.page,
          awardSectionId: sequence.sectionId, awardStep: sequence.step
        } : {}),
        cueId: id, ...cues, durationMs, audioUrl,
        ...(recorded ? { kind: "recorded", text: "", segments: [], silent: false } : { text: playText, silent: !!item.silent }),
        noRig: NO_RIG.has(mode), ...role()
      });
      if (!current()) return fail("主投影已離線，請核對播報");
      active.seq = sentSeq;
      guard = deadline(() => {
        guard = null;
        playbackFailure(id, "主投影未確認開始播放");
      }, startTimeout);
      notify("mc-sent");
      return ok({ cueId: id, durationMs, status: "sent" });
    } catch (err) {
      if (current()) playbackFailure(id, err.message);
      return fail(message || "播報已取消");
    }
  }

  function nextName() {
    if (!sequence || sequence.hold || sequence.needsReview || sequence.next >= sequence.items.length || paused || !automatic() ||
        active || !enabled() || av().awardPresenterMode !== "aimc") return;
    const item = sequence.items[sequence.next];
    void dispatch(item);
  }
  function lotteryCongrats() {
    if (segment?.kind !== "draw" || !segment.openEnded || !segment.revealed || segment.cancelled ||
        segment.sent || paused || !automatic() || !enabled() || active || pendingInsert) return;
    const { prize, count } = segment;
    segment.sent = true;
    void dispatch({
      kind: "congrats",
      clipKey: "lottery_congrats_" + (count === 1 ? "single_" : "multi_") + prize.prizeId,
      text: tts.buildLotteryCongratsScript(prize, count), expression: "happy",
      props: count === 1 ? ["prop_golden_onigiri"] : [], motionPreset: "congrats_bow",
      silent: !!av().lotteryVoiceMuted
    });
  }
  function continueFlow() {
    if (!enabled() || active || closed) return;
    if (pendingInsert) {
      const item = pendingInsert;
      pendingInsert = null;
      void dispatch(item);
      return;
    }
    if (paused) return;
    if (segment?.kind === "draw") lotteryCongrats();
    else nextName();
  }

  function advance(id) {
    if (closed || active?.id !== id || active.status !== "playing") return false;
    clearTimeout(guard);
    guard = null;
    const item = active.item;
    active = null;
    lastEnded = item.text;
    highlight();
    if (item.kind === "opening" && segment?.kind === "draw") segment.openEnded = true;
    if (sequence?.items[sequence.next] === item) {
      // A cursor can move backwards, skip positions or point at a namesake.
      // Only the matching terminal acknowledgement counts as completion.
      sequence.completed.add(sequence.next);
      sequence.next++;
      if (item.kind === "name" && !NO_RIG.has(mode)) {
        configure({ expression: "happy", motionPreset: "name_nod",
          keyframes: bridge.MOTION_PRESETS.name_nod, durationMs: 430 });
      }
    }
    if (pendingMode) {
      const next = pendingMode;
      pendingMode = null;
      switchMode(next);
    }
    applyRole();
    if (!active && (!paused || pendingInsert)) {
      clearTimeout(gap);
      gap = null;
      gap = deadline(() => { gap = null; continueFlow(); }, item.kind === "name" ? pauseMs : 100);
    }
    notify("mc-ended");
    return true;
  }
  function page({ edited = false, displayOnly } = {}) {
    if (closed) return;
    const state = getShow();
    const sections = getAwards();
    const current = state.stageMode === "award" && show.buildAwardStageView(sections, state.award);
    stop("", { hold: false });
    sequence = null;
    // Selecting another award, just like turning a page, keeps the MC for
    // this presentation. Only the display-only preference is per section.
    const continuing = current && segment?.kind === "award";
    const sameSection = continuing && current.sectionId === segment.id;
    if (!continuing) {
      segment = null;
      applyRole();
      reconcilePackRoles({ notifyChange: false, sendConfig: false });
    }
    if (!current) return;
    const onlyDisplay = displayOnly === undefined ? Boolean(sameSection && segment.displayOnly) : Boolean(displayOnly);
    segment = { kind: "award", id: current.sectionId, displayOnly: onlyDisplay };
    const section = sections.find(s => s.sectionId === current.sectionId);
    const items = current.step === "cover"
      ? [{ kind: "cover", text: tts.buildAwardCoverScript(current), clipKey: tts.buildAwardCoverKey(current.sectionId),
           expression: "happy", props: ["prop_matsuri_fan"], motionPreset: "greet_wave" }]
      : current.winners.map((person, index) => {
          const globalIndex = current.globalStartIndex + index;
          const winner = section.winners[globalIndex];
          return {
            kind: "name", index, winner, text: tts.buildAwardWinnerScript(person),
            clipKey: tts.buildAwardWinnerKey(current.sectionId, globalIndex, winner),
            motionPreset: "name_read", props: []
          };
        });
    sequence = { items, next: 0, completed: new Set(), hold: false, displayOnly: onlyDisplay,
      revision: randomUUID(), needsReview: edited, sectionId: current.sectionId, step: current.step, page: current.page };
    if (edited || onlyDisplay || blocked() || av().awardPresenterMode !== "aimc" || NO_SPEECH.has(mode)) {
      sequence.hold = true;
      paused = true;
      if (edited) message = "名單已更新，請核對並指定繼續位置";
    }
    notify("mc-page");
    nextName();
  }
  function exitAward() {
    if (closed) return;
    stop("", { hold: false });
    sequence = null;
    segment = null;
    applyRole();
    notify();
  }
  function round(event, data) {
    if (closed) return;
    const roundId = data.roundId || data.round?.roundId;
    if (event === "saved") {
      stop("", { hold: false });
      sequence = null;
      segment = null;
      reconcilePackRoles({ notifyChange: false, sendConfig: false });
      segment = { kind: "draw", id: roundId };
      notify();
      return;
    }
    if (event === "started") {
      // A redisplay is visual only. It must never replay a past celebration.
      const replay = data.round?.attempt > 1;
      if (replay || !segment || segment.id !== roundId) {
        stop("", { hold: false });
        segment = { kind: "draw", id: roundId, cancelled: replay };
      }
      segment.prize = data.prize;
      segment.count = data.winners?.length || 1;
      if (segment.cancelled || !enabled() || !automatic() || paused) {
        segment.cancelled = true;
        return;
      }
      void dispatch({
        kind: "opening",
        clipKey: (data.prize.isRedraw ? "lottery_redraw_" : "lottery_open_") + data.prize.prizeId,
        text: tts.buildLotteryOpenScript(data.prize), expression: "starry",
        props: ["prop_matsuri_fan"], motionPreset: "roof_open_hype", silent: !!av().lotteryVoiceMuted
      });
      return;
    }
    if (segment?.kind !== "draw" || segment.id !== roundId) return;
    if (event === "revealed") {
      segment.revealed = true;
      lotteryCongrats();
    }
    if (event === "completed") {
      // Dismissing the cards doesn't cancel an accepted handoff or a
      // reserved redraw line. Their predecessor can still be waiting for
      // its start ACK. Only its real end may release the next action.
      segment = null;
      if (active && active.status !== "playing" && !handoffPending() && !voidPromptPending()) {
        stop("", { hold: false });
      }
      if (lastFailed && ["opening", "congrats"].includes(lastFailed.item.kind)) lastFailed = null;
      applyRole();
      notify();
    }
  }

  function switchMode(next) {
    if (!MODES.includes(next)) return fail("無效演出模式");
    if (!av().enabled) return fail("請先解除緊急停止");
    // Reselecting the backup already on air must not stop a name, drop a
    // queued card or reset the cursor. Only cancel a pending return to the rig.
    if (next === mode && NO_RIG.has(next)) {
      if (pendingMode) {
        playbackRevision = randomUUID();
        pendingMode = null;
        notify("mc-mode");
      }
      return ok();
    }
    if (active && next !== mode && !NO_RIG.has(next)) {
      if (pendingMode !== next) playbackRevision = randomUUID();
      pendingInsert = null;
      pendingMode = next;
      notify();
      return ok({ waiting: true });
    }
    const previous = mode;
    if (NO_RIG.has(next)) {
      // Invalidate requests sent before the operator switched to fallback.
      if (!pendingMode) playbackRevision = randomUUID();
      stop("請核對進度後手動繼續");
    } else if (pendingMode) {
      playbackRevision = randomUUID();
    }
    mode = next;
    pendingMode = null;
    reconcilePackRoles({ notifyChange: false, sendConfig: false });
    if (next === "manual") {
      pendingInsert = null;
      paused = true;
    }
    if (NO_RIG.has(previous) && !NO_RIG.has(next)) paused = true;
    configure({ startCamera: CAMERA.has(mode), stopCamera: !CAMERA.has(mode) });
    notify("mc-mode");
    if (next === "auto" && !lastFailed && !sequence?.needsReview && !sequence?.hold && !NO_RIG.has(previous) && !blocked()) {
      paused = false;
      continueFlow();
    }
    return ok();
  }

  function report(body) {
    if (closed) return false;
    const { event, cueId } = body;
    if (event === "muted" || event === "mute-failed") {
      if (mute.seq !== body.seq || mute.status !== "pending") return false;
      clearTimeout(muteDeadline);
      muteDeadline = null;
      mute.status = event === "muted" ? "confirmed" : "unknown";
      notify("mc-muted");
      return true;
    }
    if (!active || active.status === "loading" || !Number.isSafeInteger(active.seq) ||
        active.id !== cueId || active.seq !== body.seq || blocked()) return false;
    if (event === "started" && active.status === "playing") return body.retry === true;
    if (event === "started" && active.status === "sent") {
      active.status = "playing";
      clearTimeout(guard);
      guard = null;
      const duration = Number.isFinite(body.durationMs) ? body.durationMs : active.durationMs;
      guard = deadline(() => {
        guard = null;
        playbackFailure(cueId, "未能確認播放完成");
      }, Math.max(4000, Math.min(180000, duration + 3500)));
      const item = active.item;
      if (item.kind === "name") highlight(item.index, item.text);
      notify("mc-started");
      return true;
    }
    if (event === "ended") return advance(cueId);
    if (event === "failed") {
      playbackFailure(cueId, body.detail);
      return true;
    }
    return false;
  }

  function onVoid(item) {
    if (closed) return;
    if (!automatic() || !enabled() || paused) return;
    // A manual redraw card may already own the spoken line, including
    // during the gap before it starts. Do not append a second copy.
    if (voidPromptPending()) return ok({ waiting: true });
    const result = speak(item);
    // A full insert slot or a pending handoff is rejected synchronously.
    // A dispatch failure has its own recovery state and message.
    if (!item.silent && result?.ok === false) {
      message = "已作廢，未排入補抽提示。" + result.error;
      notify();
    }
    return result;
  }

  function speak(item) {
    if (closed) return fail("主持服務已關閉");
    if (!enabled()) return fail("請確認主持已啟用且沒有播放影片");
    if (pendingMode) return fail("演出模式即將切換，請稍後再插播");
    // The reserved slot also belongs to the first operator during the
    // inter-sentence gap, when there is no active cue to test against.
    if (pendingInsert) return fail("已有一句等候插播");
    if (active) {
      if (active.item.clipKey === item.clipKey && active.item.text === item.text) return fail("同一句正在播放");
      pendingInsert = item;
      notify();
      return ok({ waiting: true });
    }
    clearTimeout(gap);
    gap = null;
    return dispatch(item);
  }
  function control(cmd) {
    if (closed) return fail("主持服務已關閉");
    const action = String(cmd.action || "").trim().toLowerCase();
    if (action === "panic-hide") {
      panicRevision = randomUUID();
      if (pendingRole) pendingRoleId = randomUUID();
      // Preserve the cursor and completed positions, but fence off commands
      // sent before the stop or while the stage was disabled.
      if (sequence) sequence.revision = randomUUID();
      updateAvatar({ action });
      stop("緊急停止。核對輸出後先恢復。", { panic: true });
      if (!channel.view().connected) {
        clearTimeout(muteDeadline);
        muteDeadline = null;
        mute.status = "unknown";
      }
      return ok();
    }
    if (action === "restore") {
      if (!panicRevision || cmd.panicRevision !== panicRevision || av().enabled) {
        return fail("急停狀態已更新，請核對最新狀態後再恢復");
      }
      clearTimeout(muteDeadline);
      muteDeadline = null;
      panicRevision = null;
      playbackRevision = randomUUID();
      if (sequence) sequence.revision = randomUUID();
      updateAvatar({ action });
      paused = true;
      message = "靜音待命，請手動選擇下一步";
      mute = { seq: 0, status: "idle" };
      applyRole(false);
      configure({ stopCamera: true });
      notify();
      return ok();
    }
    if (!av().enabled && action !== "dismiss") return fail("緊急停止中，請先按獨立恢復鍵");
    // Older consoles may omit the revision. Panic and restore have separate guards.
    const stalePlayback = Object.hasOwn(cmd, "expectedPlaybackRevision") && cmd.expectedPlaybackRevision !== playbackRevision;
    if (action === "set-mode" && stalePlayback) {
      return fail("播報狀態已改變，請核對後重試");
    }
    switch (action) {
      case "set-mode": return switchMode(cmd.mode);
      case "set-voice":
      case "set-role": return setRole(cmd);
      case "set-preset": return setPreset(cmd);
      case "cancel-role":
        if (Object.hasOwn(cmd, "expectedRoleId") && cmd.expectedRoleId !== pendingRoleId) {
          return fail("待切角色已更新，請先核對最新選擇");
        }
        pendingRole = null;
        pendingRoleId = null;
        break;
      case "set-emotion":
        if (!tts.EMOTIONS?.some(v => v.id === cmd.emotion)) return fail("無效情緒");
        if (pendingRole && Object.hasOwn(pendingRole, "emotion") && activePackRoles() && mode !== "audio") {
          return fail("待切角色組合仍在排隊，請使用完整預設切換");
        }
        if (!isRoleCovered({ ...role(), emotion: cmd.emotion }) ||
            (pendingRole && !Object.hasOwn(pendingRole, "emotion") &&
              !isRoleCovered({ ...pendingRole, emotion: cmd.emotion }))) return unsupportedRole();
        emotion = cmd.emotion;
        if (!getShow().video.active && active?.item.kind !== "name") configure();
        break;
      case "pause":
        stop("已暫停，請核對讀名位置", { remember: true });
        break;
      case "resume":
      case "skip":
      case "retry":
      case "read-from": {
        if (!enabled() || active) return fail("請先確認已停聲");
        if (pendingInsert) return fail("已有一句等候插播，請待播畢或先停聲");
        if (Object.hasOwn(cmd, "expectedFailure") && cmd.expectedFailure !== (lastFailed?.id ?? null)) {
          return fail("待處理的播報已改變，請重新核對");
        }
        if ((Object.hasOwn(cmd, "revision") && cmd.revision !== (sequence?.revision ?? null)) ||
            (Object.hasOwn(cmd, "expectedPosition") && cmd.expectedPosition !== (sequence?.next ?? null))) {
          return fail("播報進度已改變，請核對最新位置");
        }
        if (stalePlayback) return fail("播報狀態已改變，請核對播報進度再試");
        if (sequence?.needsReview && action !== "read-from") return fail("名單已改變，請指定繼續位置");
        const retryItem = lastFailed?.item;
        if (action === "retry" && !retryItem) return fail("目前沒有待重試的播報");
        if (action === "read-from") {
          if (!sequence || cmd.revision !== sequence.revision || !Number.isInteger(cmd.index) || !sequence.items[cmd.index]) {
            return fail("名單已改變，請重新選擇");
          }
          sequence.next = cmd.index;
          sequence.needsReview = false;
        }
        const failedInsert = retryItem && !failureAtPosition();
        if (action === "skip" && !failedInsert && sequence && sequence.next < sequence.items.length) sequence.next++;
        // Retrying or dropping a sound card must not release a list that
        // was already on hold when the operator requested that card.
        paused = Boolean(failedInsert && lastFailed.held && (action === "retry" || action === "skip"));
        if (sequence && !paused) {
          sequence.hold = false;
          sequence.displayOnly = false;
        }
        message = "";
        lastFailed = null;
        mute.status = "idle";
        if (action === "retry" && retryItem) void dispatch(retryItem);
        else if (!paused && sequence && sequence.next < sequence.items.length) void dispatch(sequence.items[sequence.next]);
        else continueFlow();
        break;
      }
      case "preload-tracking": {
        const stage = channel.view();
        if (!stage.connected || !stage.rigReady || !enabled() || NO_RIG.has(mode))
          return fail("請先連接主投影及角色");
        if (CAMERA.has(mode) || stage.cameraActive || active || getShow().video.active ||
            stage.trackerPreload === "loading")
          return fail("請在停聲及未開啟鏡頭時預載追蹤模型");
        channel.send("operator", { action });
        return ok();
      }
      case "retry-rig":
      case "calibrate":
      case "reconnect-camera":
      case "stop-camera":
      case "refresh-devices":
      case "set-devices":
      case "dismiss":
        if (!channel.view().connected) return fail("未連接正式主投影");
        if (action === "set-devices" && (active || getShow().video.active)) {
          return fail("請先停聲再設定裝置");
        }
        if (action === "reconnect-camera" && !CAMERA.has(mode)) return fail("請先選擇追蹤模式");
        channel.send("operator", {
          action, mode, ...role(),
          camera: String(cmd.camera || "").slice(0, 180),
          output: String(cmd.output || "").slice(0, 180),
          roundId: String(cmd.roundId || "").slice(0, 100), attempt: cmd.attempt
        });
        return ok();
      case "set-sfx": {
        let nextMuted = sfxMuted, nextVolume = sfxVolume;
        if (Object.hasOwn(cmd, "sfxMuted")) {
          if (typeof cmd.sfxMuted !== "boolean") return fail("無效音效靜音設定");
          nextMuted = cmd.sfxMuted;
        }
        if (Object.hasOwn(cmd, "sfxVolume")) {
          const raw = cmd.sfxVolume;
          const volume = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
          if (!Number.isFinite(volume) || volume < 0 || volume > 1) return fail("音效音量須介乎 0% 至 100%");
          nextVolume = Math.round(volume * 100) / 100;
        }
        sfxMuted = nextMuted;
        sfxVolume = nextVolume;
        if (channel.view().connected) {
          channel.send("operator", { action: "set-sfx", sfxMuted, sfxVolume });
        }
        break;
      }
      case "set-mocap-config": {
        const swap = Object.hasOwn(cmd, "autoGestureSwap");
        const lock = Object.hasOwn(cmd, "micLocked");
        if ((!swap && !lock) || (swap && typeof cmd.autoGestureSwap !== "boolean") ||
            (lock && typeof cmd.micLocked !== "boolean")) return fail("無效動捕聯動設定");
        if (swap) autoGestureSwap = cmd.autoGestureSwap;
        if (lock) micLocked = cmd.micLocked;
        if (!getShow().video.active && !NO_RIG.has(mode)) {
          channel.send("config", { config: { mode, autoGestureSwap, micLocked, mappingOnly: true } });
        }
        break;
      }
      case "set-slot":
      case "set-award-presenter":
      case "set-lottery-mute":
      case "set-expression": {
        if (action === "set-expression" && active?.item.kind === "name") {
          return fail("讀名期間維持原有姿勢，請在讀完後再選動作");
        }
        const r = updateAvatar(cmd);
        if (!r.ok) return r;
        if (r.interruptRequired) stop("主持已暫停");
        if (action === "set-expression" && !getShow().video.active && !NO_RIG.has(mode)) {
          const expression = bridge.mapLogicalExpressionToStudio(av().expression);
          if (!Array.isArray(cmd.props) && !cmd.motionPreset) {
            configure({ expression });
            break;
          }
          const motionPreset = Object.hasOwn(bridge.MOTION_PRESETS, cmd.motionPreset) ? cmd.motionPreset : undefined;
          const keyframes = bridge.MOTION_PRESETS[motionPreset] || [];
          configure({
            expression,
            props: bridge.buildAvatarPartsPatch(av().props),
            // A selected pose (including idle) replaces the previous manual
            // action. Emotion changes and the speech timeline are independent.
            replaceGesture: true, motionPreset, keyframes, durationMs: (keyframes.at(-1)?.t || 0) * 1000
          });
        }
        break;
      }
      default: return fail("不支援嘅主持操作");
    }
    notify();
    return ok();
  }
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(guard);
    guard = null;
    clearTimeout(gap);
    gap = null;
    clearTimeout(muteDeadline);
    muteDeadline = null;
    generation++;
    active = null;
    pendingInsert = null;
    pendingMode = null;
  }
  // A new draw or redisplay would discard a queued mode change.
  const handoffPending = () => pendingMode !== null;
  // Saving a new round stops the previous audio. Do not cut a real void
  // announcement short or drop one reserved behind another line. The host
  // still has immediate access to stop and all recovery controls.
  function voidPrompt() {
    for (const item of [active?.item, pendingInsert]) {
      if (!item || item.silent) continue;
      if (item.kind === "void") return "auto";
      if (item.kind === "insert" && item.clipKey === "soundboard_void_redraw") return "manual";
    }
    return null;
  }
  const voidPromptPending = () => voidPrompt() !== null;
  return { view, role, control, report, round, page, exitAward, speak, handoffPending,
    playRecordedClip, isRecordedClipProtected,
    voidPrompt, voidPromptPending, onVoid, lost, stop, close, reconcilePackRoles };
}

module.exports = { createDirector, MODES };
