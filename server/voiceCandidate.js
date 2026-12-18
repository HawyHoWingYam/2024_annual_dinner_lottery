"use strict";

// Fork a complete review workspace. Never read event CSVs, caches, receipts,
// network resources, speaker samples or live pack pointers in this command.
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {readBytes, stageFolder} = require("./audioPacks");
const {audioInfo} = require("./audioFormat");
const {automaticPhrase} = require("./edgeScripts");
const {digest, performance, planSignature, scriptHash, selectRole, PERSONALITIES, EMOTIONS, SOUNDBOARD_PRESETS} = require("./speechPlan");

const ROOT = path.resolve(__dirname, "../artifacts");
const ID = /^[a-f0-9]{64}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ANCHORED = new Set(["claim_remind","void_redraw"]);
const SCENES = new Set(["countdown","congrats","bonus_hype",...ANCHORED]);
const AUTO = new Set(["auto_open","auto_redraw","auto_multi","auto_single","auto_cover"]);
const KIND = new Map([["lottery-open","opening"],["lottery-redraw","opening"],
                      ["lottery-congrats","congrats"],["award-cover","cover"]]);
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
  const target=path.resolve(folder,file);
  check(inside(path.resolve(folder),target),"輸出路徑無效。");
  const bytes=Buffer.isBuffer(content) ? content : Buffer.from(String(content),"utf8");
  const fd=fs.openSync(target,"wx");
  try {
    for (let offset=0;offset<bytes.length;) {
      const written=fs.writeSync(fd,bytes,offset,bytes.length-offset);
      check(written>0,"寫入失敗。");
      offset+=written;
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function inside(root, file) {
  const relative=path.relative(root,file);
  return relative && !relative.startsWith(".."+path.sep) && relative!==".." && !path.isAbsolute(relative);
}
function localName(name) {
  return typeof name==="string" && name.trim().length>0 && !/[\x00-\x1f]/.test(name) &&
    !/^[\\/]{2}/.test(name.trim()) && !/^(?![a-zA-Z]:[\\/])[a-zA-Z][a-zA-Z0-9+.-]*:/.test(name.trim());
}
function assertLocalPython(python) {
  check(localName(python) && !python.trim().startsWith("-"),"請選用本機 Python。");
}
function local(root,name,output=false) {
  check(localName(name),"請使用本機路徑。");
  const base=path.resolve(root), target=path.resolve(name);
  const existing=output ? path.dirname(target) : target;
  check(inside(base,target),"請在本機 artifacts 內使用獨立的工作目錄或清單。");
  const stat=fs.lstatSync(existing,{throwIfNoEntry:false});
  check(stat,"工作目錄或清單不存在。");
  check(!stat.isSymbolicLink() && !path.relative(existing,fs.realpathSync(existing)),
    "工作目錄不可包含連結。");
  if (output) check(!fs.lstatSync(target,{throwIfNoEntry:false}),"輸出已存在，請另選新目錄。");
  return target;
}

// Verify the original snapshot without consulting an event or regenerating
// names. The existing build step still checks the actual data when authorised.
function validateWork(jobs) {
  check(jobs && typeof jobs==="object" && !Array.isArray(jobs) && jobs.schema===1 && jobs.channel==="roles" && jobs.style==="edge-beats" &&
    jobs.model==="edge-beats-1" && !jobs.pilot && !jobs.publicOnly && !jobs.synthetic && !jobs.candidate &&
    typeof jobs.version==="string" && VERSION.test(jobs.version) && HEX(jobs.planHash) &&
    !["approved","flags","history","review","reviewScopes","scopes","renderProvenance","renderId"].some(key=>Object.hasOwn(jobs,key)) &&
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

// Several prizes can use one public recording. Require an explicit count and
// prove that every use of that take is the same fixed line and role.
function sharedTarget(jobs,pick,role,opening) {
  check((opening ? pick.scene==="auto_open" : role.personality==="lively" && role.emotion==="excited") &&
        Number.isSafeInteger(pick.useCount) && pick.useCount>0,
        "除獨立開獎試音外，自動對白限元氣、興奮。請填寫全部共用位置數目。");
  const rows=jobs.entries.filter(row=>sameRole(row,role) &&
    automaticPhrase({kind:KIND.get(row.category),clipKey:row.key},row.spokenText)===pick.scene);
  const first=rows[0];
  check(rows.length===pick.useCount && rows.every(row=>row.takeId===first.takeId &&
        row.spokenText===first.spokenText && row.category===first.category) &&
        jobs.entries.filter(row=>row.takeId===first.takeId).length===rows.length,
        "共用數目、原稿或用途已改變，請重新核對公開對白。");
  return first;
}

function target(jobs,pick,automatic=false,opening=false) {
  const role=selectRole(pick);
  check(sameRole(role,pick) && ["female_lively","male_host"].includes(role.voiceId) &&
        (automatic ? AUTO : SCENES).has(pick.scene) && HEX(pick.sha256),"請明確指定聲線、性格、情緒、公開場景及配平音檔摘要。");
  if (automatic) return sharedTarget(jobs,pick,role,opening);
  const key="soundboard_"+pick.scene;
  const matches=jobs.entries.filter(row=>row.key===key && sameRole(row,role));
  const row=matches[0], text=SOUNDBOARD_PRESETS.find(c=>c.id===pick.scene).text;
  check(matches.length===1 && row.category==="soundboard" && row.text===text && row.spokenText===text &&
    jobs.entries.filter(r=>r.takeId===row.takeId).length===1,"配搭不存在、原稿不一致或錄音有其他共用位置。");
  return row;
}

function loadVerified(comparison,request,python="python") {
  assertLocalPython(python);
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

// Python rechecks all sources against this fixed public page. It receives
// neither the selected schedule nor any private path.
function loadAutomatic(python="python") {
  assertLocalPython(python);
  try {
    const data=execFileSync(python,["-B","-X","utf8",path.join(__dirname,"scripts/delivery_lab.py"),
      "--export-automatic"],{encoding:"utf8",windowsHide:true,timeout:120000,maxBuffer:20*1024*1024,
                             stdio:["ignore","pipe","pipe"]});
    return JSON.parse(data);
  } catch (error) {
    throw new Error("未能核對自動主持試音。" + (error.stderr ? String(error.stderr).trim().slice(-400) : ""));
  }
}

function loadOpening(folder,python="python") {
  assertLocalPython(python);
  try {
    // Only the selected public comparison directory leaves this process.
    const raw=execFileSync(python,["-B","-X","utf8",path.join(__dirname,"scripts/opening_compare.py"),
      "--export",folder],{encoding:"utf8",windowsHide:true,timeout:120000,maxBuffer:48*1024*1024,
                           stdio:["ignore","pipe","pipe"]});
    return JSON.parse(raw);
  } catch (error) {
    throw new Error("未能核對開獎試音。" + (error.stderr ? String(error.stderr).trim().slice(-400) : ""));
  }
}

// Recheck the source split when opening a previously created workspace too.
// The ten shared comparisons never admit a second personality by implication.
function sourceGroups(record,items) {
  const manual=[], autoPicks=[], readings=[];
  for (const item of items) {
    if (item.from==="opening" && item.scene==="auto_open") readings.push(item);
    else {
      check(item.from===undefined,"候選來源紀錄不符。");
      (AUTO.has(item.scene) ? autoPicks : manual).push(item);
    }
  }
  check(items.length>0 && manual.length+autoPicks.length<=24 && readings.length<=70 &&
        record.schema===(readings.length ? 3 : autoPicks.length ? 2 : 1) &&
        (readings.length ? HEX(record.openingId) : record.openingId===undefined) &&
        (autoPicks.length ? HEX(record.automaticId) : record.automaticId===undefined) &&
        (manual.length ? HEX(record.comparisonId) : record.comparisonId===null),
        "全句候選來源紀錄不完整。");
  return {manual,autoPicks,readings};
}

function validateClip(clip) {
  check(HEX(clip.sha256) && HEX(clip.sourceSha256) && HEX(clip.jobSha256) &&
    (HEX(clip.anchorSha256) || (clip.anchorSha256===null && !ANCHORED.has(clip.scene) && !AUTO.has(clip.scene))) &&
    (!AUTO.has(clip.scene) || HEX(clip.batchSha256)) &&
    Number.isSafeInteger(clip.seed) && clip.seed>=0 && clip.seed<=2147483647 &&
    Number.isInteger(clip.durationMs) && clip.durationMs>=450 && clip.durationMs<=20000 &&
    Number.isFinite(clip.estimatedTruePeakDb) && clip.estimatedTruePeakDb<=-1.5 &&
    Number.isFinite(clip.lufs) && clip.lufs<=-22.9,"試音來源、音量或時長未通過核對。");
}

// Registration is limited to production-side reads of a candidate. Retain
// both old and new digests, so swapping complete files is still detectable.
function register(jobs,byTake,byHash,remember) {
  const record=jobs.candidate;
  check(record && typeof record==="object" && !Array.isArray(record),"全句候選來源紀錄不完整。");
  const {checksum,...body}=record;
  check(!Object.hasOwn(jobs,"renderProvenance") && !Object.hasOwn(jobs,"renderId") &&
    typeof record.version==="string" && VERSION.test(record.version) && record.version===jobs.version &&
    typeof record.baseVersion==="string" && VERSION.test(record.baseVersion) &&
    record.baseVersion.toLowerCase()!==jobs.version.toLowerCase(),"全句候選來源紀錄不完整。");
  check([1,2,3].includes(record.schema) && record.planHash===jobs.planHash &&
    checksum===digest(JSON.stringify(body)) &&
    Array.isArray(record.replacements) && record.replacements.length>0,"全句候選來源紀錄不完整。");
  sourceGroups(record,record.replacements);
  check(new Set(record.replacements.map(r=>r.sourceSha256)).size===record.replacements.length,
    "全句候選來源紀錄不完整。");
  const seenTakes=new Set(), seenSha=new Set();
  for (const item of record.replacements) {
    check(!seenTakes.has(item.takeId) && !seenSha.has(item.sha256) && item.previousSha256!==item.sha256,
      "全句候選錄音重複或未變更。");
    seenTakes.add(item.takeId);
    seenSha.add(item.sha256);
    validateClip(item);
    const row=target(jobs,item,AUTO.has(item.scene),item.from==="opening");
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
function selectedClips(jobs,choices,comparison,python,load=loadVerified,automatic=false,opening=false) {
  const rows=choices.picks.map(pick=>target(jobs,pick,automatic,opening));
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
    check(typeof clip.audio==="string" && clip.audio.length>0,"錄音編碼無效。");
    const bytes=Buffer.from(clip.audio,"base64");
    check(bytes.toString("base64")===clip.audio,"錄音編碼無效。");
    const info=audioInfo(bytes,"wav");
    check((!opening || sameRole(clip,row)) && clip.voiceId===row.voiceId && clip.scene===pick.scene &&
      clip.text===row.spokenText &&
      clip.sha256===pick.sha256 && digest(bytes)===clip.sha256 && info.durationMs===clip.durationMs &&
      info.rate===24000 && info.channels===1,"配平音檔、原稿或聲線不符。");
    selected.set(row.takeId,{bytes,clip,...(automatic ? {useCount:choices.picks[i].useCount} : {}),
      ...(opening ? {from:"opening"} : {})});
  });
  return selected;
}

function openingChoices(jobs,picks,openingId,folder,python,readOpening) {
  check(digest(readBytes(path.join(folder,"index.html"),48*1024*1024))===openingId,
        "開獎試音頁已改變。");
  const reply=readOpening(folder,python);
  const expected=new Set(["female_lively","male_host"].flatMap(voiceId=>PERSONALITIES.flatMap(p=>
    EMOTIONS.map(e=>roleKey({voiceId,personality:p.id,emotion:e.id})))));
  check(reply.comparisonId===openingId && HEX(reply.batchSha256) && reply.count===expected.size &&
        Array.isArray(reply.clips) && reply.clips.length===expected.size,"請核對完整開獎試音。");
  const index=new Map();
  for (const c of reply.clips) {
    const key=roleKey(c);
    check(expected.delete(key) && c.scene==="auto_open" && c.batchSha256===reply.batchSha256,
          "開獎試音缺漏或配搭重複。");
    index.set(key,c);
  }
  const clips=picks.map(p=>index.get(roleKey(p)));
  return selectedClips(jobs,{picks,comparisonId:openingId},folder,python,
    ()=>({comparisonId:openingId,clips}),true,true);
}

function selectSources(jobs,choices,comparison,automatic,opening,python,load,readAuto,readOpening) {
  const {manual,autoPicks,readings}=sourceGroups(choices,choices.picks);
  check(!!manual.length===!!comparison && !!autoPicks.length===!!automatic && !!readings.length===!!opening,
        "請只指定清單所需的比較頁和相應摘要。");
  const targets=choices.picks.map(p=>target(jobs,p,AUTO.has(p.scene),p.from==="opening"));
  check(new Set(targets.map(r=>r.takeId)).size===targets.length &&
        new Set(choices.picks.map(p=>p.sha256)).size===targets.length,"不可重複選取同一用途或音檔。");
  const chosen=manual.length ? selectedClips(jobs,{...choices,picks:manual},comparison,python,load) : new Map();
  if (autoPicks.length) {
    const index=readBytes(path.join(automatic,"index.html"),32*1024*1024);
    check(digest(index)===choices.automaticId,"自動主持比較頁已改變。");
    const reply=readAuto(python);
    check(reply.comparisonId===choices.automaticId && reply.clips?.length===10,
      "請重新核對自動主持試音及完整製作紀錄。");
    const clips=autoPicks.map(p=>{
      const hits=reply.clips.filter(c=>c.voiceId===p.voiceId && c.scene===p.scene);
      check(hits.length===1,"自動主持對白缺漏或重複。");
      return hits[0];
    });
    const picks={comparisonId:choices.automaticId,picks:autoPicks};
    const checked=selectedClips(jobs,picks,automatic,python,()=>({comparisonId:reply.comparisonId,clips}),true);
    for (const [id,record] of checked) chosen.set(id,record);
  }
  if (readings.length) {
    const checked=openingChoices(jobs,readings,choices.openingId,opening,python,readOpening);
    for (const [id,record] of checked) chosen.set(id,record);
  }
  check(new Set([...chosen.values()].map(item=>item.clip.sourceSha256)).size===chosen.size,
        "不可重複使用同一份全句原錄音。");
  return chosen;
}

async function candidate(options, {root=ROOT, load=loadVerified, readAuto=loadAutomatic, readOpening=loadOpening, stage=stageFolder}={}) {
  const production=require("./voiceProduction");
  root=path.resolve(root);
  const work=local(root,options.work);
  const comparison=options.comparison===undefined ? null : local(root,options.comparison);
  const autoDir=options["automatic-comparison"];
  const automatic=autoDir===undefined ? null : local(root,autoDir);
  check(!automatic || automatic===path.join(root,"delivery-lab-02"),"只接受本機 delivery-lab-02 自動主持試音。");
  const openingDir=options["opening-comparison"];
  const opening=openingDir===undefined ? null : local(root,openingDir);
  check(!opening || (path.dirname(opening)===root && /^opening-lab-[0-9]{2,6}$/.test(path.basename(opening))),
        "只接受本機完整開獎試音目錄。");
  const selection=local(root,options.selection), out=local(root,options.out,true);
  check((path.dirname(out)===root || path.dirname(out)===path.dirname(work)) &&
        ![work,comparison,automatic,opening].some(src=>src && inside(src,out)) && path.extname(selection)===".json" &&
        !fs.lstatSync(path.join(work,"manifest.json"),{throwIfNoEntry:false}),"請另開獨立候選目錄，並指定原始工作及 JSON 選擇清單。");
  const choices=json(selection,32768), jobs=json(path.join(work,"jobs.json"));
  validateWork(jobs);
  check(typeof options.version==="string" && VERSION.test(options.version) &&
    options.version.toLowerCase()!==jobs.version.toLowerCase(),
    "請指定不同的新版本。");
  check(choices && typeof choices==="object" && !Array.isArray(choices) &&
    choices.baseVersion===jobs.version && choices.planHash===jobs.planHash &&
    Array.isArray(choices.picks) && choices.picks.length>0 &&
    choices.picks.length<=94,"底稿版本、排程摘要、試音批次或數量不符。");
  const selected=selectSources(jobs,choices,comparison,automatic,opening,options.python,load,readAuto,readOpening);

  const reader=production.takeReader(work,jobs);
  let stagingDir=null;
  async function writeCandidate(folder) {
    stagingDir=folder;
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
        ...(replacement.useCount ? {useCount:replacement.useCount,batchSha256:clip.batchSha256} : {}),
        ...(replacement.from ? {from:replacement.from} : {}),
        engine:"VoxCPM2",sha256:clip.sha256,sourceSha256:clip.sourceSha256,jobSha256:clip.jobSha256,
        anchorSha256:clip.anchorSha256,seed:clip.seed,durationMs:clip.durationMs,lufs:clip.lufs,
        previousLufs:original.measured.lufs ?? null,estimatedTruePeakDb:clip.estimatedTruePeakDb});
    }
    const source={comparisonId:choices.comparisonId,...(automatic ? {automaticId:choices.automaticId} : {}),
      ...(opening ? {openingId:choices.openingId} : {})};
    const ledger={schema:choices.schema,baseVersion:jobs.version,version:options.version,planHash:jobs.planHash,
      ...source,replacements};
    const next={...jobs,version:options.version,candidate:{...ledger,checksum:digest(JSON.stringify(ledger))}};
    delete next.renderProvenance;
    delete next.renderId;
    write(folder,"jobs.json",JSON.stringify(next));
    write(folder,"metrics.json",JSON.stringify(reader.metrics));
    const report=production.coverage({work:folder});
    check(report.totals.unavailable===0 && report.totals.approved===0 &&
          report.roles.every(role=>role.readyForReview),"候選覆蓋不完整。");
    const sourceWarning=Object.hasOwn(report,"sourceWarning") ? report.sourceWarning :
      (report.sourceChecked ? null : "live-data-not-supplied");
    const coverageReport=Object.hasOwn(report,"sourceWarning") ? report : {...report,sourceWarning};
    write(folder,"coverage.json",JSON.stringify(coverageReport,null,2));
    production.review({work:folder,out:path.join(folder,"review-scoped.html")});
    return {version:next.version,baseVersion:jobs.version,planHash:next.planHash,...source,
      sourceChecked:Boolean(coverageReport.sourceChecked),sourceWarning,
      pending:report.totals.pending,changed:replacements.length,review:"review-scoped.html",
      selected:replacements.map(({takeId,voiceId,personality,emotion,scene,lufs,previousLufs,useCount})=>
        ({takeId,voiceId,personality,emotion,scene,lufs,previousLufs,...(useCount ? {useCount} : {})}))};
  }
  try {
    return await stage(out,writeCandidate);
  } catch (error) {
    if (stagingDir && path.dirname(stagingDir)===path.dirname(out) && stagingDir!==out &&
        /^\.audio-staging-.+/.test(path.basename(stagingDir)) &&
        fs.lstatSync(stagingDir,{throwIfNoEntry:false})) {
      fs.rmSync(stagingDir,{recursive:true,force:true,maxRetries:5,retryDelay:50});
    }
    throw error;
  }
}

module.exports = {candidate,register,selectedClips,loadAutomatic,loadOpening};
