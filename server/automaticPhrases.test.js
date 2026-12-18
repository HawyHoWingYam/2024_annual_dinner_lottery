"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { automaticPhrase, publicText, colloquialChoreography, COLLOQUIAL_CHOREOGRAPHY } = require("./edgeScripts");
const { MOTION_PRESETS } = require("./avatarBridge");

test("an automatic phrase is restricted to its exact spoken public line and automatic purpose", () => {
  for (const [kind,category,key,phrase] of [
    ["opening","lottery-open","lottery_open_P3","auto_open"],
    ["opening","lottery-redraw","lottery_redraw_P3","auto_redraw"],
    ["congrats","lottery-congrats","lottery_congrats_single_P1","auto_single"],
    ["congrats","lottery-congrats","lottery_congrats_multi_P2","auto_multi"],
    ["cover","award-cover","award_cover_A1","auto_cover"]
  ]) {
    const item = {kind,clipKey:key};
    const text = publicText({key,category});
    assert.equal(automaticPhrase(item,text),phrase);
    for (const k of ["name","insert","other",""]) assert.equal(automaticPhrase({...item,kind:k},text),undefined);
    assert.equal(automaticPhrase({...item,silent:true},text),undefined);
    assert.equal(automaticPhrase({...item,clipKey:"lottery_congrats_"},text),undefined);
    assert.equal(automaticPhrase({...item,clipKey:"award_winner_A1"},text),undefined);
    assert.equal(automaticPhrase(item,text+"！"),undefined);
    assert.equal(automaticPhrase(item),undefined);
    assert.equal(automaticPhrase(item,"試驗獎"),undefined);
  }
  const multi="lottery_congrats_multi_P3";
  assert.equal(automaticPhrase({kind:"congrats",clipKey:multi},
    publicText({key:"lottery_congrats_single_P3",category:"lottery-congrats"})),undefined);
});

test("colloquial cues keep strict automaticPhrase guards while exposing reviewed choreography metadata", () => {
  assert.equal(automaticPhrase({ kind: "opening", clipKey: "lottery_open_P3" },
    "跟住落嚟開獎喇！睇下邊位咁幸運，帶走 旅遊禮券 返屋企！"), undefined);

  for (const [code, spec] of Object.entries(COLLOQUIAL_CHOREOGRAPHY)) {
    assert.ok(Object.hasOwn(MOTION_PRESETS, spec.motionPreset), `unknown motionPreset for ${code}`);
    assert.ok(Object.hasOwn(MOTION_PRESETS, spec.fallbackPreset), `unknown fallbackPreset for ${code}`);
    assert.ok(Array.isArray(spec.props));
  }

  const openMeta = colloquialChoreography({ category: "lottery-open", key: "lottery_open_P3" });
  assert.equal(openMeta.scene, "colloquial_open");
  assert.equal(openMeta.motionPreset, "roof_open_hype");
  assert.equal(openMeta.fallbackPreset, "greet_wave");
  // Returned choreography metadata is cloned, never exposing mutable frozen internals or prize IDs
  openMeta.props.push("mutated");
  assert.deepEqual(colloquialChoreography({ category: "lottery-open", key: "lottery_open_P3" }).props, ["prop_matsuri_fan"]);

  assert.equal(colloquialChoreography({ category: "lottery-congrats", key: "lottery_congrats_single_P1" }).scene, "colloquial_single");
  assert.equal(colloquialChoreography({ category: "lottery-congrats", key: "lottery_congrats_multi_P1" }).scene, "colloquial_multi");
  assert.equal(colloquialChoreography({ category: "award-cover", key: "award_cover_A1" }).scene, "colloquial_cover");
  assert.equal(colloquialChoreography({ category: "soundboard", key: "soundboard_void_redraw" }).motionPreset, "void_shrug");
  assert.equal(colloquialChoreography({ category: "award-winner", key: "award_winner_W1" }), null);
});
