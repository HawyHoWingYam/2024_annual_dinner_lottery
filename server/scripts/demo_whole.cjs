#!/usr/bin/env node
"use strict";

// Explicit, local packaging only. No job directory, cache, model, network
// service, personal script or operator approval is an input to this command.
const fs=require("node:fs");
const path=require("node:path");
const {parseArgs}=require("node:util");
const {digest}=require("../speechPlan");
const {audioFileName,readBytes,reviewToken,stageFolder}=require("../audioPacks");
const {timedSegments}=require("../audioFormat");
const {selectedClips}=require("../voiceCandidate");
const {demoJobs,VERSION:BASE}=require("../testing/demoSpeech");
const {physical}=require("../testing/demoBackup");
const {VERSION,SOURCE,checkSix,inventory,readWav,preflightDemoWhole,
  EXTRA_VERSION,EXTRA_SOURCE,EXTRA_INPUTS,checkTen,inventoryExtra,preflightDemoExtra}=require("../testing/demoWhole");

const root=path.dirname(SOURCE);
const original=path.join(root,BASE);
const inputs={comparison:"expressive-compare-01",selection:"voice-picks-01.json"};
const usage="node server/scripts/demo_whole.cjs build --comparison artifacts/expressive-compare-01 "+
  "--selection artifacts/voice-picks-01.json [--python python] 或 build --extra "+
  "--comparison artifacts/expressive-compare-02 --selection artifacts/voice-picks-02.json "+
  "[--python python] 或 --check [--extra]";

function composePack(baseBytes,choices,python,load,extra) {
  const version=extra ? EXTRA_VERSION : VERSION;
  const comparison=path.join(root,extra ? EXTRA_INPUTS.comparison : inputs.comparison);
  const base=JSON.parse(baseBytes.toString("utf8"));
  const prior=inventory(base,false);
  if (choices?.schema!==1 || typeof choices.comparisonId!=="string" || !/^[a-f0-9]{64}$/.test(choices.comparisonId)) {
    throw new Error("示範全句的選擇格式或比較批次不符。");
  }
  // A selection may also refer to another review workspace. Ignore all
  // workspace fields. Match only the public identities for this version.
  if (extra) checkTen(choices.picks);
  else checkSix(choices.picks);
  const jobs=demoJobs();
  const selected=selectedClips(jobs,choices,comparison,python,load);
  const originals=new Set([...prior.values()].map(row=>row.sha256));
  const replacements=[];
  const entries=jobs.entries.map(row=>{
    const old=prior.get(row.takeId);
    const change=selected.get(row.takeId);
    if (!change) {
      const {ext,sha256,durationMs,segments,timingSource,approval}=old;
      return {...row,ext,sha256,durationMs,segments,timingSource,approval};
    }
    const {voiceId,scene,sha256,durationMs,sourceSha256,jobSha256,seed,anchorSha256,lufs,estimatedTruePeakDb}=change.clip;
    if (originals.has(sha256)) throw new Error("全句錄音不可與原示範音檔重複。");
    const next={...row,ext:"wav",sha256,durationMs,timingSource:"estimated",
      segments:timedSegments(row.spokenText,durationMs)};
    // Schema 1 requires an integrity token even on a synthetic, unreviewed
    // fixture. This is never a review decision or a production receipt.
    next.approval=reviewToken(next);
    replacements.push({takeId:row.takeId,voiceId,scene,personality:row.personality,emotion:row.emotion,
      engine:"VoxCPM2",previousSha256:old.sha256,sha256,durationMs,sourceSha256,jobSha256,
      seed,anchorSha256,lufs,estimatedTruePeakDb});
    return next;
  });
  const manifest={...jobs,version,demoModel:version,reviewStatus:"synthetic-unreviewed",entries,
    whole:{baseVersion:BASE,baseManifestSha256:digest(baseBytes),comparisonId:choices.comparisonId,
      ...(extra ? EXTRA_INPUTS : {}),replacements}};
  const takes=extra ? inventoryExtra(manifest) : inventory(manifest,true);
  return {manifest,prior,takes,selected};
}

function compose(baseBytes,choices,python,load) {
  return composePack(baseBytes,choices,python,load,false);
}
function composeExtra(baseBytes,choices,python,load) {
  return composePack(baseBytes,choices,python,load,true);
}

async function build(options,extra) {
  const source=extra ? EXTRA_SOURCE : SOURCE;
  const files=extra ? EXTRA_INPUTS : inputs;
  const comparison=path.join(root,files.comparison), selection=path.join(root,files.selection);
  if (!options.comparison || !options.selection || path.resolve(options.comparison)!==comparison ||
      path.resolve(options.selection)!==selection) throw new Error(usage);
  if (fs.existsSync(source)) {
    throw new Error("全句示範已存在。請用 --check"+(extra ? " --extra" : "")+" 核對，保留現有版本。");
  }
  physical(root);
  physical(original);
  physical(comparison);
  const input=path.join(original,"audio");
  physical(input);
  const choices=JSON.parse(readBytes(selection,32768).toString("utf8").replace(/^\uFEFF/,""));
  const bytes=readBytes(path.join(original,"manifest.json"),8*1024*1024);
  const {manifest,prior,takes,selected}=composePack(bytes,choices,options.python,undefined,extra);
  return stageFolder(source,async folder=>{
    const audio=path.join(folder,"audio");
    fs.mkdirSync(audio);
    for (const [id,row] of takes) {
      // Check the *entire* baseline, including all replaced files.
      const existing=readWav(input,prior.get(id));
      const content=selected.get(id)?.bytes ?? existing;
      const {sha256,segments,timingSource}=row;
      fs.writeFileSync(path.join(audio,audioFileName(row)),content,{flag:"wx"});
      fs.writeFileSync(path.join(audio,sha256+".segments.json"),
        JSON.stringify({sha256,segments,timingSource}),{flag:"wx"});
    }
    const raw=JSON.stringify(manifest);
    fs.writeFileSync(path.join(folder,"manifest.json"),raw,{flag:"wx"});
    fs.writeFileSync(path.join(folder,"synthetic.only"),digest(raw),{flag:"wx"});
    return {version:manifest.version,synthetic:true,channel:"roles",roles:manifest.roles.length,
      entries:manifest.entries.length,assets:takes.size,replacements:selected.size,comparisonId:choices.comparisonId};
  });
}

async function main(argv) {
  const extra=argv.includes("--extra");
  if (extra) {
    if (argv.indexOf("--extra")!==argv.lastIndexOf("--extra")) throw new Error(usage);
    argv=argv.filter(arg=>arg!=="--extra");
  }
  if (argv.length===1 && argv[0]==="--check") return extra ? preflightDemoExtra() : preflightDemoWhole();
  if (argv[0]!=="build") throw new Error(usage);
  const {values}=parseArgs({args:argv.slice(1),options:{
    comparison:{type:"string"},selection:{type:"string"},python:{type:"string"}
  }});
  return build(values,extra);
}

if (require.main===module) main(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result)))
  .catch(error=>{console.error(error.message); process.exitCode=1;});

module.exports={main,compose,composeExtra};
