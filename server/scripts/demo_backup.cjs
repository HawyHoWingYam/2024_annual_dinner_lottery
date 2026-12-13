#!/usr/bin/env node
"use strict";

// The only network path is the exact --publicEdge command below. Neither
// launch nor preflight imports the network client. Never accept a CSV, path,
// voice, text or job from the CLI.
const fs = require("node:fs");
const path = require("node:path");
const {setTimeout: wait} = require("node:timers/promises");
const {digest, splitMultilingualSegments, VOICE_PROFILES} = require("../speechPlan");
const {audioInfo, timedSegments} = require("../audioFormat");
const {audioFileName, readBytes, validateManifest, reviewToken} = require("../audioPacks");
const {exampleShow, VOICES, VERSION: SPEECH} = require("../testing/demoSpeech");
const {
  VERSION, SOURCE, SUMMARY, demoBackupJobs, preflightDemoBackup, sourceFolder, packageInfo, physical
} = require("../testing/demoBackup");
const {namePath} = require("./demo_speech.cjs");

// Explicit opt-in covers these 20 public scripts per voice. Recheck the
// entire list against the fixed job plan before a single request can leave.
const PUBLIC = new Set([
  "哈囉各位百農社同華御結嘅同事、嘉賓朋友，晚上好！[JA]皆様、こんばんは！[/JA]祝大家今晚食得開心、滿載而歸！",
  "大家準備好未？三、二、一，開獎！",
  "恭喜晒！掌聲鼓勵一下各位得獎同事！",
  "請得獎嘅同事上台領獎，同我哋一齊影張靚相留念啦！",
  "哎呀，得獎同事暫時唔喺現場？機會留俾下一位好運同事，準備補抽！",
  "嘩！多謝特別加碼！全場掌聲同歡呼聲喺邊度呀？",
  "接下來係頒獎環節，同行十二年！一齊出發，請大家掌聲鼓勵！",
  "接下來係頒獎環節，Grand Hyatt 限定紀念！Small World，請大家掌聲鼓勵！",
  ...["Grand Hyatt 週末體驗", "Small World 系列禮盒", "雙人下午茶禮券"].flatMap(prize => [
    "屋頂打開喇！一齊睇下邊位好運同事帶走 " + prize + "！",
    "補抽開始喇！睇下今次 " + prize + " 花落誰家！",
    "結果出爐喇！恭喜晒抽中 " + prize + " 嘅好運同事！",
    "恭喜晒以上各位抽中 " + prize + " 嘅好運同事！"
  ])
]);

function plan() {
  const job = demoBackupJobs();
  const unique = [...new Map(job.entries.map(row => [row.takeId,row])).values()];
  const names = unique.filter(row => row.category === "award-winner");
  const lines = unique.filter(row => row.category !== "award-winner");
  for (const voice of VOICES) {
    const scripts = new Set(lines.filter(row => row.voiceId === voice).map(row => row.spokenText));
    if (scripts.size !== PUBLIC.size || [...scripts].some(s => !PUBLIC.has(s))) {
      throw new Error("固定公開示範原稿有變，未有傳送任何文字。");
    }
  }
  const requests = lines.reduce((sum,row) => sum + splitMultilingualSegments(row.spokenText).length, 0);
  return {job, names, lines, requests};
}

function localNames(root, names) {
  const folder = path.join(path.dirname(root), SPEECH, "names");
  physical(path.dirname(folder));
  physical(folder);
  const files = new Map();
  const hashes = new Set();
  for (const row of names) {
    const file = namePath(folder, row.voiceId, row.spokenText);
    if (!fs.existsSync(file)) throw new Error("欠缺同聲線的本機虛構讀名，請先完成 demo-speech-v1 的 names 步驟。");
    const bytes = readBytes(file);
    packageInfo(bytes);
    files.set(row.takeId, bytes);
    hashes.add(digest(bytes));
  }
  if (hashes.size !== SUMMARY.nameTakes) throw new Error("虛構讀名錄音有重複，請檢查原料。");
  return files;
}

// A multilingual welcome is one MPEG stream. Keep the actual audio frames
// only so that optional file-level tags never appear between languages.
function frames(bytes) {
  const info = audioInfo(bytes, "mp3");
  if (info.rate !== 24000 || info.channels !== 1) throw new Error("公開錄音格式不符。");
  let start = 0, end = bytes.length;
  if (bytes.toString("ascii", 0, 3) === "ID3") {
    const size = bytes.subarray(6,10).reduce((n, b) => n * 128 + b, 0);
    start = 10 + size + (bytes[3] === 4 && (bytes[5] & 16) ? 10 : 0);
  }
  if (end >= 128 && bytes.toString("ascii", end-128, end-125) === "TAG") end -= 128;
  return bytes.subarray(start, end);
}

async function render(row, synthesize) {
  if (row.category === "award-winner" || !VOICES.includes(row.voiceId) || !PUBLIC.has(row.spokenText)) {
    throw new Error("只接受固定公開示範原稿。");
  }
  const parts = [];
  for (const {lang, text} of splitMultilingualSegments(row.spokenText)) {
    if (lang !== "yue" && lang !== "ja") throw new Error("示範語言不符。");
    parts.push(frames(await synthesize(row.voiceId, text, lang)));
  }
  return Buffer.concat(parts);
}

function writeNew(file, data) {
  fs.writeFileSync(file, data, {flag:"wx"});
}

function workspace(root, job, names) {
  const audio = path.join(root, "audio"), progress = path.join(root, "progress");
  const marker = path.join(root, "synthetic.only");
  const id = digest(JSON.stringify([VERSION, job.planHash, job.entries.map(r => r.takeId),
    [...names.values()].map(bytes => digest(bytes))]));
  if (!fs.existsSync(root)) {
    fs.mkdirSync(root);
    fs.mkdirSync(audio);
    fs.mkdirSync(progress);
    writeNew(marker, id);
  }
  for (const dir of [root,audio,progress]) physical(dir);
  if (readBytes(marker, 128).toString() !== id) throw new Error("示範備播原料有變，無法沿用未完成批次。");
  return {audio,progress};
}

function saveAudio(audio, bytes) {
  const {durationMs} = packageInfo(bytes);
  const meta = {ext:"mp3", sha256:digest(bytes), durationMs, timingSource:"estimated"};
  const file = path.join(audio, audioFileName(meta));
  if (!fs.existsSync(file)) writeNew(file, bytes);
  else if (digest(readBytes(file)) !== meta.sha256) throw new Error("已存示範錄音摘要不符。");
  return meta;
}

// Only tests supply a temporary root and a fake renderer. All utterances
// are reconstructed from the fixed example, never from resumption receipts.
async function build(source, synthesize) {
  const root = sourceFolder(source);
  const manifest = path.join(root, "manifest.json");
  if (fs.existsSync(root)) physical(root);
  if (fs.existsSync(manifest)) throw new Error("示範備播已存在，請保留原版本並使用 --check。");
  const {job, names, lines} = plan();
  const readings = localNames(root, names);
  const {audio, progress} = workspace(root, job, readings);
  const recordings = new Map();
  let created = 0;
  for (const [take, bytes] of readings) recordings.set(take, saveAudio(audio, bytes));
  for (const row of lines) {
    const receipt = path.join(progress, row.takeId + ".json");
    let meta;
    if (fs.existsSync(receipt)) {
      const saved = JSON.parse(readBytes(receipt, 1024).toString("utf8"));
      if (saved.takeId !== row.takeId || saved.ext !== "mp3") throw new Error("示範續跑紀錄不符。");
      const bytes = readBytes(path.join(audio, audioFileName(saved)));
      if (digest(bytes) !== saved.sha256) throw new Error("續跑錄音摘要不符。");
      meta = saveAudio(audio, bytes);
    } else {
      meta = saveAudio(audio, await render(row, synthesize));
      writeNew(receipt, JSON.stringify({takeId:row.takeId, ext:meta.ext, sha256:meta.sha256}));
      created++;
    }
    recordings.set(row.takeId, meta);
  }
  if (new Set([...recordings.values()].map(r => r.sha256)).size !== SUMMARY.assets) {
    throw new Error("示範備播錄音重複，未完成音庫。");
  }
  for (const row of job.entries) {
    Object.assign(row, recordings.get(row.takeId));
    row.segments = timedSegments(row.spokenText, row.durationMs);
    // Schema 1 requires this integrity checksum even for synthetic audio.
    // The manifest explicitly declares it unreviewed. No operator sign-off.
    row.approval = reviewToken(row);
  }
  validateManifest(job, {...exampleShow(), synthetic:true, edgeOnly:true});
  writeNew(manifest, JSON.stringify(job));
  return {...preflightDemoBackup(root), created, reusedPublic:lines.length-created};
}

async function main(argv) {
  if (!argv.length || (argv.length === 1 && argv[0] === "--dry-run")) {
    return {...SUMMARY, dryRun:true, publicRequests:plan().requests};
  }
  if (argv.length === 1 && argv[0] === "--check") return preflightDemoBackup();
  if (argv.length !== 1 || argv[0] !== "--publicEdge") {
    throw new Error("只接受 --dry-run、--check 或 --publicEdge。");
  }
  const {renderPhrase} = require("./pilot_edge");
  return build(SOURCE, async (voiceId, text, lang) => {
    await wait(1000);
    return renderPhrase(VOICE_PROFILES[voiceId], text, "+0%", "+0Hz", lang);
  });
}

if (require.main === module) main(process.argv.slice(2)).then(console.log).catch(error => {
  console.error("隔離示範備播製作未完成", error.message);
  process.exitCode = 1;
});

module.exports = {main, build};
