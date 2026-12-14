"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { automaticPhrase, publicText } = require("./edgeScripts");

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
    for (const k of ["name","insert","live",""]) assert.equal(automaticPhrase({...item,kind:k},text),undefined);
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
