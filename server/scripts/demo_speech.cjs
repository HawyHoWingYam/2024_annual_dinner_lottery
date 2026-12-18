#!/usr/bin/env node
"use strict";

// This standalone command is the only network-capable step. The demo server
// never imports it. No CSV, free text, paths or speaker IDs are CLI inputs.
const fs = require("node:fs");
const path = require("node:path");
const {setTimeout: wait} = require("node:timers/promises");
const {VOICE_PROFILES,digest} = require("../speechPlan");
const {audioInfo,timedSegments} = require("../audioFormat");
const {readBytes,stageFolder,validateManifest,reviewToken,audioFileName} = require("../audioPacks");
const {readTake,uniqueTakes} = require("../voiceProduction");
const {demoJobs,exampleShow,VOICES} = require("../testing/demoSpeech");

const ROOT = path.resolve(__dirname,"../../artifacts/demo-speech-v1");
const PUBLIC = path.resolve(__dirname,"../../artifacts/hk-show-review-01/public-70b");
const READINGS = Object.freeze([
  "測試1組，小青！", "測試2組，天天！", "測試3組，阿星！", "測試4組，樂樂！",
  "測試5組，天天！", "測試6組，米米！", "測試7組，河馬！", "測試8組，阿月！",
  "跨區市場營運及品牌體驗測試部，可可！", "測試10組，豆豆！", "測試11組，夏田！", "測試12組，Moon！",
  "活動策劃部，小青！", "活動策劃部，天天！", "活動策劃部，阿星！", "活動策劃部，樂樂！"
]);

function ownDirectory(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  if (!fs.lstatSync(dir).isDirectory() || path.relative(dir,fs.realpathSync(dir))!=="") {
    throw new Error("請使用本機實體資料夾。");
  }
}
function namePath(folder,voice,text) {
  if (!VOICES.includes(voice) || !READINGS.includes(text)) throw new Error("只限固定彩排示例。");
  return path.join(folder,digest(JSON.stringify([voice,text]))+".mp3");
}
function checkName(bytes) {
  const info=audioInfo(bytes,"mp3");
  if (info.rate!==24000 || info.channels!==1 || info.durationMs<500) throw new Error("試音格式或長度不符。");
}
async function recordNames(root, synthesize) {
  const folder = path.join(root,"names");
  ownDirectory(root);
  ownDirectory(folder);
  let created=0, reused=0;
  for (const voice of VOICES) for (const text of READINGS) {
    const file = namePath(folder,voice,text);
    if (fs.existsSync(file)) {
      checkName(readBytes(file));
      reused++;
      continue;
    }
    const bytes = await synthesize(voice,text);
    checkName(bytes);
    fs.writeFileSync(file,bytes,{flag:"wx"});
    created++;
  }
  return {created,reused};
}

// Use the same -23 LUFS target, peak ceiling and 24 kHz mono PCM as the
// public pilot. Python only runs during offline production, never at startup.
function matchNames(pairs) {
  const {execFileSync} = require("node:child_process");
  const script = [
    "import json,sys",
    "from pathlib import Path",
    "from offline_audio_utils import read,normalize,save,CEILING,true_peak",
    "for src,dst in json.load(sys.stdin):",
    "    y=normalize(read(Path(src)))",
    "    save(Path(dst),y*10**(min(0,CEILING-true_peak(y))/20))"
  ].join("\n");
  execFileSync("python",["-B","-c",script],{
    cwd:__dirname, windowsHide:true, input:JSON.stringify(pairs),
    env:{...process.env,PYTHONUTF8:"1",OPENBLAS_NUM_THREADS:"1",OMP_NUM_THREADS:"1",MKL_NUM_THREADS:"1"}
  });
}

async function build(root,source,normalize=matchNames) {
  ownDirectory(root);
  const manifest = path.join(root,"manifest.json");
  if (fs.existsSync(manifest)) throw new Error("示範版本已存在，請保留原版本。");
  const job=demoJobs(), rows=uniqueTakes(job.entries);
  const metrics=JSON.parse(readBytes(path.join(source,"metrics.json"),4*1024*1024));
  const byTake=new Map(metrics.map(m=>[m.takeId,m]));
  const names=rows.filter(r=>r.category==="award-winner");
  if (names.length!==32 || rows.length!==802 || byTake.size!==770) throw new Error("示範錄音數量不符。");
  await stageFolder(path.join(root,"audio"),async dir=>{
    const nameFiles = names.map(row=>{
      const src=namePath(path.join(root,"names"),row.voiceId,row.spokenText);
      checkName(readBytes(src));
      return [src,path.join(dir,row.takeId+".wav")];
    });
    normalize(nameFiles);
    const recordings=new Map();
    for (const row of rows) {
      let metadata;
      if (row.category==="award-winner") {
        const temp=path.join(dir,row.takeId+".wav");
        const bytes=readBytes(temp);
        const {durationMs,rate,channels}=audioInfo(bytes,"wav");
        if (rate!==24000 || channels!==1) throw new Error("示範讀名格式不符。");
        metadata={ext:"wav",sha256:digest(bytes),durationMs,timingSource:"estimated",
          segments:timedSegments(row.spokenText,durationMs)};
        const target=path.join(dir,audioFileName(metadata));
        if (fs.existsSync(target)) throw new Error("示範錄音重複。");
        fs.renameSync(temp,target);
      } else {
        const saved=readTake(source,row);
        metadata=saved.metadata;
        const ref=byTake.get(row.takeId);
        if (ref?.sha256!==metadata.sha256 || ref.voiceId!==row.voiceId ||
            metadata.ext!=="wav" || metadata.timingSource!=="measured") {
          throw new Error("公開試聽來源與量度不符。");
        }
        fs.writeFileSync(path.join(dir,audioFileName(metadata)),saved.bytes,{flag:"wx"});
      }
      const {sha256,segments,timingSource}=metadata;
      fs.writeFileSync(path.join(dir,sha256+".segments.json"),JSON.stringify({sha256,segments,timingSource}),{flag:"wx"});
      recordings.set(row.takeId,metadata);
    }
    // Per-file integrity receipts are confined to this synthetic testing
    // manifest. No production review records are imported or written.
    for (const entry of job.entries) {
      Object.assign(entry,recordings.get(entry.takeId));
      entry.approval=reviewToken(entry);
    }
    validateManifest(job,{...exampleShow(),synthetic:true});
  });
  fs.writeFileSync(manifest,JSON.stringify(job),{flag:"wx"});
  return {version:job.version,roles:job.roles.length,entries:job.entries.length,
    publicTakes:rows.length-names.length,nameTakes:names.length,synthetic:true};
}

async function main(argv) {
  if (argv.length===2 && argv[0]==="names" && argv[1]==="--publicEdge") {
    const {renderPhrase} = require("./pilot_edge");
    return recordNames(ROOT,async (voice,text)=>{
      if (!VOICES.includes(voice) || !READINGS.includes(text)) throw new Error("示範稿不符。");
      await wait(1000);
      return renderPhrase(VOICE_PROFILES[voice],text,"+0%","+0Hz");
    });
  }
  if (argv.length===1 && argv[0]==="build") return build(ROOT,PUBLIC);
  throw new Error("只接受 names --publicEdge 或 build。詳見 docs/demo-speech.md。");
}
if (require.main===module) main(process.argv.slice(2)).then(console.log).catch(error=>{
  console.error("隔離示範製作未完成",error.message);
  process.exitCode=1;
});

module.exports = {main,recordNames,namePath,build};
