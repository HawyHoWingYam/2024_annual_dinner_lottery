#!/usr/bin/env node
"use strict";

// Local A07 host handover only. The Python helper owns the post-converter
// export and matched reference library. No raw input or paths reach a page.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {parseArgs} = require("node:util");

const ROOT = path.resolve(__dirname, "../..");
const MAX_TAKES_BYTES = 32 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024;
const EXISTS = "目錄已存在。請用新輪次名稱，保留原有檔案。";
const activeStaging = new Set();
const VOICES = ["female_lively", "male_host"];
const SCENES = ["countdown", "congrats", "bonus_hype", "improv"];
const ROUTES = ["direct", "converted"];
const id = () => crypto.randomBytes(16).toString("hex");
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const keys = (obj, names) => obj && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).length === names.length && names.every(k => Object.hasOwn(obj, k));

function shuffle(list) {
  const copy = Array.from(list);
  for (let i=copy.length-1; i>0; i--) {
    const j = crypto.randomInt(i+1);
    [copy[i],copy[j]] = [copy[j],copy[i]];
  }
  return copy;
}

function validClip(hash, audio) {
  if (!/^[a-f0-9]{64}$/.test(hash) || typeof audio !== "string" || !audio.length ||
      audio.length > 4*Math.ceil((44+32000*20)/3)) return false;
  const b = Buffer.from(audio,"base64");
  if (b.length < 32044 || b.length > 640044 || b.length%2 || b.toString("base64") !== audio ||
      sha(b) !== hash || !b.subarray(0,4).equals(Buffer.from("RIFF")) ||
      b.readUInt32LE(4) !== b.length-8 || !b.subarray(8,16).equals(Buffer.from("WAVEfmt ")) ||
      b.readUInt32LE(16) !== 16 || b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 ||
      b.readUInt32LE(24) !== 16000 || b.readUInt32LE(28) !== 32000 ||
      b.readUInt16LE(32) !== 2 || b.readUInt16LE(34) !== 16 ||
      !b.subarray(36,40).equals(Buffer.from("data")) || b.readUInt32LE(40) !== b.length-44) return false;
  const first = b.readInt16LE(44);
  for (let i=46; i<b.length; i+=2) if (b.readInt16LE(i) !== first) return true;
  return false;
}

function validatePairs(payload) {
  const fail = () => { throw Error("請核對本輪 16 對交接、20 段配平錄音及測試標記。"); };
  if (!keys(payload,["format","testOnly","pairs","media"]) || payload.format !== "onigiri-host-pairs-1" ||
      typeof payload.testOnly !== "boolean" || !Array.isArray(payload.pairs) || payload.pairs.length !== 16 ||
      !payload.media || typeof payload.media !== "object" || Array.isArray(payload.media) ||
      Object.keys(payload.media).length !== 20) fail();
  for (const [hash, audio] of Object.entries(payload.media)) if (!validClip(hash,audio)) fail();
  const uses = new Map(), rows = [];
  function bind(key, hash) {
    if (typeof hash !== "string" || !Object.hasOwn(payload.media,hash) ||
        (uses.has(key) && uses.get(key) !== hash)) fail();
    uses.set(key, hash);
  }
  for (const voiceId of VOICES) for (const route of ROUTES) for (const scene of SCENES) {
    const row = payload.pairs.find(p => p?.voiceId === voiceId && p.scene === scene && p.route === route);
    if (!keys(row, ["voiceId","scene","route","ref","reply"])) fail();
    // Each C is shared by two comparisons. Improv shares only its reference
    // with this voice and route's congratulations pair, never its reply.
    bind([voiceId, route, scene === "improv" ? "congrats" : scene].join("/"), row.ref);
    bind([voiceId, "reply", scene].join("/"), row.reply);
    rows.push(row);
  }
  if (new Set(uses.values()).size !== 20) fail();
  return rows;
}

function createPanel(payload) {
  const rows = validatePairs(payload);
  const shared = {format:"onigiri-host-jury-1", panel:id(), testOnly:payload.testOnly,
    marker:payload.testOnly ? "TEST ONLY" : "私人試聽"};
  const pairs = rows.map(({voiceId,scene,route}) => ({id:id(), voiceId,scene,route}));
  const seats = Array.from({length:5}, (_,i) => {
    const aliases = new Map(shuffle(Object.keys(payload.media)).map(h=>[h,id()]));
    const media = Object.fromEntries(Array.from(aliases, ([h,key])=>[key,{sha256:h,audio:payload.media[h]}]));
    const schedule = shuffle(rows.map((row,j) => ({
      id:pairs[j].id, order:shuffle([aliases.get(row.ref),aliases.get(row.reply)])
    })));
    return {...shared, number:i+1, seat:id(), pairs:schedule, media};
  });
  // The operator gets the expected order, not the media. Each listener
  // gets a single schedule, no voice, route, scene, or other seat's key.
  const panel = {...shared, pairs, seats:seats.map(({number,seat,pairs})=>({number,seat,pairs}))};
  return {panel,seats};
}

// Also embedded verbatim in the local operator page. Reject the entire
// import on any mismatch. In particular never infer order from filenames.
function scorePanel(panel, votes) {
  const exact = (v,names) => v && typeof v === "object" && !Array.isArray(v) &&
    Object.keys(v).length === names.length && names.every(k=>Object.hasOwn(v,k));
  const text = v => typeof v === "string" && v.trim().length > 0;
  const invalid = () => { throw Error("覆核資料格式無效。"); };
  if (!exact(panel,["format","panel","testOnly","marker","pairs","seats"]) ||
      panel.format !== "onigiri-host-jury-1" || !text(panel.panel) || !text(panel.marker) ||
      typeof panel.testOnly !== "boolean" || !Array.isArray(panel.seats) || panel.seats.length !== 5 ||
      !Array.isArray(panel.pairs) || panel.pairs.length !== 16) invalid();
  const scores = new Map();
  for (const p of panel.pairs) {
    if (!exact(p,["id","voiceId","scene","route"]) || !Object.values(p).every(text) ||
        scores.has(p.id)) invalid();
    scores.set(p.id,{...p,same:0,different:0,unsure:0});
  }
  const remaining = new Map(), numbers = new Set();
  for (const s of panel.seats) {
    if (!exact(s,["number","seat","pairs"]) || !Number.isInteger(s.number) ||
        s.number < 1 || s.number > 5 || numbers.has(s.number) || !text(s.seat) ||
        remaining.has(s.seat) || !Array.isArray(s.pairs) || s.pairs.length !== 16) invalid();
    const seen = new Set();
    for (const sp of s.pairs) {
      if (!exact(sp,["id","order"]) || !scores.has(sp.id) || seen.has(sp.id) ||
          !Array.isArray(sp.order) || sp.order.length !== 2 ||
          !text(sp.order[0]) || !text(sp.order[1])) invalid();
      seen.add(sp.id);
    }
    numbers.add(s.number);
    remaining.set(s.seat,s);
  }
  if (!Array.isArray(votes) || votes.length !== 5) throw Error("請一次過揀齊五個席位嘅答案。");
  for (const vote of votes) {
    if (!exact(vote,["format","panel","seat","number","testOnly","marker","answers"]) ||
        vote.format !== "onigiri-host-vote-1" || vote.panel !== panel.panel ||
        vote.testOnly !== panel.testOnly || vote.marker !== panel.marker)
      throw Error("答案輪次、格式或測試標記不符。請重新核對。");
    const ticket = remaining.get(vote.seat);
    if (typeof vote.seat !== "string" || !ticket || vote.number !== ticket.number)
      throw Error("席位重複或編號不符。每席只可交一份答案。");
    remaining.delete(vote.seat);
    if (!Array.isArray(vote.answers) || vote.answers.length !== 16)
      throw Error("答案未齊。每席都要完成 16 對。");
    for (let i=0; i<16; i++) {
      const row = vote.answers[i], expected = ticket.pairs[i];
      if (!exact(row,["id","order","played","choice"]) || row.id !== expected.id ||
          !Array.isArray(row.order) || row.order.length !== 2 ||
          row.order[0] !== expected.order[0] || row.order[1] !== expected.order[1])
        throw Error("配對或播放次序不符。請用該席位原本匯出嘅答案。");
      if (!Array.isArray(row.played) || row.played.length !== 2 ||
          ![row.played[0],row.played[1]].every(n=>Number.isSafeInteger(n) && n>=1) ||
          !["same","different","unsure"].includes(row.choice))
        throw Error("有錄音未聽完或答案無效，請逐對核實。");
      scores.get(row.id)[row.choice]++;
    }
  }
  return Array.from(scores.values(), ({voiceId,scene,route,same,different,unsure}) =>
    ({voiceId,scene,route,same,different,unsure,pass:same>=4}));
}

function renderPage(doc, operator=false) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc) ||
      typeof doc.marker !== "string" || !doc.marker.trim() || /[<>&"'\r\n\0]/.test(doc.marker))
    throw Error("頁面資料無效。");
  const templatePath = path.join(__dirname,operator ? "host_jury_index.html" : "host_jury.html");
  const st = fs.lstatSync(templatePath,{throwIfNoEntry:false});
  if (!st?.isFile() || st.isSymbolicLink()) throw Error("頁面資料無效。");
  const template = fs.readFileSync(templatePath,"utf8");
  const data = JSON.stringify(doc).replaceAll("<","\\u003c")
    .replaceAll("\u2028","\\u2028").replaceAll("\u2029","\\u2029");
  return template.replaceAll("{{MARKER}}", () => doc.marker)
    .replace("{{SCORE}}", () => scorePanel.toString()).replace("{{PAYLOAD}}", () => data);
}

function buildPlan(root, takes, out) {
  const invalid = () => { throw Error("請核對本機 artifacts 內嘅 host-takes 檔、host-jury 目錄名稱同 voice-tools。"); };
  if ([root,takes,out].some(p=>typeof p !== "string" || !p.trim() || /[\x00-\x1f\x7f]/.test(p) ||
      /^[\\/]{2}/.test(p) || /^(?![A-Za-z]:[\\/])[A-Za-z][A-Za-z0-9+.-]*:/.test(p))) invalid();
  const resolvedRoot = path.resolve(root);
  const base = path.join(resolvedRoot,"artifacts");
  const input = path.resolve(takes), dest = path.resolve(out);
  const tools = path.join(base,"voice-tools");
  const regular = (p,dir) => {
    try {
      const st = fs.lstatSync(p,{throwIfNoEntry:false});
      return !!st && !st.isSymbolicLink() && (dir ? st.isDirectory() : st.isFile() && st.nlink===1) &&
        path.resolve(fs.realpathSync.native(p)) === p;
    } catch { return false; }
  };
  if (path.dirname(input)!==base || path.dirname(dest)!==base ||
      !/^host-takes-[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.json$/.test(path.basename(input)) ||
      !/^host-jury-[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(path.basename(dest)) ||
      !regular(resolvedRoot,true) || !regular(base,true) || !regular(input,false) || !regular(tools,true)) invalid();
  const inputStat = fs.lstatSync(input,{throwIfNoEntry:false});
  if (!inputStat || inputStat.size <= 0 || inputStat.size > MAX_TAKES_BYTES) invalid();
  if (fs.lstatSync(dest,{throwIfNoEntry:false})) throw Error(EXISTS);
  return {input,dest,tools};
}

function cleanup(staging, fsOps) {
  try { fsOps.rmSync(staging,{recursive:true,force:true,maxRetries:5,retryDelay:50}); } catch {}
}

function main(argv, {root=ROOT, execute=execFileSync, fsOps=fs}={}) {
  const {values,tokens} = parseArgs({args:argv, tokens:true, options:{takes:{type:"string"},out:{type:"string"}}});
  if (tokens.length!==2 || !tokens.every(t=>t.kind==="option") || !values.takes?.trim() || !values.out?.trim())
    throw Error("用法　node server/scripts/host_jury.cjs --takes artifacts/host-takes-編號.json --out artifacts/host-jury-新編號");
  const {input,dest,tools} = buildPlan(root,values.takes,values.out);
  let payload;
  try {
    const data = execute("python",["-B","-X","utf8","server/scripts/host_pairs.py",input],{
      cwd:path.resolve(root), windowsHide:true, encoding:"utf8", stdio:["ignore","pipe","pipe"],
      maxBuffer:MAX_PAYLOAD_BYTES, timeout:120000,
      env:{...process.env,PYTHONPATH:tools,OMP_NUM_THREADS:"1",OPENBLAS_NUM_THREADS:"1",MKL_NUM_THREADS:"1"}
    });
    if (typeof data !== "string" || Buffer.byteLength(data,"utf8") > MAX_PAYLOAD_BYTES) throw Error();
    payload = JSON.parse(data);
  } catch {
    throw Error("未能配平。請核對八段已變聲錄音、交接參考檔及本機 Python 依賴。");
  }
  if (!payload?.testOnly && [input,dest].some(p=>/(?:-|_)test(?:[-_.]|$)/i.test(path.basename(p))))
    throw Error("測試輪次必須保留 TEST ONLY 標記。");
  const {panel,seats} = createPanel(payload);
  const staging = fsOps.mkdtempSync(path.join(path.dirname(dest),"."+path.basename(dest)+".tmp-"));
  activeStaging.add(staging);
  let published = false;
  function write(name,page) {
    const fd = fsOps.openSync(path.join(staging,name),"wx",0o600);
    try {
      fsOps.writeFileSync(fd,page,"utf8");
      fsOps.fsyncSync(fd);
    } finally { fsOps.closeSync(fd); }
  }
  try {
    try { fsOps.chmodSync(staging,0o700); } catch {}
    write("index.html",renderPage(panel,true));
    for (const seat of seats) write("listen-"+seat.number+".html",renderPage(seat));
    if (fsOps.lstatSync(dest,{throwIfNoEntry:false})) throw Error(EXISTS);
    try {
      fsOps.renameSync(staging,dest);
      published = true;
    } catch (err) {
      if (fsOps.lstatSync(dest,{throwIfNoEntry:false})) throw Error(EXISTS);
      throw err;
    }
  } finally {
    if (!published) cleanup(staging,fsOps);
    activeStaging.delete(staging);
  }
  return {marker:panel.marker,testOnly:panel.testOnly,panel:panel.panel.slice(0,8),seats:5,pairs:16,clips:20};
}

if (require.main===module) {
  const stop = signal => {
    for (const staging of activeStaging) cleanup(staging,fs);
    console.error("建立已中止。");
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT",stop);
  process.on("SIGTERM",stop);
  try { console.log(JSON.stringify(main(process.argv.slice(2)))); }
  catch (error) {
    console.error(error.code ? "建立失敗。請檢查參數、本機檔案及可用空間。" : error.message);
    process.exitCode=1;
  } finally {
    process.off("SIGINT",stop);
    process.off("SIGTERM",stop);
  }
}

module.exports = {main,buildPlan,validatePairs,createPanel,scorePanel,renderPage};
