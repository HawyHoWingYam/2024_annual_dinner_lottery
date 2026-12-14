"use strict";

// Run the same AudioWorklet class as the browser, using only synthetic input.
// The VM supplies the two globals normally provided by AudioWorkletGlobalScope.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const source = fs.readFileSync(require.resolve("../server/scripts/host_recorder.js"),"utf8");

function desk(sampleRate=48000) {
  let Node;
  const messages=[];
  class Processor {
    constructor() {
      this.port = {
        postMessage(data, transfer) {
          if (data.type==="take") {
            assert.deepEqual(Array.from(transfer),[data.pcm.buffer]);
            assert.equal(data.pcm.BYTES_PER_ELEMENT,2);
          }
          messages.push(structuredClone(data,{transfer}));
        }
      };
    }
  }
  vm.runInNewContext(source, {
    sampleRate, AudioWorkletProcessor:Processor,
    registerProcessor(name,type) { assert.equal(name,"host-take"); Node=type; }
  });
  const node=new Node();
  return {
    messages,
    signal: data=>node.port.onmessage({data}),
    push(input) {
      const output = new Float32Array(input?.length || 128).fill(1);
      const active=node.process([input ? [input] : []],[[output]]);
      assert.ok(output.every(v=>v===0),"recording must never monitor through the speaker");
      return active;
    }
  };
}

test("capture at 16 kHz, including straddled frames, no input and saturating peaks",()=>{
  const d=desk();
  assert.ok(d.push());
  assert.ok(d.push([0,0]));
  assert.ok(d.push([.25,0,0,-.25,1]));
  assert.ok(d.push([1,2,0,0,-2,1,1]));
  d.signal("finish"); d.signal("finish"); d.signal("abort");
  assert.equal(d.push([0,0,1]),false);
  assert.equal(d.messages.length,1);
  assert.equal(d.messages[0].type,"take");
  assert.deepEqual(Array.from(d.messages[0].pcm),[8192,-8192,32767,-32768]);
});

test("meter measures independent 50 ms intervals without sending samples",()=>{
  const d=desk();
  const input=new Float32Array(4800).fill(.125);
  input[2399]=-.75;
  for(let i=0;i<input.length;i+=128) assert.ok(d.push(input.subarray(i,i+128)));
  assert.deepEqual(d.messages,[
    {type:"level",seconds:.05,level:.75},{type:"level",seconds:.1,level:.125}
  ]);
  d.signal("abort");d.signal("finish");
  assert.equal(d.push(input),false);
  assert.equal(d.messages.length,2);
});

test("failed input cannot finalize a partial recording",()=>{
  for (const bad of [NaN,Infinity,-Infinity]) {
    for (let offset=0; offset<3; offset++) {
      const d=desk(), invalid=[0,0,0];
      invalid[offset]=bad;
      d.push([0,0,1]);
      assert.equal(d.push(invalid),false);
      d.signal("finish");
      assert.deepEqual(d.messages,[{type:"invalid"}]);
    }
  }
  const wrong=desk(44100);
  assert.equal(wrong.push([1,1,1]),false);
  wrong.signal("finish");
  assert.deepEqual(wrong.messages,[{type:"invalid"}]);
});

test("worklet closes at exactly twenty seconds even when main thread is late",()=>{
  const d=desk();
  assert.equal(d.push(new Float32Array(20*48000+128).fill(.5)),false);
  assert.equal(d.push([0,0,1]),false);
  d.signal("finish");
  assert.equal(d.messages.length,401);
  assert.equal(d.messages[399].seconds,20);
  assert.equal(d.messages.at(-1).type,"take");
  assert.equal(d.messages.at(-1).pcm.length,320000);
  assert.ok(d.messages.at(-1).pcm.every(s=>s===16384));
});
