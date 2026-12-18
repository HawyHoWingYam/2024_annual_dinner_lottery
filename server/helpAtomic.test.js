const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const help = require("./help");
const lottery = require("./lotteryState");

const error = code => Object.assign(new Error(code), { code });
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const locks = ["EPERM", "EBUSY", "EACCES"];
const initial = lottery.newState();
const old = lottery.encode(initial);
const next = { ...initial, version: 2 };
const legacy = '\uFEFF{"version":1,"selectedPrizeId":null,"records":[]}';
const tampered = old.replace('"version": 1', '"version": 2');

function cache(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "help-"));
  t.after(() => {
    t.mock.restoreAll();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, main: path.join(dir, "state.json"), bak: path.join(dir, "state.json.bak"),
    csv: path.join(dir, "lottery_results.csv"),
    clean: () => assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith(".tmp")), [])
  };
}

function blockRename(t, target, code) {
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to !== target) return rename(from, to);
    attempts++;
    throw error(code);
  });
  return () => attempts;
}

for (const [i, code] of locks.entries()) {
  test("rename recovers from " + code, t => {
    let calls = 0;
    t.mock.method(fs, "renameSync", () => {
      if (++calls <= i + 1) throw error(code);
    });
    const wait = t.mock.method(Atomics, "wait", () => "timed-out");
    help.renameWithWindowsRetry("source", "dest");
    assert.equal(calls, i + 2);
    const args = wait.mock.calls.map(call => call.arguments);
    assert.deepEqual(args.map(a => a[3]), process.platform === "win32" ? [5, 10, 15].slice(0, i + 1) : []);
    assert.ok(args.every(a => a[0] === args[0][0]));
  });
}

for (const code of [...locks, "ENOENT", "EXDEV", "ENOSPC", "EISDIR", "EINVAL"]) {
  test("rename attempt limit for " + code, t => {
    const calls = blockRename(t, "dest", code);
    assert.throws(() => help.renameWithWindowsRetry("source", "dest"), { code });
    assert.equal(calls(), locks.includes(code) ? 4 : 1);
  });
}

test("reject invalid paths before filesystem access and encode before open", t => {
  const { main } = cache(t);
  const mkdir = t.mock.method(fs, "mkdirSync");
  const open = t.mock.method(fs, "openSync");
  for (const value of [null, undefined, 4, {}, "", " \t"]) {
    assert.throws(() => help.writeFileAtomic(value, ""), TypeError);
  }
  assert.equal(mkdir.mock.callCount(), 0);
  assert.throws(() => help.writeFileAtomic(main, { toString() { throw error("encode"); } }), /encode/);
  assert.equal(open.mock.callCount(), 0);
});

test("UTF-8 and binary writes preserve bytes and prefix BOM only once", t => {
  const { dir } = cache(t);
  const file = path.join(dir, "nested", "file");
  for (const convert of [s => s, s => Buffer.from(s), s => new Uint8Array(Buffer.from(s))]) {
    for (const value of ["", "字", "\uFEFF字"]) {
      for (const bom of [true, false]) {
        assert.equal(help.writeFileAtomic(file, convert(value), { bom }), file);
        const expected = bom && !value.startsWith("\uFEFF") ? "\uFEFF" + value : value;
        assert.deepEqual(fs.readFileSync(file), Buffer.from(expected));
      }
    }
  }
  help.writeFileAtomic(file, new Uint8Array([255, 0, 128]));
  assert.deepEqual(fs.readFileSync(file), Buffer.from([255, 0, 128]));
});

test("partial writes finish before flush, close and rename", t => {
  const { main, clean } = cache(t);
  const bytes = Buffer.from("abcdef字");
  const events = [];
  const write = fs.writeSync;
  t.mock.method(fs, "writeSync", (fd, buffer, offset, length) => {
    assert.equal(buffer, bytes);
    events.push(offset);
    return write(fd, buffer, offset, Math.min(length, 3));
  });
  for (const method of ["fsyncSync", "closeSync", "renameSync"]) {
    const original = fs[method];
    t.mock.method(fs, method, (...args) => {
      events.push(method);
      return original(...args);
    });
  }
  help.writeFileAtomic(main, bytes);
  assert.deepEqual(events, [0, 3, 6, "fsyncSync", "closeSync", "renameSync"]);
  assert.deepEqual(fs.readFileSync(main), bytes);
  clean();
});

for (const persistent of [false, true]) {
  test("exclusive open preserves foreign temp, persistent collision = " + persistent, t => {
    const { main } = cache(t);
    const id = crypto.randomUUID();
    const foreign = main + "." + process.pid + "." + id + ".tmp";
    fs.writeFileSync(foreign, "foreign");
    const uuid = crypto.randomUUID;
    let calls = 0;
    t.mock.method(crypto, "randomUUID", () => ++calls === 1 || persistent ? id : uuid());
    const save = () => help.writeFileAtomic(main, "new");
    if (persistent) assert.throws(save, { code: "EEXIST" });
    else save();
    assert.equal(calls, persistent ? 4 : 2);
    assert.equal(fs.readFileSync(foreign, "utf8"), "foreign");
    assert.deepEqual(help.readOptional(main), persistent ? null : Buffer.from("new"));
  });
}

for (const [method, code] of [
  ["writeSync", "ENOSPC"], ["writeSync", "EIO"], ["fsyncSync", "EIO"],
  ["renameSync", "EEXIST"], ["renameSync", "EPERM"], ["renameSync", "EXDEV"]
]) {
  test(method + " " + code + " cleans owned temp despite transient unlink locks", t => {
    const { main, clean } = cache(t);
    fs.writeFileSync(main, old);
    const original = fs[method];
    let calls = 0;
    t.mock.method(fs, method, (...args) => {
      if (method === "writeSync") {
        if (!calls++) return original(args[0], args[1], 0, 2);
        if (code === "EIO") return 0;
      }
      throw error(code);
    });
    const unlink = fs.unlinkSync;
    let attempts = 0;
    t.mock.method(fs, "unlinkSync", file => {
      if (++attempts <= locks.length) throw error(locks[attempts - 1]);
      unlink(file);
    });
    assert.throws(() => help.writeFileAtomic(main, "replacement"), { code });
    assert.equal(attempts, 4);
    assert.equal(fs.readFileSync(main, "utf8"), old);
    clean();
  });
}

test("exhausted cleanup keeps original error", t => {
  const { main } = cache(t);
  blockRename(t, main, "EXDEV");
  const unlink = t.mock.method(fs, "unlinkSync", () => { throw error("EBUSY"); });
  assert.throws(() => help.writeFileAtomic(main, ""), { code: "EXDEV" });
  assert.equal(unlink.mock.callCount(), 4);
});

test("fresh and valid snapshots ignore empty and truncated temps without mutation", t => {
  const { dir, main } = cache(t);
  const fresh = help.readSnapshot(dir);
  assert.deepEqual(fresh, { state: { ...initial, nextRoundId: fresh.state.nextRoundId }, hash: null });
  assert.ok(fresh.state.nextRoundId);
  fs.writeFileSync(main + ".tmp", "");
  fs.writeFileSync(main + ".bak.tmp", "{");
  assert.equal(help.readSnapshot(dir).hash, null);
  fs.writeFileSync(main, old);
  assert.deepEqual(help.readSnapshot(dir), { state: initial, hash: sha(old) });
  assert.deepEqual(help.loadState(dir), initial);
  assert.equal(fs.readFileSync(main + ".tmp", "utf8"), "");
  assert.equal(fs.readFileSync(main + ".bak.tmp", "utf8"), "{");
});

const invalid = { ...initial, schemaVersion: 3 };
const badSchema = JSON.stringify({ ...invalid, checksum: sha(JSON.stringify(invalid)) });
for (const [label, raw] of Object.entries({ empty: "", truncated: "{", badSchema, tampered })) {
  test("reject " + label + " primary before changing either file", t => {
    const { dir, main, bak, clean } = cache(t);
    fs.writeFileSync(main, raw);
    fs.writeFileSync(bak, old);
    assert.throws(() => help.readSnapshot(dir));
    assert.throws(() => help.loadState(dir));
    assert.throws(() => help.saveStateAtomic(dir, next, sha(raw)));
    assert.equal(fs.readFileSync(main, "utf8"), raw);
    assert.equal(fs.readFileSync(bak, "utf8"), old);
    clean();
  });
}

for (const key of ["bak", "csv"]) {
  for (const kind of ["empty", "truncated", "valid", ...locks]) {
    test("missing primary with " + kind + " " + key + " fails closed", t => {
      const files = cache(t);
      const { dir, main, clean } = files;
      const file = files[key];
      const content = kind === "empty" ? "" : kind === "truncated" ? "{" : key === "bak" ? old : help.buildAuditCsv();
      if (locks.includes(kind)) {
        const stat = fs.lstatSync;
        t.mock.method(fs, "lstatSync", (name, ...args) => {
          if (name === file) throw error(kind);
          return stat(name, ...args);
        });
      } else fs.writeFileSync(file, content);
      for (const read of [help.readSnapshot, help.loadState]) {
        assert.throws(() => read(dir), /抽獎主檔遺失，請先核對備份/);
      }
      assert.throws(() => help.saveStateAtomic(dir, next, null), {
        code: "STALE_FILE", message: "抽獎主檔遺失，但仍存在備份或稽核檔，請先核對備份"
      });
      assert.equal(help.readOptional(main), null);
      assert.deepEqual(help.readOptional(file), locks.includes(kind) ? null : Buffer.from(content));
      clean();
    });
  }
}

test("stale hash prevents even mirror repair", t => {
  const { dir, main, bak, clean } = cache(t);
  fs.writeFileSync(main, old);
  fs.writeFileSync(bak, "stale");
  assert.throws(() => help.saveStateAtomic(dir, next, null), { code: "STALE_FILE" });
  assert.equal(fs.readFileSync(main, "utf8"), old);
  assert.equal(fs.readFileSync(bak, "utf8"), "stale");
  clean();
});

for (const [label, previous] of Object.entries({
  missing: null, empty: "", truncated: "{", tampered, stale: lottery.encode(next), legacy: old
})) {
  test("preserve primary before replacement with " + label + " case", t => {
    const { dir, main, bak, clean } = cache(t);
    const raw = label === "legacy" ? legacy : old;
    fs.writeFileSync(main, raw);
    if (previous !== null) fs.writeFileSync(bak, previous);
    blockRename(t, main, "EIO");
    assert.throws(() => help.saveStateAtomic(dir, next, sha(raw)), { code: "EIO" });
    assert.equal(fs.readFileSync(main, "utf8"), raw);
    assert.equal(fs.readFileSync(bak, "utf8"), raw);
    lottery.decode(fs.readFileSync(bak));
    clean();
  });
}

for (const raw of [legacy, old]) {
  test("locked backup during " + (raw === legacy ? "migration" : "v2 commit"), t => {
    const { dir, main, bak, clean } = cache(t);
    fs.writeFileSync(main, raw);
    fs.writeFileSync(bak, "{");
    const attempts = blockRename(t, bak, "EPERM");
    const save = () => help.saveStateAtomic(dir, next, sha(raw));
    if (raw === legacy) {
      assert.throws(save, { code: "EPERM" });
      assert.equal(attempts(), 4);
      assert.equal(fs.readFileSync(main, "utf8"), legacy);
    } else {
      assert.deepEqual(save(), { hash: sha(lottery.encode(next)), backupAvailable: false });
      assert.equal(attempts(), 8);
      assert.equal(fs.readFileSync(main, "utf8"), lottery.encode(next));
    }
    assert.equal(fs.readFileSync(bak, "utf8"), "{");
    clean();
  });
}

const header = "\uFEFF獎項編號,輪次標籤,抽獎主題(A),具體獎品(B),內部層級,票號,參加者ID,姓名,部門,組別,狀態,抽出時間,作廢時間\r\n";
const record = {
  recordId: "r1", prizeId: "P", label: "A,B", itemName: 'Box "XL"', tier: "Small",
  ticketNo: "001", participantId: "p1", name: "李\n明", department: "Sales", pool: "FT",
  status: "VALID", drawnAt: "2026-01-01T00:00:00Z"
};
const records = [record, {
  ...record, recordId: "r2", ticketNo: "002", participantId: "p2", name: "Jo",
  subItem: "茶", status: "VOIDED", voidedAt: "2026-01-01T01:00:00Z"
}];
const golden = header +
  'P,"A,B","Box ""XL""",,Small,001,p1,"李\n明",Sales,FT,VALID,2026-01-01T00:00:00Z,\r\n' +
  'P,"A,B","Box ""XL""",茶,Small,002,p2,Jo,Sales,FT,VOIDED,2026-01-01T00:00:00Z,2026-01-01T01:00:00Z\r\n';

test("audit CSV matches golden bytes and replaces atomically", t => {
  const { dir, csv, clean } = cache(t);
  assert.deepEqual(help.AUDIT_HEADERS, header.slice(1, -2).split(","));
  assert.equal(help.buildAuditCsv([]), header);
  assert.equal(help.buildAuditCsv(records), golden);
  assert.equal(help.writeAuditCsv(dir, records), csv);
  blockRename(t, csv, "EIO");
  assert.throws(() => help.writeAuditCsv(dir), { code: "EIO" });
  assert.deepEqual(fs.readFileSync(csv), Buffer.from(golden));
  clean();
});

test("in-memory XLSX has a readable audit sheet and leaves cwd unchanged", t => {
  const { dir } = cache(t);
  const cwd = process.cwd();
  let bytes;
  try {
    process.chdir(dir);
    bytes = help.buildAuditXlsxBuffer(records);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    process.chdir(cwd);
  }
  assert.ok(Buffer.isBuffer(bytes));
  assert.deepEqual(bytes.subarray(0, 4), Buffer.from("PK\x03\x04"));
  const xlsx = require("node-xlsx");
  const [sheet] = (xlsx.parse ? xlsx : xlsx.default).parse(bytes);
  assert.deepEqual(sheet.data[0], help.AUDIT_HEADERS);
  assert.equal(sheet.data.length, 3);
});

test("50 sequential state and audit commits survive intermittent sharing locks", t => {
  const { dir, main, bak, csv, clean } = cache(t);
  const rename = fs.renameSync;
  let commits = 0;
  let retries = 0;
  let attempt = 0;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (attempt++ < commits % 3) {
      retries++;
      throw error(attempt === 1 ? "EBUSY" : "EPERM");
    }
    rename(from, to);
    attempt = 0;
    commits++;
  });
  const state = lottery.newState();
  let hash = null;
  for (let i = 1; i <= 50; i++) {
    state.version++;
    state.records.push({ ...record, recordId: "r" + i, participantId: "p" + i, ticketNo: String(i) });
    state.legacyRecords++;
    const result = help.saveStateAtomic(dir, state, hash);
    hash = sha(lottery.encode(state));
    assert.deepEqual(result, { hash, backupAvailable: true });
    help.writeAuditCsv(dir, state.records);
    clean();
  }
  assert.equal(commits, 150);
  assert.equal(retries, 150);
  const bytes = fs.readFileSync(main);
  assert.deepEqual(fs.readFileSync(bak), bytes);
  assert.equal(sha(bytes), hash);
  assert.equal(JSON.parse(bytes).checksum, sha(JSON.stringify(state)));
  assert.deepEqual(help.readSnapshot(dir), { state, hash });
  assert.deepEqual(fs.readFileSync(csv), Buffer.from(help.buildAuditCsv(state.records)));
});
