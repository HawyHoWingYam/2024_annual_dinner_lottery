"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const cli = require("./scripts/voice_pack");
const beats = require("./scripts/edge_beats");
const {digest} = require("./speechPlan");
const {readTake,uniqueTakes} = require("./voiceProduction");

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"public-beats-"));
  t.after(()=>fs.rmSync(dir, {recursive:true, force:true}));
  return name=>path.join(dir,name);
}
function mp3() {
  const bytes=Buffer.alloc(144*25,1);
  for (let i=0; i<25; i++) bytes.writeUInt32BE(0xfff364c4,i*144);
  return bytes;
}
function read(file) { return JSON.parse(fs.readFileSync(file,"utf8")); }
function write(file,value) { fs.writeFileSync(file,JSON.stringify(value)); }

test("offline public beat reuse preserves intended role settings, without a single fallback synthesis",async t=>{
  const file=temporary(t);
  const prep=["prepare","--fixture","--version","offline","--edge-beats","--out"];
  const reuse=file("reference"), work=file("work");
  await cli([...prep,reuse]);
  await beats({work:reuse,publicEdge:true},async()=>mp3());
  await cli([...prep,work,"--personalities","lively,warm","--emotions","neutral,happy"]);
  const never=async()=>assert.fail("No network or synthesis allowed");
  const total=await beats({work,reuse,dryRun:true},never);
  assert.deepEqual(total,{publicTakes:88,uniquePhrases:192,missingLocalNames:4,
    localFiles:1,adaptedPhrases:144,networkCalls:0});
  assert.equal(fs.existsSync(path.join(work,"phrases.json")),false);
  assert.deepEqual(await beats({work,reuse},never),total);
  const all=read(path.join(work,"phrases.json"));
  assert.equal(all.length,88);
  assert.doesNotMatch(JSON.stringify(all),/測試|示範|Demo Team/);
  assert.ok(all.some(line=>line.personality==="warm" &&
    line.parts.some(p=>p.rate!==p.sourceRate && p.pitch!==p.sourcePitch)));
  await assert.rejects(beats({work,reuse,publicEdge:true},never),/不可連線/);
  await assert.rejects(beats({work:reuse,reuse:work},never),/直接合成/);
});

test("offline mode never crosses voices or accepts changed files",async t=>{
  const file=temporary(t), reuse=file("base"), work=file("male");
  const prep=["prepare","--fixture","--version","offline","--edge-beats","--out"];
  await cli([...prep,reuse,"--voices","female_lively"]);
  await beats({work:reuse,publicEdge:true},async()=>mp3());
  await cli([...prep,work,"--voices","male_host"]);
  await assert.rejects(beats({work,reuse}),/相同聲線/);
  const eligible=file("female");
  await cli([...prep,eligible,"--voices","female_lively"]);
  fs.writeFileSync(path.join(reuse,"phrases",digest(mp3())+".mp3"),Buffer.alloc(144,0));
  await assert.rejects(beats({work:eligible,reuse}),/已變更/);
  assert.equal(fs.existsSync(path.join(eligible,"phrases.json")),false);
});

test("private inline HTML stays inside ignored local work, and rejected items block building",async t=>{
  const file=temporary(t), work=file("work");
  await cli(["prepare","--fixture","--version","local","--edge-beats","--out",work]);
  const entries=uniqueTakes(read(path.join(work,"jobs.json")).entries);
  for (const row of entries) fs.writeFileSync(path.join(work,"takes",row.takeId+".mp3"),mp3());
  await assert.rejects(cli(["review","--work",work,"--inline-local"]));
  await cli(["review","--work",work]);
  const html=fs.readFileSync(path.join(work,"review.html"),"utf8");
  assert.match(html,/SHA-256/);
  assert.match(html,/default-src 'none'/);
  assert.match(html,/本機暫存/);
  assert.ok(!html.includes(mp3().toString("base64")));
  const tokens=entries.map(e=>readTake(work,e).token);
  const receipt=file("test-tokens.json");
  write(receipt,{approved:tokens,flags:[{token:tokens[0],decision:"correction"}]});
  await assert.rejects(cli(["build","--fixture","--work",work,"--review",receipt,"--out",file("pack")]),/未核准/);
  assert.equal(fs.existsSync(file("pack")),false);
});

test("coverage checks selected roles, shared uses, missing files and stale source scripts",async t=>{
  const file=temporary(t), work=file("work"), data=file("data");
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data,"prizes.csv"),"prize_id,label,item_name,tier,count,draw_count\nA,示範,試聽甲,Small,1,1\nB,示範,試聽乙,Small,1,1\n");
  const award=path.join(data,"awards.csv");
  fs.writeFileSync(award,"section_id,section_title,name,winner_id\nD,示範,試音甲,one\n");
  await cli(["prepare","--data",data,"--edge-beats","--version","coverage","--voices","male_host","--out",work]);
  const args=["coverage","--data",data,"--work",work,"--voices","male_host","--personalities","lively,formal"];
  let status=await cli(args);
  assert.equal(status.sourceChecked,true);
  assert.equal(status.sharedTakes,4);
  assert.equal(status.roles[0].cues,16);
  assert.equal(status.roles[0].unavailable,12);
  assert.equal(status.roles[1].prepared,false);
  assert.equal(status.roles[1].readyForReview,false);
  assert.doesNotMatch(JSON.stringify(status),/試音|示範|試聽/);
  const jobs=read(path.join(work,"jobs.json"));
  for(const t of uniqueTakes(jobs.entries)) fs.writeFileSync(path.join(work,"takes",t.takeId+".mp3"),mp3());
  status=await cli(args);
  assert.equal(status.roles[0].readyForReview,true);
  assert.equal(status.roles[0].pending,12);
  assert.equal(status.roles[0].approved,0);
  await cli(["review","--data",data,"--work",work]);
  const html=fs.readFileSync(path.join(work,"review.html"),"utf8");
  assert.match(html,/查看所有原稿/);
  assert.match(html,/查詢本批支援的角色組合/);
  fs.writeFileSync(award,"section_id,section_title,name,winner_id\nD,示範,試音乙,one\n");
  await assert.rejects(cli(args),/變更/);
  await assert.rejects(cli(["review","--data",data,"--work",work,"--out",file("stale.html")]),/變更/);
});

test("public-only jobs never include a name, embed waves, receive approvals or import show data",async t=>{
  const file=temporary(t), work=file("work");
  const args=["prepare","--fixture","--public-only","--edge-beats","--out",work,"--version","public"];
  await assert.rejects(cli([...args,"--cache",file("cache")]));
  await assert.rejects(cli([...args,"--data",file("data")]));
  const plan=await cli(args);
  assert.equal(plan.takes,22);
  const jobs=read(path.join(work,"jobs.json"));
  for (const row of jobs.entries) {
    assert.notEqual(row.category,"award-winner");
    fs.writeFileSync(path.join(work,"takes",row.takeId+".mp3"),mp3());
  }
  await assert.rejects(cli(["review","--work",work]),/公開/);
  await assert.rejects(cli(["review","--work",work,"--public-preview","--out",file("outside.html")]));
  await cli(["review","--work",work,"--public-preview"]);
  const html=fs.readFileSync(path.join(work,"review.html"),"utf8");
  assert.equal((html.match(/takes\/[0-9a-f]{64}\.mp3/g)||[]).length,22);
  assert.doesNotMatch(html,/approved\.json|base64|測試甲|測試乙/);
  assert.doesNotThrow(()=>new Function(html.match(/<script>([^]*)<\/script>/)[1]));
  await assert.rejects(cli(["build","--fixture","--work",work,"--review",file("none"),"--out",file("pack")]),/試音/);
  jobs.entries[0].spokenText="未核對文字";
  write(path.join(work,"jobs.json"),jobs);
  await assert.rejects(cli(["review","--work",work,"--public-preview","--out",path.join(work,"alt.html")]),/變更/);
});

test("local clause shaping differentiates coincident pauses without changing requested Cantonese pitch",async t=>{
  const file=temporary(t), reuse=file("base"), work=file("delivery");
  const prep=["prepare","--edge-beats","--fixture","--public-only","--voices","female_lively","--version","beats","--out"];
  await cli([...prep,reuse]);
  await beats({work:reuse,publicEdge:true},async()=>mp3());
  await cli([...prep,work,"--personalities","lively,playful","--emotions","neutral,happy"]);
  await assert.rejects(beats({work,publicEdge:true,delivery:true}));
  await beats({work,reuse,delivery:true});
  const lines=read(path.join(work,"phrases.json"));
  const first=lines.find(l=>l.personality==="lively" && l.emotion==="happy");
  const second=lines.find(l=>l.personality==="playful" && l.emotion==="neutral");
  assert.deepEqual(first.parts.map(p=>p.pitch),second.parts.map(p=>p.pitch));
  assert.ok(first.parts.every(p=>p.tempoChange===undefined));
  assert.ok(second.parts[0].tempoChange<0 && second.parts.at(-1).tempoChange>0);
  assert.ok(second.parts.at(-1).emphasisDb>0);
});

test("local review filters the full role, shares only that voice's names and resumes in scope",()=>{
  const render = require("./localVoiceReview");
  const roles = [
    {voiceId:"female_lively",personality:"lively",emotion:"happy"},
    {voiceId:"male_host",personality:"warm",emotion:"neutral"},
    {voiceId:"male_host",personality:"warm",emotion:"happy"}
  ];
  const cards = [0,1,2,0,1].map((r,i)=>({
    ...roles[r], voice:roles[r].voiceId, category:i>=3 ? "award-winner" : "soundboard",
    text:"測試",spoken:"測試",uses:[{number:i,text:"測試"},{number:i+1,text:"共用位置"}],
    trials:[{token:String(i),file:"takes/"+i+".wav",ext:"wav",segments:[],durationMs:1000}]
  }));
  const html = render(cards,{roles,channel:"roles",version:"test",session:"test",inline:false});
  const nodes = {};
  for(const [,id] of html.matchAll(/id="([^"]+)"/g)){
    nodes[id] = {value:"",options:[],append(o){this.options.push(o);},replaceChildren(){this.options=[];}};
  }
  let saved;
  vm.runInNewContext(html.match(/<script>([^]*)<\/script>/)[1],{
    document:{getElementById:id=>nodes[id]}, window:{addEventListener(){}},
    Option:class {constructor(label,value){this.value=value;}},
    localStorage:{setItem(_,v){saved=v;},getItem(){return saved;}}
  });
  nodes.inspectVoice.value="male_host";
  nodes.inspectTrait.value="formal";
  nodes.inspectMood.onchange();
  assert.equal(nodes.onlyRole.disabled,true);
  nodes.inspectTrait.value="warm";
  nodes.inspectTrait.onchange();
  nodes.onlyRole.onclick();
  assert.deepEqual(nodes.choices.options.map(o=>o.value),[2,4]);
  assert.equal(nodes.approve.disabled,true);
  nodes.nextPending.onclick();
  assert.equal(nodes.choices.value,"4");
  nodes.comment.value="請核對讀音";
  nodes.correct.onclick();
  nodes.stash.onclick();
  assert.deepEqual(JSON.parse(saved).approved,[]);
  nodes.clearRole.onclick();
  assert.equal(nodes.choices.options.length,5);
  nodes.restore.onclick();
  assert.equal(nodes.choices.value,"4");
  assert.equal(nodes.state.textContent,"待更正");
  assert.equal(nodes.voice.disabled,true);
  nodes.nextPending.onclick();
  assert.equal(nodes.choices.value,"2");
  nodes.search.value="共用位置";
  nodes.search.oninput();
  assert.equal(nodes.choices.options.length,2);
  nodes.search.value="沒有這句";
  nodes.search.oninput();
  assert.equal(nodes.detail.hidden,true);
  nodes.loadFiles.onchange({target:{files:[
    {name:"2.wav",webkitRelativePath:"takes/2.wav"},
    {name:"3.wav",webkitRelativePath:"wrong/3.wav"}
  ]}});
  assert.match(nodes.loaded.textContent,/1 \/ 5/);
  assert.equal(nodes.approve.disabled,true);
});
