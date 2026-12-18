"use strict";

// Offline only. This module recognises the fixed e2e/show-server.cjs fixture,
// never reads CSV, and never imports a speech engine or a production voice pack.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createPackStore, prepareJobs, readBytes} = require("../audioPacks");
const {PERSONALITIES, EMOTIONS, buildExpectedClipPlan, planSignature} = require("../speechPlan");
const {publicCaption, sanitizeNonTieredText} = require("../speechPlan");
const VERSION = "demo-speech-v1";
const VOICES = Object.freeze(["female_lively","male_host"]);

function exampleShow() {
  const names = ["小青","天天","阿星","樂樂","天天","米米","河馬","阿月","可可","豆豆","夏天","Moon"];
  const awardsSections = [{
    sectionId:"A1", title:"同行十二年", subtitle:"一齊出發",
    winners:names.map((name,i)=>({
      name, winnerId:"PRIVATE-"+i, pronunciation:i===10 ? "夏田" : "",
      department:i===8 ? "跨區市場營運及品牌體驗測試部" : "測試"+(i+1)+"組"
    }))
  }];
  for (const count of [1,2,5]) {
    awardsSections.push({
      sectionId:"B"+count, title:"Grand Hyatt 限定紀念", subtitle:"Small World",
      winners:names.slice(0,count).map((name,i)=>({
        name, department:"活動策劃部", winnerId:"NAME-"+count+"-"+i
      }))
    });
  }
  const prizes = ["Grand Hyatt 週末體驗","Small World 系列禮盒","雙人下午茶禮券"]
    .map((itemName,i)=>({prizeId:"P"+(i+1),itemName}));
  return {awardsSections,prizes};
}

function demoJobs() {
  const roles = VOICES.flatMap(voiceId=>PERSONALITIES.flatMap(p=>EMOTIONS.map(e=>({
    voiceId,personality:p.id,emotion:e.id
  }))));
  // The standard validator owns the model ID for edge-beats. Keep its ID
  // intact and distinguish the synthetic pack via its revision and marker.
  const jobs = prepareJobs(exampleShow(),{version:VERSION,channel:"roles",style:"edge-beats",roles});
  return {...jobs, synthetic:true, demoModel:VERSION};
}

function assertNonTieredEntries(entries) {
  function check(text, segment=false) {
    if (typeof text==="string") {
      const pub=segment ? text.replace(/^[\s|/、,，]+|[\s|/、,，]+$/g,"") : publicCaption(text);
      if (sanitizeNonTieredText(pub)===pub && !/\b(?:PRIVATE-\d+|NAME-\d+-\d+)\b/i.test(pub)) return;
    }
    throw new Error("示範對白不可包含分級或內部識別詞彙。");
  }
  for (const entry of entries) {
    check(entry?.text);
    check(entry.spokenText);
    if (Array.isArray(entry.segments)) {
      for (const segment of entry.segments) check(segment?.text,true);
    }
  }
}

function resolvePath(value) {
  if (typeof value!=="string" || !value.trim() || value.includes("\0")) throw new Error("示範路徑無效。");
  return path.resolve(value);
}

function realPath(p) {
  return (fs.realpathSync.native || fs.realpathSync)(p);
}

function samePath(a,b) {
  const left=resolvePath(a), right=resolvePath(b);
  return process.platform==="win32" ? left.toLowerCase()===right.toLowerCase() : left===right;
}

function directory(dir, optional=false) {
  const stat=fs.lstatSync(dir,{throwIfNoEntry:false});
  if (!stat && optional) return;
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error("只接受本機實體資料夾。");
}

// checkCache has already limited root to the original or expanded temp prefix.
// Allow either direction without resolving an untrusted source parent.
function matchesRoot(parent,root) {
  return samePath(parent,root) || samePath(parent,realPath(root)) ||
    samePath(parent,path.join(os.tmpdir(),path.basename(root)));
}

function physicalDir(dir) {
  directory(dir);
  const temp=path.resolve(os.tmpdir());
  const rel=path.relative(temp,dir);
  const underTemp=!path.isAbsolute(rel) && rel!==".." && !rel.startsWith(".."+path.sep);
  const expected=underTemp ? path.join(realPath(temp),rel) : dir;
  if (!samePath(realPath(dir),expected)) throw new Error("只接受本機實體資料夾。");
}

// Preserve a BOM so exact comparisons and JSON.parse reject it.
function decode(bytes) {
  return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
}

function markerMatches(file,expected) {
  try {
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    return stat?.isFile() && !stat.isSymbolicLink() && decode(readBytes(file,64))===expected;
  } catch {
    return false;
  }
}

async function importDemoPack(cacheDir,folder,data) {
  const packs=path.join(cacheDir,"packs");
  const existed=fs.lstatSync(packs,{throwIfNoEntry:false});
  try {
    return await createPackStore(cacheDir).importPack(folder,data);
  } catch (error) {
    // The store owns staging cleanup. Never recursively remove a shared parent.
    if (!existed && fs.lstatSync(packs,{throwIfNoEntry:false})?.isDirectory()) {
      try { fs.rmdirSync(packs); } catch { /* Preserve concurrent writes and the import error. */ }
    }
    throw error;
  }
}

function checkCache(cacheDir) {
  const cache = resolvePath(cacheDir);
  // Windows may expose %TEMP% with an 8.3 user name. createApp has
  // already expanded that name. Permit just those two spellings of the
  // system folder, without following links below it to derive the root.
  const original = path.resolve(os.tmpdir());
  const temp = path.dirname(path.dirname(path.dirname(cache)));
  if (!samePath(temp,original) && !samePath(temp,realPath(original))) {
    throw new Error("示範只可在隔離的 mc-e2e 臨時目錄啟用。");
  }
  const parts = path.relative(temp,cache).split(path.sep);
  if (parts.length!==3 || !/^mc-e2e-[\w-]+$/.test(parts[0]) ||
      parts[1]!=="data" || parts[2]!=="audio_cache") {
    throw new Error("示範只可在隔離的 mc-e2e 臨時目錄啟用。");
  }
  const root = path.join(temp,parts[0]);
  for (const dir of [root,path.dirname(cache),cache]) directory(dir);
  directory(path.join(cache,"packs"),true);
  const isolated = path.join(root,"synthetic.only");
  const marked = path.join(cache,".synthetic-testing");
  if (!samePath(realPath(cache),path.join(realPath(temp),...parts)) ||
      !markerMatches(isolated,"isolated") || !markerMatches(marked,"synthetic")) {
    throw new Error("隔離示範標記不符，請重新建立測試場次。");
  }
  return root;
}

async function installDemo(cacheDir,{awardsSections,prizes},source) {
  const root = checkCache(cacheDir);
  const folder = resolvePath(source);
  const parent=path.dirname(folder);
  if (!samePath(folder,path.resolve(__dirname,"../../artifacts",VERSION)) &&
      !(samePath(folder,path.join(parent,VERSION)) && matchesRoot(parent,root))) {
    throw new Error("只接受專用 demo-speech-v1 試音來源。");
  }
  physicalDir(path.dirname(folder));
  physicalDir(folder);
  const expected = demoJobs();
  const data = {awardsSections,prizes,synthetic:true};
  if (planSignature(buildExpectedClipPlan(data))!==expected.planHash) {
    throw new Error("示範只適用於內建虛構頒獎名單和三件獎品。");
  }
  let manifest;
  try {
    manifest=JSON.parse(decode(readBytes(path.join(folder,"manifest.json"),8*1024*1024)));
  } catch {
    throw new Error("示範音庫標記、角色或版本不符。");
  }
  if (!manifest || manifest.synthetic!==true || manifest.demoModel!==VERSION ||
      manifest.version!==VERSION || manifest.model!==expected.model ||
      manifest.channel!=="roles" || manifest.style!=="edge-beats" ||
      manifest.planHash!==expected.planHash || !Array.isArray(manifest.entries) ||
      manifest.entries.length!==expected.entries.length ||
      manifest.entries.some(row=>row?.ext!=="wav" ||
        row.timingSource!==(row.category==="award-winner" ? "estimated" : "measured")) ||
      new Set(manifest.entries.map(row=>row.sha256)).size!==802 ||
      JSON.stringify(manifest.roles)!==JSON.stringify(expected.roles)) {
    throw new Error("示範音庫標記、角色或版本不符。");
  }
  assertNonTieredEntries(manifest.entries);
  // importPack verifies the actual text, timing, file headers and SHA-256 of
  // each recording before atomically selecting the role layer only.
  return importDemoPack(cacheDir,folder,data);
}

module.exports = {installDemo,exampleShow,demoJobs,checkCache,VERSION,VOICES,assertNonTieredEntries,
  samePath,matchesRoot,resolvePath,physicalDir,decode,markerMatches,importDemoPack};
