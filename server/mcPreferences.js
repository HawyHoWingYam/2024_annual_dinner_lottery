const path = require("node:path");
const help = require("./help");
const show = require("./showController");
const { VOICE_PROFILES, EMOTIONS, PERSONALITIES } = require("./speechPlan");
const { MODES } = require("./mcDirector");

const FILE = "mc_settings.json";

function decode(bytes) {
  const raw = JSON.parse(bytes.toString("utf8"));
  const { enabled, mode, voiceId, personality, emotion, slotOverride, awardPresenterMode, lotteryVoiceMuted } = raw;
  const placement = show.applyAvatarControl(show.createDefaultShowState(), { action: "set-slot", slotOverride });
  if (raw.schema !== 1 || typeof enabled !== "boolean" || !MODES.includes(mode) ||
      typeof voiceId !== "string" || !Object.hasOwn(VOICE_PROFILES, voiceId) ||
      !PERSONALITIES.some(p=>p.id === personality) || !EMOTIONS.some(e=>e.id === emotion) ||
      !placement.ok || placement.showState.avatar.slotOverride !== slotOverride ||
      typeof lotteryVoiceMuted !== "boolean" || !["aimc", "video"].includes(awardPresenterMode)) {
    throw Error("Invalid MC settings");
  }
  const avatar = { enabled, voiceId, awardPresenterMode, lotteryVoiceMuted, slotOverride,
    mode: placement.showState.avatar.mode };
  return { avatar, mode, personality, emotion };
}

// Persist only stable operator choices. Never restore a source, playback queue,
// gesture, camera, microphone, permission, pending role or an in-flight action.
function preferences(dir) {
  const file = path.join(dir, FILE);
  let initial, warning = "", invalid = false;
  try {
    const bytes = help.readOptional(file);
    if (bytes !== null) initial = decode(bytes);
  } catch {
    invalid = true;
    initial = {avatar:{enabled:false}};
    warning = "主持設定未能核對，已保持靜音。請檢查檔案，確認後按恢復重建設定";
  }

  function encode(a, d) {
    return JSON.stringify({schema:1, enabled:a.enabled, mode:d.mode, voiceId:a.voiceId,
      personality:d.personality, emotion:d.emotion, slotOverride:a.slotOverride,
      lotteryVoiceMuted:a.lotteryVoiceMuted, awardPresenterMode:a.awardPresenterMode});
  }
  let previous;
  function remember(a, d) {
    const bytes = encode(a, d);
    if (previous === undefined) { previous = bytes; return; }
    if (bytes === previous || (invalid && !a.enabled)) return;
    try {
      help.writeFileAtomic(file, bytes);
      warning = "";
      invalid = false;
      previous = bytes;
    } catch {
      warning = "未能保存主持設定。重啟服務前請核對急停及演出模式";
    }
  }
  return {initial, remember, warning:()=>warning};
}

module.exports = { preferences, FILE, decode };
