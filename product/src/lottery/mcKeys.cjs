const MODES = Object.freeze([
  ["face", "面捕", "頭部與眼神"],
  ["upper", "上半身", "頭部、手勢與身體"],
  ["full", "全身", "連同站姿與踏步"],
  ["live", "即時變聲", "聲音帶動動作"],
  ["manual", "手動聲卡", "每句由你觸發"],
  ["auto", "自動主持", "跟隨抽獎與頒獎"],
  ["audio", "3A 核音備援", "只播已核對的 Edge 音檔"],
  ["video", "3B 影片", "從影片台選擇播放"],
  ["human", "3C 純舞台", "場外真人獨立主持"]
].map(Object.freeze));
const ACTIONS = Object.freeze({
  KeyM: "takeover", KeyB: "return", KeyX: "panic-hide",
  KeyP: "pause", KeyR: "resume", KeyD: "draw", KeyG: "dismiss"
});
// These keys are speech or stage directions only. In particular "V" has no
// access to draw, void, reset or the saved winner list.
const SPEECH_KEYS = Object.freeze({
  welcome: "W", countdown: "C", congrats: "H", claim_remind: "F",
  void_redraw: "V", bonus_hype: "A"
});
const REACTIONS = Object.freeze({
  listening: { key:"L", label:"聆聽", expr:"focused" },
  introduce: { key:"I", label:"引導名單", expr:"happy" },
  name_nod: { key:"N", label:"點頭", expr:"focused" },
  photo: { key:"O", label:"合照", expr:"happy", props:"arm_L_finger_heart,arm_R" }
});
Object.values(REACTIONS).forEach(Object.freeze);
const cueKeys = new Map(Object.entries(SPEECH_KEYS).map(([preset, key]) => ["Key"+key, preset]));
const gestureKeys = new Map(Object.entries(REACTIONS).map(([motion, options]) => ["Key"+options.key, motion]));

function cueAllowed(state, cmd) {
  if (!cmd || typeof cmd.action !== "string") return false;
  if (cmd.action === "takeover" && ["audio", "video", "human"].includes(state?.director?.mode)) return false;
  if (cmd.action !== "speak-preset" && cmd.action !== "set-expression") return true;
  const d = state?.director;
  if (!d || ["video", "human"].includes(d.mode) || !state.avatar?.enabled || state.avatar.suppressedByVideo || state.video?.active ||
      state.videos?.active?.active || d.stage?.connected === false) return false;
  if (cmd.action === "set-expression") return !d.noRig && !d.studioDisabled && !d.readingName && d.active?.kind !== "name";
  return (!d.live || d.live === "off") && !d.pendingLive;
}

const TEXT_INPUT_TYPES = new Set([
  "", "text", "search", "email", "password", "url", "tel", "number",
  "date", "time", "datetime-local", "month", "week"
]);

function isEditableTarget(el) {
  if (!el) return false;
  if (el.isContentEditable === true) return true;
  if (typeof el.isContentEditable !== "boolean" && typeof el.contentEditable === "string" &&
      ["", "true", "plaintext-only"].includes(el.contentEditable.toLowerCase())) return true;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  const type = typeof el.type === "string" ? el.type.trim().toLowerCase() : "";
  return TEXT_INPUT_TYPES.has(type);
}

function mcShortcut(event) {
  if (!event || typeof event !== "object" || typeof event.code !== "string") return null;
  if (!event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.repeat ||
      event.isComposing || event.keyCode === 229 || event.defaultPrevented) return null;
  if (isEditableTarget(event.target)) return null;
  const match = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
  if (match) return { action: "set-mode", mode: MODES[Number(match[1]) - 1][0] };
  if (Object.hasOwn(ACTIONS, event.code)) return { action: ACTIONS[event.code] };
  const presetId = cueKeys.get(event.code);
  if (presetId) return { action: "speak-preset", presetId };
  const motionPreset = gestureKeys.get(event.code);
  if (motionPreset) {
    const g = REACTIONS[motionPreset];
    return { action: "set-expression", motionPreset, expression:g.expr, props:g.props?.split(",") || [] };
  }
  return null;
}
module.exports = { MODES, ACTIONS, SPEECH_KEYS, REACTIONS, isEditableTarget, mcShortcut, cueAllowed };
