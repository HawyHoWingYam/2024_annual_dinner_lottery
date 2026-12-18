const test = require("node:test");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const { readFileSync } = require("node:fs");
const { createRoundClient } = require("./roundClient.cjs");
const {
  stageAvatarHeaders, fetchJson, postJson, buildPlaylistSavePayload, reconcilePlaylistSaveFailure
} = require("./stageClientSeams.cjs");

const view = { version: 2, showSeq: 3, nextRoundId: "r1", selectedPrizeId: "p1" };
const response = (data = { ok: true }, status = 200) => ({
  ok: status < 400, status, json: async () => data
});

test("Stage draw preserves the exact stored body and sends identity on initial, memory and reload attempts", async () => {
  const calls = [];
  const cache = new Map();
  let ids = 0;
  const makeClient = () => createRoundClient({
    stageId: "screen", isPrimary: () => true, makeRequestId: () => String(++ids),
    storage: {
      getItem: key => cache.get(key),
      setItem: (key, value) => cache.set(key, value),
      removeItem: key => cache.delete(key)
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, ...options });
      if (calls.length < 3) throw new Error("disconnect");
      return response();
    }
  });
  const client = makeClient();
  assert.equal((await client.draw(view)).uncertain, true);
  const stored = cache.get("lottery-stage:pending-draw");
  assert.deepEqual(JSON.parse(stored), {
    requestId: "1", expectedVersion: 2, expectedShowSeq: 3, roundId: "r1", prizeId: "p1"
  });
  assert.equal((await client.draw(view, "p2")).uncertain, true);
  assert.equal((await makeClient().draw(view, "p3")).ok, true);
  assert.equal(cache.size, 0);
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.url, "/api/draw");
    assert.equal(call.method, "POST");
    assert.equal(call.headers["X-Stage-Id"], "screen");
    assert.equal(call.body, stored);
  }
});

test("Stage round lookup and acknowledgment both identify the screen", async () => {
  const calls = [];
  const round = { roundId: "r1", attempt: 1, status: "pending" };
  const client = createRoundClient({
    stageId: "screen", isPrimary: () => true, onOpen() {},
    fetchImpl: async (url, { method, headers }) => {
      calls.push([method, url, headers["X-Stage-Id"]]);
      return response(method === "GET" ? { ok: true, round, prize: {}, winners: [{}] } :
        { ok: true, round: { ...round, status: "started" } });
    }
  });
  await client.sync({ ...view, round });
  assert.deepEqual(calls, [
    ["GET", "/api/rounds/r1", "screen"],
    ["POST", "/api/rounds/r1/ack", "screen"]
  ]);
});

test("Admin draw and redisplay omit the Stage header", async () => {
  const calls = [];
  const client = createRoundClient({
    storage: {}, makeRequestId: () => "admin",
    fetchImpl: async (url, { headers }) => {
      calls.push([url, Object.hasOwn(headers, "X-Stage-Id")]);
      return response();
    }
  });
  await client.draw(view);
  await client.redisplay({ ...view, round: { roundId: "r1", attempt: 1 } });
  assert.deepEqual(calls, [["/api/draw", false], ["/api/admin/rounds/r1/redisplay", false]]);
});

test("avatar headers trim valid IDs and omit missing or invalid IDs", () => {
  assert.deepEqual(stageAvatarHeaders(" screen "), { "X-Stage-Id": "screen" });
  for (const id of [undefined, null, "", "  ", 12]) assert.deepEqual(stageAvatarHeaders(id), {});
});

function pendingFetch(url, { signal }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

test("caller cancellation immediately reaches fetch and releases its listener", async () => {
  const caller = new AbortController();
  let inner;
  const task = fetchJson("/test", { signal: caller.signal }, 6000, (url, options) => {
    inner = options.signal;
    return pendingFetch(url, options);
  });
  assert.equal(getEventListeners(caller.signal, "abort").length, 1);
  caller.abort(new Error("cancel"));
  assert.equal(inner.aborted, true);
  assert.equal(inner.reason, caller.signal.reason);
  await assert.rejects(task, { code: "REQUEST_ABORTED", message: "請求已取消" });
  assert.equal(getEventListeners(caller.signal, "abort").length, 0);
});

test("pre-aborted requests reject without advancing the clock", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await assert.rejects(fetchJson("/test", { signal: AbortSignal.abort() }, 6000, pendingFetch),
    { code: "REQUEST_ABORTED" });
});

test("request timeout aborts fetch independently of the caller", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { signal } = new AbortController();
  const task = fetchJson("/test", { signal }, 50, pendingFetch);
  t.mock.timers.tick(50);
  await assert.rejects(task, { code: "REQUEST_TIMEOUT", message: "伺服器回應逾時" });
  assert.equal(signal.aborted, false);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("postJson merges headers and removes the listener on success", async () => {
  const { signal } = new AbortController();
  const result = await postJson("/test", { value: 1 }, {
    signal, headers: stageAvatarHeaders("screen")
  }, async (url, options) => {
    assert.equal(options.method, "POST");
    assert.equal(options.body, '{"value":1}');
    assert.deepEqual(options.headers, {
      "Content-Type": "application/json", Accept: "application/json", "X-Stage-Id": "screen"
    });
    return response();
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("HTTP errors retain status, message, code and payload", async () => {
  const payload = { error: "stale", code: "STALE" };
  await assert.rejects(fetchJson("/test", {}, 1000, async () => response(payload, 409)),
    { message: "stale", code: "STALE", status: 409, payload });
});

test("panic submission aborts at 20ms with Stage identity before its 6000ms timeout", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  let request;
  const submit = signal => postJson("/api/admin/avatar/control", { action: "panic-hide" }, {
    timeoutMs: 6000, signal, headers: stageAvatarHeaders("screen")
  }, (url, options) => {
    request = options;
    return pendingFetch(url, options);
  });
  setTimeout(() => controller.abort(), 20);
  const task = submit(controller.signal);
  assert.equal(request.headers["X-Stage-Id"], "screen");
  t.mock.timers.tick(19);
  assert.equal(request.signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(request.signal.aborted, true);
  await assert.rejects(task, { code: "REQUEST_ABORTED" });
});

test("Stage shortcuts identify all three avatar posts and forward panic cancellation", () => {
  const source = readFileSync(require.resolve("./index.js"), "utf8");
  const posts = [...source.matchAll(/postJson\("\/api\/admin\/avatar\/(speak|control)"[^;]+;/g)];
  assert.deepEqual(posts.map(match => match[1]), ["speak", "control", "control"]);
  for (const [post] of posts) assert.match(post, /headers:\s*stageAvatarHeaders\(projection\.stageId\)/);
  assert.match(source, /"panic-hide"\)\s*\{\s*void projection\.panic\(signal => postJson\("\/api\/admin\/avatar\/control", shortcut, \{\s*timeoutMs: 6000,\s*signal,/);
});

test("playlist payload uses only a nonblank playlist revision for concurrency", () => {
  const items = [{ id: "clip" }];
  assert.deepEqual(buildPlaylistSavePayload(items, { videos: { revision: " v2 " }, showSeq: 42 }),
    { items, expectedPlaylistRevision: "v2" });
  for (const revision of [null, undefined, "", " ", 2]) {
    assert.deepEqual(buildPlaylistSavePayload(items, { videos: { revision }, showSeq: 42 }), { items });
  }
  assert.deepEqual(buildPlaylistSavePayload(items), { items });
});

test("playlist conflict applies returned state without a refresh", async () => {
  const state = { videos: { revision: "new" } };
  const calls = [];
  const result = await reconcilePlaylistSaveFailure({
    status: 409, data: { state }, applyAdminState: (...args) => calls.push(args),
    fetchAdminState: assert.fail
  });
  assert.equal(result, true);
  assert.deepEqual(calls, [[state, true]]);
});

test("playlist conflicts without state await a forced refresh by status or code", async () => {
  for (const failure of [{ status: 409 }, { status: 400, data: { code: "PLAYLIST_CHANGED" } }]) {
    const calls = [];
    const result = await reconcilePlaylistSaveFailure({
      ...failure, applyAdminState: assert.fail,
      fetchAdminState: async options => {
        await new Promise(resolve => setImmediate(resolve));
        calls.push(options);
      }
    });
    assert.equal(result, true);
    assert.deepEqual(calls, [{ forceRender: true }]);
  }
});

test("network and unrelated playlist failures leave state alone", async () => {
  for (const failure of [
    { status: 409, networkError: "offline", data: { code: "PLAYLIST_CHANGED" } },
    { status: 400 }, { status: 500, data: { state: {} } }
  ]) {
    assert.equal(await reconcilePlaylistSaveFailure({
      ...failure, applyAdminState: assert.fail, fetchAdminState: assert.fail
    }), false);
  }
});

test("Admin playlist save wires revision and conflict handling", () => {
  const source = readFileSync(require.resolve("../admin/index.js"), "utf8");
  const save = source.match(/async function savePlaylistItems\(nextItems\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(save);
  assert.match(save, /apiRequest\("\/api\/admin\/videos\/playlist", \{\s*method: "PUT",\s*body: JSON\.stringify\(buildPlaylistSavePayload\(nextItems, ui\.state\)\)/);
  assert.match(save, /await reconcilePlaylistSaveFailure\(\{\s*status, data, networkError, applyAdminState, fetchAdminState\s*\}\)/);
});
