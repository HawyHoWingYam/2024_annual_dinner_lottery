const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function harness(blockSize = 832) {
  const messages = [];
  const blocks = [];
  let Processor;
  class Base {
    constructor() { this.port = { postMessage: m => messages.push(m) }; }
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "voiceWorklet.js"), "utf8"), {
    AudioWorkletProcessor: Base, sampleRate: 48000, ArrayBuffer, Float32Array,
    registerProcessor: (name, code) => {
      assert.equal(name, "onigiri-converter");
      Processor = code;
    }
  });
  const worklet = new Processor({ processorOptions: {blockSize} });
  const channel = { postMessage: m => blocks.push(m) };
  worklet.port.onmessage({ data: {port:channel} });
  function run(ms) {
    const src = new Float32Array(ms * 48).fill(.375);
    const dst = new Float32Array(src.length);
    const active = worklet.process([[src]], [[dst]]);
    return { dst, active };
  }
  function wet(value) {
    channel.onmessage({data: new Float32Array(blockSize).fill(value).buffer});
  }
  const stop = () => worklet.port.onmessage({data:"stop"});
  return { run, wet, messages, blocks, stop, worklet };
}

test("mic input never feeds speakers, even while warming up, on starvation or after stopping", () => {
  const s = harness();
  assert.ok(s.run(52).dst.every(v=>v===0));
  assert.equal(s.blocks.length, 1);
  assert.ok(new Float32Array(s.blocks[0].buffer).every(v=>v===.375));
  assert.deepEqual(s.messages, []);
  assert.equal(s.run(550).active, false);
  assert.deepEqual(s.messages, ["starved"]);
  const second = harness();
  second.run(52);
  second.wet(-.5);
  assert.ok(second.run(44).dst.some(v=>v<0));
  second.stop();
  const result = second.run(3);
  assert.equal(result.active, false);
  assert.ok(result.dst.every(v=>v===0));
  assert.equal(second.worklet.queue.length, 0);
});

test("a late converted block within the measured jitter budget plays without cutting the syllable", () => {
  const s = harness();
  s.run(52);
  s.wet(-.3);
  assert.ok(s.run(33).dst.every(v=>v===0));
  assert.ok(s.run(49).dst.slice(-500).every(v=>v<0));
  s.wet(-.5); // arrives 30 ms later than the normal 52 ms block interval
  const resumed = s.run(40);
  assert.ok(resumed.dst.every(v=>v<0));
  assert.equal(s.worklet.underruns,0);
  assert.deepEqual(s.messages,["primed"]);
  assert.equal(s.run(40).active, true);
  assert.equal(s.worklet.underruns,1);
  assert.ok(s.run(10).dst.every(v=>Math.abs(v)<1e-6));
  s.wet(-.6);
  assert.ok(s.run(1).dst.at(-1)<-.5);
  assert.deepEqual(s.messages,["primed"]);
});

test("one underrun never adds another startup reserve and excess time drains only in silence", () => {
  const s = harness();
  s.run(52);
  s.wet(-.7);
  s.run(102);
  assert.equal(s.worklet.underruns,1);
  assert.equal(s.worklet.excess,480);
  s.wet(-.25);
  const speech = s.run(52);
  assert.equal(s.worklet.excess,480);
  assert.ok(speech.dst.every(v=>v<0));
  s.wet(0);
  s.run(28);
  assert.equal(s.worklet.excess,0);
  assert.equal(s.worklet.underruns,1);
});

test("converted output is bounded if the service returns a burst after a stall", () => {
  const s = harness();
  for(let i=0;i<9;i++) s.wet(-.1);
  assert.equal(s.worklet.queue.length,4);
  assert.equal(s.worklet.underruns,5);
  assert.equal(s.worklet.queueDrops,5);
  assert.equal(s.worklet.maxGap,0);
  s.stop();
  assert.equal(s.worklet.queue.length,0);
});

test("26 ms converter tolerates a delayed first response and a pair arriving at once", () => {
  const s = harness(416);
  assert.ok(s.run(76).dst.every(v=>v===0));
  assert.equal(s.blocks.length,2);
  s.wet(-.6);
  s.wet(-.3);
  const until = s.run(18);
  assert.ok(until.dst.every(v=>v===0));
  const decoded = s.run(52).dst;
  assert.ok(decoded[0]<0 && decoded[0]>-.6);
  assert.ok(Math.abs(decoded[400]+.6)<1e-5);
  assert.ok(Math.abs(decoded.at(-1)+.3)<1e-5);
  assert.equal(s.worklet.underruns,0);
  assert.equal(s.worklet.queue.length,0);
  assert.equal(s.blocks.length,5);
  s.stop();
  assert.equal(s.run(1).active,false);
});

test("26 ms playout absorbs a 62 ms reply, counts real missing samples and never delays a second time", () => {
  const s = harness(416);
  s.run(26);
  s.wet(-.25);
  assert.equal(s.blocks[0].reserveMs,68);
  assert.ok(s.run(68).dst.every(v => v === 0));
  // End of block 2 was at 52 ms. Its response arrives at 114 ms.
  assert.ok(s.run(20).dst.every(v => v < 0));
  s.wet(-.4);
  assert.ok(s.run(32).dst.every(v => v < 0));
  assert.equal(s.worklet.underruns,0);
  s.run(9);
  s.wet(-.7);
  assert.ok(s.run(12).dst.at(-1) < -.6);
  const telemetry = s.blocks.at(-1);
  assert.equal(telemetry.maxGapMs,9);
  assert.equal(telemetry.underruns,1);
  assert.equal(telemetry.queueDrops,0);
  assert.equal(s.worklet.excess,432);
});
