const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function harness(blockSize = 832, trimDb, rate = 48000) {
  const messages = [];
  const playout = [];
  const blocks = [];
  let Processor;
  class Base {
    constructor() { this.port = { postMessage: m => (m.type==="playout" ? playout : messages).push(m) }; }
  }
  const context = {
    AudioWorkletProcessor: Base, sampleRate: rate, currentFrame: rate, ArrayBuffer, Float32Array,
    registerProcessor: (name, code) => {
      assert.equal(name, "onigiri-converter");
      Processor = code;
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "voiceWorklet.js"), "utf8"), context);
  const worklet = new Processor({ processorOptions: {blockSize,sessionId:12,trimDb} });
  const channel = { postMessage: m => blocks.push(m), close() { this.closed = true; } };
  worklet.port.onmessage({ data: {port:channel} });
  function render(frames, inputFn) {
    const src = new Float32Array(frames);
    if (typeof inputFn === "function") {
      for (let i = 0; i < frames; i++) src[i] = inputFn(context.currentFrame + i);
    } else {
      src.fill(.375);
    }
    const dst = new Float32Array(src.length);
    const active = worklet.process([[src]], [[dst]]);
    context.currentFrame += dst.length;
    return { dst, active };
  }
  const run = (ms, inputFn) => render(Math.round(ms * rate / 1000), inputFn);
  function wet(value) {
    const arr = value instanceof Float32Array ? value : new Float32Array(blockSize).fill(value);
    channel.onmessage({data: arr.buffer.slice(0)});
  }
  const stop = () => worklet.port.onmessage?.({data:"stop"});
  return { run, render, wet, messages, blocks, stop, worklet, playout, channel, context };
}

test("fixed trim scales only converted playout, including interpolation and gap decay", () => {
  const original = harness(416);
  const adjusted = [-6, -1.5, 0, 4, 4.5, 6].map(db => [db,harness(416,db)]);
  const before = [original, ...adjusted.map(([,s]) => s)];
  for (const h of before) {
    assert.ok(h.run(26).dst.every(x => x === 0));
    const settled = new Float32Array(h.blocks[0].buffer).subarray(24);
    assert.ok(settled.every(x => Math.abs(x - .375) < 1e-5));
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
    assert.ok(Math.abs(h.run(72).dst.at(-1) - (-.25)) < 1e-5);
  }
});

test("mic input never feeds speakers, even while warming up, on starvation or after stopping", () => {
  const s = harness();
  assert.ok(s.run(52).dst.every(v=>v===0));
  assert.equal(s.blocks.length, 1);
  assert.ok(new Float32Array(s.blocks[0].buffer).subarray(24).every(v => Math.abs(v - .375) < 1e-5));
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
  assert.ok(speech.dst.subarray(72).every(v=>v<0));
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
  const queued = s.worklet.queue.slice();
  assert.ok(queued.every(block => block.some(sample => sample !== 0)));
  s.stop();
  assert.ok(queued.every(block => block.every(sample => sample === 0)));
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
  assert.ok(s.run(20).dst.subarray(72).every(v => v < 0));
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

// --- Section 5 Polyphase FIR DSP & 44.1 kHz Rational Ratio Tests ---

function goertzelMag(samples, freqHz, sampleRate) {
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  const coeff = 2 * Math.cos(omega);
  let s1 = 0, s2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const s0 = samples[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  return (2 * Math.sqrt(Math.max(0, power))) / samples.length;
}

test("DSP impulse response: finite linear-phase support and exact group delay at 48 kHz and 44.1 kHz", () => {
  for (const rate of [48000, 44100]) {
    const h = harness(416, 0, rate);
    const impulseAt = rate + 300;
    h.run(60, frame => (frame === impulseAt ? 1 : 0));
    assert.ok(h.blocks.length >= 2);
    const all16k = new Float32Array(h.blocks.length * 416);
    h.blocks.forEach((b, idx) => all16k.set(new Float32Array(b.buffer), idx * 416));
    let peakIdx = 0;
    let peakVal = -Infinity;
    for (let i = 0; i < all16k.length; i++) {
      if (all16k[i] > peakVal) { peakVal = all16k[i]; peakIdx = i; }
    }
    assert.ok(peakVal > 0.25, `rate ${rate} peak ${peakVal}`);
    // Expected peak position in 16 kHz domain: (300 + groupDelaySamples) * (16000 / rate)
    const expectedIdx = (300 + (h.worklet.inTaps - 1) * 0.5) * (16000 / rate);
    assert.ok(Math.abs(peakIdx - expectedIdx) <= 2, `rate ${rate}: peakIdx=${peakIdx}, expected=${expectedIdx}`);
    // Finite support: zero outside impulse window
    assert.ok(Math.abs(all16k[0]) < 1e-6 && Math.abs(all16k[all16k.length - 1]) < 1e-6);

    // Output upsampler impulse response
    const wetImpulse = new Float32Array(416);
    wetImpulse[100] = 1;
    h.wet(wetImpulse);
    h.wet(new Float32Array(416));
    const out = h.run(95).dst;
    let outPeak = 0;
    for (let i = 0; i < out.length; i++) outPeak = Math.max(outPeak, Math.abs(out[i]));
    assert.ok(outPeak > 0.7 && outPeak < 1.1, `rate ${rate} outPeak=${outPeak}`);
  }
});

test("DSP passband flatness (<0.5 dB up to 6 kHz) and stopband alias rejection (>=45 dB above 9.5 kHz)", () => {
  for (const rate of [48000, 44100]) {
    // Passband check: 1 kHz, 3 kHz, 5.5 kHz survive 48/44.1 -> 16 -> 48/44.1 cleanly
    for (const freq of [1000, 3000, 5500]) {
      const h = harness(416, 0, rate);
      const chunks = [];
      let fed = 0;
      for (let q = 0; q < 140; q++) {
        const res = h.render(128, frame => 0.5 * Math.sin((2 * Math.PI * freq * frame) / rate));
        chunks.push(res.dst);
        while (h.blocks.length > fed) {
          h.wet(new Float32Array(h.blocks[fed++].buffer));
        }
      }
      const steady = new Float32Array(40 * 128);
      for (let i = 0; i < 40; i++) steady.set(chunks[chunks.length - 40 + i], i * 128);
      const mag = goertzelMag(steady, freq, rate);
      const dbErr = Math.abs(20 * Math.log10(mag / 0.5));
      assert.ok(dbErr < 0.5, `rate=${rate} freq=${freq}Hz passband error ${dbErr.toFixed(3)} dB`);
    }

    // Alias rejection check: 10.5 kHz and 14 kHz tones at input must be attenuated >= 45 dB in 16 kHz stream!
    for (const aliasFreq of [10500, 14000]) {
      const h = harness(416, 0, rate);
      h.run(120, frame => 0.8 * Math.sin((2 * Math.PI * aliasFreq * frame) / rate));
      assert.ok(h.blocks.length >= 4);
      const steady16k = new Float32Array(h.blocks[2].buffer);
      let rms = 0;
      for (let i = 0; i < steady16k.length; i++) rms += steady16k[i] * steady16k[i];
      rms = Math.sqrt(rms / steady16k.length);
      const inputRms = 0.8 / Math.SQRT2;
      const attenDb = -20 * Math.log10(Math.max(rms, 1e-12) / inputRms);
      assert.ok(attenDb >= 45, `rate=${rate} aliasFreq=${aliasFreq}Hz attenuation only ${attenDb.toFixed(1)} dB`);
    }
  }
});

test("DSP constant-input DC unity gain across 48 kHz and 44.1 kHz", () => {
  for (const rate of [48000, 44100]) {
    const h = harness(416, 0, rate);
    let fed = 0;
    const chunks = [];
    for (let q = 0; q < 100; q++) {
      chunks.push(h.render(128, () => 0.625).dst);
      while (h.blocks.length > fed) {
        h.wet(new Float32Array(h.blocks[fed++].buffer));
      }
    }
    // Steady-state 16 kHz block equals 0.625 within 1e-5
    const block2 = new Float32Array(h.blocks[2].buffer);
    assert.ok(block2.every(v => Math.abs(v - 0.625) < 1e-5), `rate=${rate} downsampler DC error`);
    // Steady-state upsampled output equals 0.625 within 1e-5
    const tail = chunks.at(-1);
    assert.ok(tail.every(v => Math.abs(v - 0.625) < 1e-5), `rate=${rate} upsampler DC error`);
  }
});

test("DSP 44.1 kHz rational 160/441 continuous integer phase has zero drift over 60 seconds of 128-frame quanta", () => {
  const rate = 44100;
  const h = harness(416, 0, rate);
  const totalInputFrames = rate * 60; // 2,646,000 samples = exact 960,000 samples @ 16 kHz
  const fullQuanta = Math.floor(totalInputFrames / 128);
  const remainder = totalInputFrames - fullQuanta * 128;
  let fed = 0;
  for (let q = 0; q < fullQuanta; q++) {
    h.render(128, () => 0.25);
    while (h.blocks.length > fed) {
      h.wet(new Float32Array(416).fill(0.25));
      fed++;
    }
  }
  if (remainder > 0) {
    h.render(remainder, () => 0.25);
    while (h.blocks.length > fed) {
      h.wet(new Float32Array(416).fill(0.25));
      fed++;
    }
  }
  const exactProduced16k = h.blocks.length * 416 + h.worklet.pos;
  assert.equal(exactProduced16k, 16000 * 60);
  assert.equal(h.worklet.inAcc, 0);
  assert.equal(h.worklet.underruns, 0);
  assert.equal(h.worklet.queueDrops, 0);
});

test("DSP panic-tail safety: stop() synchronously zeroes all FIR histories, buffers and emits exact zeros", () => {
  for (const rate of [48000, 44100]) {
    const h = harness(416, 0, rate);
    let fed = 0;
    for (let q = 0; q < 60; q++) {
      h.render(128, frame => 0.9 * Math.sin((2 * Math.PI * 1000 * frame) / rate));
      while (h.blocks.length > fed) {
        h.wet(new Float32Array(h.blocks[fed++].buffer));
      }
    }
    assert.ok(h.worklet.inHist.some(x => x !== 0));
    assert.ok(h.worklet.outHist.some(x => x !== 0));
    h.stop();
    assert.ok(h.worklet.inHist.every(x => x === 0));
    assert.ok(h.worklet.outHist.every(x => x === 0));
    assert.ok(h.worklet.block.every(x => x === 0));
    assert.equal(h.worklet.queue.length, 0);
    assert.equal(h.worklet.inFlight.length, 0);
    assert.equal(h.worklet.last, 0);
    const after = h.render(256, () => 0.9);
    assert.equal(after.active, false);
    assert.ok(after.dst.every(x => x === 0));
  }
});

test("unsupported sample rates (e.g., 32 kHz) are rejected safely by worklet process()", () => {
  const h = harness(416, 0, 32000);
  const res = h.render(128);
  assert.equal(res.active, false);
  assert.ok(res.dst.every(x => x === 0));
});
