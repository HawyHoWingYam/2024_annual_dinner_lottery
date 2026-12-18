const { isEditableTarget } = require("../lottery/mcKeys.cjs");
const body = { frame:"新畫面", face:"面部", pose:"身體", leftHand:"左手", rightHand:"右手", leftFoot:"左腳", rightFoot:"右腳" };
const alerts = {
  "recalibrate-required": "鏡頭畫面比例已變更，請按「校正姿勢」重設正面基準",
  "calibration-unavailable": "未能校正，請先企回取景範圍",
  "low-fps": "鏡頭幀率低於 24 fps",
  "camera-start-timeout": "鏡頭啟動逾時，請檢查權限及手動重連",
  "camera-ended": "鏡頭已中斷，請核對裝置後手動重連",
  "tracking-error": "追蹤中斷，請核對模型及手動重連",
  "body-model-unavailable": "手部或姿勢模型未就緒，請檢查本機資源",
  "camera-start-failed": "鏡頭啟動失敗，請核對裝置後手動重連",
  NotAllowedError: "未授權使用鏡頭，請在主投影核對權限",
  NotFoundError: "找不到所選鏡頭，請核對裝置",
  NotReadableError: "未能讀取鏡頭，請檢查是否被其他程式佔用",
  OverconstrainedError: "鏡頭不支援此設定，請核對選擇",
  Error: "鏡頭或追蹤模型未就緒，請檢查裝置及本機資源"
};

const STUDIO_NOT_READY_DETAILS = {
  "duplicate-primary": "偵測到重複主投影，已停用此角色實例，請關閉多餘分頁",
  "registration-lost": "角色與 Studio 連線中斷，請檢查 Studio 服務並重載主投影",
  "registration-failed": "角色無法向 Studio 註冊，請確認 Studio 服務正常執行",
  "rig-timeout": "角色模型載入逾時，請檢查本機資源並重載主投影",
  "render-failed": "角色畫面渲染異常，已自動停用，請核對顯示卡或重載主投影",
  "rig-load-failed": "角色模型檔案載入失敗，請檢查本機模型資源",
  "unknown-character": "找不到指定角色設定，請核對角色編號"
};
const STUDIO_STATUSES = {
  "context-lost": "角色畫面中斷，等候首幀",
  "unloading": "角色重新載入，等候首幀",
  "registration-reconnecting": "角色連線中斷，正在自動重連"
};

function stageWarningNotice(warning, detail) {
  if (warning && typeof warning === "object") {
    ({ status: warning, detail } = warning);
  }
  const status = typeof warning === "string" ? warning.trim() : "";
  if (!status) return "";
  if (status === "error") {
    return typeof detail === "string" && Object.hasOwn(STUDIO_NOT_READY_DETAILS, detail)
      ? STUDIO_NOT_READY_DETAILS[detail] : "角色載入失敗";
  }
  const notices = warning.split(" · ").map(translateStageSegment).filter(Boolean);
  return [...new Set(notices)].join(" · ");
}

function translateStageSegment(segment) {
  const status = segment.trim();
  const match = status.match(/[（(]\s*([a-z-]+)\s*[）)]|[:：]\s*([a-z-]+)$/);
  const code = match?.[1] || match?.[2] || status;
  if (Object.hasOwn(STUDIO_STATUSES, code)) return STUDIO_STATUSES[code];
  if (Object.hasOwn(STUDIO_NOT_READY_DETAILS, code)) return STUDIO_NOT_READY_DETAILS[code];
  return status;
}

// Only a new camera session or an explicit click can reclaim a replaced monitor.
function monitorSession() {
  let wasCameraMode = false;
  let userCollapsedMonitor = false;
  let lastPreviewReason = "";
  return {
    status({ reason }) {
      lastPreviewReason = reason || "";
      if (reason === "replaced" || reason === "closed") userCollapsedMonitor = true;
    },
    sync(camera, connected, panic) {
      const entering = camera && !wasCameraMode;
      const leaving = !camera && wasCameraMode;
      wasCameraMode = camera;
      if (leaving || entering) userCollapsedMonitor = false;
      if (leaving) return "close";
      if (!camera || userCollapsedMonitor) return;
      if (!connected || panic) {
        lastPreviewReason = "stopped";
        return;
      }
      if (entering || lastPreviewReason === "stopped") {
        lastPreviewReason = "";
        return "open";
      }
    },
    open() { userCollapsedMonitor = false; }
  };
}

function formatTrackingCues(stage, previewTracking) {
  const fresh = sample => sample?.active !== false && !(Number.isFinite(sample?.frameAgeMs) && sample.frameAgeMs > 1500);
  const live = stage?.cameraActive && stage.connected !== false &&
    !["camera-stopped", "camera-error"].includes(stage.cameraState) && fresh(stage) && fresh(previewTracking);
  function label(key) {
    const source = previewTracking && Object.hasOwn(previewTracking, key) ? previewTracking : stage;
    if (!live || typeof source[key] !== "string" || !/^[a-z0-9_-]{1,40}$/i.test(source[key])) return "";
    const value = source[key + "Label"];
    return typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 48) : "";
  }
  return { gesture: label("activeGesture"), face: label("activeFaceCue") };
}

function cameraNotice(signal) {
  if (!signal) return "";
  const regions = [], messages = [];
  for (const key of signal.split(",")) {
    if (Object.hasOwn(body,key)) regions.push(body[key]);
    else if (key.startsWith("rearm:")) {
      const missing = key.slice(6).split("+").map(name=>body[name]).filter(Boolean);
      messages.push("追蹤已暫停，請手動重連" + (missing.length ? "（" + missing.join("、") + "）" : ""));
    } else messages.push(Object.hasOwn(alerts,key) ? alerts[key] : "請核對追蹤狀態");
  }
  if (regions.length) messages.unshift("未收到有效" + regions.join("、") + "訊號");
  return messages.join("。");
}

const QUICK_PRESETS = Object.freeze([
  Object.freeze({ id: "lively-neutral", personality: "lively", emotion: "neutral", label: "自然主持", detail: "活潑 · 自然" }),
  Object.freeze({ id: "lively-excited", personality: "lively", emotion: "excited", label: "熱烈歡呼", detail: "活潑 · 興奮" }),
  Object.freeze({ id: "lively-tense", personality: "lively", emotion: "tense", label: "開獎緊張", detail: "活潑 · 緊張" }),
  Object.freeze({ id: "playful-playful", personality: "playful", emotion: "playful", label: "搞怪互動", detail: "鬼馬 · 鬼馬" })
]);
function installedRoles(d) {
  const roles = d.pack?.roles;
  return d.mode !== "audio" && !d.rehearsal?.demoVoices && Array.isArray(roles) && roles.length ? roles : null;
}

// Keep compatible choices when changing voice or personality. Send one complete
// preset so sparse matrices never require an unsupported intermediate selection.
function selectInstalledRole(roles, { voiceId, personality, emotion }, field, value) {
  const candidates = roles.filter(r => r.voiceId === (field === "voiceId" ? value : voiceId));
  if (field === "emotion") return candidates.find(r => r.personality === personality && r.emotion === value);
  const wanted = field === "personality" ? value : personality;
  return candidates.find(r => r.personality === wanted && r.emotion === emotion)
    || candidates.find(r => r.personality === wanted && r.emotion === "neutral")
    || candidates.find(r => r.personality === wanted)
    || (field === "voiceId" && (candidates.find(r => r.personality === "lively" && r.emotion === "neutral") || candidates[0]));
}

function presetAvailable(d, voiceId, preset) {
  if (!d || !voiceId || !preset) return false;
  const roles = installedRoles(d);
  if (!roles) return true;
  return roles.some(r => r.voiceId === voiceId && r.personality === preset.personality && r.emotion === preset.emotion);
}

// Selecting a mood must never choose a different voice.
function roleNotice(d, a) {
  const {pack = {}, pendingRole, mode} = d;
  if (mode === "video" || mode === "human") return "";
  const voiceId = pendingRole?.voiceId || a.voiceId;
  const personality = pendingRole?.personality || d.personality;
  const emotion = pendingRole?.emotion || d.emotion;
  const warning = pendingRole ? "待切角色" : "目前角色";
  if (mode === "audio") {
    return pack.edgeRoles?.some(r => r.voiceId === voiceId) ? "" : warning + "未有已核音 Edge 備援，唔會改播其他聲線";
  }
  if (pack.rolesError) return "角色音庫異常，已停聲保護（不會回退原有聲線），請核對版本後恢復";
  if (!pack.activeVersion) return "使用原有聲線，性格及情緒控制表演。分句演繹音庫待核音及安裝";
  const found = pack.roles?.some(r => r.voiceId === voiceId && r.personality === personality && r.emotion === emotion);
  return found ? "" : warning + "嘅聲線、性格及情緒未有完整錄音。缺句會停聲，請先核對音庫";
}


function formatPackInfo({ pack = {}, rehearsal }) {
  const roles = pack.rolesError
    ? (pack.activeVersion || "") + "異常（已停聲保護，請核對恢復）"
    : pack.activeVersion || "原有快取";
  const edge = pack.edgeError
    ? (pack.edgeVersion || "") + "異常（請重新驗證）"
    : pack.edgeVersion || "未匯入";
  return "角色音庫　" + roles + (rehearsal ? "　·　合成示範組合 " : "　·　已核音組合 ") +
    (pack.roles?.length || 0) + "　·　Edge 備援 " + edge + "　·　上一版 " + (pack.previousVersion || "—");
}

// The selected prize already advances when a draw is saved. It cannot tell us
// which result is still on the screen, especially after an interrupted reveal.
function roundNotice(state) {
  const r = state?.round;
  if (!r) return null;
  const active = r.status !== "completed";
  const title = ({
    pending: "已保存，等待主投影",
    started: r.revealedAt ? "已揭曉" : "揭曉中",
    interrupted: "揭曉中斷，請核對後重顯",
    completed: "上一輪已完成"
  })[r.status] || "請核對本輪狀態";
  const prize = active && state.currentRoundPrizeId
    ? state.stats?.prizes?.find(p => p.prizeId === state.currentRoundPrizeId)?.itemName : "";
  const code = "輪次 " + r.roundId.slice(0, 8);
  return { active, title, code, prize:prize || "", detail:code + " · 第 " + r.attempt + " 次顯示" };
}

// Offline playback is also available in a real event. Losing sync must
// remove the last known environment tag until this console reconnects.
function showContext(director, disconnected) {
  if (disconnected || typeof director?.offline !== "boolean") {
    return { kind:"unknown", label:"場次待核對" };
  }
  return director.rehearsal
    ? { kind:"rehearsal", label:"隔離綵排" }
    : { kind:"event", label:"正式活動" };
}

// Shared with mcKeys.cjs so the dock notice matches shortcut suppression exactly.
function editingField(el) {
  return isEditableTarget(el);
}

// The server orders state snapshots. Hold only an outstanding local choice
// over that state. A late completion must not release a newer edit.
function roleChoices() {
  const pending = new Map();
  return {
    begin(id, value) {
      const edit = {value};
      pending.set(id, edit);
      return () => {
        if (pending.get(id) === edit) pending.delete(id);
      };
    },
    beginAll(entries) {
      const finishes = entries.map(([id, value]) => this.begin(id, value));
      return () => finishes.forEach(finish => finish());
    },
    value(id, confirmed) { return pending.get(id)?.value ?? confirmed; },
    waiting(id) { return pending.has(id); }
  };
}

function effectiveRole(d, a, choices) {
  const role = { voiceId: a.voiceId, personality: d.personality, emotion: d.emotion, ...d.pendingRole };
  return {
    voiceId: choices.value("aimc-voice-select", role.voiceId),
    personality: choices.value("mc-personality", role.personality),
    emotion: choices.value("mc-emotion", role.emotion)
  };
}

module.exports = {
  effectiveRole, formatPackInfo, formatTrackingCues, monitorSession,
  QUICK_PRESETS, installedRoles, selectInstalledRole, presetAvailable,
  cameraNotice, stageWarningNotice, roleNotice, roundNotice, showContext, editingField, roleChoices
};
