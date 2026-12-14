import {openConvertedInput} from "./voiceInput.js";

const $ = id => document.getElementById(id);
const config = document.documentElement.dataset;
const testOnly = config.test !== "false";
const roles = {female_lively:"女聲",male_host:"男聲"};
const lines = [
  ["countdown","倒數開獎","大家準備好未？三、二、一，開獎！","問完先停一停，再逐拍倒數。「開獎」可以放開啲。"],
  ["congrats","得獎祝賀","恭喜晒！掌聲鼓勵一下各位得獎同事！","想像台下一班同事企起身，笑住邀請大家拍掌。"],
  ["bonus_hype","加碼打氣","嘩！多謝特別加碼！全場掌聲同歡呼聲喺邊度呀？","頭一聲要有驚喜，講到尾留位畀台下回應。"],
  ["improv","即興回應","台下有人話自己年年都抽唔中，你會點鼓勵佢？","即興講一兩句，唔使讀出題目。避免提及真人姓名。"]
];
const order = Object.keys(roles).flatMap(voiceId => lines.map(([scene])=>voiceId+"/"+scene));
const saved = new Map();
let voice = "female_lively", index = 0, job, playing, exporting = false, revision = 0;

const key = () => voice+"/"+lines[index][0];
const message = (text, error=false) => {
  $("status").textContent=text;
  $("status").classList.toggle("error",error);
};
const elapsed = seconds => { $("time").textContent=seconds.toFixed(1)+" / 20 秒"; };
const available = () => !job && !playing && !exporting;
const idle = () => message(testOnly ? "TEST ONLY · 只供合成輸入" : "等你開始，咪高峰未開");
let inputMissing = false;

function draw() {
  const blocked = !available(), take = saved.get(key());
  const [_,title,line,tip] = lines[index];
  $("context").textContent = roles[voice]+"　／　"+title;
  $("line").textContent = line;
  $("tip").textContent = tip;
  for (const b of document.querySelectorAll("[data-role]")) {
    b.disabled = blocked;
    b.setAttribute("aria-pressed", b.dataset.role === voice);
  }
  [...$("lines").children].forEach((b,i) => {
    b.setAttribute("aria-current", i === index);
    b.disabled = blocked;
    const ok = saved.has(voice+"/"+lines[i][0]);
    b.querySelector("b").textContent = ok ? "✓" : "";
    b.querySelector("b").classList.toggle("filled",ok);
    b.querySelector("b").setAttribute("aria-label",ok ? "已錄" : "未錄");
  });
  $("score").textContent=saved.size+" / 8 段";
  [...$("progress").children].forEach((b,i)=>b.classList.toggle("done",saved.has(order[i])));
  $("mic").disabled = $("refresh").disabled = $("consent").disabled = blocked;
  $("start").disabled = blocked || !$("consent").checked || inputMissing;
  $("start").textContent = take ? "重新試錄" : "開始試錄";
  $("stop").disabled = !job?.ready || job.finishing;
  $("cancel").disabled = !job && !playing;
  $("cancel").textContent = playing ? "停止重聽" : "取消";
  $("play").disabled = $("discard").disabled = blocked || !take;
  $("next").disabled = blocked;
  $("export").disabled = blocked || saved.size!==8 || !$("consent").checked;
  $("last").textContent = take ? "已保留 "+(take.pcm.length/16000).toFixed(2)+" 秒變聲。"+take.note :
    "勾選同意後按「開始試錄」，見到「可以講嘢」先開始。";
  document.querySelector(".statusarea").classList.toggle("live",!!job);
}

async function devices() {
  if (!available()) return;
  const old = $("mic").value;
  const id = ++revision;
  try {
    const items = await navigator.mediaDevices.enumerateDevices();
    if (!available() || revision!==id) return;
    const select = $("mic");
    select.replaceChildren(new Option("系統預設輸入","default"));
    for (const d of items) {
      if (d.kind!=="audioinput" || !d.deviceId || d.deviceId==="default") continue;
      select.add(new Option(d.label || "咪高峰 "+select.length,d.deviceId));
    }
    select.value = old;
    inputMissing = !select.value;
    if (inputMissing) message("原本嘅咪已離線，請重新選擇。",true);
    else message(select.length>1 ? "請選擇試錄用嘅咪。" : "只見到預設輸入。首次授權後可以更新清單。");
    draw();
  } catch (_) { message("讀取咪高峰清單失敗。",true); }
}

function detach(j) {
  clearTimeout(j.deadline);
  if (j.route && j.observe) j.route.converted.port.removeEventListener("message", j.observe);
  j.abort.abort();
  j.route?.close();
  if (j.recorder) {
    j.recorder.port.onmessage = null;
    j.recorder.port.postMessage("abort");
    j.recorder.disconnect();
  }
  if (j.ctx) void j.ctx.close().catch(()=>{});
  $("meter").value=0;
  job=null;
}

function failed(j, text) {
  if (job!==j) return;
  detach(j);
  elapsed(0);
  message(text,true);
  draw();
}

function remember(j, pcm) {
  if (job!==j) return;
  if (!j.ready || !(pcm instanceof Int16Array) || pcm.length<16000 || pcm.length>320000) {
    return failed(j,"要錄夠一秒，請再試。");
  }
  let peaks=0, clipped=0;
  for (const s of pcm) {
    if (Math.abs(s)>290) peaks++;
    if (Math.abs(s)>=32767) clipped++;
  }
  if (peaks < 500) return failed(j,"變聲後音量太細，未有保留呢次試錄。");
  detach(j);
  const note = clipped > 16 ? "錄音接近爆音，請較細咪高峰音量。" :
    pcm.length===320000 ? "到達 20 秒上限，請重聽結尾。" : "請重聽字音、停頓同尾音。";
  saved.set(j.key,{pcm,note});
  elapsed(pcm.length/16000);
  message("已收咪，保留咗變聲後嘅聲音。");
  draw();
}

async function begin() {
  if (!available() || $("start").disabled || document.hidden || !$("consent").checked) return;
  const j = job = { key:key(), abort:new AbortController(), ready:false, finishing:false };
  revision++;
  message("準備變聲，請等提示。"); elapsed(0); draw();
  j.deadline = setTimeout(()=>failed(j,"等候咪高峰逾時，請重新開始。"),20000);
  try {
    const ctx = j.ctx = new AudioContext({sampleRate:48000});
    await ctx.resume();
    await ctx.audioWorklet.addModule("/mc-voice-worklet.js");
    await ctx.audioWorklet.addModule("/take.js");
    if (j!==job) return;
    const fault = () => failed(j,"變聲或咪高峰中斷。已收咪，未保留今次錄音。");
    const check = m => {
      if (m.glitches || m.queueDrops || m.gapCount) {
        failed(j, "變聲曾經斷聲或丟段，已放棄今次試錄，請重錄。");
      }
    };
    const route = await openConvertedInput({
      ctx,cue:{voiceId:voice},input:$("mic").value,port:Number(config.voicePort),signal:j.abort.signal,
      checkOnly:false,onError:fault,onMetrics:check
    });
    if (j!==job) {route.close();return}
    j.route=route;
    if (!route.converted || !route.engine.startsWith("LLVC")) return fault();
    // The worker may close before its last report. Check the worklet's
    // counters through the end of this take before replacing a good one.
    j.observe = ({data}) => {
      if (job!==j || data?.type!=="playout") return;
      check(data);
      if (job!==j || !data.final) return;
      if (!j.pending) return fault();
      remember(j,j.pending);
    };
    route.converted.port.addEventListener("message", j.observe);
    const rec = j.recorder = new AudioWorkletNode(ctx,"host-take",{
      numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1],channelCount:1,channelCountMode:"explicit"
    });
    rec.onprocessorerror=fault;
    rec.port.onmessage=({data})=>{
      if (j!==job) return;
      if (data.type==="take") {
        if (!j.ready || j.pending) return fault();
        clearTimeout(j.deadline);
        j.deadline=setTimeout(fault,1500);
        j.finishing=true;
        j.pending=data.pcm;
        route.close();
        draw();
        return;
      }
      if (data.type!=="level") return fault();
      $("meter").value=Math.min(1,Math.sqrt(data.level));
      elapsed(data.seconds);
    };
    // No dry recording or monitor. The recorder's output is always zero.
    route.converted.connect(rec);
    rec.connect(ctx.destination);
    if (!(await route.primed) || j!==job) return fault();
    clearTimeout(j.deadline);
    j.deadline=setTimeout(fault,21200);
    j.ready=true;
    message("可以講嘢 · 錄緊變聲後嘅聲音"); draw();
  } catch (err) {
    failed(j,err?.name==="NotAllowedError" ? "咪高峰未獲准使用，已停止。" : "未能試錄，請核對本機變聲服務同咪高峰。");
  }
}

function finish() {
  const j=job;
  if (!j?.ready || j.finishing) return;
  j.finishing=true;
  message("收緊尾音，請停一停。"); draw();
  // Keep the converted tail that was already in the playout queue.
  setTimeout(()=>{ if (job===j) j.recorder.port.postMessage("finish"); },210);
}

function halt(text="已停止，之前保留嘅錄音冇改動。") {
  revision++;
  if (job) detach(job);
  if (playing) {
    const p=playing; playing=null;
    p.audio.onended=p.audio.onerror=null;
    p.audio.pause(); p.audio.removeAttribute("src"); URL.revokeObjectURL(p.url);
  }
  elapsed(0); message(text); draw();
}

function wav(pcm) {
  const bytes = new Uint8Array(44+2*pcm.length), d = new DataView(bytes.buffer);
  const str=(i,s)=>bytes.set(new TextEncoder().encode(s),i);
  str(0,"RIFF"); d.setUint32(4,bytes.length-8,true); str(8,"WAVEfmt ");
  d.setUint32(16,16,true);d.setUint16(20,1,true);d.setUint16(22,1,true);
  d.setUint32(24,16000,true);d.setUint32(28,32000,true);d.setUint16(32,2,true);
  d.setUint16(34,16,true);str(36,"data");d.setUint32(40,pcm.length*2,true);
  pcm.forEach((s,i)=>d.setInt16(44+i*2,s,true));
  return bytes;
}

function replay() {
  if (!available() || !saved.has(key())) return;
  const url=URL.createObjectURL(new Blob([wav(saved.get(key()).pcm)],{type:"audio/wav"}));
  const p=playing={url,audio:new Audio(url)};
  p.audio.onended=()=>{ if (p===playing) halt("已播完。"); };
  const error=()=>{ if (p===playing) halt("未能播放試錄。"); };
  p.audio.onerror=error;
  message("重聽緊變聲片段"); draw();
  void p.audio.play().catch(error);
}

async function download() {
  if (!available() || $("export").disabled || !$("consent").checked || saved.size!==8) return;
  exporting=true; draw();
  const generation = ++revision;
  try {
    const clips=[];
    for (const id of order) {
      const bytes=wav(saved.get(id).pcm);
      const hash=await crypto.subtle.digest("SHA-256",bytes);
      if (revision!==generation || document.hidden) return;
      const sha256=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join("");
      let source="";
      for(let i=0;i<bytes.length;i+=8192) source+=String.fromCharCode(...bytes.subarray(i,i+8192));
      const [voiceId,scene]=id.split("/");
      clips.push({voiceId,scene,sha256,audio:btoa(source)});
    }
    const record={format:"onigiri-host-takes-1",testOnly,processedOnly:true,engine:"LLVC",sampleRate:16000,clips};
    const link=document.createElement("a");
    link.href=URL.createObjectURL(new Blob([JSON.stringify(record)],{type:"application/json"}));
    link.download="host-takes-"+(testOnly?"TEST-":"")+crypto.randomUUID().slice(0,8)+".json";
    link.click(); setTimeout(()=>URL.revokeObjectURL(link.href),15000);
    message("已要求下載，請妥善保管私人試音檔。");
  } catch (_) {message("無法匯出，請再試。",true);}
  finally {exporting=false;draw()}
}

function choose(v,i) {
  if (!available()) return;
  voice=v; index=i; elapsed(0); idle(); draw();
}
for (const button of document.querySelectorAll("[data-role]")) button.onclick=()=>choose(button.dataset.role,index);
for (const [i,[scene,title]] of lines.entries()) {
  const b=document.createElement("button");
  b.dataset.scene=scene;
  const n=document.createElement("small");
  n.textContent=String(i+1).padStart(2,"0");
  b.append(n,title,document.createElement("b"));
  b.onclick=()=>choose(voice,i);
  $("lines").append(b);
}
for (const _ of order) $("progress").append(document.createElement("i"));
$("next").onclick=()=>{
  const i=(order.indexOf(key())+1)%order.length;
  choose(order[i].split("/")[0],i%lines.length);
};
$("mic").onchange=()=>{inputMissing=!$("mic").value; revision++; idle(); draw()};
$("refresh").onclick=devices;
$("consent").onchange=draw;
$("start").onclick=begin;
$("stop").onclick=finish;
$("cancel").onclick=()=>halt();
$("play").onclick=replay;
$("discard").onclick=()=>{
  if (available()) {saved.delete(key());elapsed(0);message("已刪除呢段。");draw()}
};
$("export").onclick=download;
document.addEventListener("keydown",e=>{if (e.key==="Escape" && (job || playing)) halt()});
document.addEventListener("visibilitychange",()=>{if (document.hidden && (job || playing)) halt()});
window.addEventListener("pagehide",()=>{saved.clear();$("consent").checked=false;halt("今次試音已結束。")});
$("consent").checked=false;
idle();draw();
