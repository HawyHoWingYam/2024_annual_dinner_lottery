"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const path=require("node:path");
const {createPanel,buildPlan}=require("./scripts/listening.cjs");
const score=require("./scripts/listeningScores.cjs");
const page=require("./scripts/listeningPage.cjs");

// In-memory fixtures only. No production panel file or listener data is opened.
function fixture(whole=false) {
  let n=0;
  function clip() {
    const data=Buffer.from("TEST ONLY "+(++n));
    return {sha:crypto.createHash("sha256").update(data).digest("hex"),lufs:-23,peak:-5,audio:data.toString("base64")};
  }
  const pairs=[];
  for (const voice of ["female_lively","male_host"]) for (const kind of ["delivery","character"]) {
    for (const cue of ["soundboard_countdown","soundboard_congrats","soundboard_bonus_hype"]) {
      pairs.push({voice,cue,kind,clips:[clip(),clip()]});
    }
  }
  const {panel,seat}=createPanel(pairs,true,whole);
  const votes=panel.seats.map((ticket,i)=>({
    format:"onigiri-listening-1",testOnly:true,panel:panel.id,seat:ticket,session:String(i+1).padStart(32,"0"),
    attested:true,answers:panel.pairs.map((p,j)=>{
      const order=p.clips.map(c=>c.sha);
      if ((i+j)%2) order.reverse();
      const scores=p.kind==="delivery" ? order.map(sha=>{
        const trial=sha===p.clips[1].sha;
        return {mood:trial?p.target:"flat",natural:trial?[2,3,4,4,5][i]:2,feeling:trial?2:3,clarity:5,
          tail:"complete",pause:"right",pronunciation:"clear",comment:"TEST ONLY",correction:""};
      }):[];
      const choice=scores.length ? (i<4?"AB"[order.indexOf(p.clips[1].sha)]:"tie") : "unsure";
      return {id:p.id,order,played:[1,1],scores,choice};
    }).reverse()
  }));
  const trial=(i,p=panel.pairs[0])=>{
    const answer=votes[i].answers.find(a=>a.id===p.id);
    return answer.scores[answer.order.indexOf(p.clips[1].sha)];
  };
  return {panel,seat,votes,trial};
}

test("whole-line build has a dedicated new folder and source without invoking Python",()=>{
  const base=path.resolve(__dirname,"../artifacts");
  const whole=path.join(base,"listening-whole"), legacy=path.join(base,"listening-panel");
  assert.deepEqual(buildPlan(true),{out:whole,script:"e2e/listening_whole.py"});
  assert.deepEqual(buildPlan(false),{out:legacy,script:"e2e/listening_audio.py"});
  const second=path.join(whole,"round-02");
  assert.equal(buildPlan(true,second).out,second);
  assert.throws(()=>buildPlan(true,legacy));
  assert.throws(()=>buildPlan(false,second));
  assert.throws(()=>buildPlan(true,path.join(second,"extra")));
});

test("whole-line seats are blind, use joint preference and mood, and reject legacy ballots",()=>{
  const {panel,seat,votes,trial}=fixture(true);
  assert.equal(panel.source,"whole-handoff-02");
  for (let i=0;i<5;i++) {
    const listener=seat(i);
    assert.equal(Object.keys(listener.media).length,24);
    assert.equal(listener.pairs.length,12);
    assert.doesNotMatch(page(listener),/whole-handoff|VoxCPM|LLVC|voice-pilot|female_lively|male_host|"target"/);
  }
  const result=score(panel,votes);
  assert(result.testOnly && result.complete && result.allMet);
  assert.equal(result.delivery.length,6);
  assert.equal(result.character.length,6);
  assert.equal(result.realMicrophoneTested,false);
  trial(0).mood="unsure";
  assert.equal(score(panel,votes).delivery[0].trial.joint,3);
  assert.equal(score(panel,votes).allMet,false);
  const previous=fixture();
  assert.equal(previous.panel.source,undefined);
  assert.equal(score(panel,previous.votes).accepted,0);
  assert.equal(score(previous.panel,votes).accepted,0);
});

test("joint preference AND recognition, median across five, separate voice evidence",()=>{
  const {panel,votes,trial}=fixture();
  let result=score(panel,votes);
  assert(result.testOnly && result.complete && result.allMet);
  assert.equal(result.delivery.length,6);
  assert.equal(result.character.length,6);
  assert(result.character.every(r=>r.unsure===5));
  assert.equal(result.realMicrophoneTested,false);
  assert.equal(result.delivery[0].trial.natural,4);
  assert.equal(result.delivery[0].trial.feeling,2);
  assert.equal(result.delivery[0].tie,1);
  trial(0).mood="unsure";
  result=score(panel,votes);
  const {preferred,recognized,joint}=result.delivery[0].trial;
  assert.deepEqual({preferred,recognized,joint},{preferred:4,recognized:4,joint:3});
  assert(!result.allMet);
  trial(0).mood=panel.pairs[0].target;
  trial(2).natural=3;
  assert.equal(score(panel,votes).delivery[0].met,false);
});

test("identical exports count once, conflicting seats and reused sessions cannot complete",()=>{
  const {panel,votes}=fixture();
  const partial=score(panel,[...votes.slice(0,4),votes[0]]);
  assert.equal(partial.accepted,4);
  assert.equal(partial.duplicates,1);
  assert(!partial.complete && !partial.delivery);
  const conflict=structuredClone(votes[0]);
  conflict.session="a".repeat(32);
  assert.equal(score(panel,[...votes,conflict]).seatStates[0],"conflict");
  votes[1].session=votes[0].session;
  assert.equal(score(panel,votes).accepted,3);
});

test("a missing play, duplicate item, changed version, unmarked test, invalid notes or extra identity data block export",()=>{
  const {panel,votes,trial}=fixture();
  for (const change of [
    v=>{v.attested=false;},v=>{v.testOnly=false;},v=>{v.panel="wrong";},v=>{v.seat="wrong";},
    v=>{v.email="TEST ONLY";},v=>{v.answers[0].order[0]="test";},
    v=>{v.answers[0].played=[1,0];},v=>{v.answers[0]=v.answers[1];},v=>{v.answers.pop();}
  ]) {
    const bad=structuredClone(votes);
    change(bad[0]);
    assert.equal(score(panel,bad).complete,false);
  }
  const marks=trial(0);
  marks.pronunciation="wrong";
  assert(!score(panel,votes).complete);
  marks.correction="TEST ONLY　示例字";
  marks.tail="cut";
  marks.pause="broken";
  const row=score(panel,votes).delivery[0].trial;
  assert.equal(row.pronunciation.wrong,1);
  assert.equal(row.tails.cut,1);
  assert.equal(row.pauses.broken,1);
  assert.equal(row.notes[0].correction,marks.correction);
});

test("standalone blind pages carry one seat, no answer map or remote resource",()=>{
  const {panel,seat}=fixture();
  for (let i=0;i<5;i++) {
    const html=page(seat(i));
    assert(html.includes(panel.seats[i]));
    for (const [j,s] of panel.seats.entries()) if(i!==j) assert(!html.includes(s));
    assert.doesNotMatch(html,/soundboard_|female_lively|male_host|"target"|<script src|https?:|fetch\(|localStorage/);
    assert.match(html,/TEST ONLY/);
    assert.doesNotThrow(()=>new Function(html.match(/<script>([^]*)<\/script>/)[1]));
  }
  const dashboard=page(panel,true);
  assert.doesNotThrow(()=>new Function(dashboard.match(/<script>([^]*)<\/script>/)[1]));
});
