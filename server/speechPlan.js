const crypto = require("node:crypto");
const { publicText, colloquialChoreography } = require("./edgeScripts");

// ADR-0001: forbid tier/rank words in stage speech (preserving proper nouns like "Grand Hyatt" or "Small World").
const PUBLIC_NAMES = /(?<![a-z0-9])(?:Grand[ \t]+(?:Hyatt|Seiko|Cinema|Plaza|Lisboa)|Small[ \t]+World|Large[ \t]+Bag|Medium[ \t]+Roast)(?![a-z0-9])/i;
const CHINESE_RANK = /(?:特[\s_-]*[別别][\s_-]*大|特[\s_-]*大|特[\s_-]*等|頭|头|(?:[一二三四五六七八九十Ａ-Ｅａ-ｅA-E１-９1-9]|I{1,3}|IV|V)[\s_-]*等|大|小)[\s_-]*[獎奖]|特[\s_-]*等|(?<!等)[一二三][\s_-]*等/i;
const RANK_WORD = /(?<![a-z0-9])(?:grand|first|second|third|fourth|fifth|small|medium|large)/;
const ENGLISH_RANK = new RegExp(RANK_WORD.source + "(?:[ \\t_-]*prize)?(?![a-z0-9])");
// Exempt only the known phrase at the current position, never arbitrary English suffixes.
const RANKING_WORD_PATTERN = new RegExp(CHINESE_RANK.source + "|(?!" + PUBLIC_NAMES.source + ")" + ENGLISH_RANK.source, "i");
const ALL_RANKS = new RegExp(CHINESE_RANK.source + "|" + ENGLISH_RANK.source, "gi");
// Escape the marker itself too, so arbitrary input cannot forge a protected span.
const PROTECTED_TEXT = new RegExp(PUBLIC_NAMES.source + "|\uE000", "gi");

const VOICE_PROFILES = Object.freeze({
  female_lively: Object.freeze({
    id: "female_lively",
    label: "女聲 MC：曉佳（元氣親切 · 粵/英/日）",
    gender: "female",
    cantoneseVoice: "zh-HK-HiuGaaiNeural",
    cantoneseLang: "zh-HK",
    japaneseVoice: "ja-JP-NanamiNeural",
    japaneseLang: "ja-JP",
    rate: "+4%",
    pitch: "default"
  }),
  female_warm: Object.freeze({
    id: "female_warm",
    label: "女聲 MC：曉曼（大方穩重 · 粵/英/日）",
    gender: "female",
    cantoneseVoice: "zh-HK-HiuMaanNeural",
    cantoneseLang: "zh-HK",
    japaneseVoice: "ja-JP-NanamiNeural",
    japaneseLang: "ja-JP",
    rate: "+2%",
    pitch: "default"
  }),
  male_host: Object.freeze({
    id: "male_host",
    label: "男聲 MC：雲龍（精神司儀 · 粵/英/日）",
    gender: "male",
    cantoneseVoice: "zh-HK-WanLungNeural",
    cantoneseLang: "zh-HK",
    japaneseVoice: "ja-JP-KeitaNeural",
    japaneseLang: "ja-JP",
    rate: "+4%",
    pitch: "default"
  })
});

const DEFAULT_VOICE_ID = "female_lively";

const PERSONALITIES = Object.freeze([
  { id: "lively", label: "元氣", direction: "精神爽朗，有彈性，帶動全場" },
  { id: "playful", label: "鬼馬", direction: "帶笑意，輕巧幽默，尾音俏皮" },
  { id: "warm", label: "親切", direction: "溫暖親切，似同朋友傾偈" },
  { id: "calm", label: "沉穩", direction: "沉着放鬆，語速從容" },
  { id: "formal", label: "大方", direction: "正式得體，分句俐落，咬字清楚" }
]);
const EMOTIONS = Object.freeze([
  { id: "neutral", label: "自然", direction: "自然有起伏" },
  { id: "happy", label: "開心", direction: "帶住笑意，語氣輕快" },
  { id: "excited", label: "興奮", direction: "熱烈興奮，重音逐步加強，避免叫喊" },
  { id: "surprised", label: "驚喜", direction: "先驚喜再笑住講，重點突出" },
  { id: "tense", label: "緊張", direction: "屏息期待，揭曉前收慢" },
  { id: "touched", label: "感動", direction: "感動又真誠，柔和收尾" },
  { id: "playful", label: "俏皮", direction: "說話輕盈，尾音微揚" }
]);
const DEFAULT_PERSONALITY = PERSONALITIES[0].id;
const DEFAULT_EMOTION = EMOTIONS[0].id;

function digest(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function selectRole({voiceId = DEFAULT_VOICE_ID, personality = DEFAULT_PERSONALITY, emotion = DEFAULT_EMOTION} = {}) {
  if (!Object.hasOwn(VOICE_PROFILES, voiceId) || typeof voiceId !== "string" ||
      !PERSONALITIES.some(p => p.id === personality) || !EMOTIONS.some(e => e.id === emotion)) {
    throw new Error("未知聲線、性格或情緒，請重新選擇。");
  }
  return { voiceId, personality, emotion };
}

const SOUNDBOARD_PRESETS = Object.freeze([
  Object.freeze({
    id: "welcome",
    label: "開場歡迎（粵/日）",
    expression: "happy",
    text: "哈囉各位百農社同華御結嘅同事、嘉賓朋友，晚上好！[JA]皆様、こんばんは！[/JA]祝大家今晚食得開心、滿載而歸！"
  }),
  Object.freeze({
    id: "countdown",
    label: "三二一開獎",
    expression: "starry",
    text: "大家準備好未？三、二、一，開獎！"
  }),
  Object.freeze({
    id: "congrats",
    label: "恭喜得獎",
    expression: "happy",
    text: "恭喜晒！掌聲鼓勵一下各位得獎同事！"
  }),
  Object.freeze({
    id: "claim_remind",
    label: "催促上台合照",
    expression: "wink",
    text: "請得獎嘅同事上台領獎，同我哋一齊影張靚相留念啦！"
  }),
  Object.freeze({
    id: "void_redraw",
    label: "不在場補抽",
    expression: "pout",
    text: "哎呀，得獎同事暫時唔喺現場？機會留俾下一位好運同事，準備補抽！"
  }),
  Object.freeze({
    id: "bonus_hype",
    label: "感謝加碼歡呼",
    expression: "starry",
    text: "嘩！多謝特別加碼！全場掌聲同歡呼聲喺邊度呀？"
  })
]);

function safeText(raw) {
  return typeof raw === "string" ? raw : "";
}

function normalizeVoiceId(voiceId) {
  const key = safeText(voiceId).trim();
  return Object.hasOwn(VOICE_PROFILES, key) ? key : DEFAULT_VOICE_ID;
}

function listVoiceProfiles() {
  return Object.values(VOICE_PROFILES);
}

function normalizeForSanitizer(raw) {
  return safeText(raw)
    .replace(/[\r\n\t]/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]+/gu, "")
    .replace(/[^！，？：；（）～]+/gu, segment => segment.normalize("NFKC"))
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ");
}

const FIELD = /(?:ticket[\s_-]*(?:no|id|number)|participant[\s_-]*id|winner[\s_-]*quota|allowed[\s_-]*tiers?|pool[\s_-]*id)/;
const INTERNAL = new RegExp("(?<![a-z0-9])(?:" + FIELD.source + "|FT|PT|tiers?|pools?|quotas?)(?![a-z0-9])", "i");
const ROLE = /(?<![a-z0-9])Guest(?![a-z0-9])/i;
function withSeparators(rule) {
  return new RegExp("(?<![_-])[_-]*(?:" + rule.source + ")[_-]*", "gi");
}
const BARE_FIELDS = withSeparators(INTERNAL);
const GUEST_TOKEN = withSeparators(ROLE);
const CJK_ONLY = new RegExp(CHINESE_RANK.source, "gi");
const METADATA = [
  /(?:(?<![a-z0-9])ticket|票券|券[號号]|票[號号]|抽[獎奖]券)[\s_-]*[:：=]?#+\s*[\w./-]+/gi,
  new RegExp("(?:(?<![a-z0-9])" + FIELD.source + "(?![a-z0-9])|票[號号]|抽[獎奖]券(?:編號|编号|號碼|号码|號|号))\\s*(?:[:：=#_-]\\s*)*[a-z0-9][\\w./-]*", "gi"),
  new RegExp("(?<![a-z0-9])(?:group|role|tier|pool)\\s*[:：=#]+\\s*(?:" + CHINESE_RANK.source + "|\uE000\\d+\uE000|[a-z0-9_|./-]+)", "gi"),
  /(?<![a-z0-9])(?:quota|ticket|pool|tier)\s*(?:[:：=#_-]\s*)*\d[a-z0-9./-]*/gi
];
const NAME_WORD = "(?:" + ENGLISH_RANK.source + "|" + ROLE.source + ")";
const NAME_LABEL = new RegExp([
  RANK_WORD.source + "[\\s_-]*(?:prize|tier|pool|award|draw|rank|winners?)(?![a-z0-9])",
  "\\[(JA|EN|YUE)\\]\\s*" + NAME_WORD + "\\s*\\[\\/\\1\\]",
  "(?<=[_-]|[/|]\\s*)" + NAME_WORD, NAME_WORD + "(?=[_-]|\\s*[/|])"
].join("|"), "gi");
const ANNOTATION_WORD = new RegExp(NAME_WORD, "gi");
const SINGLE_LABEL = new RegExp("^" + NAME_WORD + "$", "i");
const RESIDUAL_METADATA = new RegExp(METADATA.map(rule => rule.source).join("|"), "i");

function cleanWinnerAnnotations(text) {
  // Closing language tags contain a meaningful slash. Public names are still masked here.
  return text.replace(/([（(【\[])([^（()）【】[\]]*)([）)】\]])/g, (span, open, body, close) => {
    if (/^\[\/(?:JA|EN|YUE)\]$/i.test(span)) return span;
    const labels = body.replace(ANNOTATION_WORD, " ")
      .replace(/^[\s,，、/|_-]+|[\s,，、/|_-]+$/g, "")
      .replace(/([,，、/|_-])(?:\s*[,，、/|_-])+/g, "$1");
    return open + labels + close;
  });
}

function cleanSeams(text) {
  return text.replace(/[(\[（【][\s,，、/|_-]*[)\]）】]/g, " ")
    .replace(/\[(JA|EN|YUE)\][\s,，、|_-]*\[\/\1\]/gi, " ")
    .replace(/(?<![_-])[_-]+(?=精選禮品)|(?<=精選禮品)[_-]+/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([，。！？、：；）,!?])/g, "$1")
    .replace(/^[\s|/、,，_-]+|[\s|/、,，_-]+$/g, "");
}

function sanitizeSpeech(raw, mode) {
  const personal = mode === "name";
  const replacement = mode === "stage" ? "精選禮品" : " ";
  const protectedText = [];
  // Mask once. A later pass must never grant protection to a newly joined phrase.
  let text = normalizeForSanitizer(raw).replace(PROTECTED_TEXT,
    span => "\uE000" + (protectedText.push(span) - 1) + "\uE000");
  for (let pass = 0; pass < 4; pass++) {
    const previous = text;
    for (const rule of METADATA) text = text.replace(rule, " ");
    if (personal) text = text.replace(NAME_LABEL, " ").replace(/(?<![_/|-])[_/|-]+ +[_/|-]+/g, " ");
    text = text.replace(BARE_FIELDS, " ");
    if (!personal) text = text.replace(GUEST_TOKEN, " ");
    text = text.replace(personal ? CJK_ONLY : ALL_RANKS, replacement);
    if (personal) text = cleanWinnerAnnotations(text);
    text = text.replace(/[ \t]{2,}/g, " ");
    text = cleanSeams(text.replace(/(?<!_)_+ +| +_+|(?<![\s-])-+ +| +-+(?![\s-])/g, " "));
    if (previous === text) break;
  }
  if (personal && (SINGLE_LABEL.test(text) || PUBLIC_NAMES.test(text) || text.search(NAME_LABEL) !== -1)) return "";
  const cleaned = text.replace(/\uE000(\d+)\uE000/g, (_, index) => protectedText[index]);
  const check = normalizeForSanitizer(cleaned).replace(PROTECTED_TEXT, " ");
  if (RESIDUAL_METADATA.test(check) || INTERNAL.test(check) || (personal
    ? CHINESE_RANK.test(check)
    : ROLE.test(check) || RANKING_WORD_PATTERN.test(cleaned) || RANKING_WORD_PATTERN.test(check))) {
    return replacement.trim();
  }
  return cleaned;
}

function sanitizeNonTieredText(rawText) {
  return sanitizeSpeech(rawText, "stage");
}

function sanitizeWinnerName(raw) {
  return sanitizeSpeech(raw, "name");
}

function sanitizePronunciation(raw) {
  return sanitizeSpeech(raw, "pronunciation");
}

function publicCaption(text) {
  return safeText(text).replace(/\[\/?(?:ja|en|yue)\]/gi, "");
}

function sanitizeDepartment(raw) {
  return cleanSeams(sanitizeNonTieredText(raw).replace(/精選禮品/g, " "));
}

function hasKana(str) {
  return /[\u3040-\u309F\u30A0-\u30FF]/.test(str);
}

/**
 * Splits a script into ordered segments of { lang: "yue" | "ja" | "en", text }.
 * Supports explicit [JA]...[/JA] tags AND automatic detection of Hiragana/Katakana clauses.
 */
function splitMultilingualSegments(rawText) {
  const input = safeText(rawText).trim();
  if (!input) return [];

  const explicitBlocks = [];
  const tagRegex = /\[(JA|EN|YUE)\]([\s\S]*?)\[\/\1\]/gi;
  let lastIdx = 0;
  let match;
  while ((match = tagRegex.exec(input)) !== null) {
    if (match.index > lastIdx) {
      explicitBlocks.push({ explicit: false, text: input.slice(lastIdx, match.index) });
    }
    if (match[2].trim()) {
      explicitBlocks.push({ explicit: true, lang: match[1].toLowerCase(), text: match[2].trim() });
    }
    lastIdx = tagRegex.lastIndex;
  }
  if (lastIdx < input.length) {
    explicitBlocks.push({ explicit: false, text: input.slice(lastIdx) });
  }

  const rawSegments = [];
  for (const block of explicitBlocks) {
    if (block.explicit) {
      rawSegments.push({ lang: block.lang, text: block.text });
      continue;
    }
    if (!hasKana(block.text)) {
      if (block.text.trim()) {
        rawSegments.push({ lang: "yue", text: block.text.trim() });
      }
      continue;
    }
    // Split on sentence/clause boundaries when auto-detecting Kana spans
    const clauses = block.text.split(/([。！？!?；;\n]+)/);
    let buf = "";
    for (let i = 0; i < clauses.length; i++) {
      const part = clauses[i];
      if (!part) continue;
      if (/^[。！？!?；;\n]+$/.test(part)) {
        buf += part;
        if (buf.trim()) {
          rawSegments.push({ lang: hasKana(buf) ? "ja" : "yue", text: buf.trim() });
        }
        buf = "";
      } else {
        buf += part;
      }
    }
    if (buf.trim()) {
      rawSegments.push({ lang: hasKana(buf) ? "ja" : "yue", text: buf.trim() });
    }
  }

  // Merge adjacent segments sharing the same language
  const merged = [];
  for (const seg of rawSegments) {
    if (!seg.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.lang === seg.lang) {
      prev.text = `${prev.text} ${seg.text}`.trim();
    } else {
      merged.push({ lang: seg.lang, text: seg.text });
    }
  }
  return merged;
}

function computeClipHash(voiceId, text) {
  const normalizedVoice = normalizeVoiceId(voiceId);
  const normalizedText = safeText(text).trim().replace(/\s+/g, " ");
  return crypto
    .createHash("sha1")
    .update(`${normalizedVoice}::${normalizedText}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

function buildAwardCoverKey(sectionId) {
  return `award_cover_${safeText(sectionId).trim()}`;
}

// A sequence number is a position and must never identify a recording. Explicit IDs
// distinguish two winners who happen to have exactly the same public name and team.
function buildAwardWinnerKey(sectionId, _index, winner) {
  const winnerId = safeText(winner?.winnerId);
  const identity = winnerId
    ? ["id", winnerId.trim()]
    : ["legacy", sanitizeDepartment(winner?.department), safeText(winner?.name).trim()];
  return "award_winner_" + digest(JSON.stringify([safeText(sectionId).trim(), ...identity])).slice(0, 32);
}

function buildAwardCoverScript(section) {
  const title = sanitizeNonTieredText(section?.title);
  const subtitle = sanitizeNonTieredText(section?.subtitle);
  return "接下來係頒獎環節，" + title + (subtitle ? "！" + subtitle + "，請大家掌聲鼓勵！" : "！恭喜晒各位得獎同事！");
}

function buildAwardWinnerScript(winner) {
  const name = sanitizeWinnerName(winner?.name);
  const dept = sanitizeDepartment(winner?.department);
  if (dept && name) return dept + "，" + name + "！";
  return "恭喜，" + (name || "得獎同事") + "！";
}

// Recheck imported winner scripts with department and personal-name rules separately.
function sanitizeWinnerScript(text) {
  const match = /^([^，]+)，(.+)！$/u.exec(text);
  if (!match) return sanitizeWinnerName(text);
  return buildAwardWinnerScript({department: match[1], name: match[2]});
}

function getPronunciation(winner) {
  const original = sanitizeWinnerName(winner?.name);
  const alias = sanitizePronunciation(winner?.pronunciation);
  return alias && alias !== original ? alias : "";
}

function scriptHash(text, pronunciation = "") {
  return digest(JSON.stringify([safeText(text).trim(), safeText(pronunciation)]));
}

function lotteryName(raw) {
  return sanitizeNonTieredText(raw) || "幸運禮品";
}

function buildLotteryOpenScript(prize) {
  const itemName = lotteryName(prize?.itemName);
  if (prize?.isRedraw) {
    return `補抽開始喇！睇下今次 ${itemName} 花落誰家！`;
  }
  return `屋頂打開喇！一齊睇下邊位好運同事帶走 ${itemName}！`;
}

function buildLotteryCongratsScript(prize, winnerCount = 1) {
  const itemName = lotteryName(prize?.itemName);
  if (winnerCount === 1) {
    return `結果出爐喇！恭喜晒抽中 ${itemName} 嘅好運同事！`;
  }
  return `恭喜晒以上各位抽中 ${itemName} 嘅好運同事！`;
}

function buildExpectedClipPlan({ awardsSections = [], prizes = [] } = {}) {
  const clips = [];

  for (const preset of SOUNDBOARD_PRESETS) {
    clips.push({
      key: `soundboard_${preset.id}`,
      category: "soundboard",
      text: preset.text,
      expression: preset.expression
    });
  }

  for (const section of awardsSections) {
    clips.push({
      key: buildAwardCoverKey(section.sectionId),
      category: "award-cover",
      sectionId: section.sectionId,
      text: buildAwardCoverScript(section),
      expression: "happy"
    });
    const winners = Array.isArray(section.winners) ? section.winners : [];
    winners.forEach((winner, idx) => {
      const pronunciation = getPronunciation(winner);
      clips.push({
        key: buildAwardWinnerKey(section.sectionId, idx, winner),
        category: "award-winner",
        sectionId: section.sectionId,
        winnerIndex: idx,
        pronunciation,
        spokenText: buildAwardWinnerScript({ ...winner, name: pronunciation || winner.name }),
        text: buildAwardWinnerScript(winner),
        expression: "happy"
      });
    });
  }

  for (const prize of prizes) {
    const prizeId = String(prize.prizeId || prize.prize_id || "").trim();
    const itemName = String(prize.itemName || prize.item_name || "").trim();
    if (!prizeId || !itemName) continue;
    clips.push({
      key: `lottery_open_${prizeId}`,
      category: "lottery-open",
      prizeId,
      text: buildLotteryOpenScript({ itemName, isRedraw: false }),
      expression: "starry"
    });
    clips.push({
      key: `lottery_redraw_${prizeId}`,
      category: "lottery-redraw",
      prizeId,
      text: buildLotteryOpenScript({ itemName, isRedraw: true }),
      expression: "starry"
    });
    clips.push({
      key: `lottery_congrats_single_${prizeId}`,
      category: "lottery-congrats",
      prizeId,
      text: buildLotteryCongratsScript({ itemName }, 1),
      expression: "happy"
    });
    clips.push({
      key: `lottery_congrats_multi_${prizeId}`,
      category: "lottery-congrats",
      prizeId,
      text: buildLotteryCongratsScript({ itemName }, 10),
      expression: "happy"
    });
  }

  return clips;
}


function planSignature(plan) {
  const rows = plan.map(c => JSON.stringify([c.key, scriptHash(c.text, c.pronunciation)]));
  return digest(rows.sort().join("\n"));
}

// Reviewed colloquial Hong Kong Cantonese scripts (ADR-0001 non-tiered, zero rank words).
const COLLOQUIAL_SOUNDBOARD = Object.freeze({
  soundboard_welcome: "哈囉大家好！各位百農社同華御結嘅同事、嘉賓朋友晚安！[JA]皆様、こんばんは！[/JA]祝大家今晚食得開心、拎晒好禮返屋企！",
  soundboard_countdown: "各位準備好未呀？跟住落嚟，三、二、一，開獎！",
  soundboard_congrats: "嘩，恭喜晒呀！全場畀啲熱烈掌聲鼓勵下各位得獎同事啦！",
  soundboard_claim_remind: "請得獎嘅同事快啲上台領獎，同我哋一齊影返張靚相留念啦！",
  soundboard_void_redraw: "哎呀，呢位同事暫時唔喺現場喎！機會留返畀下一位好運同事，準備補抽！",
  soundboard_bonus_hype: "嘩！多謝特別加碼呀！全場嘅掌聲同歡呼聲喺邊度呀？"
});

function buildColloquialText(item) {
  const text = safeText(item?.text);
  switch (item?.category) {
    case "soundboard":
      return Object.hasOwn(COLLOQUIAL_SOUNDBOARD, safeText(item.key)) ? COLLOQUIAL_SOUNDBOARD[item.key] : sanitizeNonTieredText(text);
    case "award-cover": {
      const m = /^接下來係頒獎環節，(.+?)！(恭喜晒各位得獎同事！|(.+?)，請大家掌聲鼓勵！)$/u.exec(text);
      if (m) {
        const title = sanitizeNonTieredText(m[1]);
        const subtitle = sanitizeNonTieredText(m[3]);
        return subtitle
          ? `跟住落嚟到頒獎環節喇，${title}！${subtitle}，大家畀啲熱烈掌聲鼓勵下佢哋啦！`
          : `跟住落嚟到頒獎環節喇，${title}！恭喜晒各位得獎同事呀！`;
      }
      return sanitizeNonTieredText(text).replace(/^接下來/u, "跟住落嚟");
    }
    case "lottery-open": {
      const m = /^屋頂打開喇！一齊睇下邊位好運同事帶走 (.*)！$/u.exec(text);
      return m
        ? `跟住落嚟開獎喇！睇下邊位咁幸運，帶走 ${lotteryName(m[1])} 返屋企！`
        : "跟住落嚟開獎喇！睇下邊位咁幸運！";
    }
    case "lottery-redraw": {
      const m = /^補抽開始喇！睇下今次 (.*) 花落誰家！$/u.exec(text);
      return m
        ? `跟住落嚟補抽喇！睇下今次邊位咁幸運，帶走 ${lotteryName(m[1])} 返屋企！`
        : "跟住落嚟補抽喇！睇下今次邊位咁幸運！";
    }
    case "lottery-congrats": {
      const single = /^結果出爐喇！恭喜晒抽中 (.*) 嘅好運同事！$/u.exec(text);
      if (single) return `恭喜晒呀！抽中 ${lotteryName(single[1])} 嘅好運同事，拎晒好禮返屋企啦！`;
      const multi = /^恭喜晒以上各位抽中 (.*) 嘅好運同事！$/u.exec(text);
      if (multi) return `恭喜晒以上各位好運同事呀！一齊帶走 ${lotteryName(multi[1])}，拎晒好禮返屋企啦！`;
      return sanitizeNonTieredText(text);
    }
    case "award-winner":
      return sanitizeWinnerScript(safeText(item?.spokenText) || text);
    default:
      return sanitizeNonTieredText(safeText(item?.spokenText) || text);
  }
}

// Short, complete utterances for the role packs. Edge stays compatible with the
// original public script. Numbers, winner names and product names are never guessed.
function performance(item, options, mode = "roles", style = "expressive") {
  const name = item?.category === "award-winner";
  const role = selectRole(options);
  const edge = mode === "edge";
  if (name || edge) {
    role.personality = DEFAULT_PERSONALITY;
    role.emotion = DEFAULT_EMOTION;
  }
  let spokenText = safeText(item?.spokenText) || safeText(item?.text);
  let direction = "自然連貫，收尾清晰";
  let motionPreset = "greet_wave";
  const revision = !edge && style === "expressive";
  const colloquial = !edge && style === "colloquial";
  switch (item?.category) {
    case "award-winner":
      direction = "清楚平穩宣讀，部門之後稍停，姓名連貫，唔好加字";
      motionPreset = "award_announce";
      break;
    case "award-cover":
      if (colloquial) spokenText = buildColloquialText(item);
      direction = "講出獎項後稍停，再真誠邀請觀眾鼓掌";
      break;
    case "lottery-open":
      if (revision) spokenText = "開獎喇！邊位咁好彩呢？";
      else if (colloquial) spokenText = buildColloquialText(item);
      direction = "先帶動氣氛，問完留位，等揭曉";
      motionPreset = "roof_open_hype";
      break;
    case "lottery-redraw":
      if (revision) spokenText = "補抽喇！今次會係邊位呢？";
      else if (colloquial) spokenText = buildColloquialText(item);
      direction = "輕快起句，再帶期待，唔好責怪缺席者";
      motionPreset = "roof_open_hype";
      break;
    case "lottery-congrats":
      if (revision) spokenText = safeText(item.text)
        .replace(/^結果出爐喇！恭喜晒抽中 (.*) 嘅好運同事！$/u, (_, prize) => `恭喜晒！${lotteryName(prize)} 係你㗎喇！`)
        .replace(/^恭喜晒以上各位抽中 (.*) 嘅好運同事！$/u, (_, prize) => `恭喜晒各位！一齊攞走 ${lotteryName(prize)}！`);
      else if (colloquial) spokenText = buildColloquialText(item);
      direction = "有笑意，重音落獎品名，真誠送上祝賀";
      motionPreset = "congrats_bow";
      break;
    case "soundboard":
      if (colloquial) spokenText = buildColloquialText(item);
      if (item.key === "soundboard_countdown") {
        direction = "先問台下，留一拍等回應，三二一逐拍加強，開獎時釋放";
        motionPreset = "roof_open_hype";
      }
      if (item.key === "soundboard_bonus_hype") {
        direction = "嘩字有驚喜，笑住多謝，強調加碼，歡呼聲拖長半拍，尾句邀請台下回應";
        motionPreset = "roof_open_hype";
      }
      if (item.key === "soundboard_congrats") direction = "真心恭喜，笑住邀請大家拍掌，尾音自然收住";
      if (item.key === "soundboard_void_redraw") motionPreset = "void_shrug";
      break;
  }
  if (!name && style === "edge-beats") spokenText = publicText(item);
  spokenText = name ? sanitizeWinnerScript(spokenText) : sanitizeNonTieredText(spokenText);
  const personality = PERSONALITIES.find(p => p.id === role.personality);
  const emotion = EMOTIONS.find(e => e.id === role.emotion);
  const gender = VOICE_PROFILES[role.voiceId].gender === "male" ? "男聲" : "女聲";
  const voice = role.voiceId === "female_warm" ? "溫潤中音" : "明亮清晰";
  const instruction = ["香港粵語", gender, voice, ...(name ? [] : [personality.direction, emotion.direction]), direction].join("，");
  const choreography = colloquial && !name ? colloquialChoreography(item) : null;
  return choreography ? { ...role, spokenText, instruction, motionPreset, choreography } : { ...role, spokenText, instruction, motionPreset };
}

module.exports = {
  VOICE_PROFILES, SOUNDBOARD_PRESETS, COLLOQUIAL_SOUNDBOARD, RANKING_WORD_PATTERN,
  DEFAULT_VOICE_ID, DEFAULT_PERSONALITY, DEFAULT_EMOTION,
  PERSONALITIES, EMOTIONS, normalizeVoiceId, selectRole, listVoiceProfiles, digest, computeClipHash,
  sanitizeWinnerName, sanitizePronunciation, sanitizePrizeItemName: lotteryName, buildColloquialText,
  sanitizeNonTieredText, sanitizeDepartment, publicCaption, splitMultilingualSegments, scriptHash, getPronunciation,
  buildAwardCoverKey, buildAwardWinnerKey, buildAwardCoverScript, buildAwardWinnerScript,
  buildLotteryOpenScript, buildLotteryCongratsScript, buildExpectedClipPlan, planSignature, performance
};
