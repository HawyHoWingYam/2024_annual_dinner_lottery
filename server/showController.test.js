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
