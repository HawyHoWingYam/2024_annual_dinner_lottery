const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const { Writable } = require("node:stream");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter, once } = require("node:events");
const chokidar = require("chokidar");
const { LotteryStore } = require("./lotteryStore");
const showController = require("./showController");
const { createApp, createSseHub, isAllowedCorsOrigin, wireGracefulShutdown } = require("./server");

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "server-seams-"));
  const dataDir = path.join(root, "data");
  const cacheDir = path.join(root, "cache");
  const staticDir = path.join(root, "static");
  for (const dir of [dataDir, cacheDir, staticDir]) fs.mkdirSync(dir);
  for (const name of ["participants.csv", "prizes.csv", "pool_quotas.csv"]) {
    fs.copyFileSync(path.join(__dirname, "data", name), path.join(dataDir, name));
  }
  // CI replaces server/data/awards.csv with synthetic sections, so pin a known section here.
  fs.writeFileSync(path.join(dataDir, "awards.csv"),
    "\uFEFFsection_id,section_title,name,department\r\nAWD-01,測試環節一,示例0001,測試部\r\n", "utf8");
  const app = createApp({ dataDir, cacheDir, staticDir, ...options });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    t.mock.reset();
    await app.closeWatcher();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const port = server.address().port;
  const api = "http://127.0.0.1:" + port + "/api";
  async function post(route, body, status = 200, headers = {}) {
    const res = await fetch(api + route, {
      method: "POST", headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body)
    });
    const result = await res.json();
    assert.equal(res.status, status, route + " " + result.error);
    return result;
  }
  async function cors(origin, status, host = "127.0.0.1:" + port) {
    const req = http.get(api + "/state?view=stage", { headers: { Host: host, Origin: origin } });
    const [res] = await once(req, "response");
    res.resume();
    assert.equal(res.statusCode, status, origin);
    assert.equal(res.headers["access-control-allow-origin"], status === 200 ? origin : undefined);
  }
  return { api, port, post, cors, app, server };
}

test("L01 transient watcher errors warn without stopping the server", async t => {
  const watcher = new EventEmitter();
  watcher.close = async () => {};
  t.mock.method(chokidar, "watch", () => watcher);
  await fixture(t, { watchFiles: true });
  const warn = t.mock.method(console, "warn", () => {});
  for (const code of ["EPERM", "EBUSY", "ENOENT"]) {
    assert.doesNotThrow(() => watcher.emit("error", Object.assign(new Error(code), { code })));
    assert.deepEqual(warn.mock.calls.at(-1).arguments, ["檔案監聽暫時異常:", code]);
  }
});

test("L02 SSE hub releases capacity on disconnect, error and eviction", t => {
  const hub = createSseHub();
  t.after(() => hub.close());
  assert.equal(hub.maxClients, 32);
  const clients = Array.from({ length: 33 }, () => new EventEmitter());
  for (const client of clients.slice(0, 32)) assert.equal(hub.add(client), true);
  assert.equal(hub.canAccept(), false);
  assert.equal(hub.add(clients[0]), true);
  assert.equal(hub.add(clients[32]), false);
  clients[0].emit("close");
  assert.equal(hub.add(clients[32]), true);
  clients[1].emit("error", new Error("disconnected"));
  assert.equal(hub.add(clients[0]), true);
  clients[2].writableLength = 300 * 1024;
  assert.equal(hub.sendInitial(clients[2], "connected", {}), false);
  assert.equal(hub.canAccept(), true);
  assert.equal(hub.add(clients[1]), true);
});

test("L02 HTTP rejects excess streams before SSE headers and reuses a closed slot", async t => {
  const { api, server } = await fixture(t, { sseMaxClients: 2 });
  async function openStream() {
    const [res] = await once(http.get(api + "/events", { agent: false }), "response");
    assert.equal(res.statusCode, 200);
    assert.match(res.headers["content-type"], /^text\/event-stream/);
    res.resume();
    return res;
  }
  const request = once(server, "request");
  const first = await openStream();
  const [, response] = await request;
  await openStream();
  const rejected = await fetch(api + "/events", { signal: AbortSignal.timeout(5000) });
  assert.equal(rejected.status, 503);
  assert.equal(rejected.headers.get("retry-after"), "5");
  assert.equal(rejected.headers.get("cache-control"), "no-store");
  assert.match(rejected.headers.get("content-type"), /^application\/json/);
  assert.deepEqual(await rejected.json(), {
    ok: false, code: "SSE_CAPACITY_EXCEEDED", error: "即時連線數已達上限，請稍候重試"
  });
  const closed = once(response, "close");
  first.destroy();
  await closed;
  await openStream();
});

for (const first of ["mirror", "server"]) {
  test("L04 signal waits for both closures when " + first + " finishes first", async t => {
    const processRef = new EventEmitter();
    const server = new EventEmitter();
    const mirror = Promise.withResolvers();
    const httpClosed = Promise.withResolvers();
    const exited = Promise.withResolvers();
    server.listening = true;
    server.close = t.mock.fn(callback => httpClosed.promise.then(callback));
    server.closeIdleConnections = t.mock.fn();
    const app = { closeWatcher: t.mock.fn(() => mirror.promise) };
    const exit = t.mock.fn(exited.resolve);
    const { shutdown } = wireGracefulShutdown(server, app, { processRef, exit });
    processRef.emit("SIGTERM");
    processRef.emit("SIGINT");
    await shutdown();
    assert.equal(processRef.listenerCount("SIGINT"), 0);
    assert.equal(processRef.listenerCount("SIGTERM"), 0);
    assert.equal(app.closeWatcher.mock.callCount(), 1);
    assert.equal(server.close.mock.callCount(), 1);
    assert.equal(server.closeIdleConnections.mock.callCount(), 1);
    const [early, late] = first === "mirror" ? [mirror, httpClosed] : [httpClosed, mirror];
    early.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(exit.mock.callCount(), 0);
    late.resolve();
    assert.equal(await exited.promise, 0);
    assert.equal(exit.mock.callCount(), 1);
  });
}

test("L04 normal HTTP close detaches signal listeners without exiting", async t => {
  const { server, app } = await fixture(t);
  const processRef = new EventEmitter();
  const exit = t.mock.fn();
  wireGracefulShutdown(server, app, { processRef, exit });
  const closed = once(server, "close");
  server.close();
  await closed;
  assert.equal(processRef.listenerCount("SIGINT"), 0);
  assert.equal(processRef.listenerCount("SIGTERM"), 0);
  assert.equal(exit.mock.callCount(), 0);
});

test("L04 duplicate close awaits one mirror flush even if watcher close rejects", async t => {
  const watcher = new EventEmitter();
  watcher.close = t.mock.fn(async () => { throw new Error("watcher failed"); });
  t.mock.method(chokidar, "watch", () => watcher);
  const { app } = await fixture(t, { watchFiles: true });
  t.mock.method(console, "error", () => {});
  const flush = Promise.withResolvers();
  const closeMirror = t.mock.method(LotteryStore.prototype, "closeMirror", () => flush.promise);
  let closing;
  try {
    closing = app.closeWatcher();
    let settled = false;
    closing.then(() => { settled = true; });
    assert.equal(app.closeWatcher(), closing);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(watcher.close.mock.callCount(), 1);
    assert.equal(closeMirror.mock.callCount(), 1);
    assert.deepEqual(closeMirror.mock.calls[0].arguments, [2500]);
    assert.equal(settled, false);
  } finally {
    flush.resolve();
    closeMirror.mock.restore();
  }
  await closing;
  assert.equal(app.closeWatcher(), closing);
});

for (const [route, body, error] of [
  ["/stage/select-prize", { direction: 1 }, "只接受主投影切換獎項。"],
  ["/stage/awards/navigate", { action: "advance" }, "只接受正式主投影翻頁"],
  ["/stage/video-telemetry", { ended: true }, "只接受正式主投影回報"]
]) {
  test("S07 requires primary ownership on " + route, async t => {
    const { api, post } = await fixture(t);
    if (route.includes("awards")) await post("/admin/awards/present", { sectionId: "AWD-01" });
    const telemetry = t.mock.method(showController, "applyVideoTelemetry");
    async function snapshot() {
      const { version, selectedPrizeId, showSeq, award } = await (await fetch(api + "/state?view=stage")).json();
      return { version, selectedPrizeId, showSeq, award };
    }
    for (const connected of [false, true]) {
      if (connected) assert.equal((await post("/stage/presence", { stageId: "main" })).primary, true);
      const before = await snapshot();
      for (const [fields, headers] of [
        [{}, {}], [{ stageId: "other" }, {}], [{}, { "X-Stage-Id": "other" }],
        [{ stageId: "main" }, { "X-Stage-Id": "other" }]
      ]) {
        const result = await post(route, { ...body, ...fields }, 409, headers);
        assert.equal(result.error, error);
        if (route.endsWith("select-prize")) assert.equal(result.code, "NOT_PRIMARY");
      }
      assert.deepEqual(await snapshot(), before);
      assert.equal(telemetry.mock.callCount(), 0);
    }
    await post(route, { ...body, stageId: "main" });
    await post(route, body, 200, { "X-Stage-Id": "main" });
  });
}

test("S08 Studio CORS accepts only loopback origins with matching protocol and port", () => {
  const allowed = (studioUrl, origin = "http://localhost:5173") =>
    isAllowedCorsOrigin(origin, "localhost:18888", { studioUrl });
  for (const url of ["https://evil.example", "http://192.168.1.10:5173"]) {
    assert.equal(allowed(url, url), false);
  }
  for (const url of [null, 42, "http://user:pass@localhost:5173", "http://localhost:5173/path",
    "http://localhost:5173?q", "http://localhost:5173#x", "http://localhost:5173\\",
    "http://localhost:5173\n", "http://localhost:99999"]) {
    assert.equal(allowed(url), false);
  }
  assert.equal(allowed("http://localhost:0", "http://localhost:0"), false);
  for (const url of ["http://127.0.0.1:5173/", "http://LOCALHOST:5173", "http://[::1]:5173"]) {
    assert.equal(allowed(url), true);
    assert.equal(allowed(url, "https://localhost:5173"), false);
    assert.equal(allowed(url, "http://localhost:5174"), false);
  }
});

test("S08 HTTP uses the active Studio bridge and respects disabled Studio", async t => {
  const previous = process.env.MC_NO_STUDIO;
  t.after(() => {
    if (previous === undefined) delete process.env.MC_NO_STUDIO;
    else process.env.MC_NO_STUDIO = previous;
  });
  delete process.env.MC_NO_STUDIO;
  const bridge = studioUrl => ({ studioUrl, getCachedStatus: () => ({ checkedAt: Date.now(), online: false }) });
  const raw = "http://localhost:5173";
  const custom = await fixture(t, { avatarBridge: bridge("http://127.0.0.1:5182"), live2dStudioUrl: raw });
  await custom.cors("http://localhost:5182", 200);
  await custom.cors(raw, 403);
  const disabled = await fixture(t, { avatarBridge: bridge(null) });
  await disabled.cors(raw, 403);
  const remote = await fixture(t, { live2dStudioUrl: "https://evil.example" });
  await remote.cors("https://evil.example", 403);
  await remote.cors(raw, 403);
  process.env.MC_NO_STUDIO = "1";
  const offline = await fixture(t);
  await offline.cors(raw, 403);
});

test("S12 ignored reports leave state and the live SSE stream untouched", async t => {
  const { api, post } = await fixture(t);
  const stageId = "main";
  await post("/stage/presence", { stageId });
  const stream = await fetch(api + "/events", { signal: AbortSignal.timeout(5000) });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel());
  let original;
  t.mock.method(showController, "applyVideoTelemetry", (state, body) => {
    if (body.stale) original = state;
    else assert.equal(state, original);
    const showState = { ...state, telemetry: { marker: body.stale ? "stale" : "accepted" } };
    return body.stale ? { showState, stateChanged: false, ignored: true } : { showState, stateChanged: false };
  });
  const report = stale => post("/stage/video-telemetry", { stageId, stale });
  assert.deepEqual(await report(true), { ok: true, stateChanged: false, ignored: true });
  assert.deepEqual(await report(false), { ok: true, stateChanged: false });
  // The accepted event follows any earlier writes on the same ordered stream.
  let events = "";
  while (!events.includes('"accepted"')) {
    const { done, value } = await reader.read();
    assert.equal(done, false);
    events += value;
  }
  assert.equal(events.match(/^event: telemetry$/gm)?.length, 1);
  assert.doesNotMatch(events, /stale|video-ended/);
});

test("S13 DNS targets require an explicit matching bind host", () => {
  const host = "lottery.lan:18888";
  const evil = "evil.example:18888";
  for (const bindHost of [undefined, "0.0.0.0", "::", "127.0.0.1", "lottery.lan"]) {
    assert.equal(isAllowedCorsOrigin("http://" + evil, evil, { bindHost }), false);
    assert.equal(isAllowedCorsOrigin("http://" + host, host, { bindHost }), bindHost === "lottery.lan");
  }
  assert.equal(isAllowedCorsOrigin("https://STAGE.local:18888", "stage.local:18888", { bindHost: "STAGE.LOCAL" }), true);
  assert.equal(isAllowedCorsOrigin("http://lottery.lan:9999", host, { bindHost: "lottery.lan" }), false);
  assert.equal(isAllowedCorsOrigin("http://" + evil, host, { bindHost: "lottery.lan" }), false);
  assert.equal(isAllowedCorsOrigin("http://192.168.1.50:18888", "192.168.1.50:18888"), true);
});

test("S13 HTTP permits the configured DNS host on the matching port", async t => {
  const { port, cors } = await fixture(t, { bindHost: "lottery.lan" });
  const host = "lottery.lan:" + port;
  const evil = "evil.example:" + port;
  await cors("http://" + host, 200, host);
  await cors("http://lottery.lan:9999", 403, host);
  await cors("http://" + evil, 403, host);
  await cors("http://" + evil, 403, evil);
});

async function expectApiError(url, options, status, code, error) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
  assert.equal(res.status, status, url);
  assert.equal(res.headers.get("x-powered-by"), null);
  assert.match(res.headers.get("content-type"), /^application\/json/);
  const body = await res.text();
  assert.doesNotMatch(body, /secret|internal\.js|stack|<html/i);
  assert.deepEqual(JSON.parse(body), { ok: false, code, error });
  return res.headers;
}

function jsonPost(body) {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body };
}

test("EP-01 avatar rejections reach the JSON error handler", async t => {
  const failure = new Error(String.raw`secret C:\secret\internal.js`);
  const reject = async () => { throw failure; };
  const log = t.mock.method(console, "error", () => {});
  const { api } = await fixture(t, {
    avatarBridge: { checkStatus: reject },
    ttsService: { inspectCacheCoverage: () => ({}), refreshPacks: reject }
  });
  // The director catches clip lookup failures internally. Throw before dispatch.
  t.mock.method(require("./ttsService"), "sanitizeNonTieredText", () => { throw failure; });
  for (const [route, options] of [
    ["status", {}],
    ["control", jsonPost('{"action":"refresh-pack"}')],
    ["speak", jsonPost('{"text":"hello"}')]
  ]) {
    const headers = await expectApiError(api + "/admin/avatar/" + route, options,
      500, "INTERNAL_ERROR", "伺服器內部錯誤");
    assert.equal(headers.get("x-content-type-options"), "nosniff");
  }
  assert.equal(log.mock.calls.filter(call => call.arguments[1] === failure).length, 3);
});

test("EP-01 parser failures and other client errors use safe JSON", async t => {
  const { api } = await fixture(t, {
    avatarBridge: { async checkStatus() { throw Object.assign(new Error("secret"), { statusCode: 422 }); } }
  });
  const url = api + "/stage/presence";
  await expectApiError(url, jsonPost('{"secret":'), 400, "INVALID_JSON", "無效的 JSON 請求內容");
  await expectApiError(url, jsonPost(JSON.stringify({ stageId: "a".repeat(5 * 1024 * 1024) })),
    413, "PAYLOAD_TOO_LARGE", "請求內容過大");
  await expectApiError(api + "/admin/avatar/status", {}, 422, "BAD_REQUEST", "無效的請求內容");
});

test("EP-02 video and prebake errors keep filesystem details in server logs", async t => {
  const failure = Object.assign(new Error(String.raw`secret C:\secret\disk\vid.mp4`), { code: "EPERM" });
  const fail = () => { throw failure; };
  const log = t.mock.method(console, "error", () => {});
  const videoFs = { ...fs, lstatSync: fail, renameSync: fail };
  const { api } = await fixture(t, {
    videoFs, videoRenameRetryMs: 1,
    ttsService: { inspectCacheCoverage: () => ({}), async prebakeDataset() { throw failure; } }
  });
  const video = api + "/admin/videos/vid.mp4";
  await expectApiError(video, { method: "DELETE" }, 500, "VIDEO_STAT_FAILED", "讀取影片資訊失敗");
  const upload = { method: "POST", headers: { "X-File-Name": "vid.mp4" }, body: "video" };
  await expectApiError(api + "/admin/videos/upload", upload, 500, "VIDEO_SAVE_FAILED", "儲存影片檔案失敗");
  videoFs.createWriteStream = () => new Writable({
    write(chunk, encoding, callback) { callback(failure); }
  });
  await expectApiError(api + "/admin/videos/upload", upload, 500, "VIDEO_WRITE_FAILED", "寫入影片檔案失敗");
  videoFs.createWriteStream = () => {
    const stream = new Writable();
    stream.once("pipe", req => req.emit("error", failure));
    return stream;
  };
  await expectApiError(api + "/admin/videos/upload", upload, 400, "VIDEO_UPLOAD_STREAM_ERROR", "讀取上傳串流失敗");
  videoFs.lstatSync = () => ({ isFile: () => true, isSymbolicLink: () => false });
  videoFs.unlinkSync = fail;
  await expectApiError(video, { method: "DELETE" }, 500, "VIDEO_DELETE_FAILED", "刪除影片失敗");
  await expectApiError(api + "/admin/avatar/prebake", { method: "POST" },
    500, "PREBAKE_FAILED", "語音預熱失敗");
  assert.equal(log.mock.calls.filter(call => call.arguments[1] === failure).length, 6);
});

test("EP-07 / EP-08 status is uncached and API misses omit the request URL", async t => {
  const { api } = await fixture(t, { avatarBridge: { checkStatus: async () => ({ online: false }) } });
  const res = await fetch(api + "/admin/avatar/status");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-powered-by"), null);
  assert.equal((await res.json()).ok, true);
  await expectApiError(api + "/does-not-exist?secret=abc<tag>", {}, 404, "NOT_FOUND", "找不到 API 路徑");
});

function videoUpload(filename = "clip.mp4", body = Buffer.from("video")) {
  return { method: "POST", headers: { "X-File-Name": filename }, body, signal: AbortSignal.timeout(10000) };
}

async function expectSuccess(url, options) {
  const res = await fetch(url, options);
  const body = await res.json();
  assert.equal(res.status, 200, url + " " + body.error);
  assert.equal(body.ok, true);
  return body;
}

test("EP-03 rejects overlapping video uploads until the first write completes", { timeout: 15000 }, async t => {
  const started = Promise.withResolvers();
  const videoFs = {
    ...fs,
    createWriteStream(file) {
      const chunks = [];
      return new Writable({
        write(chunk, encoding, callback) {
          chunks.push(chunk);
          callback();
        },
        final(callback) {
          started.resolve(() => fs.writeFile(file, Buffer.concat(chunks), callback));
        }
      });
    }
  };
  const { api } = await fixture(t, { videoFs });
  const url = api + "/admin/videos/upload";
  const first = expectSuccess(url, videoUpload());
  const finish = await Promise.race([started.promise, first.then(() => assert.fail("write was not held"))]);
  videoFs.createWriteStream = fs.createWriteStream;
  try {
    await expectApiError(url, videoUpload("other.mp4"), 409, "UPLOAD_IN_PROGRESS",
      "目前已有影片正在上傳中，請稍候完成後再試。");
  } finally {
    finish();
    await first;
  }
  const next = videoUpload("other.mp4");
  next.headers["Content-Type"] = "application/octet-stream";
  await expectSuccess(url + "/", next);
});

test("EP-03 upload failures allow an immediate retry after cleanup", async t => {
  const videoFs = { ...fs };
  const { api } = await fixture(t, { videoFs, maxVideoUploadBytes: 5, videoRenameRetryMs: 1 });
  const url = api + "/admin/videos/upload";
  const failure = new Error("simulated video failure");
  const fail = () => { throw failure; };
  t.mock.method(console, "error", () => {});
  async function retryAfter(status, options = videoUpload(), code) {
    const res = await fetch(url, options);
    const body = await res.json();
    assert.equal(res.status, status);
    assert.equal(body.ok, false);
    if (code) assert.equal(body.code, code);
    Object.assign(videoFs, fs);
    await expectSuccess(url, videoUpload());
  }
  await retryAfter(400, videoUpload("CON.mp4"));
  await retryAfter(400, videoUpload("clip.mp4", null));
  await retryAfter(413, videoUpload("clip.mp4", Buffer.alloc(6)));
  for (const event of ["aborted", "close", "error"]) {
    videoFs.createWriteStream = () => {
      const stream = new Writable();
      stream.once("pipe", req => req.emit(event, failure));
      return stream;
    };
    await retryAfter(event === "error" ? 400 : 499);
  }
  videoFs.createWriteStream = () => new Writable({
    write(chunk, encoding, callback) { callback(failure); }
  });
  await retryAfter(500, videoUpload(), "VIDEO_WRITE_FAILED");
  for (const method of ["mkdirSync", "createWriteStream"]) {
    videoFs[method] = fail;
    await retryAfter(500, videoUpload(), "VIDEO_WRITE_FAILED");
  }
  videoFs.renameSync = fail;
  await retryAfter(500, videoUpload(), "VIDEO_SAVE_FAILED");
  t.mock.method(require("./mediaStore"), "saveMediaConfigAtomic", fail, { times: 1 });
  await retryAfter(500, videoUpload(), "VIDEO_SAVE_FAILED");
});

test("EP-03 rejects non-JSON mutations before parsing and preserves state", async t => {
  let prebakes = 0;
  const { api } = await fixture(t, {
    ttsService: {
      inspectCacheCoverage: () => ({}),
      async prebakeDataset() { prebakes++; return { ok: true }; }
    }
  });
  const prebake = api + "/admin/avatar/prebake";
  const clip = api + "/admin/videos/clip.mp4";
  const upload = videoUpload();
  upload.headers["Content-Type"] = "application/octet-stream";
  await expectSuccess(api + "/admin/videos/upload", upload);
  const showSeq = async () => (await (await fetch(api + "/state?view=stage")).json()).showSeq;
  const before = await showSeq();
  assert.ok(Number.isInteger(before));
  for (const [method, url] of [
    ["POST", prebake], ["PUT", api + "/admin/videos/playlist"], ["PATCH", prebake], ["DELETE", clip]
  ]) {
    for (const headers of [
      { "Content-Type": "text/plain", "Content-Length": 2 },
      { "Content-Type": "text/plain; charset=utf-8", "Content-Length": 2 },
      { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": 2 },
      { "Content-Type": "multipart/form-data; boundary=x", "Content-Length": 2 },
      { "Content-Length": 2 },
      { "Transfer-Encoding": "chunked" }
    ]) {
      const req = http.request(url, { method, headers, signal: AbortSignal.timeout(10000) });
      req.end("{}");
      const [res] = await once(req, "response");
      let body = "";
      for await (const chunk of res.setEncoding("utf8")) body += chunk;
      assert.equal(res.statusCode, 415, method + " " + JSON.stringify(headers));
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      assert.deepEqual(JSON.parse(body), {
        ok: false, code: "UNSUPPORTED_MEDIA_TYPE", error: "請求須使用 application/json 格式"
      });
    }
  }
  for (const [method, url] of [["POST", prebake], ["DELETE", clip]]) {
    const headers = await expectApiError(url, { method, headers: { "Content-Type": "text/plain" } },
      415, "UNSUPPORTED_MEDIA_TYPE", "請求須使用 application/json 格式");
    assert.equal(headers.get("x-content-type-options"), "nosniff");
  }
  assert.equal(prebakes, 0);
  assert.equal(await showSeq(), before);
  for (const type of ["application/json", "application/json; charset=utf-8", "APPLICATION/JSON"]) {
    await expectSuccess(prebake, { method: "POST", headers: { "Content-Type": type }, body: "{}" });
  }
  await expectSuccess(prebake, { method: "POST" });
  assert.equal(prebakes, 4);
  await expectSuccess(clip, { method: "DELETE" });
});
