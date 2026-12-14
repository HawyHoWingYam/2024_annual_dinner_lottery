"use strict";

const scorePanel = require("./listeningScores.cjs");

function save(name, data) {
  const link=document.createElement("a");
  link.href=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:"application/json"}));
  link.download=name;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),5000);
}

function listen(sheet) {
  const $=id=>document.getElementById(id);
  const random=()=>crypto.getRandomValues(new Uint32Array(1))[0];
  const shuffle=items=>{
    const result=[...items];
    for (let i=result.length-1;i>0;i--) {
      const j=random()%(i+1);
      [result[i],result[j]]=[result[j],result[i]];
    }
    return result;
  };
  const score=()=>({mood:"",natural:0,feeling:0,clarity:0,tail:"",pause:"",pronunciation:"",comment:"",correction:""});
  const cards=["delivery","character"].flatMap(kind=>shuffle(sheet.pairs.filter(p=>p.kind===kind)));
  const answers=cards.map(p=>({id:p.id,order:shuffle(p.order),played:[0,0],choice:"",
    scores:p.kind==="delivery" ? [score(),score()] : []}));
  const ballot={format:"onigiri-listening-1",panel:sheet.panel,seat:sheet.seat,testOnly:sheet.testOnly,
    session:Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,"0")).join(""),
    attested:false,answers};
  let current=0, context, playing, generation=0, changed=false;
  const scales=[["natural","自然度"],["feeling","感情表達"],["clarity","咬字清晰度"]];
  const lists=[
    ["mood","聽落最似邊種情緒？",{anticipation:"期待",joy:"開心",surprise:"驚喜",calm:"平靜",tense:"緊張",warm:"感動",flat:"平淡",unsure:"分唔到"}],
    ["tail","尾音",{complete:"完整",cut:"似被截短",stretched:"拉得太長",unsure:"唔肯定"}],
    ["pause","停頓",{right:"自然",short:"太趕",long:"太長",broken:"斷斷續續",unsure:"唔肯定"}],
    ["pronunciation","粵語字音同聲調",{clear:"冇聽出錯音",wrong:"有錯音",unsure:"唔肯定"}]
  ];
  function complete(row) {
    return row.played.every(Boolean) && row.choice && row.scores.every(s=>
      scales.every(([key])=>s[key]) && lists.every(([key])=>s[key]) &&
      (s.pronunciation!=="wrong" || s.correction.trim()));
  }
  function update() {
    const row=answers[current], heard=row.played.every(Boolean);
    $("pref").disabled=!heard;
    $("next").disabled=!complete(row);
    $("done").textContent=answers.filter(complete).length+" / 12";
    $("progress").value=answers.filter(complete).length;
    $("export").disabled=!$("attest").checked || !answers.every(complete);
    for (let i=0;i<2;i++) {
      const slot="AB"[i];
      $("heard"+slot).textContent=row.played[i] ? "已聽完 "+row.played[i]+" 次" : "待聽";
      $("fields"+slot).disabled=!row.played[i];
      if (row.scores.length) {
        const needed=row.scores[i].pronunciation==="wrong";
        $("correction"+slot).required=needed;
        $("correction"+slot).placeholder=needed ? "請記低錯字或聽到嘅讀法（必填）" : "錯音或聲調備註（選填）";
      }
    }
  }

  function stop() {
    generation++;
    if (playing) { playing.onended=null; playing.stop(); playing=null; }
    for (const slot of "AB") $("play"+slot).textContent="▶　播放 "+slot;
    $("msg").textContent="";
    $("stop").disabled=true;
  }
  async function play(i) {
    stop();
    const row=answers[current], id=generation, key=row.order[i], slot="AB"[i];
    $("msg").textContent="準備播放 "+slot;
    $("stop").disabled=false;
    try {
      context ||= new AudioContext();
      await context.resume();
      const bytes=Uint8Array.from(atob(sheet.media[key]),c=>c.charCodeAt(0));
      const hash=new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
      if (Array.from(hash,n=>n.toString(16).padStart(2,"0")).join("")!==key) throw Error("檔案有變");
      const buffer=await context.decodeAudioData(bytes.buffer);
      if (id!==generation) return;
      const node=context.createBufferSource();
      node.buffer=buffer;
      node.connect(context.destination);
      playing=node;
      node.onended=()=>{
        if (id!==generation) return;
        playing=null;
        stop();
        row.played[i]++;
        changed=true;
        update();
        $("msg").textContent=slot+" 已播畢，可重聽或評分。";
      };
      $("play"+slot).textContent="♫　播放中 "+slot;
      $("msg").textContent="播放中，請聽完整段。";
      node.start();
    } catch {
      if (id===generation) {
        stop();
        $("msg").textContent="未能讀取錄音，請用 Edge 或 Chrome 重新開啟完整試聽頁。";
      }
    }
  }
  function radios(el,group,values,object,key) {
    for (const [value,label] of values) {
      const holder=document.createElement("label"), input=document.createElement("input");
      input.type="radio"; input.name=group; input.value=value;
      input.checked=object[key]===value;
      input.onchange=()=>{ object[key]=value; changed=true; update(); };
      holder.append(input,label);
      el.append(holder);
    }
  }
  function fields(i, marks) {
    const slot="AB"[i], box=$("fields"+slot);
    box.replaceChildren();
    box.hidden=!marks;
    if (!marks) return;
    for (const [key,label] of scales) {
      const scale=document.createElement("fieldset");
      scale.className="scale";
      const legend=document.createElement("legend");
      legend.textContent=label;
      scale.append(legend);
      radios(scale,key+slot,[1,2,3,4,5].map(n=>[n,String(n)]),marks,key);
      box.append(scale);
    }
    const grid=document.createElement("div");
    grid.className="questions";
    for (const [key,title,options] of lists) {
      const label=document.createElement("label"), select=document.createElement("select");
      select.id=key+slot;
      select.append(new Option("請選擇",""));
      for (const [k,name] of Object.entries(options)) select.append(new Option(name,k));
      select.value=marks[key];
      select.onchange=()=>{ marks[key]=select.value; changed=true; update(); };
      label.append(title,select);
      grid.append(label);
    }
    box.append(grid);
    for (const [key,title] of [["comment","感情或節奏備註（選填）"],["correction","錯音備註"]]) {
      const input=document.createElement("input");
      input.id=key+slot; input.maxLength=160; input.autocomplete="off";
      input.setAttribute("aria-label",title); input.placeholder=title; input.value=marks[key];
      input.oninput=()=>{ marks[key]=input.value; changed=true; update(); };
      box.append(input);
    }
  }
  function draw() {
    stop();
    const row=answers[current], core=!!row.scores.length;
    $("part").textContent=(core?"第一輪　主持語氣":"第二輪　角色聲線")+"　·　第 "+(current%6+1)+" 對，共 6 對";
    $("question").textContent=core ? "邊一段聽落更似現場主持？" : "兩段聽落似唔似同一個角色？";
    $("hint").textContent=core
      ? "請按聲音判斷，唔使估新舊。每段聽完先評分。1 分最弱，5 分最好。"
      : "留意音色同咬字，毋須估製作方法。唔確定可以選「分唔到」。";
    for (let i=0;i<2;i++) fields(i,row.scores[i]);
    $("pref").replaceChildren();
    const legend=document.createElement("legend");
    legend.textContent=core?"如果由你揀，較鍾意邊段？":"你聽到嘅係同一個角色嗎？";
    $("pref").append(legend);
    radios($("pref"),"choice",core
      ? [["A","較鍾意 A"],["B","較鍾意 B"],["tie","兩段相若"],["neither","兩段都唔適合"]]
      : [["same","似同一個"],["different","似兩個角色"],["unsure","分唔到"]],row,"choice");
    $("prev").disabled=current%6===0;
    $("next").textContent=current===5 ? "確認第一輪，進入第二輪" : current===11 ? "完成試聽" : "下一對　→";
    update();
    window.scrollTo(0,0);
  }
  $("playA").onclick=()=>play(0);
  $("playB").onclick=()=>play(1);
  $("stop").onclick=stop;
  $("prev").onclick=()=>{ current--; draw(); };
  $("next").onclick=()=>{
    if (!complete(answers[current])) return;
    if (current===5 && !confirm("進入第二輪後，第一輪嘅決定會鎖定。確認繼續？")) return;
    if (current!==11) { current++; draw(); return; }
    stop();
    $("task").hidden=true;
    $("finish").hidden=false;
    window.scrollTo(0,0);
  };
  $("back").onclick=()=>{ $("task").hidden=false; $("finish").hidden=true; draw(); };
  $("attest").onchange=update;
  $("export").onclick=()=>{
    if (!$("attest").checked || !answers.every(complete)) return;
    ballot.attested=true;
    save((sheet.testOnly?"TEST-":"")+"listening-"+sheet.panel.slice(0,8)+"-"+sheet.number+".json",ballot);
    changed=false;
    $("saved").textContent="已要求下載。請確認檔案已儲存，交回主持人後關閉本頁。重複下載只算一票。";
  };
  window.addEventListener("beforeunload",e=>{if(changed){e.preventDefault();e.returnValue="";}});
  draw();
}

function operator(panel) {
  const $=id=>document.getElementById(id);
  const names={female_lively:"女聲",male_host:"男聲",soundboard_countdown:"倒數",
    soundboard_congrats:"祝賀",soundboard_bonus_hype:"加碼",anticipation:"期待",joy:"開心",
    surprise:"驚喜",calm:"平靜",tense:"緊張",warm:"感動",flat:"平淡",unsure:"不確定",
    complete:"完整",cut:"截短",stretched:"拉長",right:"自然",short:"太趕",long:"太長",
    broken:"斷開",clear:"未聞錯音",wrong:"有錯音"};
  const describe=counts=>Object.entries(counts).map(([k,v])=>names[k]+" "+v).join("、");
  const subject=r=>names[r.voice]+" · "+names[r.cue];
  function node(tag,text) {
    const el=document.createElement(tag);
    el.textContent=text;
    return el;
  }
  function tableRow(root,values) {
    const tr=document.createElement("tr");
    for (const value of values) tr.append(node("td",value));
    root.append(tr);
  }
  const files=[];
  function draw() {
    const result=scorePanel(panel,files);
    $("done").textContent=result.accepted+" / 5";
    $("progress").value=result.accepted;
    $("seats").replaceChildren();
    result.seatStates.forEach((status,i)=>{
      const el=node("div","第 "+(i+1)+" 席　"+({ready:"已收到",empty:"等待",conflict:"有衝突"}[status]));
      el.className=status;
      $("seats").append(el);
    });
    $("uploads").replaceChildren();
    files.forEach((file,i)=>{
      const issue=result.rejected.find(x=>x.index===i);
      const row=node("div","紀錄 "+(i+1)+"　"+(issue?.reason || "第 "+(panel.seats.indexOf(file.seat)+1)+" 席"));
      const remove=node("button","移除");
      remove.onclick=()=>{ files.splice(i,1); draw(); };
      row.append(remove);
      $("uploads").append(row);
    });
    $("msg").textContent=(result.duplicates ? "已略過 "+result.duplicates+" 份重複紀錄。" : "")+
      (result.rejected.length ? "請先移除不符紀錄。" : "")+
      (result.seatStates.includes("conflict") ? "同一席有不同決定或場次重複，請核對後移除多餘版本。" : "")+
      (!result.complete ? "五席齊備後才計算結果。" : "五席齊備，可匯出結果及原始紀錄。");
    $("results").hidden=!result.complete;
    $("export").disabled=!result.complete;
    $("delivery").replaceChildren();
    $("voice").replaceChildren();
    $("notes").replaceChildren();
    if (!result.complete) return;
    const count=result.delivery.filter(r=>r.met).length;
    $("headline").textContent=(panel.testOnly?"測試數據　":"")+"六組中有 "+count+" 組達標";
    for (const row of result.delivery) {
      const trial=row.trial;
      tableRow($("delivery"),[subject(row),names[row.target],trial.preferred,trial.recognized,
        trial.joint,row.old.natural+" → "+trial.natural,row.old.feeling+" → "+trial.feeling,row.met?"達標":"需覆聽"]);
      const detail=document.createElement("details");
      detail.append(node("summary",subject(row)+"　相若 "+row.tie+" 票，兩段都不適合 "+row.neither+" 票"));
      for (const [label,version] of [["原版",row.old],["新版",row.trial]]) {
        detail.append(node("h3",label+"　偏好 "+version.preferred+" 票 · 咬字中位數 "+version.clarity));
        for (const [key,title] of [["emotions","情緒"],["tails","尾音"],["pauses","停頓"],["pronunciation","讀音"]]) {
          detail.append(node("p",title+"　"+describe(version[key])));
        }
        for (const n of version.notes) {
          detail.append(node("p","第 "+n.seat+" 席　"+[n.comment,n.correction&&"字音　"+n.correction].filter(Boolean).join("　·　")));
        }
      }
      $("notes").append(detail);
    }
    for (const row of result.character) tableRow($("voice"),[subject(row),row.same||0,row.different||0,row.unsure||0]);
  }
  $("upload").onchange=async e=>{
    const selected=Array.from(e.target.files);
    e.target.value="";
    $("upload").disabled=true;
    for (const file of selected) {
      try {
        if (file.size>128*1024) throw Error();
        files.push(JSON.parse(await file.text()));
      } catch { files.push(null); }
    }
    $("upload").disabled=false;
    draw();
  };
  $("export").onclick=()=>{
    const result=scorePanel(panel,files);
    if (result.complete) save((panel.testOnly?"TEST-":"")+"results-"+panel.id.slice(0,8)+".json",result);
  };
  draw();
}

const shared=`<!doctype html><html lang="zh-HK"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<title>飯糰聆聽室 · 香港粵語</title>
<style>
:root{--forest:#12483e;--paper:#fffefa;--dim:#526862;--peach:#ffe4c9;--ember:#9b3b14;--line:#d8e1d9}
*{box-sizing:border-box}body{margin:0;background:#f6f4eb;color:var(--forest);font:16px/1.5 "Microsoft JhengHei","PingFang HK",sans-serif}
body::before{content:"";display:block;height:5px;background:repeating-linear-gradient(110deg,#195445 0 32px,#f5bb77 32px 43px,#f6f4eb 43px 47px)}
main{max-width:1010px;padding:20px 28px;margin:auto}header,nav,.row,.scale,#uploads>div,.controls{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
header,nav,.row,#uploads>div{justify-content:space-between}header strong{font-size:20px;letter-spacing:.09em}
header strong:before{content:"🍙";margin-right:.45em;font-size:25px}small,p,footer{color:var(--dim)}small,footer{font-size:14px}
progress{display:block;height:6px;width:100%;accent-color:var(--forest);margin:12px 0 20px}
h1{font-size:clamp(23px,3vw,31px);letter-spacing:.01em;line-height:1.3;margin:6px 0}
h2{font-size:22px;margin-top:24px}p{margin:6px 0 12px}h3{margin:12px 0 6px}
#part,#done,.conflict{color:var(--ember);font-weight:700}
article{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;margin-top:12px}
section,details,#pref,.sheet{background:var(--paper);border-radius:18px;border:1px solid var(--line);padding:17px}
section{box-shadow:0 3px 0 #123e3210}section .row{margin-bottom:8px}
button,input,select,.pick{font:inherit;color:inherit;background:white;border-radius:10px;border:1px solid #c6d1ca;padding:8px 12px}
button,.pick,summary,label:has(input[type=radio]),select{cursor:pointer}
button:hover:enabled,.pick:hover{box-shadow:inset 0 0 0 2px #86b49f}
button:disabled,fieldset:disabled{opacity:.58;cursor:default}button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #e69744}
.primary,.pick{background:var(--forest);color:white;border-color:var(--forest);font-weight:bold}
.play{min-width:145px;font-size:18px}
label{font-size:14px}input[type=checkbox]{width:18px;height:18px;vertical-align:middle;accent-color:var(--forest)}
fieldset{border:0;min-width:0;margin:0;padding:0}legend{padding:0;font-weight:bold}
.scale{gap:6px;margin-top:6px}.scale legend{float:left;font-size:14px;min-width:100px;line-height:32px}
.scale label{flex:1;text-align:center}label:has(input[type=radio]){position:relative;background:#f4f6f1;border-radius:9px;padding:6px 10px}
label:has(input[type=radio]:checked){background:var(--peach);color:#78310c;box-shadow:inset 0 0 0 2px #e69c52;font-weight:bold}
label:has(input[type=radio]:focus-visible){outline:2px solid var(--forest)}
input[type=radio]{position:absolute;opacity:0;inset:0;margin:0;width:100%;height:100%;cursor:pointer}
.questions{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:12px 0 4px}
select,input:not([type]){display:block;width:100%;min-width:0;font-size:15px;margin-top:4px;padding:7px}
input:required:placeholder-shown{border-color:#b34128}
.controls{margin:10px 0;min-height:44px}.controls small{flex:1}
#pref{padding:10px 16px;display:flex;flex-wrap:wrap;gap:8px}
#pref legend{float:left;margin:6px 8px 6px 0}#pref label{flex:auto;text-align:center}
nav,footer{margin-top:14px}footer{border-top:1px solid var(--line);padding:12px 0}
#seats{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0}#seats div{padding:8px 12px;border-radius:10px;background:#eaece6}
#seats .ready{background:#d4e9d7}#seats .conflict,.test{background:#ffded0}.test{padding:12px;color:#922800}
#uploads button{font-size:14px;padding:4px 10px}#uploads>div{padding:6px 0;border-bottom:1px solid var(--line)}
table{width:100%;border-spacing:0;border:1px solid var(--line);background:white;border-radius:12px;overflow:hidden;text-align:left}
th,td{padding:10px 8px;white-space:nowrap}th{background:var(--forest);color:white;font-size:14px}tr:nth-child(even){background:#f0f3ec}
.scroll{overflow:auto}details{margin-top:8px}details p{overflow-wrap:anywhere}
@media(max-width:750px){main{padding:14px}article{grid-template-columns:1fr}section{padding:12px}.scale legend{min-width:85px}.scale label{padding:6px}#pref legend{float:none;width:100%}}
[hidden]{display:none!important}
</style><main>`;

const section=slot=>`<section><div class="row"><button class="primary play" id="play`+slot+`"></button>
<small id="heard`+slot+`"></small></div><fieldset id="fields`+slot+`" disabled></fieldset></section>`;

const listener=`<div id="task"><small id="part"></small><h1 id="question"></h1><p id="hint"></p>
<article>`+section("A")+section("B")+`</article>
<div class="controls"><button id="stop" disabled>停止播放</button>
<small role="status" id="msg"></small></div><fieldset id="pref" disabled></fieldset>
<nav><button id="prev">←　上一對</button><button id="next" class="primary" disabled>下一對</button></nav>
<footer>兩輪共 12 對，請用相同音量在安靜環境獨立完成。可以重聽。請勿填寫姓名、部門或聯絡資料。完成前關閉頁面會失去進度。</footer></div>
<section id="finish" hidden><h1>多謝你聽晒兩輪</h1>
<p>呢份紀錄只會下載到本機。請將 JSON 檔交回安排試聽嘅人。毋須透露姓名。</p>
<label><input id="attest" type="checkbox"> 我熟悉香港粵語，已親自獨立完成本次試聽，只使用一個席位。</label>
<nav><button id="back">返回第二輪</button><button class="primary" id="export" disabled>匯出匿名紀錄</button></nav>
<p id="saved" role="status"></p></section>`;

const dashboard=`<h1>五人盲聽匯總</h1>
<p>每位熟悉香港粵語的聽眾用一個獨立席位，各自打開一份 listen-1.html 至 listen-5.html。請勿互相傳閱評分。</p>
<section><div class="controls"><label class="pick">匯入本機紀錄<input type="file" id="upload" multiple accept=".json" hidden></label>
<button id="export" disabled>下載結果與五份原始紀錄</button></div>
<div id="seats"></div><p role="status" id="msg"></p><div id="uploads"></div></section>
<div id="results" hidden><h2 id="headline"></h2>
<p>每組須有最少 4 人同時較喜歡新版並辨中新版情緒，且新版自然度中位數至少 4 分。分數按原版 → 新版顯示。</p>
<div class="scroll"><table><thead><tr><th>片段</th><th>預設情緒</th><th>偏好新版</th><th>辨中</th><th>同時符合</th><th>自然度</th><th>感情</th><th>結果</th></tr></thead>
<tbody id="delivery"></tbody></table></div>
<h2>咬字、尾音與停頓</h2><p>有錯音或截尾時請另行覆聽。達到分數門檻不會核准或安裝音庫。</p>
<div id="notes"></div><h2>同一角色辨識</h2><p>只比較 AI 直出及同句 AI 錄音經變聲後的結果。未有真人收音，不能用於確認現場成效。</p>
<div class="scroll"><table><thead><tr><th>片段</th><th>同一角色</th><th>兩個角色</th><th>不確定</th></tr></thead><tbody id="voice"></tbody></table></div></div>
<footer>匯入及計算全在本機進行。請保留各席原始檔。席位只可防止誤計，主持人仍須確認五名不同聽眾親自參與。</footer>`;

function page(data, admin=false) {
  const content=JSON.stringify(data).replace(/</g,"\\u003c");
  const title=admin ? "主持人" : "匿名席 "+data.number;
  const code=(admin ? scorePanel.toString() : "")+"\n"+save.toString()+"\n("+
    (admin ? operator : listen).toString()+")("+content+");";
  return shared+(data.testOnly ? '<div class="test">TEST ONLY　合成測試，不計入正式試聽</div>' : "")+
    '<header><strong>飯糰聆聽室</strong><small>'+title+"　·　輪次 "+(data.panel||data.id).slice(0,8)+
    '</small><b id="done"></b></header><progress id="progress" max="'+(admin?5:12)+'" value="0"></progress>'+
    (admin ? dashboard : listener)+"</main><script>"+code+"</script></html>";
}

module.exports = page;
