const {test} = require("node:test");
const assert = require("node:assert/strict");
const {cameraNotice, roleNotice} = require("../admin/directorStatus.cjs");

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
