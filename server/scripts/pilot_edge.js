#!/usr/bin/env node
"use strict";

// Optional network pilot. Only these reviewed literal phrases can leave the
// machine. No path, input text, participant or award data is a TTS argument.
const fs = require("node:fs");
const path = require("node:path");
const {parseArgs} = require("node:util");
const {EdgeTTS} = require("node-edge-tts");
const {prepare} = require("../voiceProduction");
const {VOICE_PROFILES, SOUNDBOARD_PRESETS, digest} = require("../speechPlan");
const {audioInfo} = require("../audioFormat");

const {phrases} = require("../edgeScripts");

async function renderPhrase(profile, text, rate, pitch, lang = "yue") {
  const service = new EdgeTTS({
    voice: lang === "ja" ? profile.japaneseVoice : profile.cantoneseVoice,
    lang: lang === "ja" ? profile.japaneseLang : profile.cantoneseLang,
    outputFormat: "audio-24khz-48kbitrate-mono-mp3", rate, pitch, timeout: 12000
  });
  const chunks = [];
  for await (const b of service.streamAudio(text)) if (Buffer.isBuffer(b)) chunks.push(b);
  const bytes = Buffer.concat(chunks);
  const info = audioInfo(bytes, "mp3");
  if (info.rate !== 24000 || info.channels !== 1) throw new Error("試音格式不符。");
  return bytes;
}

async function pilot({out, cache, publicEdge}) {
  if (!out || !cache || !publicEdge) {
    throw new Error("請指定 --out WORK --cache DIR --publicEdge。同意只傳送三句固定公共預設稿至 Edge。");
  }
  for (const [id, parts] of Object.entries(phrases)) {
    if (SOUNDBOARD_PRESETS.find(p => p.id === id)?.text !== parts.map(chunk => chunk[0]).join("")) {
      throw new Error("試音預設稿已變更。");
    }
  }
  await prepare({out, cache, pilot: true, version: "edge-trial-1", model: "edge-beats-1"});
  const jobs = JSON.parse(fs.readFileSync(path.join(out, "jobs.json"), "utf8"));
  const folder = path.join(out, "phrases");
  fs.mkdirSync(folder);
  const lines = [];
  for (const job of jobs.entries) {
    const parts = phrases[job.key.replace("soundboard_", "")];
    const line = {takeId: job.takeId, voiceId: job.voiceId, cue: job.key, parts: []};
    for (const [text, rate, pitch, gainDb, pauseMs] of parts) {
      const bytes = await renderPhrase(VOICE_PROFILES[job.voiceId], text, rate, pitch);
      const file = digest(bytes) + ".mp3";
      fs.writeFileSync(path.join(folder, file), bytes, {flag: "wx"});
      line.parts.push({file, text, rate, pitch, gainDb, pauseMs});
    }
    lines.push(line);
    console.log(job.voiceId, job.key);
  }
  fs.writeFileSync(path.join(out, "phrases.json"), JSON.stringify(lines, null, 2), {flag: "wx"});
}

if (require.main === module) {
  const {values} = parseArgs({options: {out: {type:"string"}, cache: {type:"string"}, publicEdge: {type:"boolean"}}});
  pilot(values).catch(error => {
    console.error("試音未完成", error.message);
    process.exitCode = 1;
  });
}

module.exports = {phrases, renderPhrase};
