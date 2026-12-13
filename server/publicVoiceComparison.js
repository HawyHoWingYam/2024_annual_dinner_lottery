"use strict";

const {PERSONALITIES,EMOTIONS} = require("./speechPlan");

// Only validated fixed public scripts. Use native relative audio paths so the
// audition works offline without bundling hundreds of megabytes in one HTML.
function compare(rows, labels) {
  const $ = id => document.getElementById(id);
  const roles = new Set(rows.map(c=>[c.v,c.p,c.e].join("/")));
  const cues = new Map(rows.map(c=>[c.key,c.text]));
  $("summary").textContent = roles.size+" 組聲線、性格、情緒 · "+cues.size+" 句 · "+rows.length+" 段錄音";
  for (const [key,text] of cues) $("cue").append(new Option(text.slice(0,25),key));
  const panels = [];
  function populate(node, choices) {
    for (const [id,label] of choices) node.append(new Option(label,id));
  }
  function refresh() {
    const key = $("cue").value;
    $("line").textContent = cues.get(key);
    for (const panel of panels) {
      const [v,p,e] = panel.selects.map(s=>s.value);
      const found = rows.find(r=>r.v===v && r.p===p && r.e===e && r.key===key);
      panel.player.pause();
      panel.player.removeAttribute("src");
      if (found) {
        panel.player.src = found.file;
        panel.detail.textContent = (found.duration/1000).toFixed(2)+" 秒　"+
          (found.shaping || (found.adjusted ? "本機調速及調音" : "原有節拍")) +
          (found.limited ? " · 音高已保守限幅" : "");
      } else panel.detail.textContent = "這個組合未有錄音";
      panel.player.load();
    }
  }
  for (const [i,box] of Array.from(document.querySelectorAll("section")).entries()) {
    const selects = Array.from(box.querySelectorAll("select"));
    const player = box.querySelector("audio");
    const detail = box.querySelector("p");
    populate(selects[0],labels.voices);
    populate(selects[1],labels.personalities);
    populate(selects[2],labels.emotions);
    const preferred = (i===0
      ? rows.find(r=>r.v===rows[0].v && r.p==="lively" && r.e==="happy") || rows[0]
      : rows.find(r=>r.v===rows[0].v && r.p==="playful" && r.e==="neutral") || rows.at(-1));
    selects.forEach((s,j)=>{
      s.value = [preferred.v,preferred.p,preferred.e][j];
      s.onchange = refresh;
    });
    player.onplay = () => { for (const q of panels) if (q.player!==player) q.player.pause(); };
    player.onerror = () => { if (player.hasAttribute("src")) detail.textContent = "錄音讀取失敗，請保留同一目錄的 takes 資料夾"; };
    panels.push({selects,player,detail});
  }
  $("cue").onchange = refresh;
  $("next").onclick = () => {
    $("cue").selectedIndex = ($("cue").selectedIndex+1)%cues.size;
    refresh();
  };
  $("copy").onclick = () => {
    panels[0].selects.forEach((s,j)=>{panels[1].selects[j].value=s.value;});
    refresh();
  };
  refresh();
}

function shape(parts) {
  if (!parts?.some(p=>p.tempoChange || p.emphasisDb)) return "";
  const first=parts[0], last=parts.at(-1);
  const tempo=last.tempoChange-first.tempoChange;
  const gain=last.emphasisDb-first.emphasisDb;
  return (tempo<0 ? "尾句收慢" : tempo>0 ? "尾句加快" : "語速平穩")+
    (gain>0 ? "、加重尾句" : "、突出起句");
}

module.exports = cards => {
  const rows = cards.map(card=>({
    v:card.voice, p:card.personality, e:card.emotion, key:card.key,
    text:card.spoken.replace(/\[\/?(?:JA|EN|YUE)\]/gi," "), file:card.trials[0].file,
    duration:card.trials[0].durationMs, adjusted:Boolean(card.trials[0].adjustment?.some(p=>p.adjusted)),
    limited:Boolean(card.trials[0].adjustment?.some(a=>Math.abs(a.estimatedPitch-a.targetPitch)>.1)),
    shaping:shape(card.trials[0].adjustment)
  }));
  const labels = {
    voices:Object.entries({female_lively:"明亮女聲",female_warm:"溫暖女聲",male_host:"男聲"})
      .filter(([id])=>rows.some(r=>r.v===id)),
    personalities:PERSONALITIES.map(p=>[p.id,p.label]),
    emotions:EMOTIONS.map(p=>[p.id,p.label])
  };
  const json = object => JSON.stringify(object).replace(/</g,"\\u003c");
  const panel = title => '<section><strong>'+title+'</strong><label>聲線<select></select></label>'+
    '<label>性格<select></select></label><label>情緒<select></select></label>'+
    '<audio controls preload="none"></audio><p></p></section>';
  return '<!doctype html><html lang="zh-HK"><meta charset="utf-8">'+
    '<meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; media-src \'self\' file:; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'">'+
    '<title>飯糰主持 · 聲線對照</title><style>'+
    'body{background:#f7f4ea;color:#153e38;margin:0;font:16px/1.6 "Microsoft JhengHei",sans-serif}main{max-width:840px;margin:auto;padding:24px}'+
    'h1,h2{font-size:26px;margin:6px 0}h2{border-left:5px solid #c45135;padding-left:16px;font-size:22px;margin:22px 0}'+
    'article,nav,label{display:flex;flex-wrap:wrap;align-items:center;gap:10px;justify-content:space-between}section{padding:22px;flex:1 1 250px;border-radius:16px;background:white}'+
    'strong{font-size:22px}select,button{background:white;font:inherit;cursor:pointer;border-radius:10px;border:1px solid #b0c6bf;color:#145550;padding:8px 14px;max-width:100%}'+
    'button{background:#155f57;color:white}label{margin:14px 0}label select{width:70%}audio{width:100%;margin-top:12px}p{margin:6px 0 18px}footer{margin-top:28px}</style>'+
    '<main><h1>飯糰主持 · 聲線對照</h1><p id="summary"></p><nav><select aria-label="揀選對白" id="cue"></select>'+
    '<button id="next">下一句</button><button id="copy">複製 A 設定到 B</button></nav><h2 id="line"></h2><article>'+
    panel("A")+panel("B")+'</article><footer>請用同一句比較 A 同 B。建議逐次改一個選項，聽清楚字音、重拍同停頓。'+
    '錄音沿用同一批固定公開節拍，再按設定於本機調速、調音及調整分句重音。各版本的演繹有機會相近。'+
    '本頁只供試聽，不會核准或啟用錄音。搬動頁面時請一併保留 takes 資料夾。</footer></main>'+
    '<script>('+compare.toString()+')('+json(rows)+','+json(labels)+')</script></html>';
};
