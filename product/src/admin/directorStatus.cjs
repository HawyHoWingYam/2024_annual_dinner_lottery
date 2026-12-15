const body = { frame:"新畫面", face:"面部", pose:"身體", leftHand:"左手", rightHand:"右手", leftFoot:"左腳", rightFoot:"右腳" };
const alerts = {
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
const AMBIGUOUS_DEVICE_IDS = new Set(["", "default", "communications"]);
const AMBIGUOUS_LABEL_RE = /^(?:default|communications|預設|系統預設)\b/i;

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

function resolveUniqueDeviceLabel(devices, kind, deviceId) {
  if (!Array.isArray(devices) || typeof deviceId !== "string" || AMBIGUOUS_DEVICE_IDS.has(deviceId)) return "";
  const concrete = devices.filter(d => d && d.kind === kind && typeof d.id === "string" && !AMBIGUOUS_DEVICE_IDS.has(d.id));
  const match = concrete.find(d => d.id === deviceId);
  const label = String(match?.label || "").trim();
  if (!label || AMBIGUOUS_LABEL_RE.test(label)) return "";
  if (concrete.filter(d => String(d.label || "").trim() === label).length !== 1) return "";
  return label;
}

function trimSuggestionKey({ voiceId, stage }) {
  if (typeof voiceId !== "string" || !voiceId || !stage?.selected) return null;
  const inputLabel = resolveUniqueDeviceLabel(stage.devices, "audioinput", stage.selected.input);
  const outputLabel = resolveUniqueDeviceLabel(stage.devices, "audiooutput", stage.selected.output);
  const revision = stage.profileRevision;
  if (!inputLabel || !outputLabel || typeof revision !== "string" || !/^[a-f0-9]{16,64}$/i.test(revision)) return null;
  if (stage.profileVoiceId && stage.profileVoiceId !== voiceId) return null;
  const aecNs = stage.selected.aecNs !== false;
  return JSON.stringify([voiceId, inputLabel, outputLabel, revision.toLowerCase(), aecNs]);
}

function formatTrimSuggestionLabel(db) {
  if (!Number.isFinite(db)) return "";
  const sign = db >= 0 ? "+" : "";
  return `套用上次校準 (${sign}${db.toFixed(1)} dB)`;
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
  if (!pack.activeVersion) return "使用原有聲線，性格及情緒控制表演。分句演繹音庫待核音及安裝";
  const found = pack.roles?.some(r => r.voiceId === voiceId && r.personality === personality && r.emotion === emotion);
  return found ? "" : warning + "嘅聲線、性格及情緒未有完整錄音。缺句會停聲，請先核對音庫";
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

// Keep this list in sync with the editable-target guard in mcKeys.cjs.
function editingField(el) {
  return !!el && (!!el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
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
    value(id, confirmed) { return pending.get(id)?.value ?? confirmed; },
    waiting(id) { return pending.has(id); }
  };
}

function voiceLatencyNotice(engine) {
  return typeof engine === "string" && /^MeanVC2\b/i.test(engine.trim())
    ? "限後台無返聽模式（約 230 ms，勿開耳機返聽）" : "";
}

module.exports = {
  voiceLatencyNotice,
  QUICK_PRESETS, installedRoles, selectInstalledRole, presetAvailable, trimSuggestionKey, formatTrimSuggestionLabel,
  cameraNotice, roleNotice, roundNotice, showContext, editingField, roleChoices
};
