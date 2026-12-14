"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { levels20ms, phrasing, phraseMotion, decodedMotion } = require("./cueBeats.cjs");

const scene = { card:"countdown",motionPreset:"roof_open_hype" };
const question = [[100,1140],[1420,1800],[2000,2260],[2380,2540],[2800,3340]];
function levels(runs) {
  const bars = Array(Math.floor(runs.at(-1)[1]/20)+16).fill(0);
  for (const [a,b] of runs) bars.fill(42,a/20,b/20);
  return bars;
}
function signal(hz, runs=question) {
  const bars=levels(runs);
  const data=new Float32Array(hz*bars.length/50);
  for (let i=0; i<bars.length; i++) data.fill(bars[i]/520, i*hz/50,(i+1)*hz/50);
  return { numberOfChannels:1,sampleRate:hz,length:data.length,getChannelData:()=>data };
}

test("one offline or decoded envelope yields the same number and reveal times", () => {
  const bars=levels(question);
  for (const hz of [16000,24000,44100,48000,96000]) {
    const buffer=signal(hz);
    assert.deepEqual(levels20ms(buffer),bars);
    const show=decodedMotion(scene,buffer);
    assert.deepEqual(show,phraseMotion("countdown",scene.motionPreset,bars));
    assert.deepEqual(show.marks,{start:100,end:3340,numbers:[1420,2000,2380],reveal:2800});
    assert.ok(show.frames.filter(f=>f.params.ParamArmL>.8).every(f=>f.t>=2.8));
    for (const t of show.marks.numbers) {
      assert.ok(show.frames.some(f=>Math.abs(f.t*1000-t)<30 && f.params.ParamAngleY < -3));
    }
  }
});

test("a longer wait moves the last lift instead of replaying the original timing", () => {
  const fast=decodedMotion(scene,signal(24000));
  const slow=decodedMotion(scene,signal(24000,[...question.slice(0,4),[3200,3820]]));
  const peak=plan=>plan.frames.find(f=>f.params.ParamArmL>.9).t;
  assert.equal(Math.round(1000*(peak(slow)-peak(fast))),400);
  assert.deepEqual(slow.marks.numbers,fast.marks.numbers);
});

test("applause, thanks and the audience invitation keep different pauses", () => {
  const congrats=levels([[60,900],[1080,2680],[2780,3460]]);
  const bonus=levels([[40,780],[900,1380],[1460,2000],[2500,4800]]);
  assert.equal(phrasing("congrats",congrats).applause,1080);
  assert.deepEqual(phrasing("bonus_hype",bonus),{start:40,end:4800,thanks:900,crowd:2500});
  assert.equal(phraseMotion("congrats","roof_open_hype",congrats),undefined);
  for (const plan of [phraseMotion("congrats","greet_wave",congrats),
      phraseMotion("bonus_hype","roof_open_hype",bonus),decodedMotion(scene,signal(48000))]) {
    assert.ok(plan.frames.length >= 8);
    for (const [i,f] of plan.frames.entries()) {
      if (i) assert.ok(f.t-plan.frames[i-1].t>.08);
      assert.ok(!Object.keys(f.params).some(k=>/Mouth|Leg/.test(k)));
      assert.ok(Object.values(f.params).every(Number.isFinite));
      assert.ok(f.params.ParamArmL<=1 && f.params.ParamArmL>=0);
      assert.equal(f.params.ParamArmR,.18);
    }
    assert.equal(plan.frames.at(-1).params.ParamBodyY,0);
  }
});

test("a photo invitation and a sympathetic redraw use the main phrase break, never the interjections", () => {
  const cases = [
    ["claim_remind", "greet_wave", "photo", [[100,2120],[2460,4680]], 2460],
    ["void_redraw", "void_shrug", "redraw", [[80,360],[860,3000],[3380,5460],[6000,6900]], 3380]
  ];
  for (const [card,motionPreset,mark,runs,at] of cases) {
    const {frames,marks,question} = decodedMotion({card,motionPreset},signal(24000,runs));
    assert.deepEqual(question, mark === "redraw" ? { untilMs: at, prop: "prop_void_sweat" } : undefined);
    assert.equal(marks[mark],at);
    assert.ok(frames.length >= 10);
    assert.ok(frames.some(p => Math.abs(p.t * 1000 - at) < 50 &&
      p.params.ParamArmL > .9 && p.params.ParamAngleY > 7));
    for (const frame of frames) {
      assert.equal(frame.params.ParamArmR, .18);
      assert.ok(!Object.keys(frame.params).some(k => /Mouth|Leg/.test(k)));
    }
    assert.equal(phraseMotion(card,motionPreset,levels([[100,500],[1300,5200]])),undefined);
    assert.equal(phraseMotion(card,motionPreset,levels([[100,2400],[2520,5260],[5700,6100]])).marks[mark],2520);
    assert.equal(decodedMotion({card,motionPreset:"introduce"},signal(24000,runs)),undefined);
  }
});

test("speech without distinct pauses keeps the existing movement", () => {
  for (const data of [null,[],Array(240).fill(0),Array(240).fill(50),
      [NaN,...levels(question)],levels([[0,580],[780,1280],[2100,3400]])]) {
    assert.equal(phraseMotion("countdown",scene.motionPreset,data),undefined);
  }
  const broken=levels(question);
  broken[18]=0; // a 20 ms gap inside a word
  broken[62]=13; // a 20 ms transient in the pause
  assert.deepEqual(phrasing("countdown",broken),phrasing("countdown",levels(question)));
  assert.equal(decodedMotion(scene,{...signal(24000),numberOfChannels:2}),undefined);
});

test("names, live takeover, silent cues, backup and non-designated cards never inspect samples", () => {
  const guarded = new Proxy({}, {get() {throw Error("read audio");}});
  for (const flag of ["nameReading","live","silent","noRig"]) {
    assert.equal(decodedMotion({...scene,[flag]:true},guarded),undefined);
  }
  for (const card of ["welcome","__proto__","toString",null,"","void_redraw"]) {
    assert.equal(decodedMotion({...scene,card},guarded),undefined);
  }
  assert.equal(decodedMotion({...scene,motionPreset:"introduce"},guarded),undefined);
});
