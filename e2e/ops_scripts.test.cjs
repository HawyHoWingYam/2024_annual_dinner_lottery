const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const cwd = path.resolve(__dirname, "..");
const rehearsal = "scripts/prepare-container-rehearsal.js";
const backup = "server/scripts/eventBackup.cjs";
const recovery = "server/scripts/recover-lottery.js";
const drill = "interaction/scripts/single-pc-occlusion-drill.mjs";
const interaction = "interaction/scripts/interactionBackup.mjs";
const { prepare, buildSyntheticCsv } = require("../" + rehearsal);

function run(command, args, status = 0, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", windowsHide: true, timeout: 30000 });
  if (result.error) throw result.error;
  assert.equal(result.status, status, result.stderr || result.stdout);
  if (status) {
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /\n\s+at /);
    return result.stderr.trim();
  }
  return result.stdout.trim();
}

// Linked worktrees can share the primary checkout's installed dependencies.
const main = path.dirname(run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
const NODE_PATH = [process.env.NODE_PATH, path.join(main, "server/node_modules"),
  path.join(main, "product/node_modules")].filter(Boolean).join(path.delimiter);
function cli(script, args, status, env) {
  return run(process.execPath, [script, ...args], status, { ...process.env, NODE_PATH, ...env });
}

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ops-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

function fixture(t) {
  const root = temp(t);
  const data = path.join(root, "data");
  const cache = path.join(root, "cache");
  fs.mkdirSync(data);
  fs.mkdirSync(cache);
  for (const [name, rows] of Object.entries(buildSyntheticCsv())) {
    fs.writeFileSync(path.join(data, name + ".csv"), rows.join("\r\n") + "\r\n");
  }
  return { root, data, cache, args: ["--data", data, "--cache", cache] };
}

function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(name => {
    const file = path.join(root, name);
    const stat = fs.statSync(file);
    return [name, stat.mtimeMs, stat.isFile() && fs.readFileSync(file)];
  });
}

async function locked(cache, check) {
  const pipe = cli("-e", [
    "console.log(require('./server/scripts/recover-lottery').cacheLockPath(process.argv[1]))", cache
  ]);
  const server = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => server.once("error", reject).listen(pipe, resolve));
  try { check(); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test("all tracked PowerShell scripts parse under Windows PowerShell 5.1 without PS7 features", { skip: process.platform !== "win32" }, () => {
  const files = run("git", ["ls-files", "-z", "*.ps1"]).split("\0").filter(Boolean);
  for (const file of ["start-show.ps1", "start-with-aimc.ps1", "scripts/start-xiaomi-bridge.ps1"]) {
    assert.ok(files.includes(file), file);
  }
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "if ($PSVersionTable.PSVersion.ToString(2) -ne '5.1') { throw 'Expected PowerShell 5.1' }",
    "foreach ($file in ($env:OPS_FILES | ConvertFrom-Json)) {",
    "  $tokens = $errors = $null",
    "  $ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path -LiteralPath $file).Path, [ref]$tokens, [ref]$errors)",
    "  foreach ($err in $errors) { Write-Output ($file + ' ' + $err) }",
    "  foreach ($token in $tokens) { if ($token.Text -in '&&','||','??') { Write-Output ($file + ' ' + $token.Text) } }",
    "  foreach ($cmd in $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.CommandAst]}, $true)) {",
    "    $params = $cmd.CommandElements | Where-Object { $_ -is [System.Management.Automation.Language.CommandParameterAst] }",
    "    if (($cmd.GetCommandName() -eq 'ConvertFrom-Json' -and $params.ParameterName -contains 'AsHashtable') -or",
    "        ($cmd.GetCommandName() -eq 'ForEach-Object' -and $params.ParameterName -contains 'Parallel')) { Write-Output ($file + ' ' + $cmd) }",
    "  }",
    "}"
  ].join("\n");
  assert.equal(run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], 0,
    { ...process.env, OPS_FILES: JSON.stringify(files) }), "");
});

test("rehearsal help, strict argument handling and in-memory validation leave temp empty", t => {
  const dir = temp(t);
  const env = { TEMP: dir, TMP: dir, TMPDIR: dir };
  assert.match(cli(rehearsal, ["--help"], 0, env), /Usage/);
  assert.deepEqual(JSON.parse(cli(rehearsal, ["--check-only"], 0, env)), {
    ok: true, mode: "check-only", productDir: path.join(cwd, "product"),
    webpackResolved: true, participants: 16, prizes: 2, awards: 2
  });
  for (const args of [["--unknown"], ["extra"], ["--help", "--unknown"]]) {
    assert.ok(cli(rehearsal, args, 1, env));
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("failed webpack and missing artifacts both remove the rehearsal tree", () => {
  for (const fail of [true, false]) {
    let root;
    assert.throws(() => prepare({ runWebpack({ distDir }) {
      root = path.dirname(distDir);
      assert.match(path.basename(root), /^onigiri-rehearsal-/);
      assert.ok(fs.existsSync(path.join(root, "data/participants.csv")));
      if (fail) throw Error("webpack failed");
    } }), fail ? /webpack failed/ : /ENOENT/);
    assert.ok(root && !fs.existsSync(root));
  }
});

test("event status is read-only and errors omit supplied paths", t => {
  const { root, args } = fixture(t);
  const before = snapshot(root);
  assert.match(cli(backup, ["--help"]), /create/);
  const error = cli(backup, [path.join(root, "PrivateName")], 1);
  assert.match(error, /INVALID_COMMAND/);
  assert.ok(!error.includes(root) && !error.includes("PrivateName"));
  const status = JSON.parse(cli(backup, ["status", ...args]));
  assert.equal(status.initial, true);
  assert.equal(status.awardsCount, 2);
  assert.deepEqual(snapshot(root), before);
});

test("event backup refuses the OS lock before output and round-trips after release", async t => {
  const { root, cache, args } = fixture(t);
  const out = path.join(root, "backup");
  const create = ["create", "--stopped", "--initial", ...args, "--out", out];
  await locked(cache, () => {
    assert.equal(JSON.parse(cli(backup, ["status", ...args])).cacheLocked, true);
    assert.match(cli(backup, create, 1), /CACHE_LOCKED/);
    assert.ok(!fs.existsSync(out));
  });
  assert.equal(JSON.parse(cli(backup, ["status", ...args])).cacheLocked, false);
  const report = JSON.parse(cli(backup, create));
  const trusted = ["--from", out, "--sha256", report.sha256];
  assert.deepEqual(JSON.parse(cli(backup, ["verify", ...trusted])), report);
  assert.deepEqual(JSON.parse(cli(backup, ["restore", ...trusted, "--out", path.join(root, "restored")])), report);
});

test("a lock appearing during event transfer prevents manifest publication", t => {
  const { root, data, cache } = fixture(t);
  const out = path.join(root, "partial");
  // Simulate the race deterministically inside the synchronous create call.
  cli("-e", [`
    const assert = require("node:assert/strict");
    const recovery = require("./server/scripts/recover-lottery");
    const backup = require("./server/scripts/eventBackup.cjs");
    const [data, cache, out] = process.argv.slice(1);
    recovery.isCacheLockedSync = () => require("node:fs").existsSync(
      require("node:path").join(out, "data", "participants.csv")
    );
    assert.throws(() => backup.create({ data, cache, out, stopped: true, initial: true }),
      { code: "CACHE_LOCKED" });
  `, data, cache, out]);
  assert.ok(fs.existsSync(path.join(out, "data/participants.csv")));
  assert.ok(!fs.existsSync(path.join(out, "manifest.json")));
});

test("recovery help, missing cache status and invalid flags are read-only", t => {
  const { root, data, args } = fixture(t);
  const before = snapshot(root);
  const usage = cli(recovery, ["--help"]);
  assert.match(usage, /--status.*--restore/);
  const deep = path.join(root, "absent/deep/cache");
  assert.deepEqual(JSON.parse(cli(recovery, ["--status", "--data", data, "--cache", deep])), {
    primary: "missing", backup: "missing", audit: "missing", cacheLocked: false, canRestore: false
  });
  assert.equal(cli(recovery, [...args, "--restore", "bad"], 1), "INVALID_HASH");
  const restore = ["--restore", "a".repeat(64)];
  for (const flags of [["--status", ...restore], ["--help", "--status"], ["--help", ...restore],
    ["--data", "--restore"], ["--cache", "--restore"]]) {
    assert.equal(cli(recovery, flags, 1), usage);
  }
  assert.deepEqual(snapshot(root), before);
});

test("recovery preserves damaged bytes and restores the audit-matched mirror only after unlock", async t => {
  const { root, cache, args } = fixture(t);
  const hash = cli("-e", [
    "const h = require('./server/help'), dir = process.argv[1];" +
    "const { hash } = h.saveStateAtomic(dir, h.createDefaultState(), null); h.writeAuditCsv(dir, []); console.log(hash)", cache
  ]);
  const primary = path.join(cache, "state.json");
  const valid = fs.readFileSync(path.join(cache, "state.json.bak"));
  fs.writeFileSync(primary, "{broken");
  const before = snapshot(root);
  const restore = [...args, "--restore", hash];
  await locked(cache, () => {
    assert.equal(cli(recovery, restore, 1), "CACHE_LOCKED");
    assert.deepEqual(snapshot(root), before);
  });
  assert.equal(JSON.parse(cli(recovery, restore)).primary, "valid");
  assert.deepEqual(fs.readFileSync(primary), valid);
  const damaged = fs.readdirSync(cache).filter(name => /^state\.damaged-.*\.json$/.test(name));
  assert.equal(damaged.length, 1);
  assert.equal(fs.readFileSync(path.join(cache, damaged[0]), "utf8"), "{broken");
  assert.ok(!fs.readdirSync(cache).some(name => name.endsWith(".tmp")));
});

function runDrillError(args) {
  const result = spawnSync(process.execPath, [drill, ...args], {
    cwd, encoding: "utf8", windowsHide: true, timeout: 30000
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.equal(result.stdout.trim(), "SETUP ERROR");
  assert.doesNotMatch(result.stderr, /\n\s+at /);
  return result.stderr.trim();
}

test("occlusion drill accepts only loopback origins", async () => {
  const { options } = await import(pathToFileURL(path.join(cwd, drill)));
  assert.match(cli(drill, ["--help"]), /Loopback only/);
  for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "[::1]"]) {
    assert.ok(options(["--url", "http://" + host + ":18888"]));
  }
  const url = "http://example.com:18888";
  assert.match(runDrillError(["--url", url]), /loopback origin/);
  assert.throws(() => options(["--url", url]), /loopback origin/);
  // The former remote opt-in no longer exists.
  assert.throws(() => options(["--allow-remote", "--url", url]));
});

test("drill rejects invalid options before starting setup", t => {
  const root = temp(t);
  for (const [flag, value, message] of [
    ["--duration-sec", "0", /--duration-sec/], ["--switch-interval-sec", "-5", /Invalid arguments/],
    ["--duration-sec", "7201", /--duration-sec/], ["--browser", " ", /--browser/], ["--out", " ", /--out/],
    ["--url", "http://127.0.0.1:18888/path", /--url/]
  ]) {
    assert.match(runDrillError([flag, value]), message);
  }
  assert.deepEqual(fs.readdirSync(root), []);
});

test("drill dry-run never writes output and reports stay free of local paths", async t => {
  const { dryRun, sanitizeReport } = await import(pathToFileURL(path.join(cwd, drill)));
  const root = temp(t);
  const config = { origin: "http://127.0.0.1:18888", duration: 10, interval: 5, browser: process.execPath };
  const ok = dryRun({ ...config, out: path.join(root, "report.json") });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.outWritten, false);
  assert.equal(ok.mutationsPerformed, false);
  const refused = dryRun({ ...config, out: root });
  assert.equal(refused.exitCode, 1);
  assert.deepEqual(fs.readdirSync(root), []);
  const clean = sanitizeReport({ errors: ["open /home/operator/report.json failed"], timestamp: "t" });
  assert.doesNotMatch(JSON.stringify(clean), /operator/);
});

test("interaction backup CLI creates and verifies an isolated external backup", async t => {
  assert.match(cli(interaction, ["--help"]), /create/);
  assert.equal(cli(interaction, ["unknown"], 1), "UNKNOWN_COMMAND");
  const root = temp(t);
  const data = path.join(root, "source");
  const out = path.join(root, "backup");
  // Backups accept only a real interaction data directory, so initialise one through the store.
  const { createStore } = await import(pathToFileURL(path.join(cwd, "interaction/server/store.mjs")));
  const store = createStore(data);
  await store.ready;
  await store.audit("OPS_TEST", "ops", {});
  const roster = fs.readFileSync(path.join(data, "roster.json"), "utf8");
  cli(interaction, ["create", "--data-dir", data, "--out", out]);
  cli(interaction, ["verify", "--from", out]);
  assert.equal(fs.readFileSync(path.join(out, "roster.json"), "utf8"), roster);
  assert.equal(cli(interaction, ["create", "--data-dir", path.join(root, "empty"), "--out", path.join(root, "b2")], 1)
    .length > 0, true);
});

// Run server modules with the same dependency search path as the CLI. Each
// child isolates its filesystem fault injections from other tests.
function serverCase({ root, data, cache }, fn) {
  return cli("-e", [`
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const path = require("node:path");
    const help = require("./server/help");
    const recovery = require("./server/scripts/recover-lottery");
    const backup = require("./server/scripts/eventBackup.cjs");
    const [root, data, cache] = process.argv.slice(1);
    const out = path.join(root, "archive");
    const options = { data, cache, out, stopped: true, initial: true };
    (${fn.toString()})();
  `, root, data, cache]);
}

function damagedEvent(t, withRecords = false) {
  const f = fixture(t);
  const expected = withRecords ? serverCase(f, () => {
    const dataSet = require("./server/csvData").loadDataFiles(data);
    const { drawForPrize } = require("./product/src/lottery/lotteryEngine.cjs");
    const records = drawForPrize({ ...dataSet, prizeId: "P2", random: () => 0 }).records;
    assert.equal(records.length, 10);
    const state = { ...help.createDefaultState(), version: 2, records, legacyRecords: records.length };
    const full = help.buildAuditCsv(records);
    const first = records[0];
    const voided = { ...first, status: "VOIDED", voidedAt: new Date().toISOString() };
    const csv = rows => Buffer.from(help.buildAuditCsv(rows));
    const consistent = recovery.isAuditConsistentWithBackup;
    assert.ok(consistent(null, records));
    assert.ok(consistent(csv([first]), [voided]));
    assert.ok(!consistent(csv([voided]), [first]));
    assert.ok(!consistent(csv(records), [first]));
    const quoted = { ...first, name: 'A, "B"\r\nC' };
    assert.ok(consistent(csv([quoted]).subarray(3), [quoted]));
    for (const [name, bytes] of Object.entries({
      full, prefix: csv([first]), regression: csv([voided]), other: csv([{ ...first, ticketNo: "other" }])
    })) fs.writeFileSync(path.join(root, name), bytes);
    console.log(help.saveStateAtomic(cache, state, null).hash);
  }) : serverCase(f, () => {
    console.log(help.saveStateAtomic(cache, help.createDefaultState()).hash);
  });
  const primary = path.join(f.cache, "state.json");
  fs.writeFileSync(primary, "damaged");
  return { ...f, primary, mirror: primary + ".bak", audit: path.join(f.cache, "lottery_results.csv"),
    restore: [...f.args, "--restore", expected] };
}

test("pre-draw recovery accepts a missing audit without opting in", t => {
  const f = damagedEvent(t);
  const status = JSON.parse(cli(recovery, [...f.args, "--status"]));
  assert.equal(status.backupRecords, 0);
  assert.equal(status.auditMatchesBackup, true);
  assert.equal(status.canRestore, true);
  assert.equal(JSON.parse(cli(recovery, f.restore)).primary, "valid");
  assert.deepEqual(fs.readFileSync(f.primary), fs.readFileSync(f.mirror));
  assert.ok(!fs.existsSync(f.audit));
});

test("stale audit requires explicit restore opt-in and rebuilds the canonical CSV", t => {
  const f = damagedEvent(t, true);
  for (const mode of ["--status", "--help"]) cli(recovery, [mode, "--allow-stale-audit"], 1);
  for (const prefix of [false, true]) {
    fs.writeFileSync(f.primary, "damaged");
    if (prefix) fs.copyFileSync(path.join(f.root, "prefix"), f.audit);
    const before = snapshot(f.root);
    cli(recovery, f.restore, 1);
    assert.deepEqual(snapshot(f.root), before);
    const result = JSON.parse(cli(recovery, [...f.restore, "--allow-stale-audit"]));
    assert.equal(result.audit, "matched");
    assert.deepEqual(fs.readFileSync(f.primary), fs.readFileSync(f.mirror));
    assert.deepEqual(fs.readFileSync(f.audit), fs.readFileSync(path.join(f.root, "full")));
  }
});

test("conflicts, changed tickets and void regressions never mutate the event", t => {
  const f = damagedEvent(t, true);
  for (const bytes of ["conflicting results", ...["other", "regression"].map(n => fs.readFileSync(path.join(f.root, n)))]) {
    fs.writeFileSync(f.audit, bytes);
    const before = snapshot(f.root);
    assert.equal(cli(recovery, [...f.restore, "--allow-stale-audit"], 1), "AUDIT_CONFLICT");
    assert.deepEqual(snapshot(f.root), before);
  }
});

test("hardlinked recovery files block inspection and both restore paths", t => {
  const f = damagedEvent(t);
  for (const file of [f.primary, f.mirror, f.audit]) {
    if (file === f.audit) fs.writeFileSync(file, "unsafe");
    const alias = path.join(f.root, "alias");
    fs.linkSync(file, alias);
    const before = snapshot(f.root);
    assert.equal(JSON.parse(cli(recovery, [...f.args, "--status"])).canRestore, false);
    assert.equal(cli(recovery, f.restore, 1), "NOT_A_REGULAR_FILE");
    serverCase(f, () => {
      assert.throws(() => recovery.restore(cache, data, "a".repeat(64)), { code: "NOT_A_REGULAR_FILE" });
    });
    assert.deepEqual(snapshot(f.root), before);
    fs.unlinkSync(alias);
  }
});

test("linked cache directories cannot be used for recovery", t => {
  const f = damagedEvent(t);
  const link = path.join(f.root, "linked");
  try { fs.symlinkSync(f.cache, link, process.platform === "win32" ? "junction" : "dir"); }
  catch (err) {
    if (err.code === "EPERM") return t.skip("symlink creation unavailable");
    throw err;
  }
  assert.equal(cli(recovery, ["--cache", link, "--data", f.data, "--restore", f.restore.at(-1)], 1), "UNSAFE_LINK");
  assert.equal(fs.readFileSync(f.primary, "utf8"), "damaged");
});

test("createLocked excludes a competing acquisition during transfer and releases afterward", t => {
  serverCase(fixture(t), async () => {
    const open = fs.openSync;
    let contender;
    fs.openSync = function(file, flags, ...rest) {
      if (flags === "wx" && path.basename(file) === "participants.csv") {
        assert.equal(recovery.isCacheLockedSync(cache), true);
        contender = assert.rejects(recovery.acquireCacheLock(cache), { code: "CACHE_LOCKED" });
      }
      return open(file, flags, ...rest);
    };
    const report = await backup.createLocked(options);
    assert.ok(contender);
    await contender;
    assert.equal(report.event.cacheLocked, false);
    assert.deepEqual(backup.status(options), report.event);
  });
});

test("stopped manifests predating cacheLocked still verify and restore", t => {
  serverCase(fixture(t), () => {
    const report = backup.create(options);
    const file = path.join(out, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(file));
    delete manifest.event.cacheLocked;
    const text = JSON.stringify(manifest);
    const sha256 = require("node:crypto").createHash("sha256").update(text).digest("hex");
    fs.writeFileSync(file, text);
    fs.writeFileSync(path.join(out, "manifest.sha256"), sha256 + "\n");
    assert.deepEqual(backup.verify({ from: out, sha256 }).event, report.event);
    assert.deepEqual(backup.restore({ from: out, sha256, out: path.join(root, "restored") }).event, report.event);
  });
});

test("transfer rejects post-open inode and size changes and releases the lock", t => {
  serverCase(fixture(t), async () => {
    const original = fs.fstatSync;
    for (const key of ["ino", "size"]) {
      fs.fstatSync = fd => {
        const stat = original(fd);
        stat[key] += 100;
        return stat;
      };
      await assert.rejects(backup.createLocked({ ...options, out: out + key }), { code: "SOURCE_CHANGED" });
      assert.equal(recovery.isCacheLockedSync(cache), false);
    }
  });
});

test("Windows transfer retries transient errors only, with a bounded budget", { skip: process.platform !== "win32" }, t => {
  serverCase(fixture(t), () => {
    const open = fs.openSync;
    for (const code of ["EBUSY", "EPERM", "EACCES", "EEXIST", "ENOENT", "persistent"]) {
      let calls = 0;
      fs.openSync = function(file, flags, ...rest) {
        if (flags === "wx" && path.basename(file) === "participants.csv") {
          calls++;
          if (calls === 1 || code === "persistent") {
            throw Object.assign(Error(code), { code: code === "persistent" ? "EBUSY" : code });
          }
        }
        return open(file, flags, ...rest);
      };
      const create = () => backup.create({ ...options, out: out + code });
      if (["EEXIST", "ENOENT", "persistent"].includes(code)) {
        assert.throws(create, { code: code === "persistent" ? "EBUSY" : code });
        assert.equal(calls, code === "persistent" ? 5 : 1);
      } else {
        assert.ok(create().ok);
        assert.equal(calls, 2);
      }
    }
  });
});
