const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {
  stageWarningNotice,
  QUICK_PRESETS, installedRoles, selectInstalledRole, presetAvailable, trimSuggestionKey, formatTrimSuggestionLabel,
  effectiveRole, guideActionGuard, formatPackInfo,
  liveVoiceGuide, voiceLatencyNotice, cameraNotice, roleNotice, roundNotice, showContext, editingField, roleChoices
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
  const concurrent = hidden + " · 未找到所選咪高峰 · 變聲伺服器逾時";
  assert.equal(stageWarningNotice(hidden + " · 角色載入失敗（duplicate-primary）"),
    hidden + " · 偵測到重複主投影，已停用此角色實例，請關閉多餘分頁");
  assert.equal(stageWarningNotice(concurrent + " · 角色載入失敗（rig-timeout）"),
    concurrent + " · 角色模型載入逾時，請檢查本機資源並重載主投影");
  assert.equal(stageWarningNotice("角色載入失敗（render-failed） · 未授權咪高峰"),
    "角色畫面渲染異常，已自動停用，請核對顯示卡或重載主投影 · 未授權咪高峰");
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

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function deviceCheck(scenario) {
  const source = fs.readFileSync(require.resolve("../admin/director.js"), "utf8");
  const fn = source.slice(source.indexOf("async function applyAndCheck("), source.indexOf("function runGuide("));
  const timers = new Map(), actions = [], errors = [], renders = [];
  const deferred = Promise.withResolvers();
  const draft = { input: "mic", output: "speaker", camera: "cam" };
  const initial = { serverEpoch: 1, director: { stage: { selected: {} } }, avatar: {} };
  const latest = structuredClone(initial);
  if (scenario === "changed") latest.serverEpoch++;
  const context = {
    deviceEdit: 0, guideBusy: false, state: () => latest, deviceDraft: () => draft,
    blocked: () => false, liveVoiceGuide: () => ({}), error: message => errors.push(message),
    renderGuide: () => renders.push(context.guideBusy),
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(id) { timers.delete(id); },
    control({ action }) {
      actions.push([action, timers.size]);
      if (scenario === "control") return deferred.promise;
      return scenario !== "false";
    },
    refresh() {
      actions.push(["refresh", timers.size]);
      return deferred.promise;
    }
  };
  const done = vm.runInNewContext("(" + fn + ")", context)(initial, draft);
  async function fire(ms) {
    const callbacks = [...timers.keys()].filter(fn => timers.get(fn) === ms);
    assert.equal(callbacks.length, 1);
    timers.delete(callbacks[0]);
    callbacks[0]();
    await nextTurn();
  }
  async function finish(expectedErrors) {
    await done;
    assert.equal(timers.size, 0);
    assert.equal(context.guideBusy, false);
    assert.deepEqual(renders, [true, false]);
    assert.deepEqual(errors, expectedErrors);
  }
  return { timers, actions, deferred, latest, draft, fire, finish };
}

test("applyAndCheck cancels polling and handles late rejections on every exit", async t => {
  const unhandled = [];
  const collect = reason => unhandled.push(reason);
  process.on("unhandledRejection", collect);
  t.after(() => process.off("unhandledRejection", collect));
  for (const scenario of ["sleep", "control", "refresh"]) {
    const check = deviceCheck(scenario);
    await nextTurn();
    if (scenario === "sleep") assert.deepEqual([...check.timers.values()], [3500, 100]);
    if (scenario === "refresh") {
      for (let tick = 0; tick < 5; tick++) await check.fire(100);
      assert.deepEqual(check.actions.at(-1), ["refresh", 1]);
    }
    await check.fire(3500);
    await check.finish(["主投影未確認裝置，請核對後再試"]);
    if (scenario !== "sleep") check.deferred.reject(new Error("late " + scenario));
    await nextTurn();
    assert.deepEqual(unhandled, []);
  }
  const success = deviceCheck("success");
  await nextTurn();
  success.latest.director.stage.selected = success.draft;
  await success.fire(100);
  await success.finish([]);
  assert.deepEqual(success.actions, [["set-devices", 1], ["sound-check", 0]]);
  for (const scenario of ["false", "changed"]) {
    const check = deviceCheck(scenario);
    await check.finish([scenario === "false" ? "未能套用裝置，請核對後再試" : "狀態或裝置已變更，已取消自檢"]);
    assert.deepEqual(check.actions, [["set-devices", 1]]);
  }
  await nextTurn();
  assert.deepEqual(unhandled, []);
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

test("guide clicks cannot escalate an armed sound check into a live takeover", () => {
  const guard = guideActionGuard();
  guard.arm("sound-check");
  assert.equal(guard.consume("takeover", "takeover"), null);
  guard.arm("takeover");
  assert.equal(guard.consume("takeover", "takeover"), "takeover");
  guard.arm("takeover", true);
  assert.equal(guard.consume("takeover", "takeover"), null);
  assert.equal(guard.consume("takeover", "takeover"), "takeover");
  guard.arm("sound-check");
  guard.cancel();
  assert.equal(guard.consume("takeover", "takeover"), "takeover");
  assert.equal(guard.consume("takeover", "sound-check"), null);
  assert.equal(guard.consume("", ""), null);
  guard.arm("takeover");
  assert.equal(guard.consume("takeover", "sound-check"), null);
  assert.equal(guard.consume("takeover", "takeover", true), null);
});

function guideState(director = {}, stage = {}) {
  return {
    avatar: { enabled: true },
    director: { live: "off", ...director, stage: { connected: true, audioReady: true, ...stage } }
  };
}

test("live guide blocks unsafe states before offering any transport action", () => {
  const live = guideState({ live: "on" });
  for (const [state, step, summary] of [
    [undefined, "等待主投影", "請先開啟主投影分頁"],
    [{ director: {} }, "等待主投影", "請先開啟主投影分頁"],
    [guideState({ live: "on" }, { connected: false }), "等待主投影", "請先開啟主投影分頁"],
    [{ ...live, avatar: { enabled: false } }, "急停維持中", "已急停靜音，請先按「恢復至待命」"],
    [{ ...live, videos: { active: { active: true } } }, "影片播放中", "影片播放期間停用即時變聲"],
    [guideState({ voiceDisabled: true, live: "on" }), "已停用", "本場以無變聲模式啟動"],
    [guideState({ rehearsal: { enableDevices: false }, live: "on" }), "綵排鎖定", "綵排未啟用裝置，需加 -EnableDevices 重開"],
    [guideState({ noRig: true }), "未啟用角色", "未載入飯糰角色，無法接手即時變聲"]
  ]) {
    const guide = liveVoiceGuide(state);
    assert.deepEqual([guide.tone, guide.step, guide.summary, guide.action, guide.disabled],
      ["blocked", step, summary, null, true]);
  }
  const locked = liveVoiceGuide(guideState({ noRig: true }, { audioReady: false }));
  assert.deepEqual([locked.tone, locked.step, locked.action, locked.buttonLabel, locked.disabled],
    ["setup", "步驟 1 / 3", null, "等待主投影解鎖", true]);
});

test("live guide requires confirmation of both routes, a check and a separate takeover", () => {
  const selected = { input: "mic", output: "pa" };
  const checked = { selected, liveReady: true };
  for (const [stage, draft, step, action, label] of [
    [{}, {}, 1, "refresh-devices", "授權並列出耳麥"],
    [{}, selected, 2, "apply-and-check", "套用並自檢"],
    [checked, { input: "headset" }, 2, "apply-and-check", "套用並自檢"],
    [checked, { output: "" }, 2, "apply-and-check", "套用並自檢"],
    [{ selected }, undefined, 2, "sound-check", "執行變聲自檢"],
    [{ selected }, { input: "" }, 1, "refresh-devices", "授權並列出耳麥"],
    [checked, { input: "" }, 1, "refresh-devices", "授權並列出耳麥"],
    [checked, { input: "", output: "other" }, 1, "refresh-devices", "授權並列出耳麥"]
  ]) {
    for (const active of [null, { status: "playing" }]) {
      const guide = liveVoiceGuide(guideState({ active }, stage), draft);
      assert.deepEqual([guide.tone, guide.step, guide.action, guide.buttonLabel, guide.disabled],
        ["setup", "步驟 " + step + " / 3", action, label, !!active]);
    }
  }
  const ready = guideState({ active: {}, rehearsal: { enableDevices: true } }, checked);
  for (const draft of [undefined, selected, { input: "mic" }, { output: "pa" }]) {
    const guide = liveVoiceGuide(ready, draft);
    assert.deepEqual([guide.tone, guide.step, guide.action, guide.buttonLabel, guide.disabled],
      ["ready", "步驟 3 / 3 · 就緒", "takeover", "接手講嘢 (Shift+M)", false]);
  }
});

test("live guide prioritizes cancel and return over device setup and waits for shutdown", () => {
  for (const [director, tone, step, summary, action, label] of [
    [{ pendingLive: true, active: {} }, "pending", "準備接手", "讀完目前台詞後自動開麥", "return", "取消接手"],
    [{ pendingMode: "live" }, "pending", "準備接手", "正在連接變聲器，請稍候", "return", "取消接手"],
    [{ live: "starting" }, "pending", "準備接手", "正在連接變聲器，請稍候", "return", "取消接手"],
    [{ live: "on", pendingLive: true }, "live", "直播中", "可以講嘢！講完按右邊「交回停麥」", "return", "交回停麥 (Shift+B)"],
    [{ live: "stopping" }, "pending", "正在停麥", "正在關閉咪高峰，請稍候", null, "停麥中…"],
    [{ live: "returning" }, "pending", "正在停麥", "正在關閉咪高峰，請稍候", null, "停麥中…"]
  ]) {
    const guide = liveVoiceGuide(guideState(director, { audioReady: false }));
    assert.deepEqual([guide.tone, guide.step, guide.summary, guide.action, guide.buttonLabel, guide.disabled],
      [tone, step, summary, action, label, !action]);
  }
});
