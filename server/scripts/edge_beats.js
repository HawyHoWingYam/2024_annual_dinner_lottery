#!/usr/bin/env node
"use strict";

const path = require("node:path");
const fs = require("node:fs");
const {parseArgs} = require("node:util");
const {digest, VOICE_PROFILES} = require("../speechPlan");
const {readBytes} = require("../audioPacks");
const {score} = require("../edgeScripts");
const {audioInfo} = require("../audioFormat");
const {uniqueTakes} = require("../voiceProduction");
const {renderPhrase} = require("./pilot_edge");

// The local job file can only select an existing public beat and known voice.
// All network-bound content and prosody are reconstructed from fixed constants.
async function render({work, publicEdge, dryRun, reuse, delivery}, synthesize = renderPhrase) {
  if (delivery && !reuse) throw new Error("分句處理只適用於本機 --reuse 模式。");
  if (!work || !(publicEdge || dryRun || reuse) || (publicEdge && reuse)) {
    throw new Error("請指定 --work WORK 及 --dryRun、--reuse DIR 或 --publicEdge。重用模式不可連線。");
  }
  const jobs = JSON.parse(readBytes(path.join(work,"jobs.json"), 64 * 1024 * 1024).toString("utf8"));
  if (jobs.style !== "edge-beats" || jobs.channel !== "roles") throw new Error("請先執行 prepare --edge-beats。");
  const lines = [];
  const calls = new Map();
  let missingNames = 0;
  for (const row of uniqueTakes(jobs.entries)) {
    const prefix = path.join(work, "takes", row.takeId);
    if (fs.existsSync(prefix + ".wav") || fs.existsSync(prefix + ".mp3")) continue;
    if (row.category === "award-winner") {
      missingNames++;
      continue;
    }
    const voiceId = row.voiceId;
    const parts = score(row).map(part => {
      const {lang, text, rate, pitch} = part;
      const key = digest(JSON.stringify([voiceId, lang, text, rate, pitch]));
      calls.set(key, {voiceId, lang, text, rate, pitch});
      return {...part, key};
    });
    lines.push({voiceId, takeId: row.takeId, personality: row.personality, emotion: row.emotion, parts});
  }
  const result = {publicTakes:lines.length, uniquePhrases:calls.size, missingLocalNames:missingNames};
  if (reuse) return reuseLocal(reuse, work, lines, calls, result, dryRun, delivery);
  if (dryRun) return result;
  const timeline = path.join(work, "phrases.json");
  if (fs.existsSync(timeline)) throw new Error("節拍已下載，請執行本機混音。");
  const folder = path.join(work, "phrases");
  fs.mkdirSync(folder, {recursive:true});
  if (fs.lstatSync(folder).isSymbolicLink()) throw new Error("請選用實體工作資料夾。");
  const files = new Map();
  for (const [key, call] of calls) {
    const {voiceId, text, rate, pitch, lang} = call;
    const receipt = path.join(folder, key + ".json");
    let file;
    if (fs.existsSync(receipt)) {
      ({file} = JSON.parse(readBytes(receipt,2048).toString("utf8")));
      if (!/^[a-f0-9]{64}\.mp3$/.test(file)) throw new Error("節拍檔案無效。");
      const audio = readBytes(path.join(folder,file));
      if (digest(audio) + ".mp3" !== file) throw new Error("節拍檔案不符。");
      audioInfo(audio, "mp3");
    } else {
      const bytes = await synthesize(VOICE_PROFILES[voiceId], text, rate, pitch, lang);
      audioInfo(bytes, "mp3");
      file = digest(bytes) + ".mp3";
      if (!fs.existsSync(path.join(folder,file))) fs.writeFileSync(path.join(folder,file), bytes, {flag:"wx"});
      fs.writeFileSync(receipt, JSON.stringify({file}), {flag:"wx"});
    }
    files.set(key, file);
  }
  for (const line of lines) {
    for (const part of line.parts) part.file = files.get(part.key);
  }
  fs.writeFileSync(timeline, JSON.stringify(lines, null, 2), {flag:"wx"});
  return result;
}

// Reuse only a previously generated public timeline. No fallback to network,
// no lookup by participant name, and no substitution across voices/languages.
function reuseLocal(source, work, lines, calls, result, dryRun, delivery) {
  const index = JSON.parse(readBytes(path.join(source,"phrases.json"),64 * 1024 * 1024).toString("utf8"));
  const phrases = path.join(source, "phrases");
  for (const dir of [source, phrases]) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("請使用本機節拍資料夾。");
  }
  const byText = new Map();
  const keyOf = (id, lang, text) => JSON.stringify([id, lang, text]);
  for (const line of index) {
    if (!Object.hasOwn(VOICE_PROFILES, line.voiceId)) throw new Error("舊節拍聲線無效。");
    for (const part of line.parts) {
      const {text, rate, pitch, lang = "yue", file} = part;
      if (part.sourceRate || !/^[+-]\d{1,2}%$/.test(rate) || !/^[+-]\d{1,2}Hz$/.test(pitch) ||
          !/^[a-f0-9]{64}\.mp3$/.test(file) ||
          (part.key && part.key !== digest(JSON.stringify([line.voiceId, lang, text, rate, pitch])))) {
        throw new Error("只可重用原有直接合成的公開節拍。");
      }
      const key = keyOf(line.voiceId, lang, text);
      if (!byText.has(key)) byText.set(key, []);
      byText.get(key).push({file, rate, pitch});
    }
  }
  const chosen = new Map();
  const assets = new Set();
  let adapted = 0;
  for (const [key, desired] of calls) {
    const candidates = byText.get(keyOf(desired.voiceId, desired.lang, desired.text));
    if (!candidates) throw new Error("欠缺相同聲線及語言的公開節拍，沒有連線補錄。");
    const distance = p => Math.abs(parseInt(p.rate,10) - parseInt(desired.rate,10)) +
      2 * Math.abs(parseInt(p.pitch,10) - parseInt(desired.pitch,10));
    const nearest = candidates.reduce((a,b) => distance(a) <= distance(b) ? a : b);
    if (distance(nearest)) adapted++;
    chosen.set(key, {file:nearest.file, sourceRate:nearest.rate, sourcePitch:nearest.pitch});
    assets.add(nearest.file);
  }
  const summary = {...result, localFiles:assets.size, adaptedPhrases:adapted, networkCalls:0};
  if (dryRun) return summary;
  const timeline = path.join(work, "phrases.json");
  if (fs.existsSync(timeline)) throw new Error("工作已包含節拍，請用新工作資料夾。");
  const folder = path.join(work,"phrases");
  fs.mkdirSync(folder, {recursive:true});
  if (fs.lstatSync(folder).isSymbolicLink()) throw new Error("請使用實體資料夾。");
  for (const file of assets) {
    const bytes = readBytes(path.join(phrases,file));
    if (digest(bytes) + ".mp3" !== file) throw new Error("本機節拍內容已變更。");
    audioInfo(bytes, "mp3");
    const dst = path.join(folder,file);
    if (!fs.existsSync(dst)) fs.writeFileSync(dst,bytes,{flag:"wx"});
    else if (digest(readBytes(dst)) + ".mp3" !== file) throw new Error("工作目錄節拍不符。");
  }
  for (const line of lines) {
    for (const part of line.parts) Object.assign(part, chosen.get(part.key));
    if (delivery) shapeClauses(line);
  }
  fs.writeFileSync(timeline,JSON.stringify(lines,null,2),{flag:"wx"});
  return summary;
}

// Give an utterance a beginning and a response without re-pitching individual
// Cantonese syllables. Endpoints are percentage points of tempo and dB of
// relative emphasis. Keep the first eight role combinations unchanged.
function shapeClauses(line) {
  const arcs = {
    excited:   [-2, 2, -1.35, 1.35], // Gather momentum into the call for applause.
    surprised: [ 2,-2,  1.65,-0.55], // Brisk exclamation, then let the reaction land.
    tense:     [ 1,-3,  0.55,-0.85], // Ease into an expectant, quieter question.
    touched:   [ 0,-4,  1.00,-1.45], // Slow down and soften the final clause.
    playful:   [-1, 3,  1.10,-0.65]  // Set up the question and release the tail.
  };
  const personality = {
    playful: [-3,3,-1.2,1.2], // Wait for a response, then lift the rejoinder.
    formal: [0,0,0.75,-0.35]  // Emphasize the introduction at an even pace.
  };
  const arc = arcs[line.emotion] || personality[line.personality];
  if (!arc || line.parts.length < 2) return;
  line.parts.forEach((part,index)=>{
    const t = index/(line.parts.length-1);
    // Keep the metrical countdown itself intact.
    if (part.text === "三、二、一，") return;
    const tempo = arc[0]*(1-t) + arc[1]*t;
    const lo = (100+parseInt(part.sourceRate,10))*.88 - 100;
    const hi = (100+parseInt(part.sourceRate,10))*1.12 - 100;
    const before = parseInt(part.rate,10);
    part.tempoChange = Math.min(Math.floor(hi),Math.max(Math.ceil(lo),before+tempo))-before;
    part.emphasisDb = Math.round((arc[2]*(1-t)+arc[3]*t)*100)/100;
  });
}

if (require.main === module) {
  const {values} = parseArgs({options: {
    work:{type:"string"}, reuse:{type:"string"}, delivery:{type:"boolean"}, publicEdge:{type:"boolean"}, dryRun:{type:"boolean"}
  }});
  render(values).then(result=>console.log(JSON.stringify(result,null,2))).catch(error=>{
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = render;
