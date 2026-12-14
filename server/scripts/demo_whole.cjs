#!/usr/bin/env node
"use strict";

// Explicit, local packaging only. No job directory, cache, model, network
// service, personal script or operator approval is an input to this command.
const fs=require("node:fs");
const path=require("node:path");
const {parseArgs}=require("node:util");
const {digest}=require("../speechPlan");
const {audioFileName,readBytes,reviewToken,stageFolder}=require("../audioPacks");
const {timedSegments,audioInfo}=require("../audioFormat");
const {selectedClips,loadAutomatic}=require("../voiceCandidate");
const {demoJobs,VERSION:BASE}=require("../testing/demoSpeech");
const {physical}=require("../testing/demoBackup");
const {VERSION,SOURCE,checkSix,inventory,readWav,preflightDemoWhole,
  EXTRA_VERSION,EXTRA_SOURCE,EXTRA_INPUTS,checkTen,inventoryExtra,preflightDemoExtra,
  AUTO_VERSION,AUTO_SOURCE,AUTO_COMPARISON,automaticUses,inventoryAutomatic,preflightDemoAutomatic}=require("../testing/demoWhole");

const root=path.dirname(SOURCE);
const original=path.join(root,BASE);
const inputs={comparison:"expressive-compare-01",selection:"voice-picks-01.json"};
const usage="node server/scripts/demo_whole.cjs build --comparison artifacts/expressive-compare-01 "+
  "--selection artifacts/voice-picks-01.json [--python python] 或 build --extra "+
  "--comparison artifacts/expressive-compare-02 --selection artifacts/voice-picks-02.json "+
  "[--python python] 或 build --auto --comparison artifacts/delivery-lab-02 [--python python] 或 --check [--extra 或 --auto]";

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

// Unlike a soundboard card, each automatic line covers several prize or
// award keys. Match on both voice and scene, then replace the complete group.
function composeAutomatic(baseBytes,reply,originalBytes) {
  const base=JSON.parse(baseBytes.toString("utf8"));
  const prior=inventoryExtra(base);
  // Re-open v1 only during production of this synthetic pack. A consistent
  // v2 plus its own checksums cannot prove that a name was not exchanged.
  if (!Buffer.isBuffer(originalBytes) || digest(originalBytes)!==base.whole.baseManifestSha256) {
    throw new Error("十句版與原粵語示範來源不符。");
  }
  const originalTakes=inventory(JSON.parse(originalBytes.toString("utf8")),false);
  const changed=new Map(base.whole.replacements.map(p=>[p.takeId,p.previousSha256]));
  for (const [takeId,row] of prior) {
    const source=originalTakes.get(takeId);
    if (!source || (changed.has(takeId)
        ? source.sha256!==changed.get(takeId)
        : source.approval!==row.approval || source.sha256!==row.sha256 ||
          source.durationMs!==row.durationMs || source.timingSource!==row.timingSource ||
          JSON.stringify(source.segments)!==JSON.stringify(row.segments))) {
      throw new Error("十句版的原始錄音、讀名或時間軸已改動。");
    }
  }
  const groups=automaticUses(base.entries);
  if (!/^[a-f0-9]{64}$/.test(reply?.comparisonId) || !Array.isArray(reply.clips) ||
      reply.clips.length!==groups.size) throw new Error("自動主持比較頁或十組全句不齊。");
  const selected=new Map(), replacements=[];
  for (const clip of reply.clips) {
    const key=clip?.voiceId+"/"+clip?.scene;
    const group=groups.get(key);
    if (!group || clip.text!==group.row.spokenText || typeof clip.audio!=="string") {
      throw new Error("自動主持錄音的角色、用途或共用稿件不符。");
    }
    const bytes=Buffer.from(clip.audio,"base64"), info=audioInfo(bytes,"wav");
    if (bytes.toString("base64")!==clip.audio || digest(bytes)!==clip.sha256 ||
        info.rate!==24000 || info.channels!==1 || Math.abs(info.durationMs-clip.durationMs)>1 ||
        info.durationMs<450 || info.durationMs>20000 || !Number.isSafeInteger(clip.durationMs)) {
      throw new Error("自動主持全句音檔或時長不符。");
    }
    const {takeId,voiceId,personality,emotion,sha256:previousSha256}=group.row;
    const {scene,sha256,sourceSha256,jobSha256,batchSha256,seed,anchorSha256,lufs,estimatedTruePeakDb}=clip;
    const pick={takeId,voiceId,personality,emotion,scene,keys:group.keys,engine:"VoxCPM2",
      previousSha256,sha256,durationMs:info.durationMs,sourceSha256,jobSha256,batchSha256,
      seed,anchorSha256,lufs,estimatedTruePeakDb};
    replacements.push(pick);
    selected.set(takeId,{bytes,clip:pick});
    groups.delete(key);
  }
  const entries=base.entries.map(row=>{
    const change=selected.get(row.takeId);
    if (!change) return row;
    const {sha256,durationMs}=change.clip;
    const next={...row,sha256,durationMs,timingSource:"estimated",segments:timedSegments(row.spokenText,durationMs)};
    // Integrity token for a synthetic package, never a listener's approval.
    return {...next,approval:reviewToken(next)};
  });
  const manifest={...base,version:AUTO_VERSION,demoModel:AUTO_VERSION,entries,
    automatic:{baseVersion:EXTRA_VERSION,baseManifestSha256:digest(baseBytes),comparison:AUTO_COMPARISON,
      comparisonId:reply.comparisonId,replacements}};
  return {manifest,prior,takes:inventoryAutomatic(manifest),selected};
}

async function buildAutomatic(python) {
  if (fs.existsSync(AUTO_SOURCE)) throw new Error("示範已存在。請用 --check --auto 核對。");
  physical(root);
  physical(EXTRA_SOURCE);
  const input=path.join(EXTRA_SOURCE,"audio");
  physical(input);
  const bytes=readBytes(path.join(EXTRA_SOURCE,"manifest.json"),8*1024*1024);
  if (digest(bytes)!==readBytes(path.join(EXTRA_SOURCE,"synthetic.only"),64).toString("ascii")) {
    throw new Error("十句示範索引已改動。");
  }
  physical(original);
  physical(path.join(root,AUTO_COMPARISON));
  const base=readBytes(path.join(original,"manifest.json"),8*1024*1024);
  // Same fixed, synthetic edition as expressive_challenge.MANIFESTS.
  if (digest(base)!=="e46a57bda9b84422a32c59af9216459834cc98672b468575d85ca2e0d74bc06a") {
    throw new Error("只可用指定的原粵語示範建立自動主持版本。");
  }
  const reply=loadAutomatic(python);
  const page=readBytes(path.join(root,AUTO_COMPARISON,"index.html"),32*1024*1024);
  if (reply.comparisonId!==digest(page)) throw new Error("自動主持比較頁與試音批次不同。");
  return writePack(AUTO_SOURCE,input,composeAutomatic(bytes,reply,base));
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
  return writePack(source,input,composePack(bytes,choices,options.python,undefined,extra));
}

async function writePack(source,input,{manifest,prior,takes,selected}) {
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
      entries:manifest.entries.length,assets:takes.size,replacements:manifest.whole.replacements.length+
        (manifest.automatic?.replacements.length || 0),comparisonId:manifest.whole.comparisonId,
      ...(manifest.automatic ? {comparison:AUTO_COMPARISON,automaticId:manifest.automatic.comparisonId} : {})};
  });
}

async function main(argv) {
  if (argv.includes("--auto")) {
    if (argv[1]!=="--auto") throw new Error(usage);
    if (argv.length===2 && argv[0]==="--check") return preflightDemoAutomatic();
    if (argv[0]!=="build" || argv[2]!=="--comparison" || !argv[3] ||
        path.resolve(argv[3])!==path.join(root,AUTO_COMPARISON) || !(argv.length===4 ||
          (argv.length===6 && argv[4]==="--python" && argv[5].trim() && !argv[5].startsWith("-") &&
           !/^[\\/]{2}|^[a-z]+:\/\//i.test(argv[5])))) throw new Error(usage);
    return buildAutomatic(argv[5]);
  }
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

module.exports={main,compose,composeExtra,composeAutomatic};
