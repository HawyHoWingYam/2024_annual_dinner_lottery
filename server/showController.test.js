const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createDefaultShowState,
  paginateWinners,
  buildAwardStageView,
  presentAwardSection,
  navigateAward,
  exitAward,
  clearPresentedAwards,
  applyVideoControl,
  presentAwardWithLinkedVideo,
  applyVideoTelemetry,
  buildStageVideoView
} = require("./showController");

const SAMPLE_SECTIONS = [
  {
    sectionId: "AWD-01",
    title: "長期服務獎（5 年）",
    subtitle: "感謝五年付出",
    perPage: 2,
    videoFile: "readout.mp4",
    winners: [
      { index: 0, name: "甲", department: "中環分店", note: "5年" },
      { index: 1, name: "乙", department: "旺角分店", note: "5年" },
      { index: 2, name: "丙", department: "廠房", note: "5年" }
    ]
  },
  {
    sectionId: "AWD-02",
    title: "傑出表現獎",
    subtitle: "",
    perPage: 1,
    videoFile: "",
    winners: [
      { index: 0, name: "丁", department: "營運部", note: "最佳店長" },
      { index: 1, name: "戊", department: "品管部", note: "品質卓越" }
    ]
  }
];

const SAMPLE_PLAYLIST = [
  {
    filename: "opening.mp4",
    title: "開場影片",
    url: "/server/data/videos/opening.mp4",
    defaultMode: "fullscreen",
    defaultLoop: false,
    defaultEndBehavior: "auto-hide"
  },
  {
    filename: "readout.mp4",
    title: "頒獎唸名",
    url: "/server/data/videos/readout.mp4",
    defaultMode: "corner",
    defaultLoop: false,
    defaultEndBehavior: "hold-frame"
  }
];

test("award presentation supports cover -> paginated winners -> prev/next -> exit preserving checklist", () => {
  let show = createDefaultShowState();
  assert.equal(paginateWinners(SAMPLE_SECTIONS[0].winners, 2).length, 2);

  // Enter with cover
  const entered = presentAwardSection(show, SAMPLE_SECTIONS, { sectionId: "AWD-01", skipCover: false });
  assert.equal(entered.ok, true);
  show = entered.showState;
  assert.equal(show.stageMode, "award");
  assert.deepEqual(show.award.presentedSectionIds, ["AWD-01"]);

  let view = buildAwardStageView(SAMPLE_SECTIONS, show.award);
  assert.equal(view.step, "cover");
  assert.equal(view.winners.length, 0);
  assert.equal(view.hasPrev, false);
  assert.equal(view.hasNext, true);

  // Advance from cover -> page 0
  let nav = navigateAward(show, SAMPLE_SECTIONS, { action: "advance" });
  assert.equal(nav.ok, true);
  assert.equal(nav.changed, true);
  show = nav.showState;
  view = buildAwardStageView(SAMPLE_SECTIONS, show.award);
  assert.equal(view.step, "winners");
  assert.equal(view.page, 0);
  assert.deepEqual(view.winners.map(w => w.name), ["甲", "乙"]);
  assert.equal(view.hasPrev, true);
  assert.equal(view.hasNext, true);

  // Next -> page 1
  nav = navigateAward(show, SAMPLE_SECTIONS, { action: "next" });
  show = nav.showState;
  view = buildAwardStageView(SAMPLE_SECTIONS, show.award);
  assert.equal(view.page, 1);
  assert.deepEqual(view.winners.map(w => w.name), ["丙"]);
  assert.equal(view.hasNext, false);

  // Prev -> page 0 -> prev -> cover
  show = navigateAward(show, SAMPLE_SECTIONS, { action: "prev" }).showState;
  assert.equal(show.award.page, 0);
  show = navigateAward(show, SAMPLE_SECTIONS, { action: "prev" }).showState;
  assert.equal(show.award.step, "cover");

  // Exit back to lottery standby
  show = exitAward(show).showState;
  assert.equal(show.stageMode, "lottery");
  assert.deepEqual(show.award.presentedSectionIds, ["AWD-01"]);

  show = clearPresentedAwards(show);
  assert.deepEqual(show.award.presentedSectionIds, []);
});

test("video control supports play, pause, mid-playback fullscreen<->corner morph without reloading, next/prev, and ended behaviors", () => {
  let show = createDefaultShowState();

  // Play first video
  let res = applyVideoControl(show, SAMPLE_PLAYLIST, { action: "play" });
  assert.equal(res.ok, true);
  show = res.showState;
  assert.equal(show.video.active, true);
  assert.equal(show.video.filename, "opening.mp4");
  assert.equal(show.video.mode, "fullscreen");
  assert.equal(show.video.status, "playing");
  const cmdSeqAfterLoad = show.video.commandSeq;

  // Mid-playback morph fullscreen -> corner + corner position + size + loop (commandSeq MUST stay unchanged)
  res = applyVideoControl(show, SAMPLE_PLAYLIST, {
    action: "config",
    mode: "corner",
    corner: "top-left",
    cornerSize: "lg",
    loop: true
  });
  assert.equal(res.ok, true);
  show = res.showState;
  assert.equal(show.video.mode, "corner");
  assert.equal(show.video.corner, "top-left");
  assert.equal(show.video.cornerSize, "lg");
  assert.equal(show.video.loop, true);
  assert.equal(show.video.commandSeq, cmdSeqAfterLoad);
  assert.equal(show.video.commandType, "config");

  // Preload URL points to next item
  assert.equal(buildStageVideoView(show, SAMPLE_PLAYLIST).preloadUrl, "/server/data/videos/readout.mp4");

  // Next video applies item defaults (readout.mp4 defaults to corner + hold-frame)
  res = applyVideoControl(show, SAMPLE_PLAYLIST, { action: "next" });
  show = res.showState;
  assert.equal(show.video.filename, "readout.mp4");
  assert.equal(show.video.mode, "corner");
  assert.equal(show.video.endBehavior, "hold-frame");
  assert.equal(show.video.loop, false);

  // Ended telemetry under hold-frame keeps video active in ended-hold
  let telRes = applyVideoTelemetry(show, {
    filename: "readout.mp4",
    commandSeq: show.video.commandSeq,
    ended: true,
    currentTime: 12,
    duration: 12
  });
  assert.equal(telRes.stateChanged, true);
  show = telRes.showState;
  assert.equal(show.video.active, true);
  assert.equal(show.video.status, "ended-hold");

  // Switch to auto-hide and end opening.mp4 -> automatically hides video
  show = applyVideoControl(show, SAMPLE_PLAYLIST, { action: "prev" }).showState;
  assert.equal(show.video.filename, "opening.mp4");
  assert.equal(show.video.endBehavior, "auto-hide");
  telRes = applyVideoTelemetry(show, {
    filename: "opening.mp4",
    commandSeq: show.video.commandSeq,
    ended: true
  });
  assert.equal(telRes.stateChanged, true);
  show = telRes.showState;
  assert.equal(show.video.active, false);
  assert.equal(show.video.status, "stopped");
});

test("presentAwardWithLinkedVideo atomically enters award winners and starts linked corner video", () => {
  const show = createDefaultShowState();
  const res = presentAwardWithLinkedVideo(show, SAMPLE_SECTIONS, SAMPLE_PLAYLIST, {
    sectionId: "AWD-01",
    skipCover: true,
    playLinkedVideo: true,
    videoMode: "corner"
  });
  assert.equal(res.ok, true);
  assert.equal(res.showState.stageMode, "award");
  assert.equal(res.showState.award.step, "winners");
  assert.equal(res.showState.video.active, true);
  assert.equal(res.showState.video.filename, "readout.mp4");
  assert.equal(res.showState.video.mode, "corner");
});

test("draw key lock is transient show state and never interrupts playback", () => {
  const { applyAvatarControl } = require("./showController");
  const initial = createDefaultShowState();
  assert.equal(initial.drawKeyLocked, false);
  initial.video.active = true;
  initial.video.status = "playing";
  initial.avatar.speakingText = "繼續";
  let show = initial;
  for (const locked of [true, false]) {
    const result = applyAvatarControl(show, { action: "set-draw-key-lock", locked });
    assert.equal(result.ok, true);
    assert.equal(result.interruptRequired, false);
    assert.deepEqual(result.showState, { ...show, drawKeyLocked: locked, showSeq: show.showSeq + 1 });
    assert.equal(show.drawKeyLocked, !locked);
    show = result.showState;
  }
});

test("applyAvatarControl supports panic-hide, voice selection, award presenter mode, and video suppression", () => {
  const { applyAvatarControl, buildStageAvatarView } = require("./showController");
  let show = createDefaultShowState();
  assert.equal(show.avatar.enabled, true);
  assert.equal(show.avatar.voiceId, "female_lively");
  assert.equal(show.avatar.awardPresenterMode, "aimc");

  const voiceRes = applyAvatarControl(show, { action: "set-voice", voiceId: "male_host" });
  assert.equal(voiceRes.ok, true);
  show = voiceRes.showState;
  assert.equal(show.avatar.voiceId, "male_host");

  const panicRes = applyAvatarControl(show, { action: "panic-hide" });
  assert.equal(panicRes.ok, true);
  assert.equal(panicRes.interruptRequired, true);
  show = panicRes.showState;
  assert.equal(show.avatar.enabled, false);

  const restoreRes = applyAvatarControl(show, { action: "restore" });
  show = restoreRes.showState;
  assert.equal(show.avatar.enabled, true);

  const stageAvatar = buildStageAvatarView(show, { studioUrl: "http://127.0.0.1:5173" });
  assert.equal(stageAvatar.suppressedByVideo, false);
  assert.match(stageAvatar.embedUrl, /character=onigiri_mc&stage=1/);
});

test("panic-hide pauses audible video, fences stale ends and requires explicit play after restore", () => {
  const { applyAvatarControl } = require("./showController");
  const list = [{ filename: "tone.webm", title: "Tone", url: "/tone.webm" }];
  const playing = applyVideoControl(createDefaultShowState(), list, {
    action: "load-play", muted: false, volume: 0.5
  }).showState;
  assert.equal(playing.video.muted, false);
  assert.equal(playing.video.status, "playing");
  const panic = applyAvatarControl(playing, { action: "panic-hide" }).showState;
  assert.equal(panic.video.status, "paused");
  assert.equal(panic.video.commandSeq, playing.video.commandSeq + 1);
  for (const action of ["play", "toggle", "load-play", "next", "prev"]) {
    assert.equal(applyVideoControl(panic, list, { action }).ok, false);
  }
  const stale = applyVideoTelemetry(panic, { ended: true, commandSeq: playing.video.commandSeq });
  const restored = applyAvatarControl(stale.showState, { action: "restore" }).showState;
  assert.equal(restored.video.status, "paused");
  assert.equal(applyVideoControl(restored, list, { action: "play" }).showState.video.status, "playing");
});

const {
  findAwardSection, reconcileAwardStateWithSections, clampVolume,
  reconcileVideoStateWithPlaylist, applyAvatarControl
} = require("./showController");

test("stage avatar stays offline for invalid studio URLs and preserves valid studio status", () => {
  const { buildStageAvatarView } = require("./showController");
  const state = createDefaultShowState();
  for (const studioUrl of [null, "", "   ", 123, "not-a-url", "javascript:alert(1)", "ftp://studio.test"]) {
    for (const live2dOnline of [null, true, false]) {
      const view = buildStageAvatarView(state, { studioUrl, live2dOnline });
      assert.equal(view.embedUrl, "");
      assert.equal(view.online, false);
    }
  }

  const suffix = "/?mode=pet&character=onigiri_mc&stage=1&externalAudio=1&role=stage_primary" +
    (process.env.MC_INFERENCE === "cpu" ? "&inference=cpu" : "");
  const local = "http://127.0.0.1:5173";
  const defaults = buildStageAvatarView(state);
  assert.equal(defaults.embedUrl, local + suffix);
  assert.equal(defaults.online, null);
  for (const base of [local, "https://studio.test"]) {
    for (const live2dOnline of [null, true, false]) {
      const view = buildStageAvatarView(state, { studioUrl: ` ${base}/// `, live2dOnline });
      assert.equal(view.embedUrl, base + suffix);
      assert.equal(view.online, live2dOnline);
    }
  }
});

test("pagination uses safe sizes and preserves exact and partial pages", () => {
  const list = Array.from({ length: 11 }, (_, i) => i);
  for (const size of [0, -1, NaN, Infinity, 1.5, "2", null, undefined, 2 ** 53]) {
    assert.deepEqual(paginateWinners(list, size), [list.slice(0, 10), [10]]);
  }
  for (const input of [null, {}, "abc", []]) assert.deepEqual(paginateWinners(input), []);
  assert.deepEqual(paginateWinners([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
  assert.deepEqual(paginateWinners([1, 2, 3], 2), [[1, 2], [3]]);
  assert.deepEqual(paginateWinners([1, 2], 1), [[1], [2]]);
});

test("section selection trims strings only and normalizes presentation history", () => {
  const state = createDefaultShowState();
  const sections = [null, undefined, {}, { sectionId: "[object Object]" }, { sectionId: "1" }, ...SAMPLE_SECTIONS];
  for (const sectionId of [1, {}, ["AWD-01"], null, undefined, " ", ""]) {
    assert.equal(findAwardSection(sections, sectionId), null);
    assert.equal(presentAwardSection(state, sections, { sectionId }).ok, false);
  }
  const sectionId = " AWD-01 ";
  assert.equal(findAwardSection(sections, sectionId), SAMPLE_SECTIONS[0]);
  for (const history of [{}, "bad", ["AWD-01", "AWD-01"]]) {
    state.award.presentedSectionIds = history;
    const result = presentAwardSection(state, sections, { sectionId });
    assert.deepEqual(result.showState.award.presentedSectionIds, ["AWD-01"]);
  }
});

test("empty or malformed winner lists stay on cover for all forward actions", () => {
  for (const winners of [undefined, null, [], "bad", { length: 1 }]) {
    const sections = [{ sectionId: "S", winners }];
    const { showState } = presentAwardSection(createDefaultShowState(), sections, { sectionId: "S", skipCover: true });
    assert.equal(showState.award.step, "cover");
    const view = buildAwardStageView(sections, { ...showState.award, step: "winners", page: 4 });
    assert.deepEqual([view.step, view.page, view.globalStartIndex, view.hasPrev, view.hasNext, view.winners],
      ["cover", 0, 0, false, false, []]);
    for (const action of ["next", "advance", "reveal"]) {
      assert.deepEqual(navigateAward(showState, sections, { action }), { ok: true, changed: false, showState });
    }
    assert.deepEqual(navigateAward(showState, sections, { action: "goto", page: 0 }),
      { ok: false, error: "這個頒獎部分目前沒有得獎名單頁面" });
  }
});

test("stage view projects only trimmed public fields and clamps page offsets", () => {
  const winner = { name: " A ", department: " B ", note: " C ", winnerId: "id", pronunciation: "alias",
    ticketNo: "T", participantId: "P", pool: "FT", tier: "Grand", extra: true };
  const sections = [{ sectionId: "S", title: 42, subtitle: " Sub ", videoFile: " v.mp4 ",
    perPage: 2, winners: [winner, null, undefined, 5, winner] }];
  const view = (page, step = "winners") => buildAwardStageView(sections, { activeSectionId: "S", step, page });
  const empty = { name: "", department: "", note: "" };
  assert.deepEqual(view(0).winners, [{ name: "A", department: "B", note: "C" }, empty]);
  assert.deepEqual(view(1).winners, [empty, empty]);
  assert.deepEqual([view(0).title, view(0).subtitle, view(0).videoFile], ["42", "Sub", "v.mp4"]);
  for (const page of [-2, 0, 1.5, "1", NaN]) {
    assert.deepEqual([view(page).page, view(page).globalStartIndex], [0, 0]);
  }
  assert.deepEqual([view(99).page, view(99).globalStartIndex], [2, 4]);
  assert.equal(view(2, "cover").globalStartIndex, 0);
});

test("goto accepts only in-range safe integers and decimal digit strings", () => {
  const state = presentAwardSection(createDefaultShowState(), SAMPLE_SECTIONS, { sectionId: "AWD-01" }).showState;
  const go = page => navigateAward(state, SAMPLE_SECTIONS, { action: "goto", page });
  for (const page of ["", "   ", null, undefined, false, true, [], [1], {}, -1, 1.5, 2, "1.0", "1e0", "+1", Infinity]) {
    const result = go(page);
    assert.equal(result.ok, false);
    assert.match(result.error, /^無效的頁碼：/);
  }
  for (const page of [0, 1, "1", " 01 "]) assert.equal(go(page).showState.award.page, Number(page));
  state.award = { ...state.award, step: "winners", page: 0.5 };
  assert.equal(navigateAward(state, SAMPLE_SECTIONS, { action: "next" }).showState.award.page, 1);
});

test("reconciliation clears stale speech and highlights once on deletion, shrink or emptying", () => {
  const state = createDefaultShowState();
  state.stageMode = "award";
  state.award = { activeSectionId: "S", page: 2, step: "winners", presentedSectionIds: ["S", "T", "gone"] };
  Object.assign(state.avatar, { activeAwardHighlightIndex: 4, speakingText: "old" });
  const other = [null, undefined, {}, { sectionId: "T" }];
  for (const [count, mode, step, page] of [[null, "lottery", "cover", 0], [2, "award", "winners", 1], [0, "award", "cover", 0]]) {
    const sections = count === null ? other : [...other, { sectionId: "S", perPage: 1, winners: Array(count).fill({}) }];
    const next = reconcileAwardStateWithSections(state, sections);
    assert.equal(next.stageMode, mode);
    assert.deepEqual(next.award, { activeSectionId: count === null ? null : "S", step, page,
      presentedSectionIds: count === null ? ["T"] : ["S", "T"] });
    assert.equal(next.showSeq, state.showSeq + 1);
    assert.equal(next.avatar.activeAwardHighlightIndex, -1);
    assert.equal(next.avatar.speakingText, "");
    assert.deepEqual(reconcileAwardStateWithSections(next, sections), next);
  }
  const inactive = reconcileAwardStateWithSections({ ...state, stageMode: "lottery" }, other);
  assert.deepEqual(inactive.award, { activeSectionId: null, step: "cover", page: 0, presentedSectionIds: ["T"] });
});

test("linked playback failures are atomic and forward both revision conflicts", () => {
  const state = createDefaultShowState();
  const play = (input, videoFile, options = {}) => presentAwardWithLinkedVideo(input,
    [{ ...SAMPLE_SECTIONS[0], videoFile }], SAMPLE_PLAYLIST,
    { sectionId: "AWD-01", playLinkedVideo: true, ...options }, { playbackRevision: 7 });
  for (const [input, file, options] of [
    [applyAvatarControl(state, { action: "panic-hide" }).showState, "readout.mp4"],
    [state, undefined], [state, "  "], [state, "missing.mp4"],
    [state, "readout.mp4", { expectedVideoCommandSeq: 1 }],
    [state, "readout.mp4", { expectedPlaybackRevision: 6 }]
  ]) {
    const before = structuredClone(input);
    const result = play(input, file, options);
    assert.equal(result.ok, false);
    assert.deepEqual(input, before);
    if (options) assert.deepEqual([result.conflict, result.status, result.code], [true, 409, "STALE_VIDEO_COMMAND"]);
  }
  assert.equal(play(state, "readout.mp4", { expectedPlaybackRevision: 7, expectedVideoCommandSeq: 0 }).ok, true);
});

test("volume, seek and telemetry avoid implicit numeric coercion", () => {
  const state = applyVideoControl(createDefaultShowState(), SAMPLE_PLAYLIST, { action: "load-play" }).showState;
  Object.assign(state.telemetry, { currentTime: 12, duration: 60 });
  const seek = seekTargetSec => applyVideoControl(state, SAMPLE_PLAYLIST, { action: "seek", seekTargetSec });
  for (const value of ["", " ", null, undefined, true, false, [], [1], {}, Symbol(), NaN, Infinity]) {
    assert.equal(clampVolume(value, 0.4), 0.4);
    assert.deepEqual(seek(value), { ok: false, error: "無效的跳轉時間秒數" });
    const { telemetry } = applyVideoTelemetry(state, { currentTime: value, duration: value }).showState;
    assert.deepEqual([telemetry.currentTime, telemetry.duration], [12, 60]);
  }
  assert.equal(seek(-1).ok, false);
  assert.equal(seek("1.25").showState.video.seekTargetSec, 1.25);
  assert.equal(clampVolume("0.25"), 0.25);
  assert.equal(applyVideoTelemetry(state, null).showState.telemetry.currentTime, 12);
  for (const commandSeq of ["", " ", true, false, [1], 1.5, "1.0", "1e0", -1, Symbol()]) {
    assert.equal(applyVideoTelemetry(state, { commandSeq, ended: true }).ignored, true);
  }
  for (const commandSeq of [null, "1", 1]) {
    const { telemetry } = applyVideoTelemetry(state, { commandSeq, currentTime: "2", duration: "30" }).showState;
    assert.deepEqual([telemetry.currentTime, telemetry.duration], [2, 30]);
  }
});

test("playlist removal resets playback telemetry and avatar indices respect the sentinel", () => {
  const state = applyVideoControl(createDefaultShowState(), SAMPLE_PLAYLIST, { action: "load-play" }).showState;
  Object.assign(state.telemetry, { currentTime: 10, autoplayMuted: true });
  assert.equal(reconcileVideoStateWithPlaylist(state, [null, ...SAMPLE_PLAYLIST]), state);
  const stopped = reconcileVideoStateWithPlaylist(state, [undefined, null]);
  assert.equal(stopped.video.active, false);
  assert.deepEqual([stopped.telemetry.status, stopped.telemetry.currentTime, stopped.telemetry.autoplayMuted],
    ["stopped", 0, false]);
  assert.equal(applyAvatarControl(state, null).ok, false);
  for (const index of [-10, -1, 0, 2, 1.5]) {
    const result = applyAvatarControl(state, { action: "set-award-highlight", index });
    assert.equal(result.showState.avatar.activeAwardHighlightIndex, [0, 2].includes(index) ? index : -1);
  }
});

test("facial channels inherit independently, reject atomically and never reset arms or props implicitly", () => {
  const { VALID_AVATAR_EXPRESSIONS, VALID_EYE_CHANNELS, VALID_MOUTH_CHANNELS, buildStageAvatarView } = require("./showController");
  assert.ok(VALID_AVATAR_EXPRESSIONS.has("sleepy"));
  let state = createDefaultShowState();
  const edit = fields => {
    const result = applyAvatarControl(state, { action: "set-expression", ...fields });
    assert.equal(result.ok, true);
    state = result.showState;
    return buildStageAvatarView(state);
  };
  const props = ["arm_R_wave", "prop_party_shades"];
  edit({ props, expression: "sleepy" });
  for (const key of ["leftEye", "rightEye", "mouth"]) {
    for (const value of key === "mouth" ? VALID_MOUTH_CHANNELS : VALID_EYE_CHANNELS) {
      assert.equal(edit({ [key]: value })[key], value);
      assert.equal(state.avatar.expression, "sleepy");
      assert.deepEqual(state.avatar.props, props);
    }
    for (const reset of [null, "clear", "", "inherit"]) {
      edit({ [key]: "normal" });
      assert.equal(edit({ [key]: reset })[key], null);
    }
    for (const invalid of [undefined, {}, 0, [], "NORMAL", key === "mouth" ? "closed" : "open"]) {
      const before = structuredClone(state);
      assert.equal(applyAvatarControl(state, { action: "set-expression", expression: "cry", props: [],
        leftEye: "heart", [key]: invalid }).ok, false);
      assert.deepEqual(state, before);
    }
  }
  const mix = { leftEye: "closed", rightEye: "money", mouth: "yawn" };
  edit(mix);
  assert.equal(edit({ expression: "happy", leftEye: "normal" }).rightEye, "money");
  const panic = applyAvatarControl(state, { action: "panic-hide" }).showState.avatar;
  const preset = edit({ expression: "wink" });
  for (const key of Object.keys(mix)) {
    assert.equal(panic[key], null);
    assert.equal(preset[key], null);
  }
  assert.deepEqual(preset.props, props);
  assert.deepEqual(edit({ props: [] }).props, []);
});
