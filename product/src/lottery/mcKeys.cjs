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
]);
const ACTIONS = Object.freeze({
  KeyM: "takeover", KeyB: "return", KeyX: "panic-hide",
  KeyP: "pause", KeyR: "resume", KeyD: "draw", KeyG: "dismiss"
});
function mcShortcut(event) {
  if (!event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.repeat ||
      event.isComposing || event.keyCode === 229 || event.defaultPrevented) return null;
  const el = event.target;
  if (el && (el.isContentEditable || ["TEXTAREA", "INPUT", "SELECT"].includes(el.tagName))) return null;
  const match = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
  if (match) return { action: "set-mode", mode: MODES[Number(match[1]) - 1][0] };
  if (ACTIONS[event.code]) return { action: ACTIONS[event.code] };
  return null;
}
module.exports = { MODES, ACTIONS, mcShortcut };
