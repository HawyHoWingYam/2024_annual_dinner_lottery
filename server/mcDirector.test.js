const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createDirector } = require("./mcDirector");
const { createStageChannel } = require("./stageChannel");
const show = require("./showController");

// All audio and camera data below are synthetic. Messages are observed at the
// same channel boundary used by the projector, never sent to a browser.
const insert = { kind: "insert", clipKey: "sample", text: "大家準備好未？", synthesizeIfMissing: true };
const draw = {
  roundId: "R1", round: { attempt: 1 }, winners: [{ name: "示例" }],
  prize: { prizeId: "P1", itemName: "禮券", displayLabel: "首輪" }
};
const cacheDir = path.resolve("virtual-audio-only");
const goodClip = {
  filePath: path.join(cacheDir, "sample.wav"), verified: true,
  durationMs: 12000, sha256: "test", segments: [{ lang: "yue", startMs: 0, endMs: 100, text: "示例" }]
};

function scenario(name, run) {
  test(name, t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    return run(t);
  });
}

function setup(t, options = {}) {
  let state = show.createDefaultShowState();
  if (options.initial?.avatar) Object.assign(state.avatar, options.initial.avatar);
  const names = Array.from({ length: 12 }, (_, i) => ({
    name: i < 2 ? "同名" : "示例" + i, department: "測試部", winnerId: "id-" + i
  }));
  const sections = [{ sectionId: "honours", title: "表揚", winners: names, perPage: 6 }];
  if (options.anotherAward) sections.push({ sectionId: "service", title: "服務獎", perPage: 6,
    winners: [{ name: "例子", department: "測試部", winnerId: "service-1" }] });
  let now = 100;
  const sent = [];
  const lookups = [];
  const channel = createStageChannel({
    now: () => now,
    changed() {},
    emit: (name, event) => { assert.equal(name, "mc"); sent.push(event); },
    onLost: reason => director.lost(reason)
  });
  const service = {
    cacheDir,
    ...(options.packStatus ? { getPackStatus: () => (typeof options.packStatus === "function" ? options.packStatus() : options.packStatus) } : {}),
    resolveCachedClip(data) {
      lookups.push(data);
      return options.resolve ? options.resolve(data) : goodClip;
    },
    synthesizeToCache: options.synthesize || (() => { throw new Error("unexpected synthesis"); })
  };
  const director = createDirector({
    recordedClips: options.recordedClips,
    service, channel, initial: options.initial, demoVoices: options.demoVoices, pauseMs: 150, startTimeout: 1300, synthesisTimeout: 3000,
    interruptedRoundId: options.interruptedRoundId, blankNameSpeechText: options.blankNameSpeechText,
    getShow: () => state, setShow: next => { state = next; }, getAwards: () => sections, changed() {}
  });
  t.after(() => { director.close(); channel.close(); });
  if (!options.disconnected) channel.presence({ stageId: "main" });

  const cmd = (action, params) => director.control({ action, ...params });
  const control = (action, params) => {
    const result = cmd(action, params);
    assert.equal(result.ok, true, action + " " + (result.error || ""));
    return result;
  };
  const mode = mode => control("set-mode", { mode });
  const events = type => sent.filter(e => e.type === type);
  const last = (type = "play") => {
    const event = events(type).at(-1);
    assert.ok(event, "missing " + type + " event");
    return event;
  };
  const report = (event, item = last(), fields = {}) =>
    director.report({ event, seq: item.seq, cueId: item.cueId, ...fields });
  const ack = (event, item, fields) => assert.equal(report(event, item, fields), true, event);
  const finish = (item = last()) => { ack("started", item); ack("ended", item); };
  const page = (settings, cover = false, sectionId = "honours") => {
    state = show.presentAwardSection(state, sections, { sectionId, skipCover: !cover }).showState;
    director.page(settings);
  };
  const navigate = action => {
    state = show.navigateAward(state, sections, { action }).showState;
    director.page();
  };
  const leave = () => { state = show.exitAward(state).showState; director.exitAward(); };
  const video = active => {
    state = { ...state, video: { ...state.video, active } };
    if (active) director.stop("影片播放中");
  };
  return {
    director, channel, sent, lookups, names, page, navigate, leave, video, cmd, control, mode, last,
    events, report, ack, finish, view: director.view, avatar: () => state.avatar,
    tick: ms => t.mock.timers.tick(ms), age: ms => { now += ms; }
  };
}

const recording = {
  id: "clip_0123456789abcdef", label: "Private label", filename: "internal.wav",
  url: "/api/recorded-clips/files/internal.wav?v=123", version: "123", durationMs: 1500
};
const recordedClips = { getClip: id => id === recording.id ? recording : null };

scenario("recordings bypass TTS, protect every playback phase and keep file metadata private", async t => {
  const { id } = recording;
  const synthesis = t.mock.fn();
  const h = setup(t, {
    synthesize: synthesis,
    recordedClips(key) {
      if (h.view().active?.status === "loading") assert.equal(h.director.isRecordedClipProtected(key), true);
      return recordedClips.getClip(key);
    }
  });
  const protectedNow = () => h.director.isRecordedClipProtected(id);
  assert.equal(protectedNow(), false);
  assert.equal((await h.director.playRecordedClip(id)).status, "sent");
  const play = h.last();
  assert.equal(h.view().active.kind, "recorded");
  assert.equal(play.kind, "recorded");
  assert.equal(play.text, "");
  assert.deepEqual(play.segments, []);
  assert.equal(play.durationMs, recording.durationMs);
  assert.equal(play.audioUrl, "/api/recorded-clips/files/" + id + "?v=123");
  assert.equal(play.silent, false);
  assert.equal(play.noRig, false);
  assert.doesNotMatch(JSON.stringify(play), /Private label|internal\.wav/);
  assert.equal(protectedNow(), true);
  h.ack("started");
  assert.equal(protectedNow(), true);
  h.control("pause");
  assert.equal(h.last("stop").panic, false);
  assert.equal(h.view().active, null);
  assert.equal(h.view().failed.kind, "recorded");
  assert.equal(protectedNow(), true);
  h.control("retry");
  h.ack("failed");
  assert.equal(protectedNow(), true);
  h.control("skip");
  assert.equal(protectedNow(), false);
  await h.director.playRecordedClip(id);
  h.control("panic-hide");
  assert.equal(h.last("stop").panic, true);
  assert.equal(protectedNow(), false);
  assert.deepEqual(h.lookups, []);
  assert.equal(synthesis.mock.callCount(), 0);
});

scenario("queued recording remains protected through the gap and is rechecked before playback", async t => {
  let clip = recording;
  const h = setup(t, { recordedClips: () => clip });
  const { id } = recording;
  await h.director.speak(insert);
  assert.equal((await h.director.playRecordedClip(id)).waiting, true);
  assert.equal(h.director.isRecordedClipProtected(id), true);
  h.finish();
  h.tick(99);
  assert.equal(h.director.isRecordedClipProtected(id), true);
  clip = null;
  h.tick(1);
  assert.equal(h.events("play").length, 1);
  assert.equal(h.view().failed.kind, "recorded");
  assert.equal(h.director.isRecordedClipProtected(id), true);
  clip = recording;
  h.control("retry");
  h.finish();
  assert.equal(h.director.isRecordedClipProtected(id), false);
  assert.equal(h.lookups.length, 1);
});

scenario("recordings with invalid metadata fail closed and retry cannot release a display-only list", async t => {
  let clip;
  const h = setup(t, { recordedClips: () => clip });
  h.page({ displayOnly: true });
  for (const change of [{ durationMs: 0 }, { durationMs: NaN }, { url: "https://example.org/sample.wav" }]) {
    clip = { ...recording, ...change };
    assert.equal((await h.director.playRecordedClip(clip.id)).ok, false);
    assert.equal(h.director.isRecordedClipProtected(clip.id), true);
    h.control("skip");
  }
  assert.equal(h.events("play").length, 0);
  assert.deepEqual(h.lookups, []);
  clip = recording;
  await h.director.playRecordedClip(clip.id);
  h.ack("failed");
  h.control("retry");
  h.finish();
  h.tick(1000);
  assert.equal(h.view().progress.displayOnly, true);
  assert.equal(h.view().progress.next, 0);
  assert.equal(h.view().active, null);
  assert.equal(h.director.isRecordedClipProtected(clip.id), false);
});

scenario("recordings reject stale modes, hidden slots, video, panic, bad IDs and missing clips", async t => {
  const h = setup(t, { recordedClips });
  const play = () => h.director.playRecordedClip(recording.id);
  for (const id of [null, 1, "file.wav", "clip_ABCD123456789012"]) {
    assert.equal((await h.director.playRecordedClip(id)).code, "INVALID_CLIP_ID");
  }
  assert.equal((await h.director.playRecordedClip("clip_0000000000000000")).code, "NOT_FOUND");
  for (const mode of ["audio", "human", "video"]) {
    h.mode(mode);
    const result = await play();
    assert.equal(result.status, 409);
    if (mode === "audio") assert.match(result.error, /3A/);
  }
  h.mode("auto");
  h.video(true);
  assert.equal((await play()).status, 409);
  h.video(false);
  h.control("set-slot", { slotOverride: "hidden" });
  assert.equal((await play()).status, 409);
  h.control("set-slot", { slotOverride: "auto" });
  await h.director.speak(insert);
  h.mode("face");
  assert.equal((await play()).status, 409);
  h.control("panic-hide");
  assert.equal((await play()).status, 409);
  assert.equal(h.events("play").length, 1);
  h.director.close();
  assert.equal((await play()).status, 503);
});

scenario("recording cannot replace an unresolved name failure or release the held page", async t => {
  const h = setup(t, { recordedClips });
  h.page();
  h.ack("failed");
  const before = h.view();
  assert.equal(before.failed.kind, "name");
  const result = await h.director.playRecordedClip(recording.id);
  assert.equal(result.status, 409);
  assert.equal(result.code, "UNRESOLVED_NAME_FAILURE");
  assert.equal((await h.director.speak({ kind: "recorded", clipId: recording.id })).code, result.code);
  h.tick(1000);
  assert.deepEqual(h.view(), before);
  assert.equal(h.events("play").length, 1);
  h.control("retry", { expectedFailure: before.failed.id });
  assert.equal(h.view().active.kind, "name");
  assert.equal(h.view().progress.next, 0);
});

scenario("A02 a saved void prompt is protected until the exact ending, including the queued gap", async t=>{
  const h=setup(t);
  const item={kind:"void",clipKey:"soundboard_void_redraw",text:"補抽提示",motionPreset:"void_shrug"};
  assert.equal(h.director.voidPromptPending(),false);
  await h.director.speak(insert);
  const first=h.last("play");
  h.ack("started",first);
  assert.equal((await h.director.onVoid(item)).waiting,true);
  assert.equal(h.director.voidPromptPending(),true);
  h.ack("ended",first);
  assert.equal(h.director.voidPromptPending(),true);
  h.tick(110);
  const question=h.last("play");
  assert.equal(question.card,"void_redraw");
  assert.equal(h.director.voidPromptPending(),true);
  h.ack("started",question);
  assert.equal(h.report("ended",first),false);
  assert.equal(h.director.voidPromptPending(),true);
  h.ack("ended",question);
  assert.equal(h.director.voidPromptPending(),false);
  assert.equal(h.director.handoffPending(),false);
});

scenario("A02 a void prompt does not inhibit panic, muted or failed playback", async t=>{
  const item={kind:"void",clipKey:"soundboard_void_redraw",text:"補抽提示",motionPreset:"void_shrug"};
  for (const action of ["panic-hide","mute","failure"]) {
    const h=setup(t);
    await h.director.onVoid({...item,silent:action==="mute"});
    const line=h.last("play");
    assert.equal(h.director.voidPromptPending(),action!=="mute");
    if (action==="failure") h.ack("failed",line);
    else if (action==="panic-hide") h.control("panic-hide");
    else {
      h.finish(line);
    }
    assert.equal(h.director.voidPromptPending(),false);
    h.director.close();
  }
});

scenario("A02 a manual redraw owns one slot through the gap and a repeated void", async t => {
  const h = setup(t);
  const card = {kind:"insert", clipKey:"soundboard_void_redraw", text:"補抽提示", motionPreset:"void_shrug"};
  const automatic = {...card, kind:"void"};
  await h.director.speak(insert);
  h.ack("started");
  assert.equal((await h.director.speak(card)).waiting, true);
  assert.equal(h.director.voidPrompt(), "manual");
  h.ack("ended");
  assert.equal((await h.director.onVoid(automatic)).waiting, true);
  assert.equal(h.director.voidPromptPending(), true);
  h.tick(100);
  const manual = h.last();
  assert.equal(manual.card, "void_redraw");
  h.ack("started", manual);
  await h.director.onVoid(automatic);
  assert.equal(h.view().queued, "");
  h.ack("ended", manual);
  assert.equal(h.director.voidPrompt(), null);
  h.tick(1000);
  assert.equal(h.events("play").length, 2);
  assert.equal(h.director.voidPromptPending(), false);
});

scenario("A02 a manual redraw works independently and never pins the selector after failure or panic", async t => {
  for (const outcome of ["failure", "panic", "manual"]) {
    const h = setup(t);
    if (outcome === "manual") h.mode("manual");
    const card = {kind:"insert", clipKey:"soundboard_void_redraw", text:"補抽提示"};
    const item = await h.director.speak(card);
    assert.ok(item.ok);
    const line = h.last();
    assert.equal(h.director.voidPrompt(), "manual");
    if (outcome === "failure") {
      h.ack("failed", line);
      assert.equal(h.director.voidPromptPending(), false);
      h.control("retry", {expectedFailure:h.view().failed.id});
      assert.equal(h.director.voidPrompt(), "manual");
      assert.equal(h.report("ended", line), false);
      h.finish();
    } else if (outcome === "panic") {
      h.control("panic-hide");
      h.control("restore", {panicRevision:h.view().panicRevision});
      assert.equal(h.report("started", line), false);
      assert.equal(h.view().paused, true);
    } else h.finish();
    assert.equal(h.director.voidPrompt(), null);
    h.director.close();
  }
});

scenario("A02 an unavailable automatic redraw cannot replace the operator's reserved insert", async t => {
  const h = setup(t);
  await h.director.speak(insert);
  h.ack("started");
  const second = {...insert, clipKey:"second", text:"已排隊"};
  await h.director.speak(second);
  const result = await h.director.onVoid({kind:"void",clipKey:"soundboard_void_redraw",text:"補抽提示"});
  assert.equal(result.ok, false);
  assert.match(h.view().message, /未排入補抽提示/);
  assert.equal(h.view().queued, second.text);
  assert.equal(h.director.voidPrompt(), null);
  h.ack("ended");
  h.tick(100);
  assert.equal(h.last().text, second.text);
});

scenario("A02 a silent or hidden host cannot block a draw, only an audible verified 3A prompt can", async t => {
  for (const mode of ["human", "video", "manual", "hidden", "audio"]) {
    const h = setup(t);
    if (mode === "hidden") h.control("set-slot", {slotOverride:"hidden"});
    else h.mode(mode);
    if (mode === "audio") h.control("resume");
    await h.director.onVoid({kind:"void",clipKey:"soundboard_void_redraw",text:"補抽提示"});
    assert.equal(h.director.voidPrompt(), mode === "audio" ? "auto" : null);
    if (mode === "audio") {
      assert.equal(h.last().noRig, true);
      assert.equal(h.lookups[0].edgeOnly, true);
      h.control("set-lottery-mute", {muted:true});
      assert.equal(h.director.voidPromptPending(), false);
    } else assert.equal(h.events("play").length, 0);
    h.director.close();
  }
});

scenario("tracker preload is a device-free operator request only on the idle primary", t => {
  const h = setup(t);
  assert.equal(h.cmd("preload-tracking").ok, false);
  h.channel.presence({stageId: "main", stats: {rigReady:true}});
  const before = h.view();
  const index = h.sent.length;
  h.control("preload-tracking");
  assert.equal(h.view().mode, before.mode);
  assert.deepEqual(h.sent.slice(index).map(e => [e.type, e.action]), [["operator","preload-tracking"]]);
  h.channel.presence({stageId:"main", stats:{rigReady:true, trackerPreload:"loading"}});
  assert.equal(h.cmd("preload-tracking").ok, false);
  h.channel.presence({stageId:"main", stats:{rigReady:true, trackerPreload:"ready"}});
  h.page();
  assert.equal(h.cmd("preload-tracking").ok, false);
});

scenario("A03 edited names stay on hold until the operator confirms", t => {
  const h = setup(t);
  h.page();
  h.finish();
  const old = h.view().progress.revision;
  h.names.reverse();
  h.director.page({ edited: true });
  assert.equal(h.view().paused, true);
  h.tick(500);
  assert.equal(h.events("play").length, 1);
  assert.equal(h.view().paused, true);
  assert.equal(h.cmd("read-from", { index: 1, revision: old }).ok, false);
  h.control("read-from", { index: 1, revision: h.view().progress.revision });
  assert.equal(h.lookups.at(-1).winner.winnerId, "id-10");
});

function playbackSnapshot(h) {
  const { playbackRevision } = h.view();
  return { expectedPlaybackRevision: playbackRevision };
}

scenario("A17 an idle move into any fallback fences an older mode request without blocking a new one", t => {
  for (const mode of ["audio", "video", "human"]) {
    const h = setup(t);
    const old = playbackSnapshot(h);
    h.control("set-mode", { mode, expectedPlaybackRevision: old.expectedPlaybackRevision });
    const current = playbackSnapshot(h);
    assert.notEqual(current.expectedPlaybackRevision, old.expectedPlaybackRevision);
    const before = h.view();
    const stale = h.cmd("set-mode", { mode: "manual", ...old });
    assert.equal(stale.ok, false);
    assert.match(stale.error, /播報狀態已改變/);
    assert.deepEqual(h.view(), before);
    h.control("set-mode", { mode: "manual", ...current });
    assert.equal(h.view().mode, "manual");
    h.director.close();
  }
});

scenario("A17 a delayed mode request cannot queue behind a newly started backup name", t => {
  const h = setup(t);
  h.mode("human");
  const old = playbackSnapshot(h);
  h.mode("audio");
  h.page();
  h.ack("started");
  const reading = h.view();
  assert.equal(h.cmd("set-mode", { ...old, mode: "manual" }).ok, false);
  assert.deepEqual(h.view(), reading);
  h.ack("ended");
  h.tick(150);
  assert.equal(h.last().noRig, true);
  assert.equal(h.view().progress.next, 1);
});

scenario("A03 A15 old name controls cannot cross a fallback change at the same cursor", t => {
  for (const action of ["resume", "read-from", "skip", "retry"]) {
    const h = setup(t);
    const failure = action === "skip" || action === "retry";
    h.page({ displayOnly: !failure });
    if (failure) h.ack("failed");
    const before = h.view();
    const command = {
      revision: before.progress.revision, expectedPosition: before.progress.next,
      expectedFailure: before.failed?.id ?? null, expectedPlaybackRevision: before.playbackRevision,
      ...(action === "read-from" && { index: 2 })
    };
    h.mode("audio");
    if (failure) {
      h.control("resume");
      h.ack("failed");
      command.expectedFailure = h.view().failed.id;
    }
    const held = h.view();
    assert.equal(held.paused, true);
    assert.notEqual(held.playbackRevision, before.playbackRevision);
    assert.deepEqual(held.progress, before.progress);
    assert.equal(held.failed?.id ?? null, command.expectedFailure);
    const sent = h.sent.length;
    for (const bad of [before.playbackRevision, null]) {
      const rejected = h.cmd(action, { ...command, expectedPlaybackRevision: bad });
      assert.equal(rejected.ok, false);
      assert.match(rejected.error, /播報狀態已改變/);
      assert.deepEqual(h.view(), held);
      assert.equal(h.sent.length, sent);
    }
    h.control(action, { ...command, expectedPlaybackRevision: held.playbackRevision });
    const expected = action === "read-from" ? 2 : action === "skip" ? 1 : 0;
    assert.equal(h.view().progress.next, expected);
    assert.equal(h.view().active.kind, "name");
    assert.equal(h.lookups.at(-1).winner.winnerId, "id-" + expected);
    h.director.close();
  }
});

scenario("A04 cancellation targets the current pending choice even after reselecting the same voice", t => {
  const h = setup(t);
  h.director.round("saved", draw);
  h.control("set-role", { voiceId: "male_host", personality: "calm" });
  const first = h.view();
  assert.ok(first.pendingRoleId);
  h.control("set-role", { personality: "warm" });
  const second = h.view();
  h.control("set-role", { personality: "calm" });
  const third = h.view();
  assert.deepEqual(third.pendingRole, first.pendingRole);
  for (const expectedRoleId of [null, first.pendingRoleId, second.pendingRoleId]) {
    assert.equal(h.cmd("cancel-role", { expectedRoleId }).ok, false);
    assert.deepEqual(h.view().pendingRole, third.pendingRole);
    assert.equal(h.view().pendingRoleId, third.pendingRoleId);
  }
  h.control("cancel-role", { expectedRoleId: third.pendingRoleId });
  assert.equal(h.view().pendingRole, null);
  assert.equal(h.view().pendingRoleId, null);
  h.control("set-voice", { voiceId: "male_host" });
  h.director.round("completed", draw);
  assert.equal(h.avatar().voiceId, "male_host");
  assert.equal(h.view().pendingRoleId, null);
});

scenario("A03 a delayed resume from standby or a different position cannot release a display-only list", t => {
  const h = setup(t);
  h.control("pause");
  const standby = { revision: null, expectedPosition: null, expectedFailure: null };
  h.page({ displayOnly: true });
  const current = { revision: h.view().progress.revision, expectedPosition: 0, expectedFailure: null };
  for (const old of [standby, { ...current, revision: null }, { ...current, expectedPosition: null },
    { ...current, expectedPosition: 1 }]) {
    assert.equal(h.cmd("resume", old).ok, false);
    assert.equal(h.view().progress.displayOnly, true);
    assert.equal(h.events("play").length, 0);
  }
  h.control("resume", current);
  h.finish();
  h.control("pause");
  assert.equal(h.cmd("resume", current).ok, false);
  assert.equal(h.events("play").length, 1);
  h.control("resume", { ...current, expectedPosition: 1 });
  assert.equal(h.lookups.at(-1).winner.winnerId, "id-1");
});

scenario("A05 disconnected projection cannot turn an old panic acknowledgement into a confirmed mute", t => {
  const h = setup(t);
  h.control("panic-hide");
  const panic = h.last("stop");
  h.channel.presence({ stageId: "main", release: true });
  h.channel.presence({ stageId: "replacement" });
  assert.equal(h.view().mute, "unknown");
  assert.equal(h.report("muted", panic), false);
  assert.equal(h.view().mute, "unknown");
  assert.equal(h.avatar().enabled, false);
});

scenario("A02 a lease expiring just before dispatch cannot report a phantom sent cue", async t => {
  const h = setup(t);
  h.age(6000);
  const result = await h.director.speak(insert);
  assert.equal(h.events("play").length, 0);
  assert.equal(result.ok, false);
  assert.equal(h.view().active, null);
  assert.equal(h.view().paused, true);
});

scenario("A02 a preview or second screen never steals the lease, including expiry and recovery", t => {
  const h = setup(t, { disconnected: true });
  const { channel } = h;
  assert.equal(channel.presence({ stageId: "preview", preview: true }).primary, false);
  assert.equal(channel.presence({ stageId: "observer", claim: false }).primary, false);
  assert.equal(channel.presence({ stageId: "bad id" }).ok, false);
  assert.equal(channel.presence({ stageId: "main" }).primary, true);
  assert.equal(channel.presence({ stageId: "other" }).primary, false);
  channel.presence({ stageId: "other", release: true });
  assert.equal(channel.owns("main"), true);
  h.page();
  const prior = h.last();
  assert.equal(prior.stageId, "main");
  h.ack("started");
  h.age(5250);
  assert.equal(channel.owns("main"), false);
  assert.equal(h.last("revoke").stageId, "main");
  assert.equal(h.view().progress.next, 0);
  assert.equal(h.view().paused, true);
  assert.equal(h.avatar().activeAwardHighlightIndex, -1);
  assert.equal(channel.presence({ stageId: "next" }).primary, true);
  assert.equal(h.report("ended", prior), false);
  h.tick(10000);
  assert.equal(h.events("play").length, 1);
  h.control("retry");
  assert.equal(h.last().stageId, "next");
  assert.notEqual(h.last().cueId, prior.cueId);
});

scenario("A02 long opening, early or late reveal, redo and duplicate ACKs never overlap congratulations", t => {
  for (const earlyReveal of [true, false]) {
    const h = setup(t);
    const data = earlyReveal ? draw : { ...draw, prize: { ...draw.prize, isRedraw: true } };
    const round = event => h.director.round(event, data);
    round("saved");
    assert.equal(h.events("play").length, 0);
    round("started");
    const opening = h.last();
    assert.equal(h.lookups[0].clipKey, earlyReveal ? "lottery_open_P1" : "lottery_redraw_P1");
    assert.equal(h.report("ended"), false);
    assert.equal(h.report("started", opening, { seq: opening.seq - 1 }), false);
    h.ack("started");
    assert.equal(h.report("started"), false);
    h.tick(4700);
    if (earlyReveal) round("revealed");
    h.tick(7300);
    assert.equal(h.events("play").length, 1);
    h.ack("ended");
    assert.equal(h.report("ended", opening), false);
    h.tick(100);
    if (!earlyReveal) {
      assert.equal(h.events("play").length, 1);
      round("revealed");
    }
    assert.equal(h.view().active.kind, "congrats");
    round("revealed");
    h.finish();
    round("completed");
    for (const event of ["started", "revealed", "completed"]) {
      h.director.round(event, { ...data, round: { attempt: 2 } });
    }
    h.tick(20000);
    assert.equal(h.events("play").length, 2);
  }
});

scenario("A02 leaving a round while its opening is audible suppresses late congratulations", t => {
  const h = setup(t);
  for (const event of ["saved", "started", "revealed"]) h.director.round(event, draw);
  h.ack("started");
  h.director.round("completed", draw);
  assert.equal(h.view().active.status, "playing");
  h.ack("ended");
  h.tick(1000);
  assert.equal(h.events("play").length, 1);
  assert.equal(h.view().segment, null);
});

scenario("A02 dismiss during delayed congratulations respects the current handoff and locked role", t => {
  for (const request of ["face", "manual"]) {
    const h = setup(t);
    h.director.round("started", draw);
    h.finish();
    h.director.round("revealed", draw);
    const line = h.last();
    assert.equal(h.view().active.status, "sent");
    h.control("set-role", {voiceId:"male_host", personality:"calm"});
    h.mode(request);
    const revision = h.view().playbackRevision;
    h.director.round("completed", draw);
    assert.equal(h.view().active.id, line.cueId);
    assert.equal(h.director.handoffPending(), true);
    assert.equal(h.avatar().voiceId, "female_lively");
    assert.equal(h.view().playbackRevision, revision);
    h.ack("started", line);
    h.ack("ended", line);
    assert.equal(h.report("ended", line), false);
    assert.equal(h.view().mode, request);
    assert.equal(h.director.handoffPending(), false);
    assert.equal(h.avatar().voiceId, "male_host");
    assert.equal(h.view().pendingRole, null);
    h.director.close();
  }
});

scenario("A02 failed or cancelled cues discard queued modes after a completed round", t => {
  for (const action of ["pause", "panic-hide", "failure", "timeout"]) {
    const h = setup(t);
    h.director.round("started", draw);
    h.finish();
    h.director.round("revealed", draw);
    const line = h.last();
    h.mode("manual");
    h.director.round("completed", draw);
    if (action === "failure") h.ack("failed", line);
    else if (action === "timeout") h.tick(1301);
    else h.control(action);
    assert.equal(h.report("started", line), false);
    h.tick(3000);
    assert.equal(h.view().mode, "auto");
    assert.equal(h.director.handoffPending(), false);
    h.director.close();
  }
});

scenario("A02 failure, missing start or end, and duplicate reports leave the current name unread", t => {
  for (const failure of ["rejected", "start-timeout", "decode", "end-timeout"]) {
    const h = setup(t);
    h.page();
    const first = h.last();
    assert.equal(h.avatar().activeAwardHighlightIndex, -1);
    if (failure === "decode" || failure === "end-timeout") {
      h.ack("started");
      assert.equal(h.avatar().activeAwardHighlightIndex, 0);
    }
    if (failure.endsWith("timeout")) h.tick(20000);
    else h.ack("failed", first, { detail: "failed " + failure });
    assert.equal(h.avatar().activeAwardHighlightIndex, -1);
    assert.equal(h.view().active, null);
    assert.equal(h.view().failed.kind, "name");
    assert.equal(h.view().progress.next, 0);
    assert.equal(h.report("ended", first), false);
    h.tick(20000);
    assert.equal(h.events("play").length, 1);
    h.control("retry");
    assert.notEqual(h.last().cueId, first.cueId);
    assert.equal(h.report("failed", first), false);
    h.finish();
    assert.equal(h.view().progress.next, 1);
  }
});

scenario("A03 twelve names, homonyms, queued insert, manual mode during #3 and at the end", async t => {
  for (const voiceId of ["male_host", "female_lively"]) {
    const h = setup(t);
    h.control("set-voice", { voiceId });
    h.page();
    for (let i = 0; i < 12; i++) {
      if (i === 6) h.navigate("next");
      assert.equal(h.view().progress.next, i % 6);
      assert.equal(h.avatar().activeAwardHighlightIndex, -1);
      assert.equal(h.last().voiceId, voiceId);
      assert.equal(h.last().nameReading, true);
      assert.equal(h.last().segments[0].text, "");
      assert.equal(h.lookups.at(-1).winner.winnerId, "id-" + i);
      h.ack("started");
      assert.equal(h.avatar().activeAwardHighlightIndex, i % 6);
      const hold = i === 2 || i === 11;
      if (hold) {
        assert.ok(h.mode("manual").waiting);
        assert.equal(h.view().pendingMode, "manual");
        assert.equal((await h.director.speak(insert)).ok, false);
      }
      if (i === 0) {
        assert.equal((await h.director.speak(insert)).waiting, true);
        assert.equal((await h.director.speak(insert)).ok, false);
      }
      h.ack("ended");
      assert.equal(h.avatar().activeAwardHighlightIndex, -1);
      if (i === 0) {
        h.tick(150);
        assert.equal(h.view().active.kind, "insert");
        h.finish();
        assert.equal(h.view().progress.next, 1);
      }
      if (hold) {
        assert.equal(h.view().mode, "manual");
        assert.equal(h.view().active, null);
        h.tick(1000);
        assert.equal(h.view().active, null);
        h.mode("auto");
      } else h.tick(150);
    }
    h.tick(1000);
    assert.equal(h.view().active, null);
    assert.equal(h.view().progress.next, 6);
    assert.equal(h.events("play").length, 13);
  }
});

scenario("A03 rapid page changes, hiding and edited lists discard old highlights and stale positions", t => {
  const h = setup(t);
  h.page();
  h.ack("started");
  const active = h.last();
  h.navigate("next");
  const second = h.last();
  h.navigate("prev");
  assert.equal(h.report("ended", active), false);
  assert.equal(h.report("started", second), false);
  h.control("set-slot", { slotOverride: "hidden" });
  h.navigate("next");
  const old = h.view().progress.revision;
  h.control("set-slot", { slotOverride: "auto" });
  h.names[7].department = "新部門";
  h.director.page({ edited: true });
  h.tick(1000);
  assert.equal(h.avatar().activeAwardHighlightIndex, -1);
  assert.equal(h.events("play").length, 3);
  assert.equal(h.cmd("read-from", { revision: old, index: 1 }).ok, false);
  const revision = h.view().progress.revision;
  assert.equal(h.cmd("read-from", { revision, index: 6 }).ok, false);
  h.control("read-from", { revision, index: 1 });
  assert.equal(h.lookups.at(-1).winner.department, "新部門");
  assert.equal(h.lookups.at(-1).winner.winnerId, "id-7");
});

scenario("A04 an interrupted draw restores only the role lock, including during a silent redisplay", t => {
  const h = setup(t, { interruptedRoundId: draw.roundId });
  assert.equal(h.view().segment, "draw");
  assert.equal(h.view().active, null);
  assert.equal(h.view().pendingRole, null);
  h.control("set-role", { voiceId: "male_host", personality: "formal" });
  assert.equal(h.avatar().voiceId, "female_lively");
  assert.equal(h.view().pendingRole.voiceId, "male_host");
  h.director.round("completed", { roundId: "another" });
  const replay = { ...draw, round: { attempt: 2 } };
  h.director.round("started", replay);
  h.director.round("revealed", replay);
  assert.equal(h.avatar().voiceId, "female_lively");
  h.director.round("completed", replay);
  assert.equal(h.avatar().voiceId, "male_host");
  assert.equal(h.view().personality, "formal");
  assert.equal(h.view().pendingRole, null);
  assert.equal(h.events("play").length, 0);
});

scenario("A04 role choices merge until both draw exit and its last audible line, emotion changes independently", t => {
  const h = setup(t);
  h.director.round("saved", draw);
  h.director.round("started", draw);
  h.ack("started");
  const cueId = h.view().active.id;
  h.control("set-role", { voiceId: "male_host", personality: "warm" });
  h.control("cancel-role");
  assert.equal(h.view().pendingRole, null);
  h.control("set-voice", { voiceId: "female_warm" });
  h.control("set-role", { personality: "calm" });
  h.control("set-emotion", { emotion: "excited" });
  assert.equal(h.cmd("set-role", { voiceId: "invalid" }).ok, false);
  assert.equal(h.cmd("set-emotion", { emotion: "invalid" }).ok, false);
  assert.equal(h.view().active.id, cueId);
  assert.deepEqual(h.director.role(), { voiceId: "female_lively", personality: "lively", emotion: "excited" });
  h.ack("ended");
  h.director.round("revealed", draw);
  assert.equal(h.last().voiceId, "female_lively");
  assert.equal(h.last().emotion, "excited");
  h.control("set-role", { voiceId: "male_host" });
  assert.deepEqual(h.view().pendingRole, { voiceId: "male_host", personality: "calm" });
  h.ack("started");
  h.director.round("completed", draw);
  assert.equal(h.avatar().voiceId, "female_lively");
  h.ack("ended");
  assert.deepEqual(h.director.role(), { voiceId: "male_host", personality: "calm", emotion: "excited" });
  assert.equal(h.view().pendingRole, null);
  assert.equal(h.events("config").filter(c => c.config.voiceId === "male_host").length, 1);
});

scenario("A04 changing awards without exiting keeps the original MC", t => {
  const h = setup(t, { anotherAward:true });
  h.page({ displayOnly:true });
  h.control("set-role", { voiceId:"male_host", personality:"calm" });
  const queued = h.view().pendingRoleId;
  assert.equal(h.view().progress.displayOnly, true);
  h.page({}, true, "service");
  assert.equal(h.view().pendingRoleId, queued);
  assert.equal(h.view().progress.displayOnly, false);
  assert.equal(h.view().active.kind, "cover");
  assert.equal(h.last().voiceId, "female_lively");
  h.control("set-role", { personality:"formal" });
  h.finish();
  h.navigate("next");
  assert.equal(h.last().voiceId, "female_lively");
  h.finish();
  h.page({ displayOnly:true }, false, "honours");
  assert.equal(h.avatar().voiceId, "female_lively");
  assert.equal(h.view().progress.displayOnly, true);
  assert.deepEqual(h.view().pendingRole, { voiceId:"male_host", personality:"formal" });
  h.leave();
  assert.equal(h.view().pendingRole, null);
  assert.equal(h.avatar().voiceId, "male_host");
  assert.equal(h.view().personality, "formal");
});

scenario("A04 preserve role from award cover through photos, without changing a name in progress", t => {
  const h = setup(t);
  h.page({}, true);
  assert.equal(h.view().active.kind, "cover");
  h.control("set-role", { voiceId: "male_host", personality: "formal" });
  h.finish();
  h.navigate("next");
  h.ack("started");
  const before = h.events("config").length;
  h.control("set-emotion", { emotion: "touched" });
  assert.equal(h.events("config").length, before);
  assert.equal(h.avatar().activeAwardHighlightIndex, 0);
  h.ack("ended");
  h.navigate("next");
  assert.equal(h.last().voiceId, "female_lively");
  h.finish();
  h.control("set-role", { personality: "warm" });
  h.leave();
  assert.deepEqual(h.director.role(), { voiceId: "male_host", personality: "warm", emotion: "touched" });
  assert.equal(h.view().progress, null);
});

scenario("A05 old name commands cannot cross panic and manual restore on the same page", t => {
  for (const displayOnly of [true, false]) {
    const h = setup(t);
    h.page({ displayOnly });
    if (!displayOnly) {
      h.finish();
      h.control("pause");
    }
    const before = h.view().progress;
    const played = h.events("play").length;
    h.control("panic-hide");
    h.ack("muted", h.last("stop"));
    const disabled = h.view().progress;
    h.control("restore", { panicRevision: h.view().panicRevision });
    const fresh = h.view().progress;
    for (const past of [before, disabled]) {
      assert.notEqual(fresh.revision, past.revision);
      assert.deepEqual({ ...past, revision: fresh.revision }, fresh);
      for (const action of ["resume", "skip", "read-from", "retry"]) {
        const rejected = h.cmd(action, {
          revision: past.revision, index: 2, expectedPosition: past.next, expectedFailure: null
        });
        assert.equal(rejected.ok, false);
        assert.match(rejected.error, /進度/);
      }
    }
    h.tick(1000);
    assert.equal(h.view().paused, true);
    assert.deepEqual(h.view().progress, fresh);
    assert.equal(h.events("play").length, played);
    h.control("resume", { revision: fresh.revision, expectedPosition: fresh.next, expectedFailure: null });
    assert.equal(h.lookups.at(-1).winner.winnerId, "id-" + before.next);
  }
});

scenario("A05 mode keys before or during panic are stale after restore", t => {
  const h = setup(t);
  const before = playbackSnapshot(h);
  h.control("panic-hide");
  const muted = playbackSnapshot(h);
  assert.notEqual(before.expectedPlaybackRevision, muted.expectedPlaybackRevision);
  h.control("restore", { panicRevision: h.view().panicRevision });
  for (const old of [before, muted]) {
    assert.equal(h.cmd("set-mode", { mode: "manual", ...old }).ok, false);
  }
  assert.equal(h.view().paused, true);
  h.control("set-mode", { mode: "manual", ...playbackSnapshot(h) });
});

scenario("A05 repeated panic remains hidden, clears queued speech, accepts only the last mute ACK, restores silently", async t => {
  const h = setup(t);
  h.page();
  h.ack("started");
  const old = h.last();
  await h.director.speak(insert);
  h.control("panic-hide");
  const first = h.last("stop");
  assert.equal(first.panic, true);
  assert.equal(h.view().mute, "pending");
  assert.equal(h.avatar().activeAwardHighlightIndex, -1);
  assert.equal(h.view().queued, "");
  h.control("panic-hide");
  const second = h.last("stop");
  assert.equal(h.avatar().enabled, false);
  assert.equal(h.report("muted", first), false);
  assert.equal(h.report("ended", old), false);
  assert.equal(h.cmd("resume").ok, false);
  assert.equal(h.cmd("set-mode", { mode: "auto" }).ok, false);
  assert.equal((await h.director.speak(insert)).ok, false);
  h.ack("muted", second);
  assert.equal(h.view().mute, "confirmed");
  h.tick(5000);
  assert.equal(h.view().mute, "confirmed");
  h.control("restore", { panicRevision: h.view().panicRevision });
  h.tick(5000);
  assert.equal(h.view().mute, "idle");
  assert.equal(h.view().paused, true);
  assert.equal(h.view().progress.next, 0);
  assert.equal(h.events("play").length, 1);
  assert.equal(h.last("config").config.stopCamera, true);
});

scenario("A05 failed, late or impossible mute confirmations stay unconfirmed", t => {
  for (const fault of ["timeout", "failed", "offline"]) {
    const h = setup(t, { disconnected: fault === "offline" });
    h.control("panic-hide");
    if (fault === "failed") h.ack("mute-failed", h.last("stop"));
    h.tick(5000);
    assert.equal(h.view().mute, "unknown");
    if (fault !== "offline") assert.equal(h.report("muted", h.last("stop")), false);
    assert.equal(h.avatar().enabled, false);
  }
});

scenario("A05 pending synthesis cannot outlive panic, video, timeout or a replacement after cancellation", async t => {
  for (const interrupt of ["panic", "video", "timeout", "pause"]) {
    let resolve;
    const delayed = new Promise(done => { resolve = done; });
    const h = setup(t, {
      resolve: opts => opts.clipKey === insert.clipKey ? null : goodClip,
      synthesize: () => delayed
    });
    const loading = h.director.speak(insert);
    assert.equal(h.view().active.status, "loading");
    if (interrupt === "panic") {
      h.control("panic-hide");
      h.control("restore", { panicRevision: h.view().panicRevision });
    } else if (interrupt === "video") {
      h.video(true);
      assert.equal((await h.director.speak(insert)).ok, false);
      h.video(false);
    } else if (interrupt === "timeout") {
      h.tick(3100);
      assert.equal(h.view().failed.kind, "insert");
    } else h.control("pause");
    assert.equal(h.view().active, null);
    const newer = await h.director.speak({ ...insert, clipKey: "replacement", text: "繼續" });
    h.ack("started");
    resolve(goodClip);
    assert.equal((await loading).ok, false);
    assert.equal(h.events("play").length, 1);
    assert.equal(h.view().active.id, newer.cueId);
    h.ack("ended");
    h.tick(5000);
    assert.equal(h.events("play").length, 1);
  }
});

scenario("A05 video or emergency stop interrupts speech and ignores its late ACK", t => {
  for (const panic of [false, true]) {
    const h = setup(t);
    h.mode("full");
    h.page();
    const start = h.last();
    h.ack("started", start);
    if (panic) h.control("panic-hide");
    else h.video(true);
    assert.equal(h.view().active, null);
    if (panic) h.control("restore", { panicRevision: h.view().panicRevision });
    else h.video(false);
    assert.equal(h.report("ended", start), false);
    h.tick(20000);
    assert.equal(h.events("play").length, 1);
  }
});

scenario("A13 all 56 directions between the eight modes preserve confirmed position, role and pending changes", t => {
  const modes = ["face", "upper", "full", "manual", "auto", "audio", "video", "human"];
  let transitions = 0;
  for (const from of modes) {
    for (const to of modes) {
      if (from === to) continue;
      const h = setup(t);
      // Keep a finished page on screen to test mode changes independently
      // of the in-flight line handoff exercised below.
      h.names.length = 1;
      h.control("set-role", { voiceId: "male_host", personality: "calm" });
      h.page();
      h.finish();
      h.control("set-role", { voiceId: "female_warm" });
      const before = h.view().progress;
      const pending = h.view().pendingRole;
      for (const mode of [from, to]) {
        h.mode(mode);
        const label = from + " -> " + to;
        assert.equal(h.view().mode, mode, label);
        assert.equal(h.avatar().voiceId, "male_host", label);
        assert.equal(h.view().personality, "calm", label);
        assert.deepEqual(h.view().progress, before, label);
        assert.deepEqual(h.view().pendingRole, pending, label);
        assert.ok(!h.view().active, label);
        const config = h.last("config").config;
        assert.equal(config.startCamera, ["face", "upper", "full"].includes(mode), label);
      }
      transitions++;
    }
  }
  assert.equal(transitions, 56);
});

scenario("A13 camera position warnings, stalled frames, reconnection and ten full/auto cycles never change mode by themselves", t => {
  const h = setup(t);
  for (const mode of ["face", "upper", "full"]) {
    h.mode(mode);
    const sent = h.sent.length;
    for (const cameraActive of [false, true]) {
      h.channel.presence({
        stageId: "main",
        stats: { cameraActive, cameraWarning: cameraActive ? "" : "停頓", frameAgeMs: 2500, cameraFps: 0 }
      });
      h.tick(10000);
      assert.equal(h.channel.view().cameraActive, cameraActive);
      assert.equal(h.view().mode, mode);
      assert.equal(h.sent.length, sent);
    }
    h.control("reconnect-camera");
    assert.equal(h.last("operator").mode, mode);
  }
  for (let i = 0; i < 10; i++) {
    h.mode("auto");
    assert.equal(h.last("config").config.stopCamera, true);
    assert.equal(h.cmd("reconnect-camera").ok, false);
    h.mode("full");
    assert.equal(h.last("config").config.startCamera, true);
  }
});

scenario("A13 changing to camera or manual during speech waits for the current line and respects supersession", t => {
  for (const target of ["face", "manual"]) {
    const h = setup(t);
    h.page();
    h.ack("started");
    const initial = h.view().active;
    const old = playbackSnapshot(h);
    h.mode(target === "face" ? "manual" : "face");
    assert.notEqual(h.view().playbackRevision, old.expectedPlaybackRevision);
    assert.equal(h.cmd("set-mode", { ...old, mode: target }).ok, false);
    h.mode(target);
    assert.deepEqual(h.view().active, initial);
    assert.equal(h.view().pendingMode, target);
    h.ack("ended");
    assert.equal(h.view().active, null);
    h.tick(500);
    assert.equal(h.view().mode, target);
    assert.equal(h.view().progress.next, 1);
    assert.equal(h.events("play").length, target === "manual" ? 1 : 2);
  }
});

scenario("A13 manual mode after a line allows subsequent silent navigation", t => {
  const h = setup(t);
  h.page();
  h.ack("started");
  h.mode("manual");
  assert.equal(h.view().pendingMode, "manual");
  h.ack("ended");
  assert.equal(h.view().mode, "manual");
  assert.equal(h.view().pendingMode, null);
  h.navigate("next");
  h.tick(1000);
  assert.equal(h.view().progress.page, 1);
  assert.equal(h.view().progress.next, 0);
  assert.equal(h.events("play").length, 1);
  h.control("resume");
  assert.equal(h.lookups.at(-1).winner.winnerId, "id-6");
});

scenario("A05 A21 panic does not trap a revealed round on the projection", t => {
  const h = setup(t);
  h.director.round("saved", draw);
  h.director.round("started", draw);
  h.director.round("revealed", draw);
  h.control("panic-hide");
  h.control("dismiss", { roundId: draw.roundId, attempt: 1 });
  assert.equal(h.last("operator").action, "dismiss");
  assert.equal(h.avatar().enabled, false);
  h.director.round("completed", draw);
  assert.equal(h.avatar().enabled, false);
  assert.equal(h.view().active, null);
});

scenario("A17 a duplicate 3A selection preserves the current name and next insert", t => {
  const h = setup(t);
  h.mode("audio");
  h.page();
  h.ack("started");
  h.control("set-role", { voiceId: "male_host", personality: "calm" });
  assert.equal(h.director.speak(insert).waiting, true);
  const before = h.view();
  assert.equal(before.paused, false);
  assert.ok(before.pendingRoleId);
  h.mode("audio");
  assert.deepEqual(h.view(), before);
  h.ack("ended");
  h.tick(150);
  assert.equal(h.view().active.kind, "insert");
  h.finish();
  h.tick(100);
  assert.equal(h.view().active.kind, "name");
  assert.equal(h.lookups.at(-1).winner.winnerId, "id-1");
  assert.deepEqual(h.view().progress.completedIndexes, [0]);
});

scenario("A17 keeping 3A while returning to the rig cancels just that request", t => {
  for (const mode of ["manual", "auto", "face", "upper", "full"]) {
    const h = setup(t);
    h.mode("audio");
    h.page();
    h.ack("started");
    const cue = h.view().active;
    h.mode(mode);
    const queued = h.view();
    assert.equal(queued.pendingMode, mode);
    h.mode("audio");
    assert.deepEqual(h.view().active, cue);
    assert.equal(h.view().pendingMode, null);
    assert.notEqual(h.view().playbackRevision, queued.playbackRevision);
    h.ack("ended");
    h.tick(150);
    assert.equal(h.last().noRig, true);
    assert.equal(h.lookups.at(-1).winner.winnerId, "id-1");
    assert.equal(h.view().mode, "audio");
  }
});

scenario("A17 missing, unverified or unreadable fallback clips never trigger cloud synthesis or advance", async t => {
  for (const bad of [null, { ...goodClip, verified: false }, { ...goodClip, filePath: path.join(cacheDir, "sample.txt") },
    { ...goodClip, filePath: path.resolve(cacheDir, "..", "outside.wav") }, new Error("pack not readable")]) {
    let syntheses = 0;
    const h = setup(t, {
      resolve: () => { if (bad instanceof Error) throw bad; return bad; },
      synthesize: () => { syntheses++; return goodClip; }
    });
    h.mode("audio");
    const result = await h.director.speak(insert);
    assert.equal(result.ok, false);
    h.page();
    assert.equal(h.view().progress.next, 0);
    assert.equal(h.view().paused, true);
    assert.equal(h.view().active, null);
    assert.ok(h.view().message);
    assert.equal(h.events("play").length, 0);
    assert.equal(syntheses, 0);
    assert.ok(h.lookups.every(opts => opts.edgeOnly));
  }
});

scenario("A17 three explicit no-rig fallbacks at cold start and mid-name, no automatic return when rig recovers", async t => {
  for (const mode of ["audio", "video", "human"]) {
    for (const midName of [false, true]) {
      const h = setup(t);
      if (midName) {
        h.page();
        h.finish();
        h.tick(150);
        h.ack("started");
      }
      const offset = midName ? 1 : 0;
      const plays = h.events("play").length;
      h.mode(mode);
      if (!midName) h.page({ displayOnly: true });
      assert.equal(h.view().noRig, true);
      assert.equal(h.view().progress.next, offset);
      assert.equal(h.avatar().activeAwardHighlightIndex, -1);
      if (midName) assert.equal(h.report("ended"), false);
      if (mode === "audio") {
        h.control("resume");
        assert.equal(h.last().noRig, true);
        assert.equal(h.lookups.at(-1).edgeOnly, true);
        assert.equal(h.lookups.at(-1).winner.winnerId, "id-" + offset);
        h.finish();
      } else {
        assert.equal(h.cmd("resume").ok, false);
        assert.equal((await h.director.speak(insert)).ok, false);
      }
      h.channel.presence({ stageId: "main", stats: { rigReady: true } });
      assert.equal(h.view().mode, mode);
      h.mode("auto");
      h.tick(5000);
      assert.equal(h.view().paused, true);
      assert.equal(h.view().progress.next, offset + Number(mode === "audio"));
      assert.equal(h.events("play").length, plays + Number(mode === "audio"));
    }
  }
});

scenario("A02 a projector cannot report failure before a clip has actually been dispatched", async t => {
  let resolve;
  const delayed = new Promise(done => { resolve = done; });
  const h = setup(t, { resolve: () => null, synthesize: () => delayed });
  const loading = h.director.speak(insert);
  const active = h.view().active;
  assert.equal(active.status, "loading");
  const early = h.director.report({ cueId: active.id, event: "failed", detail: "not sent yet" });
  resolve(goodClip);
  const result = await loading;
  assert.equal(early, false);
  assert.equal(result.ok, true);
  h.finish();
});

scenario("A04 every supported role combination reaches the clip selector without overwriting another control", async t => {
  const h = setup(t);
  const personalities = ["lively", "playful", "warm", "calm", "formal"];
  const emotions = ["neutral", "happy", "excited", "surprised", "tense", "touched", "playful"];
  for (const voiceId of show.VALID_AVATAR_VOICES) {
    h.control("set-voice", { voiceId });
    for (const personality of personalities) {
      h.control("set-role", { personality });
      for (const emotion of emotions) {
        h.control("set-emotion", { emotion });
        const selected = { voiceId, personality, emotion };
        assert.deepEqual(h.director.role(), selected);
        assert.equal((await h.director.speak(insert)).ok, true);
        for (const field of Object.keys(selected)) {
          assert.equal(h.lookups.at(-1)[field], selected[field]);
          assert.equal(h.last()[field], selected[field]);
        }
        h.finish();
      }
    }
  }
});

scenario("A02 a muted draw keeps visual acknowledgements but never requests an audio clip", t => {
  const h = setup(t);
  h.control("set-lottery-mute", { muted: true });
  for (const event of ["saved", "started", "revealed"]) h.director.round(event, draw);
  h.finish();
  h.tick(100);
  h.finish();
  h.director.round("completed", draw);
  assert.equal(h.lookups.length, 0);
  assert.equal(h.events("play").length, 2);
  for (const cue of h.events("play")) {
    assert.equal(cue.silent, true);
    assert.ok(!cue.audioUrl);
  }
});

scenario("A03 both consoles respect the queued interjection through the entire name gap", async t => {
  const h = setup(t);
  h.page();
  h.ack("started");
  assert.equal((await h.director.speak(insert)).waiting, true);
  h.ack("ended");
  h.tick(149);
  assert.equal(h.view().active, null);
  assert.equal((await h.director.speak(insert)).ok, false);
  assert.equal((await h.director.speak({ ...insert, text:"第二句" })).ok, false);
  const { revision, next } = h.view().progress;
  for (const action of ["skip", "read-from", "resume", "retry"]) {
    assert.equal(h.cmd(action, { index:0, revision, expectedPosition:next }).ok, false);
  }
  assert.equal(h.view().queued, insert.text);
  h.tick(1);
  assert.equal(h.view().active.kind, "insert");
  h.finish();
  h.tick(100);
  assert.equal(h.view().queued, "");
  assert.deepEqual(h.lookups.map(row => row.winner?.winnerId || row.clipKey), ["id-0", "sample", "id-1"]);
});

scenario("A02 a reveal during a reserved gap does not jump in front of a queued sound card", async t => {
  const h = setup(t);
  h.director.round("saved", draw);
  h.director.round("started", draw);
  h.ack("started");
  assert.equal((await h.director.speak(insert)).waiting, true);
  h.ack("ended");
  h.director.round("revealed", draw);
  assert.equal(h.events("play").length, 1);
  h.tick(100);
  h.finish();
  h.tick(100);
  assert.deepEqual(h.lookups.map(row => row.clipKey), ["lottery_open_P1", "sample", "lottery_congrats_single_P1"]);
});

scenario("A13 manual mode cancels a reserved card and leaves no deferred playback", async t => {
  for (const duringGap of [false, true]) {
    const h = setup(t);
    h.page();
    h.ack("started");
    await h.director.speak(insert);
    if (duringGap) h.ack("ended");
    h.mode("manual");
    assert.equal(h.view().queued, "");
    if (!duringGap) {
      assert.equal((await h.director.speak(insert)).ok, false);
      h.ack("ended");
    }
    h.mode("auto");
    h.tick(300);
    assert.deepEqual(h.lookups.map(row => row.winner?.winnerId), ["id-0", "id-1"]);
  }
});

scenario("A03 an interrupted sound card cannot skip a name or make a stale second skip valid", async t => {
  for (const fail of ["pause", "failed"]) {
    const h = setup(t);
    h.page();
    h.ack("started");
    await h.director.speak(insert);
    h.ack("ended");
    h.tick(150);
    h.ack("started");
    if (fail === "pause") h.control("pause");
    else h.ack("failed", h.last(), { detail:"測試中斷" });
    const { failed, progress } = h.view();
    assert.equal(failed.atPosition, false);
    assert.equal(failed.kind, "insert");
    assert.ok(failed.id);
    assert.equal(progress.next, 1);
    const old = { revision:progress.revision, expectedPosition:1, expectedFailure:failed.id };
    assert.equal(h.cmd("skip", { ...old, expectedFailure:null }).ok, false);
    h.control("skip", old);
    assert.equal(h.lookups.at(-1).winner.winnerId, "id-1");
    h.ack("started");
    h.control("pause");
    const fresh = h.view().failed;
    assert.equal(fresh.atPosition, true);
    assert.notEqual(fresh.id, failed.id);
    assert.equal(h.view().progress.next, 1);
    for (const action of ["skip", "retry", "resume", "read-from"]) {
      assert.equal(h.cmd(action, { ...old, index:0 }).ok, false);
    }
    h.control("retry", { ...old, expectedFailure:fresh.id });
    h.finish();
    assert.deepEqual(h.view().progress.completedIndexes, [0, 1]);
  }
});

scenario("A03 only distinct acknowledged positions on the current page count as complete", t => {
  const h = setup(t);
  h.page();
  h.ack("started");
  h.control("pause");
  const old = h.last();
  h.control("skip");
  assert.equal(h.view().progress.next, 1);
  assert.equal(h.view().progress.completed, 0);
  assert.equal(h.report("ended", old), false);
  h.finish();
  h.control("pause");
  const { revision } = h.view().progress;
  for (const index of [5, 1, 0, 5]) {
    h.control("read-from", { revision, index });
    h.finish();
    h.control("pause");
  }
  assert.equal(h.view().progress.next, 6);
  assert.equal(h.view().progress.completed, 3);
  assert.deepEqual(h.view().progress.completedIndexes, [0, 1, 5]);
  const snapshot = h.view().progress;
  snapshot.completedIndexes.push(2);
  assert.equal(h.view().progress.completed, 3);
  h.navigate("next");
  assert.equal(h.view().progress.completed, 0);
  h.finish();
  h.director.page({ edited:true });
  assert.deepEqual(h.view().progress.completedIndexes, []);
});

scenario("A03 A13 display-only, stop and movie holds survive mode changes and another card", async t => {
  for (const cause of ["display", "movie", "pause", "panic", "lost"]) {
    for (const changeMode of [false, true]) {
      const h = setup(t);
      h.page({ displayOnly:cause === "display" });
      if (cause !== "display") h.finish();
      if (cause === "movie") {
        h.video(true);
        h.video(false);
      } else if (cause === "pause") h.control("pause");
      else if (cause === "panic") {
        h.control("panic-hide");
        h.control("restore", { panicRevision:h.view().panicRevision });
      } else if (cause === "lost") {
        h.channel.presence({stageId:"main",release:true});
        h.channel.presence({stageId:"replacement"});
      }
      const before = h.view().progress;
      if (changeMode) h.mode("manual");
      assert.equal(h.view().paused, true, cause);
      h.mode("auto");
      assert.equal((await h.director.speak(insert)).ok, true);
      h.finish();
      h.tick(400);
      assert.equal(h.view().active, null, cause);
      assert.deepEqual(h.view().progress, before);
      assert.equal(h.view().progress.displayOnly, cause === "display");
      h.control("resume", { expectedFailure:null });
      assert.equal(h.view().progress.displayOnly, false);
      assert.equal(h.lookups.at(-1).winner.winnerId, "id-" + before.next);
      h.finish();
      h.tick(150);
      assert.equal(h.lookups.at(-1).winner.winnerId, "id-" + (before.next + 1));
    }
  }
});

scenario("A03 skipping or retrying a failed card on a display-only page cannot release the list", async t => {
  for (const action of ["skip", "retry"]) {
    const h = setup(t);
    h.page({ displayOnly:true });
    await h.director.speak(insert);
    h.ack("failed");
    h.control(action, { expectedFailure:h.view().failed.id });
    if (action === "retry") h.finish();
    h.tick(1000);
    assert.equal(h.view().progress.next, 0);
    assert.equal(h.view().progress.completed, 0);
    assert.equal(h.view().progress.displayOnly, true);
    assert.equal(h.view().paused, true);
    assert.equal(h.view().active, null);
    assert.ok(h.lookups.every(row => row.clipKey === "sample"));
  }
});

scenario("A05 only the current emergency stop can be restored, even after restarting disabled", t => {
  const h = setup(t);
  assert.equal(h.view().panicRevision, null);
  h.control("panic-hide");
  const first = h.view().panicRevision;
  assert.ok(first);
  h.control("panic-hide");
  const second = h.view().panicRevision;
  assert.notEqual(second, first);
  h.ack("muted", h.last("stop"));
  for (const params of [{}, { panicRevision:null }, { panicRevision:first }]) {
    assert.equal(h.cmd("restore", params).ok, false);
    assert.equal(h.avatar().enabled, false);
    assert.equal(h.view().mute, "confirmed");
    assert.equal(h.view().panicRevision, second);
  }
  h.control("restore", { panicRevision:second });
  assert.equal(h.view().panicRevision, null);
  assert.equal(h.cmd("restore", { panicRevision:second }).ok, false);
  const fresh = setup(t, { initial:{ avatar:{enabled:false} } });
  assert.equal(fresh.cmd("restore", { panicRevision:second }).ok, false);
  assert.ok(fresh.view().panicRevision);
  fresh.control("restore", { panicRevision:fresh.view().panicRevision });
  assert.equal(fresh.view().paused, true);
  assert.equal(fresh.events("play").length, 0);
});

scenario("A04 stopped standalone performances release their pending role before the next cue", async t => {
  for (const reason of ["pause", "manual", "movie", "lost", "panic"]) {
    const h = setup(t);
    await h.director.speak(insert);
    h.ack("started");
    h.control("set-voice", { voiceId:"male_host" });
    h.control("set-role", { personality:"warm" });
    assert.equal(h.avatar().voiceId, "female_lively");
    if (reason === "pause") h.control("pause");
    if (reason === "manual") {
      h.mode("manual");
      h.ack("ended");
    }
    if (reason === "movie") {
      h.video(true);
      h.video(false);
    }
    if (reason === "lost") {
      h.channel.presence({ stageId:"main", release:true });
      h.channel.presence({ stageId:"backup" });
    }
    if (reason === "panic") {
      h.control("panic-hide");
      assert.equal(h.avatar().voiceId, "female_lively");
      h.control("restore", { panicRevision:h.view().panicRevision });
    }
    h.tick(1500);
    assert.equal(h.view().active, null, reason);
    assert.equal(h.view().pendingRole, null, reason);
    assert.equal((await h.director.speak(insert)).ok, true);
    assert.equal(h.last().voiceId, "male_host", reason);
    assert.equal(h.last().personality, "warm", reason);
  }
});

scenario("A04 stopping an award keeps its role locked until the section exits", t => {
  const h = setup(t);
  h.page();
  h.ack("started");
  h.control("set-voice", { voiceId:"male_host" });
  h.control("pause");
  assert.equal(h.view().pendingRole.voiceId, "male_host");
  h.control("retry");
  assert.equal(h.last().voiceId, "female_lively");
  h.finish();
  h.leave();
  assert.equal(h.avatar().voiceId, "male_host");
});

scenario("A13 an explicit switch to auto supersedes a second console's pending manual mode", t => {
  const h = setup(t);
  h.page();
  h.ack("started");
  const before = playbackSnapshot(h);
  h.mode("manual");
  const queued = playbackSnapshot(h);
  assert.notDeepEqual(queued, before);
  h.mode("auto");
  assert.equal(h.view().pendingMode, null);
  assert.notDeepEqual(playbackSnapshot(h), queued);
  h.ack("ended");
  h.tick(150);
  assert.equal(h.lookups.at(-1).winner.winnerId, "id-1");
});

scenario("A10 only explicit pose controls clear old motion and never cut an audible cue", async t => {
  const h = setup(t);
  await h.director.speak(insert);
  const cue = h.last();
  h.ack("started",cue);
  h.control("set-expression",{ expression:"feast_happy", props:["prop_feast_bowl_plain"], motionPreset:"feast_chew" });
  const first = h.last("config").config;
  assert.equal(first.motionPreset,"feast_chew");
  assert.ok(first.keyframes.length);
  h.control("set-emotion",{emotion:"happy"});
  assert.equal(h.last("config").config.replaceGesture,undefined);
  h.control("set-expression",{ expression:"default", props:["arm_R_idle","arm_L_idle","headdress_top_hat"] });
  const rest = h.last("config").config;
  assert.equal(rest.replaceGesture,true);
  assert.deepEqual(rest.keyframes,[]);
  assert.equal(rest.motionPreset,undefined);
  assert.equal(h.view().active.id,cue.cueId);
  assert.equal(h.events("play").length,1);
  assert.equal(h.events("stop").length,0);
  h.ack("ended",cue);
  assert.equal(h.view().active,null);
});

scenario("A10 a name keeps its pose through load and playback, then accepts the next manual gesture", t => {
  const h = setup(t);
  const photo = {expression:"happy", motionPreset:"photo", props:["arm_L_finger_heart","arm_R"]};
  h.page();
  const id = h.view().active.id;
  const before = h.events("config").length;
  assert.match(h.cmd("set-expression",photo).error,/讀名/);
  assert.match(h.cmd("set-expression",{ leftEye: "closed" }).error,/讀名/);
  h.ack("started");
  assert.equal(h.cmd("set-expression",photo).ok,false);
  assert.equal(h.view().active.id,id);
  assert.equal(h.events("config").length,before);
  h.ack("ended");
  h.control("set-expression",photo);
  assert.equal(h.last("config").config.motionPreset,"photo");
  assert.equal(h.view().progress.completed,1);
});

scenario("C1 atomic set-preset queues complete tuple, validates installed pack coverage and reconciles refreshes", async t => {
  let activePack = {
    activeVersion: "v1",
    roles: [
      { voiceId: "female_lively", personality: "lively", emotion: "neutral" },
      { voiceId: "female_lively", personality: "lively", emotion: "excited" },
      { voiceId: "female_lively", personality: "lively", emotion: "tense" },
      { voiceId: "female_lively", personality: "playful", emotion: "playful" },
      { voiceId: "male_host", personality: "lively", emotion: "neutral" },
      { voiceId: "male_host", personality: "playful", emotion: "playful" }
    ],
    edgeVersion: "e1",
    edgeRoles: [
      { voiceId: "female_lively", personality: "lively", emotion: "neutral" },
      { voiceId: "male_host", personality: "lively", emotion: "neutral" }
    ]
  };
  // Invalid persisted initial preferences auto-reconcile to installed default
  const h = setup(t, {
    packStatus: () => activePack,
    initial: { avatar: { voiceId: "female_warm" }, personality: "formal", emotion: "touched" }
  });
  assert.deepEqual(h.director.role(), { voiceId: "female_lively", personality: "lively", emotion: "neutral" });

  // Unsupported preset tuple is rejected cleanly
  const bad = h.cmd("set-preset", { voiceId: "male_host", personality: "lively", emotion: "excited" });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /未包含/);

  // During a draw, set-preset queues ALL 3 fields atomically without splitting active emotion
  h.director.round("saved", draw);
  h.control("set-preset", { voiceId: "male_host", personality: "playful", emotion: "playful" });
  assert.deepEqual(h.director.role(), { voiceId: "female_lively", personality: "lively", emotion: "neutral" });
  assert.deepEqual(h.view().pendingRole, { voiceId: "male_host", personality: "playful", emotion: "playful" });
  // Cannot split a queued preset with set-emotion while restricted pack is active
  assert.equal(h.cmd("set-emotion", { emotion: "excited" }).ok, false);
  // Cancel pending preset with exact roleId
  const roleId = h.view().pendingRoleId;
  h.control("cancel-role", { expectedRoleId: roleId });
  assert.equal(h.view().pendingRole, null);

  // Re-queue atomic preset, finish draw -> transitions atomically in one configure()
  h.control("set-preset", { voiceId: "male_host", personality: "playful", emotion: "playful" });
  h.director.round("completed", draw);
  assert.deepEqual(h.director.role(), { voiceId: "male_host", personality: "playful", emotion: "playful" });
  assert.equal(h.view().pendingRole, null);
  const cfg = h.last("config").config;
  assert.equal(cfg.voiceId, "male_host");
  assert.equal(cfg.personality, "playful");
  assert.equal(cfg.emotion, "playful");

  // Pack refresh removing male_host/playful/playful reconciles active role cleanly when idle
  activePack = {
    ...activePack,
    activeVersion: "v2",
    roles: [
      { voiceId: "female_lively", personality: "lively", emotion: "neutral" },
      { voiceId: "male_host", personality: "lively", emotion: "neutral" }
    ]
  };
  assert.equal(h.director.reconcilePackRoles(), true);
  assert.deepEqual(h.director.role(), { voiceId: "male_host", personality: "lively", emotion: "neutral" });
});

scenario("H1+H2 director forwards canonical visemes, blanks optional top-level name text and preserves colloquial choreography", async t => {
  const visemeClip = {
    ...goodClip,
    spokenText: "跟住落嚟開獎喇！睇下邊位咁幸運，帶走 禮券 返屋企！",
    choreography: {
      scene: "colloquial_open", motionPreset: "roof_open_hype", fallbackPreset: "greet_wave",
      expression: "starry", props: ["prop_matsuri_fan"]
    },
    segments: [{
      lang: "yue", startMs: 0, endMs: 400, text: "測試文字",
      visemes: [
        { startMs: 0, endMs: 180, viseme: "A" },
        { startMs: 200, endMs: 400, viseme: "I" }
      ]
    }]
  };
  const h = setup(t, {
    blankNameSpeechText: true,
    resolve: () => visemeClip
  });

  // Name cue: segments text is blanked, visemes forwarded, top-level play.text blanked, public caption intact
  h.page();
  const playName = h.last("play");
  assert.equal(playName.nameReading, true);
  assert.equal(playName.text, "");
  assert.equal(playName.segments[0].text, "");
  assert.deepEqual(playName.segments[0].visemes, [
    { startMs: 0, endMs: 180, viseme: "A" },
    { startMs: 200, endMs: 400, viseme: "I" }
  ]);
  assert.equal(playName.choreography, undefined);
  assert.match(h.view().active.text, /測試部，同名/);
  h.ack("started", playName);
  assert.match(h.avatar().speakingText, /測試部，同名/);
  h.ack("ended", playName);
  h.leave();

  // Colloquial opening cue retains choreography & keyframes even though automaticPhrase is undefined
  h.director.round("saved", draw);
  h.director.round("started", draw);
  const playOpen = h.last("play");
  assert.equal(playOpen.phrase, undefined);
  assert.equal(playOpen.choreography.scene, "colloquial_open");
  assert.equal(playOpen.motionPreset, "roof_open_hype");
  assert.ok(playOpen.keyframes.length > 0);
  assert.equal(playOpen.text, visemeClip.spokenText);
});

scenario("output and camera changes are forwarded only on an idle stage", t => {
  const h = setup(t);
  const selected = { output: "spk-1", camera: "cam-1" };
  h.control("set-devices", selected);
  for (const key of Object.keys(selected)) assert.equal(h.last("operator")[key], selected[key]);

  const beforeRev = h.channel.view().revision;
  h.channel.presence({ stageId: "main", stats: { selected } });
  assert.deepEqual(h.channel.view().selected, selected);
  assert.ok(h.channel.view().revision > beforeRev);

  h.page();
  assert.equal(h.cmd("set-devices", selected).ok, false);
});

scenario("installed roles guard partial mutations and recheck queued tuples on commit", async t => {
  const base = { voiceId: "female_lively", personality: "lively", emotion: "neutral" };
  const male = { ...base, voiceId: "male_host" };
  const pack = { activeVersion: "v1", roles: [base, male, { ...base, emotion: "excited" }] };
  const h = setup(t, { packStatus: pack });
  for (const [action, fields] of [
    ["set-role", { personality: "formal" }], ["set-voice", { voiceId: "female_warm" }],
    ["set-emotion", { emotion: "tense" }], ["set-preset", { ...male, emotion: "excited" }]
  ]) {
    assert.equal(h.cmd(action, fields).ok, false);
    assert.deepEqual(h.director.role(), base);
  }
  h.director.round("saved", draw);
  h.control("set-voice", { voiceId: male.voiceId });
  assert.equal(h.cmd("set-emotion", { emotion: "excited" }).ok, false);
  pack.roles = [base];
  h.director.round("completed", draw);
  assert.equal(h.view().pendingRole, null);
  assert.deepEqual(h.director.role(), base);
  h.control("set-mode", { mode: "audio" });
  h.control("set-role", { personality: "formal" });
  h.control("set-emotion", { emotion: "excited" });
  h.control("set-mode", { mode: "human" });
  assert.deepEqual(h.director.role(), base);
});

scenario("demo voice performances retain independent mood controls", async t => {
  const roles = [{ voiceId: "female_lively", personality: "lively", emotion: "neutral" }];
  const h = setup(t, { demoVoices: true, packStatus: { activeVersion: "demo", roles } });
  h.control("set-role", { personality: "formal" });
  h.control("set-emotion", { emotion: "touched" });
  assert.equal(h.director.role().emotion, "touched");
});

scenario("mocap mapping changes are atomic and independent of camera, expression and pose", t => {
  const h = setup(t);
  assert.equal(h.view().autoGestureSwap, true);
  assert.equal(h.view().micLocked, false);
  for (const fields of [{}, { micLocked: 1 }, { autoGestureSwap: "false", micLocked: true },
    { autoGestureSwap: false, micLocked: null }]) assert.equal(h.cmd("set-mocap-config", fields).ok, false);
  assert.equal(h.events("config").length, 0);
  h.control("set-expression", { expression: "sleepy", props: ["arm_R_wave", "prop_party_shades"] });
  assert.equal(h.last("config").config.replaceGesture, true);
  h.control("set-expression", { leftEye: "closed", rightEye: "heart", mouth: "normal" });
  const face = h.last("config").config;
  assert.equal(face.expression, "sleepy");
  assert.equal(face.leftEye, "closed");
  assert.equal(face.rightEye, "heart");
  assert.equal(face.mouth, "normal");
  for (const key of ["replaceGesture", "keyframes", "props", "motionPreset"]) assert.ok(!(key in face));
  h.control("set-mocap-config", { micLocked: true });
  h.control("set-mocap-config", { autoGestureSwap: false });
  assert.deepEqual(h.last("config").config, { mode: h.view().mode, mappingOnly: true, micLocked: true, autoGestureSwap: false });
  h.control("set-expression", { expression: "sleepy" });
  const preset = h.last("config").config;
  assert.equal(preset.leftEye, "inherit");
  assert.equal(preset.mouth, "inherit");
  assert.equal(preset.micLocked, true);
  assert.equal(preset.autoGestureSwap, false);
  assert.ok(!("props" in preset));
});

scenario("live toggles in camera modes never start a camera and defer while video or a fallback owns output", t => {
  const h = setup(t);
  h.mode("upper");
  assert.equal(h.last("config").config.startCamera, true);
  h.control("set-mocap-config", { micLocked: true });
  assert.deepEqual(h.last("config").config, { mode: "upper", micLocked: true, autoGestureSwap: true, mappingOnly: true });
  h.video(true);
  const beforeVideo = h.events("config").length;
  h.control("set-mocap-config", { autoGestureSwap: false });
  assert.equal(h.events("config").length, beforeVideo);
  h.video(false);
  h.mode("human");
  const beforeHuman = h.events("config").length;
  h.control("set-mocap-config", { micLocked: false });
  assert.equal(h.events("config").length, beforeHuman);
  h.mode("manual");
  assert.equal(h.last("config").config.autoGestureSwap, false);
  assert.equal(h.last("config").config.micLocked, false);
});
