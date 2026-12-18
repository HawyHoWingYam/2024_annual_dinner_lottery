const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createStageChannel } = require("./stageChannel");
const { createDirector } = require("./mcDirector");
const show = require("./showController");

function channelFor(t, options = {}) {
  const channel = createStageChannel({ changed() {}, emit() {}, onLost() {}, ...options });
  t.after(() => channel.close());
  return channel;
}

const lottery = path.resolve(__dirname, "../product/src/lottery");
const scripts = ["mcAudio.js", "projection.js"].map(file =>
  fs.readFileSync(path.join(lottery, file), "utf8")
    .replace(/^import .*$/m, "").replace("export function", "function")).join("\n");
const settle = () => new Promise(resolve => setImmediate(resolve));
const enabled = { avatar: { enabled: true }, director: { mode: "auto" } };
const award = { ...enabled, stageMode: "award", awardRevision: "r2",
  award: { sectionId: "s", step: "winners", page: 2 } };
const cue = { cueId: "winner", silent: true, durationMs: 5000, noRig: true,
  awardRevision: "r2", page: 2, awardSectionId: "s", awardStep: "winners" };

async function projector(t, { latency = 0, ...options } = {}) {
  const timers = new Set(), events = {}, owners = [], posts = [], reports = [], preview = [];
  let now = 0, refreshes = 0, suspended = 0, previewBus;
  const h = { phase: "idle", renew: true };
  function schedule(fn, ms, interval = false) {
    const timer = { fn, ms, interval, at: now + ms };
    timers.add(timer);
    return timer;
  }
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > end) break;
      now = next.at;
      if (next.interval) next.at += next.ms;
      else timers.delete(next);
      next.fn();
      await settle();
    }
    now = end;
  }
  const channel = channelFor(t, { now: () => now,
    emit: (_, m) => events.mc({ data: JSON.stringify(m) }) });
  const listen = (key, fn) => { events[key] = fn; };
  const iframe = { addEventListener() {}, contentWindow: { postMessage: m => posts.push(m) } };
  const node = () => ({ connect: dest => dest, disconnect() {},
    gain: { value: 1, cancelScheduledValues() {}, setTargetAtTime() {} } });
  class AudioContext {
    state = "running";
    currentTime = 0;
    createGain = node;
    createAnalyser() { return { ...node(), getFloatTimeDomainData: data => data.fill(0) }; }
    createDynamicsCompressor() {
      return { ...node(), threshold: {}, knee: {}, ratio: {}, attack: {}, release: {} };
    }
    createBufferSource() { return { ...node(), start() {}, stop() {} }; }
    async decodeAudioData() { return { length: 100, duration: 1 }; }
    async suspend() { suspended++; this.state = "suspended"; }
    async resume() { this.state = "running"; this.onstatechange?.(); }
  }
  const context = {
    require: id => id === "./frameMeter.cjs" ? { frameMeter() {} } : require(path.join(lottery, id)),
    window: { addEventListener: listen }, document: { addEventListener() {} }, navigator: { sendBeacon() {} },
    sessionStorage: {}, location: { origin: "https://stage.invalid", href: "https://stage.invalid/" },
    crypto: { randomUUID: () => "A" }, URL, URLSearchParams, AbortSignal, AbortController, AudioContext, Blob,
    BroadcastChannel: class { constructor() { previewBus = this; } postMessage(m) { preview.push(m); } },
    performance: { now: () => now, getEntriesByType: () => [] },
    setTimeout: schedule, clearTimeout: id => timers.delete(id),
    setInterval: (fn, ms) => schedule(fn, ms, true), requestAnimationFrame() {}, cancelAnimationFrame() {},
    async fetch(url, opts) {
      if (url instanceof URL) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
      const input = JSON.parse(opts.body);
      if (url === "/api/stage/mc") {
        reports.push(input);
        return { ok: true, json: () => ({ accepted: true }) };
      }
      if (!h.renew && !input.release) throw new Error("offline");
      const reply = channel.presence(input);
      if (latency && !input.release) await new Promise(resolve => schedule(resolve, latency));
      return { ok: true, json: () => reply };
    }
  };
  vm.runInNewContext(scripts, context);
  const stage = context.createProjection({
    iframe, phase: () => h.phase, onOwner(value) { owners.push([now, value]); },
    onRig() {}, onDismiss() {}, onRefresh() { refreshes++; }, ...options
  });
  stage.connect({ addEventListener: listen });
  events.connected();
  await settle();
  stage.sync(enabled);
  function rig(type, status) {
    events.message({ origin: "https://rig.invalid", source: iframe.contentWindow, data: {
      type, status, stageInstance: "rig", protocol: 2, role: "stage_primary", characterId: "onigiri_mc", externalAudio: true
    } });
  }
  return Object.assign(h, { stage, channel, advance, owners, posts, reports, events, rig, preview, previewBus,
    jump: ms => { now += ms; }, refreshes: () => refreshes, suspended: () => suspended });
}

test("channel expires exactly at the boundary and assigns a fresh lease after each loss", t => {
  let now = 5;
  const c = channelFor(t, { now: () => now, leaseMs: NaN });
  const first = c.presence({ stageId: "A" });
  assert.equal(first.leaseMs, 5200);
  assert.equal(first.leaseExpiresAt, 5205);
  assert.equal(c.presence({ stageId: "A" }).leaseId, first.leaseId);
  now = 5204;
  assert.equal(c.owns("A"), true);
  now++;
  const second = c.presence({ stageId: "B" });
  assert.equal(second.leaseId, first.leaseId + 1);
  c.presence({ stageId: "B", release: true });
  assert.equal(c.presence({ stageId: "B" }).leaseId, second.leaseId + 1);
});

test("1150ms reply latency does not extend output past send + 4850ms", async t => {
  const h = await projector(t, { latency: 1150 });
  h.renew = false;
  await h.advance(1150);
  h.stage.unlock();
  await h.advance(3699);
  assert.equal(h.stage.owns(), true);
  await h.advance(1);
  assert.deepEqual(h.owners, [[1150, true], [4850, false]]);
  assert.equal(h.suspended(), 1);
  await h.advance(350);
  assert.equal(h.channel.presence({ stageId: "B" }).primary, true);
  assert.equal(h.stage.owns(), false);
});

test("owns cuts synchronously even before delayed timers run", async t => {
  const h = await projector(t);
  h.jump(4850);
  assert.equal(h.stage.owns(), false);
  assert.deepEqual(h.owners, [[0, true], [4850, false]]);
});

test("expired replies release ownership and revoked replies cannot promote", async t => {
  for (const revoked of [false, true]) {
    const h = await projector(t, { latency: revoked ? 500 : 4850 });
    h.renew = false;
    if (revoked) h.channel.presence({ stageId: "A", release: true });
    await h.advance(4850);
    assert.deepEqual(h.owners, []);
    assert.equal(h.channel.owns("A"), false);
  }
});

test("hung panic aborts, refreshes and permits retry but requires confirmed panic and newer restore", async t => {
  const h = await projector(t, { panicTimeoutMs: 100 });
  const before = h.refreshes();
  let signal, rejectLate;
  const pending = h.stage.panic(s => {
    signal = s;
    return new Promise((_, reject) => { rejectLate = reject; });
  });
  await h.advance(99);
  assert.equal(signal.aborted, false);
  await h.advance(1);
  await pending;
  rejectLate(new Error("late"));
  assert.equal(signal.aborted, true);
  assert.equal(h.refreshes(), before + 1);
  assert.equal(h.stage.sync({ ...enabled, showSeq: 99 }), false);
  assert.equal(h.stage.panicked(), true);
  let retried = false;
  await h.stage.panic(async () => { retried = true; });
  assert.equal(retried, true);
  h.stage.sync({ avatar: { enabled: false }, showSeq: 100 });
  assert.equal(h.stage.sync({ ...enabled, showSeq: 100 }), false);
  h.stage.sync({ ...enabled, showSeq: 101 });
  assert.equal(h.stage.panicked(), false);
});

test("award play waits for the correct page, then one render microtask", async t => {
  const h = await projector(t);
  const before = h.refreshes();
  h.channel.send("play", cue);
  assert.equal(h.refreshes(), before + 1);
  await h.advance(250);
  h.stage.sync({ ...award, awardRevision: "old" });
  assert.equal(h.refreshes(), before + 2);
  for (const fields of [{ page: 1 }, { sectionId: "other" }, { step: "cover" }]) {
    h.stage.sync({ ...award, award: { ...award.award, ...fields } });
    await settle();
  }
  h.stage.sync(award);
  assert.equal(h.reports.length, 0);
  await settle();
  assert.deepEqual(h.reports.map(r => r.event), ["started"]);
});

test("reveal dismissal releases parked audio and stop invalidates a queued microtask", async t => {
  const h = await projector(t);
  h.phase = "fading";
  h.stage.sync(award);
  h.channel.send("play", cue);
  await h.advance(250);
  assert.equal(h.reports.length, 0);
  h.phase = "idle";
  await h.advance(250);
  assert.equal(h.reports[0].event, "started");
  const other = await projector(t);
  other.channel.send("play", cue);
  other.stage.sync(award);
  other.channel.send("stop");
  await settle();
  assert.deepEqual(other.reports, []);
});

test("stop, panic, revoke and speech-blocking views discard parked awards", async t => {
  for (const cancel of [h => h.channel.send("stop"), h => h.stage.panic(),
    h => h.channel.presence({ stageId: "A", release: true }),
    h => h.stage.sync({ ...award, video: { active: true } }),
    h => h.stage.sync({ ...award, avatar: { slotOverride: "hidden" } }),
    h => h.stage.sync({ ...award, director: { mode: "human" } })]) {
    const h = await projector(t);
    h.channel.send("play", cue);
    await cancel(h);
    h.stage.sync(award);
    await h.advance(2600);
    assert.deepEqual(h.reports, []);
  }
});

test("award timeout reports one failure without starting", async t => {
  const h = await projector(t, { awardSyncTimeoutMs: 375 });
  h.channel.send("play", cue);
  await h.advance(374);
  assert.deepEqual(h.reports, []);
  await h.advance(1);
  h.stage.sync(award);
  await h.advance(250);
  assert.deepEqual(h.reports.map(r => r.event), ["failed"]);
  assert.equal(h.reports[0].detail, "舞台頒獎頁面尚未同步，請核對後重試");
});

test("reacquisition clears the audio hide latch only outside panic", async t => {
  const { stage, channel, events } = await projector(t);
  stage.unlock();
  for (const panic of [false, true]) {
    if (panic) stage.sync({ avatar: { enabled: false }, showSeq: 4 });
    channel.presence({ stageId: "A", release: true });
    assert.equal(stage.owns(), false);
    events.connected();
    await settle();
    assert.equal(stage.owns(), true);
    assert.equal((await stage.playSfx("ding")).ok, !panic);
  }
  stage.sync({ ...enabled, showSeq: 5 });
  assert.equal((await stage.playSfx("ding")).ok, true);
});

test("only the active preview token can close the camera monitor", async t => {
  const h = await projector(t);
  h.stage.embed("https://rig.invalid/");
  h.rig("AVATAR_STAGE_READY");
  h.rig("AVATAR_STAGE_STATUS", "camera-started");
  const activeToken = "active-token";
  const heartbeat = (enabled, fields) => h.previewBus.onmessage({
    data: { type: "preview-heartbeat", enabled, ...fields }
  });
  const commands = () => h.posts.filter(m => m.type === "AVATAR_STAGE_PREVIEW");
  heartbeat(true, { token: activeToken });
  assert.equal(commands().at(-1).enabled, true);
  for (const fields of [{}, { token: undefined }, { token: "" }, { token: "wrong-token" }]) {
    heartbeat(false, fields);
    assert.equal(commands().length, 1);
    assert.equal(h.preview.length, 0);
  }
  heartbeat(false, { token: activeToken });
  assert.deepEqual(commands().map(m => m.enabled), [true, false]);
  assert.equal(h.preview.length, 1);
  assert.equal(h.preview[0].type, "preview-stopped");
  assert.equal(h.preview[0].token, activeToken);
  assert.equal(h.preview[0].reason, "closed");
});

test("stop-camera reaches a stalled renderer and clears presence", async t => {
  const h = await projector(t);
  h.stage.embed("https://rig.invalid/");
  h.rig("AVATAR_STAGE_READY");
  h.rig("AVATAR_STAGE_STATUS", "camera-started");
  await h.advance(4000);
  h.previewBus.onmessage({ data: { type: "preview-heartbeat", enabled: true, token: "test-token" } });
  await h.advance(800);
  assert.equal(h.channel.view().rigReady, false);
  assert.equal(h.channel.view().cameraActive, true);
  assert.equal(h.preview.at(-1).type, "preview-stopped");
  h.channel.send("operator", { action: "stop-camera" });
  assert.ok(h.posts.some(m => m.type === "AVATAR_STAGE_CONFIG" && m.stopCamera === true));
  await h.advance(36);
  assert.equal(h.channel.view().cameraActive, false);
});

const draw = { roundId: "r", round: { attempt: 1 }, prize: { prizeId: "p", itemName: "Gift" }, winners: [{ name: "Ann" }] };
function directorFor(t) {
  const sent = [], pack = {};
  const channel = channelFor(t, { emit: (_, m) => sent.push(m) });
  let state = show.createDefaultShowState();
  const sections = [{ sectionId: "s", title: "Service", perPage: 6, winners: draw.winners }];
  const cacheDir = path.resolve("virtual-audio");
  const director = createDirector({
    channel, changed() {}, getShow: () => state, setShow: next => { state = next; }, getAwards: () => sections,
    service: {
      cacheDir, getPackStatus: () => pack,
      resolveCachedClip: () => ({ verified: true, durationMs: 5000, filePath: path.join(cacheDir, "test.wav"),
        sha256: "test", segments: [] })
    }
  });
  t.after(() => director.close());
  channel.presence({ stageId: "A" });
  return {
    director, sent, pack, cmd: (action, data) => director.control({ action, ...data }),
    page(skipCover) {
      state = show.presentAwardSection(state, sections, { sectionId: "s", skipCover }).showState;
      director.page();
    }
  };
}

test("director identifies both award cover and name with the rendered page identity", t => {
  const h = directorFor(t);
  for (const skipCover of [false, true]) {
    h.page(skipCover);
    const { progress, active } = h.director.view();
    assert.equal(active.kind, skipCover ? "name" : "cover");
    const play = h.sent.filter(m => m.type === "play").at(-1);
    assert.equal(play.awardRevision, progress.revision);
    assert.equal(play.page, progress.page);
    assert.equal(play.awardSectionId, progress.sectionId);
    assert.equal(play.awardStep, progress.step);
  }
});

test("insert and lottery opening omit award metadata", async t => {
  const h = directorFor(t);
  await h.director.speak({ kind: "insert", clipKey: "test", text: "Hello" });
  h.director.round("saved", draw);
  h.director.round("started", draw);
  const plays = h.sent.filter(m => m.type === "play");
  assert.equal(plays.length, 2);
  for (const m of plays) {
    assert.equal(Object.hasOwn(m, "awardRevision"), false);
    assert.equal(Object.hasOwn(m, "page"), false);
  }
});

test("audio mode rechecks Edge coverage on selection, deferred application and pack refresh", t => {
  const { director, pack, cmd } = directorFor(t);
  assert.equal(cmd("set-mode", { mode: "audio" }).ok, true);
  const voices = (...ids) => {
    pack.edgeVersion = "1";
    pack.edgeRoles = ids.map(voiceId => ({ voiceId }));
  };
  const male = { voiceId: "male_host" };
  assert.equal(cmd("set-voice", male).ok, true);
  voices("female_warm", "female_lively");
  assert.equal(director.reconcilePackRoles(), true);
  assert.equal(director.role().voiceId, "female_lively");
  for (const action of ["set-voice", "set-role"]) assert.equal(cmd(action, male).ok, false);
  for (const reconcile of [false, true]) {
    voices("male_host", "female_lively");
    director.round("saved", draw);
    assert.equal(cmd("set-role", male).ok, true);
    assert.equal(director.view().pendingRole.voiceId, "male_host");
    voices("female_lively");
    if (reconcile) {
      assert.equal(director.reconcilePackRoles(), true);
      assert.equal(director.view().pendingRole, null);
    }
    director.round("completed", draw);
    assert.equal(director.view().pendingRole, null);
    assert.equal(director.role().voiceId, "female_lively");
  }
  voices("female_warm");
  director.reconcilePackRoles();
  assert.equal(director.role().voiceId, "female_warm");
});

test("voice selectors reject arrays even without pack restrictions", t => {
  const { cmd } = directorFor(t);
  for (const action of ["set-voice", "set-role", "set-preset"]) {
    assert.equal(cmd(action, { voiceId: ["female_lively"] }).ok, false);
  }
});

test("set-sfx validates both values before changing state or emitting commands", t => {
  const { cmd, sent, director } = directorFor(t);
  const before = director.view();
  for (const sfxVolume of [null, "", " ", true, false, [], [0.5], {}, NaN, Infinity, -0.1, 1.1, "invalid"]) {
    assert.equal(cmd("set-sfx", { sfxMuted: true, sfxVolume }).ok, false);
    assert.equal(director.view().sfxMuted, before.sfxMuted);
    assert.equal(director.view().sfxVolume, before.sfxVolume);
  }
  assert.equal(cmd("set-sfx", { sfxMuted: 1, sfxVolume: 0 }).ok, false);
  assert.equal(sent.some(m => m.type === "operator"), false);
  assert.equal(cmd("set-sfx", { sfxMuted: true, sfxVolume: "0.75" }).ok, true);
  assert.equal(sent.at(-1).sfxVolume, 0.75);
  assert.equal(sent.at(-1).sfxMuted, true);
});
