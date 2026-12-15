const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = name => fs.readFileSync(path.join(__dirname,name+".js"),"utf8");
const voiceId = "male_host";

function fakeWorker() {
  let now = 100, socket, closed = false;
  const messages = [], sent = [], wet = [];
  class Socket {
    static OPEN = 1;
    constructor(url, protocol) {
      socket = this;
      this.protocol = protocol;
      this.readyState = Socket.OPEN;
    }
    send(data) { sent.push(data); }
    close() { this.readyState = 3; }
  }
  const context = {
    ArrayBuffer, DataView, Float32Array, Uint8Array, WebSocket: Socket,
    performance:{now:()=>now}, self:{close:()=>{closed=true;}},
    postMessage:m=>messages.push(m), setInterval(){}, clearInterval(){}, setTimeout(){}, clearTimeout(){}
  };
  vm.runInNewContext(source("voiceWorker"),context);
  const dispatch = data => context.onmessage({data});
  dispatch({type:"open",port:19982,voiceId,sessionId:12,checkOnly:false});
  socket.onopen();
  assert.deepEqual(JSON.parse(sent.shift()),{voiceId,checkOnly:false});
  socket.onmessage({data:JSON.stringify({engine:"LLVC",ready:true,voiceId,sampleRate:16000,blockSize:416})});
  assert.equal(messages.shift().sessionId,12);
  const port = {postMessage:m=>wet.push(m), close(){this.closed=true;}};
  dispatch({type:"link",port});
  function step(seq, underruns=0, sessionId=12) {
    const pcm = new Float32Array(416).fill(.5);
    port.onmessage({data:{buffer:pcm.buffer, sessionId, underruns, startupLateMs:1,
      maxGapMs:underruns*5, totalGapMs:underruns*5, queueDrops:0, reserveMs:68,
      clockFrame:seq*1248, maxTripMs:27, sentSeq:seq, receivedSeq:seq-1}});
    if (closed) return;
    const bytes = sent.shift();
    assert.equal(bytes.length,4+416*4);
    assert.equal(new DataView(bytes.buffer).getUint32(0,true),seq);
    new Float32Array(bytes.buffer,4).fill(-.25);
    now += 9;
    socket.onmessage({data:bytes.buffer});
    now += 17;
  }
  return {step, dispatch, messages, sent, wet, port, socket};
}

test("worker keeps socket packets unchanged and reports audio-clock counters at a low cadence", () => {
  const s = fakeWorker();
  for (let i=1;i<=40;i++) s.step(i);
  assert.equal(s.wet.length,40);
  assert.equal(s.messages.length,2);
  s.step(41,1);
  assert.equal(s.messages.length,3);
  const last = s.messages.at(-1);
  assert.equal(last.type,"metrics");
  assert.equal(last.sessionId,12);
  assert.equal(last.sentSeq,41);
  assert.equal(last.clockFrame,41*1248);
  assert.equal(last.glitches,1);
  assert.equal(last.totalGapMs,5);
  assert.equal(last.maxTripMs,27);
  assert.equal(last.peakMs,9);
  for (const event of s.messages) {
    assert.ok(!("buffer" in event));
    assert.ok(Object.values(event).every(v=>v===null||typeof v!=="object"));
  }
  const stale = s.port.onmessage;
  s.dispatch({type:"stop"});
  stale({data:{}});
  assert.equal(s.messages.length,3);
  assert.equal(s.socket.onmessage,null);
  assert.equal(s.port.closed,true);
  assert.equal(s.wet.at(-1),"stop");
});

test("a stale session's packet never reaches the socket or counters", () => {
  const s = fakeWorker();
  s.step(1,0,11);
  assert.equal(s.sent.length,0);
  assert.deepEqual(s.wet,["stop"]);
  assert.deepEqual(s.messages.map(m=>m.type),["error"]);
});

test("cut is synchronous and stale worker callbacks cannot update the next session", async () => {
  const workers = [], metrics = [], timers = new Set();
  class Worker {
    constructor() { workers.push(this); }
    postMessage(m) {
      if(m.type==="open") {
        this.sessionId=m.sessionId;
        this.onmessage({data:{type:"ready",sessionId:m.sessionId,blockSize:416}});
      }
      if(m.type==="stop") this.stopped=true;
    }
    terminate() { this.terminated=true; }
  }
  class AudioWorkletNode {
    constructor(ctx,name,options) {
      this.sessionId=options.processorOptions.sessionId;
      this.trim=options.processorOptions.trimDb;
      this.port={postMessage:m=>{if(m==="stop")this.stopped=true;}};
    }
    disconnect() { this.disconnected=true; }
  }
  const ctx={sampleRate:48000,createMediaStreamSource:()=>({connect(){},disconnect(){}})};
  const context = {
    Worker, AudioWorkletNode, MessageChannel:class {constructor(){this.port1={};this.port2={};}},
    setTimeout:fn=>{timers.add(fn);return fn;}, clearTimeout:fn=>timers.delete(fn),
    navigator:{mediaDevices:{async getUserMedia() {
      const track={readyState:"live",stop(){this.readyState="ended";}};
      return {getTracks:()=>[track], getAudioTracks:()=>[track]};
    }}}
  };
  vm.runInNewContext(source("voiceInput").replace("export async function","async function"),context);
  const open = voiceTrim => context.openConvertedInput({
    ctx, cue:{voiceId}, voiceTrim, input:"default", signal:new AbortController().signal,
    onMetrics:m=>metrics.push(m), onError:assert.fail
  });
  const a=await open({[voiceId]:4.5,unknown:6});
  assert.equal(a.converted.trim,4.5);
  const stale=workers[0].onmessage;
  const stats={data:{type:"metrics",sessionId:a.converted.sessionId,glitches:2}};
  stale(stats);
  assert.equal(metrics.length,1);
  a.close();
  assert.ok(a.converted.stopped && a.converted.disconnected && workers[0].stopped);
  assert.equal(a.converted.port.onmessage,null);
  assert.equal(await a.primed,false);
  const b=await open({another:6});
  assert.equal(b.converted.trim,0);
  assert.notEqual(a.converted.sessionId,b.converted.sessionId);
  stale(stats);
  workers[1].onmessage(stats);
  assert.equal(metrics.length,1);
  workers[1].onmessage({data:{type:"metrics",sessionId:b.converted.sessionId,glitches:0}});
  assert.deepEqual(metrics.map(m=>m.glitches),[2,0]);
  b.converted.port.onmessage({data:"primed"});
  assert.equal(await b.primed,true);
  b.close();
  for(const fn of timers) fn();
  assert.ok(workers.every(w=>w.terminated));
});

test("worker accepts LLVC, MeanVC2, and RVC engines, forwards engine in ready message, and rejects unknown engines", () => {
  for (const engine of ["LLVC", "MeanVC2", "RVC", "UnknownEngine", ""]) {
    let socket, closed = false;
    const messages = [];
    class Socket {
      static OPEN = 1;
      constructor(url, protocol) { socket = this; this.protocol = protocol; this.readyState = 1; }
      send() {}
      close() { this.readyState = 3; }
    }
    const context = {
      ArrayBuffer, DataView, Float32Array, Uint8Array, WebSocket: Socket,
      performance: { now: () => 0 }, self: { close: () => { closed = true; } },
      postMessage: m => messages.push(m), setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {}
    };
    vm.runInNewContext(source("voiceWorker"), context);
    context.onmessage({ data: { type: "open", port: 19982, voiceId, sessionId: 7, checkOnly: false } });
    socket.onopen();
    socket.onmessage({ data: JSON.stringify({ engine, ready: true, voiceId, sampleRate: 16000, blockSize: 416, profile: "CUDA", profileRevision: "1234567890abcdef" }) });
    if (["LLVC", "MeanVC2", "RVC"].includes(engine)) {
      assert.equal(closed, false);
      assert.equal(messages[0].type, "ready");
      assert.equal(messages[0].engine, engine);
      assert.equal(messages[0].profile, "CUDA");
      assert.equal(messages[0].profileRevision, "1234567890abcdef");
    } else {
      assert.equal(closed, true);
      assert.equal(messages[0].type, "error");
    }
  }
});

test("voiceInput accepts 48 kHz and 44.1 kHz contexts, forwards engine label, and applies aecNs constraint toggle", async () => {
  const constraints = [];
  class Worker {
    postMessage(m) {
      if (m.type === "open") {
        this.onmessage({ data: { type: "ready", sessionId: m.sessionId, blockSize: 416, engine: "RVC", profile: "CUDA", profileRevision: "1234567890abcdef" } });
      }
    }
    terminate() {}
  }
  class AudioWorkletNode {
    constructor() { this.port = { postMessage() {} }; }
    disconnect() {}
  }
  const context = {
    Worker, AudioWorkletNode, MessageChannel: class { constructor() { this.port1 = {}; this.port2 = {}; } },
    setTimeout: () => 1, clearTimeout: () => {},
    navigator: { mediaDevices: { async getUserMedia(opts) {
      constraints.push(opts.audio);
      const track = { readyState: "live", stop() { this.readyState = "ended"; } };
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    } } }
  };
  vm.runInNewContext(source("voiceInput").replace("export async function", "async function"), context);

  // 44.1 kHz context + aecNs=false
  const res44 = await context.openConvertedInput({
    ctx: { sampleRate: 44100, createMediaStreamSource: () => ({ connect() {}, disconnect() {} }) },
    cue: { voiceId }, input: "default", aecNs: false, signal: new AbortController().signal,
    onMetrics() {}, onError: assert.fail
  });
  assert.equal(res44.engine, "RVC · CUDA");
  assert.equal(res44.profileRevision, "1234567890abcdef");
  assert.equal(constraints[0].echoCancellation, false);
  assert.equal(constraints[0].noiseSuppression, false);
  assert.equal(constraints[0].autoGainControl, false);
  res44.close();

  // 48 kHz context + default aecNs=true
  const res48 = await context.openConvertedInput({
    ctx: { sampleRate: 48000, createMediaStreamSource: () => ({ connect() {}, disconnect() {} }) },
    cue: { voiceId }, input: "default", signal: new AbortController().signal,
    onMetrics() {}, onError: assert.fail
  });
  assert.equal(constraints[1].echoCancellation, true);
  assert.equal(constraints[1].noiseSuppression, true);
  res48.close();

  // Unsupported 32 kHz context rejected
  await assert.rejects(context.openConvertedInput({
    ctx: { sampleRate: 32000, createMediaStreamSource: () => ({ connect() {}, disconnect() {} }) },
    cue: { voiceId }, input: "default", signal: new AbortController().signal,
    onMetrics() {}, onError: assert.fail
  }), /48 kHz 或 44\.1 kHz/);
});
