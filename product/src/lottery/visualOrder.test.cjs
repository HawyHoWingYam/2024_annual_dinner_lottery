"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

// Exercise the production SSE handler, decode path and postMessage boundary.
// Only browser I/O and the clocks are synthetic.
const source = file => fs.readFileSync(path.join(__dirname, file), "utf8")
  .replace(/^import .*$/m, "").replace("export function", "function");
const settle = () => new Promise(resolve => setImmediate(resolve));
const role = { mode:"auto", personality:"lively", emotion:"neutral" };
const outfit = { prop_matsuri_fan:false, arm_L:true, prop_headband_ganbatte:true };
const text = "開獎喇！邊位咁好彩呢？";
const opening = {
  ...role, text, audioUrl:"/api/avatar/audio/synthetic.wav", expression:"surprised",
  phrase:"auto_open", motionPreset:"roof_open_hype", props:{ prop_matsuri_fan:true },
  segments:[{ lang:"yue", text, startMs:0, endMs:2400 }]
};
const wave = { expression:"amused", props:{prop_trophy:true}, replaceGesture:true,
  motionPreset:"greet_wave", keyframes:[{t:0},{t:1}], durationMs:1000 };

async function projection(runs = [[120,660],[920,2060]], isVideoQuiet) {
  const posts = [], reports = [], callbacks = {}, sources = [], presences = [];
  let now = 0, seq = 0, uuid = 0, raf, release, panicEvents = 0;
  const gate = new Promise(done => { release = done; });
  const samples = new Float32Array((runs.at(-1)[1]+340)*16);
  for (const [from,to] of runs) samples.fill(.08, from*16, to*16);
  const buffer = { sampleRate:16000, length:samples.length, duration:samples.length/16000,
    numberOfChannels:1, getChannelData:()=>samples };
  const node = () => ({ connect:to=>to, disconnect(){}, gain:{ value:1, cancelScheduledValues(){}, setTargetAtTime(v){ this.value = v; } } });
  class AudioContext {
    state = "running";
    get currentTime() { return now/1000; }
    createGain = node;
    createAnalyser() { return {...node(), getFloatTimeDomainData:data=>data.fill(.1)}; }
    createDynamicsCompressor() {
      return {...node(), threshold:{}, knee:{}, ratio:{}, attack:{}, release:{}};
    }
    createBufferSource() {
      return {...node(), start() { sources.push(this); }, stop(){}};
    }
    async decodeAudioData() { return buffer; }
  }
  const listen = (name,fn) => { callbacks[name] = fn; };
  const origin = "https://rig.invalid";
  const iframe = { addEventListener(){}, contentWindow:{ postMessage:m=>posts.push(structuredClone(m)) } };
  const context = {
    require: id => id === "./frameMeter.cjs" ? { frameMeter(){} } : require(id),
    window:{ addEventListener:listen }, document:{addEventListener(){}}, navigator:{},
    sessionStorage:{removeItem(){}}, location:{origin:"https://stage.invalid", href:"https://stage.invalid/"},
    crypto:{randomUUID:()=>String(++uuid)}, URL, URLSearchParams, AbortController, AbortSignal, AudioContext,
    performance:{ now:()=>now, getEntriesByType:()=>[] },
    setInterval(){}, setTimeout:fn=>{ fn(); return 0; }, clearTimeout(){},
    requestAnimationFrame:cb=>{ raf=cb; }, cancelAnimationFrame:()=>{ raf=null; },
    async fetch(url, options) {
      if (url instanceof URL) {
        if (url.pathname.startsWith("/api/sfx/")) {
          return {ok:true, async arrayBuffer(){ return new ArrayBuffer(16); }};
        }
        assert.equal(url.href, "https://stage.invalid"+opening.audioUrl);
        await gate;
        return {ok:true, async arrayBuffer(){ return new ArrayBuffer(0); }};
      }
      if (url === "/api/stage/mc") reports.push(JSON.parse(options.body));
      else {
        assert.equal(url,"/api/stage/presence");
        presences.push(JSON.parse(options.body));
      }
      return { ok:true, json:()=>({primary:true, instanceId:"server", seq:0, leaseMs:5200, accepted:true}) };
    }
  };
  vm.runInNewContext(source("mcAudio.js")+"\n"+source("projection.js"), context);
  const stage = context.createProjection({
    iframe, phase:()=>"idle", onOwner(){}, onRig(){}, onRefresh(){}, onDismiss(){},
    isVideoQuiet,
    onPanic() { panicEvents++; }
  });
  stage.connect({addEventListener:listen});
  callbacks.connected();
  await settle();
  stage.sync({avatar:{enabled:true},director:role});
  stage.embed(origin+"/");
  const rig = (type, status) => callbacks.message({ source:iframe.contentWindow, origin, data:{
    type, status, protocol:2, role:"stage_primary", characterId:"onigiri_mc",
    externalAudio:true, stageInstance:"rig"
  }});
  const restore = () => rig("AVATAR_STAGE_READY");
  restore();
  stage.unlock();
  const send = (type, fields) => callbacks.mc({data:JSON.stringify({
    type, ...fields, stageId:stage.stageId, instanceId:"server", seq:++seq
  })});
  return {
    stage, posts, reports, sources, presences,
    panicEvents:()=>panicEvents, send, restore,
    rig,
    lose:()=>rig("AVATAR_STAGE_NOT_READY","context-lost"),
    step(ms) { now+=ms; raf?.(); },
    config: fields=>send("config",{config:{...role,...fields}}),
    play: fields=>send("play",{cueId:"call",...opening,...fields}),
    async release() { release(true); await settle(); },
    starts:()=>posts.filter(m=>m.type==="AVATAR_AUDIO_FRAME" && m.status==="started"),
    configs:()=>posts.filter(m=>m.type==="AVATAR_STAGE_CONFIG")
  };
}

test("a later emotion survives loading without losing decoded gestures or mouth marks", async () => {
  const h = await projection();
  h.play();
  await settle();
  h.config({emotion:"tense",expression:"focused"});
  await h.release();
  const [start] = h.starts();
  assert.equal(h.configs().at(-1).emotion, "tense");
  assert.ok(!("emotion" in start) && !("expression" in start));
  assert.equal(start.motionPreset,"roof_open_hype");
  assert.ok(start.keyframes.length > 3 && start.segments[0].visemes.length > 3);
  h.sources[0].onended();
  await settle();
  assert.deepEqual(h.reports.map(r=>r.event),["started","ended"]);
  assert.equal(h.sources.length,1);
});

test("changing the face while loading a redraw also suppresses its temporary sweat and question", async () => {
  const h = await projection([[80,360],[860,3000],[3380,5460],[6000,6900]]);
  h.play({ phrase:null, card:"void_redraw", motionPreset:"void_shrug", props:{prop_void_sweat:true} });
  h.config({emotion:"happy",expression:"happy"});
  await h.release();
  const [start] = h.starts();
  assert.equal(start.question,undefined);
  assert.equal(start.props.prop_void_sweat,false);
  assert.ok(start.keyframes.length > 3);
});

test("a newer manual gesture runs once while speech prepares, then only its mouth joins", async () => {
  const h = await projection();
  h.play();
  await settle();
  h.config(wave);
  h.config({emotion:"touched",expression:"cry"});
  await h.release();
  const [start] = h.starts();
  assert.equal(start.rejoin,true);
  assert.ok(!("props" in start) && !("emotion" in start) && !("keyframes" in start));
  assert.equal(h.configs().filter(m=>m.motionPreset==="greet_wave").length,1);
  assert.equal(h.configs().at(-1).emotion,"touched");
  assert.ok(start.segments[0].visemes.length > 3);
  h.step(240);
  assert.equal(h.posts.at(-1).status,"playing");
  assert.ok(h.posts.at(-1).level > 0);
  assert.deepEqual(h.reports.map(r=>r.event),["started"]);
  assert.equal(h.sources.length,1);
});

test("a lost renderer never queues a nod, wink, wave or temporary prop for the next name", async () => {
  const h = await projection();
  h.play({nameReading:true,expression:"focused",phrase:null,motionPreset:"name_read",
    props:{arm_L:true},segments:[{lang:"yue",text:"",startMs:0,endMs:2400}]});
  h.config({mode:"face",emotion:"excited",expression:"surprised"});
  await h.release();
  const [name] = h.starts();
  assert.ok(name.nameReading && !name.rejoin && name.expression==="focused");
  assert.equal(name.segments[0].text,"");
  h.lose();
  h.sources[0].onended();
  await settle();
  h.config({expression:"happy",motionPreset:"name_nod",keyframes:[{t:.43}],durationMs:430});
  h.play({cueId:"next", nameReading:true, phrase:null, props:outfit});
  await settle();
  h.step(1400);
  h.restore();
  const restored = h.configs().at(-1);
  assert.equal(restored.motionPreset,undefined);
  assert.equal(restored.expression,undefined);
  assert.deepEqual(restored.props,outfit);
  h.step(90);
  h.lose();
  h.config({...wave,personality:"formal",emotion:"playful"});
  h.step(1600);
  h.restore();
  const retry = h.configs().at(-1);
  assert.equal(retry.emotion,"playful");
  assert.equal(retry.personality,"formal");
  assert.ok(!retry.motionPreset && !retry.keyframes && !retry.durationMs && !retry.replaceGesture);
  assert.ok(!retry.expression && !retry.props?.prop_trophy && !retry.startCamera);
  h.step(90);
  assert.deepEqual(h.starts().map(m=>[m.cueId,!!m.rejoin,m.timeMs]),
    [["call",false,0],["next",true,1490],["next",true,3180]]);
  assert.deepEqual(h.reports.map(r=>r.event),["started","ended","started"]);
  assert.equal(h.sources.length,2);
});

test("a static choice survives recovery and a stop cancels pending visual and sound", async () => {
  const h = await projection();
  h.play();
  await settle();
  h.lose();
  h.config({replaceGesture:true,props:{prop_trophy:true},expression:"happy"});
  h.restore();
  assert.deepEqual(h.configs().at(-1).props,{prop_trophy:true});
  h.send("stop",{});
  await h.release();
  h.lose();
  h.restore();
  h.step(50);
  assert.equal(h.configs().at(-1).props,undefined);
  assert.deepEqual(h.reports,[]);
  assert.deepEqual(h.starts(),[]);
});

test("zero-PII name cues blank top-level text at Studio iframe boundary while forwarding canonical visemes", async () => {
  const h = await projection();
  const visemes = [{ startMs: 0, endMs: 180, viseme: "A" }, { startMs: 180, endMs: 360, viseme: "REST" }];
  h.play({
    nameReading: true,
    text: "恭喜 陳大文",
    expression: "focused",
    phrase: null,
    motionPreset: "name_read",
    props: { arm_L: true },
    segments: [{ lang: "yue", text: "陳大文", startMs: 0, endMs: 400, visemes, secret: "leak" }]
  });
  await h.release();
  const [name] = h.starts();
  assert.equal(name.nameReading, true);
  assert.equal(name.text, "");
  assert.equal(name.segments.length, 1);
  assert.equal(name.segments[0].text, "");
  assert.deepEqual(name.segments[0].visemes, visemes);
  assert.equal("secret" in name.segments[0], false);
});

test("panic stop kills active SFX via panicCut and reports muted, while routine stop preserves SFX", async () => {
  const h = await projection();
  const played = await h.stage.playSfx("roof_open");
  assert.equal(played.ok, true);
  assert.equal(h.stage.sfxState().activeCount, 1);

  // Routine non-panic stop keeps SFX playing
  h.send("stop", { panic: false });
  assert.equal(h.stage.sfxState().activeCount, 1);
  assert.equal(h.panicEvents(), 0);

  // Panic stop cuts SFX unconditionally and confirms muted
  h.send("stop", { panic: true });
  await settle();
  assert.equal(h.stage.sfxState().activeCount, 0);
  assert.equal(h.panicEvents(), 1);
  assert.equal(h.reports.at(-1).event, "muted");
});

test("operator set-sfx, and Studio delegate telemetry propagate through projection", async () => {
  const h = await projection();
  h.send("operator", { action: "set-sfx", sfxMuted: true, sfxVolume: 0.4 });
  await settle();
  assert.equal(h.stage.sfxState().muted, true);
  assert.equal(h.stage.sfxState().volume, 0.4);

  h.rig("AVATAR_STAGE_STATUS", "tracking");
  // Emit a tracking payload carrying per-detector GPU/CPU delegates
  h.stage.sync({ avatar: { enabled: true }, director: { ...role, sfxMuted: false, sfxVolume: 0.6 } });
  assert.equal(h.stage.sfxState().muted, false);
  assert.equal(h.stage.sfxState().volume, 0.6);
});

test("panic reports mute-failed if the video is audible even after Web Audio goes quiet", async () => {
  let audible = true;
  const h = await projection(undefined, () => !audible);
  h.send("stop", { panic: true });
  assert.equal(h.panicEvents(), 1);
  assert.equal(h.reports.at(-1).event, "mute-failed");
  audible = false;
  h.send("stop", { panic: true });
  assert.equal(h.reports.at(-1).event, "muted");
});

test("local panic rejects playing snapshots during the POST and after a failed POST", async () => {
  const h = await projection();
  const playing = { showSeq: 12, avatar: { enabled: true }, video: { active: true, status: "playing" } };
  let reject;
  const pending = h.stage.panic(() => new Promise((_, fail) => { reject = fail; }));
  assert.equal(h.stage.sync(playing), false);
  reject(new Error("offline"));
  await pending;
  assert.equal(h.stage.sync({ ...playing, showSeq: 14 }), false);
  h.play();
  await h.release();
  assert.equal(h.sources.length, 0);
  assert.equal((await h.stage.playSfx("roof_open")).ok, false);
  h.stage.sync({ showSeq: 15, avatar: { enabled: false } });
  h.stage.sync({ showSeq: 16, avatar: { enabled: true } });
  assert.equal(h.stage.panicked(), false);
});

test("SSE panic rejects late award or draw state until a strictly newer restore", async () => {
  const h = await projection();
  const playing = { avatar: { enabled: true }, director: { panicked: false },
    video: { active: true, status: "playing" } };
  h.stage.sync({ ...playing, showSeq: 20 });
  h.send("stop", { panic: true, showSeq: 22 });
  assert.equal(h.reports.at(-1).event, "muted"); // Video callback is optional.
  h.stage.sync({ showSeq: 19, avatar: { enabled: false } }); // Older stop cannot lower the watermark.
  for (const showSeq of [21, 22]) {
    assert.equal(h.stage.sync({ ...playing, showSeq }), false);
    assert.equal(h.stage.panicked(), true);
  }
  h.stage.sync({ ...playing, showSeq: 23, director: { panicked: true } });
  assert.equal(h.stage.panicked(), true);
  h.stage.sync({ ...playing, showSeq: 24, video: { active: true, status: "paused" } });
  assert.equal(h.stage.panicked(), false);
  assert.equal((await h.stage.playSfx("roof_open")).ok, true);
});

test("a rapid restore waits for the local panic POST even after the stop event", async () => {
  const h = await projection();
  let finish;
  const pending = h.stage.panic(() => new Promise(resolve => { finish = resolve; }));
  h.send("stop", { panic: true, showSeq: 50 });
  const restored = { showSeq: 51, avatar: { enabled: true }, director: { panicked: false } };
  assert.equal(h.stage.sync(restored), false);
  assert.equal(h.stage.panicked(), true);
  finish({ ok: true, state: { showSeq: 50, avatar: { enabled: false } } });
  await pending;
  h.stage.sync(restored);
  assert.equal(h.stage.panicked(), false);
});

test("mapping-only config leaves pending speech face and pose ordering unchanged", async () => {
  const h = await projection();
  h.play();
  await settle();
  h.config({ mappingOnly: true, autoGestureSwap: false, micLocked: true,
    startCamera: true, expression: "cry", props: outfit, replaceGesture: true });
  const sent = h.configs().at(-1);
  assert.deepEqual(sent, { type: "AVATAR_STAGE_CONFIG", seq: sent.seq, stageInstance: "rig",
    mode: "auto", autoGestureSwap: false, micLocked: true });
  await h.release();
  const [start] = h.starts();
  assert.equal(start.expression, opening.expression);
  assert.equal(start.motionPreset, opening.motionPreset);
});

test("READY restores independent facial channels, static pose and live mapping preferences", async () => {
  const h = await projection();
  const face = { expression: "sleepy", leftEye: "heart", rightEye: "closed", mouth: "inherit" };
  h.config({ expression: "happy", props: outfit, replaceGesture: true });
  h.config(face);
  const sent = h.configs().at(-1);
  for (const key of ["props", "keyframes", "replaceGesture"]) assert.ok(!(key in sent));
  h.lose();
  h.config({ mappingOnly: true, autoGestureSwap: false, micLocked: true, emotion: "tense" });
  h.restore();
  const ready = h.configs().at(-1);
  assert.deepEqual(ready.props, outfit);
  assert.equal(ready.emotion, role.emotion);
  assert.equal(ready.autoGestureSwap, false);
  assert.equal(ready.micLocked, true);
  for (const [key, value] of Object.entries(face)) assert.equal(ready[key], value);
  assert.ok(!ready.startCamera);
});

test("READY uses a fresh stage snapshot without a queued camera request", async () => {
  const h = await projection();
  h.lose();
  h.stage.sync({ avatar: { enabled: true, leftEye: "normal", mouth: "yawn" },
    director: { ...role, mode: "upper", autoGestureSwap: false, micLocked: true } });
  h.restore();
  const ready = h.configs().at(-1);
  assert.equal(ready.leftEye, "normal");
  assert.equal(ready.rightEye, "inherit");
  assert.equal(ready.mouth, "yawn");
  assert.equal(ready.autoGestureSwap, false);
  assert.equal(ready.micLocked, true);
  assert.ok(!ready.startCamera);
});
