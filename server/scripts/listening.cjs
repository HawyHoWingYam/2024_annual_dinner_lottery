#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {execFileSync} = require("node:child_process");
const {parseArgs} = require("node:util");
const page = require("./listeningPage.cjs");
const scorePanel = require("./listeningScores.cjs");

const root = path.resolve(__dirname,"../..");
const artifacts = path.join(root,"artifacts");
const directory = path.join(artifacts,"listening-panel");
const wholeDirectory = path.join(artifacts,"listening-whole");
const targets = {soundboard_countdown:"anticipation",soundboard_congrats:"joy",soundboard_bonus_hype:"surprise"};
const token = ()=>crypto.randomBytes(16).toString("hex");
function shuffle(values) {
  const x=[...values];
  for (let i=x.length-1;i>0;i--) {
    const j=crypto.randomInt(i+1);
    [x[i],x[j]]=[x[j],x[i]];
  }
  return x;
}

function createPanel(audio, testOnly, whole=false) {
  if (typeof testOnly!=="boolean") throw Error("請明確指定測試或正式試聽。");
  const expected = new Set(["delivery","character"].flatMap(kind=>
    ["female_lively","male_host"].flatMap(v=>Object.keys(targets).map(c=>[kind,v,c].join("/")))));
  const media=new Map();
  const pairs=audio.map(({kind,voice,cue,clips})=>{
    if (!expected.delete([kind,voice,cue].join("/")) || clips.length!==2) throw Error("試音項目不符。");
    for (const c of clips) {
      if (media.has(c.sha) || crypto.createHash("sha256").update(Buffer.from(c.audio,"base64")).digest("hex")!==c.sha ||
          !(Math.abs(c.lufs+23)<=0.1 && c.peak< -1)) throw Error("試音音量或檔案不符。");
      media.set(c.sha,c.audio);
    }
    return {id:token(),kind,voice,cue,target:kind==="delivery"?targets[cue]:undefined,
      clips:clips.map(({sha,lufs,peak})=>({sha,lufs,peak}))};
  });
  if (expected.size) throw Error("試音檔案未齊。");
  const panel={id:token(),testOnly,seats:Array.from({length:5},token),pairs};
  // Only the operator's key identifies the trial. Never copy a source label
  // or the expected order into a listener's document.
  if (whole) panel.source="whole-handoff-02";
  function seat(i) {
    // Do not embed the answer key, cue names, score cutoffs or fellow listeners'
    // tickets. Independently randomise the serialised order and actual playback.
    return {panel:panel.id,seat:panel.seats[i],number:i+1,testOnly,media:Object.fromEntries(shuffle(media)),
      pairs:shuffle(pairs).map(p=>({id:p.id,kind:p.kind,order:shuffle(p.clips.map(c=>c.sha))}))};
  }
  return {panel,seat};
}

function writePages(out, source) {
  if (fs.existsSync(out)) throw Error("請用新的空白輪次目錄，保留原有頁面與匯入紀錄。");
  const write=(file,data)=>fs.writeFileSync(path.join(out,file),data,{flag:"wx"});
  fs.mkdirSync(out);
  write("panel.json",JSON.stringify(source.panel,null,2));
  write("index.html",page(source.panel,true));
  for (let i=0;i<5;i++) write("listen-"+(i+1)+".html",page(source.seat(i)));
  return {panel:source.panel.id.slice(0,8),testOnly:source.panel.testOnly,seats:5,pairs:12};
}

function read(file) {
  const stat=fs.lstatSync(file);
  if (!stat.isFile() || stat.size>128*1024 || !file.endsWith(".json")) throw Error("請只選取本輪 JSON。");
  return JSON.parse(fs.readFileSync(file,"utf8"));
}

function buildPlan(whole, output) {
  const base=whole ? wholeDirectory : directory;
  const out=path.resolve(output || base);
  if (out!==base && path.dirname(out)!==base) {
    throw Error("輸出需位於 artifacts/"+path.basename(base)+"。");
  }
  return {out,script:whole?"e2e/listening_whole.py":"e2e/listening_audio.py"};
}

function main(argv) {
  const {values,positionals:[command,...files]}=parseArgs({args:argv,allowPositionals:true,
    options:{panel:{type:"string"},out:{type:"string"},whole:{type:"boolean",default:false}}});
  if (command==="build" && !files.length && !values.panel) {
    const {out,script}=buildPlan(values.whole,values.out);
    if (fs.existsSync(out)) throw Error("已備有本機試聽，請打開 index.html 或指定新的輪次目錄。");
    if (fs.realpathSync(path.dirname(out))!==path.dirname(out)) throw Error("試聽輸出不可經過目錄連結。");
    const env={...process.env,OMP_NUM_THREADS:"1",OPENBLAS_NUM_THREADS:"1",MKL_NUM_THREADS:"1"};
    const tools=path.join(artifacts,"voice-tools");
    if (fs.existsSync(tools)) env.PYTHONPATH=tools;
    const data=execFileSync("python",["-B",script],{
      cwd:root,env,windowsHide:true,encoding:"utf8",maxBuffer:16*1024*1024
    });
    return writePages(out,createPanel(JSON.parse(data),false,values.whole));
  }
  if (command==="report" && files.length && !values.whole) {
    const folder=path.resolve(values.panel || directory);
    const panel=read(path.join(folder,"panel.json"));
    if (panel.testOnly!==false) throw Error("這個指令只彙整本輪正式試聽。");
    const result=scorePanel(panel,files.map(read));
    if (result.complete && values.out) {
      if (!values.out.endsWith(".json")) throw Error("請使用新的 JSON 檔案。");
      fs.writeFileSync(values.out,JSON.stringify(result,null,2),{flag:"wx"});
    }
    if (!result.complete) process.exitCode=1;
    return {...result,evidence:undefined,delivery:undefined,character:undefined};
  }
  throw Error("用法　node server/scripts/listening.cjs build [--whole] 或 report --panel 輪次目錄 --out result.json [五份紀錄]。");
}

if (require.main===module) {
  try { console.log(JSON.stringify(main(process.argv.slice(2)),null,2)); }
  catch (e) {
    console.error(e.code ? "無法讀取或建立本機檔案。請檢查路徑及依賴。" : e.message);
    process.exitCode=1;
  }
}

module.exports = {createPanel,writePages,buildPlan};
