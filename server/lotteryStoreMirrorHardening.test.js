"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { LotteryStore, detectMirrorDivergence, MAX_MIRROR_STATE_BYTES } = require("./lotteryStore");
const { checkMirrorAncestorsAsync, checkMirrorPath, assertSafeMirrorDestination } = require("./scripts/eventPaths.cjs");
const help = require("./help");
const lottery = require("./lotteryState");
const { drawForPrize } = require("../product/src/lottery/lotteryEngine.cjs");
const { loadDataFiles } = require("./csvData");
const invalid = { code: "INVALID_MIRROR_PATH" };
const failure = code => Object.assign(new Error(code), { code });

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mirror-")));
  const cache = path.join(root, "cache");
  const mirrorDir = path.join(root, "usb");
  const dataDir = path.join(root, "data");
  for (const dir of [cache, mirrorDir, dataDir]) fs.mkdirSync(dir);
  const stores = [];
  t.after(async () => {
    t.mock.reset();
    try {
      for (const store of stores) {
        await store.closeMirror();
        await store._mirrorInFlight;
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  fs.writeFileSync(path.join(dataDir, "participants.csv"), [
    "ticket_no,participant_id,name,department,group,role,eligible",
    ...Array.from({ length: 18 }, (_, i) => ["T" + i, "ID" + i, "Name" + i, "", "DEMO", "FT", "Y"].join(","))
  ].join("\n"));
  fs.writeFileSync(path.join(dataDir, "prizes.csv"),
    "prize_id,label,item_name,sub_items,tier,count,draw_count\nP1,First,Trip,,Grand,1,1\nP2,Second,Book,,Small,10,10");
  fs.writeFileSync(path.join(dataDir, "pool_quotas.csv"),
    "pool,group,role,winner_quota,allowed_tiers\nTEAM,DEMO,FT,11,Grand|Small");
  const data = loadDataFiles(dataDir);
  function open(options) {
    const store = new LotteryStore(cache, data, { mirrorDir, dataDir, ...options });
    stores.push(store);
    return store;
  }
  return { root, cache, data, open, mirrorDir, dest: path.join(mirrorDir, help.STATE_FILENAME) };
}

function trackSyncProbes(t, ...dirs) {
  const calls = [];
  const handles = [];
  for (const [obj, name] of [[fs, "lstatSync"], [fs, "readFileSync"], [fs.realpathSync, "native"]]) {
    const original = obj[name];
    handles.push(t.mock.method(obj, name, (file, ...args) => {
      if (dirs.some(dir => String(file).startsWith(dir))) calls.push([name, file]);
      return original(file, ...args);
    }));
  }
  function restore() {
    for (const handle of handles) handle.mock.restore();
  }
  return { calls, restore };
}

test("startup and writes perform no synchronous USB probes", async t => {
  const f = fixture(t);
  fs.writeFileSync(f.dest, "damaged");
  const { calls, restore } = trackSyncProbes(t, f.mirrorDir);
  try {
    const store = f.open();
    assert.equal((await store.flushMirror()).status.status, "idle");
    store.commit({}, f.data);
    assert.ok((await store.flushMirror()).flushed);
    assert.equal(lottery.digest(await fs.promises.readFile(f.dest)), store.hash);
    assert.deepEqual(calls, []);
  } finally {
    restore();
  }
});

test("direct store pins a short path to its native directory and rejects subsequent redirection", async t => {
  const f = fixture(t);
  const alias = path.join(f.root, "USB~1");
  const other = path.join(f.root, "other");
  fs.mkdirSync(alias);
  fs.mkdirSync(other);
  let redirected = false;
  const { calls, restore } = trackSyncProbes(t, alias, f.mirrorDir);
  try {
    const store = f.open({
      mirrorDir: alias,
      mirrorFs: {
        ...fs.promises,
        async realpathNative(dir) {
          if (dir === alias) return f.mirrorDir;
          if (dir === f.mirrorDir && redirected) return other;
          return fs.promises.realpath(dir);
        }
      }
    });
    assert.equal(store.expectedMirrorDir, null);
    assert.ok((await store.flushMirror()).flushed);
    assert.equal(store.expectedMirrorDir, f.mirrorDir);
    assert.equal(store.getMirrorStatus().dir, f.mirrorDir);
    store.commit({}, f.data);
    assert.ok((await store.flushMirror()).flushed);
    assert.deepEqual(calls, []);
    const saved = await fs.promises.readFile(f.dest);
    assert.equal(lottery.digest(saved), store.hash);

    redirected = true;
    store.commit({}, f.data);
    const result = await store.flushMirror();
    assert.equal(result.flushed, false);
    assert.match(result.status.error, /directory identity changed/);
    assert.equal(store.expectedMirrorDir, f.mirrorDir);
    assert.equal(result.status.dir, f.mirrorDir);
    assert.deepEqual(await fs.promises.readFile(f.dest), saved);
    assert.deepEqual(await fs.promises.readdir(other), []);
  } finally {
    restore();
  }
});

test("initial write resolves missing descendants of an aliased parent", async t => {
  const f = fixture(t);
  new LotteryStore(f.cache, f.data).commit({}, f.data);
  const alias = path.join(f.root, "USB~1");
  fs.mkdirSync(alias);
  const store = f.open({
    mirrorDir: path.join(alias, "new", "mirror"),
    mirrorFs: {
      ...fs.promises,
      realpathNative: async dir => dir === alias ? f.mirrorDir : fs.promises.realpath(dir)
    }
  });
  const expected = path.join(f.mirrorDir, "new", "mirror");
  assert.ok((await store.flushMirror()).flushed);
  assert.equal(store.expectedMirrorDir, expected);
  assert.equal(lottery.digest(await fs.promises.readFile(path.join(expected, help.STATE_FILENAME))), store.hash);
  assert.deepEqual(await fs.promises.readdir(alias), []);
});

test("a rejected canonical ancestor leaves the expected directory unset", async t => {
  const f = fixture(t);
  const unsafe = path.join(f.root, "unsafe");
  fs.mkdirSync(unsafe);
  fs.writeFileSync(path.join(unsafe, "manifest.sha256"), "");
  const store = f.open({ mirrorFs: { realpathNative: async () => unsafe } });
  const result = await store.flushMirror();
  assert.match(result.status.error, /backup archive/);
  assert.equal(store.expectedMirrorDir, null);
  assert.equal(result.status.dir, f.mirrorDir);
});

test("a stalled startup lstat leaves timers and shutdown responsive", async t => {
  const f = fixture(t);
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const store = f.open({ mirrorFs: {
    async lstat(...args) {
      entered.resolve();
      await gate.promise;
      return fs.promises.lstat(...args);
    }
  } });
  try {
    await entered.promise;
    await delay(1);
    assert.equal((await store.closeMirror(15)).timedOut, true);
  } finally {
    gate.resolve();
  }
});

test("asynchronous ancestor checks stop at links, files and all event markers", async t => {
  const f = fixture(t);
  const link = path.join(f.root, "link");
  fs.symlinkSync(f.mirrorDir, link, "junction");
  await assert.rejects(checkMirrorAncestorsAsync(path.join(link, "child")), invalid);
  fs.writeFileSync(f.dest, "");
  await assert.rejects(checkMirrorAncestorsAsync(f.dest), invalid);
  for (const markers of [["synthetic.only"], [".synthetic-testing"], ["manifest.sha256"],
    ["manifest.json", "data", "cache"], ["restore-complete.json"]]) {
    const parent = fs.mkdtempSync(path.join(f.root, "event-"));
    for (const marker of markers) fs.writeFileSync(path.join(parent, marker), "");
    await assert.rejects(checkMirrorAncestorsAsync(path.join(parent, "missing")), invalid);
  }
  for (const code of ["EIO", "EACCES"]) {
    await assert.rejects(checkMirrorAncestorsAsync(f.root, { async lstat() { throw failure(code); } }), { code });
  }
});

const voided = { status: "VOIDED", voidedAt: "2026-01-01T00:00:00Z" };
for (const [name, usb, local, newer, reason] of [
  ...["participantId", "prizeId", "ticketNo", "slotIndex"].map(key =>
    [key, { [key]: key === "slotIndex" ? 99 : "changed" }, {}, false, /fields diverged/]),
  ["revived winner", voided, {}, true, /reverted to VALID/],
  ["changed void time", { ...voided, voidedAt: "2026-02-01T00:00:00Z" }, voided, true, /timestamp diverged/],
  ["same-version void", {}, voided, false, /status diverged/],
  ["forward void", {}, voided, true, null]
]) {
  test("winner protection in comparison and atomic write - " + name, async t => {
    const f = fixture(t);
    const { records } = drawForPrize({ ...f.data, prizeId: "P2", random: () => 0 });
    assert.equal(records.length, 10);
    const previous = structuredClone(records);
    Object.assign(previous.at(-1), usb);
    Object.assign(records.at(-1), local);
    const state = new LotteryStore(f.cache, f.data).commit({ records, legacyRecords: records.length }, f.data);
    const existing = { ...state, records: previous, version: state.version - Number(newer) };
    const bytes = lottery.encode(existing);
    fs.writeFileSync(f.dest, bytes);
    const result = await f.open().flushMirror();
    if (reason) {
      assert.match(detectMirrorDivergence(existing, state), reason);
      assert.match(result.status.error, reason);
      assert.equal(fs.readFileSync(f.dest, "utf8"), bytes);
    } else {
      assert.equal(detectMirrorDivergence(existing, state), null);
      assert.ok(result.flushed);
      assert.equal(fs.readFileSync(f.dest, "utf8"), lottery.encode(state));
    }
  });
}

test("unsafe path forms fail before filesystem access", t => {
  const calls = t.mock.method(fs, "lstatSync", () => assert.fail("unexpected probe"));
  try {
    for (const mirror of ["\\\\server\\share", "//server/share", "\\\\?\\C:\\usb", "\\\\.\\device",
      "file://volume", "smb://server/share", "  \\\\server\\share", " \t//server", "bad\0path", "", null]) {
      assert.throws(() => checkMirrorPath({ mirror }), invalid);
    }
    assert.equal(calls.mock.callCount(), 0);
  } finally {
    calls.mock.restore();
  }
});

test("canonical network and extended volumes fail preflight and runtime checks", async t => {
  const { mirrorDir } = fixture(t);
  const native = fs.realpathSync.native;
  for (const remote of ["\\\\server\\share\\usb", "\\\\?\\C:\\usb"]) {
    const mock = t.mock.method(fs.realpathSync, "native", p => p === mirrorDir ? remote : native(p));
    try {
      assert.throws(() => checkMirrorPath({ mirror: mirrorDir }), invalid);
    } finally {
      mock.mock.restore();
    }
    const realpathNative = async () => remote;
    await assert.rejects(assertSafeMirrorDestination(mirrorDir, [], remote, null, { realpathNative }), invalid);
    const child = path.join(mirrorDir, "missing");
    await assert.rejects(assertSafeMirrorDestination(child, [], path.join(remote, "missing"), null, {
      async realpath(p) {
        if (p === child) throw failure("ENOENT");
        return remote;
      }
    }), invalid);
  }
});

test("existing directories and missing children use native realpath despite promise API differences", async t => {
  const { mirrorDir } = fixture(t);
  const native = t.mock.method(fs.realpath, "native");
  const fallback = t.mock.method(fs.promises, "realpath", async () => "X:\\unrelated");
  try {
    const expected = fs.realpathSync.native(mirrorDir);
    assert.ok(await assertSafeMirrorDestination(mirrorDir, [], expected, null));
    const child = path.join(mirrorDir, "missing");
    assert.equal(await assertSafeMirrorDestination(child, [], path.join(expected, "missing"), null, { ...fs.promises }), null);
    assert.equal(native.mock.callCount(), 3);
    assert.equal(fallback.mock.callCount(), 0);
  } finally {
    fallback.mock.restore();
    native.mock.restore();
  }
});

test("oversized files fail startup and writes before readFile, with a bounded default", async t => {
  const f = fixture(t);
  assert.equal(MAX_MIRROR_STATE_BYTES, 16 * 1024 * 1024);
  fs.writeFileSync(f.dest, Buffer.alloc(33));
  const readFile = t.mock.fn(async () => assert.fail("read oversized file"));
  const notify = t.mock.fn();
  const store = f.open({ maxMirrorStateBytes: 32, mirrorFs: { readFile }, onMirrorStatus: notify });
  const { status } = await store.flushMirror();
  assert.equal(status.status, "error");
  assert.match(status.lastError, /exceeds 32 byte limit/);
  assert.equal(notify.mock.callCount(), 1);
  assert.equal(store._mirrorRetryTimer, null);
  await assert.rejects(store._inspectMirrorStartup(store.state), { code: "MIRROR_TOO_LARGE" });
  store.commit({}, f.data);
  assert.match((await store.flushMirror()).status.error, /exceeds 32/);
  await assert.rejects(store._writeMirrorAtomic(store._pendingMirror), { code: "MIRROR_TOO_LARGE" });
  assert.equal(readFile.mock.callCount(), 0);
  assert.equal(fs.statSync(f.dest).size, 33);
});

test("growth after stat is limited to one extra byte and the read handle closes", async t => {
  const f = fixture(t);
  fs.writeFileSync(f.dest, "abc");
  const close = t.mock.fn();
  let requested;
  const openMock = t.mock.method(fs.promises, "open", async () => ({
    stat: () => fs.promises.stat(f.dest),
    read(buffer) {
      requested = buffer.length;
      return { bytesRead: requested };
    },
    close
  }));
  try {
    assert.match((await f.open({ maxMirrorStateBytes: 8 }).flushMirror()).status.error, /exceeds 8/);
    assert.equal(requested, 9);
    assert.equal(close.mock.callCount(), 1);
  } finally {
    openMock.mock.restore();
  }
});

test("injected readFile cannot return an oversized buffer", async t => {
  const f = fixture(t);
  fs.writeFileSync(f.dest, "abc");
  const store = f.open({ maxMirrorStateBytes: 3, mirrorFs: { readFile: async () => Buffer.alloc(4) } });
  assert.match((await store.flushMirror()).status.error, /exceeds 3/);
});

test("startup reports a linked mirror file even with no local primary", async t => {
  const f = fixture(t);
  fs.symlinkSync(f.cache, f.dest, "junction");
  const store = f.open();
  const { status } = await store.flushMirror();
  assert.equal(status.status, "error");
  assert.match(status.error, /regular file/);
  assert.equal(store._mirrorRetryTimer, null);
});

test("divergence waits for operator reconciliation and explicit flush retries retained bytes", async t => {
  const f = fixture(t);
  const store = f.open({ mirrorRetryMs: 10 });
  await store.flushMirror();
  fs.writeFileSync(f.dest, lottery.encode({ ...store.state, version: 10 }));
  store.commit({}, f.data);
  assert.match((await store.flushMirror()).status.error, /newer version/);
  assert.equal(store._mirrorRetryTimer, null);
  await delay(60);
  assert.equal(store.getMirrorStatus().consecutiveFailures, 1);
  fs.unlinkSync(f.dest);
  assert.ok((await store.flushMirror()).flushed);
  assert.equal(lottery.digest(fs.readFileSync(f.dest)), store.hash);
});

for (const redirect of [false, true]) {
  test("temporary cleanup validates each retry, marker inserted = " + redirect, async t => {
    const f = fixture(t);
    const attempts = [];
    const store = f.open({ mirrorFs: {
      ...fs.promises,
      async rename() { throw failure("EIO"); },
      async unlink(file) {
        attempts.push(file);
        if (redirect) fs.writeFileSync(path.join(f.mirrorDir, "synthetic.only"), "");
        if (attempts.length === 1) throw failure("EBUSY");
        if (attempts.length === 2) throw failure("EPERM");
        return fs.promises.unlink(file);
      }
    } });
    store.commit({}, f.data);
    assert.match((await store.flushMirror()).status.error, /EIO/);
    assert.equal(attempts.length, redirect ? 1 : 3);
    assert.match(path.basename(attempts[0]), /^\.state\.json\.\d+\.1\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/);
    assert.equal(fs.existsSync(attempts[0]), redirect);
  });
}

for (const name of [help.BACKUP_FILENAME, help.AUDIT_CSV_FILENAME, help.STATE_FILENAME]) {
  test("disk verification rejects dangling link at " + name, t => {
    const f = fixture(t);
    const store = new LotteryStore(f.cache, f.data);
    const target = path.join(f.root, "removed");
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(f.cache, name), "junction");
    fs.rmdirSync(target);
    assert.throws(() => store.verifyDisk(), { code: "STALE_FILE" });
    assert.ok(store.error);
    assert.equal(store.repairAudit(), false);
  });
}

test("audit commit propagates a primary replacement after the atomic save", t => {
  const f = fixture(t);
  const store = new LotteryStore(f.cache, f.data);
  const save = help.saveStateAtomic;
  const saveMock = t.mock.method(help, "saveStateAtomic", (...args) => {
    const saved = save(...args);
    fs.writeFileSync(path.join(f.cache, help.STATE_FILENAME), "changed");
    return saved;
  });
  try {
    assert.throws(() => store.commit({}, f.data, { audit: true }), { code: "STALE_FILE" });
    assert.ok(store.error);
    assert.ok(store.auditPending);
    assert.equal(store.repairAudit(), false);
    assert.equal(fs.existsSync(path.join(f.cache, help.AUDIT_CSV_FILENAME)), false);
  } finally {
    saveMock.mock.restore();
  }
});

test("a busy CSV leaves the local commit intact and repairable", t => {
  const f = fixture(t);
  const store = new LotteryStore(f.cache, f.data);
  const busy = t.mock.method(help, "writeAuditCsv", () => { throw failure("EBUSY"); });
  try {
    const state = store.commit({}, f.data, { audit: true });
    assert.ok(store.auditPending);
    assert.equal(store.error, null);
    assert.deepEqual(lottery.decode(fs.readFileSync(path.join(f.cache, help.STATE_FILENAME))), state);
  } finally {
    busy.mock.restore();
  }
  assert.ok(store.repairAudit());
  assert.equal(store.auditPending, false);
});
