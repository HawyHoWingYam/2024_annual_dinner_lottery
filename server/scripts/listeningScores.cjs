"use strict";

// This function is also embedded in the local operator page. Do not count
// separate preference and recognition majorities as a joint majority.
function scorePanel(panel, votes) {
  const requireValue = (ok, msg="紀錄不完整或格式不符") => { if (!ok) throw new Error(msg); };
  const checkKeys = (value, keys) => requireValue(value && typeof value==="object" &&
    Object.keys(value).sort().join("|")===keys.split(" ").sort().join("|"));
  const has = (s, choices) => typeof s==="string" && choices.split(" ").includes(s);
  const text = s => typeof s==="string" && s.length<=160 && !/[\u0000-\u0008]/.test(s);
  const validScore = n => Number.isInteger(n) && n>=1 && n<=5;
  const median = values => [...values].sort((a,b)=>a-b)[2];
  const counts = values => Object.fromEntries([...new Set(values)].map(v=>[v,values.filter(a=>a===v).length]));
  function validate(ballot) {
    requireValue(ballot?.testOnly===panel.testOnly && ballot?.testOnly!==undefined, "測試與正式紀錄不可混用");
    checkKeys(ballot,"format panel seat session testOnly attested answers");
    requireValue(ballot.format==="onigiri-listening-1" && ballot.panel===panel.id, "不同輪次或版本");
    requireValue(panel.seats.includes(ballot.seat) && typeof ballot.session==="string" &&
      /^[0-9a-f]{32}$/.test(ballot.session), "匿名席位或場次不符");
    requireValue(ballot.attested===true, "未確認親自完成");
    requireValue(Array.isArray(ballot.answers) && ballot.answers.length===panel.pairs.length);
    const ids = new Set();
    for (const row of ballot.answers) {
      checkKeys(row,"id order played scores choice");
      const pair = panel.pairs.find(p=>p.id===row.id);
      requireValue(pair && !ids.has(row.id), "題目重複或不符");
      ids.add(row.id);
      requireValue(Array.isArray(row.order) && row.order.length===2 &&
        pair.clips.every(c=>row.order.includes(c.sha)), "試音檔或次序不符");
      requireValue(Array.isArray(row.played) && row.played.length===2 &&
        row.played.every(n=>Number.isSafeInteger(n)&&n>0), "尚有錄音未聽完");
      requireValue(Array.isArray(row.scores));
      if (pair.kind==="character") {
        requireValue(row.scores.length===0 && has(row.choice,"same different unsure"));
        continue;
      }
      requireValue(row.scores.length===2 && has(row.choice,"A B tie neither"));
      for (const s of row.scores) {
        checkKeys(s,"mood natural feeling clarity tail pause pronunciation comment correction");
        requireValue(has(s.mood,"anticipation joy surprise calm tense warm flat unsure") &&
          [s.natural,s.feeling,s.clarity].every(validScore) &&
          has(s.tail,"complete cut stretched unsure") && has(s.pause,"right short long broken unsure") &&
          has(s.pronunciation,"clear wrong unsure") && text(s.comment) && text(s.correction) &&
          (s.pronunciation!=="wrong" || s.correction.trim().length>0), "請檢查評分、情緒或錯音備註");
      }
    }
  }

  const seats = new Map(), sessions = new Map(), conflicts = new Set(), rejected = [];
  let duplicates = 0;
  for (const [i,ballot] of votes.entries()) {
    try { validate(ballot); }
    catch (e) { rejected.push({index:i,reason:e.message}); continue; }
    const slot = ballot.seat;
    if (sessions.has(ballot.session) && sessions.get(ballot.session)!==slot) {
      conflicts.add(slot);
      conflicts.add(sessions.get(ballot.session));
    }
    sessions.set(ballot.session,slot);
    if (!seats.has(slot)) seats.set(slot,ballot);
    else if (JSON.stringify(seats.get(slot))===JSON.stringify(ballot)) duplicates++;
    else conflicts.add(slot);
  }
  const seatStates = panel.seats.map(s=>conflicts.has(s) ? "conflict" : seats.has(s) ? "ready" : "empty");
  const result = {format:"onigiri-summary-1",panel:panel.id,testOnly:panel.testOnly,seatStates,
    duplicates,rejected,accepted:seatStates.filter(s=>s==="ready").length,complete:false};
  if (result.accepted!==5 || rejected.length || conflicts.size) return result;

  result.complete=true;
  result.delivery=[];
  result.character=[];
  result.evidence=panel.seats.map(s=>seats.get(s));
  for (const p of panel.pairs) {
    const rows=result.evidence.map(b=>b.answers.find(r=>r.id===p.id));
    const identity={id:p.id,voice:p.voice,cue:p.cue};
    if (p.kind==="character") {
      result.character.push({...identity,...counts(rows.map(r=>r.choice))});
      continue;
    }
    function version(clip) {
      const marks=rows.map(r=>{
        const index=r.order.indexOf(clip.sha);
        return {...r.scores[index],preferred:r.choice==="AB"[index]};
      });
      const total = pred=>marks.filter(pred).length;
      return {
        sha:clip.sha, preferred:total(s=>s.preferred), recognized:total(s=>s.mood===p.target),
        joint:total(s=>s.preferred && s.mood===p.target),
        natural:median(marks.map(s=>s.natural)), feeling:median(marks.map(s=>s.feeling)),
        clarity:median(marks.map(s=>s.clarity)), tails:counts(marks.map(s=>s.tail)),
        pauses:counts(marks.map(s=>s.pause)), pronunciation:counts(marks.map(s=>s.pronunciation)),
        emotions:counts(marks.map(s=>s.mood)),
        notes:marks.flatMap((s,i)=>s.comment || s.correction
          ? [{seat:i+1,comment:s.comment,correction:s.correction}] : [])
      };
    }
    const [old,trial]=p.clips.map(version);
    result.delivery.push({...identity,target:p.target,old,trial,
      tie:rows.filter(r=>r.choice==="tie").length,neither:rows.filter(r=>r.choice==="neither").length,
      met:trial.joint>=4 && trial.natural>=4});
  }
  result.allMet=result.delivery.length===6 && result.delivery.every(r=>r.met);
  result.realMicrophoneTested=false;
  return result;
}

module.exports = scorePanel;
