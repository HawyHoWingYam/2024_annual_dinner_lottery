"use strict";

// Private local review only. No resources, network requests or automatic
// approvals. Personal text must be rendered as text nodes, never as markup.
function localReview(cards, meta) {
  const $ = id => document.getElementById(id);
  const voices = {female_lively:"明亮女聲", female_warm:"溫暖女聲", male_host:"男聲"};
  const traits = {lively:"元氣",warm:"親切",playful:"鬼馬",formal:"大方",calm:"沉穩"};
  const moods = {neutral:"自然",happy:"開心",excited:"興奮",surprised:"驚喜",tense:"緊張",touched:"感動",playful:"俏皮"};
  const categories = {
    "award-winner":"讀名","award-cover":"頒獎開場","soundboard":"預設句",
    "lottery-open":"開獎","lottery-redraw":"補抽","lottery-congrats":"祝賀"
  };
  const states = {pending:"待核", approved:"已核准", rejected:"拒絕", correction:"待更正"};
  const approved = new Set(), issues = new Map(), seen = new Set(), files = new Map();
  const history = [], renew = new Set();
  const storageKey = "mc-review-v1-" + meta.session;
  const clip = index => cards[index].trials[0];
  const token = index => clip(index).token;
  const status = i => issues.get(token(i))?.decision || (approved.has(token(i)) ? "approved" : "pending");
  const clean = text => text.replace(/\[\/?(?:JA|EN|YUE)\]/gi," ");
  let current = 0, playing, ctx, generation = 0, dirty = false, startedAt = 0, heardAt = 0;
  const report = text => { $("msg").textContent = text; };
  const edge = meta.channel === "edge";
  const roleKey = r => edge ? r.voiceId : [r.voiceId,r.personality,r.emotion].join("/");
  const applies = (card,role) => !role || (card.voice===role.voiceId &&
    (edge || card.category==="award-winner" || (card.personality===role.personality && card.emotion===role.emotion)));
  const inspected = () => meta.roles.find(r=>roleKey(r)===roleKey({
    voiceId:$("inspectVoice").value, personality:$("inspectTrait").value, emotion:$("inspectMood").value
  }));
  let scope;
  function log(action,listenMs=0) {
    const at=Date.now(), card=cards[current];
    const decisionMs=heardAt && ["approved","correction","rejected"].includes(action) ? Math.max(0,at-heardAt) : 0;
    history.push({action,at,listenMs,decisionMs,version:meta.version,takeId:card.takeId,
      token:token(current),scope:card.scopeHash});
    dirty=true;
    updateHistory();
  }
  function updateHistory() {
    $("history").textContent="累計試聽 "+Math.round(history.reduce((ms,h)=>ms+h.listenMs,0)/1000)+
      " 秒　完整播放 "+history.filter(e=>e.action==="heard").length+" 次";
  }

  function permissions() {
    const needsCheck=!$("confirmWrap").hidden && !$("confirmUse").checked;
    const disabled=status(current)!=="pending" || !seen.has(token(current)) || needsCheck ||
      Boolean(playing || $("comment").value.trim());
    $("approve").disabled=disabled;
    $("approveNext").disabled=disabled;
  }
  function setScope(role) {
    scope = role;
    for (const id of ["voice","category","decision","search"]) $(id).value = "";
    $("voice").disabled = Boolean(role);
    $("scope").hidden = !role;
    if (!role) return;
    $("inspectVoice").value = $("voice").value = role.voiceId;
    $("inspectTrait").value = role.personality;
    $("inspectMood").value = role.emotion;
    $("scopeLabel").textContent = "只看 "+voices[role.voiceId]+
      (edge ? "" : " · "+traits[role.personality]+" · "+moods[role.emotion]+"（含共用讀名）");
  }

  function availability() {
    const role = inspected();
    const matches = role ? cards.filter(c=>applies(c,role)) : [];
    const done=matches.filter(c=>approved.has(c.trials[0].token)).length;
    $("onlyRole").disabled = !matches.length;
    $("available").textContent = matches.length
      ? "本批備有 "+matches.length+" 段錄音，已核准 "+done+" 段。"+
        (edge ? "備援只按聲線區分。" : "同一聲線共用清晰讀名。")
      : "未有這個角色組合的錄音。請另建工作後核音。";
  }

  function list() {
    const v = $("voice").value, c = $("category").value, s = $("decision").value;
    const search = $("search").value.trim().toLowerCase();
    const matches = [];
    let pending = 0;
    const counts = {pending:0, approved:0, rejected:0, correction:0};
    $("choices").replaceChildren();
    cards.forEach((card,i) => {
      const state = status(i);
      counts[state]++;
      if (!applies(card,scope)) return;
      if ((s && s !== state) || (v && v !== card.voice) || (c && c !== card.category)) return;
      if (search && ![card.spoken,card.text,traits[card.personality],moods[card.emotion],String(i+1)]
        .some(x => x.toLowerCase().includes(search)) && !card.uses.some(u=>u.text.toLowerCase().includes(search))) return;
      if (state === "pending") pending++;
      const text = clean(card.spoken).slice(0,25);
      $("choices").append(new Option((i+1)+" · "+states[state]+"　"+text, i));
      matches.push(i);
    });
    $("choices").value = String(current);
    $("matches").textContent = "符合 "+matches.length+" 句";
    $("progress").value = counts.approved/cards.length;
    $("count").textContent = "已核准 "+counts.approved+" / "+cards.length;
    $("summary").textContent = "待核 "+counts.pending+"　待更正 "+counts.correction+"　拒絕 "+counts.rejected;
    $("nextPending").disabled = !pending;
    $("nextPending").textContent = (scope ? "本角色" : "")+"下一句待核（"+pending+"）";
    $("prev").disabled = !matches.some(i=>i<current);
    $("next").disabled = !matches.some(i=>i>current);
    availability();
    return matches;
  }

  function stop() {
    generation++;
    if (playing) {
      const ms=Math.max(0,Math.round((ctx.currentTime-startedAt)*1000));
      log("stopped",Math.min(ms,clip(current).durationMs));
      playing.onended = null;
      playing.stop();
      playing = null;
    }
    $("stop").disabled = true;
    permissions();
  }

  function show(i) {
    stop();
    $("detail").hidden = false;
    $("empty").hidden = true;
    current = i;
    heardAt = 0;
    const card = cards[i], t = clip(i), state = status(i);
    const name = card.category === "award-winner";
    const delivery = name ? "穩定讀名" : meta.channel === "edge" ? "Edge 備援" :
      traits[card.personality]+" · "+moods[card.emotion];
    $("heading").textContent = (i+1)+" / "+cards.length+"　"+categories[card.category];
    $("state").textContent = states[state];
    $("state").className = state;
    $("role").textContent = voices[card.voice]+" · "+delivery;
    $("line").textContent = clean(card.spoken);
    $("uses").hidden = card.uses.length < 2;
    $("uses").open = !$("uses").hidden;
    $("usageLabel").textContent = "這段錄音用於 "+card.uses.length+" 個位置，查看所有原稿";
    $("usages").textContent = card.uses.map(u=>"工作表第 "+u.number+" 項　"+clean(u.text)).join("\n");
    $("original").textContent = card.uses.length===1 && card.text !== card.spoken ? (name ? "畫面原文　" : "原稿　") + clean(card.text) : "";
    $("timing").textContent = (t.durationMs/1000).toFixed(2)+" 秒 · "+t.ext.toUpperCase()+
      (t.lufs == null ? "" : " · "+t.lufs+" LUFS")+" · "+
      ({measured:"實測時間軸",estimated:"估算時間軸",aligned:"已對齊時間軸"}[t.timingSource]);
    $("segments").textContent = t.segments.map(s=>s.lang+"　"+s.startMs+"–"+s.endMs+" ms　"+s.text).join("\n");
    $("take").textContent = t.file;
    $("adjustment").hidden = !t.adjustment;
    if (t.adjustment) {
      const adjusted = t.adjustment.some(a=>a.adjusted);
      $("method").textContent = adjusted ? "本機調整 · 查看原節拍與目標" : "沿用原節拍 · 查看設定";
      $("settings").textContent = t.adjustment.map((a,j) =>
        "第 "+(j+1)+" 段　原設定 "+a.sourceRate+"% / "+a.sourcePitch+" Hz"+
        "\n目標 "+a.targetRate+"% / "+a.targetPitch+" Hz"+
        (a.tempoChange || a.emphasisDb ? "\n分句語速調整 "+a.tempoChange+" 個百分點　重音 "+a.emphasisDb+" dB" : "")+
        "\n成品語速 "+a.effectiveRate+"%　估算音高偏移 "+a.estimatedPitch+" Hz"+
        (!a.voicedReferenceHz && a.targetPitch !== a.sourcePitch ? "（未能辨別基頻，保留原音高）" : "")
      ).join("\n\n");
    }
    const recheck=renew.has(t.token);
    $("confirmWrap").hidden=state!=="pending" || (card.uses.length===1 && !t.replacement && !t.unverified && !recheck);
    $("confirmUse").checked=false;
    $("confirmText").textContent=(recheck ? "上次未核對目前用途。":"")+
      (t.replacement ? "錄音已更換，請確認聲線來源。":"")+
      (t.unverified ? "缺少來源對照，請親自確認聲線及錄音來源。":"")+
      "我已核對這段聲線及全部 "+card.uses.length+" 個使用位置。";
    $("undo").disabled = state === "pending";
    $("comment").value = issues.get(t.token)?.comment || "";
    permissions();
    list();
    report(state === "pending" ? "請聽完整句，再確認發音、聲線、語氣同時間軸。" : "如需改動，請先退回待核。");
  }

  async function play() {
    stop();
    const id = generation, t = clip(current);
    try {
      ctx ||= new AudioContext();
      await ctx.resume();
      const file = files.get(t.file.split("/").pop());
      if (!t.audio && !file) throw new Error("請先揀選本次工作嘅 takes 資料夾。");
      const bytes = t.audio ? Uint8Array.from(atob(t.audio),c=>c.charCodeAt(0)).buffer : await file.arrayBuffer();
      const hash = await crypto.subtle.digest("SHA-256",bytes);
      if (Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join("") !== t.sha256) {
        throw new Error("錄音已變更，請重新製作核音頁。");
      }
      const buffer = await ctx.decodeAudioData(bytes);
      if (generation !== id) return;
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(ctx.destination);
      node.onended = () => {
        if (generation !== id) return;
        playing = null;
        $("stop").disabled = true;
        seen.add(t.token);
        log("heard",t.durationMs);
        heardAt=Date.now();
        permissions();
        report("已播畢。核對無誤後先核准，下一句仍需自行確認。");
      };
      playing = node;
      startedAt=ctx.currentTime;
      heardAt=0;
      permissions();
      node.start();
      $("stop").disabled = false;
      report("播放中…");
    } catch (err) { if (id === generation) report("未能播放　"+err.message); }
  }

  function decide(decision) {
    const t = token(current);
    if (decision !== "pending" && status(current) !== "pending") return report("請先退回待核。");
    const comment = $("comment").value.trim();
    if (decision === "correction" && !comment) return report("請先填寫建議讀音或要修正嘅地方。");
    permissions();
    if (decision === "approved" && $("approve").disabled) return report("請完整試聽、確認使用位置及清除更正備註。");
    stop();
    approved.delete(t);
    issues.delete(t);
    if (decision === "approved") { approved.add(t); renew.delete(t); }
    else if (decision !== "pending") issues.set(t, {token:t, takeId:cards[current].takeId, decision, comment});
    if (decision === "pending") seen.delete(t);
    log(decision);
    show(current);
    report("已標示為「"+states[decision]+"」。記得暫存或匯出進度。");
    return true;
  }

  function record() {
    const scopes = {};
    cards.forEach((c,i)=>{ if (approved.has(token(i))) scopes[token(i)]=c.scopeHash; });
    return {schema:2, version:meta.version, channel:meta.channel, cursor:token(current),
      role:scope ? roleKey(scope) : undefined,
      filters:{voice:$("voice").value,category:$("category").value,decision:$("decision").value},
      scopes,history,renew:[...renew],
      approved:[...approved], flags:[...issues.values()]};
  }
  function restore(receipt) {
    if (!Array.isArray(receipt?.approved) || !Array.isArray(receipt.renew || []) ||
        !Array.isArray(receipt.flags || []) || (receipt.channel && receipt.channel !== meta.channel)) {
      throw new Error("檔案不屬於這個音庫。");
    }
    const incoming = new Set(receipt.approved);
    const flags = new Map((receipt.flags || []).filter(x=>["rejected","correction"].includes(x.decision))
      .map(x=>[x.token,x]));
    const allowed = new Set(cards.map((_,i)=>token(i)));
    const valid = [...incoming,...flags.keys()].filter(t=>allowed.has(t));
    const takes = new Set(cards.map(c=>c.takeId));
    const prior=(Array.isArray(receipt.history) ? receipt.history : []).filter(e=>e && takes.has(e.takeId)
      && Number.isSafeInteger(e.listenMs) && e.listenMs>=0 && Number.isSafeInteger(e.decisionMs) && e.decisionMs>=0
      && ["heard","stopped","approved","rejected","correction","pending"].includes(e.action));
    if (!valid.length && !allowed.has(receipt.cursor) && !prior.length) throw new Error("找不到相符的錄音或時間軸。");
    if (dirty && !confirm("載入會取代本頁未儲存的決定。確定繼續？")) return;
    stop();
    seen.clear();
    approved.clear();
    issues.clear();
    renew.clear();
    history.length=0;
    for (const event of prior) history.push(event);
    updateHistory();
    for (const t of receipt.renew || []) if (allowed.has(t)) renew.add(t);
    cards.forEach((card,i)=>{
      const t = token(i);
      const flag = flags.get(t);
      if (flag) issues.set(t, {token:t, takeId:card.takeId, decision:flag.decision, comment:String(flag.comment||"").slice(0,240)});
      else if (incoming.has(t)) {
        if (receipt.schema===2 && !renew.has(t) && card.scopeHash && receipt.scopes?.[t]===card.scopeHash) approved.add(t);
        else renew.add(t);
      }
    });
    const cursor = cards.findIndex((_,i)=>token(i)===receipt.cursor);
    const pending = cards.findIndex((_,i)=>status(i)==="pending");
    dirty = false;
    const index = cursor>=0 ? cursor : Math.max(0,pending);
    setScope(meta.roles.find(r=>roleKey(r)===receipt.role && applies(cards[index],r)));
    const filters=receipt.filters || {};
    if (!scope && filters.voice===cards[index].voice) $("voice").value=filters.voice;
    if (filters.category===cards[index].category) $("category").value=filters.category;
    if (Object.hasOwn(states,filters.decision)) $("decision").value=filters.decision;
    const order=list();
    if (!order.length) $("decision").value="";
    show(order.includes(index) || !order.length ? index : order.find(i=>i>index) ?? order[0]);
    report("已載入 "+(approved.size+issues.size)+" 項相符決定。"+
      (renew.size ? renew.size+" 段缺少目前用途確認，已退回待核。":"")+"改動過嘅錄音須重新核音。");
  }
  function filter() {
    const order = list();
    if (order.length) return show(order[0]);
    stop();
    $("detail").hidden = true;
    $("empty").hidden = false;
  }
  function navigate(direction) {
    const order = list();
    const target = direction===1 ? order.find(i=>i>current) : order.reverse().find(i=>i<current);
    if (target == null) return report("呢個篩選範圍再無其他句子。");
    show(target);
  }
  function nextPending(playNext) {
    const pending=list().filter(i=>status(i)==="pending");
    const next=pending.find(i=>i>current) ?? pending[0];
    if (next===undefined) return report("目前篩選範圍已無待核錄音。請暫存或匯出進度。");
    show(next);
    if (playNext) return play();
  }
  $("title").textContent = (meta.channel==="edge" ? "Edge 備援" : "角色聲線")+" · 逐句核音";
  $("version").textContent = "版本 "+meta.version+(meta.checked ? " · 已核對本次來源" : " · 工作快照，封裝前請核對最新名單");
  for (const [id,choices,initial] of [["inspectVoice",voices,meta.roles[0].voiceId],
    ["inspectTrait",traits,meta.roles[0].personality],["inspectMood",moods,meta.roles[0].emotion]]) {
    for (const [value,label] of Object.entries(choices)) $(id).append(new Option(label,value));
    $(id).value = initial;
    $(id).disabled = meta.channel==="edge" && id!=="inspectVoice";
    $(id).onchange = availability;
  }
  $("picker").hidden = meta.inline;
  $("loadFiles").onchange = e=>{
    stop();
    files.clear();
    seen.clear();
    permissions();
    for (const file of e.target.files) {
      if (file.webkitRelativePath && file.webkitRelativePath!=="takes/"+file.name) continue;
      files.set(file.name,file);
    }
    const count = cards.filter(c=>files.has(c.trials[0].file.split("/").pop())).length;
    $("loaded").textContent = "已找到 "+count+" / "+cards.length+" 個錄音檔，試聽前逐一核對內容。"+
      (count===cards.length ? "" : "請檢查是否選對本次的 takes 資料夾。");
  };
  $("onlyRole").onclick = ()=>{
    const role = inspected();
    if (role) { setScope(role); filter(); }
  };
  $("clearRole").onclick = ()=>{ setScope(); show(current); };
  for (const [id,options] of [["voice",voices],["category",categories],["decision",states]]) {
    for (const [value,label] of Object.entries(options)) {
      if (id==="decision" || cards.some(c=>c[id]===value)) $(id).append(new Option(label,value));
    }
    $(id).onchange = filter;
  }
  $("search").oninput = filter;
  $("choices").onchange = e=>show(Number(e.target.value));
  $("prev").onclick = ()=>navigate(-1);
  $("next").onclick = ()=>navigate(1);
  $("nextPending").onclick = ()=>nextPending(false);
  $("play").onclick = play;
  $("stop").onclick = ()=>{stop(); report("已停止。");};
  $("approve").onclick = ()=>decide("approved");
  $("confirmUse").onchange = permissions;
  $("comment").oninput = permissions;
  $("approveNext").onclick = ()=>{ if (decide("approved")) return nextPending(true); };
  $("undo").onclick = ()=>decide("pending");
  $("reject").onclick = ()=>decide("rejected");
  $("correct").onclick = ()=>decide("correction");
  $("save").onclick = ()=>{
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(record(),null,2)],{type:"application/json"}));
    link.download = approved.size === cards.length ? "approved.json" : meta.version+"-progress.json";
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),6000);
    dirty = false;
    report("已匯出進度。核音未齊時無法製作正式音庫。");
  };
  $("stash").onclick = ()=>{
    try { localStorage.setItem(storageKey,JSON.stringify(record())); dirty=false; report("已暫存於本機瀏覽器。"); }
    catch { report("瀏覽器無法暫存，請匯出進度檔。"); }
  };
  $("restore").onclick = ()=>{
    try {
      const saved = localStorage.getItem(storageKey);
      if (!saved) return report("未有本頁暫存。請改用匯入進度檔。");
      restore(JSON.parse(saved));
    } catch(err) { report("無法載入暫存　"+err.message); }
  };
  $("forget").onclick = ()=>{
    if (!confirm("只清除這個版本的瀏覽器暫存，保留頁面上的決定？")) return;
    try { localStorage.removeItem(storageKey); report("已清除本機暫存。"); }
    catch { report("請在瀏覽器內清除暫存。"); }
  };
  $("resume").onchange = async e=>{
    try { restore(JSON.parse(await e.target.files[0].text())); }
    catch (err) { report("無法載入進度檔　"+err.message); }
    e.target.value = "";
  };
  window.addEventListener("beforeunload", e=>{ if (dirty) { e.preventDefault(); e.returnValue=""; } });
  updateHistory();
  show(0);
}

module.exports = (cards,meta) => {
  const data = JSON.stringify(cards).replace(/</g,"\\u003c");
  const info = JSON.stringify(meta).replace(/</g,"\\u003c");
  return `<!doctype html><html lang="zh-HK"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
<title>飯糰主持 · 本機核音</title><style>
*{box-sizing:border-box}body{margin:0;background:#f8f5ef;color:#173d38;font:16px/1.5 "Microsoft JhengHei",sans-serif}
main{max-width:1140px;margin:auto;padding:22px}header,nav,.row{display:flex;gap:10px;justify-content:space-between;align-items:center;flex-wrap:wrap}
h1{font-size:26px;margin:0}h2{font-size:24px;margin:10px 0;overflow-wrap:anywhere}p{margin:10px 0}small{font-size:14px}
progress{width:100%;accent-color:#147066}button,select,input,textarea,.btn{font:inherit;border:1px solid #ccd8d4;
border-radius:9px;padding:8px 11px;color:#164b44;background:white;max-width:100%}
button,.btn,select{cursor:pointer}button:hover:enabled,.btn:hover{border-color:#347467}button:disabled{opacity:.35;cursor:default}
.primary,#play,#save{background:#145f55;color:white;border-color:#145f55}#reject,.rejected,.correction{color:#a34026}
#usages{max-height:145px;overflow:auto;padding:8px;background:#f5f8f6}#confirmWrap{margin:9px 0}
#confirmUse{width:18px;height:18px;vertical-align:middle;accent-color:#145f55}
#approve{padding:10px 22px}.approved{color:#11715f}.warning{background:#fbe6cf;border-radius:10px;padding:10px;color:#7c361c}
.grid{display:grid;grid-template-columns:minmax(250px,32%) minmax(0,1fr);gap:16px;margin-top:14px}
aside,article{background:white;padding:19px;border-radius:16px}aside select,aside input,textarea{width:100%;margin:4px 0}
#choices{min-height:226px;padding:5px}option{padding:5px}#role,#timing,#msg{color:#37645d}#msg{min-height:24px;font-weight:bold}
#original,#settings,#segments,#take,#usages{white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px}
summary{cursor:pointer;color:#24625c}details{margin-top:10px}hr{border:none;border-top:1px solid #dce4df;margin:15px 0}
#state{font-weight:bold}footer{margin-top:16px}.bar{display:flex;gap:8px;flex-wrap:wrap}#play{min-width:124px}
@media(max-width:760px){main{padding:12px}.grid{display:flex;flex-direction:column-reverse}#choices{height:180px;min-height:0}h2{font-size:21px}}
</style><main>
<header><div><h1 id="title"></h1><small id="version"></small></div><div><strong id="count"></strong><br><small id="summary"></small></div></header>
<progress id="progress" max="1"></progress>
<small id="history"></small>
<p class="warning"><b>只限本機核音。</b> 本頁、音檔及更正備註可能包含個人資料。切勿上傳、公開分享或交給網上工具。離開前請暫存或匯出進度。</p>
<div class="bar"><button id="stash">暫存本機</button><button id="restore">載入暫存</button><button id="save">匯出進度</button>
<label class="btn">匯入進度檔<input id="resume" type="file" accept=".json" hidden></label>
<button id="forget">清除暫存</button></div>
<p id="picker">請揀選工作目錄內嘅 takes 資料夾 <input id="loadFiles" type="file" webkitdirectory multiple>
<small id="loaded" role="status"></small></p>
<details open><summary>查詢本批支援的角色組合</summary>
<div class="bar"><select id="inspectVoice" aria-label="查核聲線"></select>
<select id="inspectTrait" aria-label="查核性格"></select>
<select id="inspectMood" aria-label="查核情緒"></select>
<button id="onlyRole">只看這個角色</button></div><p id="available" role="status"></p></details>
<div id="scope" hidden><strong id="scopeLabel"></strong> <button id="clearRole">取消角色限定</button></div>
<div class="grid"><aside>
<label>核音清單<select id="decision"><option value="">全部狀態</option></select></label>
<select aria-label="聲線" id="voice"><option value="">全部聲線</option></select>
<select aria-label="分類" id="category"><option value="">全部分類</option></select>
<input id="search" type="search" autocomplete="off" placeholder="搜尋文字、性格或情緒">
<small id="matches"></small><select aria-label="對白" id="choices" size="12"></select></aside>
<p id="empty" hidden>沒有符合條件的錄音，請更改篩選或搜尋文字。</p>
<article id="detail"><div class="row"><strong id="heading"></strong><span id="state"></span></div>
<p id="role"></p><h2 id="line"></h2><p id="original"></p><small id="timing"></small>
<details id="uses"><summary id="usageLabel"></summary><p id="usages"></p></details>
<details id="adjustment"><summary id="method"></summary><p id="settings"></p>
<small>用本機舊節拍調速及調音。Hz 為相對原引擎設定嘅估計偏移，按有聲段基頻換算。實際每個字嘅音高會變，請逐句聽辨。</small></details>
<details><summary>時間軸及錄音編號</summary><p id="segments"></p><p id="take"></p></details>
<hr><div class="bar"><button id="play">▶　試聽</button><button id="stop">停止</button></div>
<p id="msg" role="status"></p>
<label>更正或拒絕原因<textarea id="comment" rows="2" maxlength="240" autocomplete="off" placeholder="例如某個字嘅讀音、尾音或停頓。填妥後按「要求更正」。"></textarea></label>
<p id="confirmWrap" class="warning" hidden><label><input id="confirmUse" type="checkbox"> <span id="confirmText"></span></label></p>
<div class="bar"><button id="approve" disabled>核准此句</button><button id="approveNext" class="primary" disabled>核准此句並試聽下一句</button><button id="correct">要求更正</button>
<button id="reject">拒絕此句</button><button id="undo">退回待核</button></div>
<hr><nav><button id="prev">上一句</button><button id="nextPending">下一句待核</button><button id="next">下一句</button></nav>
</article></div><footer><small>更正只會寫入核音紀錄，不會改動原名或音檔。核准會綁定稿件、角色、時間軸同錄音內容。核對全套後再匯出 approved.json。</small></footer>
</main><script>(`+localReview.toString()+")("+data+","+info+")</script></html>";
};
