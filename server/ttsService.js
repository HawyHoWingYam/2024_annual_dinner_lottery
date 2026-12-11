const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { EdgeTTS } = require("node-edge-tts");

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

const FORBIDDEN_TIER_PATTERNS = [
  /特等獎/g,
  /頭獎/g,
  /[一二三四五A-E]\s*等獎/gi,
  /特別大獎/g,
  /\b(?:Grand|First|Second|Third|Fourth)\s*Prize\b/gi,
  /\b(?:Grand|Large|Medium|Small)\s*(?:Prize|Tier|Pool)?\b/gi
];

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

function normalizeVoiceId(voiceId) {
  const key = String(voiceId || "").trim();
  return VOICE_PROFILES[key] ? key : DEFAULT_VOICE_ID;
}

function listVoiceProfiles() {
  return Object.values(VOICE_PROFILES);
}

function sanitizeNonTieredText(rawText) {
  let cleaned = String(rawText || "").trim();
  for (const pattern of FORBIDDEN_TIER_PATTERNS) {
    cleaned = cleaned.replace(pattern, "精選禮品");
  }
  return cleaned;
}

function hasKana(str) {
  return /[\u3040-\u309F\u30A0-\u30FF]/.test(str);
}

/**
 * Splits a script into ordered segments of { lang: "yue" | "ja", text }.
 * Supports explicit [JA]...[/JA] tags AND automatic detection of Hiragana/Katakana clauses.
 */
function splitMultilingualSegments(rawText) {
  const input = String(rawText || "").trim();
  if (!input) return [];

  const explicitBlocks = [];
  const tagRegex = /\[JA\]([\s\S]*?)\[\/JA\]/gi;
  let lastIdx = 0;
  let match;
  while ((match = tagRegex.exec(input)) !== null) {
    if (match.index > lastIdx) {
      explicitBlocks.push({ explicit: false, text: input.slice(lastIdx, match.index) });
    }
    if (match[1].trim()) {
      explicitBlocks.push({ explicit: true, lang: "ja", text: match[1].trim() });
    }
    lastIdx = tagRegex.lastIndex;
  }
  if (lastIdx < input.length) {
    explicitBlocks.push({ explicit: false, text: input.slice(lastIdx) });
  }

  const rawSegments = [];
  for (const block of explicitBlocks) {
    if (block.explicit) {
      rawSegments.push({ lang: "ja", text: block.text });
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

function stripId3v2Header(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 10) return buffer;
  if (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) {
    const size =
      ((buffer[6] & 0x7f) << 21) |
      ((buffer[7] & 0x7f) << 14) |
      ((buffer[8] & 0x7f) << 7) |
      (buffer[9] & 0x7f);
    const totalSkip = 10 + size;
    if (totalSkip < buffer.length) {
      return buffer.subarray(totalSkip);
    }
  }
  return buffer;
}

function estimateAudioDurationMs(buffer, mime = "audio/mpeg") {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return 0;
  // WAV RIFF header parsing
  if (
    mime === "audio/wav" ||
    (buffer.length >= 44 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WAVE")
  ) {
    let offset = 12;
    let byteRate = 48000;
    let dataBytes = Math.max(0, buffer.length - 44);
    while (offset + 8 <= buffer.length) {
      const chunkId = buffer.toString("ascii", offset, offset + 4);
      const chunkSize = buffer.readUInt32LE(offset + 4);
      if (chunkId === "fmt " && offset + 20 <= buffer.length) {
        const parsedRate = buffer.readUInt32LE(offset + 16);
        if (parsedRate > 0) byteRate = parsedRate;
      } else if (chunkId === "data") {
        dataBytes = Math.min(chunkSize, buffer.length - (offset + 8));
        break;
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }
    return Math.max(400, Math.round((dataBytes / byteRate) * 1000));
  }
  // Default 24kHz 48kbps mono MP3 = 6000 bytes/sec
  const clean = stripId3v2Header(buffer);
  return Math.max(450, Math.round((clean.length / 6000) * 1000));
}

function computeClipHash(voiceId, text) {
  const normalizedVoice = normalizeVoiceId(voiceId);
  const normalizedText = String(text || "").trim().replace(/\s+/g, " ");
  return crypto
    .createHash("sha1")
    .update(`${normalizedVoice}::${normalizedText}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

function buildAwardCoverKey(sectionId) {
  return `award_cover_${String(sectionId || "").trim()}`;
}

function buildAwardWinnerKey(sectionId, index, winner) {
  const slug = crypto
    .createHash("sha1")
    .update(`${sectionId}::${winner?.department || ""}::${winner?.name || ""}::${index}`, "utf8")
    .digest("hex")
    .slice(0, 10);
  return `award_winner_${String(sectionId || "").trim()}_${slug}`;
}

function buildAwardCoverScript(section) {
  const title = String(section?.title || "").trim();
  const subtitle = String(section?.subtitle || "").trim();
  if (subtitle) {
    return `接下來係頒獎環節，${title}！${subtitle}，請大家掌聲鼓勵！`;
  }
  return `接下來係頒獎環節，${title}！恭喜晒各位得獎同事！`;
}

function buildAwardWinnerScript(winner) {
  const name = String(winner?.name || "").trim();
  const dept = String(winner?.department || "").trim();
  if (dept && name) {
    return `${dept}，${name}！`;
  }
  return `恭喜，${name || "得獎同事"}！`;
}

function buildLotteryOpenScript(prize) {
  const itemName = sanitizeNonTieredText(prize?.itemName || "幸運禮品");
  if (prize?.isRedraw) {
    return `補抽開始喇！睇下今次 ${itemName} 花落誰家！`;
  }
  return `屋頂打開喇！一齊睇下邊位好運同事帶走 ${itemName}！`;
}

function buildLotteryCongratsScript(prize, winnerCount = 1) {
  const itemName = sanitizeNonTieredText(prize?.itemName || "幸運禮品");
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
      clips.push({
        key: buildAwardWinnerKey(section.sectionId, idx, winner),
        category: "award-winner",
        sectionId: section.sectionId,
        winnerIndex: idx,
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

async function defaultSynthesizeSegment({ text, voice, lang, rate = "default", pitch = "default", timeoutMs = 8000 }) {
  const client = new EdgeTTS({
    voice,
    lang,
    outputFormat: "audio-24khz-48kbitrate-mono-mp3",
    rate,
    pitch,
    timeout: timeoutMs
  });
  const chunks = [];
  for await (const chunk of client.streamAudio(text)) {
    if (Buffer.isBuffer(chunk)) {
      chunks.push(chunk);
    }
  }
  const combined = Buffer.concat(chunks);
  if (combined.length === 0) {
    throw new Error(`Empty TTS audio returned for voice ${voice}`);
  }
  return stripId3v2Header(combined);
}

function createTtsService({
  cacheDir,
  synthesizeSegment = defaultSynthesizeSegment
} = {}) {
  const resolvedCacheDir = path.resolve(cacheDir || path.join(__dirname, "data", "audio_cache"));
  const overridesDir = path.join(resolvedCacheDir, "overrides");

  function ensureDirs(voiceId) {
    fs.mkdirSync(path.join(resolvedCacheDir, voiceId), { recursive: true });
    fs.mkdirSync(overridesDir, { recursive: true });
  }

  function resolveOverrideFile(voiceId, clipKey) {
    if (!clipKey) return null;
    const candidates = [
      { file: path.join(overridesDir, voiceId, `${clipKey}.wav`), mime: "audio/wav" },
      { file: path.join(overridesDir, voiceId, `${clipKey}.mp3`), mime: "audio/mpeg" },
      { file: path.join(overridesDir, `${clipKey}.wav`), mime: "audio/wav" },
      { file: path.join(overridesDir, `${clipKey}.mp3`), mime: "audio/mpeg" }
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand.file)) {
        const buf = fs.readFileSync(cand.file);
        if (buf.length > 0) {
          return {
            filePath: cand.file,
            audioMime: cand.mime,
            buffer: buf,
            durationMs: estimateAudioDurationMs(buf, cand.mime),
            source: "override"
          };
        }
      }
    }
    return null;
  }

  function getCachedClipPath(voiceId, text) {
    const vId = normalizeVoiceId(voiceId);
    const hash = computeClipHash(vId, text);
    return path.join(resolvedCacheDir, vId, `${hash}.mp3`);
  }

  function resolveCachedClip({ voiceId = DEFAULT_VOICE_ID, clipKey = "", text = "" } = {}) {
    const vId = normalizeVoiceId(voiceId);
    const override = resolveOverrideFile(vId, clipKey);
    if (override) return override;

    if (!text || !String(text).trim()) return null;
    const filePath = getCachedClipPath(vId, text);
    if (!fs.existsSync(filePath)) return null;
    const buf = fs.readFileSync(filePath);
    if (buf.length === 0) return null;
    return {
      filePath,
      audioMime: "audio/mpeg",
      buffer: buf,
      durationMs: estimateAudioDurationMs(buf, "audio/mpeg"),
      source: "cache"
    };
  }

  async function synthesizeToCache({
    voiceId = DEFAULT_VOICE_ID,
    clipKey = "",
    text = "",
    force = false,
    timeoutMs = 8000
  } = {}) {
    const vId = normalizeVoiceId(voiceId);
    const cleanText = String(text || "").trim();
    if (!cleanText) {
      throw new Error("TTS 合成文字不可為空");
    }

    if (!force) {
      const existing = resolveCachedClip({ voiceId: vId, clipKey, text: cleanText });
      if (existing) return existing;
    }

    const profile = VOICE_PROFILES[vId];
    const segments = splitMultilingualSegments(cleanText);
    if (segments.length === 0) {
      throw new Error("無法解析有效的語音段落");
    }

    const buffers = [];
    for (const seg of segments) {
      const isJa = seg.lang === "ja";
      const segBuf = await synthesizeSegment({
        text: seg.text,
        voice: isJa ? profile.japaneseVoice : profile.cantoneseVoice,
        lang: isJa ? profile.japaneseLang : profile.cantoneseLang,
        rate: profile.rate,
        pitch: profile.pitch,
        timeoutMs
      });
      buffers.push(stripId3v2Header(segBuf));
    }

    const finalBuffer = Buffer.concat(buffers);
    ensureDirs(vId);
    const outPath = getCachedClipPath(vId, cleanText);
    const tmpPath = `${outPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, finalBuffer);
    fs.renameSync(tmpPath, outPath);

    return {
      filePath: outPath,
      audioMime: "audio/mpeg",
      buffer: finalBuffer,
      durationMs: estimateAudioDurationMs(finalBuffer, "audio/mpeg"),
      source: "synthesized"
    };
  }

  function inspectCacheCoverage({ voiceId = DEFAULT_VOICE_ID, awardsSections = [], prizes = [] } = {}) {
    const vId = normalizeVoiceId(voiceId);
    const plan = buildExpectedClipPlan({ awardsSections, prizes });
    const awardClips = plan.filter(c => c.category === "award-cover" || c.category === "award-winner");
    let readyTotal = 0;
    let readyAwards = 0;
    const missingKeys = [];

    for (const item of plan) {
      const hit = resolveCachedClip({ voiceId: vId, clipKey: item.key, text: item.text });
      if (hit) {
        readyTotal += 1;
        if (item.category === "award-cover" || item.category === "award-winner") {
          readyAwards += 1;
        }
      } else {
        missingKeys.push(item.key);
      }
    }

    return {
      voiceId: vId,
      totalExpected: plan.length,
      readyTotal,
      awardExpected: awardClips.length,
      readyAwards,
      allAwardsReady: awardClips.length === readyAwards,
      allReady: plan.length === readyTotal,
      missingCount: missingKeys.length,
      missingKeys: missingKeys.slice(0, 25)
    };
  }

  async function prebakeDataset({
    voiceIds = [DEFAULT_VOICE_ID, "male_host"],
    awardsSections = [],
    prizes = [],
    concurrency = 4,
    force = false,
    timeoutMs = 10000
  } = {}) {
    const plan = buildExpectedClipPlan({ awardsSections, prizes });
    const targetVoices = Array.from(new Set(voiceIds.map(normalizeVoiceId)));
    const jobs = [];
    for (const vId of targetVoices) {
      for (const item of plan) {
        jobs.push({ voiceId: vId, item });
      }
    }

    let synthesizedCount = 0;
    let cachedCount = 0;
    const failures = [];
    let cursor = 0;

    async function worker() {
      while (cursor < jobs.length) {
        const idx = cursor++;
        const { voiceId: vId, item } = jobs[idx];
        try {
          if (!force && resolveCachedClip({ voiceId: vId, clipKey: item.key, text: item.text })) {
            cachedCount += 1;
            continue;
          }
          await synthesizeToCache({
            voiceId: vId,
            clipKey: item.key,
            text: item.text,
            force,
            timeoutMs
          });
          synthesizedCount += 1;
        } catch (err) {
          failures.push({
            voiceId: vId,
            key: item.key,
            error: err.message || String(err)
          });
        }
      }
    }

    const workers = Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length || 1)) }, () => worker());
    await Promise.all(workers);

    return {
      ok: failures.length === 0,
      voices: targetVoices,
      totalJobs: jobs.length,
      synthesizedCount,
      cachedCount,
      failedCount: failures.length,
      failures: failures.slice(0, 20)
    };
  }

  return {
    cacheDir: resolvedCacheDir,
    overridesDir,
    resolveCachedClip,
    synthesizeToCache,
    inspectCacheCoverage,
    prebakeDataset
  };
}

module.exports = {
  VOICE_PROFILES,
  DEFAULT_VOICE_ID,
  SOUNDBOARD_PRESETS,
  normalizeVoiceId,
  listVoiceProfiles,
  sanitizeNonTieredText,
  splitMultilingualSegments,
  estimateAudioDurationMs,
  computeClipHash,
  buildAwardCoverKey,
  buildAwardWinnerKey,
  buildAwardCoverScript,
  buildAwardWinnerScript,
  buildLotteryOpenScript,
  buildLotteryCongratsScript,
  buildExpectedClipPlan,
  createTtsService
};
