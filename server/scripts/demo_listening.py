"""Offline listening notes for the two fictional rehearsal libraries only."""
import argparse
import base64
import io
import json
import math
import os
from pathlib import Path
import re
import sys

if __package__:
    from . import expressive_compare as comparison
else:
    import expressive_compare as comparison

_write_atomic_exclusive = comparison._write_atomic_exclusive
require = comparison.require
sha = comparison.sha
SPEECH = "demo-speech-v1"
BACKUP = "demo-backup-v1"
PLAN = "1318a9daa3f53a5847d8ab835b6fa7de7ca9922d4efc8a7e0480ad675a8f7b33"
VOICES = ("female_lively", "male_host")
# Keys refer to the locked synthetic exampleShow fixture. A role's text may
# show all the details on screen even when its spokenText omits the prize.
SCENES = {
    "award": ("長獎名", "award_cover_B1", "award-cover", BACKUP,
              "接下來係頒獎環節，Grand Hyatt 限定紀念！Small World，請大家掌聲鼓勵！"),
    "prize": ("粵英獎品", "lottery_open_P2", "lottery-open", BACKUP,
              "屋頂打開喇！一齊睇下邊位好運同事帶走 Small World 系列禮盒！"),
    "welcome": ("粵日歡迎詞 ①", "soundboard_welcome", "soundboard", SPEECH,
                "哈囉！各位同事、嘉賓朋友，晚上好！[JA]皆様、こんばんは！[/JA]祝大家今晚食得開心、滿載而歸！"),
    "greeting": ("粵日歡迎詞 ②", "soundboard_welcome", "soundboard", BACKUP,
                 "哈囉各位百農社同華御結嘅同事、嘉賓朋友，晚上好！[JA]皆様、こんばんは！[/JA]祝大家今晚食得開心、滿載而歸！"),
    "department": ("長部門及姓名", "award_winner_9fcf446ea940a68c1c7049219499fda6", "award-winner",
                   "shared", "跨區市場營運及品牌體驗測試部，可可！"),
    "pronunciation": ("指定讀音", "award_winner_0aaea1c4b3d641b6b6d1c2bc1fe323ed", "award-winner",
                      "shared", "測試11組，夏田！"),
    "english": ("英文姓名", "award_winner_57473057c1c2809e6b84b3957643cd91", "award-winner",
                "shared", "測試12組，Moon！"),
    "claim": ("領獎提示", "soundboard_claim_remind", "soundboard", "pair",
              "請得獎嘅同事上台領獎，同我哋一齊影張靚相留念啦！"),
}


def library(version):
    directory = comparison.ARTIFACTS / version
    raw = comparison.bounded(directory / "manifest.json", 8 * 1024 * 1024)
    doc = json.loads(raw)
    primary = version == SPEECH
    channel, model, style = (("roles", "edge-beats-1", "edge-beats") if primary else
                             ("edge", "edge-neural-24k-legacy", "original"))
    require(doc.get("synthetic") is True and doc.get("demoModel") == doc.get("version") == version
            and doc.get("schema") == 1 and doc.get("planHash") == PLAN and doc.get("model") == model
            and doc.get("channel") == channel and doc.get("style") == style
            and (primary or doc.get("reviewStatus") == "synthetic-unreviewed"),
            "只接受指定的虛構示範聲庫，請先核對版本與示範標記")
    rows = {}
    for r in doc["entries"]:
        if r["voiceId"] in VOICES and r["personality"] == "lively" and r["emotion"] == "neutral":
            identity = (r["voiceId"], r["key"])
            require(identity not in rows, "示範聲線或用途重複")
            rows[identity] = r
    return rows


def identify(version, row, voice, scene):
    _, key, category, _, spoken = SCENES[scene]
    info = " · " + voice + " / " + scene
    require(row["voiceId"] == voice and row["key"] == key and row["category"] == category
            and row["spokenText"] == spoken, "示範發聲稿不符" + info)
    if scene == "pronunciation":
        require(row["text"] == "測試11組，夏天！" and row["pronunciation"] == "夏田", "示範指定讀音不符")
    ext = "wav" if version == SPEECH else "mp3"
    digest = row["sha256"]
    require(row["ext"] == ext and comparison.HEX.fullmatch(digest), "示範檔案格式不符" + info)
    path = comparison.ARTIFACTS / version / "audio" / (digest + "." + ext)
    require(sha(comparison.bounded(path, comparison.MAX_SOURCE)) == digest, "示範音檔摘要不符" + info)
    return dict(label=version, path=path, sourceSha256=digest, sourceDurationMs=row["durationMs"])


def select():
    banks = {v: library(v) for v in (SPEECH, BACKUP)}
    groups = []
    used = set()
    for voice in VOICES:
        for scene, (title, key, _, mode, spoken) in SCENES.items():
            versions = (SPEECH, BACKUP) if mode in ("shared", "pair") else (mode,)
            choices = [identify(v, banks[v][voice, key], voice, scene) for v in versions]
            if mode == "shared":
                # demo_speech normalises the named MP3 to WAV. demo_backup
                # copies that exact source. Check the link, then play only once.
                raw_id = sha(json.dumps([voice, spoken], ensure_ascii=False, separators=(",", ":")).encode())
                original = comparison.ARTIFACTS / SPEECH / "names" / (raw_id + ".mp3")
                require(sha(comparison.bounded(original, comparison.MAX_SOURCE)) == choices[1]["sourceSha256"],
                        "示範姓名不再共用同一份原音，請重新核對來源")
                choices = [dict(choices[0], label="shared", originalSha256=choices[1]["sourceSha256"])]
            elif mode == "pair":
                # The two known full readings differ by over half a second.
                # Never count a re-encoded or gain-adjusted copy as an alternate.
                require(abs(choices[0]["sourceDurationMs"] - choices[1]["sourceDurationMs"]) >= 200,
                        "領獎提示沒有可辨別的兩個獨立版本")
            for clip in choices:
                require(clip["sourceSha256"] not in used, "示範錄音重複，已停止製作")
                used.add(clip["sourceSha256"])
            groups.append(dict(voiceId=voice, scene=scene, title=title,
                               mode="pair" if mode == "pair" else "single",
                               text=spoken.replace("[JA]", "").replace("[/JA]", ""),
                               display="測試11組，夏天！" if scene == "pronunciation" else None, clips=choices))
    return groups


def match(groups):
    """One shared loudness target with headroom across all 18 full recordings."""
    for key in comparison.THREADS:
        os.environ[key] = "1"
    comparison.audio_tools()
    mix = comparison.mix
    np_mod = getattr(comparison, "np", None)
    waves = []
    for group in groups:
        for clip in group["clips"]:
            signal, info = comparison.decode(clip)
            require(len(signal) > 0, "示範音檔為空")
            if np_mod is not None and isinstance(signal, np_mod.ndarray):
                require(bool(np_mod.isfinite(signal).all()), "示範音檔含無效取樣")
            require((info["sourceRate"], info["sourceChannels"]) == (24000, 1)
                    and abs(len(signal) / 24 - clip["sourceDurationMs"]) <= 80,
                    "示範音檔時長或聲道不符")
            waves.append((clip, signal))
    peaks = [float(mix.true_peak(y)) for _, y in waves]
    require(bool(peaks) and all(math.isfinite(p) for p in peaks), "示範音檔峰值無效")
    peak = max(peaks)
    attenuation = min(0., mix.CEILING - .02 - peak)
    target = mix.TARGET + attenuation
    require(math.isfinite(attenuation) and math.isfinite(target), "示範配平目標音量無效")
    media = {}
    for clip, signal in waves:
        buf = io.BytesIO()
        scaled = signal * 10 ** (attenuation / 20)
        if np_mod is not None and isinstance(scaled, np_mod.ndarray):
            require(bool(np_mod.isfinite(scaled).all()), "示範縮放音檔含無效取樣")
        comparison.sf.write(buf, scaled, mix.SR, format="WAV", subtype="PCM_16")
        raw = buf.getvalue()
        metrics = comparison.measure(raw, target)
        require(math.isfinite(float(metrics["lufs"])) and math.isfinite(float(metrics["estimatedTruePeakDb"])),
                "示範量度數值無效")
        digest = metrics["sha256"]
        require(digest not in media, "發現相同配平音檔，請先核對版本")
        media[digest] = base64.b64encode(raw).decode("ascii")
        clip.update(metrics)
        del clip["path"]
    key = sha(comparison.encoded(groups))[:16]
    return dict(id=key, groups=groups, targetLufs=round(target, 4), media=media)


def destination(name):
    require(re.fullmatch(r"demo-listening(?:-[a-zA-Z0-9_-]{1,40})?", name),
            "請使用 demo-listening 或 demo-listening-加簡短編號")
    path = comparison.local(comparison.ARTIFACTS / SPEECH / (name + ".html"))
    require(not path.exists(), "試聽頁已存在，請另選 --name demo-listening-02")
    return path


def _configure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8")
            except (AttributeError, OSError, ValueError):
                pass


def main(argv=None):
    _configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("check", "build"))
    parser.add_argument("--name", default="demo-listening")
    args = parser.parse_args(argv)
    try:
        path = destination(args.name) if args.command == "build" else None
        groups = select()
        result = dict(synthetic=True, singles=sum(g["mode"] == "single" for g in groups),
                      pairs=sum(g["mode"] == "pair" for g in groups), recordings=sum(len(g["clips"]) for g in groups))
        if path:
            data = match(groups)
            payload = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).replace("<", "\\u003c")
            _write_atomic_exclusive(path, PAGE.replace("__DATA__", payload).encode("utf-8"),
                                    "試聽頁已存在，請另選 --name demo-listening-02")
            result.update(id=data["id"], targetLufs=data["targetLufs"], page="artifacts/" + SPEECH + "/" + path.name)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except (ImportError, TypeError, KeyError, OSError, RuntimeError, ValueError) as exc:
        print("示範核音未完成 · " + str(exc), file=sys.stderr)
        return 1


PAGE = r'''<!doctype html>
<html lang="zh-HK"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; media-src data:; base-uri 'none'; form-action 'none'">
<title>飯糰核音室 · 虛構綵排</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f6f4eb;color:#173d34;font:16px/1.55 "Microsoft JhengHei","PingFang HK",sans-serif}
main{max-width:980px;margin:0 auto;padding:32px 5vw}header,nav,.row,footer{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header,footer{justify-content:space-between}h1{margin:0;font-size:clamp(25px,4vw,36px);letter-spacing:.04em}h2{margin:12px 0 0;font-size:24px}
small,#status{color:#4a665c}p{margin:7px 0 14px}label,b,strong{font-weight:700}
button,select,textarea{color:inherit;background:#fff;border:1px solid #9daea7;border-radius:10px;font:inherit;padding:9px 15px}
button,select{cursor:pointer}button:hover:enabled{border-color:#167056}button:disabled{cursor:default;opacity:.45}
button[aria-pressed=true],button.primary{background:#145941;color:white;border-color:#145941}
button:focus-visible,select:focus-visible,textarea:focus-visible{outline:3px solid #df8232;outline-offset:2px}
progress{accent-color:#177254;width:100%;height:9px;margin:8px 0 14px}nav label{display:grid;gap:4px;flex:1 1 185px}nav{align-items:end;margin-top:14px}
#cards{display:grid;gap:13px;grid-template-columns:repeat(auto-fit,minmax(min(310px,100%),1fr));margin:15px 0}
article{padding:20px;background:#fffefa;border:1px solid #d4dbcd;border-radius:16px;box-shadow:0 3px 7px #21392809}
article button{padding:7px 12px}.issues{display:flex;flex-wrap:wrap;gap:7px;margin:10px 0}.issues button{font-size:15px}
textarea{width:100%;min-height:76px;display:block;margin-top:6px;resize:vertical}
.badge{display:inline-block;border-radius:8px;padding:4px 10px;background:#fae4bd;color:#724007;font-size:14px;font-weight:bold}
#answer{background:#e2efe4;border-radius:12px;padding:12px 16px;margin-top:12px}#script{font-size:19px}
footer{border-top:1px solid #bdcfc6;margin-top:20px;padding-top:14px}.identity{font-size:15px;margin-bottom:12px}
</style></head>
<body><main>
<header><div><small>飯糰主持　／　虛構示範</small><h1>逐句聽清楚</h1></div><button id="export" class="primary" disabled>匯出核音筆記</button></header>
<div class="row"><b id="count"></b><small id="level"></small></div>
<progress id="progress" value="0" max="18" aria-label="已標記段數"></progress>
<nav>
<label>聲線<select id="voice"><option value="female_lively">女聲</option><option value="male_host">男聲</option></select></label>
<label>核音項目<select id="scene"></select></label>
<button id="prev">上一項</button><button id="next">下一項</button>
</nav>
<h2 id="title"></h2><p id="tip"></p>
<div id="cards"></div>
<div class="row"><button id="reveal" disabled>核對原稿及來源</button><span id="status" role="status"></span></div>
<section id="answer" hidden><b>預期讀法</b><p id="script"></p><p id="display"></p><small id="why"></small></section>
<footer><small>只用虛構示範。單句不作版本比較。筆記只留在本頁，離開前請下載。<br>請勿寫入真實姓名或聯絡資料。本頁不會核准聲庫，亦不計入五人盲聽。</small></footer>
<audio id="audio" preload="metadata"></audio>
<template id="card"><article>
<div class="identity"></div>
<div class="row"><button class="primary play"></button><button class="tail">重聽尾段</button><small class="times"></small></div>
<progress class="bar" max="1" value="0" aria-label="播放進度"></progress>
<b>留意邊一處？</b><div class="issues"></div>
<label>聽到嘅讀法或修改建議<textarea maxlength="180" placeholder="例如，部門最後兩個字連埋一齊，未聽清楚。"></textarea></label>
</article></template>
</main>
<script id="data" type="application/json">__DATA__</script>
<script>
"use strict";
const $=id=>document.getElementById(id);
const data=JSON.parse($("data").textContent);
$("data").remove();
const tags={department:"部門",stress:"重音／停頓",name:"姓名",ending:"尾音",language:"語言切換",unsure:"聽唔清",clear:"未聽出問題"};
const versions={"demo-speech-v1":"角色版","demo-backup-v1":"備播版",shared:"兩版共用原音"};
const rows=data.groups.map(g=>{
  const items=g.clips.slice();
  if(items.length===2 && crypto.getRandomValues(new Uint8Array(1))[0]%2)items.reverse();
  return {...g,revealed:false,items:items.map((item,i)=>({item,slot:"AB"[i],plays:0,issues:[],notes:""}))};
});
const clips=rows.flatMap(r=>r.items);
const audio=$("audio");
let index=0, playing=null, dirty=false;
$("level").textContent="全組配平至 "+data.targetLufs.toFixed(1)+" LUFS";
$("progress").max=clips.length;
for(const g of rows.filter(r=>r.voiceId==="female_lively")){
  $("scene").add(new Option(g.title+(g.mode==="pair"?" · A/B":" · 單句"),g.scene));
}
function update(){
  const completed=clips.filter(c=>c.plays && c.issues.length).length;
  const played=clips.filter(c=>c.plays).length;
  $("progress").value=completed;
  $("count").textContent="已標記 "+completed+" / "+clips.length+" 段　已聽 "+played+" 段";
  $("export").disabled=!played;
  const row=rows[index];
  $("reveal").disabled=row.revealed||!row.items.every(c=>c.plays);
  $("answer").hidden=!row.revealed;
  for(const c of row.items){
    const box=$("card-"+c.slot);
    const active=playing?.clip===c;
    box.querySelector(".play").textContent=active?"停止":(c.plays?"重播":"播放")+(row.mode==="pair"?" "+c.slot:"");
    box.querySelector(".identity").textContent=(row.mode==="pair"?"版本 "+c.slot:"單句核音")+
      (row.revealed?"　·　"+versions[c.item.label]:"");
    box.querySelector(".times").textContent="完整聽過 "+c.plays+" 次";
    box.querySelector(".tail").disabled=!c.plays||active;
    box.querySelector("textarea").disabled=!c.plays;
    for(const b of box.querySelectorAll("[data-issue]")){
      b.disabled=!c.plays;
      b.setAttribute("aria-pressed",String(c.issues.includes(b.dataset.issue)));
    }
  }
}
function stop(){
  playing=null;
  audio.onended=audio.onloadedmetadata=audio.onerror=audio.ontimeupdate=null;
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
}
function play(c,tail=false){
  const same=playing?.clip===c;
  stop();
  if(same){$("status").textContent="已停止，未完整播放不計次數。";update();return;}
  const run=playing={clip:c};
  const bar=$("card-"+c.slot).querySelector(".bar");
  bar.value=0;
  $("status").textContent=tail?"重聽最後兩秒，不計入完整播放。":"播放中…";
  update();
  const failed=()=>{
    if(playing!==run)return;
    stop();update();$("status").textContent="未能播放，請使用原本的離線頁重試。";
  };
  audio.onerror=failed;
  audio.ontimeupdate=()=>{if(audio.duration)bar.value=audio.currentTime/audio.duration;};
  audio.onended=()=>{
    if(playing!==run || !audio.ended)return;
    if(!tail && audio.currentTime>=audio.duration-.05){c.plays++;dirty=true;}
    bar.value=1;playing=null;update();
    $("status").textContent="可以標記多處問題，亦可重播。";
  };
  audio.onloadedmetadata=()=>{
    if(playing!==run)return;
    if(tail)audio.currentTime=Math.max(0,audio.duration-2);
  };
  audio.src="data:audio/wav;base64,"+data.media[c.item.sha256];
  audio.load();
  audio.play().catch(failed);
}
function show(i){
  stop();
  index=(i+rows.length)%rows.length;
  const row=rows[index];
  $("voice").value=row.voiceId;
  $("scene").value=row.scene;
  $("title").textContent=row.title;
  $("tip").textContent=row.mode==="pair"?"同稿 A/B，次序已打亂。分開標記兩段嘅讀法，再揭曉來源。":
    "單句核音。先聽清楚用字同重音，再揭稿核對。";
  $("status").textContent=row.revealed?"已顯示原稿及來源。":"完整播放本項所有錄音後，先可以揭稿。";
  $("cards").replaceChildren();
  for(const c of row.items){
    const box=$("card").content.firstElementChild.cloneNode(true);
    box.id="card-"+c.slot;
    const start=box.querySelector(".play"), tail=box.querySelector(".tail"), note=box.querySelector("textarea");
    start.id="play-"+c.slot;tail.id="tail-"+c.slot;note.id="notes-"+c.slot;
    start.onclick=()=>play(c);tail.onclick=()=>play(c,true);
    note.value=c.notes;
    note.oninput=()=>{c.notes=note.value;dirty=true;};
    for(const [id,label] of Object.entries(tags)){
      const b=document.createElement("button");
      b.dataset.slot=c.slot;b.dataset.issue=id;b.textContent=label;
      b.onclick=()=>{
        if(!c.plays)return;
        if(c.issues.includes(id))c.issues=c.issues.filter(x=>x!==id);
        else c.issues=id==="clear"?[id]:[...c.issues.filter(x=>x!=="clear"),id];
        dirty=true;update();
      };
      box.querySelector(".issues").append(b);
    }
    $("cards").append(box);
  }
  $("script").textContent=row.text;
  $("display").textContent=row.display?"畫面原文　"+row.display:"";
  $("why").textContent=({
    award:"角色版只讀通用頒獎提示，只有備播版讀出完整獎名。",
    prize:"角色版未有讀出此獎品名稱，只有備播版可核對。",
    welcome:"兩段歡迎詞開頭不同，請獨立檢查粵語轉日語及轉回粵語時的停頓。",
    greeting:"兩段歡迎詞開頭不同，請獨立檢查粵語轉日語及轉回粵語時的停頓。",
    claim:"只用作同稿參考，不參與情緒辨識或五人評分。"
  })[row.scene]||"兩版沿用同一段虛構讀名，只播放一次。指定讀音不會改動畫面原文。";
  update();
}
$("prev").onclick=()=>show(index-1);
$("next").onclick=()=>show(index+1);
$("voice").onchange=$("scene").onchange=()=>show(rows.findIndex(r=>r.voiceId===$("voice").value&&r.scene===$("scene").value));
$("reveal").onclick=()=>{
  if($("reveal").disabled)return;
  rows[index].revealed=true;dirty=true;update();$("status").textContent="已顯示原稿及來源。";
};
$("export").onclick=()=>{
  const groups=rows.map(r=>({voiceId:r.voiceId,scene:r.scene,mode:r.mode,revealed:r.revealed,
    clips:r.items.map(({item,slot,plays,notes,issues})=>({slot,sha256:item.sha256,sourceSha256:item.sourceSha256,
      source:r.revealed?item.label:null,plays,issues,notes}))}));
  const state={format:"onigiri-demo-listening-1",synthetic:true,id:data.id,targetLufs:data.targetLufs,
    marked:$("progress").value,total:clips.length,groups};
  const a=document.createElement("a");
  a.download="demo-notes-"+data.id+".json";
  a.href=URL.createObjectURL(new Blob([JSON.stringify(state,null,2)],{type:"application/json"}));
  a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);
  dirty=false;$("status").textContent="請確認筆記已下載，再關閉頁面。";
};
addEventListener("beforeunload",e=>{if(dirty){e.preventDefault();e.returnValue="";}});
show(0);
</script></body></html>'''


if __name__ == "__main__":
    _configure_utf8_stdio()
    raise SystemExit(main())
