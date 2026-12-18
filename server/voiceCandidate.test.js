"use strict";

// All data lives below a disposable fake artifacts root. No Python binary,
// real voices, listening decisions, server, performance or installed cache.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cli = require("./scripts/voice_pack");
const {candidate,selectedClips} = require("./voiceCandidate");
const {readTake,uniqueTakes} = require("./voiceProduction");
const {digest,SOUNDBOARD_PRESETS} = require("./speechPlan");

const json=file=>JSON.parse(fs.readFileSync(file,"utf8"));
const save=(file,value)=>fs.writeFileSync(file,JSON.stringify(value));
const wav=(id,ms=500)=>{
  const body=Buffer.alloc(44+ms*48);
  body.write("RIFF");
  body.writeUInt32LE(body.length-8,4);
  body.write("WAVEfmt ",8);
  body.writeUInt32LE(16,16);
  body.writeUInt16LE(1,20);
  body.writeUInt16LE(1,22);
  body.writeUInt32LE(24000,24);
  body.writeUInt32LE(48000,28);
  body.writeUInt16LE(2,32);
  body.writeUInt16LE(16,34);
  body.write("data",36);
  body.writeUInt32LE(body.length-44,40);
  const tone=Buffer.alloc(160);
  for (let i=0;i<80;i++) tone.writeInt16LE(Math.round((1200+id*3)*Math.sin(Math.PI*i/40)),i*2);
  return body.fill(tone,44);
};
function snapshot(dir) {
  return Object.fromEntries(fs.readdirSync(dir,{recursive:true}).map(x=>path.join(dir,x))
    .filter(file=>fs.statSync(file).isFile()).map(file=>[file,digest(fs.readFileSync(file))]));
}

test("ten public whole takes can be selected together, without admitting unanchored extras or reused sources",()=>{
  const jobs={entries:[]}, comparisonId=digest("TEST ONLY - ten public lines");
  const choices={comparisonId,picks:[]};
  const clips=[];
  for (const voiceId of ["female_lively","male_host"]) {
    const role={voiceId,personality:"lively",emotion:"excited"};
    for (const scene of ["countdown","congrats","bonus_hype","claim_remind","void_redraw"]) {
      const text=SOUNDBOARD_PRESETS.find(r=>r.id===scene).text;
      const index=clips.length, bytes=wav(200+index), sha256=digest(bytes);
      jobs.entries.push({...role,takeId:digest("public take "+index),key:"soundboard_"+scene,
        category:"soundboard",text,spokenText:text});
      choices.picks.push({...role,scene,sha256});
      clips.push({voiceId,scene,text,sha256,sourceSha256:digest("source "+voiceId+scene),
        anchorSha256:scene==="countdown"?null:digest("source "+voiceId+"countdown"),
        jobSha256:digest("job "+index),seed:42,durationMs:500,lufs:-23,estimatedTruePeakDb:-6,
        audio:bytes.toString("base64")});
    }
  }
  const read=()=>selectedClips(jobs,choices,"TEST ONLY",null,()=>({comparisonId,clips}));
  const selected=read();
  assert.equal(selected.size,10);
  assert.deepEqual([...selected.keys()],jobs.entries.map(r=>r.takeId));
  const saved=clips[9];
  clips[9]={...saved,anchorSha256:null};
  assert.throws(read,/來源/);
  clips[9]={...saved,sourceSha256:clips[3].sourceSha256};
  assert.throws(read,/重複/);
  clips[9]=saved;
  choices.picks[9].scene="welcome";
  assert.throws(read);
});
async function setup(t, includeAutomatic=false) {
  const parent=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"candidate-TEST-")));
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  const root=path.join(parent,"artifacts");
  const work=path.join(root,"source"), comparison=path.join(root,"comparison");
  const out=path.join(root,"next"), selection=path.join(root,"picks.json");
  fs.mkdirSync(comparison,{recursive:true});
  const source=["--fixture"];
  if (includeAutomatic) {
    // Two unrelated prize records share the same public spoken prompt.
    const data=path.join(root,"synthetic-data");
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data,"prizes.csv"),"prize_id,label,item_name,tier,count,draw_count\nA,示範,試聽甲,Small,1,1\nB,示範,試聽乙,Small,1,1\n");
    fs.writeFileSync(path.join(data,"awards.csv"),"section_id,section_title,name,winner_id\nD,示範,試音甲,one\nD,示範,試音乙,two\n");
    source.splice(0,1,"--data",data);
  }
  await cli(["prepare",...source,"--edge-beats","--version","test-base",
    "--out",work,"--personalities","lively,warm","--emotions",includeAutomatic?"happy,excited":"happy"]);
  const jobs=json(path.join(work,"jobs.json"));
  const rows=uniqueTakes(jobs.entries);
  const metrics=rows.map((row,i)=>{
    const prefix=path.join(work,"takes",row.takeId);
    fs.writeFileSync(prefix+".wav",wav(i));
    const {metadata}=readTake(work,row);
    save(prefix+".segments.json",{segments:metadata.segments,sha256:metadata.sha256,timingSource:"measured"});
    return {takeId:row.takeId,voiceId:row.voiceId,sha256:metadata.sha256,lufs:-23};
  });
  save(path.join(work,"metrics.json"),metrics);
  // Unrelated old outputs must never be copied into the next workspace.
  for (const old of ["review.html","progress.json","approved.json","notes.txt"]) {
    fs.writeFileSync(path.join(work,old),"TEST ONLY - do not copy");
  }
  const clips=[], picks=[], chosen=[];
  for (const [voiceId,personality,scene] of [["female_lively","warm","countdown"],["male_host","lively","congrats"]]) {
    const row=rows.find(r=>r.voiceId===voiceId && r.personality===personality && r.emotion==="happy" && r.key==="soundboard_"+scene);
    const bytes=wav(501+chosen.length,625);
    const sha256=digest(bytes);
    chosen.push(row);
    picks.push({voiceId,personality,emotion:"happy",scene,sha256});
    clips.push({voiceId,scene,text:row.text,sha256,sourceSha256:digest("raw "+scene),
      jobSha256:digest("job "+scene),seed:55,anchorSha256:null,durationMs:625,lufs:-23,
      estimatedTruePeakDb:-3,audio:bytes.toString("base64")});
  }
  const comparisonId=digest("synthetic-public-comparison");
  const choices={schema:1,comparisonId,baseVersion:jobs.version,planHash:jobs.planHash,picks};
  save(selection,choices);
  const response={comparisonId,clips};
  const options={work,comparison,out,selection,version:"test-next"};
  const run=(change={},load=()=>response)=>candidate({...options,...change},{root,load});
  return {run,root,work,out,jobs,chosen,comparison,selection,choices,response,options};
}

async function automaticSetup(t, mixed=false) {
  const original=await setup(t,true);
  const {root,jobs,selection,options,response}=original;
  const directory=path.join(root,"delivery-lab-02");
  fs.mkdirSync(directory);
  const index=Buffer.from("TEST ONLY LOCAL PUBLIC TRIAL");
  fs.writeFileSync(path.join(directory,"index.html"),index);
  const clips=[], autoPicks=[];
  for (const voiceId of ["female_lively","male_host"]) {
    for (const [scene,prefix] of Object.entries({auto_open:"lottery_open_",auto_multi:"lottery_congrats_multi_",
      auto_single:"lottery_congrats_single_",auto_redraw:"lottery_redraw_",auto_cover:"award_cover_"})) {
      const uses=jobs.entries.filter(r=>r.voiceId===voiceId && r.personality==="lively" &&
        r.emotion==="excited" && r.key.startsWith(prefix));
      assert.equal(uses.length,scene==="auto_cover" ? 1 : 2);
      const audio=wav(801+clips.length,800), sha256=digest(audio);
      autoPicks.push({voiceId,personality:"lively",emotion:"excited",scene,sha256,useCount:uses.length});
      clips.push({voiceId,scene,text:uses[0].spokenText,sha256,sourceSha256:digest("raw "+voiceId+scene),
        jobSha256:digest("job "+voiceId+scene),batchSha256:digest("batch "+scene),seed:5,
        anchorSha256:digest("anchor "+voiceId),durationMs:800,lufs:-24,estimatedTruePeakDb:-4,
        audio:audio.toString("base64")});
    }
  }
  const reply={comparisonId:digest(index),clips:clips.reverse()};
  const choices={...original.choices,schema:2,automaticId:digest(index),
    comparisonId:mixed ? original.choices.comparisonId : null,
    picks:[...(mixed ? original.choices.picks : []),...autoPicks]};
  save(selection,choices);
  const config={...options,"automatic-comparison":directory};
  if (!mixed) delete config.comparison;
  const run=(readAuto=()=>reply, change={})=>candidate({...config,...change},{root,readAuto,load:()=>{
    assert(mixed);
    return response;
  }});
  return {...original,choices,reply,config,run};
}

test("strict candidate coverage needs current CSVs and fresh replacement approvals",async t=>{
  const {out,run,reply}=await automaticSetup(t,true);
  await run(()=>reply);
  const args=["coverage","--strict","--work",out];
  const root=path.dirname(out),data=path.join(root,"synthetic-data");
  assert.equal(json(path.join(out,"coverage.json")).sourceWarning,"live-data-not-supplied");
  await assert.rejects(cli(args),err=>err.exitCode===2 && !err.report.sourceChecked &&
    err.report.sourceWarning==="live-data-not-supplied");
  await assert.rejects(cli([...args,"--data",data]),err=>
    err.exitCode===2 && err.report.sourceChecked && err.report.sourceWarning===null && err.strictFailures.includes("unapproved") &&
    err.report.issues.some(item=>item.reason==="replacement"));
  const jobs=json(path.join(out,"jobs.json")),record=path.join(root,"approved.json"),pack=path.join(root,"pack");
  assert(!Object.hasOwn(jobs,"renderId"));
  const scopes=require("./audioPacks").reviewScopes(jobs.entries);
  const pairs=uniqueTakes(jobs.entries).map(row=>[readTake(out,row).token,scopes.get(row.takeId)]);
  save(record,{schema:2,approved:pairs.map(([token])=>token),scopes:Object.fromEntries(pairs)});
  await cli(["build","--work",out,"--data",data,"--review",record,"--out",pack]);
  const manifest=json(path.join(pack,"manifest.json"));
  assert(!Object.hasOwn(manifest,"renderProvenance"));
  assert(manifest.entries.every(entry=>!Object.hasOwn(entry,"renderProof")));
  assert(!fs.readdirSync(root).some(name=>name.startsWith(".audio-staging-")));
});

test("explicit shared public selections leave names and other roles byte-identical, and require fresh review",async t=>{
  const {work,out,run,jobs,choices,reply}=await automaticSetup(t,true);
  const before=snapshot(work);
  const report=await run((...args)=>{
    assert.deepEqual(args,[undefined]); // no local scripts, roles or prize list sent to Python
    return reply;
  });
  assert.equal(report.changed,12);
  assert.equal(report.automaticId,choices.automaticId);
  assert.equal(report.comparisonId,choices.comparisonId);
  assert.equal(report.pending,uniqueTakes(jobs.entries).length);
  assert.deepEqual(snapshot(work),before);
  const next=json(path.join(out,"jobs.json"));
  assert.deepEqual(next.entries,jobs.entries);
  assert.equal(next.candidate.schema,2);
  assert.equal(next.candidate.automaticId,choices.automaticId);
  let changed=0;
  for (const row of jobs.entries) {
    const old=readTake(work,row), current=readTake(out,row);
    const item=next.candidate.replacements.find(x=>x.takeId===row.takeId);
    if (!item) {
      assert.deepEqual(current.bytes,old.bytes);
      assert.deepEqual(current.metadata,old.metadata);
      continue;
    }
    changed++;
    assert.notEqual(row.category,"award-winner");
    if (row.category!=="soundboard") {
      assert.equal(row.personality,"lively");
      assert.equal(row.emotion,"excited");
      assert.equal(item.useCount,row.category==="award-cover" ? 1 : 2);
      assert.match(item.batchSha256,/^[0-9a-f]{64}$/);
    }
    assert.equal(current.metadata.sha256,item.sha256);
    assert.equal(current.metadata.timingSource,"estimated");
  }
  assert.equal(changed,20);
  const refreshed=await cli(["coverage","--data",path.join(path.dirname(work),"synthetic-data"),"--work",out]);
  assert.equal(refreshed.sourceChecked,true);
  const coverage=json(path.join(out,"coverage.json"));
  assert.equal(coverage.totals.approved,0);
  const ledger=next.candidate;
  ledger.replacements.find(r=>r.scene==="auto_open").useCount=1;
  const {checksum,...details}=ledger;
  ledger.checksum=digest(JSON.stringify(details));
  save(path.join(out,"jobs.json"),next);
  await assert.rejects(cli(["coverage","--work",out]),/共用/);
});

test("reject stale, partial or wrongly assigned automatic choices before copying any private work",async t=>{
  const {run,work,selection,out,choices,reply,config}=await automaticSetup(t);
  const before=snapshot(work);
  const [open,second]=choices.picks;
  let calls=0;
  function unexpected(){calls++;return reply;}
  for (const patch of [{schema:1},{automaticId:digest("changed")},{comparisonId:digest("not null")},
    {picks:[open,open]},{picks:[open,{...second,sha256:open.sha256}]},
    ...[{scene:"auto_name"},{personality:"warm"},{emotion:"happy"},{useCount:1},{useCount:"2"},
        {useCount:null}].map(change=>({picks:[{...open,...change}]}))]) {
    save(selection,{...choices,...patch});
    await assert.rejects(run(unexpected));
  }
  save(selection,{...choices,picks:[open]});
  await assert.rejects(run(unexpected,{"automatic-comparison":undefined}));
  await assert.rejects(run(unexpected,{"automatic-comparison":work}));
  await assert.rejects(run(unexpected,{comparison:config["automatic-comparison"]}));
  assert.equal(calls,0);
  for (const bad of [{comparisonId:digest("outdated")},{clips:reply.clips.slice(1)},
     ...[{voiceId:"male_host"},{anchorSha256:null},{batchSha256:null},{jobSha256:null},
         {text:"試音用假稿"},{sha256:second.sha256},{audio:reply.clips[0].audio}].map(change=>({
       clips:reply.clips.map(c=>c.sha256===open.sha256?{...c,...change}:c)}))]) {
    await assert.rejects(run(()=>({...reply,...bad})));
  }
  assert.deepEqual(snapshot(work),before);
  assert(!fs.existsSync(out));
  const made=await run();
  assert.equal(made.changed,1);
  assert.equal(made.selected[0].useCount,2);
  assert.equal(made.comparisonId,null);
});

async function openingSetup(t) {
  const state=await automaticSetup(t,true);
  const {root,jobs,config}=state;
  const dir=path.join(root,"opening-lab-01");
  fs.mkdirSync(dir);
  const index=Buffer.from("TEST ONLY OPENING");
  fs.writeFileSync(path.join(dir,"index.html"),index);
  const openingId=digest(index), batchSha256=digest("opening-batch");
  const {PERSONALITIES,EMOTIONS}=require("./speechPlan");
  const clips=[];
  for (const voiceId of ["female_lively","male_host"]) {
    for (const p of PERSONALITIES) for (const e of EMOTIONS) {
      const audio=wav(1400+clips.length,1920), sha256=digest(audio);
      const text=jobs.entries.find(r=>r.key==="lottery_open_A").spokenText;
      clips.push({voiceId,personality:p.id,emotion:e.id,scene:"auto_open",text,sha256,
        jobSha256:digest("job"+sha256),sourceSha256:digest("raw"+sha256),batchSha256,seed:76,
        anchorSha256:digest("anchor"+voiceId),durationMs:1920,lufs:-23,estimatedTruePeakDb:-5,
        audio:audio.toString("base64")});
    }
  }
  const openingReply={comparisonId:openingId,batchSha256,count:clips.length,clips:clips.reverse()};
  const choose=(voice, personality, emotion)=>{
    const {voiceId,scene,sha256}=clips.find(c=>c.voiceId===voice && c.personality===personality && c.emotion===emotion);
    return {voiceId,personality,emotion,from:"opening",scene,sha256,useCount:2};
  };
  const choices={...state.choices,schema:3,openingId,picks:[
    ...state.choices.picks,choose("female_lively","warm","happy"),choose("male_host","lively","happy")
  ]};
  save(state.selection,choices);
  const run=(readOpening=()=>openingReply,change={})=>candidate({...config,"opening-comparison":dir,...change},
    {root,load:()=>state.response,readAuto:()=>state.reply,readOpening});
  return {...state,choices,run,openingReply,dir,choose};
}

test("separate audition identities allow other performances of the same spoken opening with fresh review",async t=>{
  const {out,work,run,jobs,choices,openingReply,dir}=await openingSetup(t);
  const original=snapshot(work);
  const report=await run((folder,python)=>{
    assert.equal(folder,dir);
    assert.equal(python,undefined);
    return openingReply;
  });
  assert.equal(report.changed,14);
  assert.equal(report.openingId,choices.openingId);
  assert.deepEqual(snapshot(work),original);
  const next=json(path.join(out,"jobs.json"));
  assert.deepEqual(next.entries,jobs.entries);
  const picks=next.candidate.replacements.filter(c=>c.from==="opening");
  assert.equal(next.candidate.schema,3);
  assert.equal(picks.length,2);
  for (const p of picks) {
    assert.equal(p.emotion,"happy");
    assert.equal(p.useCount,2);
    assert.equal(p.batchSha256,openingReply.batchSha256);
    const entries=jobs.entries.filter(r=>r.takeId===p.takeId);
    assert.equal(entries.length,p.useCount);
    assert.ok(entries.every(r=>r.voiceId===p.voiceId && r.key.startsWith("lottery_open_") &&
      r.personality===p.personality && r.emotion===p.emotion));
    assert.equal(digest(fs.readFileSync(path.join(out,"takes",p.takeId+".wav"))),p.sha256);
  }
  assert.equal(json(path.join(out,"coverage.json")).totals.approved,0);
  delete picks[0].from;
  const {checksum,...rest}=next.candidate;
  next.candidate.checksum=digest(JSON.stringify(rest));
  save(path.join(out,"jobs.json"),next);
  await assert.rejects(cli(["coverage","--work",out]),/元氣/);
});

test("reject missing, double, role-swapped or mismatched opening selections before creating any work",async t=>{
  const {out,run,choices,selection,openingReply,choose,dir}=await openingSetup(t);
  const selected=choices.picks.at(-1), old=choices.picks.slice(0,-1);
  let requests=0;
  const read=()=>{requests++;return openingReply;};
  for (const changed of [
    {...choices,schema:2}, {...choices,openingId:undefined},
    {...choices,picks:[...old,{...selected,from:"other"}]},
    {...choices,picks:[...old,{...selected,scene:"auto_single"}]},
    {...choices,picks:[...old,{...selected,useCount:1}]},
    {...choices,picks:[...old,choose("male_host","lively","excited")]}
  ]) {
    save(selection,changed);
    await assert.rejects(run(read));
    assert.equal(requests,0);
  }
  save(selection,choices);
  await assert.rejects(run(read,{"opening-comparison":undefined}));
  await assert.rejects(run(read,{"opening-comparison":path.dirname(dir)}));
  assert.equal(requests,0);
  const copy=()=>structuredClone(openingReply);
  for (const change of [
    r=>{r.clips.pop();},r=>{r.clips[0]=r.clips.at(-1);},
    r=>{r.clips.find(c=>c.sha256===selected.sha256).text="其他稿";},
    r=>{r.clips.find(c=>c.sha256===selected.sha256).batchSha256=digest("different");},
    r=>{r.comparisonId=digest("different");},r=>{r.count=69;}
  ]) {
    const r=copy();
    change(r);
    await assert.rejects(run(()=>r));
    assert.ok(!fs.existsSync(out));
  }
  save(selection,{...choices,picks:[...old,{...selected,personality:"warm"}]});
  await assert.rejects(run());
  save(selection,choices);
  fs.appendFileSync(path.join(dir,"index.html"),"stale");
  await assert.rejects(run(read));
  assert.equal(requests,0);
  assert.ok(!fs.existsSync(out));
});

test("a new isolated candidate changes exactly the selected slots and requires fresh manual review",async t=>{
  const {run,work,out,jobs,chosen,comparison,choices,response}=await setup(t);
  const before=snapshot(work);
  let calls=0;
  const result=await run({python:"synthetic-only"},(folder,request,python)=>{
    calls++;
    assert.equal(folder,comparison);
    assert.equal(python,"synthetic-only");
    assert.deepEqual(request,{comparisonId:choices.comparisonId,
      picks:choices.picks.map(({voiceId,scene,sha256})=>({voiceId,scene,sha256}))});
    return response;
  });
  assert.equal(calls,1);
  assert.deepEqual(snapshot(work),before);
  assert.equal(result.changed,2);
  assert.equal(result.pending,uniqueTakes(jobs.entries).length);
  const next=json(path.join(out,"jobs.json"));
  assert.deepEqual(next.entries,jobs.entries);
  assert.deepEqual(next.roles,jobs.roles);
  assert.equal(next.planHash,jobs.planHash);
  assert.equal(next.version,"test-next");
  assert.equal(next.candidate.baseVersion,"test-base");
  assert.equal(next.fixture,true);
  assert.equal(next.candidate.replacements.length,2);
  assert(!JSON.stringify(next.candidate).includes(work));
  const report=json(path.join(out,"coverage.json"));
  assert.equal(report.totals.approved,0);
  assert.equal(report.totals.unavailable,0);
  assert.deepEqual(report.issues.map(i=>i.reason),["replacement","replacement"]);
  assert.equal(report.roles.length,4);
  for (const row of uniqueTakes(jobs.entries)) {
    const old=readTake(work,row), fresh=readTake(out,row);
    if (chosen.some(c=>c.takeId===row.takeId)) {
      assert.notEqual(old.token,fresh.token);
      assert.equal(fresh.metadata.durationMs,625);
      assert.equal(fresh.metadata.timingSource,"estimated");
      assert(!fs.existsSync(path.join(out,"takes",row.takeId+".segments.json")));
    } else {
      assert.equal(old.token,fresh.token);
      assert.deepEqual(old.bytes,fresh.bytes);
    }
  }
  assert.match(fs.readFileSync(path.join(out,"review-scoped.html"),"utf8"),/"replacement":true/);
  for (const forbidden of ["approved.json","progress.json","notes.txt","manifest.json","review.html","audio"]) {
    assert(!fs.existsSync(path.join(out,forbidden)));
  }
  const empty=path.join(comparison,"TEST-ONLY-empty.json");
  save(empty,{schema:2,approved:[]});
  await assert.rejects(cli(["build","--work",out,"--fixture","--out",path.join(comparison,"blocked"),
    "--review",empty]),/未核准/);
});

test("selection identity, role, uniqueness and version are checked before the Python bridge",async t=>{
  const {run,choices,selection,out}=await setup(t);
  let calls=0;
  const noBridge=()=>{calls++;return {};};
  const [first,second]=choices.picks;
  for (const bad of [{baseVersion:"stale"},{planHash:digest("other")},{picks:[]},
    {picks:[first,first]},{picks:[first,{...second,sha256:first.sha256}]},
    ...[{scene:"welcome"},{scene:"award-winner"},{voiceId:"female_warm"},{emotion:"tense"},
        {personality:undefined},{sha256:"letter-A"}].map(p=>({picks:[{...first,...p}]}))]) {
    save(selection,{...choices,...bad});
    await assert.rejects(run({},noBridge));
  }
  save(selection,choices);
  await assert.rejects(run({version:"TEST-base"},noBridge));
  assert.equal(calls,0);
  assert(!fs.existsSync(out));
});

test("mismatched comparison, unknown source, wrong speaker, text, level or WAV never creates a work folder",async t=>{
  const {run,response,out}=await setup(t);
  for (const bad of [{comparisonId:digest("different")},{clips:[]},
    ...[{voiceId:"male_host"},{scene:"bonus_hype"},{text:"不同原稿"},{durationMs:501},
        {jobSha256:null},{estimatedTruePeakDb:-.2},{audio:response.clips[1].audio}]
      .map(c=>({clips:[{...response.clips[0],...c},response.clips[1]]}))]) {
    await assert.rejects(run({},()=>({...response,...bad})));
    assert(!fs.existsSync(out));
  }
});

test("an invalid original or failed staging leaves no candidate, no edits, and no temporary output",async t=>{
  const {run,work,out,root,jobs}=await setup(t);
  const row=jobs.entries.find(r=>r.category==="award-winner");
  fs.writeFileSync(path.join(work,"takes",row.takeId+".wav"),"damaged");
  const before=snapshot(work);
  await assert.rejects(run());
  assert.deepEqual(snapshot(work),before);
  assert(!fs.existsSync(out));
  assert(!fs.readdirSync(root).some(f=>f.startsWith(".audio-staging-")));
});

test("tampering with a selected waveform or selection ledger blocks future coverage",async t=>{
  const {run,out,chosen}=await setup(t);
  await run();
  const clip=path.join(out,"takes",chosen[0].takeId+".wav");
  fs.writeFileSync(clip,wav(800,625));
  const changed=await cli(["coverage","--work",out]);
  assert.equal(changed.totals.unavailable,1);
  assert(changed.issues.some(i=>i.takeId===chosen[0].takeId&&i.reason==="wrong-take"));
  await assert.rejects(cli(["review","--work",out]),/候選來源/);
  const index=path.join(out,"jobs.json"), jobs=json(index);
  jobs.candidate.replacements[0].scene="bonus_hype";
  save(index,jobs);
  await assert.rejects(cli(["coverage","--work",out]),/來源紀錄/);
});

test("forbid existing or nested outputs, active data options and incorrect sources",async t=>{
  const {run,root,work,comparison,options}=await setup(t);
  const before=snapshot(root);
  for (const out of [root,work,comparison,path.join(work,"new"),path.join(comparison,"new"),
    path.join(root,"..","outside")]) await assert.rejects(run({out}));
  const argv=["candidate",...Object.entries(options).flatMap(([k,v])=>["--"+k,v])];
  await assert.rejects(cli([...argv,"--data",work]),/候選工作/);
  await assert.rejects(cli([...argv,"--cache",work]),/候選工作/);
  await assert.rejects(cli([...argv,"--review",work]),/候選工作/);
  assert.deepEqual(snapshot(root),before);
  const index=path.join(work,"jobs.json"), jobs=json(index);
  for (const bad of [{channel:"edge"},{publicOnly:true},{pilot:true},{synthetic:true},{candidate:{}},
    {entries:jobs.entries.slice(1)},{entries:[{...jobs.entries[0],motionPreset:"test"},...jobs.entries.slice(1)]}]) {
    save(index,{...jobs,...bad});
    await assert.rejects(run());
  }
});

test("summary and saved coverage agree on fixture and unverified data sources",async t=>{
  for (const live of [false,true]) {
    const {run,out,root}=await setup(t,live);
    const summary=await run();
    for (const result of [summary,json(path.join(out,"coverage.json"))]) {
      assert.equal(result.sourceChecked,!live);
      assert.equal(result.sourceWarning,live ? "live-data-not-supplied" : null);
    }
    if (live) {
      const report=await cli(["coverage","--data",path.join(root,"synthetic-data"),"--work",out]);
      assert.equal(report.sourceChecked,true);
    }
  }
});

test("failed review and leaked staging after a failed rename leave no candidate",async t=>{
  const {options,root,response,run,out}=await setup(t);
  const clean=()=>{
    assert.equal(fs.existsSync(out),false);
    assert.deepEqual(fs.readdirSync(root).filter(n=>n.startsWith(".audio-staging-")),[]);
  };
  const review=t.mock.method(require("./voiceProduction"),"review",()=>{throw new Error("review failed");});
  await assert.rejects(run(),/review failed/);
  review.mock.restore();
  clean();
  const stage=async (target,write)=>{
    await write(fs.mkdtempSync(path.join(path.dirname(target),".audio-staging-")));
    throw new Error("rename failed");
  };
  await assert.rejects(candidate(options,{root,load:()=>response,stage}),/rename failed/);
  clean();
});

test("beats work and re-signed ledgers reject fabricated renders and invalid replacements",async t=>{
  const {work,jobs,run,out}=await setup(t);
  const {register}=require("./voiceCandidate");
  const file=path.join(work,"jobs.json");
  for (const key of ["renderProvenance","renderId"]) {
    save(file,{...jobs,[key]:null});
    await assert.rejects(run(),/原始/);
  }
  save(file,jobs);
  await run();
  const next=json(path.join(out,"jobs.json"));
  const {checksum,...ledger}=next.candidate;
  const [a,b]=ledger.replacements;
  const takes=new Map(ledger.replacements.map(r=>[r.takeId,{voiceId:r.voiceId,sha256:r.previousSha256}]));
  const read=(candidate,extra={})=>register({...next,...extra,candidate},takes,new Map(),()=>{});
  read(next.candidate);
  for (const key of ["renderProvenance","renderId"]) assert.throws(()=>read(next.candidate,{[key]:null}));
  for (const bad of [null,[],42]) assert.throws(()=>read(bad),/來源紀錄/);
  for (const change of [
    {baseVersion:ledger.version.toUpperCase()},{baseVersion:"../bad"},{baseVersion:123},
    {replacements:[a,{...a,sourceSha256:b.sourceSha256,sha256:b.sha256}]},
    {replacements:[a,{...b,sha256:a.sha256}]},
    {replacements:[{...a,sha256:a.previousSha256},b]}
  ]) {
    const body={...ledger,...change};
    assert.throws(()=>read({...body,checksum:digest(JSON.stringify(body))}),/來源紀錄|重複/);
  }
});

test("clip audio must be canonical base64 even when permissive decoding yields the right digest",async t=>{
  const {jobs,choices,response}=await setup(t);
  const clip=response.clips[0];
  for (const audio of [clip.audio+"\n",Buffer.from(clip.audio,"base64"),""]) {
    clip.audio=audio;
    assert.throws(()=>selectedClips(jobs,choices,"test",null,()=>response),/編碼/);
  }
});

test("paths and all Python bridges reject unsafe names before launch",async t=>{
  const {run,options,root,comparison,out}=await setup(t);
  const {loadAutomatic,loadOpening}=require("./voiceCandidate");
  const invalid=["",null,23,"https://host","file:python","//host/share","\\\\host\\share","a\0b","a\tb"];
  for (const name of invalid) await assert.rejects(run({out:name}),/本機路徑/);
  for (const python of [...invalid,"-c","  "]) {
    assert.throws(()=>loadAutomatic(python),/本機 Python/);
    assert.throws(()=>loadOpening(comparison,python),/本機 Python/);
    await assert.rejects(candidate({...options,python},{root}),/本機 Python/);
  }
  const missing=path.join(root,"missing-python.exe");
  assert.throws(()=>loadAutomatic(missing),/^Error: 未能核對自動主持試音。$/);
  assert.throws(()=>loadOpening(comparison,missing),/^Error: 未能核對開獎試音。$/);
  fs.symlinkSync(path.join(root,"absent"),out,process.platform==="win32"?"junction":"dir");
  await assert.rejects(run(),/已存在/);
});
