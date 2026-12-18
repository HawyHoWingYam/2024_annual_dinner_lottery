const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter, once } = require("node:events");
const http = require("node:http");
const { Writable } = require("node:stream");
const ttsModule = require("./ttsService");
const { parse } = require("csv-parse/sync");
const csvData = require("./csvData");
const help = require("./help");
const showController = require("./showController");
const {
  neutralizeCsvFormulaCell,
  createApp, createSseHub, isWindowsReservedFilename, validateExactVideoFilename, unlinkFileWithRetry,
  isAllowedHostHeader, isAllowedCorsOrigin, cryptoRandomFloat
} = require("./server");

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
    t.mock.reset();
    await app.closeWatcher();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const api = "http://127.0.0.1:" + server.address().port + "/api";

  const videos = path.join(dataDir, "videos");
  fs.mkdirSync(videos, { recursive: true });
  const uploadUrl = api + "/admin/videos/upload";
  async function upload(filename, body, status) {
    const response = await fetch(uploadUrl, { method: "POST", headers: { "X-File-Name": filename }, body });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result.error));
    if (status === 413) assert.equal(response.headers.get("connection"), "close");
    assert.equal(result.ok, status === 200);
    return result;
  }
  async function remove(filename, status, query = "") {
    const response = await fetch(api + "/admin/videos/" + encodeURIComponent(filename) + query, { method: "DELETE" });
    const result = await response.json();
    assert.equal(response.status, status, filename);
    return result;
  }
  return { app, api, videos, dataDir, cacheDir, staticDir, upload, uploadUrl, remove };
}

async function postJson(url, body, status = 200) {
  const response = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const result = await response.json();
  assert.equal(response.status, status, result.error);
  return result;
}

test("video control passes the current playback revision and preserves rejection details", async t => {
  const { api } = await fixture(t);
  const url = api + "/admin/videos/control";
  const avatar = api + "/admin/avatar/control";
  const stale = { ok: false, code: "STALE_VIDEO_COMMAND", error: "stale command" };
  const control = t.mock.method(showController, "applyVideoControl", () => ({ ...stale, status: 409 }));
  async function checkConflict(director) {
    const { state, ...failure } = await postJson(url, { action: "stop" }, 409);
    assert.deepEqual(failure, stale);
    assert.ok(director.playbackRevision);
    assert.deepEqual(control.mock.calls.at(-1).arguments[3], { playbackRevision: director.playbackRevision });
    assert.equal(state.director.playbackRevision, director.playbackRevision);
    assert.equal(state.director.panicRevision, director.panicRevision);
  }
  const initial = await (await fetch(api + "/admin/state")).json();
  await checkConflict(initial.director);
  const panic = await postJson(avatar, { action: "panic-hide" });
  const restored = await postJson(avatar, {
    action: "restore", panicRevision: panic.state.director.panicRevision
  });
  assert.notEqual(restored.state.director.playbackRevision, initial.director.playbackRevision);
  control.mock.mockImplementation(() => stale);
  await checkConflict(restored.state.director);

  control.mock.mockImplementation(() => ({ ...stale, status: 422 }));
  assert.deepEqual(await postJson(url, {}, 422), stale);
  const plain = { ok: false, error: "invalid command" };
  control.mock.mockImplementation(() => plain);
  assert.deepEqual(await postJson(url, {}, 400), plain);
});

test("SEC-15 escapes only formula-leading CSV cells", () => {
  for (const prefix of ["=", "+", "-", "@", "\t", "\r"]) {
    for (const spaces of ["", " ", "   "]) {
      const value = spaces + prefix + "1+1";
      assert.equal(neutralizeCsvFormulaCell(value), "'" + value);
    }
  }
  for (const value of ["TKT-0001", "2026-12-18T00:00:00Z", "P01", "王小明", "Alice", "", null, undefined, 0]) {
    assert.equal(neutralizeCsvFormulaCell(value), String(value ?? ""));
  }
});

test("SEC-15 escapes drawn names only in the HTTP audit download", async t => {
  const names = ['=HYPERLINK("http://evil","x")', "+cmd|' /C calc'!A0", "-2+3", "@SUM(1,2)", "\t=1+1", "\r=1+1"];
  // Inject after parsing so roster whitespace trimming cannot remove the tab or CR.
  const load = csvData.loadDataFiles;
  t.mock.method(csvData, "loadDataFiles", dir => {
    const data = load(dir);
    names.forEach((name, i) => { data.participants[i].name = name; });
    return data;
  });
  const { api, cacheDir } = await fixture(t, { random: () => 0 });
  await postJson(api + "/stage/presence", { stageId: "csv-test" });
  const state = await (await fetch(api + "/state")).json();
  await postJson(api + "/draw", {
    prizeId: state.selectedPrizeId, requestId: "csv-test", expectedVersion: state.version, roundId: state.nextRoundId
  });
  const { records } = help.loadState(cacheDir);
  for (const name of names) assert.ok(records.some(record => record.name === name), name);
  const response = await fetch(api + "/admin/export/csv");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(response.headers.get("content-disposition"), 'attachment; filename="lottery_audit_results.csv"');
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(bytes.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
  const [headers, ...rows] = parse(bytes, { bom: true });
  assert.equal(headers.length, 13);
  assert.deepEqual(headers, help.AUDIT_HEADERS);
  const raw = records.map(help.recordToAuditRow);
  assert.deepEqual(rows, raw.map(row => row.map(cell => names.includes(cell) ? "'" + cell : cell)));
  const disk = fs.readFileSync(path.join(cacheDir, "lottery_results.csv"));
  assert.deepEqual(disk, Buffer.from(help.buildAuditCsv(records)));
  assert.deepEqual(parse(disk, { bom: true }), [headers, ...raw]);
});

test("SEC-01 Host requires a canonical loopback or bound address", () => {
  for (const host of ["127.0.0.1:8090", "localhost:8090", "[::1]:8090"]) {
    assert.equal(isAllowedHostHeader(host), true);
  }
  for (const host of [undefined, null, 123, "", " localhost", "localhost\r\n", "user@localhost",
    "localhost/path", "localhost?x", "localhost#x", "localhost:65536", "127.1", "localhost:08090",
    "evil.example:8090", "127.0.0.1.evil.example:8090", "192.168.1.50:8090"]) {
    assert.equal(isAllowedHostHeader(host, { bindHost: "127.0.0.1" }), false, String(host));
  }
  for (const bindHost of ["192.168.1.50", "0.0.0.0", "::"]) {
    assert.equal(isAllowedHostHeader("192.168.1.50:8090", { bindHost }), true);
    assert.equal(isAllowedHostHeader("evil.example:8090", { bindHost }), false);
  }
  assert.equal(isAllowedHostHeader("[fd00::1]:8090", { bindHost: "[FD00::1]" }), true);
});

test("SEC-01 API rejects forged Host even without Origin and before OPTIONS", async t => {
  const { api } = await fixture(t);
  for (const method of ["GET", "OPTIONS"]) {
    const req = http.request(api + "/state", { method, headers: { Host: "evil.example:18888" } });
    req.end();
    const [response] = await once(req, "response");
    let body = "";
    response.setEncoding("utf8");
    for await (const chunk of response) body += chunk;
    assert.equal(response.statusCode, 403);
    assert.deepEqual(JSON.parse(body), { ok: false, error: "不允許的主機位址" });
  }
});

test("SEC-01 CORS allows only matching hosts, configured Studio and dev origins", async t => {
  const studioUrl = "http://127.0.0.1:5199";
  const { api } = await fixture(t, { live2dStudioUrl: studioUrl });
  const { host, origin: base } = new URL(api);
  for (const origin of [base, base.replace("127.0.0.1", "localhost"), studioUrl,
    "http://[::1]:5199", "http://localhost:8888"]) {
    assert.equal(isAllowedCorsOrigin(origin, host, { studioUrl }), true, origin);
    const res = await fetch(api + "/state", { headers: { Origin: origin } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), origin);
  }
  for (const origin of ["http://127.0.0.1:3000", "http://localhost:9999", "http://[::1]:4000",
    "http://127.0.0.1:8080", "https://127.0.0.1:5173", "http://localhost:5173",
    "https://localhost:5199", "https://localhost:8888", "http://localhost:8888/path",
    "http://user@localhost:8888", "null", "http://evil.example"]) {
    assert.equal(isAllowedCorsOrigin(origin, host, { studioUrl }), false, origin);
    const res = await fetch(api + "/state", { headers: { Origin: origin } });
    assert.equal(res.status, 403, origin);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  }
});

test("SEC-16 prebake rejects overlap and releases on success and failure", { timeout: 10000 }, async t => {
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  let calls = 0;
  const { api } = await fixture(t, { ttsService: {
    inspectCacheCoverage: () => ({}),
    async prebakeDataset() {
      calls++;
      if (calls === 1) {
        started.resolve();
        return pending.promise;
      }
      if (calls === 2) throw new Error("failed");
      return { ok: true };
    }
  } });
  const post = () => fetch(api + "/admin/avatar/prebake", { method: "POST", signal: AbortSignal.timeout(5000) });
  const first = post();
  await started.promise;
  try {
    const conflict = await post();
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, "PREBAKE_IN_PROGRESS");
    assert.equal(calls, 1);
  } finally {
    pending.resolve({ ok: true });
  }
  assert.equal((await first).status, 200);
  const failure = await post();
  assert.equal(failure.status, 500);
  assert.deepEqual(await failure.json(), { ok: false, code: "PREBAKE_FAILED", error: "語音預熱失敗" });
  assert.equal((await post()).status, 200);
  assert.equal(calls, 3);
});

test("SEC-17 Stage and Admin HTML retain iframe support", async t => {
  const { api, staticDir } = await fixture(t);
  for (const name of ["index.html", "admin.html"]) {
    fs.writeFileSync(path.join(staticDir, name), "<!doctype html>");
    const res = await fetch(new URL(name === "index.html" ? "/" : "/admin.html", api));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(res.headers.get("content-security-policy"), null);
  }
});

test("SEC-18 raw speech length is capped before trimming and sanitizing", async t => {
  const { api } = await fixture(t);
  const sanitize = t.mock.method(ttsModule, "sanitizeNonTieredText");
  const res = await fetch(api + "/admin/avatar/speak", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: " ".repeat(2001) })
  });
  assert.equal(res.status, 400);
  assert.equal(sanitize.mock.callCount(), 0);
  assert.equal((await res.json()).error, "單次臨時播報台詞內容過長，請縮減至 2000 字以內");
});

test("SEC-19 cryptoRandomFloat returns varying finite samples in [0, 1)", () => {
  const samples = Array.from({ length: 64 }, cryptoRandomFloat);
  assert.ok(samples.every(x => Number.isFinite(x) && x >= 0 && x < 1));
  assert.ok(new Set(samples).size > 1);
});

test("playlist writes support legacy clients and reject stale or invalid preconditions", async t => {
  const { api, videos, cacheDir } = await fixture(t);
  const file = path.join(videos, "clip.mp4");
  fs.writeFileSync(file, "video");
  const config = path.join(cacheDir, "media_config.json");
  async function put(title, guards, status = 200) {
    const response = await fetch(api + "/admin/videos/playlist", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ filename: "clip.mp4", title }], ...guards })
    });
    const result = await response.json();
    assert.equal(response.status, status);
    assert.equal(result.ok, status === 200);
    if (status === 200) {
      assert.ok(result.playlistRevision);
      assert.equal(result.playlistRevision, result.state.videos.revision);
      assert.equal(result.state.videos.items[0].title, title);
    } else {
      assert.equal(result.code, "PLAYLIST_CHANGED");
      assert.equal(result.error, "影片播放清單已被其他操作更新，請重新核對最新清單後再儲存。");
    }
    return result.state;
  }

  let state = await put("legacy");
  const legacyRevision = state.videos.revision;
  for (const mode of ["nullable", "seq", "revision", "both"]) {
    const expectedShowSeq = state.showSeq;
    const expectedPlaylistRevision = " " + state.videos.revision + " ";
    const guards = {
      nullable: { expectedShowSeq: null, expectedPlaylistRevision: null },
      seq: { expectedShowSeq }, revision: { expectedPlaylistRevision },
      both: { expectedShowSeq, expectedPlaylistRevision }
    };
    const next = await put(mode, guards[mode]);
    assert.equal(next.showSeq, state.showSeq + 1);
    assert.notEqual(next.videos.revision, state.videos.revision);
    state = next;
  }

  const saved = fs.readFileSync(config);
  const expectedShowSeq = state.showSeq;
  const expectedPlaylistRevision = state.videos.revision;
  for (const guards of [
    { expectedShowSeq: expectedShowSeq - 1, expectedPlaylistRevision },
    { expectedShowSeq: String(expectedShowSeq) }, { expectedShowSeq: 1.5 },
    { expectedShowSeq, expectedPlaylistRevision: legacyRevision },
    { expectedPlaylistRevision: 42 }, { expectedPlaylistRevision: "" }
  ]) {
    const fresh = await put("rejected", guards, 409);
    assert.equal(fresh.showSeq, expectedShowSeq);
    assert.deepEqual(fresh.videos.items, state.videos.items);
    assert.equal(fresh.videos.revision, expectedPlaylistRevision);
    assert.deepEqual(fs.readFileSync(config), saved);
  }
  fs.appendFileSync(file, " changed outside the console");
  const fresh = await put("rejected", { expectedPlaylistRevision }, 409);
  assert.notEqual(fresh.videos.revision, expectedPlaylistRevision);
  assert.equal(fresh.showSeq, expectedShowSeq);
  assert.deepEqual(fs.readFileSync(config), saved);

  const play = await fetch(api + "/admin/videos/control", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "play", filename: "clip.mp4" })
  });
  assert.equal(play.status, 200);
  const playing = (await play.json()).state;
  fs.unlinkSync(file);
  const conflict = await put("missing", { expectedPlaylistRevision: playing.videos.revision }, 409);
  assert.equal(conflict.showSeq, playing.showSeq);
  assert.deepEqual(conflict.videos.items, []);
  assert.deepEqual(fs.readFileSync(config), saved);
});

function sseClient(hub, ready = true) {
  const res = Object.assign(new EventEmitter(), {
    req: new EventEmitter(), writes: [], ready, writableLength: 0,
    socket: { writableLength: 0, destroy() { this.destroyed = true; } },
    write(payload) { this.writes.push(payload); return this.ready; },
    destroy() { this.destroyed = true; },
    end() { this.writableEnded = true; }
  });
  hub.add(res, res.req);
  return res;
}

test("SSE drain resets stalls and wedged clients cannot queue pings or block healthy peers", t => {
  const hub = createSseHub({ maxBackpressureWrites: 3 });
  t.after(() => hub.close());
  const slow = sseClient(hub, false);
  const healthy = sseClient(hub);
  hub.sendInitial(slow, "connected", {});
  hub.broadcast("update", { showSeq: 1 });
  hub.heartbeat();
  assert.equal(slow.listenerCount("drain"), 1);
  assert.equal(slow.writes.length, 2);
  slow.emit("drain");
  slow.ready = true;
  hub.heartbeat();
  assert.equal(slow.writes.at(-1), ": ping\n\n");
  slow.ready = false;
  hub.broadcast("update", {});
  hub.heartbeat();
  hub.heartbeat();
  assert.equal(hub.size(), 2);
  hub.heartbeat();
  assert.equal(slow.writes.length, 4);
  assert.ok(slow.destroyed && slow.socket.destroyed);
  assert.deepEqual(slow.eventNames(), []);
  assert.deepEqual(slow.req.eventNames(), []);
  assert.equal(hub.size(), 1);
  assert.equal(healthy.writes[0], 'event: update\ndata: {"showSeq":1}\n\n');
  assert.equal(healthy.writes.filter(item => item === ": ping\n\n").length, 5);
  hub.close();
  assert.ok(healthy.writableEnded);
  assert.deepEqual(healthy.eventNames(), []);
  assert.equal(hub.size(), 0);
});

test("SSE checks combined byte limits before and after writing and isolates write failures", t => {
  const hub = createSseHub({ maxBufferedBytes: 64 });
  t.after(() => hub.close());
  for (const [responseBytes, socketBytes] of [[65, 0], [0, 65], [32, 33], [30, 30]]) {
    const res = sseClient(hub);
    res.writableLength = responseBytes;
    res.socket.writableLength = socketBytes;
    hub.broadcast("update", {});
    assert.ok(res.destroyed && res.socket.destroyed);
    assert.equal(res.writes.length, 0);
  }
  const growing = sseClient(hub);
  growing.write = () => { growing.writableLength = 65; return false; };
  const broken = sseClient(hub);
  broken.write = () => { throw new Error("disconnected"); };
  hub.broadcast("update", {});
  assert.ok(growing.destroyed && broken.destroyed);
  assert.equal(hub.size(), 0);
  for (const event of ["close", "error"]) {
    const res = sseClient(hub);
    res.emit(event);
    assert.equal(hub.size(), 0);
    assert.deepEqual(res.req.eventNames(), []);
  }
});

test("/api/events releases disconnected streams and closeWatcher ends live streams", { timeout: 5000 }, async t => {
  const { app, api } = await fixture(t, { sseHeartbeatMs: 20 });
  async function connect() {
    const [response] = await once(http.get(api + "/events"), "response");
    response.setEncoding("utf8");
    const [initial] = await once(response, "data");
    assert.match(initial, /^event: connected\ndata: /);
    assert.equal(app.getSseClientCount(), 1);
    return response;
  }
  const first = await connect();
  first.destroy();
  for (let i = 0; i < 100 && app.getSseClientCount(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(app.getSseClientCount(), 0);
  const second = await connect();
  const [ping] = await once(second, "data");
  assert.match(ping, /: ping/);
  const ended = once(second, "end");
  await app.closeWatcher();
  await ended;
  assert.equal(app.getSseClientCount(), 0);
});

const locked = code => Object.assign(new Error(code), { code });
const reserved = ["CON.mp4", "nul.webm", "AUX.extra.mp4", "COM1.mov", "LPT9.m4v"];

function lockingFs(errors = []) {
  const calls = [];
  let closed;
  return {
    ...fs, calls,
    createWriteStream(file, options) {
      closed = false;
      calls.push([file, options]);
      const stream = fs.createWriteStream(file, options);
      stream.once("close", () => { closed = true; calls.push("close"); });
      return stream;
    },
    renameSync(src, dest) {
      calls.push("rename");
      if (!closed) throw locked("EBUSY");
      if (errors.length) throw locked(errors.shift());
      fs.renameSync(src, dest);
    },
    unlinkSync(file) {
      calls.push("unlink");
      if (!closed) throw locked("EBUSY");
      fs.unlinkSync(file);
    }
  };
}

test("exclusive UUID upload closes before retrying Windows rename", async t => {
  const videoFs = lockingFs(["EPERM", "EBUSY"]);
  const f = await fixture(t, { videoFs, videoRenameRetryMs: 0 });
  await f.upload("clip.mp4", "video", 200);
  const [[file, options], ...events] = videoFs.calls;
  assert.match(file, /clip\.mp4\.\d+\.[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}\.tmp$/i);
  assert.equal(options.flags, "wx");
  assert.deepEqual(events, ["close", "rename", "rename", "rename"]);
  assert.deepEqual(fs.readdirSync(f.videos), ["clip.mp4"]);
  assert.equal(fs.readFileSync(path.join(f.videos, "clip.mp4"), "utf8"), "video");
});

for (const [name, body, status] of [["oversize", "large", 413], ["empty", "", 400], ["locked", "ok", 500]]) {
  test(name + " upload removes temp only after close", async t => {
    const videoFs = lockingFs(Array(5).fill("EPERM"));
    const f = await fixture(t, { videoFs, maxVideoUploadBytes: 3, videoRenameRetryMs: 0 });
    await f.upload("clip.mp4", body, status);
    const retries = status === 500 ? Array(5).fill("rename") : [];
    assert.deepEqual(videoFs.calls.slice(1), ["close", ...retries, "unlink"]);
    assert.deepEqual(fs.readdirSync(f.videos), []);
  });
}

test("oversize first chunk cleans up a temp created during destroy without an open event", async t => {
  const events = [];
  const videoFs = {
    ...fs,
    createWriteStream(file, options) {
      const stream = new Writable({
        destroy(err, done) {
          events.push("destroy");
          fs.writeFile(file, "", { flag: options.flags }, done);
        }
      });
      stream.once("open", () => events.push("open"));
      stream.once("close", () => events.push("close"));
      return stream;
    },
    unlinkSync(file) {
      fs.unlinkSync(file);
      events.push("unlink");
    }
  };
  const f = await fixture(t, { videoFs, maxVideoUploadBytes: 1 });
  await f.upload("clip.mp4", "large", 413);
  assert.deepEqual(events, ["destroy", "close", "unlink"]);
  assert.deepEqual(fs.readdirSync(f.videos), []);
});

test("aborted upload cleans up after opening its temp file", { timeout: 5000 }, async t => {
  const videoFs = lockingFs();
  const opened = Promise.withResolvers();
  const removed = Promise.withResolvers();
  const f = await fixture(t, { videoFs: {
    ...videoFs,
    createWriteStream(...args) {
      const stream = videoFs.createWriteStream(...args);
      stream.once("open", opened.resolve);
      return stream;
    },
    unlinkSync(file) {
      videoFs.unlinkSync(file);
      removed.resolve();
    }
  } });
  const req = http.request(f.uploadUrl, { method: "POST", headers: { "X-File-Name": "clip.mp4" } });
  req.on("error", opened.reject);
  req.write("partial");
  await opened.promise;
  req.destroy();
  await removed.promise;
  assert.deepEqual(videoFs.calls.slice(1), ["close", "unlink"]);
  assert.deepEqual(fs.readdirSync(f.videos), []);
});

test("exclusive creation collision preserves the unrelated temp file", async t => {
  const f = await fixture(t, { videoFs: {
    ...fs,
    createWriteStream(file, options) {
      fs.writeFileSync(file, "other");
      return fs.createWriteStream(file, options);
    }
  } });
  await f.upload("clip.mp4", "data", 500);
  const [file] = fs.readdirSync(f.videos);
  assert.equal(fs.readFileSync(path.join(f.videos, file), "utf8"), "other");
});

test("cleanup retries locks and accepts missing temp files", async () => {
  const errors = ["EBUSY", "EACCES", "EPERM", "ENOENT"];
  await unlinkFileWithRetry("test", { baseDelayMs: 0, fsImpl: {
    unlinkSync() { throw locked(errors.shift()); }
  } });
  assert.equal(errors.length, 0);
});

test("Windows devices and invalid exact filenames are rejected", async t => {
  for (const value of [undefined, null, 1, ["CON.mp4"]]) assert.equal(isWindowsReservedFilename(value), false);
  const f = await fixture(t);
  for (const name of reserved) await f.upload(name, "video", 400);
  for (const name of [...reserved, "NUL.mp4", "../a.mp4", "a/b.mp4", "a\\b.mp4", "a..b.mp4", ".a.mp4", "x.mp4 "]) {
    await f.remove(name, 400);
  }
  for (const name of ["..", "x\x00.mp4", "x?.mp4", "x".repeat(252) + ".mp4", "  .mp4", "x.mp4."]) {
    assert.equal(validateExactVideoFilename(name).ok, false);
  }
  assert.deepEqual(fs.readdirSync(f.videos), []);
});

test("DELETE preserves spaces, literal percent escapes and version checks", async t => {
  const f = await fixture(t);
  const single = path.join(f.videos, "clip 1.mp4");
  const double = "clip  1.mp4";
  fs.writeFileSync(single, "keep");
  await f.remove(double, 404);
  fs.writeFileSync(path.join(f.videos, double), "delete");
  for (const query of ["?expectedSizeBytes=1", "?expectedMtimeMs=1"]) {
    assert.equal((await f.remove(double, 409, query)).code, "VIDEO_CHANGED");
  }
  await f.remove(double, 200);
  await f.remove("clip%201.mp4", 404);
  assert.deepEqual(fs.readdirSync(f.videos), ["clip 1.mp4"]);
  assert.equal(fs.readFileSync(single, "utf8"), "keep");
});

test("audio serves nested regular files with nosniff and blocks invalid paths and junctions", async t => {
  const f = await fixture(t);
  const root = path.join(f.dataDir, "audio_cache");
  const dir = path.join(root, "packs", "roles-demo", "audio");
  fs.mkdirSync(dir, { recursive: true });
  async function audio(name, status) {
    const response = await fetch(f.api + "/avatar/audio/" + name);
    assert.equal(response.status, status, name);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    return response;
  }
  for (const [ext, type] of [["wav", "audio/wav"], ["mp3", "audio/mpeg"]]) {
    fs.writeFileSync(path.join(dir, "test." + ext), "audio");
    const response = await audio("packs/roles-demo/audio/test." + ext, 200);
    assert.equal(response.headers.get("content-type"), type);
    assert.equal(await response.text(), "audio");
  }
  for (const name of ["", "..%2Ftest.wav", "a%2F.%2Fx.wav", "a%5Cx.wav", ".hidden/x.wav",
    "a//x.wav", "x.txt", "CON.wav", "x%00.wav", "%20.wav", "x%3A.wav", "%2Fx.wav"]) {
    await audio(name, 400);
  }
  fs.mkdirSync(path.join(root, "dir.mp3"));
  await audio("dir.mp3", 404);
  await audio("missing.wav", 404);
  fs.writeFileSync(path.join(f.dataDir, "outside.wav"), "private");
  fs.symlinkSync(f.dataDir, path.join(root, "external"), "junction");
  await audio("external/outside.wav", 404);
});

test("audio and video fail closed when lstat reports a symbolic link", async t => {
  const f = await fixture(t);
  const root = path.join(f.dataDir, "audio_cache");
  fs.mkdirSync(root, { recursive: true });
  const files = [path.join(root, "link.wav"), path.join(f.videos, "link.mp4")];
  for (const file of files) fs.writeFileSync(file, "private");
  const lstat = fs.lstatSync;
  const lstatMock = t.mock.method(fs, "lstatSync", (file, ...args) => {
    const stat = lstat(file, ...args);
    if (files.includes(file)) stat.isSymbolicLink = () => true;
    return stat;
  });
  try {
    await f.remove("link.mp4", 404);
    const response = await fetch(f.api + "/avatar/audio/link.wav");
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  } finally {
    lstatMock.mock.restore();
  }

  // Also exercise real file links when Windows grants symlink privileges.
  const outside = path.join(f.dataDir, "outside.wav");
  fs.writeFileSync(outside, "private");
  try {
    fs.symlinkSync(outside, path.join(root, "real.wav"), "file");
    fs.symlinkSync(outside, path.join(f.videos, "real.mp4"), "file");
  } catch (err) {
    if (err.code === "EPERM" && process.platform === "win32") return;
    throw err;
  }
  await f.remove("real.mp4", 404);
  assert.equal((await fetch(f.api + "/avatar/audio/real.wav")).status, 404);
  assert.equal(fs.readFileSync(outside, "utf8"), "private");
});
