const test = require("node:test");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parse: parseCsv } = require("csv-parse/sync");
const xlsxModule = require("node-xlsx");

const xlsx = xlsxModule && typeof xlsxModule.parse === "function" ? xlsxModule : xlsxModule.default;

const { createApp } = require("./server");
const csvData = require("./csvData");
const { AUDIT_HEADERS } = require("./help");

const REPO_DATA_DIR = path.join(__dirname, "data");
const FORBIDDEN_STAGE_KEYS = new Set(["tier", "pool", "role", "ticketNo", "participantId"]);

function assertNoForbiddenKeys(obj, pathPrefix = "$") {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => assertNoForbiddenKeys(item, `${pathPrefix}[${idx}]`));
    return;
  }
  for (const [key, value] of Object.entries(obj)) {
    assert.equal(
      FORBIDDEN_STAGE_KEYS.has(key),
      false,
      `Forbidden stage field "${key}" leaked at ${pathPrefix}.${key}`
    );
    assertNoForbiddenKeys(value, `${pathPrefix}.${key}`);
  }
}

async function closeInOrder(closers) {
  let firstErr;
  for (const close of closers) {
    try {
      await close();
    } catch (err) {
      firstErr ??= err;
    }
  }
  if (firstErr) throw firstErr;
}

function createTempFixture({ copyDefaultData = true, t = null } = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "lottery-server-test-"));
  const dataDir = path.join(rootDir, "data");
  const cacheDir = path.join(rootDir, "cache");
  const staticDir = path.join(rootDir, "static");

  const closers = [];
  let cleaned = false;
  const fixture = {
    rootDir,
    dataDir,
    cacheDir,
    staticDir,
    cleanup() {
      if (cleaned) return;
      fs.rmSync(rootDir, { recursive: true, force: true });
      cleaned = true;
    },
    track(resource) {
      closers.push(typeof resource === "function" ? resource : () => resource.close());
      return resource;
    },
    async teardown() {
      await closeInOrder([...closers.splice(0).reverse(), fixture.cleanup]);
    }
  };
  if (t && typeof t.after === "function") t.after(() => fixture.teardown());

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(staticDir, { recursive: true });

  fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><html><body>Stage</body></html>", "utf8");
  fs.writeFileSync(path.join(staticDir, "admin.html"), "<!doctype html><html><body>Admin</body></html>", "utf8");

  if (copyDefaultData) {
    for (const filename of ["participants.csv", "prizes.csv", "pool_quotas.csv"]) {
      fs.copyFileSync(path.join(REPO_DATA_DIR, filename), path.join(dataDir, filename));
    }
  }
  return fixture;
}

function createStubAvatarBridge() {
  const getCachedStatus = () => ({
    online: false, studioUrl: null, characterId: null, expressions: [], props: [],
    checkedAt: Date.now(), lastError: "stubbed in server.test.js"
  });
  return {
    studioUrl: null,
    getCachedStatus,
    async checkStatus() { return getCachedStatus(); },
    async setState() { return { ok: true }; },
    async perform() { return { ok: true }; },
    async interrupt() { return { ok: true }; }
  };
}

async function startTestServer(options = {}) {
  const app = createApp(options.avatarBridge !== undefined || options.live2dStudioUrl !== undefined
    ? options
    : { ...options, avatarBridge: createStubAvatarBridge() });
  let server;
  try {
    await new Promise((resolve, reject) => {
      server = app.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
      server.once("error", reject);
    });
  } catch (err) {
    await app.closeWatcher().catch(() => {});
    throw err;
  }
  let closePromise;
  const srv = {
    app,
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close() {
      return closePromise ??= closeInOrder([
        () => app.closeWatcher(),
        () => server.closeIdleConnections?.(),
        () => new Promise((resolve, reject) => {
          server.close(err => (err ? reject(err) : resolve()));
        })
      ]);
    }
  };
  const owner = options.fixture?.track ? options.fixture : options;
  owner.track?.(srv);
  return srv;
}

function createSseReader(reader, abort) {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  return async function readSseEvent(predicate, label, timeoutMs = 5000) {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for SSE ${label}`));
        abort.abort();
        reader.cancel().catch(() => {});
      }, timeoutMs);
    });
    async function readFrames() {
      for (;;) {
        const boundary = /\r?\n\r?\n/.exec(buffer);
        if (boundary) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          if (predicate(frame)) return frame;
          continue;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error(`Stream ended waiting for SSE ${label}`);
        buffer += decoder.decode(value, { stream: true });
      }
    }
    try {
      return await Promise.race([readFrames(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const body = await res.json();
  return { status: res.status, headers: res.headers, body };
}

async function editExpectation(srv) {
  const { body: snapshot } = await fetchJson(srv.baseUrl + "/api/state?view=admin");
  return {
    expectedVersion: snapshot.version, expectedServerEpoch: snapshot.serverEpoch,
    expectedNextRoundId: snapshot.nextRoundId
  };
}

// Exercise the production draw protocol in existing end-to-end scenarios.
// New interruption and failure cases intentionally control each ACK separately.
async function drawAndComplete(srv, prizeId) {
  const post = (path, body) => fetchJson(srv.baseUrl + path, { method: "POST", body: JSON.stringify(body) });
  const stageId = "test-projection";
  const presence = await post("/api/stage/presence", { stageId });
  assert.equal(presence.body.primary, true);
  const { body: state } = await fetchJson(srv.baseUrl + "/api/state");
  const result = await post("/api/draw", {
    prizeId: prizeId || state.selectedPrizeId, requestId: randomUUID(),
    expectedVersion: state.version, roundId: state.nextRoundId
  });
  if (result.body.ok) {
    for (const status of ["started", "revealed", "completed"]) {
      const ack = await post("/api/rounds/" + result.body.roundId + "/ack", {
        stageId, status, attempt: result.body.round.attempt
      });
      assert.equal(ack.status, 200, ack.body.error);
    }
  }
  return result;
}

test("draw key lock protects both consoles without persisting changes or blocking panic and restore", async t => {
  const fixture = createTempFixture({ t });
  const srv = await startTestServer(fixture);
  const get = async route => (await fetchJson(srv.baseUrl + "/api/" + route)).body;
  const post = (route, body) => fetchJson(srv.baseUrl + "/api/" + route, {
    method: "POST", body: JSON.stringify(body)
  });
  const control = body => post("admin/avatar/control", body);
  const snapshot = () => ["state.json", "lottery_results.csv"].map(name => {
    const file = path.join(fixture.cacheDir, name);
    return fs.existsSync(file) ? fs.readFileSync(file) : null;
  });
  const initial = await get("state");
  assert.equal(initial.drawKeyLocked, false);
  const before = snapshot();
  const action = "set-draw-key-lock";
  const lock = await control({ action, locked: true });
  assert.equal(lock.status, 200);
  assert.equal(lock.body.drawKeyLocked, true);
  assert.equal(lock.body.state.drawKeyLocked, true);
  assert.equal(lock.body.state.showSeq, initial.showSeq + 1);
  assert.equal((await control({ action })).status, 400);
  const stage = await get("stage/state?view=admin");
  assertNoForbiddenKeys(stage);
  assert.equal(stage.drawKeyLocked, true);
  assert.equal((await get("admin/state")).drawKeyLocked, true);
  assert.equal((await get("state?view=admin")).drawKeyLocked, true);
  for (const route of ["draw", "stage/select-prize", "admin/select-prize"]) {
    const result = await post(route, { prizeId: stage.selectedPrizeId, requestId: randomUUID(),
      roundId: stage.nextRoundId, expectedVersion: stage.version, expectedShowSeq: stage.showSeq });
    assert.equal(result.status, 409);
    assert.equal(result.body.code, "DRAW_KEY_LOCKED");
  }
  const panic = await control({ action: "panic-hide" });
  assert.equal(panic.body.state.avatar.enabled, false);
  assert.equal(panic.body.state.drawKeyLocked, true);
  const restore = await control({ action: "restore", panicRevision: panic.body.state.director.panicRevision });
  assert.equal(restore.body.state.avatar.enabled, true);
  assert.equal(restore.body.state.drawKeyLocked, true);
  const unlock = await control({ action, locked: false });
  assert.equal(unlock.body.drawKeyLocked, false);
  assert.equal((await get("state")).drawKeyLocked, false);
  assert.deepEqual(snapshot(), before);
  const request = { prizeId: stage.selectedPrizeId, requestId: randomUUID(),
    roundId: stage.nextRoundId, expectedVersion: stage.version };
  assert.equal((await post("draw", request)).status, 200);
  const saved = snapshot();
  await control({ action, locked: true });
  const receipt = await post("draw", request);
  assert.equal(receipt.body.replayed, true);
  assert.equal(receipt.body.state.drawKeyLocked, true);
  assert.deepEqual(snapshot(), saved);
});

test("static routes return text/html, /admin redirects, and /api handles CORS cleanly", async t => {
  const fixture = createTempFixture({ t });
  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir,
    avatarBridge: { ...createStubAvatarBridge(), studioUrl: "http://127.0.0.1:5173" }
  });

  const indexRes = await fetch(`${srv.baseUrl}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get("content-type") || "", /text\/html/i);
  assert.match(await indexRes.text(), /Stage/);

  const adminRedirectRes = await fetch(`${srv.baseUrl}/admin`, { redirect: "manual" });
  assert.equal(adminRedirectRes.status, 302);
  assert.equal(adminRedirectRes.headers.get("location"), "/admin.html");

  const adminPageRes = await fetch(`${srv.baseUrl}/admin.html`);
  assert.equal(adminPageRes.status, 200);
  assert.match(adminPageRes.headers.get("content-type") || "", /text\/html/i);
  assert.match(await adminPageRes.text(), /Admin/);

  const noOriginPreflight = await fetch(`${srv.baseUrl}/api/state`, { method: "OPTIONS" });
  assert.equal(noOriginPreflight.status, 204);
  assert.equal(noOriginPreflight.headers.get("access-control-allow-origin"), null);
  assert.match(noOriginPreflight.headers.get("vary") || "", /Origin/i);

  for (const allowedOrigin of [
    "http://127.0.0.1:5173",
    "http://localhost:8888",
    "http://[::1]:5173"
  ]) {
    const preflight = await fetch(`${srv.baseUrl}/api/state`, {
      method: "OPTIONS",
      headers: { Origin: allowedOrigin }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), allowedOrigin);
    assert.match(preflight.headers.get("vary") || "", /Origin/i);
  }

  for (const blockedOrigin of ["https://evil.example", "null"]) {
    const blockedPreflight = await fetch(`${srv.baseUrl}/api/state`, {
      method: "OPTIONS",
      headers: { Origin: blockedOrigin }
    });
    assert.equal(blockedPreflight.status, 403);
    assert.equal(blockedPreflight.headers.get("access-control-allow-origin"), null);

    const blockedPost = await fetch(`${srv.baseUrl}/api/mc/panic`, {
      method: "POST",
      headers: { Origin: blockedOrigin }
    });
    assert.equal(blockedPost.status, 403);
    assert.equal(blockedPost.headers.get("access-control-allow-origin"), null);
  }

  const { isAllowedCorsOrigin, resolveBindHost } = require("./server");
  assert.equal(resolveBindHost(""), "127.0.0.1");
  assert.equal(resolveBindHost("0.0.0.0"), "0.0.0.0");
  assert.equal(isAllowedCorsOrigin("http://192.168.1.50:18888", "192.168.1.50:18888"), true);
  assert.equal(isAllowedCorsOrigin("http://192.168.1.50:18888", "127.0.0.1:18888"), false);
  assert.equal(isAllowedCorsOrigin("http://evil.example:18888", "evil.example:18888"), false);
});

test("GET /api/state?view=stage leaks zero internal fields and view=admin returns full 700/250/7 health", async t => {
  const fixture = createTempFixture({ t });
  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir
  });

  // Default view (no query param) and explicit view=stage
  for (const url of [`${srv.baseUrl}/api/state`, `${srv.baseUrl}/api/state?view=stage`]) {
    const { status, body } = await fetchJson(url);
    assert.equal(status, 200);
    assertNoForbiddenKeys(body);
    assert.equal(body.version, 1);
    assert.equal(body.selectedPrizeId, "P32");
    assert.equal(body.undrawnCount, 32);
    assert.equal(body.allCompleted, false);
    assert.equal(body.healthOk, true);
    assert.deepEqual(body.nextPrize, {
      prizeId: "P32",
      displayLabel: "第 1 輪",
      itemName: "超市現金券",
      count: 10,
      validCount: 0,
      remaining: 10,
      nextDrawCount: 10,
      isRedraw: false
    });
  }

  // Admin view
  const { status: adminStatus, body: adminBody } = await fetchJson(
    `${srv.baseUrl}/api/state?view=admin`
  );
  assert.equal(adminStatus, 200);
  assert.equal(adminBody.version, 1);
  assert.equal(adminBody.selectedPrizeId, "P32");
  assert.equal(adminBody.hasHistory, false);
  assert.equal(adminBody.health.ok, true);
  assert.deepEqual(adminBody.datasetSummary, {
    participants: 700,
    eligible: 700,
    prizes: 32,
    totalSlots: 250
  });
  assert.equal(adminBody.stats.pools.length, 7);
  assert.equal(adminBody.stats.ft.totalQuota, 163);
  assert.equal(adminBody.stats.ft.smallMediumCap, 148);
  assert.equal(adminBody.stats.ft.remainingLargeGrandSlots, 15);
  assert.deepEqual(adminBody.records, []);
  assert.equal(adminBody.avatar.live2dHealth.online, false);
  assert.equal(adminBody.avatar.live2dHealth.studioUrl, null);
  const forced = await fetchJson(srv.baseUrl + "/api/admin/avatar/status?force=1");
  assert.equal(forced.status, 200);
  assert.equal(forced.body.live2dHealth.online, false);
  assert.equal(forced.body.live2dHealth.studioUrl, null);
});

test("draw, prize selection, version bumps, and persistence reload across fresh createApp instance", async t => {
  const fixture = createTempFixture();
  let srv = await startTestServer({
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir
  });
  t.after(async () => {
    if (srv) await srv.close();
    fixture.cleanup();
  });

  const stageId = "test-projection";
  const presence = await fetchJson(`${srv.baseUrl}/api/stage/presence`, {
    method: "POST", body: JSON.stringify({ stageId })
  });
  assert.equal(presence.body.primary, true);

  // Stage select-prize with direction +1 -> P31
  const selNext = await fetchJson(`${srv.baseUrl}/api/stage/select-prize`, {
    method: "POST",
    body: JSON.stringify({ direction: 1, stageId })
  });
  assert.equal(selNext.status, 200);
  assert.equal(selNext.body.ok, true);
  assertNoForbiddenKeys(selNext.body);
  assert.equal(selNext.body.state.selectedPrizeId, "P31");
  assert.equal(selNext.body.state.version, 2);

  // Stage select-prize with direction -1 -> back to P32
  const selPrev = await fetchJson(`${srv.baseUrl}/api/stage/select-prize`, {
    method: "POST",
    body: JSON.stringify({ direction: -1, stageId })
  });
  assert.equal(selPrev.status, 200);
  assert.equal(selPrev.body.state.selectedPrizeId, "P32");
  assert.equal(selPrev.body.state.version, 3);

  // Admin select-prize -> P30
  const adminSel = await fetchJson(`${srv.baseUrl}/api/admin/select-prize`, {
    method: "POST",
    body: JSON.stringify({ prizeId: "P30" })
  });
  assert.equal(adminSel.status, 200);
  assert.equal(adminSel.body.ok, true);
  assert.equal(adminSel.body.state.selectedPrizeId, "P30");
  assert.equal(adminSel.body.state.version, 4);

  // Draw explicitly for P32
  const drawRes = await drawAndComplete(srv, "P32");
  assert.equal(drawRes.status, 200);
  assert.equal(drawRes.body.ok, true);
  assertNoForbiddenKeys(drawRes.body);
  assert.equal(drawRes.body.version, 5);
  assert.deepEqual(drawRes.body.prize, {
    prizeId: "P32",
    displayLabel: "第 1 輪",
    itemName: "超市現金券",
    isRedraw: false
  });
  assert.equal(drawRes.body.winners.length, 10);
  for (const w of drawRes.body.winners) {
    assert.deepEqual(Object.keys(w).sort(), ["department", "name", "recordId", "subItem"]);
  }
  assert.deepEqual(
    drawRes.body.winners.slice(0, 5).map(w => w.subItem),
    Array(5).fill("惠康現金券 $100")
  );
  assert.deepEqual(
    drawRes.body.winners.slice(5, 10).map(w => w.subItem),
    Array(5).fill("百佳現金券 $100")
  );
  // Automatically advanced to bottom-most remaining prize (P31)
  assert.equal(drawRes.body.state.selectedPrizeId, "P31");
  assert.equal(drawRes.body.state.undrawnCount, 31);

  // Attempting to select or re-draw completed P32 fails with 400
  const badSelect = await fetchJson(`${srv.baseUrl}/api/admin/select-prize`, {
    method: "POST",
    body: JSON.stringify({ prizeId: "P32" })
  });
  assert.equal(badSelect.status, 400);

  const badRedraw = await drawAndComplete(srv, "P32");
  assert.equal(badRedraw.status, 400);

  // Verify persistence files on disk in temp cacheDir
  assert.equal(fs.existsSync(path.join(fixture.cacheDir, "state.json")), true);
  assert.equal(fs.existsSync(path.join(fixture.cacheDir, "lottery_results.csv")), true);

  // Shut down and boot a fresh createApp instance on the same cacheDir/dataDir
  await srv.close();
  srv = await startTestServer({
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir
  });

  const reloadedAdmin = await fetchJson(`${srv.baseUrl}/api/state?view=admin`);
  assert.equal(reloadedAdmin.status, 200);
  assert.equal(reloadedAdmin.body.version, 5);
  assert.equal(reloadedAdmin.body.selectedPrizeId, "P31");
  assert.equal(reloadedAdmin.body.hasHistory, true);
  assert.equal(reloadedAdmin.body.records.length, 10);
  assert.equal(reloadedAdmin.body.stats.totals.totalValidWinners, 10);

  const reloadedStage = await fetchJson(`${srv.baseUrl}/api/state?view=stage`);
  assert.equal(reloadedStage.status, 200);
  assertNoForbiddenKeys(reloadedStage.body);
  assert.equal(reloadedStage.body.version, 5);
  assert.equal(reloadedStage.body.selectedPrizeId, "P31");
  assert.equal(reloadedStage.body.undrawnCount, 31);
});

test("voiding winners refunds pool quota, re-opens prize, supports selectForRedraw, and permanently excludes voided tickets", async t => {
  const fixture = createTempFixture({ t });
  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir
  });

  // Draw P32 (10 winners)
  const draw1 = await drawAndComplete(srv);
  assert.equal(draw1.status, 200);
  assert.equal(draw1.body.prize.prizeId, "P32");
  assert.equal(draw1.body.state.selectedPrizeId, "P31");

  const adminAfterDraw = await fetchJson(`${srv.baseUrl}/api/state?view=admin`);
  const firstWinner = adminAfterDraw.body.records[0];
  const secondWinner = adminAfterDraw.body.records[1];
  const poolBeforeVoid = adminAfterDraw.body.stats.pools.find(p => p.pool === firstWinner.pool);

  // Void winner #1 with selectForRedraw: false
  const void1 = await fetchJson(`${srv.baseUrl}/api/admin/void`, {
    method: "POST",
    body: JSON.stringify({ recordId: firstWinner.recordId, selectForRedraw: false, ...await editExpectation(srv) })
  });
  assert.equal(void1.status, 200);
  assert.equal(void1.body.ok, true);
  assert.equal(void1.body.voidedRecord.status, "VOIDED");
  assert.ok(void1.body.voidedRecord.voidedAt);
  // Selected prize remains P31 because selectForRedraw is false
  assert.equal(void1.body.state.selectedPrizeId, "P31");

  // Pool quota refunded by 1
  const poolAfterVoid1 = void1.body.state.stats.pools.find(p => p.pool === firstWinner.pool);
  assert.equal(poolAfterVoid1.validWinners, poolBeforeVoid.validWinners - 1);
  assert.equal(poolAfterVoid1.voidedCount, poolBeforeVoid.voidedCount + 1);
  assert.equal(poolAfterVoid1.remainingQuota, poolBeforeVoid.remainingQuota + 1);

  const p32AfterVoid1 = void1.body.state.stats.prizes.find(p => p.prizeId === "P32");
  assert.equal(p32AfterVoid1.status, "needs_redraw");
  assert.equal(p32AfterVoid1.remaining, 1);
  assert.equal(p32AfterVoid1.isRedraw, true);

  // Re-voiding the same record returns 400
  const dupVoid = await fetchJson(`${srv.baseUrl}/api/admin/void`, {
    method: "POST",
    body: JSON.stringify({ recordId: firstWinner.recordId, ...await editExpectation(srv) })
  });
  assert.equal(dupVoid.status, 400);

  // Void winner #2 with selectForRedraw: true
  const void2 = await fetchJson(`${srv.baseUrl}/api/admin/void`, {
    method: "POST",
    body: JSON.stringify({ recordId: secondWinner.recordId, selectForRedraw: true, ...await editExpectation(srv) })
  });
  assert.equal(void2.status, 200);
  assert.equal(void2.body.state.selectedPrizeId, "P32");

  // Stage view reflects redraw prompt with remaining = 2
  const stageBeforeRedraw = await fetchJson(`${srv.baseUrl}/api/state?view=stage`);
  assertNoForbiddenKeys(stageBeforeRedraw.body);
  assert.equal(stageBeforeRedraw.body.selectedPrizeId, "P32");
  assert.equal(stageBeforeRedraw.body.nextPrize.isRedraw, true);
  assert.equal(stageBeforeRedraw.body.nextPrize.remaining, 2);
  assert.equal(stageBeforeRedraw.body.nextPrize.nextDrawCount, 2);

  // Redraw P32 (draws 2 replacement winners)
  const redrawRes = await drawAndComplete(srv);
  assert.equal(redrawRes.status, 200);
  assertNoForbiddenKeys(redrawRes.body);
  assert.equal(redrawRes.body.prize.prizeId, "P32");
  assert.equal(redrawRes.body.prize.isRedraw, true);
  assert.equal(redrawRes.body.winners.length, 2);
  assert.equal(redrawRes.body.state.selectedPrizeId, "P31");

  // Verify voided tickets were NEVER drawn again, newest-first ordering holds, and no ticket duplicated
  const adminAfterRedraw = await fetchJson(`${srv.baseUrl}/api/state?view=admin`);
  const records = adminAfterRedraw.body.records;
  assert.equal(records.length, 12);
  assert.equal(records[0].recordId, redrawRes.body.winners[1].recordId);
  assert.equal(records[11].recordId, draw1.body.winners[0].recordId);
  const validRecords = records.filter(r => r.status === "VALID");
  const voidedRecords = records.filter(r => r.status === "VOIDED");
  assert.equal(validRecords.length, 10);
  assert.equal(voidedRecords.length, 2);

  const allTickets = records.map(r => r.ticketNo);
  assert.equal(new Set(allTickets).size, 12, "all 12 records must have distinct tickets (voided excluded permanently)");
  assert.equal(
    validRecords.some(r => r.ticketNo === firstWinner.ticketNo || r.ticketNo === secondWinner.ticketNo),
    false
  );
});

test("GET /api/admin/csv/template/:kind returns UTF-8 BOM text/csv for all 3 kinds and 400 for unknown", async t => {
  const fixture = createTempFixture({ t });
  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir
  });

  const parsers = {
    participants: csvData.parseParticipantsCsv,
    prizes: csvData.parsePrizesCsv,
    pool_quotas: csvData.parsePoolQuotasCsv
  };

  for (const [kind, parser] of Object.entries(parsers)) {
    const res = await fetch(`${srv.baseUrl}/api/admin/csv/template/${kind}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /text\/csv/i);
    assert.match(res.headers.get("content-type") || "", /charset=utf-8/i);
    assert.match(res.headers.get("content-disposition") || "", new RegExp(`${kind}_template\\.csv`));

    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf[0], 0xef);
    assert.equal(buf[1], 0xbb);
    assert.equal(buf[2], 0xbf);

    const parsed = parser(buf.toString("utf8"));
    assert.deepEqual(parsed.errors, []);
    assert.ok(parsed.rows.length > 0);
  }

  const unknownRes = await fetch(`${srv.baseUrl}/api/admin/csv/template/invalid_kind`);
  assert.equal(unknownRes.status, 400);
});

test("CSV validate & apply block invalid uploads, hot-reload valid uploads, and enforce mid-event protections", async t => {
  const fixture = createTempFixture({ t });
  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir
  });

  const originalParticipantsCsv = fs.readFileSync(path.join(fixture.dataDir, "participants.csv"), "utf8");
  const originalPrizesCsv = fs.readFileSync(path.join(fixture.dataDir, "prizes.csv"), "utf8");
  const originalQuotasCsv = fs.readFileSync(path.join(fixture.dataDir, "pool_quotas.csv"), "utf8");

  // 1. Invalid tier in prizes.csv -> blocked
  const badTierCsv = originalPrizesCsv.replace(",Grand,1,1", ",SuperVIP,1,1");
  const badTierVal = await fetchJson(`${srv.baseUrl}/api/admin/csv/validate`, {
    method: "POST",
    body: JSON.stringify({ kind: "prizes", csvText: badTierCsv })
  });
  assert.equal(badTierVal.status, 200);
  assert.equal(badTierVal.body.ok, false);
  assert.ok(badTierVal.body.parseErrors.length > 0);

  const badTierApply = await fetchJson(`${srv.baseUrl}/api/admin/csv/apply`, {
    method: "POST",
    body: JSON.stringify({ kind: "prizes", csvText: badTierCsv })
  });
  assert.equal(badTierApply.status, 400);
  assert.equal(badTierApply.body.ok, false);

  // 2. Duplicate ticket_no in participants.csv -> blocked
  const dupTicketCsv = `${originalParticipantsCsv.trimEnd()}\r\nTKT-0001,DUP-001,重複測試,營運部,OFFICE,FT,Y\r\n`;
  const dupTicketVal = await fetchJson(`${srv.baseUrl}/api/admin/csv/validate`, {
    method: "POST",
    body: JSON.stringify({ kind: "participants", csvText: dupTicketCsv })
  });
  assert.equal(dupTicketVal.status, 200);
  assert.equal(dupTicketVal.body.ok, false);
  assert.equal(dupTicketVal.body.health.ok, false);

  // 3. Quota > eligible in pool_quotas.csv -> blocked
  const overQuotaCsv = originalQuotasCsv.replace("Office PT,OFFICE,PT,2,", "Office PT,OFFICE,PT,10,");
  const overQuotaApply = await fetchJson(`${srv.baseUrl}/api/admin/csv/apply`, {
    method: "POST",
    body: JSON.stringify({ kind: "pool_quotas", csvText: overQuotaCsv })
  });
  assert.equal(overQuotaApply.status, 400);
  assert.equal(overQuotaApply.body.ok, false);

  // 4. FT quota < Large + Grand -> blocked
  const tooManyGrandCsv = originalPrizesCsv.replace(
    "P01,第 32 輪,iPhone 16 Pro Max 512GB,,Grand,1,1",
    "P01,第 32 輪,iPhone 16 Pro Max 512GB,,Grand,180,10"
  );
  const tooManyGrandApply = await fetchJson(`${srv.baseUrl}/api/admin/csv/apply`, {
    method: "POST",
    body: JSON.stringify({ kind: "prizes", csvText: tooManyGrandCsv })
  });
  assert.equal(tooManyGrandApply.status, 400);
  assert.equal(tooManyGrandApply.body.ok, false);

  // 4b. sub_items quantity sum !== count -> blocked, and previewHeaders includes sub_items
  const badSubItemsCsv = originalPrizesCsv.replace(
    "P32,第 1 輪,超市現金券,惠康現金券 $100:5|百佳現金券 $100:5,Small,10,10",
    "P32,第 1 輪,超市現金券,惠康現金券 $100:4|百佳現金券 $100:5,Small,10,10"
  );
  const badSubItemsVal = await fetchJson(`${srv.baseUrl}/api/admin/csv/validate`, {
    method: "POST",
    body: JSON.stringify({ kind: "prizes", csvText: badSubItemsCsv })
  });
  assert.equal(badSubItemsVal.status, 200);
  assert.equal(badSubItemsVal.body.ok, false);
  assert.deepEqual(badSubItemsVal.body.previewHeaders, csvData.CSV_HEADERS.prizes);
  assert.equal(
    badSubItemsVal.body.health.checks.find(c => c.key === "prize_sub_items").status,
    "ERROR"
  );

  // 5. Valid participants upload before any draw hot-reloads immediately (701 participants)
  const validExtraParticipantCsv = `${originalParticipantsCsv.trimEnd()}\r\nTKT-0701,OFT-999,林新加,營運部,OFFICE,FT,Y\r\n`;
  const validVal = await fetchJson(`${srv.baseUrl}/api/admin/csv/validate`, {
    method: "POST",
    body: JSON.stringify({ kind: "participants", csvText: validExtraParticipantCsv })
  });
  assert.equal(validVal.status, 200);
  assert.equal(validVal.body.ok, true);
  assert.equal(validVal.body.blockedByHistory, false);
  assert.equal(validVal.body.totalRowCount, 701);
  assert.equal(validVal.body.previewRows.length, 20);
  assert.deepEqual(validVal.body.previewHeaders, csvData.CSV_HEADERS.participants);

  const validApply = await fetchJson(`${srv.baseUrl}/api/admin/csv/apply`, {
    method: "POST",
    body: JSON.stringify({ kind: "participants", csvText: validExtraParticipantCsv, csvRevision: validVal.body.csvRevision })
  });
  assert.equal(validApply.status, 200);
  assert.equal(validApply.body.ok, true);
  assert.equal(validApply.body.state.datasetSummary.participants, 701);
  assert.equal(validApply.body.state.version, 2);

  // Verify saved file on disk has UTF-8 BOM
  const savedParticipantsBuf = fs.readFileSync(path.join(fixture.dataDir, "participants.csv"));
  assert.equal(savedParticipantsBuf[0], 0xef);
  assert.equal(savedParticipantsBuf[1], 0xbb);
  assert.equal(savedParticipantsBuf[2], 0xbf);

  // 6. Now perform a draw on P32 to enter mid-event state
  const drawRes = await drawAndComplete(srv);
  assert.equal(drawRes.status, 200);
  assert.equal(drawRes.body.prize.prizeId, "P32");

  // 7. Mid-event: uploading participants or pool_quotas MUST be blockedByHistory
  for (const [kind, csvText] of [
    ["participants", originalParticipantsCsv],
    ["pool_quotas", originalQuotasCsv]
  ]) {
    const valRes = await fetchJson(`${srv.baseUrl}/api/admin/csv/validate`, {
      method: "POST",
      body: JSON.stringify({ kind, csvText })
    });
    assert.equal(valRes.status, 200);
    assert.equal(valRes.body.ok, false);
    assert.equal(valRes.body.blockedByHistory, true);

    const applyRes = await fetchJson(`${srv.baseUrl}/api/admin/csv/apply`, {
      method: "POST",
      body: JSON.stringify({ kind, csvText })
    });
    assert.equal(applyRes.status, 400);
    assert.equal(applyRes.body.ok, false);
    assert.equal(applyRes.body.blockedByHistory, true);
  }

  // 8. Mid-event: editing undrawn prize P31 label & item_name succeeds while preserving existing records
  const updatedP31Csv = originalPrizesCsv.replace(
    "P31,第 2 輪,旅遊享受類,Klook 旅遊禮券 $500:1|迪士尼門票 2 張:1|KKday 餐飲 $500:1|Trip.com $500:1|永安旅遊禮券 $500:1,Small,5,5",
    "P31,加碼第 2 輪,精選旅遊好禮,Klook 旅遊禮券 $500:1|迪士尼門票 2 張:1|KKday 餐飲 $500:1|Trip.com $500:1|永安旅遊禮券 $500:1,Small,5,5"
  );
  const p31Preview = await fetchJson(`${srv.baseUrl}/api/admin/csv/validate`, {
    method: "POST",
    body: JSON.stringify({ kind: "prizes", csvText: updatedP31Csv })
  });
  const p31Apply = await fetchJson(`${srv.baseUrl}/api/admin/csv/apply`, {
    method: "POST",
    body: JSON.stringify({ kind: "prizes", csvText: updatedP31Csv, csvRevision: p31Preview.body.csvRevision })
  });
  assert.equal(p31Apply.status, 200);
  assert.equal(p31Apply.body.ok, true);
  assert.equal(p31Apply.body.state.records.length, 10, "existing draw records must be preserved");

  // Verify saved prizes.csv on disk retains sub_items column cleanly
  const savedPrizesText = fs.readFileSync(path.join(fixture.dataDir, "prizes.csv"), "utf8");
  assert.match(savedPrizesText, /sub_items/);
  assert.match(savedPrizesText, /惠康現金券 \$100:5\|百佳現金券 \$100:5/);

  const stageAfterRename = await fetchJson(`${srv.baseUrl}/api/state?view=stage`);
  assert.equal(stageAfterRename.body.nextPrize.prizeId, "P31");
  assert.equal(stageAfterRename.body.nextPrize.displayLabel, "加碼第 2 輪");
  assert.equal(stageAfterRename.body.nextPrize.itemName, "精選旅遊好禮");

  // 9. Mid-event: deleting drawn P32, shrinking P32 count < validCount, changing P32 tier, or altering P32 sub_items MUST be blocked
  const deletedP32Csv = updatedP31Csv
    .split(/\r?\n/)
    .filter(line => !line.startsWith("P32,"))
    .join("\r\n");
  const delApply = await fetchJson(`${srv.baseUrl}/api/admin/csv/apply`, {
    method: "POST",
    body: JSON.stringify({ kind: "prizes", csvText: deletedP32Csv })
  });
  assert.equal(delApply.status, 400);
  assert.equal(delApply.body.ok, false);

  const shrunkP32Csv = updatedP31Csv.replace(
    "P32,第 1 輪,超市現金券,惠康現金券 $100:5|百佳現金券 $100:5,Small,10,10",
    "P32,第 1 輪,超市現金券,惠康現金券 $100:5|百佳現金券 $100:4,Small,9,9"
  );
  const shrinkApply = await fetchJson(`${srv.baseUrl}/api/admin/csv/apply`, {
    method: "POST",
    body: JSON.stringify({ kind: "prizes", csvText: shrunkP32Csv })
  });
  assert.equal(shrinkApply.status, 400);
  assert.equal(shrinkApply.body.ok, false);

  const changedTierP32Csv = updatedP31Csv.replace(
    "P32,第 1 輪,超市現金券,惠康現金券 $100:5|百佳現金券 $100:5,Small,10,10",
    "P32,第 1 輪,超市現金券,惠康現金券 $100:5|百佳現金券 $100:5,Medium,10,10"
  );
  const tierApply = await fetchJson(`${srv.baseUrl}/api/admin/csv/apply`, {
    method: "POST",
    body: JSON.stringify({ kind: "prizes", csvText: changedTierP32Csv })
  });
  assert.equal(tierApply.status, 400);
  assert.equal(tierApply.body.ok, false);

  const changedSubItemsP32Csv = updatedP31Csv.replace(
    "P32,第 1 輪,超市現金券,惠康現金券 $100:5|百佳現金券 $100:5,Small,10,10",
    "P32,第 1 輪,超市現金券,百佳現金券 $100:5|惠康現金券 $100:5,Small,10,10"
  );
  const subItemsApply = await fetchJson(`${srv.baseUrl}/api/admin/csv/apply`, {
    method: "POST",
    body: JSON.stringify({ kind: "prizes", csvText: changedSubItemsP32Csv })
  });
  assert.equal(subItemsApply.status, 400);
  assert.equal(subItemsApply.body.ok, false);
});

test("audit CSV and XLSX exports include UTF-8 BOM, exact 13 headers (A+B), and both VALID and VOIDED rows", async t => {
  const fixture = createTempFixture({ t });
  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir
  });

  // Draw P32 (10 winners), void 1 with selectForRedraw: true, redraw 1 replacement -> 10 VALID + 1 VOIDED = 11 rows
  await drawAndComplete(srv);
  const admin1 = await fetchJson(`${srv.baseUrl}/api/state?view=admin`);
  const targetRecord = admin1.body.records[0];

  await fetchJson(`${srv.baseUrl}/api/admin/void`, {
    method: "POST",
    body: JSON.stringify({ recordId: targetRecord.recordId, selectForRedraw: true, ...await editExpectation(srv) })
  });
  await drawAndComplete(srv);

  // Export CSV
  const csvRes = await fetch(`${srv.baseUrl}/api/admin/export/csv`);
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get("content-type") || "", /text\/csv/i);
  assert.match(csvRes.headers.get("content-disposition") || "", /lottery_audit_results\.csv/);

  const csvBuf = Buffer.from(await csvRes.arrayBuffer());
  assert.equal(csvBuf[0], 0xef);
  assert.equal(csvBuf[1], 0xbb);
  assert.equal(csvBuf[2], 0xbf);

  const csvRows = parseCsv(csvBuf.toString("utf8"), { bom: true, skip_empty_lines: true });
  assert.equal(AUDIT_HEADERS.length, 13);
  assert.equal(AUDIT_HEADERS[2], "抽獎主題(A)");
  assert.equal(AUDIT_HEADERS[3], "具體獎品(B)");
  assert.deepEqual(csvRows[0], AUDIT_HEADERS);
  assert.equal(csvRows.length, 12, "1 header row + 11 audit rows");

  const validCsvRows = csvRows.slice(1).filter(r => r[10] === "VALID");
  const voidedCsvRows = csvRows.slice(1).filter(r => r[10] === "VOIDED");
  assert.equal(validCsvRows.length, 10);
  assert.equal(voidedCsvRows.length, 1);
  assert.equal(voidedCsvRows[0][2], "超市現金券");
  assert.equal(voidedCsvRows[0][3], targetRecord.subItem);
  assert.equal(voidedCsvRows[0][5], targetRecord.ticketNo);
  assert.ok(voidedCsvRows[0][11], "VOIDED row has drawnAt");
  assert.ok(voidedCsvRows[0][12], "VOIDED row has voidedAt");

  // Export XLSX (must NOT write to process.cwd())
  const cwdXlsxBefore = fs.readdirSync(process.cwd()).filter(f => f.endsWith(".xlsx"));
  const xlsxRes = await fetch(`${srv.baseUrl}/api/admin/export/xlsx`);
  assert.equal(xlsxRes.status, 200);
  assert.match(
    xlsxRes.headers.get("content-type") || "",
    /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/i
  );
  assert.match(xlsxRes.headers.get("content-disposition") || "", /lottery_audit_results\.xlsx/);

  const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
  const parsedSheets = xlsx.parse(xlsxBuf);
  assert.equal(parsedSheets.length, 1);
  const sheetRows = parsedSheets[0].data;
  assert.deepEqual(sheetRows[0], AUDIT_HEADERS);
  assert.equal(sheetRows.length, 12);

  // Verify CSV and XLSX rows match 100%
  for (let i = 1; i < csvRows.length; i += 1) {
    const normalizedXlsxRow = Array.from({ length: 13 }, (_, col) =>
      sheetRows[i][col] === undefined || sheetRows[i][col] === null ? "" : String(sheetRows[i][col])
    );
    assert.deepEqual(normalizedXlsxRow, csvRows[i]);
  }

  const cwdXlsxAfter = fs.readdirSync(process.cwd()).filter(f => f.endsWith(".xlsx"));
  assert.deepEqual(cwdXlsxAfter, cwdXlsxBefore, "export/xlsx must not write files into process.cwd()");
});

test("POST /api/admin/reset clears records, resets selectedPrizeId, rewrites empty audit CSV, and unlocks CSV uploads", async t => {
  const fixture = createTempFixture({ t });
  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir
  });

  await drawAndComplete(srv);

  const resetRes = await fetchJson(`${srv.baseUrl}/api/admin/reset`, {
    method: "POST",
    body: JSON.stringify(await editExpectation(srv))
  });
  assert.equal(resetRes.status, 200);
  assert.equal(resetRes.body.ok, true);
  assert.equal(resetRes.body.state.hasHistory, false);
  assert.equal(resetRes.body.state.selectedPrizeId, "P32");
  assert.deepEqual(resetRes.body.state.records, []);
  assert.equal(resetRes.body.state.stats.totals.totalValidWinners, 0);

  // Verify audit CSV on disk was rewritten as header-only with UTF-8 BOM
  const auditBuf = fs.readFileSync(path.join(fixture.cacheDir, "lottery_results.csv"));
  assert.equal(auditBuf[0], 0xef);
  assert.equal(auditBuf[1], 0xbb);
  assert.equal(auditBuf[2], 0xbf);
  const auditRows = parseCsv(auditBuf.toString("utf8"), { bom: true, skip_empty_lines: true });
  assert.deepEqual(auditRows, [AUDIT_HEADERS]);

  // Uploading participants.csv is unlocked again
  const participantsCsv = fs.readFileSync(path.join(fixture.dataDir, "participants.csv"), "utf8");
  const valRes = await fetchJson(`${srv.baseUrl}/api/admin/csv/validate`, {
    method: "POST",
    body: JSON.stringify({ kind: "participants", csvText: participantsCsv })
  });
  assert.equal(valRes.status, 200);
  assert.equal(valRes.body.ok, true);
  assert.equal(valRes.body.blockedByHistory, false);
});

test("blank prize label stays empty string in stage displayLabel and completing all prizes yields allCompleted=true", async t => {
  const fixture = createTempFixture({ t, copyDefaultData: false });

  fs.writeFileSync(
    path.join(fixture.dataDir, "participants.csv"),
    csvData.formatCsv(
      csvData.CSV_HEADERS.participants,
      [
        ["T-1", "ID-1", "王一", "營運部", "OFFICE", "FT", "Y"],
        ["T-2", "ID-2", "王二", "營運部", "OFFICE", "FT", "Y"]
      ],
      { bom: true }
    ),
    "utf8"
  );
  fs.writeFileSync(
    path.join(fixture.dataDir, "prizes.csv"),
    csvData.formatCsv(
      csvData.CSV_HEADERS.prizes,
      [["P01", "", "神秘大禮包", "", "Grand", 1, 1]],
      { bom: true }
    ),
    "utf8"
  );
  fs.writeFileSync(
    path.join(fixture.dataDir, "pool_quotas.csv"),
    csvData.formatCsv(
      csvData.CSV_HEADERS.pool_quotas,
      [["Office FT", "OFFICE", "FT", 2, "Small|Medium|Large|Grand"]],
      { bom: true }
    ),
    "utf8"
  );

  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir
  });

  const beforeDraw = await fetchJson(`${srv.baseUrl}/api/state?view=stage`);
  assert.equal(beforeDraw.body.nextPrize.displayLabel, "");
  assert.equal(beforeDraw.body.allCompleted, false);

  const drawRes = await drawAndComplete(srv);
  assert.equal(drawRes.status, 200);
  assert.equal(drawRes.body.prize.displayLabel, "");
  assert.equal(drawRes.body.winners[0].subItem, "");
  assert.equal(drawRes.body.state.allCompleted, true);
  assert.equal(drawRes.body.state.nextPrize, null);
  assert.equal(drawRes.body.state.selectedPrizeId, null);
  assert.equal(drawRes.body.state.undrawnCount, 0);

  // Voiding the sole winner when selectedPrizeId is null automatically re-selects P01
  const winnerRecordId = drawRes.body.winners[0].recordId;
  const voidRes = await fetchJson(`${srv.baseUrl}/api/admin/void`, {
    method: "POST",
    body: JSON.stringify({ recordId: winnerRecordId, selectForRedraw: false, ...await editExpectation(srv) })
  });
  assert.equal(voidRes.status, 200);
  assert.equal(voidRes.body.state.selectedPrizeId, "P01");
});

test("POST /api/draw -> void -> redraw preserves exact subItem slot on P31 (旅遊享受類) with zero stage leaks", async t => {
  const fixture = createTempFixture({ t });
  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir
  });

  // Draw P31 (旅遊享受類: 5 distinct subItems)
  const drawRes = await drawAndComplete(srv, "P31");
  assert.equal(drawRes.status, 200);
  assertNoForbiddenKeys(drawRes.body);
  assert.equal(drawRes.body.prize.itemName, "旅遊享受類");
  assert.deepEqual(
    drawRes.body.winners.map(w => w.subItem),
    [
      "Klook 旅遊禮券 $500",
      "迪士尼門票 2 張",
      "KKday 餐飲 $500",
      "Trip.com $500",
      "永安旅遊禮券 $500"
    ]
  );

  // Void Winner #2 (迪士尼門票 2 張) with selectForRedraw: true
  const disneyWinner = drawRes.body.winners[1];
  const voidRes = await fetchJson(`${srv.baseUrl}/api/admin/void`, {
    method: "POST",
    body: JSON.stringify({ recordId: disneyWinner.recordId, selectForRedraw: true, ...await editExpectation(srv) })
  });
  assert.equal(voidRes.status, 200);
  assert.equal(voidRes.body.voidedRecord.subItem, "迪士尼門票 2 張");
  assert.equal(voidRes.body.state.selectedPrizeId, "P31");

  // Redraw -> replacement MUST receive exact "迪士尼門票 2 張" without leaking internal fields
  const redrawRes = await drawAndComplete(srv);
  assert.equal(redrawRes.status, 200);
  assertNoForbiddenKeys(redrawRes.body);
  assert.equal(redrawRes.body.prize.prizeId, "P31");
  assert.equal(redrawRes.body.prize.isRedraw, true);
  assert.equal(redrawRes.body.winners.length, 1);
  assert.equal(redrawRes.body.winners[0].subItem, "迪士尼門票 2 張");
  assert.notEqual(redrawRes.body.winners[0].recordId, disneyWinner.recordId);
});

test("awards CSV hot-reloads even with lottery history, interleaves cleanly with lottery state, and never leaks forbidden keys", async t => {
  const fixture = createTempFixture({ t });
  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir,
    random: () => 0.1
  });

  // Perform a real lottery draw first so hasHistory === true
  const drawRes = await drawAndComplete(srv, "P32");
  assert.equal(drawRes.status, 200);
  const nextPrizeBeforeAward = drawRes.body.state.selectedPrizeId;

  // Download awards template (UTF-8 BOM)
  const tplRes = await fetch(`${srv.baseUrl}/api/admin/csv/template/awards`);
  assert.equal(tplRes.status, 200);
  const tplBuf = Buffer.from(await tplRes.arrayBuffer());
  assert.deepEqual(tplBuf.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
  const tplText = tplBuf.toString("utf8");

  // Validate & apply awards.csv even though lottery history exists
  const validateRes = await fetchJson(`${srv.baseUrl}/api/admin/csv/validate`, {
    method: "POST",
    body: JSON.stringify({ kind: "awards", csvText: tplText })
  });
  assert.equal(validateRes.status, 200);
  assert.equal(validateRes.body.ok, true);
  assert.equal(validateRes.body.blockedByHistory, false);

  const applyRes = await fetchJson(`${srv.baseUrl}/api/admin/csv/apply`, {
    method: "POST",
    body: JSON.stringify({ kind: "awards", csvText: tplText, csvRevision: validateRes.body.csvRevision })
  });
  assert.equal(applyRes.status, 200);
  assert.equal(applyRes.body.ok, true);
  assert.equal(applyRes.body.state.awards.sections.length, 3);

  // Switch stage into Award cover -> reveal -> navigate from stage -> exit back to lottery
  const presentRes = await fetchJson(`${srv.baseUrl}/api/admin/awards/present`, {
    method: "POST",
    body: JSON.stringify({ sectionId: "AWD-03", skipCover: false })
  });
  assert.equal(presentRes.status, 200);
  assert.equal(presentRes.body.state.stageMode, "award");
  assert.equal(presentRes.body.state.awards.active.step, "cover");

  let stageState = await fetchJson(`${srv.baseUrl}/api/state?view=stage`);
  assert.equal(stageState.status, 200);
  assertNoForbiddenKeys(stageState.body);
  assert.equal(stageState.body.stageMode, "award");
  assert.equal(stageState.body.award.title, "年度傑出表現獎");
  assert.equal(stageState.body.selectedPrizeId, nextPrizeBeforeAward);

  const action = (path, data) => fetchJson(srv.baseUrl + "/api/" + path, { method: "POST", body: JSON.stringify(data) });
  assert.equal((await action("stage/awards/navigate", { stageId: "preview", action: "next" })).status, 409);
  assert.equal((await action("admin/awards/present", { sectionId: "AWD-01", expectedShowSeq: -1 })).status, 409);
  const queued = await action("admin/avatar/control", { action: "set-role", voiceId: "male_host", personality: "warm" });
  assert.equal(queued.body.state.avatar.voiceId, "female_lively");
  assert.equal(queued.body.state.director.pendingRole.voiceId, "male_host");
  // Stage keyboard advances from cover -> winner 1 -> winner 2
  const stageAdvance1 = await fetchJson(`${srv.baseUrl}/api/stage/awards/navigate`, {
    method: "POST",
    body: JSON.stringify({ action: "advance", stageId: "test-projection", expectedAwardRevision: stageState.body.awardRevision })
  });
  assert.equal(stageAdvance1.status, 200);
  assertNoForbiddenKeys(stageAdvance1.body);
  assert.equal(stageAdvance1.body.state.award.step, "winners");
  assert.equal(stageAdvance1.body.state.award.winners.length, 1);

  const stageAdvance2 = await fetchJson(`${srv.baseUrl}/api/stage/awards/navigate`, {
    method: "POST",
    body: JSON.stringify({ action: "next", stageId: "test-projection", expectedAwardRevision: stageAdvance1.body.state.awardRevision })
  });
  assert.equal(stageAdvance2.body.state.award.page, 1);

  for (const path of ["admin/awards/navigate", "admin/awards/exit", "admin/awards/present"]) {
    const stale = await action(path, { action: "prev", sectionId: "AWD-01", expectedAwardRevision: stageState.body.awardRevision });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.state.awards.active.page, 1);
  }
  assert.equal(stageAdvance2.body.state.avatar.voiceId, "female_lively");
  // Exit award -> returns cleanly to untouched nextPrizeBeforeAward
  const exitRes = await fetchJson(`${srv.baseUrl}/api/admin/awards/exit`, {
    method: "POST",
    body: JSON.stringify({})
  });
  assert.equal(exitRes.status, 200);
  assert.equal(exitRes.body.state.stageMode, "lottery");
  assert.equal(exitRes.body.state.selectedPrizeId, nextPrizeBeforeAward);
  assert.equal(exitRes.body.state.avatar.voiceId, "male_host");
  assert.equal(exitRes.body.state.director.personality, "warm");
  assert.equal(exitRes.body.state.director.pendingRole, null);
  const only = await action("admin/awards/present", { sectionId: "AWD-03", skipCover: true, playLinkedVideo: false });
  assert.equal(only.body.state.director.paused, true);
  const moved = await action("admin/awards/navigate", { action: "next", expectedAwardRevision: only.body.state.director.progress.revision });
  assert.equal(moved.body.state.awards.active.page, 1);
  assert.equal(moved.body.state.director.active, null);
  assert.equal(moved.body.state.director.paused, true);
});

test("video streaming upload, HTTP Range 206 playback, transport controls, linked award shortcut, and SSE push work end-to-end", async t => {
  const fixture = createTempFixture({ t });
  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir
  });

  // Connect SSE listener before mutating state
  const sseAbort = new AbortController();
  let sseReader;
  try {
    const sseRes = await fetch(`${srv.baseUrl}/api/events`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    assert.ok((sseRes.headers.get("content-type") || "").includes("text/event-stream"));
    sseReader = sseRes.body.getReader();
    const readEvent = createSseReader(sseReader, sseAbort);
    await readEvent(frame => /^event: connected\r?$/m.test(frame), "connected");

    const fakeVideoA = Buffer.from("0123456789abcdef-video-a-payload");
    const upA = await fetch(`${srv.baseUrl}/api/admin/videos/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent("01_開場介紹.mp4")
      },
      body: fakeVideoA
    });
    assert.equal(upA.status, 200);
    const upAJson = await upA.json();
    assert.equal(upAJson.ok, true);
    assert.equal(upAJson.filename, "01_開場介紹.mp4");

    await readEvent(frame => /^event: update\r?$/m.test(frame), "update");
  } finally {
    if (sseReader) await sseReader.cancel().catch(() => {});
    sseAbort.abort();
  }

  // Verify HTTP Range 206 streaming works on /server/data/videos/
  const rangeRes = await fetch(`${srv.baseUrl}/server/data/videos/${encodeURIComponent("01_開場介紹.mp4")}`, {
    headers: { Range: "bytes=0-7" }
  });
  assert.equal(rangeRes.status, 206);
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
  assert.equal(rangeBuf.toString("utf8"), "01234567");

  // Update playlist defaults & control playback + morph fullscreen <-> corner
  const plRes = await fetchJson(`${srv.baseUrl}/api/admin/videos/playlist`, {
    method: "PUT",
    body: JSON.stringify({
      items: [
        {
          filename: "01_開場介紹.mp4",
          title: "年度聚餐開場",
          defaultMode: "fullscreen",
          defaultLoop: false,
          defaultEndBehavior: "auto-hide"
        }
      ]
    })
  });
  assert.equal(plRes.status, 200);
  assert.equal(plRes.body.state.videos.items[0].title, "年度聚餐開場");

  const playRes = await fetchJson(`${srv.baseUrl}/api/admin/videos/control`, {
    method: "POST",
    body: JSON.stringify({ action: "play" })
  });
  assert.equal(playRes.status, 200);
  assert.equal(playRes.body.state.videos.active.active, true);
  assert.equal(playRes.body.state.videos.active.mode, "fullscreen");

  const morphRes = await fetchJson(`${srv.baseUrl}/api/admin/videos/control`, {
    method: "POST",
    body: JSON.stringify({ action: "config", mode: "corner", corner: "bottom-left", cornerSize: "sm" })
  });
  assert.equal(morphRes.status, 200);
  assert.equal(morphRes.body.state.videos.active.mode, "corner");
  assert.equal(morphRes.body.state.videos.active.corner, "bottom-left");

  const stageId = "test-projection";
  const presence = await fetchJson(`${srv.baseUrl}/api/stage/presence`, {
    method: "POST", body: JSON.stringify({ stageId })
  });
  assert.equal(presence.body.primary, true);

  // Stage reports ended -> auto-hide transitions video to stopped
  const telRes = await fetchJson(`${srv.baseUrl}/api/stage/video-telemetry`, {
    method: "POST",
    body: JSON.stringify({
      stageId,
      filename: "01_開場介紹.mp4",
      commandSeq: morphRes.body.state.videos.active.commandSeq,
      ended: true
    })
  });
  assert.equal(telRes.status, 200);
  assert.equal(telRes.body.stateChanged, true);

  const afterEndStage = await fetchJson(`${srv.baseUrl}/api/state?view=stage`);
  assertNoForbiddenKeys(afterEndStage.body);
  assert.equal(afterEndStage.body.video.active, false);

  // Delete video cleanly
  const delRes = await fetchJson(`${srv.baseUrl}/api/admin/videos/${encodeURIComponent("01_開場介紹.mp4")}`, {
    method: "DELETE"
  });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.state.videos.items.length, 0);
});

async function attachProjection(t, srv, fixture = null) {
  const abort = new AbortController();
  const response = await fetch(srv.baseUrl + "/api/events", { signal: abort.signal });
  const reader = response.body.getReader();
  const close = async () => {
    abort.abort();
    await reader.cancel().catch(() => {});
  };
  if (fixture?.track) fixture.track(close);
  else t.after(close);
  const readEvent = createSseReader(reader, abort);
  const stageId = randomUUID();
  const post = (url, data) => fetchJson(srv.baseUrl + url, {
    method: "POST", body: JSON.stringify({ stageId, ...data })
  });
  assert.equal((await post("/api/stage/presence", {})).body.primary, true);
  async function next(type) {
    let message;
    await readEvent(frame => {
      if (!/^event: mc\r?$/m.test(frame)) return false;
      message = JSON.parse(frame.split("data: ")[1]);
      return message.stageId === stageId && message.type === type;
    }, `mc ${type}`, 3500);
    return message;
  }
  return { next, post, ack: async (cue, event) => {
    const r = await post("/api/stage/mc", { seq: cue.seq, cueId: cue.cueId, event });
    return r.body.accepted;
  } };
}

test("AI MC award sequencer reads winners sequentially with card highlights and mutes immediately on video playback or PANIC HIDE", async t => {
  const fixture = createTempFixture({ t });
  fs.writeFileSync(
    path.join(fixture.dataDir, "awards.csv"),
    "\uFEFFsection_id,section_title,subtitle,name,department,note,per_page,video_file\r\n" +
      "AWD-01,長期服務獎,感謝同行,陳志明,廠房生產部,滿10年,2,backup.mp4\r\n" +
      "AWD-01,長期服務獎,感謝同行,林詩韻,中環分店,滿10年,2,backup.mp4\r\n",
    "utf8"
  );
  fs.mkdirSync(path.join(fixture.dataDir, "videos"), { recursive: true });
  fs.writeFileSync(path.join(fixture.dataDir, "videos", "backup.mp4"), "0123456789abcdef", "utf8");

  const performed = [];
  let interruptCount = 0;
  const fakeBridge = {
    studioUrl: "http://127.0.0.1:5173",
    async checkStatus() {
      return { online: true, studioUrl: "http://127.0.0.1:5173", characterId: "onigiri_mc" };
    },
    getCachedStatus() {
      return { online: true, studioUrl: "http://127.0.0.1:5173", characterId: "onigiri_mc" };
    },
    async setState() {
      return { ok: true };
    },
    async perform(payload) {
      performed.push(payload);
      return { ok: true };
    },
    async interrupt() {
      interruptCount += 1;
      return { ok: true };
    }
  };

  const { createTtsService } = require("./ttsService");
  const fakeTts = createTtsService({
    cacheDir: path.join(fixture.dataDir, "audio_cache"),
    synthesizeSegment: async () => Buffer.alloc(600, 0x33) // ~450ms floor
  });

  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir,
    avatarBridge: fakeBridge,
    ttsService: fakeTts,
    awardInterWinnerPauseMs: 40
  });

  const screen = await attachProjection(t, srv, fixture);
  // Switch voice to male_host & prebake
  const voiceSwitch = await fetchJson(`${srv.baseUrl}/api/admin/avatar/control`, {
    method: "POST",
    body: JSON.stringify({ action: "set-voice", voiceId: "male_host" })
  });
  assert.equal(voiceSwitch.status, 200);
  assert.equal(voiceSwitch.body.state.avatar.voiceId, "male_host");

  const prebakeRes = await fetchJson(`${srv.baseUrl}/api/admin/avatar/prebake`, {
    method: "POST",
    body: JSON.stringify({ allVoices: false })
  });
  assert.equal(prebakeRes.status, 200);
  assert.equal(prebakeRes.body.ok, true);
  assert.equal(prebakeRes.body.state.avatar.cacheCoverage.allAwardsReady, true);

  // Present Award directly to winners page -> AI MC reads winner 0 then winner 1 (without auto-starting backup.mp4!)
  const presentRes = await fetchJson(`${srv.baseUrl}/api/admin/awards/present`, {
    method: "POST",
    body: JSON.stringify({ sectionId: "AWD-01", skipCover: true })
  });
  assert.equal(presentRes.status, 200);
  assert.equal(presentRes.body.state.videos.active.active, false);

  const first = await screen.next("play");
  assert.equal(presentRes.body.state.avatar.activeAwardHighlightIndex, -1);
  assert.equal(first.text, "廠房生產部，陳志明！");
  assert.equal(first.nameReading, true);
  assert.equal(first.voiceId, "male_host");
  assert.equal((await fetch(srv.baseUrl + first.audioUrl)).status, 200);
  assert.equal(await screen.ack(first, "ended"), false);
  assert.equal(await screen.ack(first, "started"), true);
  const stageDuringFirst = await fetchJson(`${srv.baseUrl}/api/state?view=stage`);
  assertNoForbiddenKeys(stageDuringFirst.body);
  assert.equal(stageDuringFirst.body.avatar.activeAwardHighlightIndex, 0);
  assert.equal(performed.length, 0, "no parallel playback in Studio");
  assert.equal(await screen.ack(first, "ended"), true);
  const second = await screen.next("play");
  assert.equal(second.text, "中環分店，林詩韻！");
  assert.equal(await screen.ack(first, "ended"), false);
  assert.equal(await screen.ack(second, "started"), true);
  assert.equal((await fetchJson(srv.baseUrl + "/api/state")).body.avatar.activeAwardHighlightIndex, 1);
  assert.equal(await screen.ack(second, "ended"), true);
  const stageAfterPageDone = await fetchJson(`${srv.baseUrl}/api/state?view=stage`);
  assert.equal(stageAfterPageDone.body.avatar.activeAwardHighlightIndex, -1);
  assert.equal(stageAfterPageDone.body.award.page, 0, "stays on page 0 waiting for manual Next");

  // Starting backup video immediately interrupts AI MC and sets suppressedByVideo = true
  const playBackup = await fetchJson(`${srv.baseUrl}/api/admin/videos/control`, {
    method: "POST",
    body: JSON.stringify({ action: "load-play", filename: "backup.mp4", mode: "corner" })
  });
  assert.equal(playBackup.status, 200);
  assert.equal(interruptCount, 0);
  assert.equal((await screen.next("stop")).panic, false);
  const stageWithVideo = await fetchJson(`${srv.baseUrl}/api/state?view=stage`);
  assert.equal(stageWithVideo.body.avatar.suppressedByVideo, true);

  // Panic Hide disables AI MC immediately
  const panicRes = await fetchJson(`${srv.baseUrl}/api/admin/avatar/control`, {
    method: "POST",
    body: JSON.stringify({ action: "panic-hide" })
  });
  assert.equal(panicRes.status, 200);
  assert.equal(panicRes.body.state.avatar.enabled, false);
  assert.equal(panicRes.body.state.director.mute, "pending");
  const panic = await screen.next("stop");
  assert.equal(panic.panic, true);
  assert.equal(panic.showSeq, panicRes.body.state.showSeq);
  assert.equal(await screen.ack(panic, "muted"), true);
  const admin = await fetchJson(srv.baseUrl + "/api/state?view=admin");
  assert.equal(admin.body.director.mute, "confirmed");
});

test("AI MC /speak rejects manual hidden slot (400), set-expression skips bridge calls during active video, /favicon.ico returns 204, and watchFiles canonicalizes temp dirs", async t => {
  const fixture = createTempFixture({ t });
  fs.mkdirSync(path.join(fixture.dataDir, "videos"), { recursive: true });
  fs.writeFileSync(path.join(fixture.dataDir, "videos", "clip.mp4"), "0123456789abcdef", "utf8");

  const bridgeSetStates = [];
  const bridgePerforms = [];
  const fakeBridge = {
    studioUrl: "http://127.0.0.1:5182",
    async checkStatus() {
      return { online: true, studioUrl: "http://127.0.0.1:5182", characterId: "onigiri_mc" };
    },
    getCachedStatus() {
      return { online: true, studioUrl: "http://127.0.0.1:5182", characterId: "onigiri_mc" };
    },
    async setState(payload) {
      bridgeSetStates.push(payload);
      return { ok: true };
    },
    async perform(payload) {
      bridgePerforms.push(payload);
      return { ok: true };
    },
    async interrupt() {
      return { ok: true };
    }
  };

  const { createTtsService } = require("./ttsService");
  const fakeTts = createTtsService({
    cacheDir: path.join(fixture.dataDir, "audio_cache"),
    synthesizeSegment: async () => Buffer.alloc(600, 0x33)
  });

  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir,
    watchFiles: true,
    avatarBridge: fakeBridge,
    ttsService: fakeTts
  });

  const screen = await attachProjection(t, srv, fixture);
  // P2-10: /favicon.ico returns 204 instead of 404
  const favRes = await fetch(`${srv.baseUrl}/favicon.ico`);
  assert.equal(favRes.status, 204);

  // P2-10: uploading a video under watchFiles:true on Windows temp dir succeeds without libuv crash
  const uploadRes = await fetch(`${srv.baseUrl}/api/admin/videos/upload`, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-File-Name": encodeURIComponent("watcher_probe.mp4")
    },
    body: Buffer.from("0123456789abcdef")
  });
  assert.equal(uploadRes.status, 200);

  // P2-7: manual hidden slot rejects /api/admin/avatar/speak with 400 and does not call perform
  const hideSlot = await fetchJson(`${srv.baseUrl}/api/admin/avatar/control`, {
    method: "POST",
    body: JSON.stringify({ action: "set-slot", slotOverride: "hidden" })
  });
  assert.equal(hideSlot.status, 200);
  assert.equal(hideSlot.body.state.avatar.mode, "manual");
  assert.equal(hideSlot.body.state.avatar.slotOverride, "hidden");

  const blockedSpeak = await fetchJson(`${srv.baseUrl}/api/admin/avatar/speak`, {
    method: "POST",
    body: JSON.stringify({ presetId: "welcome" })
  });
  assert.equal(blockedSpeak.status, 400);
  assert.equal(blockedSpeak.body.ok, false);
  assert.equal(
    blockedSpeak.body.error,
    "目前 AI MC 站位為「暫時隱藏」，請先切回 AUTO 或其他顯示站位再進行播報"
  );
  assert.equal(bridgePerforms.length, 0);

  // Restore AUTO slot -> /speak works cleanly again
  const autoSlot = await fetchJson(`${srv.baseUrl}/api/admin/avatar/control`, {
    method: "POST",
    body: JSON.stringify({ action: "set-slot", slotOverride: "auto" })
  });
  assert.equal(autoSlot.status, 200);
  const okSpeak = await fetchJson(`${srv.baseUrl}/api/admin/avatar/speak`, {
    method: "POST",
    body: JSON.stringify({ presetId: "welcome" })
  });
  assert.equal(okSpeak.status, 200);
  assert.equal(okSpeak.body.ok, true);
  assert.equal(bridgePerforms.length, 0);
  const welcome = await screen.next("play");
  assert.equal(welcome.cueId, okSpeak.body.cueId);
  assert.equal(await screen.ack(welcome, "started"), true);

  // P2-8: set-expression updates showState but skips bridge forwarding while video is active
  const playClip = await fetchJson(`${srv.baseUrl}/api/admin/videos/control`, {
    method: "POST",
    body: JSON.stringify({ action: "load-play", filename: "clip.mp4", mode: "fullscreen" })
  });
  assert.equal(playClip.status, 200);
  const performsBeforeVideoExpr = bridgePerforms.length;
  const statesBeforeVideoExpr = bridgeSetStates.length;

  const exprDuringVideo = await fetchJson(`${srv.baseUrl}/api/admin/avatar/control`, {
    method: "POST",
    body: JSON.stringify({
      action: "set-expression",
      expression: "starry",
      props: ["prop_matsuri_fan"],
      motionPreset: "dance_groove"
    })
  });
  assert.equal(exprDuringVideo.status, 200);
  assert.equal(exprDuringVideo.body.state.avatar.expression, "starry");
  assert.equal(bridgePerforms.length, performsBeforeVideoExpr);
  assert.equal(bridgeSetStates.length, statesBeforeVideoExpr);

  const exprStateOnlyDuringVideo = await fetchJson(`${srv.baseUrl}/api/admin/avatar/control`, {
    method: "POST",
    body: JSON.stringify({ action: "set-expression", expression: "happy" })
  });
  assert.equal(exprStateOnlyDuringVideo.status, 200);
  assert.equal(exprStateOnlyDuringVideo.body.state.avatar.expression, "happy");
  assert.equal(bridgeSetStates.length, statesBeforeVideoExpr);

  assert.equal(await screen.ack(welcome, "ended"), false, "video cancels the pending output");
  // Stop video -> queue visual cues exclusively on the projection.
  await fetchJson(`${srv.baseUrl}/api/admin/videos/control`, {
    method: "POST",
    body: JSON.stringify({ action: "stop" })
  });
  const exprNormal = await fetchJson(`${srv.baseUrl}/api/admin/avatar/control`, {
    method: "POST",
    body: JSON.stringify({ action: "set-expression", expression: "happy" })
  });
  assert.equal(exprNormal.status, 200);
  assert.equal(bridgeSetStates.length, statesBeforeVideoExpr);
  assert.equal((await screen.next("config")).config.expression, "happy");

  const exprWithMotion = await fetchJson(`${srv.baseUrl}/api/admin/avatar/control`, {
    method: "POST",
    body: JSON.stringify({
      action: "set-expression",
      expression: "starry",
      motionPreset: "dance_groove"
    })
  });
  assert.equal(exprWithMotion.status, 200);
  assert.equal(bridgePerforms.length, performsBeforeVideoExpr);
  const config = (await screen.next("config")).config;
  assert.deepEqual(config.keyframes, require("./avatarBridge").MOTION_PRESETS.dance_groove);
  assert.equal(config.expression, "surprised");
});

test("video delete rejects same-filename replacement during async confirmation, watchFiles playlist cache invalidates cleanly, CSV preview never reuses live health, and mirror status stays admin-only", async t => {
  const fixture = createTempFixture({ t });
  const mirrorDir = path.join(fixture.rootDir, "usb-mirror");

  // Disjoint mirror path enforced at createApp startup
  assert.throws(
    () => createApp({ dataDir: fixture.dataDir, cacheDir: fixture.cacheDir, staticDir: fixture.staticDir, mirrorDir: fixture.cacheDir }),
    { code: "INVALID_MIRROR_PATH" }
  );

  const { parseRunArgs } = require("./server");
  assert.deepEqual(parseRunArgs(["18888", "n", "--mirror-dir", mirrorDir]), {
    devPort: "18888",
    noOpen: "n",
    hostOverride: undefined,
    mirrorDir
  });
  assert.deepEqual(parseRunArgs([`--mirror-dir=${mirrorDir}`, "19000"]), {
    devPort: "19000",
    noOpen: undefined,
    hostOverride: undefined,
    mirrorDir
  });

  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir,
    watchFiles: true,
    mirrorDir
  });

  // 1. Live health memoization must NEVER leak into CSV preview validation or vice-versa
  const liveAdmin1 = await fetchJson(`${srv.baseUrl}/api/state?view=admin`);
  assert.equal(liveAdmin1.status, 200);
  assert.equal(liveAdmin1.body.health.ok, true);
  assert.equal(liveAdmin1.body.mirror.enabled, true);

  const badCsvVal = await fetchJson(`${srv.baseUrl}/api/admin/csv/validate`, {
    method: "POST",
    body: JSON.stringify({
      kind: "prizes",
      csvText: "prize_id,label,item_name,sub_items,tier,count,draw_count\nP1,首輪,Broken,,InvalidTier,1,1\n"
    })
  });
  assert.equal(badCsvVal.status, 200);
  assert.equal(badCsvVal.body.ok, false);
  assert.equal(badCsvVal.body.health.ok, false);

  const liveAdmin2 = await fetchJson(`${srv.baseUrl}/api/state?view=admin`);
  assert.equal(liveAdmin2.body.health.ok, true, "CSV preview must never pollute live cached health");

  // Stage view must NEVER leak mirror metadata
  const stageState = await fetchJson(`${srv.baseUrl}/api/state?view=stage`);
  assertNoForbiddenKeys(stageState.body);
  assert.equal(stageState.body.mirror, undefined);

  // Trigger a commit and verify USB mirror syncs and surfaces digest/timestamp/lag in Admin state
  const sel = await fetchJson(`${srv.baseUrl}/api/admin/select-prize`, {
    method: "POST",
    body: JSON.stringify({ prizeId: "P31", ...await editExpectation(srv) })
  });
  assert.equal(sel.status, 200);
  await srv.app.flushMirror(1500);
  const mirroredAdmin = await fetchJson(`${srv.baseUrl}/api/state?view=admin`);
  assert.equal(mirroredAdmin.body.mirror.status, "synced");
  assert.equal(mirroredAdmin.body.mirror.lagCommits, 0);
  assert.match(mirroredAdmin.body.mirror.lastSyncedDigest, /^[0-9a-f]{64}$/);
  assert.ok(mirroredAdmin.body.mirror.lastSyncedAt);

  // 2. Upload video under watchFiles=true, overwrite same filename, verify stale delete returns 409 VIDEO_CHANGED
  const upload1 = await fetch(`${srv.baseUrl}/api/admin/videos/upload`, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-File-Name": encodeURIComponent("clip.mp4")
    },
    body: Buffer.from("first-version-bytes")
  });
  assert.equal(upload1.status, 200);
  const upload1Body = await upload1.json();
  const item1 = upload1Body.state.videos.items.find(v => v.filename === "clip.mp4");
  assert.ok(item1, "watchFiles playlist cache must invalidate immediately on upload");

  // Replace same filename with different bytes while delete confirmation modal would be open
  const upload2 = await fetch(`${srv.baseUrl}/api/admin/videos/upload`, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-File-Name": encodeURIComponent("clip.mp4")
    },
    body: Buffer.from("second-version-replacement-bytes-longer")
  });
  assert.equal(upload2.status, 200);
  const upload2Body = await upload2.json();
  const item2 = upload2Body.state.videos.items.find(v => v.filename === "clip.mp4");
  assert.notEqual(item2.sizeBytes, item1.sizeBytes);

  // Stale delete with old size/mtime MUST be rejected with 409 VIDEO_CHANGED and keep file on disk
  const staleDel = await fetchJson(
    `${srv.baseUrl}/api/admin/videos/clip.mp4?expectedSizeBytes=${item1.sizeBytes}&expectedMtimeMs=${item1.mtimeMs}`,
    { method: "DELETE" }
  );
  assert.equal(staleDel.status, 409);
  assert.equal(staleDel.body.code, "VIDEO_CHANGED");
  assert.equal(fs.existsSync(path.join(fixture.dataDir, "videos", "clip.mp4")), true);

  // Fresh delete with matching size/mtime succeeds and invalidates playlist cache immediately
  const freshDel = await fetchJson(
    `${srv.baseUrl}/api/admin/videos/clip.mp4?expectedSizeBytes=${item2.sizeBytes}&expectedMtimeMs=${item2.mtimeMs}`,
    { method: "DELETE" }
  );
  assert.equal(freshDel.status, 200);
  assert.equal(freshDel.body.ok, true);
  assert.equal(freshDel.body.state.videos.items.some(v => v.filename === "clip.mp4"), false);
  assert.equal(fs.existsSync(path.join(fixture.dataDir, "videos", "clip.mp4")), false);
});

test("Wave-2 integration: /api/sfx routes, set-sfx, set-preset, set-aec-ns, and GPU delegate presence work end-to-end", async t => {
  const fixture = createTempFixture({ t });
  const srv = await startTestServer({
    fixture,
    dataDir: fixture.dataDir,
    cacheDir: fixture.cacheDir,
    staticDir: fixture.staticDir
  });

  // 1. /api/sfx catalog & bundled CC0 WAV serving
  const sfxList = await fetchJson(`${srv.baseUrl}/api/sfx`);
  assert.equal(sfxList.status, 200);
  assert.equal(sfxList.body.ok, true);
  const ids = sfxList.body.items.map(i => i.id).sort();
  assert.deepEqual(ids, ["award_chime", "rain_swoosh", "roof_open", "winner_reveal"]);

  const wavRes = await fetch(`${srv.baseUrl}/api/sfx/roof_open.wav`);
  assert.equal(wavRes.status, 200);
  assert.equal(wavRes.headers.get("content-type"), "audio/wav");
  const wavBuf = Buffer.from(await wavRes.arrayBuffer());
  assert.equal(wavBuf.subarray(0, 4).toString("ascii"), "RIFF");

  // 2. Register primary stage with per-detector GPU delegates + AEC/NS
  const pres = await fetchJson(`${srv.baseUrl}/api/stage/presence`, {
    method: "POST",
    body: JSON.stringify({
      stageId: "stage-w2",
      claim: true,
      stats: {
        profileRevision: "a".repeat(64), profileVoiceId: "female_lively",
        audioReady: true,
        rigReady: true,
        selected: { input: "mic-1", output: "out-1", camera: "", aecNs: true },
        delegates: { face: "GPU", hand: "GPU", pose: "GPU" },
        requestedDelegate: "GPU"
      }
    })
  });
  assert.equal(pres.status, 200);
  assert.equal(pres.body.primary, true);

  const adminBefore = await fetchJson(`${srv.baseUrl}/api/state?view=admin`);
  assert.deepEqual(adminBefore.body.director.stage.delegates, { face: "GPU", hand: "GPU", pose: "GPU" });
  assert.equal(adminBefore.body.director.stage.requestedDelegate, "GPU");
  assert.equal(adminBefore.body.director.stage.profileRevision, "a".repeat(64));
  assert.equal(adminBefore.body.director.stage.profileVoiceId, "female_lively");
  assert.equal(adminBefore.body.director.stage.selected.aecNs, true);

  // 3. set-sfx updates both admin and stage views cleanly
  const sfxCtrl = await fetchJson(`${srv.baseUrl}/api/admin/avatar/control`, {
    method: "POST",
    body: JSON.stringify({ action: "set-sfx", sfxMuted: true, sfxVolume: 0.45 })
  });
  assert.equal(sfxCtrl.status, 200);
  assert.equal(sfxCtrl.body.state.director.sfxMuted, true);
  assert.equal(sfxCtrl.body.state.director.sfxVolume, 0.45);
  const stageAfterSfx = await fetchJson(`${srv.baseUrl}/api/state?view=stage`);
  assert.equal(stageAfterSfx.body.director.sfxMuted, true);
  assert.equal(stageAfterSfx.body.director.sfxVolume, 0.45);

  // 4. Atomic set-preset switches full (voiceId, personality, emotion) tuple
  const presetCtrl = await fetchJson(`${srv.baseUrl}/api/admin/avatar/control`, {
    method: "POST",
    body: JSON.stringify({ action: "set-preset", voiceId: "male_host", personality: "playful", emotion: "playful" })
  });
  assert.equal(presetCtrl.status, 200);
  assert.equal(presetCtrl.body.state.avatar.voiceId, "male_host");
  assert.equal(presetCtrl.body.state.director.personality, "playful");
  assert.equal(presetCtrl.body.state.director.emotion, "playful");

  // 5. set-aec-ns accepted when stage connected and idle
  const aecCtrl = await fetchJson(`${srv.baseUrl}/api/admin/avatar/control`, {
    method: "POST",
    body: JSON.stringify({ action: "set-aec-ns", aecNs: false })
  });
  assert.equal(aecCtrl.status, 200);
  assert.equal(aecCtrl.body.ok, true);

  const presence = body => fetchJson(srv.baseUrl + "/api/stage/presence", {
    method: "POST", body: JSON.stringify(body)
  });
  const profile = async () => (await fetchJson(srv.baseUrl + "/api/state?view=admin")).body.director.stage.profileRevision;
  await presence({ stageId: "standby", stats: { profileRevision: "b".repeat(64) } });
  assert.equal(await profile(), "a".repeat(64));
  await presence({ stageId: "stage-w2", release: true });
  assert.equal(await profile(), undefined);
  await presence({ stageId: "standby", stats: { profileRevision: "unknown" } });
  assert.equal(await profile(), undefined);
});

test("stage channel orders profile-only updates and clears invalid or released profile metadata", t => {
  const { createStageChannel } = require("./stageChannel");
  const changes = [];
  const channel = createStageChannel({ emit() {}, onLost() {}, changed: reason => changes.push(reason) });
  t.after(() => channel.close());
  const beat = (profileRevision, profileVoiceId = "female_lively") => {
    channel.presence({ stageId: "main", stats: { profileRevision, profileVoiceId } });
    return channel.view();
  };
  const first = beat("a".repeat(64));
  assert.equal(first.profileRevision, "a".repeat(64));
  assert.equal(beat(first.profileRevision).revision, first.revision);
  const second = beat("b".repeat(16));
  assert.equal(second.revision, first.revision + 1);
  const third = beat(second.profileRevision, "male_host");
  assert.equal(third.profileVoiceId, "male_host");
  assert.equal(third.revision, second.revision + 1);
  assert.equal(changes.length, 3);
  assert.equal(beat(second.profileRevision, "__proto__").profileVoiceId, undefined);
  for (const invalid of ["unknown", "a".repeat(15), "x".repeat(16), "f".repeat(65), null]) {
    const stage = beat(invalid);
    assert.equal(stage.profileRevision, undefined);
    assert.equal(stage.profileVoiceId, undefined);
  }
  beat(first.profileRevision);
  channel.presence({ stageId: "main", release: true });
  assert.equal(channel.view().profileRevision, undefined);
});

test("fixture closes in reverse order, isolates Studio, and reads buffered SSE with a deadline", async t => {
  const fixture = createTempFixture({ t });
  const order = [];
  const record = name => {
    assert.equal(fs.existsSync(fixture.rootDir), true);
    order.push(name);
  };
  fixture.track(() => record("first"));
  fixture.track({ close: async () => record("last") });
  await fixture.teardown();
  assert.deepEqual(order, ["last", "first"]);
  assert.equal(fs.existsSync(fixture.rootDir), false);

  const failing = createTempFixture({ t, copyDefaultData: false });
  let remainingClosed = false;
  failing.track(() => { remainingClosed = fs.existsSync(failing.rootDir); });
  failing.track(() => { throw new Error("close failed"); });
  await assert.rejects(failing.teardown(), /close failed/);
  assert.equal(remainingClosed, true);
  assert.equal(fs.existsSync(failing.rootDir), false);

  const abort = new AbortController();
  let cancelled = false;
  const reader = new ReadableStream({
    start(controller) {
      const bytes = Buffer.from("data: \u958b\r\n\r\nevent: update\n\n");
      controller.enqueue(bytes.subarray(0, 7));
      controller.enqueue(bytes.subarray(7));
    },
    cancel() { cancelled = true; }
  }).getReader();
  const readEvent = createSseReader(reader, abort);
  assert.equal(await readEvent(() => true, "data"), "data: \u958b");
  assert.equal(await readEvent(() => true, "update"), "event: update");
  await assert.rejects(readEvent(() => true, "missing", 25), /Timed out after 25ms waiting for SSE missing/);
  assert.equal(abort.signal.aborted, true);
  assert.equal(cancelled, true);

  const live = createTempFixture({ t });
  const srv = await startTestServer({ fixture: live, dataDir: live.dataDir, cacheDir: live.cacheDir, staticDir: live.staticDir });
  const status = await fetchJson(srv.baseUrl + "/api/admin/avatar/status?force=1");
  assert.equal(status.status, 200);
  assert.equal(status.body.live2dHealth.online, false);
  assert.equal(status.body.live2dHealth.studioUrl, null);
  await live.teardown();
  assert.equal(srv.server.listening, false);
});
