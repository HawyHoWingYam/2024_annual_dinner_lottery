const fs = require("node:fs");
const path = require("node:path");
const help = require("./help");
const show = require("./showController");
const { VOICE_PROFILES, EMOTIONS, PERSONALITIES } = require("./speechPlan");
const { MODES } = require("./mcDirector");

const FILE = "mc_settings.json";

const REQUIRED = ["schema", "enabled", "mode", "voiceId", "personality", "emotion",
  "slotOverride", "awardPresenterMode", "lotteryVoiceMuted"];
const ALLOWED = new Set([...REQUIRED, "sfxMuted", "sfxVolume"]);
const TRANSIENT = new Set(["EBUSY", "EPERM", "EACCES", "EEXIST"]);

function clampVolume(value) {
  if (!Number.isFinite(value)) throw Error("Invalid MC volume");
  return Math.max(0, Math.min(1, Math.round(value * 100) / 100));
}

function decode(bytes) {
  return decodeSettings(bytes).settings;
}

function decodeSettings(bytes) {
  if (!(Buffer.isBuffer(bytes) || typeof bytes === "string") || Buffer.byteLength(bytes) > 65536) {
    throw Error("Invalid MC settings");
  }
  const raw = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      !Object.getOwnPropertyNames(raw).every(k => ALLOWED.has(k)) ||
      !REQUIRED.every(k => Object.hasOwn(raw, k))) throw Error("Invalid MC settings");
  const migrated = raw.schema === 1 && raw.mode === "live";
  if (migrated) raw.mode = "manual";
  return { settings: validate(raw), migrated };
}

function validate(raw) {
  const { enabled, mode, voiceId, personality, emotion, slotOverride, awardPresenterMode, lotteryVoiceMuted } = raw;
  if (raw.schema !== 1 || typeof enabled !== "boolean" || typeof mode !== "string" || !MODES.includes(mode) ||
      typeof voiceId !== "string" || !Object.hasOwn(VOICE_PROFILES, voiceId) ||
      typeof personality !== "string" || !PERSONALITIES.some(p => p.id === personality) ||
      typeof emotion !== "string" || !EMOTIONS.some(e => e.id === emotion) ||
      !(slotOverride === null || typeof slotOverride === "string") ||
      typeof lotteryVoiceMuted !== "boolean" || !["aimc", "video"].includes(awardPresenterMode) ||
      (Object.hasOwn(raw, "sfxMuted") && typeof raw.sfxMuted !== "boolean") ||
      (Object.hasOwn(raw, "sfxVolume") &&
        (!Number.isFinite(raw.sfxVolume) || raw.sfxVolume < 0 || raw.sfxVolume > 1))) {
    throw Error("Invalid MC settings");
  }
  const placement = show.applyAvatarControl(show.createDefaultShowState(), { action: "set-slot", slotOverride });
  if (!placement.ok || placement.showState.avatar.slotOverride !== slotOverride) throw Error("Invalid MC settings");
  const avatar = { enabled, voiceId, awardPresenterMode, lotteryVoiceMuted, slotOverride,
    mode: placement.showState.avatar.mode };
  const settings = { avatar, mode, personality, emotion };
  if (Object.hasOwn(raw, "sfxMuted")) settings.sfxMuted = raw.sfxMuted;
  if (Object.hasOwn(raw, "sfxVolume")) settings.sfxVolume = clampVolume(raw.sfxVolume);
  return settings;
}

function encode(a, d) {
  const raw = { schema: 1, enabled: a.enabled, mode: d.mode, voiceId: a.voiceId,
    personality: d.personality, emotion: d.emotion, slotOverride: a.slotOverride,
    lotteryVoiceMuted: a.lotteryVoiceMuted, awardPresenterMode: a.awardPresenterMode };
  if (Object.hasOwn(d, "sfxMuted") && d.sfxMuted !== undefined) raw.sfxMuted = d.sfxMuted;
  if (Object.hasOwn(d, "sfxVolume") && d.sfxVolume !== undefined) raw.sfxVolume = clampVolume(d.sfxVolume);
  validate(raw);
  return JSON.stringify(raw);
}

// Persist only stable operator choices. Never restore a source, playback queue,
// gesture, camera, microphone, permission, pending role or an in-flight action.
function preferences(dir, options = {}) {
  const { writeAtomic = help.writeFileAtomic, readOptional = help.readOptional, lstatSync = fs.lstatSync,
    maxWriteAttempts = 4, retryDelayMs = process.platform === "win32" ? 10 : 0 } = options;
  const file = path.join(dir, FILE);
  function checkTarget() {
    let stat;
    try {
      stat = lstatSync(file);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw Error("Invalid settings file");
  }

  function save(bytes) {
    const limit = Number.isSafeInteger(maxWriteAttempts) && maxWriteAttempts > 0 ? maxWriteAttempts : 4;
    for (let attempt = 1; ; attempt++) {
      checkTarget();
      try {
        return writeAtomic(file, bytes);
      } catch (error) {
        if (attempt >= limit || !TRANSIENT.has(error.code)) throw error;
        if (retryDelayMs > 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(100, retryDelayMs * attempt));
        }
      }
    }
  }

  let initial, warning = "", invalid = false, migrated = false;
  try {
    checkTarget();
    const bytes = readOptional(file);
    if (bytes !== null) ({ settings: initial, migrated } = decodeSettings(bytes));
  } catch {
    invalid = true;
    initial = {avatar:{enabled:false}};
    warning = "主持設定未能核對，已保持靜音。請檢查檔案，確認後按恢復重建設定";
  }

  let previous;
  function remember(a, d) {
    try {
      const bytes = encode(a, d);
      if (previous === undefined) { previous = bytes; return; }
      if (invalid && !a.enabled) return;
      if (bytes === previous && !(migrated && a.enabled)) return;
      save(bytes);
      migrated = false;
      warning = "";
      invalid = false;
      previous = bytes;
    } catch {
      warning = "未能保存主持設定。重啟服務前請核對急停及演出模式";
    }
  }
  return {initial, remember, warning:()=>warning};
}

module.exports = { preferences, FILE, decode, clampVolume };
