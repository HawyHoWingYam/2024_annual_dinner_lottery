"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createDirector } = require("./mcDirector");
const { createDefaultShowState } = require("./showController");
const { buildAvatarPartsPatch } = require("./avatarBridge");

// Virtual metadata only. No file, microphone, server or audio engine.
function setup(t) {
  let state = createDefaultShowState();
  const sent = [];
  const cacheDir = path.resolve("synthetic-visual-order");
  const director = createDirector({
    channel:{
      view:()=>({connected:true}),
      send(type,body) { return sent.push({type, ...body, seq:sent.length+1}); }
    },
    service:{
      cacheDir,
      resolveCachedClip:()=>({ durationMs:2800, sha256:"mock", filePath:path.join(cacheDir,"a.wav") })
    },
    getShow:()=>state, setShow:next=>{ state=next; }, getAwards:()=>[], changed(){}
  });
  t.after(()=>director.close());
  const latest = type=>sent.filter(m=>m.type===type).at(-1);
  const ack = (event, {seq,cueId}) => assert.equal(director.report({event,seq,cueId}),true,event);
  const control = (action, fields) => assert.equal(director.control({action,...fields}).ok,true,action);
  return {director, sent, latest, ack, control};
}

for (const [part,visible,selected] of [
  ["opening","prop_matsuri_fan",[]],
  ["congrats","prop_golden_onigiri",["prop_headband_ganbatte"]]
]) {
  test("the mic after "+part+" restores the chosen outfit and releases automatic props only at handoff", t => {
    const {director, sent, latest, ack, control} = setup(t);
    const data = { roundId:"demo", round:{attempt:1}, winners:[{name:"示例"}],
      prize:{prizeId:"sample",itemName:"測試",displayLabel:"第一輪"} };
    control("set-expression",{ expression:"happy", props:selected });
    director.round("started",data);
    if (part==="congrats") {
      const opening = latest("play");
      ack("started",opening);
      ack("ended",opening);
      director.round("revealed",data);
    }
    const line = latest("play");
    assert.equal(line.props[visible],true);
    ack("started",line);
    control("takeover");
    assert.equal(latest("live-start"),undefined);
    assert.equal(director.view().pendingLive,true);
    ack("ended",line);
    const mic = latest("live-start");
    assert.deepEqual(mic.props,buildAvatarPartsPatch(selected));
    assert.equal(mic.props[visible],false);
    assert.equal(mic.props.arm_L_cheer,false);
    assert.equal(mic.props.arm_L,true);
    assert.equal(mic.voiceId,line.voiceId);
    assert.equal(mic.personality,line.personality);
    control("set-expression",{expression:"happy",props:["prop_trophy"],motionPreset:"greet_wave"});
    const next = latest("config");
    assert.ok(next.seq>mic.seq && next.config.replaceGesture && next.config.props.prop_trophy);
    ack("live-started",mic);
    assert.equal(sent.filter(m=>m.type==="live-start").length,1);
    assert.equal(director.view().live,"on");
  });
}
