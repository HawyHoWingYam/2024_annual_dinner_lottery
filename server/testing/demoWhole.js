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
const EXTRA_VERSION = "demo-whole-v2";
const EXTRA_SOURCE = path.resolve(__dirname, "../../artifacts", EXTRA_VERSION);
const EXTRA_SCENES = Object.freeze([...SCENES,"claim_remind","void_redraw"]);
const EXTRA_INPUTS = Object.freeze({comparison:"expressive-compare-02",selection:"voice-picks-02.json"});
const hex = s => typeof s==="string" && /^[a-f0-9]{64}$/.test(s);
const eligible = r => VOICES.includes(r.voiceId) && r.personality==="lively" && r.emotion==="excited";

function folderFor(source, root, extra) {
  const folder=path.resolve(source), parent=path.dirname(folder);
  if (folder!==(extra ? EXTRA_SOURCE : SOURCE)) {
    if (path.basename(folder)!==(extra ? EXTRA_VERSION : VERSION) || (root && root!==parent)) {
      throw new Error("只接受指定的全句綵排音庫。");
    }
    checkCache(path.join(parent,"data","audio_cache"));
  }
  physical(parent);
  return folder;
}

function checkPicks(picks, scenes) {
  const remaining=new Set(VOICES.flatMap(v=>scenes.map(s=>v+"/"+s)));
  if (!Array.isArray(picks) || picks.length!==remaining.size ||
      !picks.every(p=>p && eligible(p) && scenes.includes(p.scene) && hex(p.sha256) &&
        remaining.delete(p.voiceId+"/"+p.scene)) || remaining.size ||
      new Set(picks.map(p=>p.sha256)).size!==picks.length) {
    throw new Error(scenes===SCENES ? "只接受兩把聲的 lively / excited 倒數、祝賀及加碼六段獨立全句。" :
      "只接受兩把聲的 lively / excited 倒數、祝賀、加碼、合照及補抽十段獨立全句。");
  }
}

function checkSix(picks) { checkPicks(picks,SCENES); }
function checkTen(picks) { checkPicks(picks,EXTRA_SCENES); }

// The verified raw source is the reference, not the level-matched WAV.
// Resolve it from these ten receipts alone, never from a workspace or v1.
function checkExtraRecord(record) {
  checkTen(record.replacements);
  const items=record.replacements;
  if (record.comparison!==EXTRA_INPUTS.comparison || record.selection!==EXTRA_INPUTS.selection ||
      new Set(items.map(p=>p.sourceSha256)).size!==items.length ||
      new Set(items.map(p=>p.previousSha256)).size!==items.length ||
      new Set(items.map(p=>p.jobSha256)).size!==items.length) {
    throw new Error("十段全句示範來源不符或重複。");
  }
  const roots=new Map(items.filter(p=>SCENES.includes(p.scene) && p.anchorSha256===null)
    .map(p=>[p.sourceSha256,p.voiceId]));
  for (const p of items) {
    if (p.engine!=="VoxCPM2" || (p.anchorSha256!==null && !hex(p.anchorSha256))) {
      throw new Error("十段全句的合成引擎或參考摘要不符。");
    }
    if (!SCENES.includes(p.scene) && (!hex(p.anchorSha256) || roots.get(p.anchorSha256)!==p.voiceId)) {
      throw new Error("合照及補抽必須引用同聲線的原三句合成參考。");
    }
  }
}

// Validate the complete fixed fixture, including every original name and cue.
// The new durations have their own estimated language timeline.
function validateInventory(manifest, whole, extra) {
  const expected=demoJobs(), version=whole ? (extra ? EXTRA_VERSION : VERSION) : BASE;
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
    if (extra) checkExtraRecord(record);
    else checkSix(record.replacements);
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

function inventory(manifest,whole) { return validateInventory(manifest,whole,false); }
function inventoryExtra(manifest) { return validateInventory(manifest,true,true); }

function readWav(audio,row) {
  const bytes=readBytes(path.join(audio,audioFileName(row)));
  const info=audioInfo(bytes,"wav");
  if (info.rate!==24000 || info.channels!==1 || info.durationMs!==row.durationMs || digest(bytes)!==row.sha256) {
    throw new Error("示範 WAV 音訊摘要、格式或時長不符。");
  }
  return bytes;
}

function readWhole(folder,extra) {
  physical(folder);
  physical(path.join(folder,"audio"));
  const bytes=readBytes(path.join(folder,"manifest.json"),8*1024*1024);
  if (digest(bytes)!==readBytes(path.join(folder,"synthetic.only"),64).toString("ascii")) {
    throw new Error("全句示範索引已改動。");
  }
  const manifest=JSON.parse(bytes.toString("utf8"));
  return {manifest,takes:validateInventory(manifest,true,extra)};
}

function preflight(source,extra) {
  const folder=folderFor(source,undefined,extra);
  const {manifest,takes}=readWhole(folder,extra);
  for (const row of takes.values()) readWav(path.join(folder,"audio"),row);
  return {version:manifest.version,synthetic:true,channel:"roles",roles:manifest.roles.length,
    entries:manifest.entries.length,assets:takes.size,replacements:manifest.whole.replacements.length,
    comparisonId:manifest.whole.comparisonId};
}

function preflightDemoWhole(source=SOURCE) { return preflight(source,false); }
function preflightDemoExtra(source=EXTRA_SOURCE) { return preflight(source,true); }

async function install(cacheDir,{awardsSections,prizes},source,extra) {
  const folder=folderFor(source,checkCache(cacheDir),extra);
  const data={awardsSections,prizes,synthetic:true};
  if (planSignature(buildExpectedClipPlan(data))!==demoJobs().planHash) {
    throw new Error("全句示範只適用於內建虛構名單和三件示範獎品。");
  }
  readWhole(folder,extra);
  // The isolated import checks every actual WAV before switching only roles.
  return createPackStore(cacheDir).importPack(folder,data);
}

async function installDemoWhole(cacheDir,data,source=SOURCE) { return install(cacheDir,data,source,false); }
async function installDemoExtra(cacheDir,data,source=EXTRA_SOURCE) { return install(cacheDir,data,source,true); }

module.exports={VERSION,SOURCE,checkSix,inventory,readWav,preflightDemoWhole,installDemoWhole,
  EXTRA_VERSION,EXTRA_SOURCE,EXTRA_INPUTS,checkTen,inventoryExtra,preflightDemoExtra,installDemoExtra};
