"use strict";

// Serialized into a standalone HTML file. Use textContent for CSV and model data.
function reviewApp(cards, pilot, preview) {
  const $ = id => document.getElementById(id);
  const button = (text, click) => {
    const node = document.createElement("button");
    node.textContent = text;
    node.onclick = click;
    return node;
  };
  const seen = new Set(), approved = new Set(), files = new Map();
  const titles = ["咬字同粵語聲調", "抑揚頓挫同停頓", "感情自然度"];
  const voices = {female_lively: "明亮女聲", female_warm: "溫暖女聲", male_host: "男聲"};
  let current = 0, playback, context, generation = 0;
  if (pilot) {
    for (let i = cards.length - 1; i >= 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [cards[i], cards[j]] = [cards[j], cards[i]];
    }
    for (const card of cards) {
      if (Math.random() < 0.5) card.trials.reverse();
      for (const trial of card.trials) trial.ratings = {};
    }
  }
  function stop() {
    generation++;
    if (playback) {
      playback.onended = null;
      playback.stop();
      playback = null;
    }
    $("msg").textContent = "";
  }
  async function play(t, label) {
    stop();
    const id = generation;
    try {
      context ||= new AudioContext();
      await context.resume();
      const file = files.get(t.file.split("/").pop());
      if (!t.audio && !file) throw new Error("請先選取本次工作嘅 takes 資料夾。");
      const raw = t.audio ? Uint8Array.from(atob(t.audio), ch => ch.charCodeAt(0)).buffer : await file.arrayBuffer();
      const hash = await crypto.subtle.digest("SHA-256", raw);
      if (Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,"0")).join("") !== t.sha256) {
        throw new Error("內容已變更，請重新建立試聽頁。");
      }
      const buffer = await context.decodeAudioData(raw);
      if (id !== generation) return;
      const node = context.createBufferSource();
      node.buffer = buffer;
      node.connect(context.destination);
      playback = node;
      $("msg").textContent = "播放中  " + label;
      node.onended = () => {
        if (id !== generation) return;
        playback = null;
        seen.add(t.token);
        draw();
        $("msg").textContent = label + " 已播畢";
      };
      node.start();
    } catch (error) {
      if (id === generation) $("msg").textContent = "未能播放  " + error.message;
    }
  }
  function download(name, content) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(content, null, 2)], {type:"application/json"}));
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 6000);
  }
  function finish() {
    stop();
    if (!pilot) return download("approved.json", {approved: [...approved]});
    const rows = cards.map(c => ({
      cue: c.key, voice: c.voice, ratings: c.trials.map((t,i) => ({
        slot: "AB"[i], version: t.baseline ? "原版" : "試音版", sha256:t.sha256,
        durationMs: t.durationMs, lufs: t.lufs, scores: t.ratings
      }))
    }));
    $("reveal").hidden = false;
    $("reveal").textContent = rows.map((row,i) => String(i+1) + "　" + voices[row.voice] + "　" +
      row.ratings.map(t => t.slot + " " + t.version + "（" + Object.values(t.scores).join(" / ") + "）").join("　")).join("\n");
    download("pilot-ratings.json", {results: rows});
  }
  function complete(t) {
    if (preview) return seen.has(t.token);
    return pilot ? seen.has(t.token) && titles.every(k => t.ratings[k]) : approved.has(t.token);
  }
  function progress() {
    const count = cards.filter(c => c.trials.every(complete)).length;
    $("count").textContent = "第 " + (current + 1) + " / " + cards.length + " 組　·　完成 " + count;
    $("progress").value = count / cards.length;
    $("save").disabled = pilot ? count < cards.length : !count;
  }
  function draw() {
    stop();
    const card = cards[current];
    $("prev").disabled = !current;
    $("next").disabled = current === cards.length - 1;
    $("role").textContent = voices[card.voice] + (pilot ? "" : "　" + card.personality + " / " + card.emotion);
    $("text").textContent = card.spoken.replace(/\[\/?(?:JA|EN|YUE)\]/gi, " ");
    if (preview) $("choose").value = String(current);
    $("original").textContent = card.text !== card.spoken ? "原稿　" + card.text : "";
    $("clips").replaceChildren();
    for (const [i, t] of card.trials.entries()) {
      const slot = pilot ? "AB"[i] : "錄音";
      const box = document.createElement("section");
      box.append(button("▶　試聽 " + slot + (seen.has(t.token) ? "　✓" : ""), () => play(t, slot)));
      if (pilot) {
        for (const title of titles) {
          const label = document.createElement("label");
          label.textContent = title;
          const select = document.createElement("select");
          select.append(new Option("評分", ""));
          for (let n = 1; n <= 5; n++) select.append(new Option(n + " 分", String(n)));
          select.value = t.ratings[title] || "";
          select.disabled = !seen.has(t.token);
          select.onchange = () => { t.ratings[title] = Number(select.value); progress(); };
          label.append(select);
          box.append(label);
        }
      } else {
        const detail = document.createElement("p");
        detail.textContent = t.durationMs + " ms　" + t.timingSource + "\n" +
          t.segments.map(s => s.lang + " " + s.startMs + "–" + s.endMs + "　" + s.text).join("\n");
        const approve = button(approved.has(t.token) ? "撤回核准" : "確認發音、聲線、語氣、時間軸", () => {
          if (approved.has(t.token)) approved.delete(t.token);
          else approved.add(t.token);
          draw();
        });
        approve.disabled = !seen.has(t.token);
        box.append(detail);
        if (!preview) box.append(approve);
      }
      $("clips").append(box);
    }
    progress();
  }
  $("prev").onclick = () => { current--; draw(); };
  $("next").onclick = () => { current++; draw(); };
  $("stop").onclick = stop;
  $("save").onclick = finish;
  $("load").hidden = pilot || preview;
  $("loadFiles").onchange = e => {
    files.clear();
    for (const file of e.target.files) files.set(file.name, file);
  };
  $("resume").onchange = async e => {
    try {
      const receipt = JSON.parse(await e.target.files[0].text());
      const tokens = new Set(receipt.approved);
      for (const card of cards) {
        const t = card.trials[0];
        if (tokens.has(t.token)) { approved.add(t.token); seen.add(t.token); }
      }
      current = Math.max(0, cards.findIndex(c => !approved.has(c.trials[0].token)));
      draw();
    } catch { $("msg").textContent = "未能讀取核音紀錄。"; }
  };
  $("title").textContent = pilot ? "飯糰主持盲聽" : "逐句核音";
  $("help").textContent = pilot
    ? "每組字句相同，次序隨機。聽完 A 同 B，逐項打 1 至 5 分，5 分最好。完成六組再揭曉。"
    : "請以本機檔案試聽。每句播完再核准，完成後下載紀錄。可用已儲存嘅紀錄繼續核音。";
  $("save").textContent = pilot ? "揭曉並儲存評分" : "下載核音紀錄";
  if (preview) {
    $("title").textContent = "飯糰主持試聽室";
    $("help").textContent = "男女聲各 11 句。揀選對白，再按試聽。呢個版本只收錄公開預設句，未經真人核音。";
    $("save").hidden = true;
    $("choose").hidden = false;
    cards.forEach((card, i) => {
      $("choose").append(new Option(voices[card.voice] + " · " + card.spoken.split("[")[0].slice(0,20), String(i)));
    });
    $("choose").onchange = () => { current = Number($("choose").value); draw(); };
  }
  draw();
}

module.exports = (cards, pilot, preview = false) => {
  const data = JSON.stringify(cards).replace(/</g, "\\u003c");
  return '<!doctype html><html lang="zh-HK"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'">' +
    '<title>飯糰主持試聽室</title><style>' +
    'body{background:#f7f3eb;color:#1d3a39;margin:0;font:16px/1.55 "Microsoft JhengHei",sans-serif}' +
    'main{margin:3vh auto;max-width:790px;padding:20px}h1{margin:0;font-size:29px}p,pre{white-space:pre-wrap;overflow-wrap:anywhere}' +
    'header,nav,label{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}' +
    'progress{width:100%;accent-color:#c45638;margin:8px 0 16px}article{border-left:5px solid #ce6949;padding:0 18px;margin-bottom:20px}' +
    'h2{font-size:23px;margin:8px 0}#clips{display:flex;gap:14px;flex-wrap:wrap}section{padding:22px;border-radius:18px;flex:1 1 240px;background:white}' +
    'button,select{font:inherit;cursor:pointer;border-radius:10px;padding:10px 15px;background:#145e56;color:white;border:0}' +
    'button:disabled{opacity:.45;cursor:default}button:hover:enabled{background:#0c453d}select{padding:6px 10px;background:#f4eee3;color:#183735}' +
    'label{margin-top:14px}section button{width:100%;font-weight:bold}#save{background:#ad482f}#msg{min-height:25px;color:#813515}' +
    '#count,#role{font-weight:bold}input{max-width:100%}#load{padding:14px 0}</style>' +
    '<main><header><h1 id="title"></h1><span id="count"></span></header><p id="help"></p>' +
    '<div id="load"><label>選取 takes 資料夾<input type="file" webkitdirectory multiple id="loadFiles"></label>' +
    '<label>載入已有核音紀錄<input type="file" accept=".json" id="resume"></label></div>' +
    '<select id="choose" aria-label="揀選對白" style="background:#fff;max-width:100%" hidden></select><progress id="progress" max="1"></progress><article><div id="role"></div><h2 id="text"></h2><div id="original"></div></article>' +
    '<div id="clips"></div><p id="msg" role="status"></p><nav><button id="prev">上一組</button><button id="stop">停止</button>' +
    '<button id="next">下一組</button><button id="save"></button></nav><pre id="reveal" hidden></pre></main>' +
    '<script>(' + reviewApp.toString() + ')(' + data + ',' + Boolean(pilot) + ',' + Boolean(preview) + ')</script></html>';
};
