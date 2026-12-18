const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { isStageDrawRequest } = require("./lotteryRounds");
const { createApp } = require("./server");

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lottery-guard-"));
  const dataDir = path.join(root, "data");
  const cacheDir = path.join(root, "cache");
  const staticDir = path.join(root, "static");
  for (const dir of [dataDir, cacheDir, staticDir]) fs.mkdirSync(dir);
  for (const name of ["participants.csv", "prizes.csv", "pool_quotas.csv"]) {
    fs.copyFileSync(path.join(__dirname, "data", name), path.join(dataDir, name));
  }
  const app = createApp({ dataDir, cacheDir, staticDir, ...options });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await app.closeWatcher();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const api = "http://127.0.0.1:" + server.address().port + "/api";

  async function post(route, body, headers = {}, status = 200) {
    const response = await fetch(api + route, {
      method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body)
    });
    const result = await response.json();
    assert.equal(response.status, status, route + " " + result.error);
    return result;
  }
  const state = async () => (await fetch(api + "/state")).json();
  const presence = release => post("/stage/presence", { stageId: "main", release });
  const draw = async () => {
    const view = await state();
    return { requestId: "first", prizeId: view.selectedPrizeId, roundId: view.nextRoundId,
      expectedVersion: view.version, expectedShowSeq: view.showSeq };
  };
  return { post, state, presence, draw, cacheDir, admin: async () => (await fetch(api + "/admin/state")).json() };
}

test("SEC-19 default winner selection avoids Math.random", async t => {
  const help = require("./help");
  const save = help.saveStateAtomic;
  const mathRandom = t.mock.method(Math, "random", () => { throw new Error("Math.random must not be used"); });
  // Selection is complete at this boundary. Atomic writes use Math.random for temp filenames.
  t.mock.method(help, "saveStateAtomic", (...args) => {
    assert.ok(args[1].records.length);
    mathRandom.mock.restore();
    return save(...args);
  });
  const f = await fixture(t);
  await f.post("/draw", await f.draw());
  assert.equal(mathRandom.mock.callCount(), 0);
  assert.ok((await f.admin()).records.length);
});

test("SEC-19 injected RNG reproduces the same winners", async t => {
  async function drawIds() {
    const random = t.mock.fn(() => 0);
    const f = await fixture(t, { random });
    await f.post("/draw", await f.draw());
    assert.ok(random.mock.callCount() > 0);
    const ids = (await f.admin()).records.map(record => record.participantId);
    assert.ok(ids.length && ids.every(Boolean));
    return ids;
  }
  assert.deepEqual(await drawIds(), await drawIds());
});

const privateKeys = new Set([
  "records", "stats", "health", "ticketNo", "participantId", "pool", "tier", "mirror",
  "auditPending", "currentRoundPrizeId", "datasetSummary", "cacheCoverage"
]);

function assertStageSafe(value) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    assert.ok(!privateKeys.has(key), "unexpected Stage key " + key);
    assertStageSafe(child);
  }
}

for (const [query, headers, stage] of [
  ["?view=stage", {}, true],
  ["?view=admin&view=%20StAgE%20", { "X-Client-Role": "admin" }, true],
  ["", { "X-Stage-Id": "main" }, true],
  ["", { "X-Client-Role": "stage" }, true],
  ["", { "X-Stage-Client": "true" }, true],
  ["", {}, false],
  ["", { "X-Client-Role": "admin" }, false]
]) {
  test("avatar response after draw " + query + JSON.stringify(headers), async t => {
    const f = await fixture(t, { ttsService: {
      cacheDir: os.tmpdir(), inspectCacheCoverage: () => ({}),
      resolveCachedClip: () => ({ filePath: path.join(os.tmpdir(), "synthetic.wav"), durationMs: 6000 })
    } });
    await f.presence(false);
    await f.post("/draw", await f.draw());
    assert.ok((await f.admin()).records.length);
    async function command(route, body) {
      const result = await f.post("/admin/avatar/" + route + query, body, headers);
      const { state } = result;
      assert.equal(state.showSeq, (await f.state()).showSeq);
      assert.ok(Number.isSafeInteger(state.showSeq));
      assert.ok(state.avatar);
      assert.equal(typeof state.drawKeyLocked, "boolean");
      if (stage) {
        assertStageSafe(result);
        assert.ok(state.video);
        assert.equal(state.director.panicked, body.action === "panic-hide");
      } else {
        assert.ok(Array.isArray(state.records) && state.records.length);
        assert.ok(state.stats && state.videos && state.health);
      }
      return state;
    }
    await command("control", { action: "panic-hide" });
    const { panicRevision } = (await f.admin()).director;
    await command("control", { action: "restore", panicRevision });
    assert.equal((await command("control", { action: "set-draw-key-lock", locked: true })).drawKeyLocked, true);
    await command("speak", { presetId: "countdown" });
    await command("speak", { text: "Welcome!" });
  });
}

test("stage markers distinguish absent, disabled and array-valued signals", () => {
  assert.equal(isStageDrawRequest(), false);
  assert.equal(isStageDrawRequest(null), false);
  assert.equal(isStageDrawRequest({ body: null, headers: null }), false);
  assert.equal(isStageDrawRequest({ headers: { "x-stage-client": ["0", "1"] } }), true);
  assert.equal(isStageDrawRequest({ headers: { "x-stage-client": ["0", "false"] } }), false);
  assert.equal(isStageDrawRequest({ body: { stageId: undefined }, headers: { "x-stage-id": undefined } }), false);
  for (const value of ["", " 0 ", " False "]) {
    assert.equal(isStageDrawRequest({ headers: { "x-stage-client": value } }), false);
  }
  for (const value of [" Stage ", ["admin", "stage"]]) {
    assert.equal(isStageDrawRequest({ headers: { "x-client-role": value } }), true);
  }
});

for (const [label, body, headers] of [
  ["admin offline", {}, {}],
  ["admin connected", {}, {}],
  ["admin role", {}, { "X-Client-Role": "admin" }],
  ["primary body", { stageId: "main" }, {}],
  ["primary header", {}, { "X-Stage-Id": "main" }],
  ["primary padded header", { stageId: "main" }, { "X-Stage-Id": " main " }],
  ["primary matching", { stageId: "main" }, { "X-Stage-Id": "main" }]
]) {
  test("draw accepts " + label, async t => {
    const f = await fixture(t);
    if (label !== "admin offline") assert.equal((await f.presence(false)).primary, true);
    const result = await f.post("/draw", { ...await f.draw(), ...body }, headers);
    assert.equal(result.ok, true);
    assert.equal(result.replayed, false);
  });
}

function snapshot(dir) {
  return fs.readdirSync(dir).filter(name => /^(state\.json.*|lottery_results\.csv)$/.test(name)).map(name => {
    const file = path.join(dir, name);
    return [name, fs.statSync(file).mtimeMs, fs.readFileSync(file)];
  });
}

test("secondary, stale and malformed draws cannot mutate state, consume RNG or replay", async t => {
  let samples = 0;
  const f = await fixture(t, { random: () => { samples++; return 0; } });
  async function reject(draw, body, headers) {
    const before = snapshot(f.cacheDir);
    const count = samples;
    const state = await f.state();
    const result = await f.post("/draw", { ...draw, ...body }, headers, 409);
    assert.equal(result.ok, false);
    assert.equal(result.code, "STAGE_NOT_PRIMARY");
    assert.equal(result.error, "只接受主投影或控制台開抽。");
    assert.doesNotMatch(JSON.stringify(result), /"(tier|pool|role|ticketNo|participantId)"\s*:/);
    const after = await f.state();
    for (const key of ["version", "showSeq", "nextRoundId", "selectedPrizeId"]) {
      assert.deepEqual(result.state[key], state[key]);
      assert.deepEqual(after[key], state[key]);
    }
    assert.deepEqual(snapshot(f.cacheDir), before);
    assert.equal(samples, count);
  }
  await reject(await f.draw(), { stageId: "main" });
  await f.presence(false);
  const draw = await f.draw();
  for (const stageId of ["other", "", null, 1, ["main"]]) await reject(draw, { stageId });
  for (const headers of [{ "X-Stage-Id": "other" }, { "X-Stage-Id": "" },
    { "X-Client-Role": "stage" }, { "X-Stage-Client": "1" }]) await reject(draw, {}, headers);
  await reject(draw, { stageId: "main" }, { "X-Stage-Id": "other" });
  await reject(draw, { stageId: "other" }, { "X-Stage-Id": "main" });
  await reject(draw, { stageId: null }, { "X-Stage-Id": "main" });
  const first = await f.post("/draw", { ...draw, stageId: "main" });
  assert.equal(first.replayed, false);
  for (const headers of [{}, { "X-Stage-Id": "main" }]) {
    const replay = await f.post("/draw", draw, headers);
    assert.equal(replay.replayed, true);
    assert.equal(replay.roundId, first.roundId);
  }
  await reject(draw, { stageId: "other" });
  await f.presence(true);
  await reject(draw, { stageId: "main" });
});
