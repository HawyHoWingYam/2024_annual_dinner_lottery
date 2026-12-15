"use strict";

// Pack imports require complete audio containers. No executable codecs, network
// calls or duration estimates based on a presumed MP3 bit rate are involved.
const { splitMultilingualSegments } = require("./speechPlan");
const MAX_AUDIO_BYTES = 16 * 1024 * 1024;

function check(test, message = "音檔格式錯誤或不完整。") {
  if (!test) throw new Error(message);
}

function wavInfo(bytes) {
  check(bytes.length >= 44 && bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WAVE" && bytes.readUInt32LE(4) + 8 === bytes.length);
  let offset = 12, rate, channels, frames;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    offset += 8;
    check(offset + length <= bytes.length);
    if (id === "fmt ") {
      check(!rate && length >= 16 && bytes.readUInt16LE(offset) === 1 &&
        bytes.readUInt16LE(offset + 14) === 16, "請使用 PCM 16-bit WAV。");
      channels = bytes.readUInt16LE(offset + 2);
      rate = bytes.readUInt32LE(offset + 4);
      check([1, 2].includes(channels) && rate >= 8000 && rate <= 96000 &&
        bytes.readUInt32LE(offset + 8) === rate * channels * 2 &&
        bytes.readUInt16LE(offset + 12) === channels * 2);
    }
    if (id === "data") {
      check(rate && !frames && length > 0 && length % (channels * 2) === 0);
      check(bytes.subarray(offset, offset + length).some(b => b !== 0), "音檔只有靜音。");
      frames = length / (channels * 2);
    }
    offset += length + length % 2;
  }
  check(offset === bytes.length && frames > 0);
  return { durationMs: Math.round(frames * 1000 / rate), audioMime: "audio/wav", rate, channels };
}

function mp3Info(bytes) {
  let offset = 0, rate, channels, samples = 0, count = 0;
  if (bytes.toString("ascii", 0, 3) === "ID3") {
    check(bytes.length > 10 && [2, 3, 4].includes(bytes[3]));
    let size = 0;
    for (const n of bytes.subarray(6, 10)) {
      check(n < 128);
      size = size * 128 + n;
    }
    offset = 10 + size + (bytes[3] === 4 && (bytes[5] & 16) ? 10 : 0);
  }
  const end = bytes.length >= 128 && bytes.toString("ascii", bytes.length - 128, bytes.length - 125) === "TAG"
    ? bytes.length - 128 : bytes.length;
  while (offset + 4 <= end) {
    const header = bytes.readUInt32BE(offset);
    const version = (header >>> 19) & 3;
    const v1 = version === 3;
    const bitRates = v1 ? [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320]
      : [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160];
    const kbps = bitRates[(header >>> 12) & 15];
    const sampleRate = [44100,48000,32000][(header >>> 10) & 3] / (v1 ? 1 : version === 2 ? 2 : 4);
    const frameChannels = ((header >>> 6) & 3) === 3 ? 1 : 2;
    check((header >>> 21) === 2047 && version !== 1 && ((header >>> 17) & 3) === 1 &&
      kbps && sampleRate && (!count || (rate === sampleRate && channels === frameChannels)));
    const length = Math.floor((v1 ? 144000 : 72000) * kbps / sampleRate) + ((header >>> 9) & 1);
    check(offset + length <= end);
    offset += length;
    rate = sampleRate;
    channels = frameChannels;
    samples += v1 ? 1152 : 576;
    count++;
  }
  check(count >= 2 && offset === end);
  return { durationMs: Math.round(1000 * samples / rate), audioMime: "audio/mpeg", rate, channels };
}

function audioInfo(buffer, ext) {
  check(Buffer.isBuffer(buffer) && buffer.length > 0 && buffer.length <= MAX_AUDIO_BYTES);
  check(["wav", "mp3"].includes(ext), "只接受 WAV 或 MP3。");
  const result = ext === "wav" ? wavInfo(buffer) : mp3Info(buffer);
  check(result.durationMs > 0 && result.durationMs <= 120000, "請將過長的對白分段。");
  return result;
}

// Edge keeps Cantonese and code-switched English in the same synthesis call.
// The renderer still needs separate spans and must never mouth the [JA] tags.
function languageChunks(text) {
  const result = [];
  for (const part of splitMultilingualSegments(text)) {
    if (part.lang !== "yue") {
      result.push(part);
      continue;
    }
    const re = /[A-Za-z]+(?:['&.+-][A-Za-z0-9]+)*(?:\s+[A-Za-z0-9]+)*(?:[,.!?])?/g;
    let start = 0;
    for (const m of part.text.matchAll(re)) {
      const prefix = part.text.slice(start, m.index).trim();
      if (prefix) result.push({ lang: "yue", text: prefix });
      result.push({ lang: "en", text: m[0].trim() });
      start = m.index + m[0].length;
    }
    const tail = part.text.slice(start).trim();
    if (tail) result.push({ lang: "yue", text: tail });
  }
  return result;
}

function timedSegments(text, durationMs, originMs = 0) {
  const segments = languageChunks(text);
  if (!segments.length || durationMs < segments.length) return [];
  const weights = segments.map(s => Math.max(1, Array.from(s.text).length * (s.lang === "en" ? 0.4 : 1)));
  let weight = 0, startMs = originMs;
  const total = weights.reduce((a,b) => a + b, 0);
  return segments.map((s, i) => {
    weight += weights[i];
    const endMs = Math.min(originMs + durationMs - segments.length + i + 1,
      Math.max(startMs + 1, originMs + Math.round(weight * durationMs / total)));
    const result = { ...s, startMs, endMs };
    startMs = endMs;
    return result;
  });
}

const VALID_VISEMES = Object.freeze(["A", "I", "U", "E", "O", "REST"]);
const VALID_VISEME_SET = new Set(VALID_VISEMES);
const MAX_CUE_VISEMES = 2048;
const SEGMENT_KEYS = new Set(["lang", "text", "startMs", "endMs", "visemes"]);
const VISEME_KEYS = new Set(["startMs", "endMs", "viseme"]);

function validateVisemes(visemes, segStartMs, segEndMs, remainingBudget) {
  check(Array.isArray(visemes) && visemes.length > 0 && visemes.length <= remainingBudget,
    "口型標記數量或格式無效。");
  let prevEnd = segStartMs;
  return visemes.map(mark => {
    check(mark && typeof mark === "object" && !Array.isArray(mark), "口型標記格式無效。");
    const keys = Object.keys(mark);
    check(keys.length === 3 && keys.every(k => VISEME_KEYS.has(k)), "口型標記包含未經核准欄位。");
    const { startMs, endMs, viseme } = mark;
    check(Number.isInteger(startMs) && Number.isInteger(endMs) &&
      prevEnd <= startMs && startMs < endMs && endMs <= segEndMs &&
      typeof viseme === "string" && VALID_VISEME_SET.has(viseme), "口型標記時間或類別無效。");
    prevEnd = endMs;
    return { startMs, endMs, viseme };
  });
}

function validateSegments(text, segments, durationMs) {
  const expected = languageChunks(text);
  check(Array.isArray(segments) && segments.length > 0 && segments.length <= 256 &&
    expected.length === segments.length, "口型時間資料不完整。");
  let last = 0;
  let usedVisemes = 0;
  return segments.map((seg, i) => {
    check(seg && typeof seg === "object" && !Array.isArray(seg), "口型時間資料格式錯誤。");
    const keys = Object.keys(seg);
    check(keys.every(k => SEGMENT_KEYS.has(k)), "口型時間段落包含未經核准欄位。");
    const { lang, text: segText, startMs, endMs } = seg;
    check(lang === expected[i].lang && segText === expected[i].text &&
      Number.isInteger(startMs) && Number.isInteger(endMs) &&
      last <= startMs && startMs < endMs && endMs <= durationMs, "口型文字或時間與對白不符。");
    last = endMs;
    if (!Object.hasOwn(seg, "visemes")) {
      return { lang, text: segText, startMs, endMs };
    }
    const canonicalVisemes = validateVisemes(seg.visemes, startMs, endMs, MAX_CUE_VISEMES - usedVisemes);
    usedVisemes += canonicalVisemes.length;
    return { lang, text: segText, startMs, endMs, visemes: canonicalVisemes };
  });
}

module.exports = {
  audioInfo, timedSegments, languageChunks, validateSegments,
  MAX_AUDIO_BYTES, VALID_VISEMES, MAX_CUE_VISEMES
};
