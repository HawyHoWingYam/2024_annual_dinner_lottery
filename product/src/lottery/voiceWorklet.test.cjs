const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function harness(blockSize = 832, trimDb) {
  const messages = [];
  const playout = [];
  const blocks = [];
  let Processor;
  class Base {
    constructor() { this.port = { postMessage: m => (m.type==="playout" ? playout : messages).push(m) }; }
  }
  const context = {
    AudioWorkletProcessor: Base, sampleRate: 48000, currentFrame: 48000, ArrayBuffer, Float32Array,
    registerProcessor: (name, code) => {
      assert.equal(name, "onigiri-converter");
      Processor = code;
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "voiceWorklet.js"), "utf8"), context);
  const worklet = new Processor({ processorOptions: {blockSize,sessionId:12,trimDb} });
  const channel = { postMessage: m => blocks.push(m), close() { this.closed = true; } };
  worklet.port.onmessage({ data: {port:channel} });
  function render(frames) {
    const src = new Float32Array(frames).fill(.375);
    const dst = new Float32Array(src.length);
    const active = worklet.process([[src]], [[dst]]);
    context.currentFrame += dst.length;
    return { dst, active };
  }
  const run = ms => render(ms * 48);
  function wet(value) {
    channel.onmessage({data: new Float32Array(blockSize).fill(value).buffer});
  }
  const stop = () => worklet.port.onmessage?.({data:"stop"});
  return { run, render, wet, messages, blocks, stop, worklet, playout, channel };
}

test("fixed trim scales only converted playout, including interpolation and gap decay", () => {
  const original = harness(416);
  const adjusted = [-6, -1.5, 0, 4, 4.5, 6].map(db => [db,harness(416,db)]);
  const before = [original, ...adjusted.map(([,s]) => s)];
  for (const h of before) {
    assert.ok(h.run(26).dst.every(x => x === 0));
    assert.ok(new Float32Array(h.blocks[0].buffer).every(x => x === .375));
    h.wet(-.4);
  }
  const base = original.run(98).dst;
  assert.ok(base.some(x => x < -.39));
  assert.ok(base.at(-1) < 0 && base.at(-1) > -.001);
  for (const [db,h] of adjusted) {
    const out = h.run(98).dst;
    const gain = 10 ** (db / 20);
    assert.ok(out.every((x,i) => Math.abs(x-base[i]*gain) < 1e-6));
    assert.equal(h.worklet.underruns, 1);
    assert.equal(h.worklet.last, original.worklet.last);
    h.stop();
    assert.ok(h.run(12).dst.every(x => x === 0));
  }
});

test("unsupported trims leave the live gain unchanged", () => {
  for (const bad of ["4", .2, 6.5, -6.5, NaN, Infinity, null, undefined, {}, true]) {
    const h = harness(416, bad);
    h.run(26);
    h.wet(-.25);
    assert.equal(h.run(72).dst.at(-1), -.25);
  }
});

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

test("a legitimate burst after a gap keeps the partially heard block and drains in order", () => {
  const s = harness(416);
  s.run(26);
  s.wet(-.1);
  s.run(68+26+20);
  // 140 ms in, five blocks sent. Four arrive together with 20 ms
  // excess, then the sixth arrives on time at the next 26 ms boundary.
  assert.equal(s.blocks.length,5);
  for (let i=2;i<=5;i++) s.wet(-.1*i);
  assert.ok(Math.abs(s.run(16).dst.at(-1)+.2)<.001);
  assert.equal(s.blocks.length,6);
  s.wet(-.6);
  assert.equal(s.worklet.queue.length,5);
  assert.equal(s.worklet.queueDrops,0);
  const signal=s.run(114).dst;
  for (let i=0;i<5;i++) assert.ok(Math.abs(signal[(i*26+5)*48]+(i+2)*.1)<.001);
  assert.equal(s.worklet.queue.length,0);
  assert.equal(s.worklet.underruns,1);
  assert.equal(s.worklet.excess,960);
  assert.equal(s.blocks.at(-1).reserveMs,68);
  s.stop();
});

test("late first wet audio is timed separately from gaps and the reserve", () => {
  const s = harness(416);
  const at = ms => 48000 + ms * 48;
  assert.ok(s.run(105).dst.every(v=>v===0));
  assert.equal(s.playout.length,0);
  s.wet(-.3);
  s.run(2);
  const first = s.playout[0];
  assert.equal(first.reason,"started");
  assert.equal(first.firstPlayoutFrame,at(105));
  assert.equal(first.clockFrame,at(105));
  assert.equal(first.startupLateMs,11);
  assert.equal(first.totalGapMs,0);
  assert.equal(first.glitches,0);
  assert.equal(first.sentSeq,4);
  assert.equal(first.receivedSeq,1);
  assert.equal(first.sentFrame,at(104));
  assert.equal(first.receivedFrame,at(105));
  assert.equal(first.maxTripMs,79);
  assert.equal(first.slowestSeq,1);
  assert.equal(first.slowestSentFrame,at(26));
  assert.equal(first.slowestReceivedFrame,at(105));
  assert.equal(first.sampleRate,48000);
  assert.equal(first.reserveMs,68);
  assert.equal(first.sessionId,12);
  s.stop();
  assert.equal(s.playout.at(-1).clockFrame,at(107));
});

test("128-frame quanta preserve the intra-quantum start and the first usable return boundary", () => {
  const s = harness(416);
  let sent=0;
  for (let n=0;n<400;n++) {
    s.render(128);
    if (s.blocks.length>sent) {
      s.wet(-.25);
      sent++;
    }
  }
  s.stop();
  assert.deepEqual(s.playout.map(r=>r.reason),["started","final"]);
  assert.equal(s.blocks[0].sentFrame,48000+1248);
  const final=s.playout.at(-1);
  assert.equal(final.firstPlayoutFrame,48000+1248+68*48);
  assert.equal(final.clockFrame,48000+400*128);
  assert.equal(final.slowestSentFrame,48000+3*1248);
  assert.equal(final.slowestReceivedFrame,48000+30*128);
  assert.equal(final.maxTripMs,2);
  assert.equal(final.startupLateMs,0);
  assert.equal(final.gapCount,0);
});

test("gap recovery and stop both report complete counters without another input block", () => {
  const s = harness(416);
  const at = ms => 48000 + ms * 48;
  s.run(26);
  s.wet(-.3);
  s.run(101); // Starts at 94, ends at 120. Then 7 ms of starvation.
  assert.equal(s.blocks.length,4);
  s.wet(-.6);
  s.run(1);
  assert.equal(s.blocks.length,4);
  const recovered = s.playout.at(-1);
  assert.equal(recovered.reason,"gap");
  assert.equal(recovered.lastGapStartFrame,at(120));
  assert.equal(recovered.lastGapEndFrame,at(127));
  assert.equal(recovered.totalGapMs,7);
  assert.equal(recovered.maxGapMs,7);
  assert.equal(recovered.gapCount,1);
  assert.equal(recovered.maxTripMs,75);
  s.run(36); // Ends at 153, cut at 164 while the second gap is open.
  const stale = s.channel.onmessage;
  s.stop();
  s.stop();
  stale({data:"stop"});
  stale({data:new Float32Array(416).fill(-.5).buffer});
  assert.deepEqual(s.playout.map(r=>r.reason),["started","gap","final"]);
  const final = s.playout.at(-1);
  assert.equal(final.final,true);
  assert.equal(final.clockFrame,at(164));
  assert.equal(final.lastGapStartFrame,at(153));
  assert.equal(final.lastGapEndFrame,null);
  assert.equal(final.totalGapMs,18);
  assert.equal(final.maxGapMs,11);
  assert.equal(final.gapCount,2);
  assert.equal(final.glitches,2);
  assert.equal(final.startupLateMs,0);
  assert.equal(s.channel.closed,true);
  assert.equal(s.channel.onmessage,null);
  assert.equal(s.worklet.link,null);
  assert.equal(s.worklet.inFlight.length,0);
  assert.equal(s.worklet.queue.length,0);
  assert.ok(s.worklet.block.every(x=>x===0));
  for (const event of s.playout) {
    assert.ok(Object.values(event).every(v=>v===null||typeof v!=="object"));
    assert.ok(!("buffer" in event));
  }
});

test("loss and queue overflow stay distinct, including an early stop before playout", () => {
  const s = harness(416);
  s.run(105);
  for (let n=0;n<6;n++) s.wet(-.2);
  s.stop();
  assert.equal(s.playout.length,1);
  const event = s.playout[0];
  assert.equal(event.firstPlayoutFrame,null);
  assert.equal(event.startupLateMs,11);
  assert.equal(event.queueDrops,2);
  assert.equal(event.glitches,2);
  assert.equal(event.gapCount,0);
  assert.equal(event.totalGapMs,0);
  assert.equal(event.maxGapMs,0);
  const starved = harness(416);
  starved.run(100);
  assert.equal(starved.run(501).active,false);
  assert.deepEqual(starved.messages,["starved"]);
  assert.equal(starved.playout.at(-1).final,true);
  assert.equal(starved.playout.at(-1).startupLateMs,6);
});
