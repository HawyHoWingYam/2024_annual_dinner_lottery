"use strict";

const MAX_KEY_LENGTH = 128;
const MAX_SCRIPT_LENGTH = 512;
const MAX_RAW_LENGTH = 65536;

function isRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) &&
    !Object.getOwnPropertyNames(value).some(name =>
      name === "__proto__" || name === "constructor" || name === "prototype");
}

function boundedString(value, limit) {
  return typeof value === "string" && value.length > 0 && value.length <= limit;
}

const unsafeSuffix = /[\s\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800/\\]|\.\./u;

// Closed public vocabulary shared by the pilot and optional full-show renderer.
// Text is never interpolated from CSV, job manifests or admin input.
const phrases = {
  countdown: [
    ["大家準備好未？", "+4%", "+3Hz", 0, 380],
    ["三、二、一，", "-7%", "+5Hz", 1, 250],
    ["開獎！", "+7%", "+9Hz", 2, 0]
  ],
  congrats: [
    ["恭喜晒！", "-1%", "+6Hz", 1.4, 260],
    ["掌聲鼓勵一下各位得獎同事！", "+7%", "+2Hz", 0, 0]
  ],
  bonus_hype: [
    ["嘩！", "-8%", "+9Hz", 1, 160],
    ["多謝特別加碼！", "+5%", "+4Hz", 0, 260],
    ["全場掌聲同歡呼聲喺邊度呀？", "+8%", "+7Hz", 1.4, 0]
  ]
};


const soundboardPhrases = {
  ...phrases,
  welcome: [
    ["哈囉！各位同事、嘉賓朋友，晚上好！", "+5%", "+4Hz", 0, 220],
    ["皆様、こんばんは！", "+1%", "+2Hz", 0, 260, "ja"],
    ["祝大家今晚食得開心、滿載而歸！", "+5%", "+5Hz", 1, 0]
  ],
  claim_remind: [
    ["請得獎嘅同事上台領獎，", "+1%", "+2Hz", 0, 200],
    ["同我哋一齊影張靚相留念啦！", "+5%", "+6Hz", 1, 0]
  ],
  void_redraw: [
    ["哎呀，得獎同事暫時唔喺現場？", "+1%", "+3Hz", 0, 260],
    ["機會留俾下一位好運同事，準備補抽！", "+6%", "+4Hz", 1, 0]
  ],
};

const publicPhrases = {
  ...soundboardPhrases,
  "lottery-open": [
    ["開獎喇！", "+6%", "+6Hz", 1, 230],
    ["邊位咁好彩呢？", "+2%", "+4Hz", 0, 0]
  ],
  "lottery-redraw": [
    ["補抽喇！", "+5%", "+3Hz", 0, 200],
    ["今次會係邊位呢？", "-1%", "+5Hz", 0, 0]
  ],
  "lottery-single": [
    ["恭喜晒！", "-1%", "+6Hz", 1.4, 260],
    ["份禮物係你㗎喇！", "+6%", "+4Hz", 0, 0]
  ],
  "lottery-multi": [
    ["恭喜晒各位！", "+1%", "+6Hz", 1, 260],
    ["大家畀啲掌聲佢哋啦！", "+7%", "+4Hz", 0, 0]
  ],
  "award-cover": [
    ["到頒獎環節喇！", "+2%", "+2Hz", 0, 280],
    ["一齊為得獎嘅同事，送上最熱烈嘅掌聲！", "+3%", "+3Hz", 1, 0]
  ]
};

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}
deepFreeze(phrases);
deepFreeze(soundboardPhrases);
deepFreeze(publicPhrases);

const CUES = deepFreeze([
  ["lottery-open", "lottery_open_", "lottery-open", "opening", "auto_open"],
  ["lottery-redraw", "lottery_redraw_", "lottery-redraw", "opening", "auto_redraw"],
  ["lottery-congrats", "lottery_congrats_single_", "lottery-single", "congrats", "auto_single"],
  ["lottery-congrats", "lottery_congrats_multi_", "lottery-multi", "congrats", "auto_multi"],
  ["award-cover", "award_cover_", "award-cover", "cover", "auto_cover"]
]);

function hasSuffix(key, prefix) {
  if (!boundedString(key, MAX_KEY_LENGTH) || key.length <= prefix.length || !key.startsWith(prefix)) return false;
  const suffix = key.slice(prefix.length);
  if (unsafeSuffix.test(suffix)) return false;
  const normalized = suffix.normalize("NFKC");
  return normalized.length > 0 && !unsafeSuffix.test(normalized);
}

function resolvePublicCode(item) {
  if (!isRecord(item) || !Object.hasOwn(item, "category") || !Object.hasOwn(item, "key")) return null;
  const { category, key } = item;
  if (!boundedString(category, 64) || !boundedString(key, MAX_KEY_LENGTH)) return null;
  if (category === "soundboard" && hasSuffix(key, "soundboard_")) {
    const code = key.slice("soundboard_".length);
    return Object.hasOwn(soundboardPhrases, code) ? code : null;
  }
  return CUES.find(([type, prefix]) => type === category && hasSuffix(key, prefix))?.[2] ?? null;
}

function partsFor(item) {
  if (isRecord(item) && Object.hasOwn(item, "category") && item.category === "award-winner") return null;
  const code = resolvePublicCode(item);
  if (!code) throw new Error("沒有對應的公開預設句。");
  return publicPhrases[code];
}

// A rhythm identifier can only leave the server for a complete fixed line.
function automaticPhrase(item, spokenText) {
  if (!isRecord(item) || !boundedString(spokenText, MAX_SCRIPT_LENGTH) || item.silent ||
      !Object.hasOwn(item, "kind") || !Object.hasOwn(item, "clipKey")) return;
  const { kind: purpose, clipKey: key } = item;
  if (!boundedString(purpose, 64) || !boundedString(key, MAX_KEY_LENGTH)) return;
  for (const [category, prefix, , kind, code] of CUES) {
    if (purpose === kind && (!Object.hasOwn(item, "category") || item.category === category) &&
        hasSuffix(key, prefix) && spokenText === publicText({category, key})) return code;
  }
}

function publicText(item) {
  return renderParts(partsFor(item));
}

function renderParts(parts) {
  return parts && parts.map(([text,,,,,lang]) => lang === "ja" ? "[JA]" + text + "[/JA]" : text).join("");
}

const PERSONALITY_TUNING = deepFreeze({
  lively: [0,0,1], playful: [2,2,0.92], warm: [-4,-1,1.1],
  calm: [-6,-2,1.15], formal: [-2,0,1.06]
});
const EMOTION_TUNING = deepFreeze({
  neutral: [0,0,1], happy: [2,2,1], excited: [5,4,0.94], surprised: [1,5,1.15],
  tense: [-3,-1,1.25], touched: [-4,-2,1.18], playful: [3,3,1.05]
});

function score(row) {
  if (!isRecord(row) || !Object.hasOwn(row, "personality") || !Object.hasOwn(row, "emotion")) {
    throw new Error("未知性格或情緒，請重新選擇。");
  }
  const { personality, emotion, spokenText } = row;
  if (!boundedString(personality, 64) || !Object.hasOwn(PERSONALITY_TUNING, personality) ||
      !boundedString(emotion, 64) || !Object.hasOwn(EMOTION_TUNING, emotion)) {
    throw new Error("未知性格或情緒，請重新選擇。");
  }
  const parts = partsFor(row);
  if (!parts || !Object.hasOwn(row, "spokenText") || !boundedString(spokenText, MAX_SCRIPT_LENGTH) ||
      renderParts(parts) !== spokenText) throw new Error("只可合成指定公開句。");
  const [pace, pitch, gap] = PERSONALITY_TUNING[personality];
  const [rateDelta, pitchDelta, stretch] = EMOTION_TUNING[emotion];
  function format(n, unit) {
    n = Math.max(-14, Math.min(14, n));
    return (n >= 0 ? "+" : "") + n + unit;
  }
  return parts.map(([text, rate, hz, gainDb, pauseMs, lang = "yue"]) => ({
    text, rate: format(parseInt(rate,10) + pace + rateDelta, "%"),
    pitch: format(parseInt(hz,10) + pitch + pitchDelta, "Hz"),
    gainDb, pauseMs: Math.round(pauseMs * gap * stretch), lang
  }));
}

// Explicit, reviewed public choreography metadata for colloquial cues so prize-aware
// Cantonese takes retain stage motion when automaticPhrase() does not match legacy Edge text.
// Contains only reviewed public presets and props, never prize names or participant data.
const COLLOQUIAL_CHOREOGRAPHY = deepFreeze({
  welcome: {
    scene: "colloquial_welcome", motionPreset: "greet_wave", fallbackPreset: "greet_wave",
    expression: "happy", props: []
  },
  countdown: {
    scene: "colloquial_countdown", motionPreset: "roof_open_hype", fallbackPreset: "anticipation",
    expression: "starry", props: ["prop_matsuri_fan"]
  },
  congrats: {
    scene: "colloquial_congrats", motionPreset: "greet_wave", fallbackPreset: "congrats_bow",
    expression: "happy", props: []
  },
  claim_remind: {
    scene: "colloquial_claim_remind", motionPreset: "greet_wave", fallbackPreset: "photo",
    expression: "wink", props: []
  },
  void_redraw: {
    scene: "colloquial_void_redraw", motionPreset: "void_shrug", fallbackPreset: "listening",
    expression: "pout", props: ["prop_void_sweat"]
  },
  bonus_hype: {
    scene: "colloquial_bonus_hype", motionPreset: "roof_open_hype", fallbackPreset: "greet_wave",
    expression: "starry", props: ["prop_matsuri_fan"]
  },
  "lottery-open": {
    scene: "colloquial_open", motionPreset: "roof_open_hype", fallbackPreset: "greet_wave",
    expression: "starry", props: ["prop_matsuri_fan"]
  },
  "lottery-redraw": {
    scene: "colloquial_redraw", motionPreset: "roof_open_hype", fallbackPreset: "greet_wave",
    expression: "starry", props: ["prop_matsuri_fan"]
  },
  "lottery-single": {
    scene: "colloquial_single", motionPreset: "congrats_bow", fallbackPreset: "greet_wave",
    expression: "happy", props: ["prop_golden_onigiri"]
  },
  "lottery-multi": {
    scene: "colloquial_multi", motionPreset: "congrats_bow", fallbackPreset: "greet_wave",
    expression: "happy", props: []
  },
  "award-cover": {
    scene: "colloquial_cover", motionPreset: "greet_wave", fallbackPreset: "introduce",
    expression: "happy", props: ["prop_matsuri_fan"]
  }
});

function colloquialChoreography(item = {}) {
  const code = resolvePublicCode(item);
  if (!code) return null;
  const spec = COLLOQUIAL_CHOREOGRAPHY[code];
  return {
    scene: spec.scene,
    motionPreset: spec.motionPreset,
    fallbackPreset: spec.fallbackPreset,
    expression: spec.expression,
    props: [...spec.props]
  };
}

function cleanSpaces(text) {
  return text.replace(/\s+/gu, " ").replace(/ ([，。！？、：；）])/g, "$1");
}

function normalizePass(raw, limit) {
  // Fold runs between punctuation marks so combining kana stay together.
  const text = raw.replace(/[\r\n\t]/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]+/gu, "")
    .replace(/[^！，？：；（）～、。「」『』【】]+/gu, run => run.normalize("NFKC"));
  const tokens = text.split(/(\[\/?(?:JA|EN|YUE)\])/i);
  let depth = 0;
  let plain = "";
  let result = "";
  let remaining = limit;
  // Odd tokens are tags. Keep only adjacent, matching tag pairs at depth zero.
  for (let i = 0; i < tokens.length; i += 2) {
    plain += tokens[i];
    const open = tokens[i + 1]?.toUpperCase();
    if (!open) break;
    if (open.startsWith("[/")) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    const close = "[/" + open.slice(1);
    if (depth || tokens[i + 3]?.toUpperCase() !== close) {
      depth++;
      continue;
    }
    const body = cleanSpaces(tokens[i + 2]).trim();
    i += 2;
    if (!body) continue;
    const prefix = Array.from(cleanSpaces(result ? plain : plain.trimStart()));
    result += prefix.slice(0, remaining).join("");
    remaining -= prefix.length;
    plain = "";
    const budget = remaining - open.length - close.length;
    if (budget < 1) return result.trimEnd();
    const points = Array.from(body);
    result += open + points.slice(0, budget).join("").trimEnd() + close;
    if (points.length >= budget) return result;
    remaining = budget - points.length;
  }
  const tail = cleanSpaces(result ? plain : plain.trimStart());
  return result + Array.from(tail).slice(0, remaining).join("").trimEnd();
}

function normalizeEdgeScript(rawText, options = {}) {
  if (typeof rawText !== "string" || !rawText) return "";
  const requested = options?.maxLength;
  const limit = Number.isInteger(requested) && requested > 0
    ? Math.min(requested, MAX_SCRIPT_LENGTH) : MAX_SCRIPT_LENGTH;
  // A full prefix of simple starters cannot contain markup or whitespace.
  // Require one extra starter so a later combining mark cannot affect the cut.
  if (rawText.length > limit) {
    const prefix = rawText.slice(0, 2 * (limit + 1));
    if (/^[a-zA-Z0-9一-鿿ぁ-ゖァ-ヶ\u{1F300}-\u{1FAFF}]+$/u.test(prefix)) {
      const points = Array.from(prefix);
      if (points.length > limit) return points.slice(0, limit).join("");
    }
  }
  // Scan the full bounded input for closing tags before applying the output budget.
  let text = rawText.slice(0, MAX_RAW_LENGTH).replace(/^[\s\u200B-\u200F\u2060]+/, "");
  // Removing markup can join combining marks or expose another tag. After the
  // first pass only the bounded output is revisited, until those joins settle.
  for (let pass = 0; pass < 8; pass++) {
    const next = normalizePass(text, limit);
    if (next === text) return next;
    text = next;
  }
  return text;
}

module.exports = {
  phrases, publicText, score, automaticPhrase, COLLOQUIAL_CHOREOGRAPHY, colloquialChoreography,
  MAX_KEY_LENGTH, MAX_SCRIPT_LENGTH, normalizeEdgeScript
};
