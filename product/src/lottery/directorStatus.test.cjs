const {test} = require("node:test");
const assert = require("node:assert/strict");
const {
  QUICK_PRESETS, installedRoles, selectInstalledRole, presetAvailable, trimSuggestionKey, formatTrimSuggestionLabel,
  voiceLatencyNotice, cameraNotice, roleNotice, roundNotice, showContext, editingField, roleChoices
} = require("../admin/directorStatus.cjs");
const {mcShortcut} = require("./mcKeys.cjs");

test("the dock warns on exactly the targets where transport keys are ignored", () => {
  for (const target of [null, {tagName:"INPUT"}, {tagName:"TEXTAREA"}, {tagName:"SELECT"},
    {tagName:"BUTTON"}, {tagName:"A"}, {tagName:"DIV",isContentEditable:true}]) {
    for (const code of ["KeyX", "KeyM", "KeyB"]) {
      assert.equal(editingField(target), !mcShortcut({shiftKey:true, code, target}));
    }
  }
});

test("outstanding choices shield only their own field and release to the latest confirmed state", () => {
  const edits = roleChoices();
  const first = edits.begin("mc-emotion", "happy");
  const voice = edits.begin("aimc-voice-select", "male_host");
  assert.equal(edits.value("mc-emotion", "neutral"), "happy");
  assert.equal(edits.value("mc-personality", "warm"), "warm");
  const second = edits.begin("mc-emotion", "tense");
  first();
  assert.equal(edits.waiting("mc-emotion"), true);
  assert.equal(edits.value("mc-emotion", "happy"), "tense");
  second(); // rejection, another console has since changed the confirmed value
  assert.equal(edits.value("mc-emotion", "touched"), "touched");
  assert.equal(edits.value("aimc-voice-select", "female_lively"), "male_host");
  voice();
  assert.equal(edits.waiting("aimc-voice-select"), false);
  assert.equal(edits.value("aimc-voice-select", "female_lively"), "female_lively");
});

test("a late response cannot revive a superseded choice, including equal values", () => {
  const edits = roleChoices();
  const old = edits.begin("mc-personality", "calm");
  const latest = edits.begin("mc-personality", "calm");
  latest();
  old();
  assert.equal(edits.value("mc-personality", "formal"), "formal");
});

test("operators get actionable loss warnings without changing modes", () => {
  const text = cameraNotice("face,rightHand,leftFoot,low-fps,rearm:face+pose");
  for (const term of ["面部", "右手", "左腳", "24 fps", "手動重連", "身體"]) assert.ok(text.includes(term));
  assert.equal(cameraNotice(""), "");
  assert.match(cameraNotice("camera-ended"), /鏡頭已中斷/);
  assert.match(cameraNotice("NotAllowedError"), /未授權/);
  assert.doesNotMatch(cameraNotice("<untrusted>"), /untrusted/);
});

test("warn about absent tuples including a pending voice, with independent backup voice selection", () => {
  const voiceId = "male_host";
  const base = {voiceId, personality:"calm", emotion:"happy"};
  const state = {mode:"auto",...base, pack:{roles:[base],activeVersion:"v1",edgeRoles:[{voiceId}]}};
  assert.equal(roleNotice(state, {voiceId}), "");
  assert.match(roleNotice({...state,emotion:"excited"}, {voiceId}),/缺句/);
  assert.match(roleNotice({...state, pendingRole:{voiceId:"female_lively"}}, {voiceId}),/待切角色/);
  assert.equal(roleNotice({...state, mode:"audio",emotion:"excited"}, {voiceId}), "");
  assert.match(roleNotice({...state,mode:"audio"},{voiceId:"female_lively"}),/Edge/);
  assert.equal(roleNotice({...state,mode:"human"},{}), "");
  assert.match(roleNotice({...state,pack:{}},{voiceId}),/原有聲線/);
});

test("the current reveal cannot use the already advanced prize selector", () => {
  const state = {
    round:{roundId:"ad2147be-c9ec-42f2-ac02-2896d5e3c55d", attempt:2, status:"pending"},
    selectedPrizeId:"next", currentRoundPrizeId:"drawn",
    stats:{prizes:[{prizeId:"next", itemName:"Next"}, {prizeId:"drawn", itemName:"This round"}]}
  };
  assert.equal(roundNotice({}), null);
  for (const [status, revealedAt, title] of [
    ["pending", null, "已保存，等待主投影"], ["started", null, "揭曉中"],
    ["started", "time", "已揭曉"], ["interrupted", "time", "揭曉中斷，請核對後重顯"]
  ]) {
    Object.assign(state.round, {status, revealedAt});
    assert.deepEqual(roundNotice(state), {
      active:true, title, code:"輪次 ad2147be", prize:"This round", detail:"輪次 ad2147be · 第 2 次顯示"
    });
    assert.equal(roundNotice({...state, selectedPrizeId:null}).prize, "This round");
    assert.equal(roundNotice({...state, currentRoundPrizeId:null}).prize, "");
  }
  state.round.status = "completed";
  assert.equal(roundNotice(state).active, false);
  assert.equal(roundNotice(state).prize, "");
});

test("operator event tag is separate from offline audio and never asserts live data on lost sync", () => {
  const rehearsal = {offline:true, rehearsal:{demoVoices:false, enableDevices:false}};
  for (const offline of [true, false]) {
    assert.deepEqual(showContext({offline}), {kind:"event", label:"正式活動"});
    assert.deepEqual(showContext({...rehearsal, offline}), {kind:"rehearsal", label:"隔離綵排"});
  }
  for (const director of [null, {}, rehearsal, {offline:false}]) {
    assert.equal(showContext(director, true).label, "場次待核對");
  }
  assert.equal(showContext(null).kind, "unknown");
  assert.equal(showContext({}).kind, "unknown");
});

test("quick mood presets scope cleanly to installed pack.roles and roleNotice tracks pending emotion", () => {
  assert.deepEqual(
    QUICK_PRESETS.map(p => [p.personality, p.emotion]),
    [["lively", "neutral"], ["lively", "excited"], ["lively", "tense"], ["playful", "playful"]]
  );
  const packed = {
    mode: "auto",
    personality: "lively",
    emotion: "neutral",
    pack: {
      activeVersion: "v2",
      roles: [
        { voiceId: "female_lively", personality: "lively", emotion: "neutral" },
        { voiceId: "female_lively", personality: "lively", emotion: "excited" },
        { voiceId: "male_host", personality: "playful", emotion: "playful" }
      ]
    }
  };
  assert.equal(presetAvailable(packed, "female_lively", QUICK_PRESETS[0]), true);
  assert.equal(presetAvailable(packed, "female_lively", QUICK_PRESETS[1]), true);
  assert.equal(presetAvailable(packed, "female_lively", QUICK_PRESETS[2]), false);
  assert.equal(presetAvailable(packed, "male_host", QUICK_PRESETS[3]), true);
  assert.equal(presetAvailable({ ...packed, pack: {} }, "female_lively", QUICK_PRESETS[2]), true);
  assert.equal(presetAvailable({ ...packed, mode: "audio" }, "female_lively", QUICK_PRESETS[2]), true);
  assert.equal(
    roleNotice({ ...packed, pendingRole: { voiceId: "male_host", personality: "playful", emotion: "playful" } }, { voiceId: "female_lively" }),
    ""
  );
  assert.match(
    roleNotice({ ...packed, pendingRole: { voiceId: "male_host", personality: "lively", emotion: "tense" } }, { voiceId: "female_lively" }),
    /待切角色/
  );
});

test("voiceTrim suggestion key requires unambiguous unique device labels and includes the verified profile revision + AEC/NS", () => {
  const devices = [
    { id: "default", kind: "audioinput", label: "Default - USB Headset" },
    { id: "mic-1", kind: "audioinput", label: "Shure MV7 Headset" },
    { id: "mic-dup-a", kind: "audioinput", label: "USB Microphone" },
    { id: "mic-dup-b", kind: "audioinput", label: "USB Microphone" },
    { id: "out-1", kind: "audiooutput", label: "Focusrite PA Out" },
    { id: "out-default", kind: "audiooutput", label: "Default - Speakers" }
  ];
  const baseStage = {
    engine: "LLVC · CUDA", profileRevision: "a".repeat(64),
    devices,
    selected: { input: "mic-1", output: "out-1", camera: "", aecNs: true }
  };
  const k1 = trimSuggestionKey({ voiceId: "female_lively", stage: baseStage });
  const k2 = trimSuggestionKey({ voiceId: "female_lively", stage: { ...baseStage, selected: { ...baseStage.selected, aecNs: false } } });
  const k3 = trimSuggestionKey({ voiceId: "female_lively", stage: { ...baseStage, profileRevision: "b".repeat(64) } });
  assert.ok(k1 && k2 && k3);
  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);
  assert.equal(trimSuggestionKey({ voiceId: "female_lively", stage: { ...baseStage, engine: "renamed" } }), k1);
  for (const profileRevision of [undefined, "", "unknown", "123", "g".repeat(64)]) {
    assert.equal(trimSuggestionKey({ voiceId: "female_lively", stage: { ...baseStage, profileRevision } }), null);
  }
  assert.equal(trimSuggestionKey({ voiceId: "male_host", stage: { ...baseStage, profileVoiceId: "female_lively" } }), null);
  // Suppress ambiguous default, blank, or duplicate labels
  assert.equal(trimSuggestionKey({ voiceId: "female_lively", stage: { ...baseStage, selected: { ...baseStage.selected, input: "default" } } }), null);
  assert.equal(trimSuggestionKey({ voiceId: "female_lively", stage: { ...baseStage, selected: { ...baseStage.selected, output: "" } } }), null);
  assert.equal(trimSuggestionKey({ voiceId: "female_lively", stage: { ...baseStage, selected: { ...baseStage.selected, input: "mic-dup-a" } } }), null);
  assert.equal(trimSuggestionKey({ voiceId: "female_lively", stage: { ...baseStage, selected: { ...baseStage.selected, output: "out-default" } } }), null);
  assert.equal(formatTrimSuggestionLabel(2.5), "套用上次校準 (+2.5 dB)");
  assert.equal(formatTrimSuggestionLabel(-1), "套用上次校準 (-1.0 dB)");
});

test("ordinary dropdown changes select only complete installed tuples", () => {
  const base = { voiceId: "female_lively", personality: "lively", emotion: "neutral" };
  const playful = { ...base, personality: "playful", emotion: "playful" };
  const male = { ...base, voiceId: "male_host" };
  const pack = { activeVersion: "v1", roles: [base, playful, male] };
  const roles = installedRoles({ pack, mode: "auto" });
  assert.equal(selectInstalledRole(roles, base, "personality", "playful"), playful);
  assert.equal(selectInstalledRole(roles, playful, "voiceId", "male_host"), male);
  assert.ok(!selectInstalledRole(roles, male, "emotion", "playful"));
  assert.ok(!selectInstalledRole(roles, male, "voiceId", "female_warm"));
  assert.equal(installedRoles({ pack, mode: "audio" }), null);
  assert.equal(installedRoles({ pack, rehearsal: { demoVoices: true } }), null);
  assert.equal(installedRoles({}), null);
});

test("voiceLatencyNotice warns only for MeanVC2", () => {
  for (const engine of ["MeanVC2", "MeanVC2 · CUDA · 限後台無返聽 (~230 ms)", " meanvc2 "]) {
    assert.equal(voiceLatencyNotice(engine), "限後台無返聽模式（約 230 ms，勿開耳機返聽）");
  }
  for (const engine of ["LLVC", "LLVC · CPU", "RVC · CUDA", "", undefined, "MeanVC20"]) {
    assert.equal(voiceLatencyNotice(engine), "");
  }
});
