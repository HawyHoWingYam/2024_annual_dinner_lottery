const {test} = require("node:test");
const assert = require("node:assert/strict");
const {cameraNotice, roleNotice, roundNotice, showContext, editingField, roleChoices} = require("../admin/directorStatus.cjs");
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
