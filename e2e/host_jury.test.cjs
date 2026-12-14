"use strict";

// TEST ONLY. No browser, Python process, actual recordings or vote files.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const {main,buildPlan,validatePairs,createPanel,scorePanel,renderPage} = require("../server/scripts/host_jury.cjs");

function makeWave(n) {
  const wave = Buffer.alloc(32044);
  wave.write("RIFF");
  wave.writeUInt32LE(32036,4);
  wave.write("WAVEfmt ",8);
  wave.writeUInt32LE(16,16);
  wave.writeUInt16LE(1,20);
  wave.writeUInt16LE(1,22);
  wave.writeUInt32LE(16000,24);
  wave.writeUInt32LE(32000,28);
  wave.writeUInt16LE(2,32);
  wave.writeUInt16LE(16,34);
  wave.write("data",36);
  wave.writeUInt32LE(32000,40);
  for (let p=44; p<wave.length; p+=2) wave.writeInt16LE(p%4 ? 1000+n : -1000-n,p);
  return wave;
}

const digest = wave => crypto.createHash("sha256").update(wave).digest("hex");
function data() {
  const media = {}, hashes = new Map();
  const clip = name => {
    if (!hashes.has(name)) {
      const wave = makeWave(hashes.size);
      const hash = digest(wave);
      media[hash] = wave.toString("base64");
      hashes.set(name,hash);
    }
    return hashes.get(name);
  };
  const pairs = [];
  for (const voiceId of ["female_lively","male_host"])
    for (const scene of ["countdown","congrats","bonus_hype","improv"])
      for (const route of ["direct","converted"]) {
        const ref = clip(voiceId+route+(scene === "improv" ? "congrats" : scene));
        const reply = clip(voiceId+"reply"+scene);
        pairs.push({voiceId,scene,route,ref,reply});
      }
  return {format:"onigiri-host-pairs-1",testOnly:true,media,pairs};
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"host-jury-TEST-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const base = path.join(root,"artifacts");
  const tools = path.join(base,"voice-tools");
  const input = path.join(base,"host-takes-TEST-01.json");
  const dest = path.join(base,"host-jury-TEST-01");
  fs.mkdirSync(tools,{recursive:true});
  fs.writeFileSync(input,'{"testOnly":true}');
  return {root,base,tools,input,dest,args:["--takes",input,"--out",dest]};
}

function testVotes(panel) {
  assert.equal(panel.testOnly,true);
  const first = panel.pairs[0].id;
  return panel.seats.map(({number,seat,pairs})=>({
    format:"onigiri-host-vote-1",testOnly:true,marker:"TEST ONLY",panel:panel.panel,number,seat,
    answers:pairs.map(({id,order})=>({id,order:[...order],played:[1,2],
      choice:number === 5 ? "unsure" : number === 4 && id === first ? "different" : "same"}))
  }));
}

function pageData(page) {
  assert.match(page,/<span id="marker">TEST ONLY<\/span>/);
  assert.doesNotMatch(page,/(\{\{[A-Z]+\}\}|getUserMedia|fetch\(|localStorage|src="https?:|href="https?:)/);
  const script = page.match(/<script>([\s\S]+?)<\/script>/)[1];
  // Syntax only. No browser actions or evaluation of template inputs.
  assert.doesNotThrow(()=>new Function(script));
  return JSON.parse(page.match(/<script id="data" type="application\/json">([^<]+)<\/script>/)[1]);
}

test("CLI runs the fixed helper, creates five TEST ONLY seats and a silent host index once", t=>{
  const {root,tools,input,dest,args} = fixture(t);
  let calls = 0;
  const opts = {root,execute:(cmd,argv,options)=>{
    calls++;
    assert.equal(cmd,"python");
    assert.deepEqual(argv,["-B","-X","utf8","server/scripts/host_pairs.py",input]);
    assert.equal(options.cwd,root);
    assert.equal(options.env.PYTHONPATH,tools);
    assert.equal(options.encoding,"utf8");
    assert.deepEqual(options.stdio,["ignore","pipe","pipe"]);
    return JSON.stringify(data());
  }};
  const result = main(args,opts);
  assert.deepEqual(result,{marker:"TEST ONLY",testOnly:true,panel:result.panel,seats:5,pairs:16,clips:20});
  assert.match(result.panel,/^[a-f0-9]{8}$/);
  const names = ["index.html",...Array.from({length:5},(_,i)=>"listen-"+(i+1)+".html")];
  assert.deepEqual(fs.readdirSync(dest).sort(),names);
  const [operator,...listeners] = names.map(n=>fs.readFileSync(path.join(dest,n),"utf8"));
  const panel = pageData(operator);
  assert.equal(panel.panel.slice(0,8),result.panel);
  assert.equal(panel.marker,"TEST ONLY");
  assert.equal(panel.format,"onigiri-host-jury-1");
  assert.ok(!("media" in panel));
  assert.ok(operator.includes(scorePanel.toString()));
  assert.doesNotMatch(operator,/AudioContext|sha256|UklGR/);
  for (const [i,text] of listeners.entries()) {
    const doc = pageData(text);
    assert.doesNotMatch(text,/female_lively|male_host|direct|converted|bonus_hype|improv|voiceId|host-takes-/);
    assert.equal(doc.panel,panel.panel);
    assert.equal(doc.number,i+1);
    assert.equal(doc.testOnly,true);
    assert.equal(doc.marker,"TEST ONLY");
    assert.equal(doc.seat,panel.seats[i].seat);
    assert.deepEqual(doc.pairs,panel.seats[i].pairs);
    assert.equal(text,renderPage(doc));
  }
  assert.throws(()=>main(args,opts),/已存在/);
  assert.equal(calls,1);
  assert.equal(fs.readFileSync(input,"utf8"),'{"testOnly":true}');
});

test("orders cover all 16 pair IDs and the correct shared clips, per-seat aliases never shared", ()=>{
  const source = data();
  const {panel,seats} = createPanel(source);
  assert.equal(seats.length,5);
  assert.equal(new Set(seats.map(s=>s.seat)).size,5);
  assert.equal(new Set(seats.flatMap(s=>Object.keys(s.media))).size,100);
  assert.equal(new Set(panel.pairs.map(row=>row.id)).size,16);
  for (const seat of seats) {
    assert.equal(seat.pairs.length,16);
    assert.equal(new Set(seat.pairs.map(row=>row.id)).size,16);
    assert.equal(Object.keys(seat.media).length,20);
    for (const {id,order} of seat.pairs) {
      const p = panel.pairs.find(x=>x.id===id);
      const expected = source.pairs.find(x=>x.voiceId===p.voiceId && x.scene===p.scene && x.route===p.route);
      assert.deepEqual(order.map(k=>seat.media[k].sha256).sort(),[expected.ref,expected.reply].sort());
      for (const k of order) assert.equal(seat.media[k].audio,source.media[seat.media[k].sha256]);
    }
  }
  assert.notEqual(createPanel(source).panel.panel,panel.panel);
});

test("invalid pair graph, non-canonical media, bad checksums and unlabelled fixtures stop the build", ()=>{
  const source = data();
  assert.equal(validatePairs(source).length,16);
  const bad = mutate=>{
    const candidate = structuredClone(source);
    mutate(candidate,candidate.pairs);
    assert.throws(()=>validatePairs(candidate),/16 對/);
  };
  bad(d=>delete d.testOnly);
  bad(d=>d.testOnly="true");
  bad(d=>d.extra="unknown");
  bad((_,p)=>p.pop());
  bad((_,p)=>p[0]=p[1]);
  bad((_,p)=>p[6].ref=p[0].ref);
  bad((_,p)=>p[6].ref=p[14].ref);
  bad((_,p)=>p[1].reply=p[3].reply);
  bad((_,p)=>p[6].reply=p[7].reply=p[2].reply);
  bad((_,p)=>p[1].ref=p[0].ref);
  bad((_,p)=>p[1].filename="unexpected");
  bad((d,p)=>delete d.media[p[0].ref]);
  bad((d,p)=>d.media[p[0].ref]=d.media[p[1].ref]);
  bad((d,p)=>d.media[p[0].ref]+="\n");
  for (const alter of [b=>b.writeUInt32LE(48000,24),b=>b.writeUInt16LE(2,22),
      b=>b.writeUInt16LE(24,34),b=>b.fill(0,44),b=>b.write("JUNK",36)]) {
    bad((d,p)=>{
      const raw = makeWave(0);
      alter(raw);
      delete d.media[p[0].ref];
      p[0].ref = digest(raw);
      d.media[p[0].ref] = raw.toString("base64");
    });
  }
});

test("five different complete answers count 4/5 per comparison, including unsure in the denominator", ()=>{
  const {panel} = createPanel(data());
  const replies = testVotes(panel);
  const scores = scorePanel(panel,replies.reverse());
  assert.equal(scores.length,16);
  for (let i=0;i<16;i++) {
    const {voiceId,scene,route} = panel.pairs[i];
    assert.deepEqual(scores[i],{voiceId,scene,route,same:i ? 4 : 3,different:i ? 0 : 1,unsure:1,pass:!!i});
  }
  assert.deepEqual(scorePanel(panel,replies.reverse()),scores);
});

test("no partial score for duplicate, wrong panel, changed labels, swapped order or incomplete playback", ()=>{
  const {panel} = createPanel(data());
  const rejected = alter=>{
    const replies = testVotes(panel);
    alter(replies,replies[0],replies[0].answers[0]);
    assert.throws(()=>scorePanel(panel,replies));
  };
  rejected(v=>v.pop());
  rejected(v=>v.push(v[0]));
  rejected(v=>v[1]=v[0]);
  rejected((_,a)=>a.panel="a-different-round");
  rejected((_,a)=>a.number=3);
  rejected((_,a)=>a.seat="unknown");
  rejected((_,a)=>a.testOnly=false);
  rejected((_,a)=>delete a.marker);
  rejected((_,a)=>a.marker="changed");
  rejected((_,a)=>a.extra="unexpected");
  rejected((_,a)=>a.answers.pop());
  rejected((_,a)=>a.answers.reverse());
  rejected((_,a,x)=>x.id=a.answers[1].id);
  rejected((_,a,x)=>x.order.reverse());
  rejected((_,a,x)=>x.played[1]=0);
  rejected((_,a,x)=>x.played[0]=.5);
  rejected((_,a,x)=>x.played[1]="1");
  rejected((_,a,x)=>x.choice="pass");
  rejected((_,a,x)=>x.extra=0);
});

test("untrusted names, links, nested inputs and pre-existing outputs are refused before invoking a helper", t=>{
  const {root,input,base,dest,args} = fixture(t);
  assert.deepEqual(buildPlan(root,input,dest),{input,dest,tools:path.join(base,"voice-tools")});
  assert.throws(()=>buildPlan(root,input,path.join(base,"other-TEST")));
  assert.throws(()=>buildPlan(root,input,path.join(base,"inner","host-jury-TEST")));
  assert.throws(()=>buildPlan(root,input,path.join(root,"host-jury-TEST")));
  assert.throws(()=>buildPlan(root,path.join(root,"host-takes-TEST-01.json"),dest));
  assert.throws(()=>buildPlan(root,input,"//example.invalid/host-jury-TEST"));
  assert.throws(()=>main([...args,...args],{root,execute:()=>assert.fail()}));
  const alias = path.join(base,"host-takes-TEST-hardlink.json");
  fs.linkSync(input,alias);
  assert.throws(()=>buildPlan(root,alias,dest));
  fs.unlinkSync(alias);
  fs.mkdirSync(dest);
  const sentinel = path.join(dest,"keep.txt");
  fs.writeFileSync(sentinel,"TEST ONLY");
  assert.throws(()=>buildPlan(root,input,dest));
  assert.equal(fs.readFileSync(sentinel,"utf8"),"TEST ONLY");
});

test("helper errors, invalid payloads and attempts to remove TEST ONLY leave no partial pages", t=>{
  const {root,args,dest} = fixture(t);
  assert.throws(()=>main(args,{root,execute:()=>{throw Error("do not echo");}}),/^Error: 未能配平。[^a-z]*Python[^a-z]*$/);
  assert.throws(()=>main(args,{root,execute:()=>"{}"}));
  assert.throws(()=>main(args,{root,execute:()=>JSON.stringify({...data(),testOnly:false})}),/TEST ONLY/);
  assert.equal(fs.existsSync(dest),false);
});
