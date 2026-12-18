const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { parse } = require("csv-parse/sync");
const csvData = require("./csvData");
const help = require("./help");
const { createApp, neutralizeCsvFormulaCell, buildDownloadAuditCsv } = require("./server");
const { isStageDrawRequest } = require("./lotteryRounds");

const payloads = [
  '=HYPERLINK("http://evil","x")', "+cmd|' /C calc'!A0", '-2+3,"quoted"',
  "@SUM(A1:A2)\n=1+1", "\t=1+1", "\r+2+2"
];
const names = ["", " ", "   "].flatMap(space => payloads.map(value => space + value));
const fields = ["prizeId", "label", "itemName", "subItem", "tier", "ticketNo",
  "participantId", "name", "department", "pool", "status", "drawnAt", "voidedAt"];

function checkCsv(bytes, records, download) {
  assert.deepEqual(bytes.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
  const [headers, ...rows] = parse(bytes, { bom: true });
  assert.equal(headers.length, 13);
  assert.deepEqual(headers, help.AUDIT_HEADERS);
  assert.deepEqual(rows, records.map(record => fields.map(field => {
    const value = String(record[field] ?? "");
    const dangerous = payloads.some(p => value.replace(/^ +/, "").startsWith(p[0]));
    return download && dangerous ? "'" + value : value;
  })));
}

test("downloads quote dangerous prefixes exactly once and preserve safe cells", () => {
  for (const space of ["", " ", "   "]) {
    for (const payload of payloads) {
      for (const value of [space + payload[0], space + payload]) {
        assert.equal(neutralizeCsvFormulaCell(value), "'" + value);
      }
    }
  }
  for (const value of ["TKT-0001", "2026-12-18T00:00:00Z", "王小明", "Alice-Bob",
    "user@corp.example", "100+200", "a=b", "", null, undefined, 0, 42]) {
    assert.equal(neutralizeCsvFormulaCell(value), String(value ?? ""));
  }
  const rows = names.map(value => [value, value, value, value, "Small", value, value,
    value, value, value, "VALID", "2026-12-18T00:00:00Z", ""]);
  const records = rows.map(row => Object.fromEntries(fields.map((key, i) => [key, row[i]])));
  checkCsv(Buffer.from(buildDownloadAuditCsv(records)), records, true);
  assert.equal(help.buildAuditCsv(records), csvData.formatCsv(help.AUDIT_HEADERS, rows));
});

function csv(kind, rows) {
  return csvData.formatCsv(csvData.CSV_HEADERS[kind], rows);
}

test("roster and prize CSV retain literal formula-like data", () => {
  const people = csvData.parseParticipantsCsv(csv("participants", [
    ["T1", "P1", "=SUM(1,2)", "-Ops", "Team", "FT", "Y"]
  ]));
  const prizes = csvData.parsePrizesCsv(csv("prizes", [
    ["A", "+VIP", "@Guest", "", "Small", 1, 1]
  ]));
  assert.deepEqual(people.errors, []);
  assert.deepEqual(prizes.errors, []);
  assert.equal(people.rows[0].name, "=SUM(1,2)");
  assert.equal(people.rows[0].department, "-Ops");
  assert.equal(prizes.rows[0].label, "+VIP");
  assert.equal(prizes.rows[0].itemName, "@Guest");
});

async function fixture(t, { audit = false, nan = false } = {}) {
  let app, server, api;
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "draw-guard-"));
  t.after(async () => {
    try {
      await close();
    } finally {
      t.mock.reset();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  async function close() {
    try {
      await app?.closeWatcher();
    } finally {
      if (server) {
        const closed = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        await closed;
        server = undefined;
      }
    }
  }

  const dataDir = path.join(rootDir, "data");
  const cacheDir = path.join(rootDir, "cache");
  const staticDir = path.join(rootDir, "static");
  for (const dir of [dataDir, cacheDir, staticDir]) fs.mkdirSync(dir);
  const count = audit ? names.length : 2;
  const roster = audit ? names : ["=SUM(1,2)", "Bob", "Carol", "Dan"];
  const datasets = {
    participants: roster.map((name, i) => ["T-" + i, "ID-" + i, audit ? "Test" + i : name,
      "Ops", "Team", "FT", "Y"]),
    prizes: [["A", "Prize", "Gift", audit ? "" : "獎品甲:1|獎品乙:1", "Small", count, count]],
    pool_quotas: [["TEAM", "Team", "FT", count, "Small"]]
  };
  for (const [kind, rows] of Object.entries(datasets)) {
    fs.writeFileSync(path.join(dataDir, kind + ".csv"), csv(kind, rows));
  }
  if (audit) {
    // Inject after trimming, including on the draw's disk consistency check.
    const load = csvData.loadDataFiles;
    t.mock.method(csvData, "loadDataFiles", (...args) => {
      const data = load(...args);
      data.participants.forEach((row, i) => { row.name = names[i]; });
      return data;
    });
  }
  if (nan) {
    // NaN has no JSON representation. Restore it only for this sentinel.
    const parser = require("body-parser");
    const json = parser.json;
    t.mock.getter(parser, "json", () => options => json({
      ...options, reviver: (key, value) => key === "expectedShowSeq" && value === "NaN" ? NaN : value
    }));
  }
  const offline = () => ({
    online: false, studioUrl: null, characterId: null, expressions: [], props: [],
    checkedAt: Date.now(), lastError: "stubbed"
  });
  async function start() {
    await close();
    app = createApp({
      dataDir, cacheDir, staticDir, random: () => 0, watchFiles: false,
      avatarBridge: { studioUrl: null, getCachedStatus: offline, checkStatus: async () => offline() }
    });
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    api = "http://127.0.0.1:" + server.address().port + "/api";
  }
  await start();

  async function request(route, body, status = 200, code, headers = {}) {
    const response = await fetch(api + route, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body, (_, value) => Number.isNaN(value) ? "NaN" : value)
    });
    const result = await response.json();
    assert.equal(response.status, status, route + " " + JSON.stringify(body) + " " + result.error);
    if (code) assert.equal(result.code, code, route);
    if (body && status === 200) assert.equal(result.ok, true, route);
    return result;
  }
  const admin = () => request("/admin/state");
  const primary = async stageId => assert.equal((await request("/stage/presence", { stageId })).primary, true);
  async function complete(round, stageId = "main") {
    await primary(stageId);
    for (const status of ["started", "revealed", "completed"]) {
      const ack = await request("/rounds/" + round.roundId + "/ack", { stageId, status, attempt: round.attempt });
      assert.ok(ack.round[status + "At"]);
      assert.equal(ack.round.status, status === "revealed" ? "started" : status);
    }
  }
  const stateFile = path.join(cacheDir, "state.json");
  const auditFile = path.join(cacheDir, "lottery_results.csv");
  const disk = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
  async function verifyAudit(records) {
    const raw = fs.readFileSync(auditFile);
    assert.deepEqual(raw, Buffer.from(help.buildAuditCsv(records)));
    checkCsv(raw, records, false);
    const response = await fetch(api + "/admin/export/csv");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("content-disposition"), 'attachment; filename="lottery_audit_results.csv"');
    checkCsv(Buffer.from(await response.arrayBuffer()), records, true);
  }
  return { request, admin, primary, complete, start, disk, verifyAudit, dataDir, stateFile, auditFile };
}

function draw(view, requestId = "first") {
  return { requestId, prizeId: "A", roundId: view.nextRoundId,
    expectedVersion: view.version, expectedShowSeq: view.showSeq };
}

function edit(view) {
  return { expectedVersion: view.version, expectedServerEpoch: view.serverEpoch,
    expectedNextRoundId: view.nextRoundId };
}

test("audit repair restores literal recovery bytes while HTTP downloads stay escaped", async t => {
  const f = await fixture(t, { audit: true });
  await f.request("/draw", draw(await f.admin()));
  const { records } = f.disk();
  assert.deepEqual(records.map(r => r.name).sort(), [...names].sort());
  await f.verifyAudit(records);
  fs.writeFileSync(f.auditFile, "broken");
  await f.request("/admin/audit/repair", {});
  await f.verifyAudit(records);
});

function snapshot({ version, records, stats, round, nextRoundId, selectedPrizeId }) {
  return { version, records, stats, round, nextRoundId, selectedPrizeId };
}

async function unchanged(f, action) {
  const before = snapshot(await f.admin());
  const bytes = () => fs.existsSync(f.stateFile) ? fs.readFileSync(f.stateFile) : null;
  const saved = bytes();
  await action();
  assert.deepEqual(snapshot(await f.admin()), before);
  assert.deepEqual(bytes(), saved);
}

function quota(view, used, remaining) {
  const [pool] = view.stats.pools;
  assert.equal(pool.validWinners, used);
  assert.equal(pool.remainingQuota, remaining);
  assert.equal(view.stats.prizes[0].remaining, remaining);
}

async function checkPersisted(f, view) {
  const saved = f.disk();
  assert.equal(saved.version, view.version);
  assert.equal(saved.selectedPrizeId, view.selectedPrizeId);
  // Admin lists newest first, recovery CSV follows storage order.
  const byId = records => [...records].sort((a, b) => a.recordId.localeCompare(b.recordId));
  assert.deepEqual(byId(saved.records), byId(view.records));
  await f.verifyAudit(saved.records);
}

test("void refunds one slot and redraw replaces only that sub-item across restart", async t => {
  const f = await fixture(t);
  const first = await f.request("/draw", draw(await f.admin()));
  const pending = await f.admin();
  assert.equal(pending.records.length, 2);
  quota(pending, 2, 0);
  const target = pending.records.find(r => r.name === "=SUM(1,2)");
  assert.ok(target);
  const other = pending.records.find(r => r.recordId !== target.recordId);
  assert.deepEqual([target.subItem, other.subItem].sort(), ["獎品甲", "獎品乙"].sort());
  const command = { recordId: target.recordId, selectForRedraw: true };
  await unchanged(f, () => f.request("/admin/void", { ...command, ...edit(pending) }, 409, "ROUND_ACTIVE"));
  await f.complete(first.round);
  const done = await f.admin();
  const body = { ...command, ...edit(done) };
  await unchanged(f, async () => {
    for (const patch of [{ expectedVersion: undefined }, { expectedVersion: done.version - 1 },
      { expectedServerEpoch: done.serverEpoch + 1 }, { expectedNextRoundId: "wrong" }]) {
      await f.request("/admin/void", { ...body, ...patch }, 409, "STALE_REQUEST");
    }
    for (const recordId of ["", "unknown"]) {
      await f.request("/admin/void", { ...body, recordId }, 400);
    }
  });
  const { voidedRecord } = await f.request("/admin/void", body);
  assert.ok(Number.isFinite(Date.parse(voidedRecord.voidedAt)));
  assert.deepEqual(voidedRecord, { ...target, status: "VOIDED", voidedAt: voidedRecord.voidedAt });
  const reopened = await f.admin();
  assert.equal(reopened.version, done.version + 1);
  assert.equal(reopened.selectedPrizeId, target.prizeId);
  assert.equal(reopened.stats.prizes[0].isRedraw, true);
  quota(reopened, 1, 1);
  assert.equal(reopened.records.length, 2);
  assert.deepEqual(reopened.records.find(r => r.recordId === target.recordId), voidedRecord);
  await checkPersisted(f, reopened);
  await unchanged(f, async () => {
    await f.request("/admin/void", { ...command, ...edit(reopened) }, 400);
    await f.request("/admin/rounds/" + first.roundId + "/redisplay",
      { expectedVersion: reopened.version, attempt: 1 }, 409, "VOIDED_RESULT");
  });

  const redraw = await f.request("/draw", draw(reopened, "replacement"));
  assert.equal(redraw.prize.isRedraw, true);
  assert.equal(redraw.winners.length, 1);
  assert.equal(redraw.winners[0].subItem, target.subItem);
  await f.complete(redraw.round);
  const final = await f.admin();
  quota(final, 2, 0);
  assert.equal(final.records.length, 3);
  const replacement = final.records.find(r => r.recordId === redraw.winners[0].recordId);
  assert.equal(replacement.status, "VALID");
  assert.equal(replacement.subItem, target.subItem);
  for (const prior of [target, other]) {
    assert.notEqual(replacement.participantId, prior.participantId);
    assert.notEqual(replacement.ticketNo, prior.ticketNo);
  }
  assert.equal(other.status, "VALID");
  for (const prior of [voidedRecord, other]) {
    assert.deepEqual(final.records.find(r => r.recordId === prior.recordId), prior);
  }
  await checkPersisted(f, final);
  assert.equal((await f.request("/state")).allCompleted, true);
  await f.start();
  assert.deepEqual(snapshot(await f.admin()), snapshot(final));
  assert.equal((await f.request("/state")).allCompleted, true);
});

test("stage detection accepts explicit identifiers, normalized roles and client flags", () => {
  for (const stageId of ["", "main"]) {
    assert.equal(isStageDrawRequest({ body: { stageId } }), true);
    assert.equal(isStageDrawRequest({ headers: { "x-stage-id": stageId } }), true);
  }
  for (const role of ["stage", " StAgE ", ["admin", " STAGE "]]) {
    assert.equal(isStageDrawRequest({ headers: { "x-client-role": role } }), true);
  }
  for (const flag of ["1", "true", "yes", "", "0", "false"]) {
    assert.equal(isStageDrawRequest({ headers: { "x-stage-client": flag } }), ["1", "true", "yes"].includes(flag));
  }
  assert.equal(isStageDrawRequest({}), false);
  assert.equal(isStageDrawRequest({ headers: { "x-client-role": "admin" } }), false);
});

test("stage impersonation and malformed draw fields never commit", async t => {
  const f = await fixture(t, { nan: true });
  await f.primary("main");
  const body = draw(await f.admin());
  await unchanged(f, async () => {
    await f.request("/draw", { ...body, stageId: "secondary" }, 409, "STAGE_NOT_PRIMARY");
    for (const headers of [{ "X-Stage-Id": "secondary" }, { "X-Client-Role": "stage" }, { "X-Stage-Client": "1" }]) {
      await f.request("/draw", body, 409, "STAGE_NOT_PRIMARY", headers);
    }
    const invalid = {
      requestId: [undefined, "", " ", "bad id", "../x", "a".repeat(129), 123],
      prizeId: ["", 123],
      roundId: ["", "bad round", "r".repeat(129)],
      expectedVersion: ["1", 1.5, null],
      expectedShowSeq: ["1", 1.5, NaN]
    };
    for (const [key, values] of Object.entries(invalid)) {
      for (const value of values) {
        await f.request("/draw", { ...body, [key]: value }, 400, "INVALID_REQUEST");
      }
    }
  });
});

test("only exact retries replay and reset retires the request ID", async t => {
  const f = await fixture(t);
  const original = draw(await f.admin());
  const first = await f.request("/draw", original);
  assert.equal(first.replayed, false);
  assert.equal(first.round.status, "pending");
  const pending = await f.admin();
  const next = draw(pending, "next");
  await unchanged(f, async () => {
    const replay = await f.request("/draw", original);
    assert.equal(replay.replayed, true);
    for (const key of ["roundId", "version", "winners"]) assert.deepEqual(replay[key], first[key]);
    assert.equal(f.disk().records.length, 2);
    assert.equal(f.disk().rounds.length, 1);
    for (const patch of [{ prizeId: "B" }, { roundId: next.roundId },
      { expectedVersion: next.expectedVersion }, { expectedShowSeq: original.expectedShowSeq + 1 }]) {
      await f.request("/draw", { ...original, ...patch }, 409, "REQUEST_CONFLICT");
    }
    await f.request("/draw", next, 409, "ROUND_ACTIVE");
    for (const patch of [{ expectedVersion: original.expectedVersion }, { roundId: first.roundId },
      { expectedShowSeq: pending.showSeq - 1 }]) {
      await f.request("/draw", { ...next, ...patch }, 409, "STALE_REQUEST");
    }
  });
  await f.complete(first.round);
  const done = await f.admin();
  await unchanged(f, async () => {
    for (const prizeId of ["A", "unknown"]) {
      await f.request("/draw", { ...draw(done, "unused"), prizeId }, 400, "PRIZE_UNAVAILABLE");
    }
  });
  await f.request("/admin/reset", edit(done));
  const retired = draw(await f.admin(), original.requestId);
  await unchanged(f, () => f.request("/draw", retired, 409, "REQUEST_RETIRED"));
});

test("unwatched roster drift blocks the draw", async t => {
  const f = await fixture(t);
  const body = draw(await f.admin());
  const file = path.join(f.dataDir, "participants.csv");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Bob", "Changed"));
  await unchanged(f, () => f.request("/draw", body, 409, "DATA_CHANGED"));
});

test("external state changes lock storage before the next draw", async t => {
  const f = await fixture(t);
  const first = await f.request("/draw", draw(await f.admin()));
  await f.complete(first.round);
  await f.request("/admin/reset", edit(await f.admin()));
  const next = draw(await f.admin(), "fresh");
  const tampered = JSON.stringify({ ...f.disk(), version: 999 });
  fs.writeFileSync(f.stateFile, tampered);
  await f.request("/draw", next, 503, "STORAGE_LOCKED");
  assert.equal(fs.readFileSync(f.stateFile, "utf8"), tampered);
  assert.deepEqual((await f.admin()).records, []);
});

test("ACK order, presenter ownership and forced redisplay across primary handoff", async t => {
  const f = await fixture(t);
  await f.request("/rounds/does-not-exist", undefined, 404);
  await f.primary("main");
  const first = await f.request("/draw", draw(await f.admin()));
  const pathForAck = "/rounds/" + first.roundId + "/ack";
  const start = { stageId: "main", attempt: 1, status: "started" };
  await unchanged(f, async () => {
    for (const stageId of [undefined, "secondary"]) {
      await f.request(pathForAck, { ...start, stageId }, 403, "NOT_PRIMARY");
    }
    await f.request("/rounds/wrong/ack", start, 409, "STALE_ACK");
    await f.request(pathForAck, { ...start, attempt: 2 }, 409, "STALE_ACK");
    for (const status of ["done", "", null]) {
      await f.request(pathForAck, { ...start, status }, 400, "INVALID_ACK");
    }
    await f.request(pathForAck, { ...start, status: "revealed" }, 409, "OUT_OF_ORDER");
  });
  const started = await f.request(pathForAck, start);
  assert.ok(started.round.startedAt);
  await unchanged(f, async () => {
    const repeat = await f.request(pathForAck, start);
    assert.equal(repeat.replayed, true);
    assert.equal(repeat.round.startedAt, started.round.startedAt);
    await f.request(pathForAck, { ...start, status: "completed" }, 409, "OUT_OF_ORDER");
  });
  await f.request("/stage/presence", { stageId: "main", release: true });
  await f.primary("second");
  const route = "/admin/rounds/" + first.roundId + "/redisplay";
  const body = { attempt: 1, expectedVersion: (await f.admin()).version };
  await unchanged(f, async () => {
    await f.request(pathForAck, { stageId: "second", status: "revealed", attempt: 1 }, 409, "PRESENTER_CHANGED");
    await f.request(route, body, 409, "STALE_REDISPLAY");
  });
  const { round } = await f.request(route, { ...body, force: true });
  assert.equal(round.attempt, 2);
  assert.equal(round.status, "pending");
  for (const key of ["startedAt", "revealedAt", "completedAt"]) assert.equal(round[key], null);
  await f.complete(round, "second");
});
