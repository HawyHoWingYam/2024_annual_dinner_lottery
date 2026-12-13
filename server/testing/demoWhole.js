"use strict";

// Rehearsal-only reader. Playback never invokes Python or opens a production
// workspace, comparison page, selection file, original library or review.
const fs = require("node:fs");
const path = require("node:path");
const {exampleShow, demoJobs, checkCache, VOICES, VERSION: BASE} = require("./demoSpeech");
const {physical} = require("./demoBackup");
const {digest, buildExpectedClipPlan, planSignature} = require("../speechPlan");
const {audioInfo, timedSegments} = require("../audioFormat");
const {createPackStore, validateManifest, readBytes, audioFileName} = require("../audioPacks");

const VERSION = "demo-whole-v1";
const SOURCE = path.resolve(__dirname, "../../artifacts", VERSION);
const SCENES = Object.freeze(["countdown","congrats","bonus_hype"]);
const hex = s => typeof s==="string" && /^[a-f0-9]{64}$/.test(s);
const eligible = r => VOICES.includes(r.voiceId) && r.personality==="lively" && r.emotion==="excited";

function folderFor(source, root) {
  const folder=path.resolve(source), parent=path.dirname(folder);
  if (folder!==SOURCE) {
    if (path.basename(folder)!==VERSION || (root && root!==parent)) {
      throw new Error("只接受指定的全句綵排音庫。");
    }
    checkCache(path.join(parent,"data","audio_cache"));
  }
  physical(parent);
  return folder;
}

function checkSix(picks) {
  const remaining=new Set(VOICES.flatMap(v=>SCENES.map(s=>v+"/"+s)));
  if (!Array.isArray(picks) || picks.length!==remaining.size ||
      !picks.every(p=>p && eligible(p) && SCENES.includes(p.scene) && hex(p.sha256) &&
        remaining.delete(p.voiceId+"/"+p.scene)) || new Set(picks.map(p=>p.sha256)).size!==picks.length) {
    throw new Error("只接受兩把聲的 lively / excited 倒數、祝賀及加碼六段獨立全句。");
  }
}

// Validate the complete fixed fixture, including every original name and cue.
// The six new durations have their own estimated language timeline.
function inventory(manifest, whole) {
  const expected=demoJobs(), version=whole ? VERSION : BASE;
  if (!manifest || manifest.version!==version || manifest.demoModel!==version || manifest.synthetic!==true ||
      manifest.channel!=="roles" || manifest.style!==expected.style || manifest.model!==expected.model ||
      manifest.planHash!==expected.planHash || JSON.stringify(manifest.roles)!==JSON.stringify(expected.roles) ||
      !Array.isArray(manifest.entries) || manifest.entries.length!==expected.entries.length) {
    throw new Error("虛構示範音庫版本、聲線或用途不符。");
  }
  const takes=validateManifest(manifest,{...exampleShow(),synthetic:true});
  const hashes=new Set([...takes.values()].map(row=>row.sha256));
  if (takes.size!==802 || hashes.size!==takes.size) throw new Error("示範錄音缺漏或重複。");
  const changed=new Set();
  if (whole) {
    const record=manifest.whole;
    if (manifest.reviewStatus!=="synthetic-unreviewed" || record?.baseVersion!==BASE ||
        !hex(record.baseManifestSha256) || !hex(record.comparisonId)) {
      throw new Error("全句示範來源摘要不完整。");
    }
    checkSix(record.replacements);
    for (const pick of record.replacements) {
      const row=takes.get(pick.takeId);
      if (!row || !eligible(row) || row.key!=="soundboard_"+pick.scene || row.voiceId!==pick.voiceId ||
          row.sha256!==pick.sha256 || row.durationMs!==pick.durationMs || !hex(pick.previousSha256) ||
          hashes.has(pick.previousSha256) || !hex(pick.jobSha256) || !hex(pick.sourceSha256) ||
          JSON.stringify(row.segments)!==JSON.stringify(timedSegments(row.spokenText,row.durationMs))) {
        throw new Error("全句示範的聲線、時序或音檔身份不相符。");
      }
      changed.add(row.takeId);
    }
  }
  for (const row of takes.values()) {
    const estimated=row.category==="award-winner" || changed.has(row.takeId);
    if (row.ext!=="wav" || row.timingSource!==(estimated?"estimated":"measured")) {
      throw new Error("示範音訊格式或時序來源不符。");
    }
  }
  return takes;
}

function readWav(audio,row) {
  const bytes=readBytes(path.join(audio,audioFileName(row)));
  const info=audioInfo(bytes,"wav");
  if (info.rate!==24000 || info.channels!==1 || info.durationMs!==row.durationMs || digest(bytes)!==row.sha256) {
    throw new Error("示範 WAV 音訊摘要、格式或時長不符。");
  }
  return bytes;
}

function readWhole(folder) {
  physical(folder);
  physical(path.join(folder,"audio"));
  const bytes=readBytes(path.join(folder,"manifest.json"),8*1024*1024);
  if (digest(bytes)!==readBytes(path.join(folder,"synthetic.only"),64).toString("ascii")) {
    throw new Error("全句示範索引已改動。");
  }
  const manifest=JSON.parse(bytes.toString("utf8"));
  return {manifest,takes:inventory(manifest,true)};
}

function preflightDemoWhole(source=SOURCE) {
  const folder=folderFor(source);
  const {manifest,takes}=readWhole(folder);
  for (const row of takes.values()) readWav(path.join(folder,"audio"),row);
  return {version:VERSION,synthetic:true,channel:"roles",roles:manifest.roles.length,
    entries:manifest.entries.length,assets:takes.size,replacements:manifest.whole.replacements.length,
    comparisonId:manifest.whole.comparisonId};
}

async function installDemoWhole(cacheDir,{awardsSections,prizes},source=SOURCE) {
  const folder=folderFor(source,checkCache(cacheDir));
  const data={awardsSections,prizes,synthetic:true};
  if (planSignature(buildExpectedClipPlan(data))!==demoJobs().planHash) {
    throw new Error("全句示範只適用於內建虛構名單和三件示範獎品。");
  }
  readWhole(folder);
  // The isolated import checks every actual WAV before switching only roles.
  return createPackStore(cacheDir).importPack(folder,data);
}

module.exports={VERSION,SOURCE,checkSix,inventory,readWav,preflightDemoWhole,installDemoWhole};
