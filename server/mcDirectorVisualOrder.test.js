"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createDirector } = require("./mcDirector");
const { createDefaultShowState } = require("./showController");
const { buildAvatarPartsPatch } = require("./avatarBridge");

// Virtual metadata only. No file, server or audio engine.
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
  test("manual mode waits for "+part+" before the next gesture replaces its props", t => {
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
    control("set-mode", {mode:"manual"});
    assert.equal(director.view().pendingMode, "manual");
    ack("ended",line);
    const mode = latest("config");
    assert.equal(mode.config.mode, "manual");
    assert.equal(mode.config.voiceId,line.voiceId);
    assert.equal(mode.config.personality,line.personality);
    control("set-expression",{expression:"happy",props:["prop_trophy"],motionPreset:"greet_wave"});
    const next = latest("config");
    assert.ok(next.seq > mode.seq && next.config.replaceGesture);
    assert.deepEqual(next.config.props, buildAvatarPartsPatch(["prop_trophy"]));
    assert.equal(next.config.props[visible], false);
  });
}
