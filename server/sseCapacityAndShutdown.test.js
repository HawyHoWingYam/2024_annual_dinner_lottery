const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { createApp, createSseHub, wireGracefulShutdown } = require("./server");

const offline = () => ({ online: false, checkedAt: Date.now(), studioUrl: "http://127.0.0.1:5173" });
const offlineBridge = {
  studioUrl: offline().studioUrl, getCachedStatus: offline, checkStatus: async () => offline(),
  setState: async () => ({ ok: false }), perform: async () => ({ ok: false }),
  interrupt: async () => ({ ok: true })
};

async function fixture(t, options = {}) {
  let app, server, agent;
  const requests = new Set();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sse-capacity-"));
  t.after(async () => {
    try {
      for (const req of requests) req.destroy();
      agent?.destroy();
      try {
        await app?.closeWatcher();
      } finally {
        server?.closeAllConnections();
        if (server?.listening) await new Promise(resolve => server.close(resolve));
      }
    } finally {
      t.mock.reset();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  const [dataDir, cacheDir, staticDir] = ["data", "cache", "static"].map(name => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    return dir;
  });
  const files = {
    participants: "ticket_no,participant_id,name,department,group,role,eligible\nT1,U1,Test,Demo,DEMO,FT,Y",
    prizes: "prize_id,label,item_name,sub_items,tier,count,draw_count\nP01,Test,Book,,Small,1,1",
    pool_quotas: "pool,group,role,winner_quota,allowed_tiers\nTEAM,DEMO,FT,1,Small",
    awards: "section_id,section_title,name,department,note,winner_id,pronunciation\nA1,Test,Sample,Demo,,U1,"
  };
  for (const [name, csv] of Object.entries(files)) fs.writeFileSync(path.join(dataDir, name + ".csv"), csv);
  app = createApp({ dataDir, cacheDir, staticDir, watchFiles: false, avatarBridge: offlineBridge, ...options });
  agent = new http.Agent({ keepAlive: false, maxSockets: 64 });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const changes = new EventEmitter();
  // Express registers the hub's close handler before this listener.
  server.on("request", (req, res) => {
    res.once("close", () => changes.emit("closed"));
  });

  async function waitForCount(count) {
    const signal = AbortSignal.timeout(5000);
    while (app.getSseClientCount() !== count) await once(changes, "closed", { signal });
  }

  async function request(route, body) {
    const req = http.request({
      host: "127.0.0.1", port, agent, path: "/api/" + route,
      method: body ? "POST" : "GET", headers: body ? { "Content-Type": "application/json" } : {}
    });
    requests.add(req);
    req.once("close", () => requests.delete(req));
    const response = once(req, "response");
    req.end(body && JSON.stringify(body));
    const [res] = await response;
    res.setEncoding("utf8");
    return res;
  }

  async function json(route, body) {
    const res = await request(route, body);
    let text = "";
    for await (const chunk of res) text += chunk;
    assert.equal(res.statusCode, 200, text);
    return JSON.parse(text);
  }

  async function connect() {
    const res = await request("events");
    assert.equal(res.statusCode, 200);
    assert.match(res.headers["content-type"], /^text\/event-stream(?:;|$)/);
    assert.equal(res.headers["cache-control"], "no-cache, no-transform");
    let buffer = "";
    const chunks = res[Symbol.asyncIterator]();
    async function event(name) {
      for (;;) {
        while (!buffer.includes("\n\n")) {
          const { value, done } = await chunks.next();
          assert.equal(done, false, "unexpected EOF waiting for " + name);
          buffer += value;
        }
        const end = buffer.indexOf("\n\n");
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const prefix = "event: " + name + "\ndata: ";
        if (frame.startsWith(prefix)) return JSON.parse(frame.slice(prefix.length));
      }
    }
    await event("connected");
    async function expectEOF() {
      const closed = once(res, "close");
      for await (const chunk of chunks) buffer += chunk;
      await closed;
      assert.equal(res.readableEnded, true);
      assert.equal(res.complete, true);
    }
    return { res, event, expectEOF };
  }

  async function rejected() {
    const res = await request("events");
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers["retry-after"], "5");
    assert.equal(res.headers["cache-control"], "no-store");
    assert.match(res.headers["content-type"], /^application\/json/);
    let text = "";
    for await (const chunk of res) text += chunk;
    assert.deepEqual(JSON.parse(text), {
      ok: false, code: "SSE_CAPACITY_EXCEEDED", error: "即時連線數已達上限，請稍候重試"
    });
  }

  async function prepareSelection() {
    const { version, serverEpoch } = await json("state?view=admin");
    return () => json("admin/select-prize", {
      prizeId: "P01", expectedVersion: version, expectedServerEpoch: serverEpoch
    });
  }
  const open = count => Promise.all(Array.from({ length: count }, connect));
  return { app, server, open, rejected, waitForCount, prepareSelection };
}

async function checkBroadcast(client, select) {
  const result = await select();
  assert.equal(result.ok, true);
  let update;
  do {
    update = await client.event("update");
  } while (update.reason !== "admin-select-prize");
  assert.equal(update.version, result.state.version);
}

// Reuse the HTTP fixture in the standalone child without starting a test runner.
if (process.argv[2] === "sse-natural-exit") {
  module.exports = { fixture, checkBroadcast };
} else {
  registerTests(require("node:test"));
}

function registerTests(test) {
  const bounded = { timeout: 10000 };
  test("default SSE capacity rejects both excess requests before streaming", bounded, async t => {
    const { open, rejected } = await fixture(t);
    await open(32);
    await Promise.all([rejected(), rejected()]);
  });

  test("concurrent disconnects reclaim half and then all 32 slots", bounded, async t => {
    const { open, rejected, waitForCount } = await fixture(t);
    const clients = await open(32);
    await rejected();
    for (const client of clients.splice(0, 16)) client.res.destroy();
    await waitForCount(16);
    clients.push(...await open(16));
    await rejected();
    for (const client of clients) client.res.destroy();
    await waitForCount(0);
    await open(32);
  });

  for (const first of ["broadcast", "heartbeat"]) {
    test("SSE hub isolates mid-write failures during " + first + " and evicts stalled clients", t => {
      const hub = createSseHub({
        maxClients: 4, maxBufferedBytes: 128, maxBackpressureWrites: 2, heartbeatMs: 60000
      });
      t.after(() => hub.close());
      function add(write) {
        const req = new EventEmitter();
        const res = Object.assign(new EventEmitter(), {
          req, write, end() {}, destroy() { this.destroyed = true; },
          socket: { destroy() { this.destroyed = true; } }
        });
        assert.equal(hub.add(res, req), true);
        return res;
      }
      const frames = [];
      const broken = add(() => { throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); });
      const gone = add(function () {
        this.destroy();
        this.socket.destroy();
        this.emit("close");
        return false;
      });
      const stalled = add(() => false);
      add(frame => { frames.push(frame); return true; });
      assert.equal(hub.canAccept(), false);
      const broadcast = () => hub.broadcast("state", { seq: 1 });
      const state = 'event: state\ndata: {"seq":1}\n\n';
      const ping = ": ping\n\n";
      assert.doesNotThrow(first === "broadcast" ? broadcast : hub.heartbeat);
      assert.equal(hub.size(), 2);
      assert.equal(stalled.listenerCount("drain"), 1);
      // The initial false write starts backpressure. Two more attempts exhaust the budget.
      assert.doesNotThrow(broadcast);
      assert.equal(hub.size(), 2);
      assert.equal(stalled.listenerCount("drain"), 1);
      assert.doesNotThrow(hub.heartbeat);
      assert.deepEqual(frames, [first === "broadcast" ? state : ping, state, ping]);
      assert.equal(hub.size(), 1);
      for (const res of [broken, gone, stalled]) {
        assert.equal(res.destroyed, true);
        assert.equal(res.socket.destroyed, true);
        for (const name of ["drain", "close", "error"]) assert.equal(res.listenerCount(name), 0);
        assert.equal(res.req.listenerCount("close"), 0);
      }
      assert.equal(hub.canAccept(), true);
      add(() => true);
    });
  }

  test("admin selection reaches the surviving stream during abrupt disconnect", bounded, async t => {
    const { open, waitForCount, prepareSelection } = await fixture(t, { sseMaxClients: 2 });
    const [healthy, victim] = await open(2);
    const select = await prepareSelection();
    victim.res.socket.destroy();
    await checkBroadcast(healthy, select);
    await waitForCount(1);
    await open(1);
  });

  test("SIGTERM ends active streams and releases signals, timers and sockets", bounded, async t => {
    const resources = () => process.getActiveResourcesInfo().filter(name => /TCP|Timeout/i.test(name));
    const baseline = resources().filter(name => name === "Timeout").length;
    const { app, server, open } = await fixture(t);
    const clients = await open(4);
    const processRef = new EventEmitter();
    const exited = Promise.withResolvers();
    const exit = t.mock.fn(exited.resolve);
    wireGracefulShutdown(server, app, { processRef, exit, timeoutMs: 2000 });
    const streams = clients.map(client => client.expectEOF());
    processRef.emit("SIGTERM");
    await Promise.all([exited.promise, ...streams]);
    assert.equal(server.listening, false);
    assert.equal(app.getSseClientCount(), 0);
    for (const signal of ["SIGINT", "SIGTERM"]) assert.equal(processRef.listenerCount(signal), 0);
    assert.deepEqual(exit.mock.calls.map(call => call.arguments), [[0]]);
    await app.closeWatcher();
    await app.closeWatcher();
    // libuv can retire TCP handles after the JS close callbacks have run.
    const deadline = AbortSignal.timeout(2000);
    let active;
    do {
      await nextTurn();
      active = resources();
    } while (active.some(name => /TCP/i.test(name)) && !deadline.aborted);
    assert.deepEqual(active.filter(name => /TCP/i.test(name)), []);
    assert.ok(active.filter(name => name === "Timeout").length <= baseline, active.join(", "));
  });

  test("SSE shutdown permits natural child exit", () => {
    const script = `
      const { fixture, checkBroadcast } = require(process.argv[1]);
      (async () => {
        let cleanup;
        try {
          const { open, prepareSelection, waitForCount } = await fixture({
            after(fn) { cleanup = fn; }, mock: { reset() {} }
          });
          const [client] = await open(1);
          await checkBroadcast(client, await prepareSelection());
          client.res.destroy();
          await waitForCount(0);
        } finally {
          await cleanup?.();
        }
        console.log(JSON.stringify({ clean: true }));
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `;
    const child = spawnSync(process.execPath, ["-e", script, __filename, "sse-natural-exit"], {
      env: process.env, timeout: 8000, encoding: "utf8", windowsHide: true
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), '{"clean":true}');
  });
}
