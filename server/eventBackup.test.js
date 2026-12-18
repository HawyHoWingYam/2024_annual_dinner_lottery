const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { createApp } = require("./server");
const help = require("./help");
const backup = require("./scripts/eventBackup.cjs");

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

test("Windows mixed-case event files round-trip under canonical sorted names", { skip: process.platform !== "win32" }, t => {
  const f = sample(t);
  for (const name of ["Awards.csv", "Prizes.csv", "Audio_Cache"]) {
    fs.renameSync(path.join(f.data, name.toLowerCase()), path.join(f.data, name));
  }
  const bytes = fs.readFileSync(path.join(f.data, "Awards.csv"));
  const status = backup.status(f);
  assert.equal(status.awardsPresent, true);
  assert.equal(status.awardsCount, 1);
  const saved = backup.create({ ...f.options, audio: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(f.out, "manifest.json")));
  const names = manifest.files.map(file => file.path);
  assert.ok(names.includes("data/awards.csv"));
  assert.ok(names.includes("data/audio_cache"));
  assert.ok(names.includes("data/prizes.csv"));
  assert.deepEqual(fs.readFileSync(path.join(f.out, "data/awards.csv")), bytes);
  const trusted = { from: f.out, sha256: saved.sha256 };
  assert.deepEqual(backup.verify(trusted), saved);
  assert.deepEqual(backup.restore({ ...trusted, out: f.target }), saved);
  assert.deepEqual(fs.readFileSync(path.join(f.restored.data, "awards.csv")), bytes);
  assert.deepEqual(backup.status(f.restored), status);
});

test("initial event without awards is recovery ready", t => {
  const f = sample(t);
  fs.unlinkSync(path.join(f.data, "awards.csv"));
  const status = backup.status(f);
  assert.equal(status.awardsPresent, false);
  assert.equal(status.awardsCount, 0);
  assert.equal(status.recoveryReady, true);
  const saved = backup.create(f.options);
  assert.equal(saved.recoveryReady, true);
  assert.deepEqual(saved.event, status);
});

test("archive integrity and recovery readiness are independent for active events", t => {
  const f = sample(t);
  const data = require("./csvData").loadDataFiles(f.data);
  const { drawForPrize } = require("../product/src/lottery/lotteryEngine.cjs");
  const { records } = drawForPrize({ ...data, prizeId: "P2", random: () => 0 });
  assert.equal(records.length, 1);
  help.saveStateAtomic(f.cache, { ...help.createDefaultState(), version: 2, records, legacyRecords: 1 }, null);
  help.writeAuditCsv(f.cache, records);
  const mirror = path.join(f.cache, help.BACKUP_FILENAME);
  const matched = fs.readFileSync(mirror);
  function check(mirrorStatus, audit, ready) {
    const status = backup.status(f);
    assert.equal(status.mirror, mirrorStatus);
    assert.equal(status.audit, audit);
    assert.equal(status.recoveryReady, ready);
    const out = path.join(f.root, mirrorStatus + "-" + audit);
    const saved = backup.create({ ...f.options, initial: false, out });
    assert.deepEqual(saved.event, status);
    assert.equal(saved.ok, true);
    assert.equal(saved.recoveryReady, ready);
    assert.equal(backup.verify({ from: out, sha256: saved.sha256 }).recoveryReady, ready);
  }
  check("matched", "matched", true);
  fs.writeFileSync(mirror, require("./lotteryState").encode(help.createDefaultState()));
  check("stale", "matched", false);
  fs.writeFileSync(mirror, matched);
  fs.writeFileSync(path.join(f.cache, help.AUDIT_CSV_FILENAME), "wrong");
  check("matched", "mismatch", false);
});


function sample(t) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, "event-backup-test-"));
  t.after(() => {
    t.mock.reset();
    const real = fs.realpathSync.native(root);
    assert.equal(path.dirname(real), temp);
    assert.match(path.basename(real), /^event-backup-test-\w+$/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const data = path.join(root, "data");
  const cache = path.join(root, "cache");
  const out = path.join(root, "show-01");
  const target = path.join(root, "recovery");
  fs.mkdirSync(cache);
  fs.mkdirSync(data);
  const templates = {
    participants: [
      "ticket_no,participant_id,name,department,group,role,eligible",
      "T1,TEST1,PRIVATE-ALPHA,測試組,TEST,FT,Y",
      "T2,TEST2,PRIVATE-BETA,測試組,TEST,FT,Y",
      "T3,TEST3,PRIVATE-GAMMA,測試組,TEST,FT,Y"
    ],
    pool_quotas: ["pool,group,role,winner_quota,allowed_tiers", "Demo,TEST,FT,2,Small|Grand"],
    prizes: ["prize_id,label,item_name,sub_items,tier,count,draw_count",
      "P1,次輪,禮盒,,Grand,1,1", "P2,首輪,禮券,,Small,1,1"],
    awards: ["section_id,section_title,name,department,winner_id,pronunciation",
      "S1,表揚,PRIVATE-ALPHA,測試組,W1,PRIVATE-SOUND"]
  };
  for (const [kind, rows] of Object.entries(templates)) {
    fs.writeFileSync(path.join(data, kind + ".csv"), "\uFEFF" + rows.join("\r\n") + "\r\n");
  }
  fs.writeFileSync(path.join(data, "users.csv"), "unrelated legacy user data");
  fs.writeFileSync(path.join(cache, "media_config.json"), '{"items":[]}');
  fs.mkdirSync(path.join(data, "audio_cache", "packs", "roles-demo", "audio"), { recursive: true });
  fs.mkdirSync(path.join(data, "videos"));
  fs.writeFileSync(path.join(data, "audio_cache", "packs", "roles-demo", "audio", "test.wav"), "synth");
  fs.writeFileSync(path.join(data, "videos", "PRIVATE-video.mp4"), Buffer.alloc(1200000, 42));
  return {
    root, data, cache, out, target, options: { data, cache, out, stopped: true, initial: true },
    restored: { data: path.join(target, "data"), cache: path.join(target, "cache") }
  };
}

// Ephemeral HTTP server, synthetic content and an offline avatar bridge.
// Nothing under the real server/data or cache tree is used.
async function isolatedApp(dirs, visit) {
  const offline = () => ({ online: false, checkedAt: Date.now() });
  const app = createApp({
    dataDir: dirs.data, cacheDir: dirs.cache, staticDir: dirs.cache,
    avatarBridge: { studioUrl: "http://127.0.0.1:5173", getCachedStatus: offline, checkStatus: async () => offline() }
  });
  const server = await new Promise(resolve => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  try {
    return await visit(async (url, body) => {
      const response = await fetch("http://127.0.0.1:" + server.address().port + "/api" + url, body === undefined
        ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      assert.equal(response.status, 200, url);
      return response.json();
    });
  } finally {
    await app.closeWatcher();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

test("A26 restore an interrupted draw, retrieve the same round after restart and rebuild only its audit", async t => {
  const f = sample(t);
  let draw;
  const failure = t.mock.method(help, "writeAuditCsv", () => { throw new Error("synthetic audit lock"); });
  try {
    draw = await isolatedApp(f, async api => {
      const before = await api("/state");
      const body = {
        roundId: before.nextRoundId, prizeId: before.selectedPrizeId, expectedVersion: before.version,
        expectedShowSeq: before.showSeq, requestId: "retry-original"
      };
      const result = await api("/draw", body);
      assert.equal(result.auditPending, true);
      await api("/stage/presence", { stageId: "main" });
      await api("/rounds/" + result.roundId + "/ack", { stageId: "main", status: "started", attempt: 1 });
      return { body, result };
    });
  } finally {
    failure.mock.restore();
  }
  const saved = backup.create({ ...f.options, initial: false });
  assert.equal(saved.event.roundId, draw.result.roundId);
  assert.equal(saved.event.attempt, 1);
  assert.equal(saved.event.status, "started");
  assert.equal(saved.event.records, 1);
  assert.equal(saved.event.audit, "missing");
  assert.equal(saved.event.mirror, "matched");
  assert.equal(saved.sameDataCode, true);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE|retry-original/);
  const trusted = { from: f.out, sha256: saved.sha256 };
  assert.deepEqual(backup.verify(trusted), saved);
  assert.deepEqual(backup.restore({ ...trusted, out: f.target }), saved);
  assert.deepEqual(backup.status(f.restored), saved.event);
  const primary = path.join(f.restored.cache, "state.json");
  const original = fs.readFileSync(primary);
  await isolatedApp(f.restored, async api => {
    const view = await api("/state?view=admin");
    assert.equal(view.auditPending, true);
    assert.equal(view.round.status, "interrupted");
    assert.equal(view.round.roundId, saved.event.roundId);
    assert.equal(view.drawBlocked, true);
    const round = await api("/rounds/" + saved.event.roundId);
    assert.deepEqual(round.winners, draw.result.winners);
    const retry = await api("/draw", draw.body);
    assert.equal(retry.replayed, true);
    assert.deepEqual(retry.winners, draw.result.winners);
    assert.equal((await api("/admin/audit/repair", {})).state.auditPending, false);
  });
  assert.deepEqual(fs.readFileSync(primary), original);
  assert.equal(backup.status(f.restored).audit, "matched");
  assert.equal(backup.status(f).audit, "missing");
  const another = path.join(f.root, "working-copy");
  assert.equal(backup.create({ ...f.options, ...f.restored, initial: false, out: another }).event.audit, "matched");
  // Losing a previously populated restored cache must never become an empty
  // event, even when there is neither a mirror nor an audit left.
  fs.renameSync(f.restored.cache, path.join(f.target, "previous-cache"));
  fs.mkdirSync(f.restored.cache);
  assert.throws(() => backup.status(f.restored), /INCOMPLETE_RESTORE/);
  assert.deepEqual(backup.verify(trusted), saved);
});

test("A26 CLI uses explicit scope, versioned snapshots, per-file SHA256 and no private output", t => {
  const f = sample(t);
  function run(...args) {
    const result = spawnSync(process.execPath, [path.join(__dirname, "scripts/eventBackup.cjs"), ...args],
      { encoding: "utf8", windowsHide: true });
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE|retry-original/);
    return result;
  }
  const basic = backup.create(f.options);
  assert.equal(fs.existsSync(path.join(f.out, "data", "users.csv")), false);
  for (const dir of ["audio_cache", "videos"]) assert.equal(fs.existsSync(path.join(f.out, "data", dir)), false);
  const full = path.join(f.root, "show-02");
  const result = run("create", "--data", f.data, "--cache", f.cache, "--out", full,
    "--stopped", "--initial", "--audio", "--videos");
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.notEqual(summary.snapshot, basic.snapshot);
  assert.deepEqual(summary.scope, { audio: true, videos: true });
  assert.equal(summary.event.initial, true);
  const manifest = fs.readFileSync(path.join(full, "manifest.json"));
  assert.equal(summary.sha256, sha(manifest));
  for (const file of JSON.parse(manifest).files.filter(f => !f.folder)) {
    assert.equal(file.sha256, sha(fs.readFileSync(path.join(full, file.path))));
  }
  assert.equal(run("verify", "--from", full, "--sha256", summary.sha256).status, 0);
  fs.mkdirSync(f.target);
  assert.equal(run("restore", "--from", full, "--sha256", summary.sha256, "--out", f.target).status, 0);
  assert.equal(fs.existsSync(path.join(f.target, "restore-complete.json")), true);
  assert.equal(fs.statSync(path.join(f.restored.data, "videos", "PRIVATE-video.mp4")).size, 1200000);
  assert.equal(fs.readFileSync(path.join(f.restored.data, "audio_cache", "packs", "roles-demo", "audio", "test.wav"), "utf8"), "synth");
  assert.equal(run("restore", "--from", full, "--sha256", summary.sha256, "--out", f.target).status, 1);
  const status = run("status", "--data", f.restored.data, "--cache", f.restored.cache);
  assert.deepEqual(JSON.parse(status.stdout), summary.event);
});

test("A26 refuses unstopped, ambiguous, linked and overwritten inputs and outputs", t => {
  const f = sample(t);
  assert.throws(() => backup.create({ ...f.options, stopped: false }), /STOP_SERVICE_FIRST/);
  assert.throws(() => backup.create({ ...f.options, initial: false }), /CHECK_INITIAL_STATE/);
  assert.throws(() => backup.create({ ...f.options, out: path.join(f.data, "nested") }), /OVERLAPPING/);
  assert.throws(() => backup.create({ ...f.options, out: "//remote/share" }), /LOCAL_PATH/);
  assert.equal(fs.existsSync(f.out), false);
  const report = backup.create(f.options);
  assert.throws(() => backup.create(f.options), /OUTPUT_NOT_EMPTY/);
  const options = { from: f.out, out: f.target, sha256: report.sha256 };
  assert.throws(() => backup.restore({ ...options, sha256: undefined }), /SHA256_MISMATCH/);
  assert.throws(() => backup.restore({ ...options, out: path.join(f.out, "copy") }), /OVERLAPPING/);
  assert.throws(() => backup.restore({ ...options, out: f.data }), /OUTPUT_NOT_EMPTY/);
  assert.equal(fs.existsSync(f.target), false);
  const link = path.join(f.data, "videos", "link");
  fs.symlinkSync(f.cache, link, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => backup.create({ ...f.options, out: f.target, videos: true }), /REGULAR_FILE/);
  assert.throws(() => backup.restore({ ...options, out: link }), /EXPECTED_DIRECTORY/);
  fs.writeFileSync(path.join(f.cache, "state.json"), "{");
  assert.throws(() => backup.create({ ...f.options, out: f.target }), /INVALID_PRIMARY/);
  assert.equal(fs.existsSync(f.target), false);
});

test("A26 excludes rehearsal roots, moved directories and audio markers even without --audio", t => {
  const f = sample(t);
  for (const marker of ["synthetic.only", "data/.synthetic-testing", "cache/.synthetic-testing",
    "data/audio_cache/.synthetic-testing"]) {
    const file = path.join(f.root, marker);
    fs.writeFileSync(file, "synthetic", { flag: "wx" });
    assert.throws(() => backup.status(f), /REHEARSAL_SOURCE/);
    for (const audio of [false, true]) {
      assert.throws(() => backup.create({ ...f.options, audio }), /REHEARSAL_SOURCE/);
    }
    assert.equal(fs.existsSync(f.out), false);
    fs.unlinkSync(file);
  }

  // Reproduce a pre-guard archive which included the audio marker and
  // whose recorded checksums still match every byte.
  backup.create({ ...f.options, audio: true });
  const manifest = path.join(f.out, "manifest.json");
  const parsed = JSON.parse(fs.readFileSync(manifest));
  const key = "data/audio_cache/.synthetic-testing";
  fs.writeFileSync(path.join(f.out, key), "synthetic", { flag: "wx" });
  const pos = parsed.files.findIndex(entry => entry.path === "data/audio_cache");
  assert.ok(pos >= 0);
  parsed.files.splice(pos + 1, 0, { path: key, size: 9, sha256: sha("synthetic") });
  const text = JSON.stringify(parsed);
  fs.writeFileSync(manifest, text);
  fs.writeFileSync(path.join(f.out, "manifest.sha256"), sha(text) + "\n");
  const trusted = { from: f.out, sha256: sha(text) };
  assert.throws(() => backup.verify(trusted), /REHEARSAL_SOURCE/);
  assert.throws(() => backup.restore({ ...trusted, out: f.target }), /REHEARSAL_SOURCE/);
  assert.equal(fs.existsSync(f.target), false);
});

test("A26 readable v1 backups still restore, and only the matching working pair can be backed up again", t => {
  const f = sample(t);
  const basic = backup.create(f.options);
  const manifest = path.join(f.out, "manifest.json");
  const earlier = { ...JSON.parse(fs.readFileSync(manifest)), dataCode: "a".repeat(64) };
  const text = JSON.stringify(earlier);
  fs.writeFileSync(manifest, text);
  fs.writeFileSync(path.join(f.out, "manifest.sha256"), sha(text) + "\n");
  const trusted = { from: f.out, sha256: sha(text) };
  assert.equal(backup.verify(trusted).sameDataCode, false);
  assert.equal(backup.restore({ ...trusted, out: f.target }).sameDataCode, false);
  const second = path.join(f.root, "recovery-2");
  backup.restore({ ...trusted, out: second });
  const out = path.join(f.root, "next");
  const next = { ...f.options, ...f.restored, out };
  assert.throws(() => backup.create({ ...next, cache: path.join(second, "cache") }), /RESTORE_PAIR_REQUIRED/);
  assert.throws(() => backup.create({ ...next, data: f.data }), /RESTORE_PAIR_REQUIRED/);
  assert.throws(() => backup.create({ ...next, cache: f.cache }), /RESTORE_PAIR_REQUIRED/);
  assert.throws(() => backup.create({ ...next, data: path.join(f.out, "data"),
    cache: path.join(f.out, "cache") }), /BACKUP_SOURCE/);
  assert.equal(fs.existsSync(out), false);
  assert.deepEqual(backup.status(f.restored), basic.event);
  assert.deepEqual(backup.create(next).event, basic.event);
  assert.equal(backup.verify(trusted).snapshot, basic.snapshot);
});

test("A26 interrupted writes leave a non-runnable snapshot or restore, with no valid receipt", t => {
  const f = sample(t);
  const trusted = { from: f.out, sha256: backup.create(f.options).sha256 };
  for (const action of ["create", "restore"]) {
    const out = path.join(f.root, "partial-" + action);
    const data = path.join(out, "data");
    const cache = path.join(out, "cache");
    const open = fs.openSync;
    const fault = t.mock.method(fs, "openSync", (file, flags, ...rest) => {
      if (file === path.join(data, "participants.csv") && flags === "wx") throw Error("test interruption");
      return open(file, flags, ...rest);
    });
    try {
      const args = action === "create" ? f.options : trusted;
      assert.throws(() => backup[action]({ ...args, out }), /test interruption/);
    } finally { fault.mock.restore(); }
    const snapshot = action === "create";
    assert.equal(fs.statSync(path.join(out, snapshot ? "manifest.sha256" : "restore-complete.json")).size, 0);
    assert.throws(() => backup.status({ data, cache }), snapshot ? /BACKUP_SOURCE/ : /INCOMPLETE_RESTORE/);
    assert.throws(() => backup.restore({ ...trusted, out }), /OUTPUT_NOT_EMPTY/);
  }
  assert.equal(backup.verify(trusted).sha256, trusted.sha256);
});

test("A26 rejects corrupted media metadata and does not mistake an orphaned audit for an empty event", t => {
  const f = sample(t);
  const file = path.join(f.cache, "media_config.json");
  fs.writeFileSync(file, "{");
  assert.throws(() => backup.create(f.options), /INVALID_MEDIA_CONFIG/);
  fs.writeFileSync(file, '{"items":[]}');
  fs.writeFileSync(path.join(f.cache, help.AUDIT_CSV_FILENAME), "orphaned audit");
  assert.throws(() => backup.create(f.options), /INVALID_PRIMARY/);
  assert.equal(fs.existsSync(f.out), false);
});

test("A26 altered payload, extra files, unsupported format and forged manifest paths fail before restore", t => {
  for (const tamper of ["payload", "extra", "version", "path", "checksum"]) {
    const f = sample(t);
    const report = backup.create(f.options);
    const options = { from: f.out, out: f.target, sha256: report.sha256 };
    const manifest = path.join(f.out, "manifest.json");
    const checksum = path.join(f.out, "manifest.sha256");
    if (tamper === "payload") {
      const file = path.join(f.out, "data", "participants.csv");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("PRIVATE", "CHANGED"));
    } else if (tamper === "extra") fs.writeFileSync(path.join(f.out, "cache", "unknown"), "x");
    else if (tamper === "checksum") fs.writeFileSync(checksum, "a".repeat(64) + "\n");
    else {
      const parsed = JSON.parse(fs.readFileSync(manifest));
      if (tamper === "version") parsed.format = "lottery-event-v99";
      else parsed.files[0].path = "../../outside.csv";
      const bytes = JSON.stringify(parsed);
      fs.writeFileSync(manifest, bytes);
      fs.writeFileSync(checksum, sha(bytes) + "\n");
      assert.throws(() => backup.restore(options), /SHA256_MISMATCH/);
      options.sha256 = sha(bytes);
    }
    assert.throws(() => backup.verify(options));
    assert.throws(() => backup.restore(options));
    assert.equal(fs.existsSync(f.target), false);
    assert.equal(fs.existsSync(path.join(f.root, "outside.csv")), false);
  }
});

test("mirror validation rejects direct junctions and redirects out of protected folders", t => {
  const { checkMirrorPath } = require("./scripts/eventPaths.cjs");
  const { root, data, cache } = sample(t);
  const usb = path.join(root, "usb");
  fs.mkdirSync(usb);
  const validate = mirror => checkMirrorPath({ data, cache, mirror });
  assert.equal(validate(usb).mirror, fs.realpathSync.native(usb));
  const alias = path.join(root, "usb-link");
  fs.symlinkSync(usb, alias, "junction");
  assert.throws(() => validate(alias), { code: "INVALID_MIRROR_PATH" });
  assert.throws(() => validate(path.join(alias, "missing")), { code: "INVALID_MIRROR_PATH" });
  for (const [marker, reason] of [["manifest.sha256", /backup/], ["synthetic.only", /rehearsal/],
    ["restore-complete.json", /restored/]]) {
    const protectedDir = path.join(root, "with-" + marker);
    fs.mkdirSync(protectedDir);
    fs.writeFileSync(path.join(protectedDir, marker), "marker");
    const link = path.join(protectedDir, "link");
    fs.symlinkSync(usb, link, "junction");
    assert.throws(() => validate(path.join(link, "nested", "mirror")),
      err => err.code === "INVALID_MIRROR_PATH" && reason.test(err.reason));
  }
  assert.deepEqual(fs.readdirSync(usb), []);
});

test("mirror containment covers dot-prefixed children, deep backups, repo and realpath failures", t => {
  const { checkMirrorPath } = require("./scripts/eventPaths.cjs");
  const { data, cache, out } = sample(t);
  const validate = mirror => checkMirrorPath({ data, cache, mirror });
  const invalid = { code: "INVALID_MIRROR_PATH" };
  assert.throws(() => validate(path.join(cache, "..backup")), invalid);
  assert.throws(() => validate(path.join(__dirname, "..", "artifacts", "usb")), invalid);
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, "manifest.sha256"), "archive");
  assert.throws(() => validate(path.join(out, "sub", "nested", "usb")), invalid);
  const alias = path.join(path.dirname(cache), "alias");
  fs.symlinkSync(data, alias, "junction");
  assert.throws(() => validate(path.join(alias, "usb")), invalid);
  const realpath = fs.realpathSync.native;
  const realpathMock = t.mock.method(fs.realpathSync, "native", dir => {
    if (dir === cache) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return realpath(dir);
  });
  try {
    assert.throws(() => validate(path.join(path.dirname(cache), "usb")),
      err => err.code === "INVALID_MIRROR_PATH" && /EACCES/.test(err.reason));
  } finally {
    realpathMock.mock.restore();
  }
});
