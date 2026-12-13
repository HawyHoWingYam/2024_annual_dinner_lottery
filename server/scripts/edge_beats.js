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
async function render({work, publicEdge, dryRun}, synthesize = renderPhrase) {
  if (!work || !(publicEdge || dryRun)) {
    throw new Error("請指定 --work WORK 及 --dryRun 或 --publicEdge。");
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
    lines.push({voiceId, takeId: row.takeId, parts});
  }
  const result = {publicTakes:lines.length, uniquePhrases:calls.size, missingLocalNames:missingNames};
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

if (require.main === module) {
  const {values} = parseArgs({options: {
    work:{type:"string"}, publicEdge:{type:"boolean"}, dryRun:{type:"boolean"}
  }});
  render(values).then(result=>console.log(JSON.stringify(result,null,2))).catch(error=>{
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = render;
