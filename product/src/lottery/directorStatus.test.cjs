const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {
  stageWarningNotice,
  QUICK_PRESETS, installedRoles, selectInstalledRole, presetAvailable,
  effectiveRole, formatPackInfo,
  cameraNotice, roleNotice, roundNotice, showContext, editingField, roleChoices
} = require("../admin/directorStatus.cjs");
const {mcShortcut, MODES} = require("./mcKeys.cjs");

test("Studio camera and stage codes give neutral operational notices", () => {
  const forbidden = /tier|pool|FT|PT|Guest|ticket|small|medium|large|grand|頭獎|特等獎|[一二三]等獎|大獎|小獎|獎池|票|嘉賓/i;
  const hint = "鏡頭畫面比例已變更，請按「校正姿勢」重設正面基準";
  assert.equal(cameraNotice("recalibrate-required"), hint);
  const composite = cameraNotice("recalibrate-required,face,low-fps");
  assert.equal(composite, "未收到有效面部訊號。" + hint + "。鏡頭幀率低於 24 fps");
  assert.doesNotMatch(composite, forbidden);
  const statuses = {
    "context-lost": "角色畫面中斷，等候首幀",
    "unloading": "角色重新載入，等候首幀",
    "registration-reconnecting": "角色連線中斷，正在自動重連"
  };
  const details = {
    "duplicate-primary": "偵測到重複主投影，已停用此角色實例，請關閉多餘分頁",
    "registration-lost": "角色與 Studio 連線中斷，請檢查 Studio 服務並重載主投影",
    "registration-failed": "角色無法向 Studio 註冊，請確認 Studio 服務正常執行",
    "rig-timeout": "角色模型載入逾時，請檢查本機資源並重載主投影",
    "render-failed": "角色畫面渲染異常，已自動停用，請核對顯示卡或重載主投影",
    "rig-load-failed": "角色模型檔案載入失敗，請檢查本機模型資源",
    "unknown-character": "找不到指定角色設定，請核對角色編號"
  };
  for (const [status, notice] of Object.entries(statuses)) {
    assert.equal(stageWarningNotice(status), notice);
    assert.equal(stageWarningNotice({ status }), notice);
    assert.doesNotMatch(notice, forbidden);
  }
  for (const [detail, notice] of Object.entries(details)) {
    assert.equal(stageWarningNotice(detail), notice);
    assert.equal(stageWarningNotice("error", detail), notice);
    assert.equal(stageWarningNotice({ status: "error", detail }), notice);
    assert.equal(stageWarningNotice("角色載入失敗（" + detail + "）"), notice);
    assert.equal(stageWarningNotice("角色載入失敗: " + detail), notice);
    assert.doesNotMatch(notice, forbidden);
  }
  for (const detail of [undefined, "<untrusted>", "constructor", "rig-timeout-extra"]) {
    assert.equal(stageWarningNotice("error", detail), "角色載入失敗");
  }
  for (const warning of ["尚未收到飯糰首幀", "角色載入失敗", "角色載入失敗（rig-timeout-extra）"]) {
    assert.equal(stageWarningNotice(" " + warning + " "), warning);
  }
  for (const empty of ["", null, undefined]) assert.equal(stageWarningNotice(empty), "");
});

test("Stage warnings preserve concurrent alerts in order when translating Studio codes", () => {
  const hidden = "主投影分頁已隱藏，請切回舞台畫面";
  const concurrent = hidden + " · 未找到所選輸出裝置 · 鏡頭連線逾時";
  assert.equal(stageWarningNotice(hidden + " · 角色載入失敗（duplicate-primary）"),
    hidden + " · 偵測到重複主投影，已停用此角色實例，請關閉多餘分頁");
  assert.equal(stageWarningNotice(concurrent + " · 角色載入失敗（rig-timeout）"),
    concurrent + " · 角色模型載入逾時，請檢查本機資源並重載主投影");
  assert.equal(stageWarningNotice("角色載入失敗（render-failed） · 未授權鏡頭"),
    "角色畫面渲染異常，已自動停用，請核對顯示卡或重載主投影 · 未授權鏡頭");
  assert.equal(stageWarningNotice(hidden + " · registration-reconnecting"),
    hidden + " · 角色連線中斷，正在自動重連");
  assert.equal(stageWarningNotice(hidden + " · context-lost"), hidden + " · 角色畫面中斷，等候首幀");
  const unknown = hidden + " · 角色載入失敗（constructor）";
  assert.equal(stageWarningNotice(unknown), unknown);
});

test("Stage warnings translate multiple codes and omit empty or duplicate notices", () => {
  assert.equal(stageWarningNotice("context-lost · 角色載入失敗: registration-lost"),
    "角色畫面中斷，等候首幀 · 角色與 Studio 連線中斷，請檢查 Studio 服務並重載主投影");
  assert.equal(stageWarningNotice("角色連線中斷，正在自動重連 · registration-reconnecting"),
    "角色連線中斷，正在自動重連");
  assert.equal(stageWarningNotice(" · duplicate-primary · "),
    "偵測到重複主投影，已停用此角色實例，請關閉多餘分頁");
});

test("Admin groups the eight mode buttons by plan with matching keyboard labels", () => {
  const source = fs.readFileSync(require.resolve("../admin/director.js"), "utf8");
  const render = source.slice(source.indexOf("const modeGroup ="), source.indexOf("const key ="));
  const grid = source.match(/<div class="mc-mode-grid">([\s\S]*?)<\/div>/)[1];
  const html = vm.runInNewContext(render + "\n`" + grid + "`", { MODES });
  const groups = [...html.matchAll(/<h3>(.*?)<\/h3>([\s\S]*?)<\/div>/g)].map(([, title, buttons]) =>
    [title, ...Array.from(buttons.matchAll(/data-mode="(\w+)"[^>]*>\s*<kbd>⇧ (\d+)<\/kbd>/g),
      ([, mode, digit]) => mode + digit)]);
  assert.deepEqual(groups, [
    ["鏡頭追蹤", "face1", "upper2", "full3"],
    ["Plan 2　無鏡頭", "manual4", "auto5"],
    ["Plan 3　無角色", "audio6", "video7", "human8"]
  ]);
});

test("the dock warns on exactly the targets where transport keys are ignored", () => {
  for (const target of [null, {tagName:"INPUT"}, {tagName:"INPUT",type:"text"}, {tagName:"INPUT",type:"search"},
    {tagName:"INPUT",type:"number"}, {tagName:"INPUT",type:"range"}, {tagName:"INPUT",type:"checkbox"},
    {tagName:"TEXTAREA"}, {tagName:"SELECT"}, {tagName:"BUTTON"}, {tagName:"A"},
    {tagName:"DIV",isContentEditable:true}]) {
    for (const code of ["KeyX", "KeyP", "KeyR"]) {
      assert.equal(editingField(target), !mcShortcut({shiftKey:true, code, target}));
    }
  }
  assert.equal(editingField({tagName:"INPUT",type:"range"}), false);
  assert.equal(editingField({tagName:"INPUT",type:"checkbox"}), false);
  assert.equal(editingField({tagName:"SELECT"}), true);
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

test("installed edits preserve the pending voice and release only their own selections", () => {
  const a = { voiceId: "A", personality: "playful", emotion: "playful" };
  const b = { voiceId: "B", personality: "lively", emotion: "neutral" };
  const excited = { ...b, emotion: "excited" };
  const roles = [a, b, excited];
  const choices = roleChoices();
  const d = { ...a };
  const current = () => effectiveRole(d, a, choices);
  const ids = ["aimc-voice-select", "mc-personality", "mc-emotion"];
  const edit = (field, value) => {
    const role = selectInstalledRole(roles, current(), field, value);
    return choices.beginAll([[ids[0], role.voiceId], [ids[1], role.personality], [ids[2], role.emotion]]);
  };
  const first = edit("voiceId", "B");
  assert.deepEqual(current(), b);
  const second = edit("emotion", "excited");
  assert.deepEqual(current(), excited);
  d.pendingRole = b;
  first();
  assert.ok(ids.every(id => choices.waiting(id)));
  assert.deepEqual(current(), excited);
  second(); // Rejected edit rolls back to the latest server snapshot.
  assert.ok(ids.every(id => !choices.waiting(id)));
  assert.deepEqual(current(), b);
  delete d.pendingRole;
  assert.deepEqual(current(), a);
});

test("pack errors describe recovery without promising fallback or missing imports", () => {
  for (const activeVersion of [null, "v2"]) {
    const d = { pack: { rolesError: true, activeVersion, edgeError: true } };
    for (const message of [roleNotice(d, {}), formatPackInfo(d)]) {
      assert.match(message, /異常.*停聲保護.*核對/);
      assert.doesNotMatch(message, /使用原有聲線|原有快取|未匯入/);
    }
    assert.match(formatPackInfo(d), /Edge 備援 異常.*重新驗證/);
    if (activeVersion) assert.match(formatPackInfo(d), /v2/);
    assert.equal(roleNotice({ ...d, mode: "video" }, {}), "");
    assert.match(roleNotice({ ...d, mode: "audio" }, {}), /Edge/);
  }
  assert.equal(formatPackInfo({}), "角色音庫　原有快取　·　已核音組合 0　·　Edge 備援 未匯入　·　上一版 —");
  const pack = { activeVersion: "v2", roles: [{}], edgeVersion: "e1", previousVersion: "v1" };
  assert.equal(formatPackInfo({ pack, rehearsal: {} }), "角色音庫　v2　·　合成示範組合 1　·　Edge 備援 e1　·　上一版 v1");
  assert.match(formatPackInfo({ pack: { ...pack, edgeError: true } }), /e1.*異常.*重新驗證/);
});

test("preview and stage cue badges strip controls and go idle on stale or inactive tracking", () => {
  const { formatTrackingCues } = require("../admin/directorStatus.cjs");
  const stage = { cameraActive: true, activeGesture: "wave", activeGestureLabel: " 揮\0手 ",
    activeFaceCue: "wink", activeFaceCueLabel: "眨眼" };
  assert.deepEqual(formatTrackingCues(stage), { gesture: "揮手", face: "眨眼" });
  assert.deepEqual(formatTrackingCues(stage, { activeGesture: "v", activeGestureLabel: "比耶" }),
    { gesture: "比耶", face: "眨眼" });
  const idle = { gesture: "", face: "" };
  for (const extra of [{ cameraActive: false }, { connected: false }, { cameraState: "camera-error" },
    { frameAgeMs: 1501 }, { activeGesture: "x/", activeFaceCue: null }]) {
    assert.deepEqual(formatTrackingCues({ ...stage, ...extra }), idle);
  }
  assert.deepEqual(formatTrackingCues(stage, { active: false }), idle);
});

test("monitor expands on camera entry and respects collapse or replacement through telemetry and reconnection", () => {
  const { monitorSession } = require("../admin/directorStatus.cjs");
  for (const reason of ["closed", "replaced"]) {
    const monitor = monitorSession();
    assert.equal(monitor.sync(false, true, false), undefined);
    assert.equal(monitor.sync(true, true, false), "open");
    monitor.status({ reason: "waiting" });
    assert.equal(monitor.sync(true, true, false), undefined);
    monitor.status({ reason });
    assert.equal(monitor.sync(true, true, false), undefined);
    monitor.sync(true, false, false);
    assert.equal(monitor.sync(true, true, false), undefined);
    assert.equal(monitor.sync(false, true, false), "close");
    assert.equal(monitor.sync(true, false, false), undefined);
    assert.equal(monitor.sync(true, true, false), "open");
    assert.equal(monitor.sync(true, true, true), undefined);
  }
});
