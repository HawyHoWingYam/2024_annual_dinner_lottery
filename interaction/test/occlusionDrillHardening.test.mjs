import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { options, drill, dryRun, terminateProcessTree, sanitizeErrorMessage, sanitizeReport,
  assertZeroPii, CDP_CLOSE_TIMEOUT_MS } from "../scripts/single-pc-occlusion-drill.mjs";

const script = fileURLToPath(new URL("../scripts/single-pc-occlusion-drill.mjs", import.meta.url));
function cli(...args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 5000 });
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "drill-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = join(dir, "fake.exe"), out = join(dir, "result.json");
  await writeFile(browser, "fixture");
  return { dir, browser, out };
}

test("help bypasses parsing and setup, JSON usage errors remain parseable", () => {
  const args = ["--bad", "--url", "invalid", "--help"];
  assert.equal(options(args), null);
  const help = cli(...args);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--dry-run/);
  const bad = cli("--json", "--duration-sec", "1.2");
  assert.equal(bad.status, 1);
  assert.equal(bad.stderr, "");
  assert.equal(JSON.parse(bad.stdout).verdict, "SETUP ERROR");
});

test("only literal HTTP(S) loopback origins pass", () => {
  for (const host of ["127.0.0.1", "LOCALHOST", "[::1]"]) {
    assert.equal(options(["--url", "https://" + host + ":8181/"]).origin, "https://" + host.toLowerCase() + ":8181");
  }
  for (const url of ["http://192.168.1.5:18888", "https://example.com", "http://localhost/path",
    "http://localhost?q", "http://localhost#x", "http://a:b@localhost", "ftp://localhost",
    "http://local\thost", "http://localhost ", "http://127.1"]) assert.throws(() => options(["--url", url]));
});

test("strict bounded integers, paths and flags", () => {
  for (const [flag, max, valid] of [["--duration-sec", 7200, [1, 10, 600, 7200]],
    ["--switch-interval-sec", 600, [1, 60, 600]]]) {
    for (const value of ["0", "-1", "1.5", "0x10", "+60", "1e2", " 10 ", "01", String(max + 1)])
      assert.throws(() => options([flag, value]));
    for (const value of valid) assert.doesNotThrow(() => options([flag, String(value)]));
  }
  for (const flag of ["--browser", "--out"]) {
    for (const value of ["", " ", "x\0", "x\n", "\rx", "x".repeat(501)]) assert.throws(() => options([flag, value]));
  }
  for (const key of ["dryRun", "json"]) {
    assert.equal(options([])[key], false);
    assert.equal(options(["--dry-run", "--json"])[key], true);
  }
});

test("dry-run and JSON CLI only inspect files", async t => {
  const { dir, browser, out } = await fixture(t);
  const args = ["--dry-run", "--json", "--browser", browser, "--out", out];
  const config = options(args);
  let calls = 0;
  const unexpected = () => { calls++; throw Error("unexpected"); };
  const report = await drill(config, { fetchImpl: unexpected, launchImpl: unexpected,
    mkdtempImpl: unexpected, rmImpl: unexpected });
  assert.equal(calls, 0);
  assert.equal(report.exitCode, 0);
  assert.equal(report.browserKind, "custom");
  assert.equal(report.outConfigured, true);
  assert.equal(report.outWritten, false);
  assert.equal(report.mutationsPerformed, false);
  const result = cli(...args);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), report);
  assert.ok(!result.stdout.includes("fake.exe"));
  assertZeroPii(result.stdout);
  for (const overrides of [{ browser: dir }, { browser: out }, { out: dir }]) {
    const failed = dryRun({ ...config, ...overrides });
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.mutationsPerformed, false);
  }
  assert.equal(dryRun(options([]), { existsImpl: () => false }).browserFound, false);
  const missing = cli("--dry-run", "--json", "--browser", out);
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).verdict, "DRY-RUN SETUP ERROR");
  assert.deepEqual(await readdir(dir), ["fake.exe"]);
});

test("termination waits for exit, handles Windows taskkill status and escalates on Linux", async () => {
  const calls = [];
  const child = { pid: 42, exitCode: 0, kill(signal) { calls.push(signal); } };
  const deps = { platform: "win32", graceMs: 100, taskkillTimeoutMs: 777,
    sleepImpl(ms) { calls.push(ms); },
    execFileImpl(cmd, args, opts, done) { calls.push([cmd, args, opts]); done(); } };
  assert.deepEqual(await terminateProcessTree(child, deps), { terminated: true, method: "exited" });
  assert.deepEqual(calls, []);
  child.exitCode = null;
  await terminateProcessTree(child, deps);
  assert.deepEqual(calls.splice(0), [100, ["taskkill.exe", ["/PID", "42", "/T", "/F"],
    { windowsHide: true, timeout: 777 }]]);
  deps.graceMs = 0;
  deps.execFileImpl = async () => { throw Object.assign(Error(), { code: 128 }); };
  assert.equal((await terminateProcessTree(child, deps)).terminated, true);
  assert.deepEqual(calls, []);
  deps.execFileImpl = async () => { throw Error(); };
  await terminateProcessTree(child, deps);
  assert.deepEqual(calls.splice(0), [undefined]);
  await terminateProcessTree(child, { ...deps, platform: "linux" });
  assert.deepEqual(calls, ["SIGTERM", 200, "SIGKILL"]);
});

const pathError = "EBUSY C:\\Users\\alice\\AppData\\Local\\Temp\\profile";
test("reports allowlist scalar and event data and redact sensitive errors", () => {
  const msg = pathError + " C:/Users/dave/file /Users/bob/x /home/carol/y Bearer secret123 " +
    "http://user:pass@127.0.0.1 FFT-123 SPT-456 GST-789\0\n";
  const safe = sanitizeErrorMessage(msg);
  assert.doesNotMatch(safe, /alice|dave|bob|carol|secret123|user:pass|123|456|789|\0|\n/);
  assert.match(safe, /Bearer <redacted>/);
  assert.equal(sanitizeErrorMessage("x".repeat(400)).length, 300);
  const events = Array.from({ length: 600 }, (_, at) => ({ at, hidden: true, window: "B2", cookie: "raw" }));
  const report = sanitizeReport({ participantId: "raw", extra: "raw", recordsAfter: { secret: "raw" },
    switches: events, visibility: events, errors: Array(60).fill(msg) });
  assert.equal(report.errors.length, 50);
  assert.equal(report.errors[0], safe);
  assert.equal(report.switches.length, 500);
  assert.deepEqual(report.switches[0], { at: 100, window: "B2" });
  assert.equal(report.visibility.length, 200);
  assert.deepEqual(report.visibility[0], { at: 400, hidden: true });
  assert.doesNotMatch(JSON.stringify(report), /raw/);
  assertZeroPii(JSON.stringify(report));
  for (const value of [pathError, "/home/carol", "FFT-123", { authorization: "x" }])
    assert.throws(() => assertZeroPii(JSON.stringify(value)));
});

function rehearsal() {
  const state = { director: { rehearsal: true, live: "off", stage: { connected: false } },
    serverEpoch: 1, records: [], drawKeyLocked: false, nextPrize: {}, stageMode: "lottery", avatar: { enabled: true } };
  return { state, fetchImpl: () => Response.json(state) };
}

test("the default wait handles an abort during polling", { timeout: 2000 }, async () => {
  const controller = new AbortController();
  const report = await drill(options([]), { ...rehearsal(), abortSignal: controller.signal,
    launchImpl(_, dir, report, resources, until) {
      setImmediate(() => controller.abort("SIGINT"));
      return until(() => false, "probe");
    } });
  assert.match(report.errors[0], /Interrupted by SIGINT/);
});

test("until checks interruption after sleeping and expires at its deadline", async () => {
  for (const interrupt of [false, true]) {
    let signal;
    const report = await drill(options([]), { ...rehearsal(), isInterrupted: () => signal,
      sleepImpl() { if (interrupt) signal = "SIGTERM"; },
      launchImpl: (_, __, ___, ____, until) => until(() => false, "probe", interrupt ? 10000 : 0) });
    assert.match(report.errors[0], interrupt ? /SIGTERM/ : /Timed out waiting for probe/);
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(signal + " bounds hung cleanup before browser and profile teardown", { timeout: 3000 }, async () => {
    const { state } = rehearsal();
    const events = [];
    let interrupted, profile;
    const page = { call() {}, front() {}, window: () => ({ bounds: { windowState: "fullscreen" } }),
      evaluate: expr => expr.includes("...window.drill") ?
        { primary: true, locked: true, drops: 0, keys: ["Space", "Enter", "ArrowRight", "KeyD"] } : true };
    const report = await drill({ ...options([]), duration: 0 }, {
      isInterrupted: () => interrupted, cleanupBudgetMs: 60, requestTimeoutMs: 5000,
      launchImpl(_, dir, report, resources) {
        profile = dir;
        resources.child = { pid: 42 };
        resources.cdp = { send(method, params, session, ms) { events.push([method, ms]); },
          close() { events.push("close"); } };
        state.director.stage = { connected: true, lastSeen: Date.now() };
        return page;
      },
      coverImpl: () => page,
      pressImpl(_, key) {
        if (key !== "KeyX") return;
        state.avatar.enabled = false;
        state.director.panicRevision = 2;
        interrupted = signal;
      },
      fetchImpl(_, req) {
        if (!req.body) return Response.json(state);
        const body = JSON.parse(req.body);
        if (body.action === "restore" && signal === "SIGTERM") return Response.json({ state: { avatar: { enabled: true } } });
        if (!body.locked) {
          events.push(body.action);
          return new Promise(() => {});
        }
        state.drawKeyLocked = true;
        return Response.json({ ok: true, state, drawKeyLocked: true });
      },
      terminateChildImpl(child) { events.push([child.pid, existsSync(profile)]); }
    });
    assert.match(report.errors[0], new RegExp(signal));
    assert.match(report.errors.join(), /Cleanup budget/);
    assert.equal(events[0], signal === "SIGINT" ? "restore" : "set-draw-key-lock");
    assert.deepEqual(events.slice(-3), [["Browser.close", CDP_CLOSE_TIMEOUT_MS], "close", [42, true]]);
    assert.equal(existsSync(profile), false);
  });
}

test("atomic reports redact profile failures and refuse directories and links", async t => {
  const { dir, browser, out } = await fixture(t);
  const deps = { ...rehearsal(), launchImpl() { throw Error("launch failed"); },
    async rmImpl(profile, opts) { await rm(profile, opts); throw Error(pathError); } };
  const config = { ...options([]), out, browser };
  await writeFile(out, "old");
  const report = await drill(config, deps);
  assert.equal(report.outWritten, true);
  assert.match(report.errors.join(), /Profile cleanup: EBUSY <redacted-path>/);
  const text = await readFile(out, "utf8");
  assertZeroPii(text);
  assert.equal(text, JSON.stringify(report, null, 2) + "\n");
  const link = join(dir, "link");
  await symlink(dir, link, "junction");
  for (const target of [dir, link]) {
    assert.equal(dryRun({ ...config, out: target }).exitCode, 1);
    const failed = await drill({ ...config, out: target }, deps);
    assert.equal(failed.outWritten, false);
    assert.match(failed.errors.join(), /directory or symlink/);
  }
  assert.deepEqual((await readdir(dir)).sort(), ["fake.exe", "link", "result.json"]);
});
