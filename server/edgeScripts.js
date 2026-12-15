"use strict";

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


const publicPhrases = {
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

function partsFor({category, key}) {
  if (category === "award-winner") return null;
  let code = category;
  if (category === "soundboard") code = key.slice("soundboard_".length);
  if (category === "lottery-congrats") {
    code = key.startsWith("lottery_congrats_single_") ? "lottery-single" : "lottery-multi";
  }
  if (!Object.hasOwn(publicPhrases, code)) throw new Error("沒有對應的公開預設句。");
  return publicPhrases[code];
}

// A rhythm identifier can only leave the server for a complete fixed line.
// Never expose the prize key, uploaded text or a participant in this hint.
function automaticPhrase(item, spokenText) {
  if (!spokenText || item.silent || typeof item.clipKey !== "string") return;
  const {kind,clipKey:key} = item;
  let code, category;
  if (kind === "opening" && key.startsWith("lottery_open_")) {
    code = "auto_open"; category = "lottery-open";
  } else if (kind === "opening" && key.startsWith("lottery_redraw_")) {
    code = "auto_redraw"; category = "lottery-redraw";
  } else if (kind === "congrats" && /^lottery_congrats_(single|multi)_/.test(key)) {
    code = key.startsWith("lottery_congrats_single_") ? "auto_single" : "auto_multi";
    category = "lottery-congrats";
  } else if (kind === "cover" && key.startsWith("award_cover_")) {
    code = "auto_cover"; category = "award-cover";
  }
  if (code && spokenText === publicText({category,key})) return code;
}

function publicText(item) {
  const parts = partsFor(item);
  return parts && parts.map(([text,,,,,lang]) => lang === "ja" ? "[JA]" + text + "[/JA]" : text).join("");
}

function score(row) {
  const parts = partsFor(row);
  if (!parts || publicText(row) !== row.spokenText) throw new Error("只可合成指定公開句。");
  const [pace, pitch, gap] = {
    lively: [0,0,1], playful: [2,2,0.92], warm: [-4,-1,1.1],
    calm: [-6,-2,1.15], formal: [-2,0,1.06]
  }[row.personality];
  const [rateDelta, pitchDelta, stretch] = {
    neutral: [0,0,1], happy: [2,2,1], excited: [5,4,0.94], surprised: [1,5,1.15],
    tense: [-3,-1,1.25], touched: [-4,-2,1.18], playful: [3,3,1.05]
  }[row.emotion];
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
const COLLOQUIAL_CHOREOGRAPHY = Object.freeze({
  welcome: Object.freeze({
    scene: "colloquial_welcome", motionPreset: "greet_wave", fallbackPreset: "greet_wave",
    expression: "happy", props: Object.freeze([])
  }),
  countdown: Object.freeze({
    scene: "colloquial_countdown", motionPreset: "roof_open_hype", fallbackPreset: "anticipation",
    expression: "starry", props: Object.freeze(["prop_matsuri_fan"])
  }),
  congrats: Object.freeze({
    scene: "colloquial_congrats", motionPreset: "greet_wave", fallbackPreset: "congrats_bow",
    expression: "happy", props: Object.freeze([])
  }),
  claim_remind: Object.freeze({
    scene: "colloquial_claim_remind", motionPreset: "greet_wave", fallbackPreset: "photo",
    expression: "wink", props: Object.freeze([])
  }),
  void_redraw: Object.freeze({
    scene: "colloquial_void_redraw", motionPreset: "void_shrug", fallbackPreset: "listening",
    expression: "pout", props: Object.freeze(["prop_void_sweat"])
  }),
  bonus_hype: Object.freeze({
    scene: "colloquial_bonus_hype", motionPreset: "roof_open_hype", fallbackPreset: "greet_wave",
    expression: "starry", props: Object.freeze(["prop_matsuri_fan"])
  }),
  "lottery-open": Object.freeze({
    scene: "colloquial_open", motionPreset: "roof_open_hype", fallbackPreset: "greet_wave",
    expression: "starry", props: Object.freeze(["prop_matsuri_fan"])
  }),
  "lottery-redraw": Object.freeze({
    scene: "colloquial_redraw", motionPreset: "roof_open_hype", fallbackPreset: "greet_wave",
    expression: "starry", props: Object.freeze(["prop_matsuri_fan"])
  }),
  "lottery-single": Object.freeze({
    scene: "colloquial_single", motionPreset: "congrats_bow", fallbackPreset: "greet_wave",
    expression: "happy", props: Object.freeze(["prop_golden_onigiri"])
  }),
  "lottery-multi": Object.freeze({
    scene: "colloquial_multi", motionPreset: "congrats_bow", fallbackPreset: "greet_wave",
    expression: "happy", props: Object.freeze([])
  }),
  "award-cover": Object.freeze({
    scene: "colloquial_cover", motionPreset: "greet_wave", fallbackPreset: "introduce",
    expression: "happy", props: Object.freeze(["prop_matsuri_fan"])
  })
});

function colloquialChoreography({category, key} = {}) {
  if (!category || category === "award-winner") return null;
  let code = category;
  if (category === "soundboard") code = String(key || "").slice("soundboard_".length);
  if (category === "lottery-congrats") {
    code = String(key || "").startsWith("lottery_congrats_single_") ? "lottery-single" : "lottery-multi";
  }
  if (!Object.hasOwn(COLLOQUIAL_CHOREOGRAPHY, code)) return null;
  const spec = COLLOQUIAL_CHOREOGRAPHY[code];
  return {
    scene: spec.scene,
    motionPreset: spec.motionPreset,
    fallbackPreset: spec.fallbackPreset,
    expression: spec.expression,
    props: [...spec.props]
  };
}

module.exports = {phrases, publicText, score, automaticPhrase, COLLOQUIAL_CHOREOGRAPHY, colloquialChoreography};
