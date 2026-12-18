const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { setImmediate: nextTurn } = require("node:timers/promises");
const {
  createAvatarBridge, resolveStudioUrl, parseStudioOrigin, MAX_RESPONSE_BYTES
} = require("./avatarBridge");

const local = "http://127.0.0.1:5173";
const timeout = { ok: false, offline: true, status: undefined, error: "連線逾時" };
const tooBig = { ok: false, offline: true, status: 200, error: "Studio 回應過大" };

async function studio(t, handler, options = {}) {
  const server = http.createServer((req, res) => {
    req.resume();
    handler(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return createAvatarBridge({ studioUrl: "http://127.0.0.1:" + server.address().port, ...options });
}

function watchRejections(t) {
  const errors = [];
  const collect = error => errors.push(error);
  process.on("unhandledRejection", collect);
  t.after(async () => {
    await nextTurn();
    process.off("unhandledRejection", collect);
    assert.deepEqual(errors, []);
  });
}

test("only root HTTP(S) loopback origins are accepted", async () => {
  for (const url of [local, local + "/", "http://localhost:5173", "http://[::1]:5173", "https://127.0.0.1:5173"]) {
    assert.equal(parseStudioOrigin(url), new URL(url).origin);
    assert.equal(resolveStudioUrl("  " + url + " "), new URL(url).origin);
  }
  for (const raw of [null, "", "   "]) assert.equal(resolveStudioUrl(raw), local);
  let calls = 0;
  for (const raw of [
    ...["example.com", "127.0.0.2", "0.0.0.0", "localhost.evil.com", "127.0.0.1.evil.com",
      "user:pass@127.0.0.1", "127.1", "2130706433"].map(host => "http://" + host + ":5173"),
    ...["/api", "/?x=1", "/#h", "?", "#", "//", "/..", "\\", "\n", "\0"].map(s => local + s),
    "http://127.0.0.1:0", "ftp://127.0.0.1:5173", "file:///etc/passwd", "ws://localhost", "javascript:1", 42
  ]) {
    assert.equal(parseStudioOrigin(raw), null, String(raw));
    assert.equal(resolveStudioUrl(raw), null, String(raw));
    const bridge = createAvatarBridge({ studioUrl: raw, fetchImpl: () => { calls++; } });
    assert.equal(bridge.studioUrl, null);
    assert.equal((await bridge.checkStatus()).online, false);
    assert.equal((await bridge.setState()).offline, true);
  }
  assert.equal(calls, 0);
});

test("redirects fail offline without a second request", async t => {
  const paths = [];
  const bridge = await studio(t, (req, res) => {
    paths.push(req.url);
    res.writeHead(302, { Location: bridge.studioUrl + "/other" }).end();
  });
  assert.equal((await bridge.setState()).offline, true);
  assert.deepEqual(paths, ["/api/agent/state"]);
});

for (const phase of ["before headers", "mid-body"]) {
  test("timeout closes stalled request " + phase, { timeout: 3000 }, async t => {
    watchRejections(t);
    const closed = Promise.withResolvers();
    const bridge = await studio(t, (req, res) => {
      res.on("close", () => closed.resolve(res.writableEnded));
      if (phase === "mid-body") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"ok":');
      }
    }, { timeoutMs: 80 });
    const start = performance.now();
    assert.deepEqual(await bridge.setState(), timeout);
    assert.ok(performance.now() - start < 1000);
    assert.equal(await closed.promise, false);
  });
}

for (const outcome of ["reject", "resolve"]) {
  test("late fetch " + outcome + " after synchronous abort", async t => {
    watchRejections(t);
    const pending = Promise.withResolvers();
    let signal, cancelled = false;
    const bridge = createAvatarBridge({
      studioUrl: local, timeoutMs: 20,
      fetchImpl(url, options) { signal = options.signal; return pending.promise; }
    });
    assert.deepEqual(await bridge.setState(), timeout);
    assert.equal(signal.aborted, true);
    if (outcome === "reject") pending.reject(new Error("late"));
    else pending.resolve({ body: { async cancel() { cancelled = true; throw new Error("closed"); } } });
    await nextTurn();
    assert.equal(cancelled, outcome === "resolve");
  });
}

test("timeout cancels and unlocks a stream independent of fetch signal", async t => {
  watchRejections(t);
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const bridge = createAvatarBridge({ studioUrl: local, timeoutMs: 20, fetchImpl: async () => ({ ok: true, body }) });
  assert.deepEqual(await bridge.setState(), timeout);
  await nextTurn();
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

for (const mode of ["Content-Length", "chunked"]) {
  test("oversized " + mode + " closes unfinished response", { timeout: 4000 }, async t => {
    const closed = Promise.withResolvers();
    const bridge = await studio(t, (req, res) => {
      res.on("close", () => closed.resolve(res.writableEnded));
      if (mode === "Content-Length") {
        res.writeHead(400, { "Content-Length": 4097 });
        res.flushHeaders();
      } else {
        res.write('{"value":"');
        res.write("x".repeat(128 * 1024));
      }
    }, { maxResponseBytes: 4096 });
    assert.deepEqual(await bridge.setState(), { ...tooBig, status: mode === "chunked" ? 200 : 400 });
    assert.equal(await closed.promise, false);
  });
}

test("body at byte limit, invalid JSON and Studio errors", async t => {
  const raw = JSON.stringify({ ok: true }).padEnd(4096);
  const replies = [[200, raw], [200, "{not-json"], [200, "[]"], [400, '{"ok":false,"error":"bad"}']];
  const bridge = await studio(t, (req, res) => {
    const [status, text] = replies.shift();
    res.writeHead(status);
    res.end(text);
  }, { maxResponseBytes: 4096 });
  assert.deepEqual(await bridge.setState(), { ok: true, response: { ok: true } });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await bridge.setState(), { ok: false, offline: true, status: 200, error: "Studio 未回傳有效 JSON" });
  }
  assert.deepEqual(await bridge.setState(), { ok: false, offline: false, status: 400, error: "bad" });
});

test("Web streams enforce the limit before EOF and release the reader", async () => {
  for (const declared of [true, false]) {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        if (!declared) {
          controller.enqueue(new Uint8Array(1024));
          controller.enqueue(new Uint8Array(1));
        }
      },
      cancel() { cancelled = true; }
    });
    const response = new Response(body, { headers: declared ? { "Content-Length": "1025" } : {} });
    const bridge = createAvatarBridge({ studioUrl: local, maxResponseBytes: 1024, fetchImpl: async () => response });
    assert.deepEqual(await bridge.setState(), tooBig);
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  }
});

test("Web responses preserve zero delivery and distinguish reset errors", async () => {
  const replies = [
    Response.json({ ok: true, deliveredTo: 0 }), Response.json({ ok: true, deliveredTo: 2 }),
    Response.json({ ok: true, deliveredTo: 1 }), Response.json({ error: "bad" }, { status: 400 }),
    new Response("{")
  ];
  const bridge = createAvatarBridge({ studioUrl: local, fetchImpl: async () => replies.shift() });
  assert.deepEqual(await bridge.interrupt(), {
    ok: true, interrupted: true, propsCleared: true, deliveredTo: 0, delivered: false,
    resetDeliveredTo: 2, resetDelivered: true, response: { ok: true, deliveredTo: 0 }
  });
  assert.equal(bridge.getCachedStatus().online, true);
  assert.deepEqual(await bridge.interrupt(), {
    ok: false, offline: false, status: 400, error: "bad", partial: true, interrupted: true,
    propsCleared: false, deliveredTo: 1, delivered: true, response: { ok: true, deliveredTo: 1 }
  });
  assert.deepEqual(await bridge.perform(), { ok: false, offline: true, status: 200, error: "Studio 未回傳有效 JSON" });
});

test("text fallback counts UTF-8 bytes and bounds configuration", async () => {
  assert.equal(MAX_RESPONSE_BYTES, 256 * 1024);
  const send = (maxResponseBytes, text) => createAvatarBridge({
    studioUrl: local, maxResponseBytes,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => text })
  }).setState();
  assert.deepEqual(await send(1024, JSON.stringify({ value: "飯".repeat(400) })), tooBig);
  assert.equal((await send(1, "{}".padEnd(1024))).ok, true);
  assert.deepEqual(await send(NaN, "{}".padEnd(MAX_RESPONSE_BYTES + 1)), tooBig);
  assert.deepEqual(await send(2e6, "{}".padEnd(1024 * 1024 + 1)), tooBig);
});

test("json-only responses omit invalid delivery metadata", async () => {
  for (const deliveredTo of [-1, 1.5, "0", null]) {
    const response = { ok: true, deliveredTo };
    const bridge = createAvatarBridge({ studioUrl: local, fetchImpl: async () => ({ ok: true, json: async () => response }) });
    assert.deepEqual(await bridge.setState(), { ok: true, response });
  }
});

test("Studio liveness and delivery remain independent across commands and resets", async t => {
  const ack = deliveredTo => ({ ok: true, deliveredTo });
  const primary = { clientId: "stage-1", role: "stage_primary", characterId: "onigiri_mc", expressions: [], props: [] };
  const replies = [
    ["status", 200, { clients: [primary], primaryClientId: primary.clientId }],
    ["state", 200, ack(0)], ["state", 200, ack(2)],
    ["perform", 503, { ok: false, error: "NO_CONNECTED_CLIENT" }], ["perform", 200, ack(1)],
    ["interrupt", 200, ack(0)], ["state", 200, ack(0)],
    ["interrupt", 200, ack(1)], ["state", 200, ack(2)],
    ["interrupt", 200, ack(1)], ["state", 400, { error: "bad reset" }],
    ["state", 200, { ok: true }]
  ];
  const bridge = await studio(t, (req, res) => {
    const [path, status, data] = replies.shift();
    assert.equal(req.url, "/api/agent/" + path);
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
  });
  const health = await bridge.checkStatus();
  assert.equal(health.online, true);
  assert.equal(health.clientReady, true);
  assert.equal(health.characterId, primary.characterId);
  const result = n => ({ ok: true, deliveredTo: n, delivered: n > 0, response: ack(n) });
  assert.deepEqual(await bridge.setState(), result(0));
  assert.equal(bridge.getCachedStatus().online, true);
  assert.deepEqual(await bridge.setState(), result(2));
  assert.deepEqual(await bridge.perform(), { ok: false, offline: true, status: 503, error: "NO_CONNECTED_CLIENT" });
  assert.deepEqual(await bridge.perform(), result(1));
  for (const [n, resetDeliveredTo] of [[0, 0], [1, 2]]) {
    assert.deepEqual(await bridge.interrupt(), {
      ...result(n), interrupted: true, propsCleared: true, resetDeliveredTo, resetDelivered: resetDeliveredTo > 0
    });
  }
  assert.deepEqual(await bridge.interrupt(), {
    ...result(1), ok: false, offline: false, status: 400, error: "bad reset",
    interrupted: true, propsCleared: false, partial: true
  });
  assert.deepEqual(await bridge.setState(), { ok: true, response: { ok: true } });
  assert.equal(replies.length, 0);
});
