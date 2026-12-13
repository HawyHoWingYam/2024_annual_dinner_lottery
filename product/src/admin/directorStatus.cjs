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

// Selecting a mood must never choose a different voice. The operator can use
// every expression even when only a subset of performances has been recorded.
function roleNotice(d, a) {
  const {pack = {}, pendingRole, mode} = d;
  if (mode === "video" || mode === "human") return "";
  const voiceId = pendingRole?.voiceId || a.voiceId;
  const personality = pendingRole?.personality || d.personality;
  const warning = pendingRole ? "待切角色" : "目前角色";
  if (mode === "audio") {
    return pack.edgeRoles?.some(r => r.voiceId === voiceId) ? "" : warning + "未有已核音 Edge 備援，唔會改播其他聲線";
  }
  if (!pack.activeVersion) return "使用原有聲線，性格及情緒控制表演。分句演繹音庫待核音及安裝";
  const found = pack.roles?.some(r => r.voiceId === voiceId && r.personality === personality && r.emotion === d.emotion);
  return found ? "" : warning + "嘅聲線、性格及情緒未有完整錄音。缺句會停聲，請先核對音庫";
}

module.exports = {cameraNotice, roleNotice};
