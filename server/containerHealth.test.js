"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { check, parseLoopbackBaseUrl, parsePort, parseTimeoutMs } = require("./scripts/container-health");
const { prepareCiData, EXPECTED_ENTRIES } = require("./testing/prepareCiData.cjs");
const { loadDataFiles, loadAwardsFile } = require("./csvData");
const { validateDataset, computeQuotaStats, drawForPrize } = require("../product/src/lottery/lotteryEngine.cjs");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lottery-ci-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const stage = "/api/state?view=stage";
const routes = {
  "/": ["Text/HTML; charset=utf-8", '<script src="/lottery.js"></script>'],
  "/lottery.js": ["application/JavaScript", ""],
  "/admin.html": ["text/html", '<script src="/admin.js"></script>'],
  "/admin.js": ["text/javascript", ""],
  [stage]: ["Application/JSON", '{"healthOk":true}']
};

async function fixture(t, target, override = {}) {
  const data = tempDir(t);
  const cache = tempDir(t);
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.method + " " + req.url);
    const [type, body] = routes[req.url] || ["text/plain", "unexpected"];
    const change = req.url === target ? override : {};
    if (change.stall) return;
    if (change.status === 302) res.setHeader("Location", "/redirected");
    res.writeHead(change.status ?? 200, { "Content-Type": change.type ?? type });
    res.end(change.body ?? body);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { url: "http://127.0.0.1:" + server.address().port, data, cache, requests };
}

test("checks both pages, HEAD bundles and stage state from a root URL", async t => {
  const { url, data, cache, requests } = await fixture(t);
  await check(url + "/", data, cache);
  assert.deepEqual(requests, ["GET /", "HEAD /lottery.js", "GET /admin.html", "HEAD /admin.js", "GET " + stage]);
});

test("only loopback HTTP origins and decimal ports are accepted", () => {
  assert.equal(parseLoopbackBaseUrl("http://LOCALHOST/"), "http://localhost");
  assert.equal(parseLoopbackBaseUrl("http://[::1]:18888/"), "http://[::1]:18888");
  for (const url of ["http://example.com:18888", "http://192.168.1.10:18888", "http://0.0.0.0:18888",
    "https://127.0.0.1:18888", "file:///etc/passwd", "http://user:pass@127.0.0.1:18888",
    "http://127.0.0.1:18888/extra", "http://localhost/?view=stage", "http://localhost/#x"]) {
    assert.throws(() => parseLoopbackBaseUrl(url), /loopback/);
  }
  assert.equal(parsePort(), 18888);
  assert.equal(parsePort("1"), 1);
  assert.equal(parsePort("65535"), 65535);
  for (const value of ["", "0", "65536", "000001", "abc", " 80", "18888@evil.com"]) {
    assert.throws(() => parsePort(value), /PORT/);
  }
});

test("CLI rejects malformed PORT before probing", () => {
  assert.throws(() => execFileSync(process.execPath, [require.resolve("./scripts/container-health")], {
    env: { ...process.env, PORT: "invalid" }, timeout: 2000, stdio: "pipe"
  }), error => error.status === 1 && /Invalid PORT/.test(error.stderr));
});

test("timeout bounds and stalled endpoint", async t => {
  assert.equal(parseTimeoutMs(), 4000);
  for (const ms of [50, 4500]) assert.equal(parseTimeoutMs(ms), ms);
  for (const ms of [0, -1, 49, NaN, Infinity, 4501, 5000, 60000, "4000"]) {
    assert.throws(() => parseTimeoutMs(ms), /timeout/);
  }
  const { url, data, cache } = await fixture(t, "/", { stall: true });
  const start = performance.now();
  await assert.rejects(check(url, data, cache, { timeoutMs: 120 }), /timeout|abort/i);
  assert.ok(performance.now() - start < 1000);
});

test("missing directories and regular files fail before HTTP", async t => {
  const { url, data, cache, requests } = await fixture(t);
  const file = path.join(data, "file");
  fs.writeFileSync(file, "");
  for (const invalid of [undefined, "", path.join(data, "missing"), file]) {
    await assert.rejects(check(url, invalid, cache), /directory|ENOENT/);
    await assert.rejects(check(url, data, invalid), /directory|ENOENT/);
  }
  assert.deepEqual(requests, []);
});

function rejectsResponse(route, change, pattern) {
  test("rejects " + route + " " + JSON.stringify(change), async t => {
    const { url, data, cache, requests } = await fixture(t, route, change);
    await assert.rejects(check(url, data, cache), error =>
      !!requests.at(-1)?.endsWith(" " + route) && pattern.test(error.message));
  });
}

for (const route of Object.keys(routes)) {
  for (const status of [204, 206]) rejectsResponse(route, { status }, /Expected HTTP 200/);
  rejectsResponse(route, { type: "text/plain" }, /Expected HTTP 200/);
  rejectsResponse(route, { status: 302 }, /fetch failed|redirect/i);
}
for (const route of ["/", "/admin.html"]) rejectsResponse(route, { body: "<html/>" }, /Missing client bundle/);
rejectsResponse(stage, { body: "{" }, /Invalid stage state JSON/);
for (const payload of [null, [], true, {}, { healthOk: false }, { healthOk: "true" }, { healthOk: 1 }]) {
  rejectsResponse(stage, { body: JSON.stringify(payload) }, /Lottery data not ready/);
}

function seed(t, omit) {
  const dir = tempDir(t);
  for (const name of EXPECTED_ENTRIES) {
    if (name !== omit) fs.copyFileSync(path.join(__dirname, "data", name), path.join(dir, name));
  }
  return dir;
}

test("independent runs match the original UTF-8 BOM and CRLF fixtures byte for byte", t => {
  const hashes = {
    "participants.csv": "03893813c064c438cd376acaf7dd3dd08e12d4c72f95f3100cbc3cbb65ecc328",
    "awards.csv": "4cbfcec92e3833bb7b7622c73bcf1c323b10469da03c137b4a27c213eff20aa6"
  };
  for (const dataDir of [seed(t), seed(t)]) {
    assert.deepEqual(prepareCiData(dataDir), {
      dataDir, participantCount: 700, awardCount: 3, files: Object.keys(hashes)
    });
    for (const [name, hash] of Object.entries(hashes)) {
      const bytes = fs.readFileSync(path.join(dataDir, name));
      assert.equal(createHash("sha256").update(bytes).digest("hex"), hash);
      assert.match(bytes.toString(), /^\uFEFF(?:[^\r\n]+\r\n)+$/);
    }
    assert.throws(() => prepareCiData(dataDir), /new checkout/);
  }
});

test("extra entries, missing seeds and non-files refuse without writes", t => {
  function snapshot(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).map(entry =>
      [entry.name, entry.isFile() ? fs.readFileSync(path.join(dir, entry.name)) : null]);
  }
  function refused(dir, pattern) {
    const before = snapshot(dir);
    assert.throws(() => prepareCiData(dir), pattern);
    assert.deepEqual(snapshot(dir), before);
  }
  for (const name of ["participants.csv", "awards.csv", "users.csv", "videos"]) {
    const dir = seed(t);
    const extra = path.join(dir, name);
    if (name === "videos") fs.mkdirSync(extra);
    else fs.writeFileSync(extra, "preserve");
    refused(dir, /new checkout/);
  }
  for (const name of EXPECTED_ENTRIES) {
    const dir = seed(t, name);
    refused(dir, /new checkout/);
    fs.mkdirSync(path.join(dir, name));
    refused(dir, /regular file/);
  }
  const dir = seed(t);
  assert.throws(() => prepareCiData(path.join(dir, "prizes.csv")), /real directory/);
  const link = path.join(tempDir(t), "linked");
  fs.symlinkSync(dir, link, "junction");
  refused(link, /real directory/);
});

test("synthetic participants and awards expose only neutral display text (ADR-0001)", t => {
  const dir = seed(t);
  prepareCiData(dir);
  const data = loadDataFiles(dir);
  const awards = loadAwardsFile(dir);
  assert.deepEqual(data.allErrors, []);
  assert.deepEqual(awards.errors, []);
  const forbidden = /@|\d{7,}|頭獎|特等獎|[一二三]等獎|大獎|小獎|\b(?:Small|Medium|Large|Grand|tier|pool|FT|PT|Guest)\b/i;
  assert.equal(data.participants.length, 700);
  for (const [i, p] of data.participants.entries()) {
    const id = String(i + 1).padStart(4, "0");
    assert.equal(p.ticketNo, "TKT-" + id);
    assert.equal(p.participantId, "TEST-" + id);
    assert.equal(p.name, "示例" + id);
    assert.equal(p.department, "測試部");
    assert.equal(p.eligible, true);
    assert.doesNotMatch([p.name, p.department].join(" "), forbidden);
  }
  assert.equal(awards.rows.length, 3);
  for (const [i, row] of awards.rows.entries()) {
    assert.equal(row.sectionId, "A" + (i + 1));
    assert.equal(row.sectionTitle, "測試環節" + "一二三"[i]);
    assert.equal(row.name, "示例000" + (i + 1));
    assert.equal(row.department, "測試部");
    assert.doesNotMatch([row.sectionTitle, row.name, row.department].join(" "), forbidden);
  }
  for (const prize of data.prizes) {
    assert.match(prize.label, /^第 \d+ 輪$/);
    assert.doesNotMatch([prize.label, prize.itemName, prize.subItemsRaw].join(" "), forbidden);
  }
});

test("32 seeded rounds preserve pool caps and FT reserve through all 250 slots (ADR-0002)", t => {
  const dir = seed(t);
  prepareCiData(dir);
  const data = loadDataFiles(dir);
  const validation = validateDataset(data);
  assert.equal(validation.ok, true, validation.errors.join("\n"));
  const { summary } = validation;
  assert.equal(summary.totalParticipants, 700);
  assert.equal(summary.eligibleParticipants, 700);
  assert.equal(summary.totalWinnerQuota, 250);
  assert.equal(summary.totalPrizeSlots, 250);
  assert.equal(summary.totalFtQuota, 163);
  assert.equal(summary.totalLargeGrandSlots, 15);
  assert.ok(summary.totalFtQuota >= summary.totalLargeGrandSlots);
  assert.equal(data.prizes.length, 32);

  let state = 42;
  function random() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  }
  let records = [];
  for (const prize of data.prizes.toReversed()) {
    const result = drawForPrize({
      ...data, records, prizeId: prize.prizeId, random,
      nowIso: () => "2026-01-01T00:00:00.000Z", idFactory: ({ sequence }) => "test-" + sequence
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.drawnRecords.length, prize.count);
    records = result.records;
    const { pools, ft } = computeQuotaStats({ ...data, records });
    assert.ok(ft.effectiveRemainingTotal >= ft.remainingLargeGrandSlots);
    for (const pool of pools) assert.ok(pool.validWinners <= pool.winnerQuota, pool.pool);
    for (const winner of result.drawnRecords) {
      const pool = pools.find(p => p.pool === winner.pool);
      assert.ok(pool.allowedTiers.includes(prize.tier));
      if (["Large", "Grand"].includes(prize.tier)) assert.equal(pool.isFt, true);
    }
  }
  assert.equal(records.length, 250);
  assert.equal(new Set(records.map(r => r.participantId)).size, 250);
  assert.equal(new Set(records.map(r => r.ticketNo)).size, 250);
  for (const pool of computeQuotaStats({ ...data, records }).pools) {
    assert.equal(pool.validWinners, pool.winnerQuota);
  }
});
