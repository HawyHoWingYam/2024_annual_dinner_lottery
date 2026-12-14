"use strict";

// Fork a complete review workspace. Never read event CSVs, caches, receipts,
// network resources, speaker samples or live pack pointers in this command.
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {readBytes, stageFolder} = require("./audioPacks");
const {audioInfo} = require("./audioFormat");
const {digest, performance, planSignature, scriptHash, selectRole, SOUNDBOARD_PRESETS} = require("./speechPlan");

const ROOT = path.resolve(__dirname, "../artifacts");
const ID = /^[a-f0-9]{64}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ANCHORED = new Set(["claim_remind","void_redraw"]);
const SCENES = new Set(["countdown","congrats","bonus_hype",...ANCHORED]);
const HEX = value => typeof value==="string" && ID.test(value);
const sameRole = (a,b) => a.voiceId===b.voiceId && a.personality===b.personality && a.emotion===b.emotion;
const roleKey = r => [r.voiceId,r.personality,r.emotion].join("/");

function check(ok,message="全句試音來源或目標不符。") {
  if (!ok) throw new Error(message);
}
function json(file,limit=64*1024*1024) {
  return JSON.parse(readBytes(file,limit).toString("utf8").replace(/^\uFEFF/,""));
}
function write(folder,file,content) {
  fs.writeFileSync(path.join(folder,file),content,{flag:"wx"});
}
function inside(root, file) {
  const relative=path.relative(root,file);
  return relative && !relative.startsWith(".."+path.sep) && relative!==".." && !path.isAbsolute(relative);
}
function local(root,name,output=false) {
  check(typeof name==="string" && name && !/^(\\\\|\/\/)/.test(name),"請使用本機路徑。");
  const target=path.resolve(name), existing=output ? path.dirname(target) : target;
  check(inside(root,target),"請在本機 artifacts 內使用獨立的工作目錄或清單。");
  check(!path.relative(existing,fs.realpathSync(existing)) && !fs.lstatSync(existing).isSymbolicLink(),
    "工作目錄不可包含連結。");
  if (output) check(!fs.existsSync(target),"輸出已存在，請另選新目錄。");
  return target;
}

// Verify the original snapshot without consulting an event or regenerating
// names. The existing build step still checks the actual data when authorised.
function validateWork(jobs) {
  check(jobs.schema===1 && jobs.channel==="roles" && jobs.style==="edge-beats" &&
    jobs.model==="edge-beats-1" && !jobs.pilot && !jobs.publicOnly && !jobs.synthetic && !jobs.candidate &&
    typeof jobs.version==="string" && VERSION.test(jobs.version) && HEX(jobs.planHash) &&
    !["approved","flags","history","review","reviewScopes","scopes"].some(key=>Object.hasOwn(jobs,key)) &&
    Array.isArray(jobs.roles) && jobs.roles.length &&
    Array.isArray(jobs.entries), "只接受完整的原始節奏版角色工作，不能以試音、備援或候選工作為底稿。");
  const roles=new Set(jobs.roles.map(r=>roleKey(selectRole(r))));
  check(roles.size===jobs.roles.length,"角色索引不完整。");
  const voices=new Set(jobs.roles.map(r=>r.voiceId));
  const byKey=new Map();
  for (const row of jobs.entries) {
    const name=row.category==="award-winner";
    const identity=name ? row.voiceId : roleKey(row);
    const delivery=performance(row,row,jobs.channel,jobs.style);
    const hash=scriptHash(row.text,row.pronunciation);
    const takeId=digest(JSON.stringify([jobs.schema,jobs.channel,jobs.model,name?hash:"",delivery]));
    check((name?voices:roles).has(identity) && !row.approval && !row.sha256 &&
          row.takeId===takeId && row.scriptHash===hash && Object.keys(delivery).every(k=>row[k]===delivery[k]),
          "稿件、身份或角色設定已變動。");
    if (!byKey.has(row.key)) byKey.set(row.key,{row,seen:new Set()});
    const group=byKey.get(row.key);
    check(group.row.scriptHash===hash && group.row.category===row.category && !group.seen.has(identity),
      "工作表有重複或衝突用途。");
    group.seen.add(identity);
  }
  const plan=[...byKey.values()];
  check(plan.every(({row,seen})=>seen.size===(row.category==="award-winner" ? voices : roles).size) &&
        planSignature(plan.map(g=>g.row))===jobs.planHash,"工作表缺少用途或配搭。");
}

function target(jobs,pick) {
  const role=selectRole(pick);
  check(sameRole(role,pick) && ["female_lively","male_host"].includes(role.voiceId) &&
        SCENES.has(pick.scene) && HEX(pick.sha256),"請明確指定聲線、性格、情緒、公開場景及配平音檔摘要。");
  const key="soundboard_"+pick.scene;
  const matches=jobs.entries.filter(row=>row.key===key && sameRole(row,role));
  const row=matches[0], text=SOUNDBOARD_PRESETS.find(c=>c.id===pick.scene).text;
  check(matches.length===1 && row.category==="soundboard" && row.text===text && row.spokenText===text &&
    jobs.entries.filter(r=>r.takeId===row.takeId).length===1,"配搭不存在、原稿不一致或錄音有其他共用位置。");
  return row;
}

function loadVerified(comparison,request,python="python") {
  check(python && !/^(\\\\|\/\/)/.test(python),"請選用本機 Python。");
  try {
    const data=execFileSync(python,["-B","-X","utf8",path.join(__dirname,"scripts/expressive_compare.py"),
      "--verify",comparison,"--candidate-audio"],{
      input:JSON.stringify(request),encoding:"utf8",maxBuffer:32*1024*1024,timeout:120000,
      windowsHide:true,stdio:["pipe","pipe","pipe"]
    });
    return JSON.parse(data);
  } catch (error) {
    throw new Error("未能核對比較頁及全句錄音，請檢查本機 Python 及試音摘要。"+
      (error.stderr ? String(error.stderr).trim().slice(-400) : ""));
  }
}

function validateClip(clip) {
  check(HEX(clip.sha256) && HEX(clip.sourceSha256) && HEX(clip.jobSha256) &&
    (HEX(clip.anchorSha256) || (clip.anchorSha256===null && !ANCHORED.has(clip.scene))) &&
    Number.isSafeInteger(clip.seed) && clip.seed>=0 && clip.seed<=2147483647 &&
    Number.isInteger(clip.durationMs) && clip.durationMs>=450 && clip.durationMs<=20000 &&
    Number.isFinite(clip.estimatedTruePeakDb) && clip.estimatedTruePeakDb<=-1.5 &&
    Number.isFinite(clip.lufs) && clip.lufs<=-22.9,"試音來源、音量或時長未通過核對。");
}

// Registration is limited to production-side reads of a candidate. Retain
// both old and new digests, so swapping complete files is still detectable.
function register(jobs,byTake,byHash,remember) {
  const record=jobs.candidate;
  const {checksum,...body}=record;
  check(record.schema===1 && record.version===jobs.version && record.planHash===jobs.planHash &&
    HEX(record.comparisonId) && checksum===digest(JSON.stringify(body)) &&
    Array.isArray(record.replacements) && record.replacements.length>0,"全句候選來源紀錄不完整。");
  for (const item of record.replacements) {
    validateClip(item);
    const row=target(jobs,item);
    const old=byTake.get(item.takeId);
    check(old && !old.previousSha256 && old.sha256===item.previousSha256 &&
      old.voiceId===item.voiceId && item.takeId===row.takeId && !byHash.has(item.sha256),
      "全句候選身份或舊錄音摘要不符。");
    remember(item);
  }
}

// Shared offline verification for an already checked selection. Callers own
// the source policy: production workspaces and synthetic rehearsals must
// never open one another's jobs, recordings or review receipts.
function selectedClips(jobs,choices,comparison,python,load=loadVerified) {
  const rows=choices.picks.map(pick=>target(jobs,pick));
  check(new Set(rows.map(r=>r.takeId)).size===rows.length &&
        new Set(choices.picks.map(p=>p.sha256)).size===rows.length,"不可重複選取同一用途或音檔。");
  // Only public identifiers go to Python. Never pass the private work path,
  // reviewer comments, scripts, or even the full selection file.
  const picks=choices.picks.map(({voiceId,scene,sha256})=>({voiceId,scene,sha256}));
  const verified=load(comparison,{comparisonId:choices.comparisonId,picks},python);
  check(verified.comparisonId===choices.comparisonId && verified.clips.length===rows.length);
  check(new Set(verified.clips.map(c=>c.sourceSha256)).size===rows.length,"不可重複使用同一份全句原錄音。");
  const selected=new Map();
  rows.forEach((row,i)=>{
    const clip=verified.clips[i], pick=picks[i];
    validateClip(clip);
    const bytes=Buffer.from(clip.audio,"base64");
    const info=audioInfo(bytes,"wav");
    check(clip.voiceId===row.voiceId && clip.scene===pick.scene && clip.text===row.spokenText &&
      clip.sha256===pick.sha256 && digest(bytes)===clip.sha256 && info.durationMs===clip.durationMs &&
      info.rate===24000 && info.channels===1,"配平音檔、原稿或聲線不符。");
    selected.set(row.takeId,{bytes,clip});
  });
  return selected;
}

async function candidate(options, {root=ROOT, load=loadVerified}={}) {
  const production=require("./voiceProduction");
  const work=local(root,options.work), comparison=local(root,options.comparison);
  const selection=local(root,options.selection), out=local(root,options.out,true);
  check((path.dirname(out)===root || path.dirname(out)===path.dirname(work)) &&
        !inside(work,out) && !inside(comparison,out) && path.extname(selection)===".json" &&
        !fs.existsSync(path.join(work,"manifest.json")),"請另開獨立候選目錄，並指定原始工作及 JSON 選擇清單。");
  const choices=json(selection,32768), jobs=json(path.join(work,"jobs.json"));
  validateWork(jobs);
  check(typeof options.version==="string" && VERSION.test(options.version) &&
    options.version.toLowerCase()!==jobs.version.toLowerCase(),
    "請指定不同的新版本。");
  check(choices.schema===1 && choices.baseVersion===jobs.version && choices.planHash===jobs.planHash &&
    HEX(choices.comparisonId) && Array.isArray(choices.picks) && choices.picks.length>0 &&
    choices.picks.length<=24,"底稿版本、排程摘要、試音批次或數量不符。");
  const selected=selectedClips(jobs,choices,comparison,options.python,load);

  const reader=production.takeReader(work,jobs);
  return stageFolder(out,async folder=>{
    const takes=path.join(folder,"takes");
    fs.mkdirSync(takes);
    const replacements=[];
    for (const row of production.uniqueTakes(jobs.entries)) {
      const original=reader.read(row), replacement=selected.get(row.takeId);
      const {ext,sha256,timingSource}=original.metadata;
      if (!replacement) {
        write(takes,row.takeId+"."+ext,original.bytes);
        if (timingSource!=="estimated") {
          const timing=row.takeId+".segments.json";
          write(takes,timing,readBytes(path.join(work,"takes",timing)));
        }
        continue;
      }
      check(original.measured && !original.replacement,"指定原錄音缺少相符的來源摘要，請先核對原工作。");
      const {clip,bytes}=replacement;
      write(takes,row.takeId+".wav",bytes); // No stale sidecar. readTake computes fresh estimated timings.
      replacements.push({takeId:row.takeId,...selectRole(row),scene:clip.scene,previousSha256:sha256,
        engine:"VoxCPM2",sha256:clip.sha256,sourceSha256:clip.sourceSha256,jobSha256:clip.jobSha256,
        anchorSha256:clip.anchorSha256,seed:clip.seed,durationMs:clip.durationMs,lufs:clip.lufs,
        previousLufs:original.measured.lufs ?? null,estimatedTruePeakDb:clip.estimatedTruePeakDb});
    }
    const ledger={schema:1,baseVersion:jobs.version,version:options.version,planHash:jobs.planHash,
      comparisonId:choices.comparisonId,replacements};
    const next={...jobs,version:options.version,candidate:{...ledger,checksum:digest(JSON.stringify(ledger))}};
    write(folder,"jobs.json",JSON.stringify(next));
    write(folder,"metrics.json",JSON.stringify(reader.metrics));
    const report=production.coverage({work:folder});
    check(report.totals.unavailable===0 && report.totals.approved===0 &&
          report.roles.every(role=>role.readyForReview),"候選覆蓋不完整。");
    write(folder,"coverage.json",JSON.stringify(report,null,2));
    production.review({work:folder,out:path.join(folder,"review-scoped.html")});
    return {version:next.version,baseVersion:jobs.version,planHash:next.planHash,comparisonId:choices.comparisonId,
      pending:report.totals.pending,changed:replacements.length,review:"review-scoped.html",
      selected:replacements.map(({takeId,voiceId,personality,emotion,scene,lufs,previousLufs})=>
        ({takeId,voiceId,personality,emotion,scene,lufs,previousLufs}))};
  });
}

module.exports = {candidate,register,selectedClips};
