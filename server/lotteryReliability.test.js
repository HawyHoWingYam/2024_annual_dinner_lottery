const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createApp } = require("./server");
const help = require("./help");
const csvData = require("./csvData");
const recovery = require("./scripts/recover-lottery");
const { LotteryStore } = require("./lotteryStore");
const { createRoundClient } = require("../product/src/lottery/roundClient.cjs");

const lottery = require("./lotteryState");
const net = require("node:net");

test("recovery validates hashes before accessing cache paths", async () => {
  const hash = "af09".repeat(16);
  assert.equal(recovery.parseCliArgs(["--restore", hash]).expectedHash, hash);
  for (const value of ["", hash.slice(1), hash + "a", hash.toUpperCase(), "z".repeat(64), "--status", " " + hash]) {
    const invalid = { code: "INVALID_HASH" };
    assert.throws(() => recovery.parseCliArgs(["--restore", value]), invalid);
    assert.throws(() => recovery.parseCliArgs(["--restore=" + value]), invalid);
    assert.throws(() => recovery.restore(null, null, value), invalid);
    await assert.rejects(recovery.restoreLocked(null, null, value), invalid);
  }
});

function damagedFixture(t) {
  const f = fixture(t);
  const data = csvData.loadDataFiles(f.dataDir);
  new LotteryStore(f.cacheDir, data).commit({}, data, { audit: true });
  const original = fs.readFileSync(f.stateFile);
  fs.writeFileSync(f.stateFile, "damaged");
  return { ...f, original, hash: lottery.digest(original) };
}

test("recovery respects a live show lock and releases its own lock", async t => {
  const f = damagedFixture(t);
  const args = [f.cacheDir, f.dataDir, f.hash];
  const lock = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => lock.once("error", reject).listen(recovery.cacheLockPath(f.cacheDir), resolve));
  try {
    const status = recovery.inspect(f.cacheDir, f.dataDir);
    assert.equal(status.cacheLocked, true);
    assert.equal(status.canRestore, false);
    assert.throws(() => recovery.restore(...args), { code: "CACHE_LOCKED" });
    await assert.rejects(recovery.restoreLocked(...args), { code: "CACHE_LOCKED" });
    assert.equal(fs.readFileSync(f.stateFile, "utf8"), "damaged");
  } finally {
    await new Promise(resolve => lock.close(resolve));
  }
  assert.equal((await recovery.restoreLocked(...args)).primary, "valid");
  assert.deepEqual(fs.readFileSync(f.stateFile), f.original);
  await assert.rejects(recovery.restoreLocked(...args));
  assert.equal(recovery.isCacheLockedSync(f.cacheDir), false);
});

test("recovery rechecks the audit before saving damaged bytes", t => {
  const f = damagedFixture(t);
  const audit = path.join(f.cacheDir, help.AUDIT_CSV_FILENAME);
  const read = help.readOptional;
  let reads = 0;
  const readMock = t.mock.method(help, "readOptional", file => {
    if (file === audit && ++reads === 2) fs.writeFileSync(file, "changed");
    return read(file);
  });
  try {
    assert.throws(() => recovery.restore(f.cacheDir, f.dataDir, f.hash), /Audit changed/);
    assert.equal(fs.readFileSync(f.stateFile, "utf8"), "damaged");
    assert.equal(fs.readdirSync(f.cacheDir).some(name => name.startsWith("state.damaged-")), false);
  } finally {
    readMock.mock.restore();
  }
});

for (const phase of ["after inspection", "during damaged copy", "changed corrupt bytes"]) {
  test("recovery preserves a replacement primary " + phase, t => {
    const f = damagedFixture(t);
    const replacement = phase === "changed corrupt bytes" ? "other damage" :
      lottery.encode({ ...lottery.decode(f.original), datasetDigest: "b".repeat(64) });
    const read = help.readOptional;
    let reads = 0;
    const readMock = t.mock.method(help, "readOptional", file => {
      if (file === f.stateFile && ++reads === (phase === "during damaged copy" ? 4 : 3)) {
        fs.writeFileSync(file, replacement);
      }
      return read(file);
    });
    try {
      assert.throws(() => recovery.restore(f.cacheDir, f.dataDir, f.hash), { code: "PRIMARY_CHANGED" });
      assert.equal(fs.readFileSync(f.stateFile, "utf8"), replacement);
    } finally {
      readMock.mock.restore();
    }
  });
}

function mirrorFixture(t) {
  const f = fixture(t);
  const data = csvData.loadDataFiles(f.dataDir);
  const { drawForPrize } = require("../product/src/lottery/lotteryEngine.cjs");
  const draw = drawForPrize({ ...data, prizeId: "P02", random: () => 0 });
  assert.equal(draw.records.length, 10);
  new LotteryStore(f.cacheDir, data).commit({ records: draw.records, legacyRecords: draw.records.length }, data);
  const state = lottery.decode(fs.readFileSync(f.stateFile));
  assert.equal(state.version, 2);
  const mirrorDir = path.join(f.cacheDir, "..", "usb");
  fs.mkdirSync(mirrorDir);
  const dest = path.join(mirrorDir, help.STATE_FILENAME);
  function open(cache = f.cacheDir) {
    return new LotteryStore(cache, data, { dataDir: f.dataDir, mirrorDir });
  }
  return { ...f, state, data, dest, mirrorDir, open };
}

test("startup preserves newer USB and warns once on unsynced shutdown", async t => {
  const f = mirrorFixture(t);
  const bytes = lottery.encode({ ...f.state, version: 5 });
  fs.writeFileSync(f.dest, bytes);
  const warn = t.mock.method(console, "warn", () => {});
  try {
    const store = f.open();
    const result = await store.flushMirror();
    assert.equal(result.flushed, false);
    assert.equal(result.status.status, "error");
    assert.match(result.status.error, /divergent.*newer/i);
    assert.ok(result.status.lagCommits > 0);
    assert.equal((await store.closeMirror()).flushed, false);
    assert.equal((await store.closeMirror()).flushed, false);
    assert.equal(warn.mock.callCount(), 1);
    const warning = JSON.stringify(warn.mock.calls[0].arguments);
    assert.match(warning, /unsynced USB mirror/);
    assert.doesNotMatch(warning, /PERSON-|T-\d|示例|Small/);
    assert.equal(fs.readFileSync(f.dest, "utf8"), bytes);
  } finally {
    warn.mock.restore();
  }
});

test("empty failover cache reports USB winners immediately and protects them on commit", async t => {
  const f = mirrorFixture(t);
  const bytes = lottery.encode(f.state);
  fs.writeFileSync(f.dest, bytes);
  const cache = path.join(f.cacheDir, "..", "fresh");
  fs.mkdirSync(cache);
  const store = f.open(cache);
  await store.flushMirror();
  const status = store.getMirrorStatus();
  assert.equal(status.status, "error");
  assert.equal(status.consecutiveFailures, 1);
  assert.ok(status.lastAttemptAt);
  assert.equal((await store.flushMirror()).flushed, false);
  store.commit({}, f.data);
  assert.match((await store.flushMirror()).status.lastError, /more winner records/);
  assert.equal((await store.closeMirror()).flushed, false);
  assert.equal(fs.readFileSync(f.dest, "utf8"), bytes);
});

test("USB swap rejects newer, different dataset and split winner history until reconciled", async t => {
  const f = mirrorFixture(t);
  const store = f.open();
  assert.equal((await store.flushMirror()).flushed, true);
  const records = structuredClone(f.state.records);
  records[0].recordId = "other-record";
  const split = { ...f.state, records, rounds: [], legacyRecords: records.length };
  const extra = { ...records[0], recordId: "extra", participantId: "PERSON-99", ticketNo: "T-99", slotIndex: 10 };
  const more = { ...f.state, records: [...f.state.records, extra], legacyRecords: 11 };
  for (const [state, reason] of [
    [{ ...f.state, version: 10 }, /newer/],
    [more, /more winner records/],
    [{ ...f.state, datasetDigest: "a".repeat(64) }, /different dataset/],
    [split, /missing from local/]
  ]) {
    const bytes = lottery.encode(state);
    fs.writeFileSync(f.dest, bytes);
    store.commit({}, f.data);
    const { status } = await store.flushMirror();
    assert.equal(status.status, "error");
    assert.match(status.error, reason);
    assert.equal(fs.readFileSync(f.dest, "utf8"), bytes);
    assert.deepEqual(fs.readdirSync(f.mirrorDir), [help.STATE_FILENAME]);
  }
  fs.writeFileSync(f.dest, "corrupt");
  assert.equal((await store.flushMirror()).flushed, true);
  assert.deepEqual(fs.readFileSync(f.dest), fs.readFileSync(f.stateFile));
  await store.closeMirror();
});

test("older USB subset catches up and an in-session reset syncs without shutdown warning", async t => {
  const f = mirrorFixture(t);
  const warn = t.mock.method(console, "warn", () => {});
  try {
    const older = { ...f.state, version: 1, records: f.state.records.slice(0, 1), rounds: [], legacyRecords: 1 };
    fs.writeFileSync(f.dest, lottery.encode(older));
    const store = f.open();
    assert.equal((await store.flushMirror()).status.status, "synced");
    assert.deepEqual(fs.readFileSync(f.dest), fs.readFileSync(f.stateFile));
    store.commit({ records: [], rounds: [], legacyRecords: 0 }, f.data);
    const result = await store.closeMirror();
    assert.equal(result.flushed, true);
    assert.equal(result.status.status, "synced");
    assert.equal(result.status.lagCommits, 0);
    assert.deepEqual(lottery.decode(fs.readFileSync(f.dest)).records, []);
    assert.equal(warn.mock.callCount(), 0);
  } finally {
    warn.mock.restore();
  }
});


const participants = [
  "ticket_no,participant_id,name,department,group,role,eligible",
  ...Array.from({ length: 18 }, (_, i) =>
    ["T-" + i, "PERSON-" + i, i ? "示例" + i : "John Small", i ? "PT" : "", "DEMO", "FT", "Y"].join(","))
].join("\n");
const prizes = [
  "prize_id,label,item_name,sub_items,tier,count,draw_count",
  "P01,首輪,Medium Roast,,Grand,1,1",
  "P02,特等獎,Grand Hyatt,Small World,Small,10,10"
].join("\n");
const quotas = "pool,group,role,winner_quota,allowed_tiers\nTEAM,DEMO,FT,11,Grand|Small";
const awards = "section_id,section_title,name,department,note,winner_id,pronunciation\n" +
  "A1,Large Bag,Mary Guest,FT,票號 777,PRIVATE-ID,PRIVATE-NAME";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lottery-commit-"));
  const dataDir = path.join(root, "data");
  const cacheDir = path.join(root, "cache");
  const staticDir = path.join(root, "static");
  for (const dir of [dataDir, cacheDir, staticDir]) fs.mkdirSync(dir);
  fs.mkdirSync(path.join(dataDir, "videos"));
  fs.writeFileSync(path.join(dataDir, "videos", "test.mp4"), "stub");
  for (const [kind, content] of Object.entries({ participants, prizes, pool_quotas: quotas, awards })) {
    fs.writeFileSync(path.join(dataDir, kind + ".csv"), content);
  }
  let app;
  let server;
  let samples = 0;
  async function close() {
    if (!server) return;
    await app.closeWatcher();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    server = null;
  }
  t.after(async () => {
    t.mock.reset();
    await close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function start({ ttsService } = {}) {
    await close();
    const offline = () => ({ online: false, checkedAt: Date.now(), studioUrl: "http://127.0.0.1:5173" });
    app = createApp({
      dataDir, cacheDir, staticDir, ttsService,
      random: () => { samples++; return 0; },
      avatarBridge: {
        studioUrl: offline().studioUrl, getCachedStatus: offline, checkStatus: async () => offline(),
        setState: async () => ({ ok: false }), perform: async () => ({ ok: false }),
        interrupt: async () => ({ ok: true })
      }
    });
    server = await new Promise(resolve => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
  }
  async function request(endpoint, body, code = 200) {
    const url = "http://127.0.0.1:" + server.address().port + "/api" + endpoint;
    const response = await fetch(url, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    const result = await response.json();
    assert.ok([code].flat().includes(response.status), endpoint + " " + response.status + " " + (result.error || ""));
    return result;
  }
  const stage = () => request("/state");
  const admin = () => request("/state?view=admin");
  async function preview(kind, csvText) {
    const response = await request("/admin/csv/validate", { kind, csvText });
    assert.equal(response.ok, true);
    assert.match(response.csvRevision, /^[a-f0-9]{64}$/);
    return { kind, csvText, csvRevision: response.csvRevision };
  }
  async function edit() {
    const current = await admin();
    return {
      expectedVersion: current.version,
      expectedServerEpoch: current.serverEpoch,
      expectedNextRoundId: current.nextRoundId
    };
  }
  async function drawRequest(requestId = "first") {
    const view = await stage();
    return {
      expectedVersion: view.version, expectedShowSeq: view.showSeq,
      prizeId: view.selectedPrizeId, roundId: view.nextRoundId, requestId
    };
  }
  const primary = async () => assert.equal((await request("/stage/presence", { stageId: "main" })).primary, true);
  const ack = (round, status, code = 200, stageId = "main") =>
    request("/rounds/" + round.roundId + "/ack", { stageId, status, attempt: round.attempt }, code);
  async function complete(round) {
    await primary();
    for (const status of ["started", "revealed", "completed"]) {
      const result = await ack(round, status);
      assert.equal(result.replayed, false);
      assert.equal((await ack(round, status)).replayed, true);
    }
  }
  const fetchImpl = (url, options) => fetch("http://127.0.0.1:" + server.address().port + url, options);
  return { dataDir, cacheDir, start, close, stage, admin, request, drawRequest, primary, complete, ack, fetchImpl, edit, preview,
    stateFile: path.join(cacheDir, help.STATE_FILENAME), samples: () => samples };
}

test("lost HTTP response, concurrent draws, presenter ACK ordering, restart and explicit redisplay", async t => {
  const f = fixture(t);
  await f.start();
  const body = await f.drawRequest();
  const [a, b] = await Promise.all([f.request("/draw", body), f.request("/draw", body)]);
  assert.notEqual(a.replayed, b.replayed);
  assert.deepEqual(a.winners, b.winners);
  assert.equal(a.winners.length, 10);
  assert.equal(a.prize.itemName, "Grand Hyatt");
  assert.equal(a.winners[0].name, "John Small");
  assert.equal(a.winners[0].subItem, "Small World");
  assert.equal((await f.admin()).currentRoundPrizeId, body.prizeId);
  assert.ok(!Object.hasOwn(await f.stage(), "currentRoundPrizeId"));
  assert.ok(!Object.hasOwn(a.round, "currentRoundPrizeId"));
  assert.ok(a.winners.every(w => !w.department));
  assert.doesNotMatch(JSON.stringify(a), /特等獎|PERSON-|ticketNo|participantId|requestHash|presenterHash|"tier"|"pool"/);
  assert.equal(f.samples(), 10);
  assert.equal((await f.request("/draw", { ...body, prizeId: "P01" }, 409)).code, "REQUEST_CONFLICT");
  assert.equal((await f.request("/draw", await f.drawRequest("second"), 409)).code, "ROUND_ACTIVE");
  await f.request("/admin/reset", {}, 409);
  await f.primary();
  await f.ack(a.round, "started", 403, "preview");
  await f.ack(a.round, "completed", 409);
  await f.ack(a.round, "started");
  await f.ack(a.round, "revealed");
  await f.start();
  const restart = await f.request("/draw", body);
  assert.equal(restart.replayed, true);
  assert.equal(restart.round.status, "interrupted");
  assert.equal((await f.admin()).currentRoundPrizeId, body.prizeId);
  assert.equal(f.samples(), 10);
  const details = await f.request("/rounds/" + body.roundId);
  assert.deepEqual(details.winners, a.winners);
  const redisplay = "/admin/rounds/" + body.roundId + "/redisplay";
  const confirmed = await f.request(redisplay, { expectedVersion: restart.version, attempt: 1 });
  assert.equal(confirmed.round.attempt, 2);
  await f.primary();
  await f.ack(a.round, "completed", 409);
  await f.complete(confirmed.round);
  await f.start();
  assert.equal((await f.stage()).round.status, "completed");
  assert.equal((await f.admin()).currentRoundPrizeId, null);
  assert.equal((await f.request("/draw", body)).replayed, true);
  assert.equal(f.samples(), 10);
});

test("interrupted draw remains the owner of the voice across a restart and manual redisplay", async t => {
  const f = fixture(t);
  await f.start();
  const draw = await f.request("/draw", await f.drawRequest());
  await f.start();
  const before = await f.admin();
  assert.equal(before.round.status, "interrupted");
  assert.equal(before.director.segment, "draw");
  const change = await f.request("/admin/avatar/control", { action: "set-role", voiceId: "male_host" });
  assert.equal(change.state.avatar.voiceId, before.avatar.voiceId);
  assert.equal(change.state.director.pendingRole.voiceId, "male_host");
  const repeat = await f.request("/admin/rounds/" + draw.roundId + "/redisplay", {
    expectedVersion: before.version, attempt: before.round.attempt
  });
  await f.primary();
  for (const status of ["started", "revealed"]) {
    await f.ack(repeat.round, status);
    const current = await f.admin();
    assert.equal(current.avatar.voiceId, before.avatar.voiceId);
    assert.equal(current.director.active, null);
    assert.equal(current.director.failed, null);
  }
  await f.ack(repeat.round, "completed");
  const done = await f.admin();
  assert.equal(done.avatar.voiceId, "male_host");
  assert.equal(done.director.pendingRole, null);
  assert.equal(done.director.segment, null);
  assert.deepEqual(done.records, before.records);
});

test("pack refresh runs when idle and waits for playback and award segments", async t => {
  const f = fixture(t);
  let canRefresh;
  let refreshed = 0;
  await f.start({ ttsService: {
    cacheDir: f.cacheDir, inspectCacheCoverage: () => ({}),
    resolveCachedClip: () => ({ filePath: path.join(f.cacheDir, "synthetic.wav"), durationMs: 6000 }),
    setPackRefreshGuard(guard) { canRefresh = guard; },
    refreshPacks() { assert.ok(canRefresh()); refreshed++; }
  } });
  await f.primary();
  const refresh = status => f.request("/admin/avatar/control", { action: "refresh-pack" }, status);
  await refresh(200);
  await f.request("/admin/avatar/speak", { presetId: "countdown" });
  assert.equal(canRefresh(), false);
  await refresh(409);
  await f.request("/admin/avatar/control", { action: "pause" });
  await refresh(200);
  await f.request("/admin/awards/present", { sectionId: "A1", skipCover: true, displayOnly: true });
  assert.equal(canRefresh(), false);
  await refresh(409);
  assert.equal(refreshed, 2);
});

test("draw and redisplay preserve queued mode changes without blocking retries", async t => {
  const f = fixture(t);
  await f.start({ ttsService: {
    cacheDir: f.cacheDir, inspectCacheCoverage: () => ({}),
    resolveCachedClip: () => ({ filePath: path.join(f.cacheDir, "synthetic.wav"), durationMs: 6000 })
  } });
  await f.primary();
  const control = (action, props) => f.request("/admin/avatar/control", { action, ...props });
  const speak = () => f.request("/admin/avatar/speak", { presetId: "countdown" });
  const initial = await f.admin();
  const first = await f.drawRequest();
  const card = await speak();
  for (const mode of ["manual", "face"]) {
    await control("set-mode", { mode });
    assert.equal((await f.stage()).drawBlocked, true);
    const rejected = await f.request("/draw", first, 409);
    assert.equal(rejected.code, "HANDOFF_PENDING");
    const waiting = await f.admin();
    assert.equal(waiting.drawBlocked, true);
    assert.equal(waiting.director.active.id, card.cueId);
    assert.equal(waiting.nextRoundId, first.roundId);
    assert.deepEqual(waiting.records, initial.records);
    assert.equal(f.samples(), 0);
    await control("set-mode", { mode: "auto" });
    assert.equal((await f.stage()).drawBlocked, false);
  }
  await control("pause");
  const saved = await f.request("/draw", first);
  await f.complete(saved.round);
  const after = await f.admin();
  const second = await f.drawRequest("second");
  const next = await speak();
  await control("set-mode", { mode: "manual" });
  const duplicate = await f.request("/draw", first);
  assert.equal(duplicate.replayed, true);
  assert.deepEqual(duplicate.winners, saved.winners);
  const p = await f.request("/admin/rounds/" + first.roundId + "/redisplay",
    { attempt: 1, expectedVersion: after.version }, 409);
  assert.equal(p.code, "HANDOFF_PENDING");
  assert.equal((await f.request("/draw", second, 409)).code, "HANDOFF_PENDING");
  const protectedView = await f.admin();
  assert.equal(protectedView.director.active.id, next.cueId);
  assert.equal(protectedView.director.pendingMode, "manual");
  assert.deepEqual(protectedView.records, after.records);
  assert.deepEqual(protectedView.round, after.round);
  assert.equal(f.samples(), saved.winners.length);
  await control("pause");
  const paused = (await f.admin()).director;
  assert.equal((await f.stage()).drawBlocked, false);
  const resumed = await f.request("/draw", second);
  assert.equal(resumed.replayed, false);
  assert.equal((await f.admin()).director.playbackRevision, paused.playbackRevision);
});

test("a void follows the actual next prize, protects both selectors and never duplicates a prompt", async t => {
  const f = fixture(t);
  const clips = [];
  await f.start({ ttsService: {
    cacheDir: f.cacheDir, inspectCacheCoverage: () => ({}),
    resolveCachedClip: ({clipKey}) => {
      clips.push(clipKey);
      return {filePath:path.join(f.cacheDir,"synthetic.wav"), durationMs:6000};
    }
  } });
  await f.primary();
  const saved = await f.request("/draw", await f.drawRequest());
  await f.complete(saved.round);
  const voidAt = async (index, selectForRedraw) => (await f.request("/admin/void", {
    recordId:saved.winners[index].recordId, selectForRedraw, ...await f.edit()
  })).state;
  const count = () => clips.filter(k=>k==="soundboard_void_redraw").length;
  const kept = await voidAt(0, false);
  assert.equal(kept.selectedPrizeId, "P01");
  assert.equal(kept.voidPrompt, null);
  assert.equal(kept.drawBlocked, false);
  assert.equal(count(), 0);

  // Already selected. The unchecked box still leaves a genuine redraw next.
  await f.request("/admin/select-prize", {prizeId:"P02", ...await f.edit()});
  const chosen = await voidAt(1, false);
  assert.equal(chosen.selectedPrizeId, "P02");
  assert.equal(chosen.voidPrompt, "auto");
  assert.equal(chosen.director.active.kind, "void");
  assert.equal((await f.stage()).drawBlocked, true);
  const again = await voidAt(2, true);
  assert.equal(again.director.active.id, chosen.director.active.id);
  assert.equal(again.director.queued, "");
  assert.equal(count(), 1);
  const change = {prizeId:"P01", ...await f.edit()};
  for (const [route,body] of [
    ["/admin/select-prize",change], ["/stage/select-prize",{...change,stageId:"main"}],
    ["/draw",await f.drawRequest("too-soon")]
  ]) assert.equal((await f.request(route,body,409)).code, "VOID_PROMPT_ACTIVE");
  const waiting = await f.admin();
  assert.equal(waiting.version, again.version);
  assert.equal(waiting.nextRoundId, again.nextRoundId);
  assert.deepEqual(waiting.records, again.records);
  assert.equal(waiting.records.filter(r=>r.status==="VOIDED").length, 3);
  assert.equal(f.samples(), saved.winners.length);
  await f.request("/admin/avatar/control",{action:"pause"});
  assert.equal((await f.stage()).voidPrompt, null);
  const moved = await f.request("/stage/select-prize", {...change,stageId:"main"});
  assert.equal(moved.state.selectedPrizeId, "P01");
});

test("a queued manual redraw stays singular, protects its audio but leaves prize selection independent", async t => {
  const f = fixture(t);
  await f.start({ ttsService: {
    cacheDir: f.cacheDir, inspectCacheCoverage: () => ({}),
    resolveCachedClip: () => ({filePath:path.join(f.cacheDir,"synthetic.wav"),durationMs:6000})
  } });
  await f.primary();
  const saved = await f.request("/draw", await f.drawRequest());
  await f.complete(saved.round);
  const first = await f.request("/admin/avatar/speak", {presetId:"countdown"});
  await f.request("/admin/avatar/speak", {presetId:"void_redraw"});
  const before = await f.admin();
  assert.equal(before.voidPrompt, "manual");
  assert.ok(before.director.queued);
  const updated = (await f.request("/admin/void", {
    recordId:saved.winners[0].recordId, selectForRedraw:true, ...await f.edit()
  })).state;
  assert.equal(updated.director.queued, before.director.queued);
  assert.equal(updated.director.active.id, first.cueId);
  assert.equal(updated.voidPrompt, "manual");
  await f.request("/admin/select-prize", {prizeId:"P01", ...await f.edit()});
  assert.equal((await f.stage()).selectedPrizeId, "P01");
  const body = await f.drawRequest("manual-next");
  assert.equal((await f.request("/draw",body,409)).code, "VOID_PROMPT_ACTIVE");
  await f.request("/admin/avatar/control", {action:"panic-hide"});
  const stopped = await f.admin();
  assert.equal(stopped.voidPrompt, null);
  assert.equal(stopped.drawBlocked, false);
  assert.equal(stopped.director.queued, "");
  assert.equal(stopped.director.active, null);
  assert.deepEqual(stopped.records, updated.records);
});

test("linked award playback rejects stale playback and video commands without presenting the award", async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dataDir, "awards.csv"),
    "section_id,section_title,name,video_file\nA1,Thanks,Sam,test.mp4\n");
  await f.start();
  const first = await f.stage();
  const control = (action, props) => f.request("/admin/avatar/control", { action, ...props });
  const { state: panic } = await control("panic-hide");
  const { state: restored } = await control("restore", { panicRevision: panic.director.panicRevision });
  assert.notEqual(first.director.playbackRevision, panic.director.playbackRevision);
  assert.notEqual(panic.director.playbackRevision, restored.director.playbackRevision);
  assert.equal((await f.stage()).director.playbackRevision, restored.director.playbackRevision);
  const endpoint = "/admin/awards/present";
  const fresh = {
    sectionId: "A1", playLinkedVideo: true, expectedShowSeq: restored.showSeq,
    expectedPlaybackRevision: restored.director.playbackRevision,
    expectedVideoCommandSeq: restored.videos.active.commandSeq
  };
  for (const stale of [
    { expectedPlaybackRevision: first.director.playbackRevision },
    { expectedVideoCommandSeq: panic.videos.active.commandSeq }
  ]) {
    const result = await f.request(endpoint, { ...fresh, ...stale }, 409);
    assert.equal(result.ok, false);
    assert.equal(result.code, "STALE_VIDEO_COMMAND");
    assert.equal(result.state.director.playbackRevision, fresh.expectedPlaybackRevision);
    assert.equal(result.state.videos.active.commandSeq, fresh.expectedVideoCommandSeq);
    assert.equal(result.state.showSeq, fresh.expectedShowSeq);
    assert.equal(result.state.awards.active, null);
  }
  const { state } = await f.request(endpoint, fresh);
  assert.equal(state.awards.active.sectionId, "A1");
  assert.equal(state.videos.active.filename, "test.mp4");
  assert.equal(state.videos.active.status, "playing");
});

test("speech requests before a panic or during the stop cannot play after restore", async t => {
  const f = fixture(t);
  await f.start({ ttsService: {
    cacheDir: f.cacheDir, inspectCacheCoverage: () => ({}),
    resolveCachedClip: () => ({ filePath: path.join(f.cacheDir, "synthetic.wav"), durationMs: 6000 })
  } });
  await f.primary();
  const first = (await f.stage()).director.playbackRevision;
  const control = (action, props) => f.request("/admin/avatar/control", { action, ...props });
  const panic = (await control("panic-hide")).state.director;
  const restored = (await control("restore", { panicRevision: panic.panicRevision })).state.director;
  const endpoint = "/admin/avatar/speak";
  for (const expectedPlaybackRevision of [first, panic.playbackRevision, null]) {
    for (const card of [{ presetId: "countdown" }, { text: "測試復原" }]) {
      const old = await f.request(endpoint, { ...card, expectedPlaybackRevision }, 409);
      assert.equal(old.code, "STALE_SPEECH");
    }
  }
  const idle = (await f.admin()).director;
  assert.equal(idle.active, null);
  assert.equal(idle.queued, "");
  assert.equal(idle.paused, true);
  const fresh = await f.request(endpoint, { presetId: "countdown", expectedPlaybackRevision: restored.playbackRevision });
  assert.ok(fresh.cueId);
  assert.equal(fresh.state.director.active.id, fresh.cueId);
});

test("3A returns to automatic and tracked modes survive award changes from a second console", async t => {
  const f = fixture(t);
  await f.start({ ttsService: {
    cacheDir: f.cacheDir, inspectCacheCoverage: () => ({}),
    resolveCachedClip: () => ({ filePath: path.join(f.cacheDir, "synthetic.wav"), verified: true, durationMs: 6000 })
  } });
  await f.primary();
  const mode = value => f.request("/admin/avatar/control", { action: "set-mode", mode: value });
  await mode("audio");
  const { state: start } = await f.request("/admin/awards/present", { sectionId: "A1", skipCover: true });
  assert.equal(start.director.active.kind, "name");
  const page = { expectedAwardRevision: start.director.progress.revision };
  for (const next of ["auto", "face", "upper", "full"]) {
    await mode(next);
    for (const [endpoint, props] of [
      ["/admin/awards/navigate", { action: "next" }],
      ["/stage/awards/navigate", { action: "next", stageId: "main" }],
      ["/admin/awards/present", { sectionId: "A1" }],
      ["/admin/awards/exit", {}]
    ]) {
      const reply = await f.request(endpoint, { ...page, ...props }, 409);
      assert.match(reply.error, /切換演出模式/);
    }
    const waiting = (await f.admin()).director;
    assert.equal(waiting.pendingMode, next);
    assert.equal(waiting.active.id, start.director.active.id);
    assert.deepEqual(waiting.progress, start.director.progress);
  }
});

test("award navigation on both consoles waits for manual and camera mode changes", async t => {
  const f = fixture(t);
  await f.start({ ttsService: {
    cacheDir: f.cacheDir, inspectCacheCoverage: () => ({}),
    resolveCachedClip: () => ({ filePath: path.join(f.cacheDir, "synthetic.wav"), durationMs: 6000 })
  } });
  await f.primary();
  const control = (action, props) => f.request("/admin/avatar/control", { action, ...props });
  const standby = await f.stage();
  assert.equal(standby.director.position, null);
  const start = await f.request("/admin/awards/present", { sectionId: "A1" });
  const award = start.state.director;
  assert.equal(award.active.kind, "cover");
  const view = await f.stage();
  assert.equal(view.director.position, 0);
  assert.equal(view.director.playbackRevision, award.playbackRevision);
  assert.equal(view.director.failureId, null);
  const page = { expectedAwardRevision: view.awardRevision };
  for (const cmd of [{ action: "set-mode", mode: "upper" }, { action: "set-mode", mode: "manual" }]) {
    const manual = cmd.mode === "manual";
    const current = (await f.stage()).director;
    const guard = { expectedPlaybackRevision: current.playbackRevision };
    await f.request("/admin/avatar/control", { ...cmd, ...guard });
    for (const [endpoint, props] of [
      ["/admin/awards/navigate", { action: "next" }],
      ["/stage/awards/navigate", { action: "next", stageId: "main" }],
      ["/admin/awards/present", { sectionId: "A1", skipCover: true }],
      ["/admin/awards/exit", {}]
    ]) {
      const reply = await f.request(endpoint, { ...page, ...props }, 409);
      assert.match(reply.error, manual ? /手動聲卡/ : /演出模式/);
    }
    const waiting = (await f.admin()).director;
    assert.equal(waiting.pendingMode, cmd.mode);
    assert.equal(waiting.active.id, award.active.id);
    assert.deepEqual(waiting.progress, award.progress);
    await control("set-mode", { mode: "auto", expectedPlaybackRevision: waiting.playbackRevision });
    await f.request("/admin/avatar/control", { ...cmd, ...guard }, 400);
  }
  await f.request("/admin/awards/navigate", { ...page, action: "next", displayOnly: true });
  for (const old of [standby, view]) {
    await f.request("/admin/avatar/control", { action: "resume", revision: old.awardRevision,
      expectedPosition: old.director.position, expectedFailure: old.director.failureId }, 400);
  }
  const only = (await f.admin()).director;
  assert.equal(only.progress.displayOnly, true);
  assert.equal(only.active, null);
  const fresh = await f.stage();
  const name = await control("resume", { revision: fresh.awardRevision,
    expectedPosition: fresh.director.position, expectedFailure: fresh.director.failureId });
  assert.equal(name.state.director.active.kind, "name");
  await control("set-mode", { mode: "manual", expectedPlaybackRevision: fresh.director.playbackRevision });
  await control("panic-hide");
  const stopped = (await f.admin()).director;
  assert.equal(stopped.pendingMode, null);
  assert.equal(stopped.active, null);
});

test("two different requests racing one round commit only one winner list", async t => {
  const f = fixture(t);
  await f.start();
  const body = await f.drawRequest();
  const results = await Promise.all(["first", "second"].map(requestId =>
    f.request("/draw", { ...body, requestId }, [200, 409])));
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(results.filter(r => r.code === "STALE_REQUEST").length, 1);
  assert.equal(f.samples(), 10);
  assert.equal((await f.admin()).records.length, 10);
});

test("a stale roster or unexpected result file blocks a new draw before sampling", async t => {
  const f = fixture(t);
  await f.start();
  const body = await f.drawRequest();
  const roster = path.join(f.dataDir, "participants.csv");
  fs.writeFileSync(roster, participants.replace("PERSON-0", "PERSON-100"));
  assert.equal((await f.request("/draw", body, 409)).code, "DATA_CHANGED");
  fs.writeFileSync(roster, participants);
  fs.writeFileSync(f.stateFile, "{");
  assert.equal((await f.request("/draw", body, 503)).code, "STORAGE_LOCKED");
  assert.equal((await f.stage()).drawBlocked, true);
  assert.equal(fs.readFileSync(f.stateFile, "utf8"), "{");
  assert.equal(f.samples(), 0);
});

test("sharing locks on the backup never turn a committed draw into a retry or lose the next mirror", async t => {
  const f = fixture(t);
  await f.start();
  const body = await f.drawRequest();
  const rename = fs.renameSync;
  const mirror = path.join(f.cacheDir, help.BACKUP_FILENAME);
  let saved;
  const failures = t.mock.method(fs, "renameSync", (src, dest) => {
    // Windows can canonicalize an 8.3 temporary directory to its longer path.
    if (path.basename(dest) === help.BACKUP_FILENAME) throw Object.assign(new Error("locked"), { code: "EPERM" });
    rename(src, dest);
  });
  try {
    saved = await f.request("/draw", body);
    assert.equal((await f.admin()).backupAvailable, false);
    assert.equal((await f.request("/draw", body)).replayed, true);
    assert.equal(f.samples(), 10);
    assert.equal(fs.readdirSync(f.cacheDir).some(file => file.endsWith(".tmp")), false);
  } finally {
    failures.mock.restore();
  }
  await f.complete(saved.round);
  assert.equal((await f.admin()).backupAvailable, true);
  assert.deepEqual(fs.readFileSync(f.stateFile), fs.readFileSync(mirror));
});

test("connected operator → SSE → primary client → stage ACKs, with missed/repeated notifications and manual redisplay", async t => {
  const f = fixture(t);
  await f.start();
  await f.primary();
  const events = await f.fetchImpl("/api/events", { signal: AbortSignal.timeout(5000) });
  const reader = events.body.getReader();
  const opened = [];
  const operator = createRoundClient({ fetchImpl: f.fetchImpl });
  const stage = createRoundClient({
    stageId: "main", isPrimary: () => true, fetchImpl: f.fetchImpl,
    onOpen: (prize, winners, ticket) => opened.push({ prize, winners, ticket })
  });
  const committed = await operator.draw(await f.admin());
  assert.equal(committed.ok, true);
  assert.equal(opened.length, 0);
  let buffer = "";
  while (!buffer.includes('"roundId":"' + committed.roundId + '"')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    buffer += Buffer.from(chunk.value).toString();
  }
  await reader.cancel();
  const first = await f.stage();
  await Promise.all([stage.sync(first), stage.sync(first)]);
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0].winners, committed.winners);
  assert.equal((await f.admin()).round.status, "started");
  await opened[0].ticket.visible();
  assert.ok((await f.admin()).round.revealedAt);
  await opened[0].ticket.completed();
  assert.equal((await f.admin()).round.status, "completed");
  assert.equal((await operator.redisplay(await f.admin())).ok, true);
  // Poll-only: the event stream has already closed.
  await stage.sync(await f.stage());
  assert.equal(opened.length, 2);
  assert.equal(opened[1].ticket.attempt, 2);
  assert.equal(await opened[0].ticket.visible(), false);
  assert.equal(f.samples(), 10);
});

test("failed primary, locked audit, repair and failed edits never publish uncommitted changes", async t => {
  const f = fixture(t);
  await f.start();
  const body = await f.drawRequest();
  const fail = () => { throw Object.assign(new Error("private test error"), { code: "EBUSY" }); };
  const mainFailure = t.mock.method(help, "saveStateAtomic", fail);
  try {
    const failed = await f.request("/draw", body, 503);
    assert.equal(failed.state.version, 1);
    assert.equal(failed.state.round, null);
    assert.doesNotMatch(JSON.stringify(failed), /private test error|EBUSY/);
    assert.equal(fs.existsSync(f.stateFile), false);
    assert.equal((await f.admin()).records.length, 0);
  } finally {
    mainFailure.mock.restore();
  }

  let stateBytes;
  let saved;
  const auditFailure = t.mock.method(help, "writeAuditCsv", fail);
  try {
    saved = await f.request("/draw", body);
    assert.equal(saved.auditPending, true);
    assert.equal((await f.request("/draw", body)).replayed, true);
    await f.complete(saved.round);
    stateBytes = fs.readFileSync(f.stateFile);
    assert.equal(help.loadState(f.cacheDir).records.length, 10);
    await f.start();
    await f.primary();
    assert.equal((await f.admin()).auditPending, true);
  } finally {
    auditFailure.mock.restore();
  }
  assert.equal((await f.request("/admin/audit/repair", {})).state.auditPending, false);
  assert.equal(fs.readFileSync(path.join(f.cacheDir, help.AUDIT_CSV_FILENAME), "utf8"),
    help.buildAuditCsv(help.loadState(f.cacheDir).records));

  let edit;
  const failEdits = t.mock.method(help, "saveStateAtomic", fail);
  try {
    edit = await f.edit();
    await f.request("/admin/void", { recordId: saved.winners[0].recordId, ...edit }, 503);
    await f.request("/admin/reset", edit, 503);
    await f.request("/stage/select-prize", { prizeId: "P01", stageId: "main" }, 503);
    const csvText = prizes.replace("Medium Roast", "Updated");
    await f.request("/admin/csv/apply", await f.preview("prizes", csvText), 503);
    assert.equal(fs.readFileSync(path.join(f.dataDir, "prizes.csv"), "utf8"), prizes);
    assert.deepEqual(fs.readFileSync(f.stateFile), stateBytes);
    const admin = await f.admin();
    assert.equal(admin.version, 2);
    assert.equal(admin.stats.totals.totalValidWinners, 10);
  } finally {
    failEdits.mock.restore();
  }
  await f.request("/admin/reset", edit);
  await f.start();
  assert.equal((await f.request("/draw", body, 409)).code, "REQUEST_RETIRED");
  assert.equal((await f.admin()).records.length, 0);
});

test("valid legacy state loads; corrupted or missing primary never silently initializes or overwrites backup", async t => {
  const f = fixture(t);
  const data = csvData.loadDataFiles(f.dataDir);
  const legacy = { version: 3, selectedPrizeId: "P02", records: [] };
  fs.writeFileSync(f.stateFile, JSON.stringify(legacy));
  const store = new LotteryStore(f.cacheDir, data);
  assert.equal(store.state.version, 3);
  store.commit({ selectedPrizeId: "P01" }, data, { audit: true });
  const backup = path.join(f.cacheDir, help.BACKUP_FILENAME);
  const original = fs.readFileSync(backup);
  for (const corrupt of ["{", JSON.stringify({ ...legacy, records: {} }),
    JSON.stringify({ ...legacy, selectedPrizeId: "UNKNOWN" }),
    JSON.stringify({ ...legacy, records: [{ status: "VALID" }] }),
    original.toString().replace('"version": 4', '"version": 5')]) {
    fs.writeFileSync(f.stateFile, corrupt);
    await f.start();
    assert.ok((await f.admin()).storageError);
    assert.equal((await f.stage()).drawBlocked, true);
    await f.request("/draw", { requestId: "retry" }, 503);
    await f.request("/admin/reset", {}, 503);
    assert.equal(fs.readFileSync(f.stateFile, "utf8"), corrupt);
    assert.deepEqual(fs.readFileSync(backup), original);
    await f.close();
  }
  const status = recovery.inspect(f.cacheDir, f.dataDir);
  assert.equal(status.canRestore, true);
  assert.throws(() => recovery.restore(f.cacheDir, f.dataDir, "wrong"));
  assert.equal(recovery.restore(f.cacheDir, f.dataDir, status.backupHash).primary, "valid");
  assert.throws(() => recovery.restore(f.cacheDir, f.dataDir, status.backupHash));
  assert.ok(fs.readdirSync(f.cacheDir).some(file => file.startsWith("state.damaged-")));
  fs.unlinkSync(f.stateFile);
  assert.throws(() => help.loadState(f.cacheDir));
  fs.writeFileSync(path.join(f.cacheDir, help.AUDIT_CSV_FILENAME), "conflicting results");
  assert.equal(recovery.inspect(f.cacheDir, f.dataDir).canRestore, false);
});

test("normalized CSV input and legacy winner records survive migration and remain excluded", async t => {
  const f = fixture(t);
  await f.start();
  for (const [kind, csvText] of Object.entries({ participants, prizes, pool_quotas: quotas })) {
    const version = (await f.admin()).version;
    const changed = await f.request("/admin/csv/apply", { ...await f.preview(kind, csvText), expectedVersion: version });
    assert.equal(changed.state.version, version + 1);
  }
  const first = await f.request("/draw", await f.drawRequest());
  await f.complete(first.round);
  await f.close();
  const { version, records, selectedPrizeId } = help.loadState(f.cacheDir);
  fs.writeFileSync(f.stateFile, JSON.stringify({ version, records, selectedPrizeId }));
  fs.unlinkSync(path.join(f.cacheDir, help.BACKUP_FILENAME));
  await f.start();
  assert.equal((await f.stage()).healthOk, true);
  const second = await f.request("/draw", await f.drawRequest("after-migration"));
  assert.equal(second.winners.length, 1);
  await f.complete(second.round);
  const migrated = help.loadState(f.cacheDir);
  assert.equal(migrated.legacyRecords, 10);
  assert.deepEqual(migrated.records.slice(0, 10), records);
  assert.equal(new Set(migrated.records.map(record => record.participantId)).size, 11);
  await f.start();
  assert.equal((await f.stage()).allCompleted, true);
});

test("award and full-screen controls block draws despite unchanged version, corner playback is legal", async t => {
  const f = fixture(t);
  await f.start();
  const body = await f.drawRequest();
  const { expectedShowSeq, ...withoutSeq } = body;
  await f.request("/admin/awards/present", { sectionId: "A1", skipCover: true });
  const award = (await f.stage()).award;
  assert.equal(award.winners[0].name, "Mary Guest");
  assert.equal(award.winners[0].department, "");
  assert.equal(award.title, "Large Bag");
  assert.doesNotMatch(JSON.stringify(award), /PRIVATE|777|pronunciation|winnerId/);
  assert.equal((await f.request("/draw", withoutSeq, 409)).code, "STAGE_BLOCKED");
  await f.request("/admin/awards/exit", {});
  await f.request("/admin/videos/control", { action: "load-play", filename: "test.mp4", mode: "fullscreen" });
  assert.equal((await f.request("/draw", withoutSeq, 409)).code, "STAGE_BLOCKED");
  assert.equal((await f.request("/draw", body, 409)).code, "STALE_REQUEST");
  assert.equal(f.samples(), 0);
  await f.request("/admin/videos/control", { action: "config", mode: "corner" });
  assert.equal((await f.request("/draw", withoutSeq)).winners.length, 10);
});

test("a second console cannot erase a newly completed round or use an old selection or void dialog", async t => {
  const f = fixture(t);
  await f.start();
  const before = await f.edit();
  const draw = await f.request("/draw", await f.drawRequest("different-console"));
  await f.complete(draw.round);
  const recordId = draw.winners[0].recordId;
  const afterDraw = await f.edit();
  const files = [help.STATE_FILENAME, help.BACKUP_FILENAME, help.AUDIT_CSV_FILENAME];
  const snapshot = () => files.map(file => fs.readFileSync(path.join(f.cacheDir, file)));
  const saved = snapshot();
  for (const action of [
    {}, before, { expectedVersion: afterDraw.expectedVersion },
    { ...afterDraw, expectedNextRoundId: before.expectedNextRoundId },
    { ...afterDraw, expectedServerEpoch: afterDraw.expectedServerEpoch - 1 }
  ]) {
    assert.equal((await f.request("/admin/reset", action, 409)).code, "STALE_REQUEST");
  }
  await f.request("/admin/void", { recordId }, 409);
  await f.request("/admin/select-prize", { prizeId: "P01", ...before }, 409);
  await f.request("/stage/select-prize", { direction: 1, stageId: "main", ...before }, 409);
  assert.equal((await f.request("/stage/select-prize", { direction: 1, stageId: "preview", ...afterDraw }, 409)).code,
    "NOT_PRIMARY");
  const roster = path.join(f.dataDir, "participants.csv");
  fs.writeFileSync(roster, participants.replace("PERSON-0", "PERSON-100"));
  for (const [url, params] of [["/admin/reset", {}], ["/admin/void", { recordId }],
    ["/admin/select-prize", { prizeId: "P01" }]]) {
    assert.equal((await f.request(url, { ...params, ...afterDraw }, 409)).code, "DATA_CHANGED");
  }
  fs.writeFileSync(roster, participants);
  assert.deepEqual(snapshot(), saved);
  const changed = await f.request("/stage/select-prize", { stageId: "main", prizeId: "P01", ...afterDraw });
  assert.equal(changed.state.version, afterDraw.expectedVersion + 1);
  await f.request("/admin/void", { recordId, ...afterDraw }, 409);
  assert.equal((await f.admin()).records.find(r => r.recordId === recordId).status, "VALID");
  const current = await f.edit();
  const voided = await f.request("/admin/void", { recordId, selectForRedraw: true, ...current });
  assert.equal(voided.voidedRecord.status, "VOIDED");
  assert.equal(voided.state.selectedPrizeId, "P02");
  await f.request("/admin/void", { recordId, ...current }, 409);
  const priorServer = await f.edit();
  await f.start();
  await f.request("/admin/reset", priorServer, 409);
  const confirmed = await f.edit();
  assert.equal((await f.request("/admin/reset", confirmed)).state.records.length, 0);
  await f.request("/admin/reset", confirmed, 409);
  const [primary, backup, audit] = snapshot();
  assert.deepEqual(backup, primary);
  assert.equal(audit.toString("utf8"), help.buildAuditCsv([]));
});

test("CSV approval binds exact content, source files and the state that was validated", async t => {
  const f = fixture(t);
  await f.start();
  const apply = (payload, code = 200) => f.request("/admin/csv/apply", payload, code);
  const first = await f.preview("awards", awards.replace("Large Bag", "First"));
  const second = await f.preview("awards", awards.replace("Large Bag", "Second"));
  await apply({ ...first, csvRevision: undefined }, 409);
  await apply({ ...first, csvText: second.csvText }, 409);
  assert.equal((await apply(second)).state.awards.sections[0].title, "Second");
  assert.equal((await apply(first, 409)).code, "STALE_CSV");
  const file = path.join(f.dataDir, "awards.csv");
  assert.ok(fs.readFileSync(file, "utf8").includes("Second"));
  const third = await f.preview("awards", first.csvText);
  fs.writeFileSync(file, awards.replace("Large Bag", "External"));
  await apply(third, 409);
  assert.ok(fs.readFileSync(file, "utf8").includes("External"));
  assert.equal((await apply(await f.preview("awards", first.csvText))).state.awards.sections[0].title, "First");
  const stale = await f.preview("prizes", prizes);
  await f.request("/admin/select-prize", { prizeId: "P01", ...await f.edit() });
  await apply(stale, 409);
  const next = await f.preview("prizes", prizes);
  fs.writeFileSync(path.join(f.dataDir, "pool_quotas.csv"), quotas + "\n");
  await apply(next, 409);
  const fresh = await f.preview("prizes", prizes);
  await f.start();
  await apply(fresh, 409);
  fs.writeFileSync(path.join(f.dataDir, "prizes.csv"), "invalid");
  await f.request("/admin/csv/validate", { kind: "participants", csvText: participants }, 409);
  assert.ok((await apply(await f.preview("prizes", prizes))).state.health.ok);
});

test("a broken awards sheet never counts as a verified empty voice library", async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dataDir, "awards.csv"), "invalid\nwrong");
  await f.start();
  const state = await f.admin();
  assert.ok(state.awards.errors.length);
  const cov = state.avatar.cacheCoverage;
  assert.equal(cov.invalidAwards, true);
  for (const key of ["verified", "allReady", "allAwardsReady"]) assert.equal(cov[key], false);
  await f.request("/admin/awards/present", {sectionId:"A1"}, 409);
});

test("the active round holds priority over any command that would activate full-screen video", async t => {
  const f = fixture(t);
  await f.start();
  const video = (body, code) => f.request("/admin/videos/control", body, code);
  const load = { action: "load-play", filename: "test.mp4" };
  const draw = await f.request("/draw", await f.drawRequest("visibility"));
  const initial = await f.stage();
  assert.equal((await video(load, 409)).code, "ROUND_ACTIVE");
  assert.equal((await f.stage()).showSeq, initial.showSeq);
  assert.equal((await video({ ...load, mode: "corner" })).state.videos.active.mode, "corner");
  await f.primary();
  await f.ack(draw.round, "started");
  for (const cmd of [{ ...load, mode: "fullscreen" }, { action: "config", mode: "fullscreen" }]) {
    await video(cmd, 409);
    assert.equal((await f.stage()).video.mode, "corner");
  }
  await f.ack(draw.round, "revealed");
  await video({ action: "config", mode: "fullscreen" }, 409);
  await video({ action: "stop" });
  await f.ack(draw.round, "completed");
  assert.equal((await video({ ...load, mode: "fullscreen" })).state.videos.active.mode, "fullscreen");
});

test("bad people, tickets and pool permissions report row/column without replacing data; public errors are generic", async t => {
  const f = fixture(t);
  await f.start();
  for (const [kind, original, bad, field] of [
    ["participants", participants, participants.replace("PERSON-1,", "PERSON-0,"), "participant_id"],
    ["participants", participants, participants.replace("T-1,", "T-0,"), "ticket_no"],
    ["pool_quotas", quotas, quotas.replace(",FT,", ",Guest,"), "allowed_tiers"]
  ]) {
    const result = await f.request("/admin/csv/apply", { kind, csvText: bad }, 400);
    assert.match(result.error, new RegExp("第 \\d+ 列：" + ".*" + field));
    assert.equal(fs.readFileSync(path.join(f.dataDir, kind + ".csv"), "utf8"), original);
  }
  await f.request("/admin/csv/apply", await f.preview("awards", awards));
  const parsed = csvData.loadAwardsFile(f.dataDir);
  assert.equal(parsed.sections[0].winners[0].winnerId, "PRIVATE-ID");
  assert.equal(parsed.sections[0].winners[0].pronunciation, "PRIVATE-NAME");
  const duplicate = awards + "\nA1,Large Bag,Guest,FT,,PRIVATE-ID,other";
  assert.match((await f.request("/admin/csv/apply", { kind: "awards", csvText: duplicate }, 400)).error, /winner_id/);
  await f.close();
  fs.writeFileSync(path.join(f.dataDir, "pool_quotas.csv"), quotas.replace(",FT,", ",Guest,"));
  await f.start();
  const failed = await f.request("/draw", await f.drawRequest(), 400);
  assert.equal(failed.code, "DATA_INVALID");
  assert.doesNotMatch(JSON.stringify(failed), /allowed_tiers|FT|Guest|winner_quota/);
});

test("server restart retains the panic and role but no pending requests, devices or sources", async t => {
  const f = fixture(t);
  await f.start();
  await f.primary();
  const control = (action, props={}) => f.request("/admin/avatar/control",{action,...props});
  await control("set-emotion",{emotion:"touched"});
  await control("set-role",{voiceId:"male_host",personality:"calm"});
  await control("set-slot",{slotOverride:"corner-left"});
  await control("set-mode",{mode:"upper"});
  await f.request("/admin/awards/present", { sectionId: "A1", skipCover: true, displayOnly: true });
  await control("set-role",{voiceId:"female_warm",personality:"lively"});
  assert.equal((await f.admin()).director.pendingRole.voiceId, "female_warm");
  await f.start();
  let state = await f.admin();
  assert.equal(state.director.mode, "upper");
  assert.equal(state.director.stage.connected, false);
  assert.equal(state.director.pendingRole, null);
  assert.equal(state.avatar.voiceId, "male_host");
  assert.equal(state.director.personality, "calm");
  assert.equal(state.director.emotion, "touched");
  assert.equal(state.avatar.slotOverride, "corner-left");
  await control("set-mode",{mode:"human"});
  await control("panic-hide");
  const beforeRestart = (await f.admin()).director.panicRevision;
  await f.start();
  state = await f.admin();
  assert.equal(state.director.mode,"human");
  assert.equal(state.director.mute,"unknown");
  assert.equal(state.avatar.enabled,false);
  assert.ok(beforeRestart && state.director.panicRevision);
  assert.notEqual(beforeRestart, state.director.panicRevision);
  await f.request("/admin/avatar/control", {action:"restore"}, 400);
  await f.request("/admin/avatar/control", {action:"restore",panicRevision:beforeRestart}, 400);
  assert.equal((await f.admin()).avatar.enabled,false);
  await control("restore",{panicRevision:state.director.panicRevision});
  assert.equal((await f.admin()).director.paused,true);
  const bytes = fs.readFileSync(path.join(f.cacheDir,"mc_settings.json"),"utf8");
  assert.doesNotMatch(bytes, /stageId|device|cueId|name|pending|camera|Guest|PERSON-/);
  assert.equal(fs.existsSync(f.stateFile),false);
});

test("invalid presenter preferences stay silent until explicit restore, independent of the draw", async t => {
  const f = fixture(t);
  const file = path.join(f.cacheDir,"mc_settings.json");
  fs.writeFileSync(file,'{"schema":1,"enabled":true}');
  await f.start();
  const invalid = await f.admin();
  assert.equal(invalid.avatar.enabled,false);
  assert.ok(invalid.director.settingsWarning);
  assert.equal(fs.readFileSync(file,"utf8"),'{"schema":1,"enabled":true}');
  const first = await f.request("/draw",await f.drawRequest());
  await f.complete(first.round);
  await f.request("/admin/avatar/control",{action:"restore",panicRevision:invalid.director.panicRevision});
  await f.start();
  const recovered = await f.admin();
  assert.equal(recovered.director.settingsWarning,"");
  assert.equal(recovered.avatar.enabled,true);
  assert.equal(recovered.records.length,10);
});

test("disabled show services cannot receive tracking or reconnect commands", async t => {
  const f = fixture(t);
  const before = { MC_NO_STUDIO:process.env.MC_NO_STUDIO };
  try {
    process.env.MC_NO_STUDIO = "1";
    await f.start();
  } finally {
    for (const [key,val] of Object.entries(before)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
  const stage = await f.stage();
  assert.equal(stage.director.noRig, true);
  assert.equal(stage.avatar.online, false);
  const start = await f.admin();
  assert.ok(start.director.studioDisabled);
  assert.equal((await f.request("/admin/avatar/status?force=1")).live2dHealth.online, false);
  for (const cmd of [
    {action:"set-mode", mode:"full"}, {action:"preload-tracking"},
    {action:"reconnect-camera"}, {action:"retry-rig"}, {action:"calibrate"}
  ]) {
    await f.request("/admin/avatar/control",cmd,409);
  }
  const result = await f.request("/admin/avatar/control",{action:"set-mode", mode:"human"});
  assert.equal(result.state.director.mode, "human");
  assert.equal(result.state.contentSeq, start.contentSeq);
  const hidden = (await f.request("/admin/avatar/control",{action:"panic-hide"})).state;
  assert.equal(hidden.contentSeq, start.contentSeq);
  assert.ok(hidden.showSeq > start.showSeq);
  const section = await f.request("/admin/awards/present",{sectionId:"A1",displayOnly:true});
  assert.ok(section.state.contentSeq > start.contentSeq);
});

test("USB mirror queues immutable committed bytes coalesced by commitSeq, retains last valid mirror on unplug, recovers on replug, and bounds shutdown wait", async t => {
  const eventPaths = require("./scripts/eventPaths.cjs");
  const lotteryState = require("./lotteryState");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lottery-mirror-"));
  let unplugged = false;
  let releaseGate;
  let store = null;
  t.after(async () => {
    try {
      unplugged = true;
      releaseGate?.();
      if (store) {
        await store.closeMirror(200);
        await store._mirrorInFlight;
      }
    } finally {
      t.mock.reset();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const dataDir = path.join(root, "data");
  const cacheDir = path.join(root, "cache");
  const mirrorDir = path.join(root, "usb-mirror");
  fs.mkdirSync(dataDir);
  fs.mkdirSync(cacheDir);
  for (const [kind, content] of Object.entries({ participants, prizes, pool_quotas: quotas, awards })) {
    fs.writeFileSync(path.join(dataDir, kind + ".csv"), content);
  }
  // Disjoint path validation via eventPaths.cjs
  assert.throws(() => eventPaths.checkMirrorPath({ data: dataDir, cache: cacheDir, mirror: cacheDir }), { code: "INVALID_MIRROR_PATH" });
  assert.throws(() => eventPaths.checkMirrorPath({ data: dataDir, cache: cacheDir, mirror: path.join(cacheDir, "sub") }), { code: "INVALID_MIRROR_PATH" });
  assert.throws(() => eventPaths.checkMirrorPath({ data: dataDir, cache: cacheDir, mirror: dataDir }), { code: "INVALID_MIRROR_PATH" });
  assert.throws(() => eventPaths.checkMirrorPath({ data: dataDir, cache: cacheDir, mirror: root }), { code: "INVALID_MIRROR_PATH" });
  assert.equal(eventPaths.checkMirrorPath({ data: dataDir, cache: cacheDir, mirror: mirrorDir }).mirror, eventPaths.canonicalPath(mirrorDir));

  const data = csvData.loadDataFiles(dataDir);
  let blockNextWrite = null;
  let renameCount = 0;
  const fsp = fs.promises;
  const mirrorFs = {
    async mkdir(dir, opts) {
      if (unplugged) throw Object.assign(new Error("USB device disconnected"), { code: "ENOENT" });
      return fsp.mkdir(dir, opts);
    },
    async open(filePath, flags) {
      if (unplugged) throw Object.assign(new Error("USB device disconnected"), { code: "ENOENT" });
      if (blockNextWrite) {
        const blocker = blockNextWrite;
        blockNextWrite = null;
        await blocker;
        if (unplugged) throw Object.assign(new Error("USB device disconnected"), { code: "ENOENT" });
      }
      return fsp.open(filePath, flags);
    },
    async rename(src, dest) {
      if (unplugged) throw Object.assign(new Error("USB device disconnected"), { code: "EIO" });
      renameCount += 1;
      return fsp.rename(src, dest);
    },
    unlink: p => fsp.unlink(p)
  };

  store = new LotteryStore(cacheDir, data, { mirrorDir, mirrorRetryMs: 120, mirrorFs });

  // 1. Initial regular commit writes immutable bytes + SHA-256 digest atomically to mirrorDir
  store.commit({ selectedPrizeId: "P01" }, data);
  const firstHash = store.hash;
  const flush1 = await store.flushMirror(1000);
  assert.equal(flush1.flushed, true);
  assert.equal(flush1.status.status, "synced");
  assert.equal(flush1.status.lagCommits, 0);
  assert.equal(flush1.status.lastSyncedDigest, firstHash);
  assert.ok(flush1.status.lastSyncedAt);
  const mirrored1 = fs.readFileSync(path.join(mirrorDir, help.STATE_FILENAME));
  assert.equal(lotteryState.digest(mirrored1), firstHash);

  // 2. Coalesce rapid commits including a presentation commit (which does NOT bump version!)
  blockNextWrite = new Promise(resolve => { releaseGate = resolve; });
  const vBefore = store.state.version;
  store.commit({ selectedPrizeId: "P02" }, data);
  const vAfterSelect = store.state.version;
  assert.equal(vAfterSelect, vBefore + 1);
  // Presentation commit keeps same version, bumps commitSeq
  store.commit({ selectedPrizeId: "P02" }, data, { presentation: true });
  assert.equal(store.state.version, vAfterSelect, "presentation commit must not bump version");
  assert.equal(store.commitSeq, 3);
  const presentationHash = store.hash;
  releaseGate();
  const flush2 = await store.flushMirror(1000);
  assert.equal(flush2.flushed, true);
  assert.equal(flush2.status.syncedSeq, 3);
  assert.equal(flush2.status.lastSyncedDigest, presentationHash);
  assert.equal(lotteryState.digest(fs.readFileSync(path.join(mirrorDir, help.STATE_FILENAME))), presentationHash);
  assert.ok(renameCount <= 3, "rapid commits must coalesce without unbounded mirror rewrites");

  // 3. Unplug USB -> local commit still succeeds, previous valid mirror stays intact, status reports error + lag
  unplugged = true;
  store.commit({ selectedPrizeId: "P01" }, data);
  const unpluggedHash = store.hash;
  await store.flushMirror(500);
  const errStatus = store.getMirrorStatus();
  assert.equal(errStatus.status, "error");
  assert.equal(errStatus.lagCommits, 1);
  assert.equal(errStatus.lastSyncedDigest, presentationHash, "last valid digest must be preserved on failure");
  assert.ok(errStatus.lastError);
  // Previous valid mirror file on disk MUST remain intact and uncorrupted
  const preservedBytes = fs.readFileSync(path.join(mirrorDir, help.STATE_FILENAME));
  assert.equal(lotteryState.digest(preservedBytes), presentationHash);
  assert.doesNotThrow(() => lotteryState.decode(preservedBytes));

  // 4. Replug USB -> automatic retry catches up cleanly to latest immutable bytes
  unplugged = false;
  for (let i = 0; i < 80 && store.getMirrorStatus().status !== "synced"; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  await store.flushMirror(1000);
  const recoveredStatus = store.getMirrorStatus();
  assert.equal(recoveredStatus.status, "synced");
  assert.equal(recoveredStatus.lagCommits, 0);
  assert.equal(recoveredStatus.lastError, null);
  assert.equal(recoveredStatus.lastSyncedDigest, unpluggedHash);
  assert.equal(lotteryState.digest(fs.readFileSync(path.join(mirrorDir, help.STATE_FILENAME))), unpluggedHash);

  // 5. Bounded shutdown wait: hung USB write must NOT hang closeMirror()
  blockNextWrite = new Promise(resolve => { releaseGate = resolve; });
  store.commit({ selectedPrizeId: "P02" }, data);
  const startMs = Date.now();
  const closed = await store.closeMirror(120);
  const elapsedMs = Date.now() - startMs;
  assert.equal(closed.timedOut, true);
  assert.ok(elapsedMs < 2000, `closeMirror should honor bounded timeout, took ${elapsedMs}ms`);
});

test("USB mirror keeps active waits alive and allows idle retry to exit", async t => {
  const { spawnSync } = require("node:child_process");

  async function runChild() {
    const { SERVER_DIR, DATA_DIR, CACHE_DIR, MIRROR_DIR, SCENARIO } = process.env;
    const { LotteryStore } = require(SERVER_DIR + "/lotteryStore");
    const data = require(SERVER_DIR + "/csvData").loadDataFiles(DATA_DIR);
    const fsp = require("node:fs").promises;
    const result = { renameCount: 0, closeResolved: false };
    let unplugged = SCENARIO === "idle";
    let release;
    const blockNextWrite = new Promise(resolve => { release = resolve; });
    const mirrorFs = {
      ...fsp,
      async open(file, flags) {
        if (SCENARIO === "close") await blockNextWrite;
        if (unplugged) throw Object.assign(new Error("Disconnected"), { code: "ENOENT" });
        return fsp.open(file, flags);
      },
      async rename(src, dest) {
        if (++result.renameCount === 1) throw Object.assign(new Error("Busy"), { code: "EBUSY" });
        return fsp.rename(src, dest);
      }
    };
    const store = new LotteryStore(CACHE_DIR, data, { mirrorDir: MIRROR_DIR, mirrorRetryMs: 60000, mirrorFs });
    process.once("beforeExit", () => {
      result.beforeExitBeforeClose = SCENARIO === "close" && !result.closeResolved;
      if (result.beforeExitBeforeClose || !result.status) process.exitCode = 1;
      console.log(JSON.stringify(result));
    });
    store.commit({ selectedPrizeId: "P01" }, data);
    if (SCENARIO === "close") {
      const start = Date.now();
      const { timedOut, flushed } = await store.closeMirror(120);
      Object.assign(result, { closeResolved: true, timedOut, flushed, elapsed: Date.now() - start });
      unplugged = true;
      release();
      await store._mirrorInFlight;
    } else if (SCENARIO === "rename") {
      await store._mirrorInFlight;
    } else {
      // A settled flush must clear its deadline even when a background retry remains.
      await store.flushMirror(60000);
    }
    result.status = store.getMirrorStatus().status;
  }

  for (const scenario of ["close", "rename", "idle"]) {
    await t.test(scenario, t => {
      const { dataDir, cacheDir } = fixture(t);
      const child = spawnSync(process.execPath, ["-e", `(${runChild})()`], {
        env: { ...process.env, SERVER_DIR: __dirname, DATA_DIR: dataDir, CACHE_DIR: cacheDir,
          MIRROR_DIR: path.join(path.dirname(cacheDir), "usb"), SCENARIO: scenario },
        encoding: "utf8", timeout: 3000
      });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr + child.stdout);
      const result = JSON.parse(child.stdout);
      if (scenario === "close") {
        assert.equal(result.beforeExitBeforeClose, false);
        assert.equal(result.closeResolved, true);
        assert.equal(result.timedOut, true);
        assert.equal(result.flushed, false);
        assert.ok(result.elapsed >= 80 && result.elapsed < 3000);
      } else if (scenario === "rename") {
        assert.equal(result.renameCount, 2);
        assert.equal(result.status, "synced");
      } else {
        assert.equal(result.status, "error");
      }
    });
  }
});

for (const swapAt of ["before open", "before rename", "state link"]) {
  test("USB mirror preserves the last snapshot after a junction swap " + swapAt, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lottery-mirror-swap-"));
    let store = null;
    t.after(async () => {
      try {
        if (store) {
          await store.closeMirror();
          await store._mirrorInFlight;
        }
      } finally {
        t.mock.reset();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
    const dataDir = path.join(root, "data");
    const cacheDir = path.join(root, "cache");
    const mirrorDir = path.join(root, "mirror");
    const previous = path.join(root, "previous");
    fs.mkdirSync(dataDir);
    fs.mkdirSync(cacheDir);
    for (const [kind, content] of Object.entries({ participants, prizes, pool_quotas: quotas, awards })) {
      fs.writeFileSync(path.join(dataDir, kind + ".csv"), content);
    }
    function redirect() {
      fs.renameSync(mirrorDir, previous);
      fs.symlinkSync(dataDir, mirrorDir, "junction");
    }
    let swapOnClose = false;
    const mirrorFs = {
      ...fs.promises,
      async open(...args) {
        const handle = await fs.promises.open(...args);
        if (swapOnClose) {
          const close = handle.close.bind(handle);
          handle.close = async () => {
            await close();
            redirect();
          };
        }
        return handle;
      }
    };
    const data = csvData.loadDataFiles(dataDir);
    store = new LotteryStore(cacheDir, data, { dataDir, mirrorDir, mirrorFs });
    store.commit({ selectedPrizeId: "P01" }, data);
    const first = (await store.flushMirror()).status;
    assert.equal(first.status, "synced");
    const original = fs.readdirSync(dataDir);
    if (swapAt === "before open") redirect();
    else if (swapAt === "before rename") swapOnClose = true;
    else {
      fs.mkdirSync(previous);
      fs.renameSync(path.join(mirrorDir, help.STATE_FILENAME), path.join(previous, help.STATE_FILENAME));
      fs.symlinkSync(dataDir, path.join(mirrorDir, help.STATE_FILENAME), "junction");
    }
    store.commit({ selectedPrizeId: "P02" }, data);
    const { status } = await store.flushMirror();
    assert.equal(status.status, "error");
    assert.match(status.error, /disjoint|identity|regular file/);
    assert.equal(status.lastSyncedDigest, first.lastSyncedDigest);
    assert.equal(status.lastSyncedAt, first.lastSyncedAt);
    assert.equal(status.syncedSeq, first.syncedSeq);
    assert.equal(status.lagCommits, 1);
    assert.deepEqual(fs.readdirSync(dataDir), original);
    assert.equal(require("./lotteryState").digest(fs.readFileSync(path.join(previous, help.STATE_FILENAME))),
      first.lastSyncedDigest);
  });
}

test("USB mirror recovers across spare-stick replug (changed dev/ino and ENOENT) while rejecting backup markers", async t => {
  const lotteryState = require("./lotteryState");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lottery-mirror-replug-"));
  let store = null;
  t.after(async () => {
    try {
      if (store) {
        await store.closeMirror(200);
        await store._mirrorInFlight;
      }
    } finally {
      t.mock.reset();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const dataDir = path.join(root, "data");
  const cacheDir = path.join(root, "cache");
  const mirrorDir = path.join(root, "usb-mirror");
  const oldStick = path.join(root, "old-stick");
  fs.mkdirSync(dataDir);
  fs.mkdirSync(cacheDir);
  for (const [kind, content] of Object.entries({ participants, prizes, pool_quotas: quotas, awards })) {
    fs.writeFileSync(path.join(dataDir, kind + ".csv"), content);
  }
  const data = csvData.loadDataFiles(dataDir);
  store = new LotteryStore(cacheDir, data, { dataDir, mirrorDir, mirrorRetryMs: 120 });

  // Initial sync pins directory identity.
  store.commit({ selectedPrizeId: "P01" }, data);
  const first = await store.flushMirror(1000);
  assert.equal(first.flushed, true);
  assert.equal(first.status.status, "synced");
  const firstIdentity = { ...store.mirrorIdentity };

  // 1. Spare stick swapped onto the same path with new ino + simulated new volume dev.
  fs.renameSync(mirrorDir, oldStick);
  fs.mkdirSync(mirrorDir);
  const spareStat = fs.lstatSync(mirrorDir, { bigint: true });
  store.mirrorIdentity = { dev: spareStat.dev + 99n, ino: firstIdentity.ino };
  store.commit({ selectedPrizeId: "P02" }, data);
  const spareHash = store.hash;
  const second = await store.flushMirror(1000);
  assert.equal(second.flushed, true);
  assert.equal(second.status.status, "synced");
  assert.equal(second.status.lagCommits, 0);
  assert.equal(second.status.lastError, null);
  assert.equal(store.mirrorIdentity.dev, spareStat.dev);
  assert.equal(store.mirrorIdentity.ino, spareStat.ino);
  assert.equal(lotteryState.digest(fs.readFileSync(path.join(mirrorDir, help.STATE_FILENAME))), spareHash);

  // 2. Blank spare stick where mirror subfolder does not yet exist (ENOENT) re-creates safely.
  fs.rmSync(mirrorDir, { recursive: true, force: true });
  store.commit({ selectedPrizeId: "P01" }, data);
  const blankHash = store.hash;
  const third = await store.flushMirror(1000);
  assert.equal(third.flushed, true);
  assert.equal(third.status.status, "synced");
  assert.equal(third.status.lagCommits, 0);
  const recreatedStat = fs.lstatSync(mirrorDir, { bigint: true });
  assert.equal(store.mirrorIdentity.dev, recreatedStat.dev);
  assert.equal(store.mirrorIdentity.ino, recreatedStat.ino);
  assert.equal(lotteryState.digest(fs.readFileSync(path.join(mirrorDir, help.STATE_FILENAME))), blankHash);

  // 3. Spare stick carrying an event backup marker is still rejected at runtime.
  fs.rmSync(mirrorDir, { recursive: true, force: true });
  fs.mkdirSync(mirrorDir);
  fs.writeFileSync(path.join(mirrorDir, "manifest.sha256"), "checksum\n");
  store.commit({ selectedPrizeId: "P02" }, data);
  const blocked = await store.flushMirror(1000);
  assert.equal(blocked.flushed, false);
  assert.equal(blocked.status.status, "error");
  assert.match(blocked.status.error, /event backup archive/);
  assert.equal(fs.existsSync(path.join(mirrorDir, help.STATE_FILENAME)), false);
});

test("createApp defaults staticDir away from process.cwd() and protects external dataDir during mirror swaps", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lottery-static-default-"));
  let app = null;
  let server = null;
  t.after(async () => {
    try {
      if (app) await app.closeWatcher();
      if (server) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    } finally {
      t.mock.reset();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const dataDir = path.join(root, "data");
  const cacheDir = path.join(root, "cache");
  const mirrorDir = path.join(root, "mirror");
  const previous = path.join(root, "previous");
  for (const dir of [dataDir, cacheDir]) fs.mkdirSync(dir);
  for (const [kind, content] of Object.entries({ participants, prizes, pool_quotas: quotas, awards })) {
    fs.writeFileSync(path.join(dataDir, kind + ".csv"), content);
  }
  const offline = () => ({ online: false, checkedAt: Date.now(), studioUrl: "http://127.0.0.1:5173" });
  app = createApp({
    dataDir, cacheDir, mirrorDir, mirrorRetryMs: 500,
    avatarBridge: {
      studioUrl: offline().studioUrl, getCachedStatus: offline, checkStatus: async () => offline(),
      setState: async () => ({ ok: false }), perform: async () => ({ ok: false }),
      interrupt: async () => ({ ok: true })
    }
  });
  server = await new Promise(resolve => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const repoRoot = path.resolve(__dirname, "..");
  const serverPkg = path.join(repoRoot, "server", "package.json");
  assert.equal(fs.existsSync(serverPkg), true, "sentinel server/package.json must exist on disk");
  const leakPaths = new Set(["/server/package.json", "/package-lock.json", "/README.MD"]);
  const relativePkg = path.relative(process.cwd(), serverPkg);
  if (!path.isAbsolute(relativePkg) && !relativePkg.startsWith(".." + path.sep)) {
    leakPaths.add("/" + relativePkg.split(path.sep).join("/"));
  }
  let existingProbed = 0;
  for (const leakPath of leakPaths) {
    const file = leakPath.slice(1);
    if (fs.existsSync(path.resolve(process.cwd(), file)) || fs.existsSync(path.join(repoRoot, file))) {
      existingProbed += 1;
    }
    const res = await fetch(base + leakPath);
    assert.equal(res.status, 404, `default staticDir must not serve repo file ${leakPath}`);
  }
  assert.ok(existingProbed >= 1, "must probe at least one existing file outside staticDir");
  const initialAdmin = await (await fetch(base + "/api/state?view=admin")).json();
  const sel1 = await fetch(base + "/api/admin/select-prize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prizeId: "P01", expectedVersion: initialAdmin.version, expectedServerEpoch: initialAdmin.serverEpoch })
  });
  assert.equal(sel1.status, 200);
  for (let i = 0; i < 60 && !fs.existsSync(path.join(mirrorDir, help.STATE_FILENAME)); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(fs.existsSync(path.join(mirrorDir, help.STATE_FILENAME)), true);

  // Redirect mirrorDir to external dataDir via junction; runtime mirror must reject with disjoint error.
  fs.renameSync(mirrorDir, previous);
  fs.symlinkSync(dataDir, mirrorDir, "junction");
  const afterAdmin = await (await fetch(base + "/api/state?view=admin")).json();
  const sel2 = await fetch(base + "/api/admin/select-prize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prizeId: "P02", expectedVersion: afterAdmin.version, expectedServerEpoch: afterAdmin.serverEpoch })
  });
  assert.equal(sel2.status, 200);
  let mirrorState = null;
  for (let i = 0; i < 60; i += 1) {
    const current = await (await fetch(base + "/api/state?view=admin")).json();
    if (current.mirror?.status === "error") { mirrorState = current.mirror; break; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(mirrorState, "mirror must enter error state when redirected to external dataDir");
  assert.match(mirrorState.lastError, /disjoint/);
  assert.equal(fs.existsSync(path.join(dataDir, help.STATE_FILENAME)), false);
});
