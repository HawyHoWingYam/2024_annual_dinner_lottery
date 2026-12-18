// Run against an idle rehearsal. Do not disable Chromium's native background throttling.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm, open, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

export const MAX_DURATION_SEC = 7200, MAX_INTERVAL_SEC = 600;
export const API_TIMEOUT_MS = 4000, CDP_CONNECT_TIMEOUT_MS = 8000, CDP_CALL_TIMEOUT_MS = 5000,
  CDP_CLOSE_TIMEOUT_MS = 1500, LAUNCH_PORT_TIMEOUT_MS = 20000, CLEANUP_BUDGET_MS = 15000;

const help = `Windows headed Stage occlusion drill (Node 22+)
  node scripts/single-pc-occlusion-drill.mjs [options]
  --url <origin>             Loopback only, default http://127.0.0.1:18888
  --duration-sec <seconds>   1..7200, default 600 (use 10 for smoke only)
  --switch-interval-sec <s>  1..600, default 60, alternate fullscreen B2/B3 windows
  --dry-run                  Check browser and output without network, launch or writes
  --json                     Print only the JSON report to stdout
  --browser <path>           Chrome or Edge executable (auto-detected on Windows)
  --out <report.json>        Write a JSON report
  --help                     Show this help

Requires rehearsal mode and an active Studio rig for 600s clearance.
Use an idle rehearsal with a drawable prize and no other primary projection.
The drill locks B1, sends keys and a board click, tests Shift+X, restores and unlocks.
Keep the desktop unlocked. Simulated covers do not replace the six-window AV rehearsal.
Exit 0 = pass, 1 = usage/setup error or incomplete, 2 = failed verification.`;

export function options(args = process.argv.slice(2)) {
  if (args.includes("--help")) return null;
  const { values } = parseArgs({ args, options: {
    "dry-run": { type: "boolean", default: false }, json: { type: "boolean", default: false },
    url: { type: "string", default: "http://127.0.0.1:18888" },
    "duration-sec": { type: "string", default: "600" },
    "switch-interval-sec": { type: "string", default: "60" },
    browser: { type: "string" }, out: { type: "string" }, help: { type: "boolean" }
  } });
  const origin = loopbackOrigin(values.url);
  function seconds(key, max) {
    if (!/^[1-9]\d*$/.test(values[key]) || Number(values[key]) > max)
      throw Error("--" + key + " must be a positive integer up to " + max);
    return Number(values[key]);
  }
  for (const key of ["browser", "out"]) {
    const value = values[key];
    if (value === undefined) continue;
    if (!value.trim() || value.length > 500 || /[\0\r\n]/.test(value)) throw Error("Invalid --" + key);
    values[key] = value.trim();
  }
  return { origin, duration: seconds("duration-sec", MAX_DURATION_SEC),
    interval: seconds("switch-interval-sec", MAX_INTERVAL_SEC),
    browser: values.browser, out: values.out, dryRun: values["dry-run"], json: values.json };
}

function loopbackOrigin(value) {
  if (/[\0-\x1f\x7f\s]/.test(value) || !/^https?:\/\/[^\\/?#@]+\/?$/i.test(value) || !URL.canParse(value))
    throw Error("--url must be an HTTP(S) origin");
  const url = new URL(value);
  if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname.toLowerCase()) ||
      !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/i.test(value))
    throw Error("--url must target a loopback origin (127.0.0.1, localhost, or [::1])");
  return url.origin;
}

export function resolveBrowser(explicitBrowser, { statImpl = statSync, existsImpl } = {}) {
  function available(file) {
    try { return (!existsImpl || existsImpl(file)) && statImpl(file).isFile(); }
    catch { return false; }
  }
  if (explicitBrowser) {
    if (available(explicitBrowser)) return explicitBrowser;
    throw Error("--browser is missing or not a regular file");
  }
  const env = process.env;
  for (const dir of [env.PROGRAMFILES, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean)) {
    for (const app of ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"]) {
      const file = join(dir, app);
      if (available(file)) return file;
    }
  }
  throw Error("Chrome/Edge not found. Supply --browser <path>.");
}

const userPath = /(?:[a-z]:)?[\\/](?:Users|home)[\\/][^\s'"]+/gi;
const internalId = /(?:FFT|SPT|GST)-[a-z0-9_-]+/gi;

export function sanitizeErrorMessage(msg) {
  return String(msg).replace(/[\0-\x1f\x7f]/g, "")
    .replace(/:\/\/[^/\s@]+@/g, "://<redacted>@")
    .replace(/Bearer\s+\S+/gi, "Bearer <redacted>")
    .replace(userPath, "<redacted-path>").replace(internalId, "<redacted-id>").slice(0, 300);
}

export function assertZeroPii(text) {
  if (text.replaceAll("\\\\", "\\").search(userPath) >= 0 || text.search(internalId) >= 0 ||
      /"(?:participantId|department|ticketNo|secret|token|password|authorization|cookie)"\s*:/i.test(text))
    throw Error("Unsafe report content");
}

export function sanitizeReport(raw) {
  const clean = { schemaVersion: 1, mode: raw.dryRun || raw.mode === "dry-run" ? "dry-run" : "drill" };
  for (const key of ["duration", "interval", "samples", "leaseDrops", "renderStalled", "blockedAttempts",
    "recordsBefore", "recordsAfter", "elapsedSec", "exitCode"]) {
    if (Number.isFinite(raw[key])) clean[key] = raw[key];
  }
  for (const key of ["panicVerified", "rigObserved", "dryRun", "browserFound", "outConfigured",
    "outWritten", "mutationsPerformed"]) {
    if (typeof raw[key] === "boolean") clean[key] = raw[key];
  }
  for (const key of ["timestamp", "origin", "incompleteReason", "verdict"]) {
    if (typeof raw[key] === "string") clean[key] = sanitizeErrorMessage(raw[key]);
  }
  if (["chrome", "edge", "custom", "none"].includes(raw.browserKind)) clean.browserKind = raw.browserKind;
  if (Array.isArray(raw.switches)) clean.switches = raw.switches.slice(-500)
    .filter(item => Number.isFinite(item?.at) && typeof item.window === "string")
    .map(({ at, window }) => ({ at, window: sanitizeErrorMessage(window) }));
  if (Array.isArray(raw.visibility)) clean.visibility = raw.visibility.slice(-200)
    .filter(item => Number.isFinite(item?.at) && typeof item.hidden === "boolean")
    .map(({ at, hidden }) => ({ at, hidden }));
  clean.errors = Array.isArray(raw.errors) ? raw.errors.slice(0, 50).map(sanitizeErrorMessage) : [];
  assertZeroPii(JSON.stringify(clean));
  return clean;
}

function checkOutput(out, lstat = lstatSync) {
  let entry;
  try { entry = lstat(out); }
  catch (error) {
    if (error.code === "ENOENT") return;
    throw Error("Cannot inspect --out");
  }
  if (entry.isSymbolicLink() || entry.isDirectory()) throw Error("--out cannot be a directory or symlink");
}

async function writeReport(out, report) {
  checkOutput(out);
  const temp = out + "." + randomUUID() + ".tmp";
  const handle = await open(temp, "wx", 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(report, null, 2) + "\n"); }
    finally { await handle.close(); }
    await rename(temp, out);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export function dryRun({ origin, duration, interval, browser, out }, deps = {}) {
  const errors = [];
  let browserKind = "none";
  try {
    const name = resolveBrowser(browser, deps).split(/[\\/]/).pop().toLowerCase();
    browserKind = /^chrome(?:\.exe)?$/.test(name) ? "chrome" :
      /^msedge(?:\.exe)?$/.test(name) ? "edge" : "custom";
  } catch (error) { errors.push(error.message); }
  if (out) {
    try { checkOutput(out, deps.lstatImpl); }
    catch (error) { errors.push(error.message); }
  }
  return sanitizeReport({ dryRun: true, mutationsPerformed: false, origin, duration, interval,
    browserFound: browserKind !== "none", browserKind, outConfigured: Boolean(out), outWritten: false,
    errors, exitCode: errors.length ? 1 : 0,
    verdict: errors.length ? "DRY-RUN SETUP ERROR" : "DRY-RUN PASS (No Network, Browser, or File Mutations)" });
}

export async function terminateProcessTree(child, { platform = process.platform, execFileImpl = execFile,
  sleepImpl = sleep, graceMs = 3000, taskkillTimeoutMs = 5000 } = {}) {
  const exited = () => child.exitCode !== null || child.signalCode;
  if (!child || exited()) return { terminated: true, method: "exited" };
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) return { terminated: false, method: "invalid-pid" };
  for (let left = graceMs; left > 0 && !exited(); left -= 100) await sleepImpl(Math.min(left, 100));
  if (exited()) return { terminated: true, method: "exited" };
  if (platform === "win32") {
    try {
      await new Promise((resolve, reject) => {
        const result = execFileImpl("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true, timeout: taskkillTimeoutMs }, error => error ? reject(error) : resolve());
        result?.then?.(resolve, reject);
      });
      return { terminated: true, method: "taskkill" };
    } catch (error) {
      if (error.code === 128 || exited()) return { terminated: true, method: "exited" };
      try { child.kill(); } catch {}
      return { terminated: Boolean(exited() || child.killed), method: "kill" };
    }
  }
  try { child.kill("SIGTERM"); } catch {}
  if (!exited()) await sleepImpl(200);
  if (exited()) return { terminated: true, method: "SIGTERM" };
  try { child.kill("SIGKILL"); } catch {}
  return { terminated: Boolean(exited() || child.killed), method: "SIGKILL" };
}

async function connect(endpoint, report) {
  const ws = new WebSocket(endpoint);
  const pending = new Map();
  let seq = 0;
  ws.onmessage = ({ data }) => {
    let frame;
    try { frame = JSON.parse(data); } catch { return; }
    const { id, method, params, error, result } = frame ?? {};
    if (method === "Network.requestWillBeSent") {
      const request = params?.request;
      if (typeof request?.url !== "string" || !/^https?:/i.test(request.url)) return;
      let path;
      try { path = new URL(request.url).pathname; } catch { return; }
      if (["/api/draw", "/api/stage/select-prize"].includes(path)) report.blockedAttempts++;
      if (path === "/api/stage/presence" && typeof request.postData === "string" &&
          request.postData.includes("未收到角色畫面更新")) {
        report.renderStalled++;
      }
    }
    const job = pending.get(id);
    if (job) job(error, result);
  };
  ws.onclose = () => {
    for (const job of pending.values()) job({ message: "Browser disconnected" });
  };
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(Error("CDP connection timeout")); }, CDP_CONNECT_TIMEOUT_MS).unref();
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(Error("CDP connection failed")); };
  });
  function send(method, params = {}, sessionId, timeoutMs = CDP_CALL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(Error("CDP disconnected"));
      const id = ++seq;
      const timer = setTimeout(() => finish({ message: "timeout" }), timeoutMs).unref();
      function finish(error, result) {
        clearTimeout(timer);
        pending.delete(id);
        if (error) reject(Error(method + ": " + error.message));
        else resolve(result);
      }
      pending.set(id, finish);
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  async function page(targetId) {
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);
    const evaluate = async expression => {
      const { result, exceptionDetails } = await call("Runtime.evaluate", { expression, returnByValue: true });
      if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    };
    const window = () => send("Browser.getWindowForTarget", { targetId });
    const { windowId } = await window();
    const bounds = bounds => send("Browser.setWindowBounds", { windowId, bounds });
    return { call, evaluate, window, bounds, front: () => call("Page.bringToFront") };
  }
  return { send, page, close: () => ws.close() };
}

async function launch(browser, profile, report, resources, until) {
  const child = spawn(resolveBrowser(browser), ["--user-data-dir=" + profile, "--remote-debugging-port=0",
    "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
  resources.child = child;
  let failure;
  child.on("error", error => { failure = error; });
  const endpoint = await until(async () => {
    if (failure) throw failure;
    if (child.exitCode !== null) throw Error("Browser exited before CDP became available");
    const file = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
    const [port, path] = file.split(/\r?\n/);
    if (/^[1-9]\d*$/.test(port) && Number(port) <= 65535 && path?.startsWith("/devtools/"))
      return "ws://127.0.0.1:" + port + path;
  }, "browser debugging port", LAUNCH_PORT_TIMEOUT_MS);
  const cdp = resources.cdp = await connect(endpoint, report);
  const target = await until(async () => (await cdp.send("Target.getTargets")).targetInfos
    .find(t => t.type === "page" && t.url === "about:blank"), "startup page");
  const stage = await cdp.page(target.targetId);
  await stage.call("Network.enable");
  // A broken Stage must fail the drill without submitting a real draw to the server.
  await stage.call("Network.setBlockedURLs", { urls: ["*/api/draw*", "*/api/stage/select-prize*"] });
  await stage.bounds({ windowState: "normal" });
  await stage.bounds({ left: 60, top: 60, width: 960, height: 640 });
  return stage;
}

async function cover(cdp, name, color) {
  const html = `<body style="display:grid;place-items:center;background:${color};color:white;font:10vw system-ui">${name}</body>`;
  const { targetId } = await cdp.send("Target.createTarget", {
    newWindow: true, url: "data:text/html," + encodeURIComponent(html)
  });
  const page = await cdp.page(targetId);
  await page.bounds({ windowState: "normal" });
  await page.bounds({ left: 60, top: 60, width: 960, height: 640 });
  await page.bounds({ windowState: "fullscreen" });
  return page;
}

async function press(stage, code, key, windowsVirtualKeyCode, modifiers = 0) {
  for (const type of ["rawKeyDown", "keyUp"]) {
    await stage.call("Input.dispatchKeyEvent", { type, code, key, windowsVirtualKeyCode, modifiers });
  }
}

// Capture short losses between samples, even if the page becomes primary again.
function installProbe() {
  const root = document.documentElement;
  const probe = window.drill = { drops: 0, keys: [], visibility: [] };
  const record = () => probe.visibility.push({ at: Date.now(), hidden: document.hidden });
  document.addEventListener("visibilitychange", record);
  record();
  new MutationObserver(changes => {
    probe.drops += changes.filter(change => change.oldValue === "true").length;
  }).observe(root, { attributeFilter: ["data-stage-primary"], attributeOldValue: true });
  window.addEventListener("keydown", event => {
    if (event.defaultPrevented) probe.keys.push(event.code);
  });
}

export function computeVerdict(report, { started, duration }) {
  if (report.errors.length) return started
    ? { exitCode: 2, verdict: "FAIL (Promote 2 PCs + AV Switcher)" }
    : { exitCode: 1, verdict: "SETUP ERROR" };
  if (!report.rigObserved) {
    report.incompleteReason = "No active Studio rig observed; render watchdog coverage unverified";
    return { exitCode: 1, verdict: "INCOMPLETE (No Active Studio Rig — 1 PC Not Cleared)" };
  }
  if (duration < 600) return { exitCode: 0, verdict: "SMOKE PASS (Short Run — Repeat 600s for 1 PC Clearance)" };
  return { exitCode: 0, verdict: "PASS (1 PC Cleared)" };
}

export async function drill(config, deps = {}) {
  if (config.dryRun === true) return dryRun(config, deps);
  const { launchImpl = launch, coverImpl = cover, pressImpl = press, sleepImpl = sleep,
    terminateChildImpl = terminateProcessTree, mkdtempImpl = mkdtemp, rmImpl = rm, abortSignal,
    isInterrupted = () => false, fetchImpl = fetch } = deps;
  function checkRunning() {
    const signal = isInterrupted() || (abortSignal?.aborted && (abortSignal.reason || "signal"));
    if (signal) throw Error("Interrupted by " + signal);
  }
  async function wait(ms) {
    checkRunning();
    try {
      if (abortSignal && sleepImpl === sleep) await sleep(ms, undefined, { signal: abortSignal });
      else await sleepImpl(ms);
    } finally { checkRunning(); }
  }
  async function until(probe, description, timeout = 10000) {
    const end = performance.now() + timeout;
    do {
      checkRunning();
      const value = await probe();
      checkRunning();
      if (value) return value;
      await wait(Math.min(150, Math.max(0, end - performance.now())));
    } while (performance.now() < end);
    throw Error("Timed out waiting for " + description);
  }

  const { origin, duration, interval } = config;
  const report = { origin, timestamp: new Date().toISOString(), dryRun: false,
    outConfigured: Boolean(config.out), outWritten: false,
    duration, interval, samples: 0, leaseDrops: 0, renderStalled: 0, blockedAttempts: 0,
    switches: [], visibility: [], panicVerified: false, rigObserved: false, errors: [] };
  const requestMs = Number.isFinite(deps.requestTimeoutMs)
    ? Math.max(100, Math.min(15000, deps.requestTimeoutMs)) : API_TIMEOUT_MS;
  let cleanupEnd = Infinity;
  async function bounded(operation, limit, description) {
    const remaining = cleanupEnd - performance.now();
    if (remaining <= 0) throw Error("Cleanup budget exhausted");
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(Error(remaining <= limit ? "Cleanup budget exhausted" : description + " timeout"));
        controller.abort();
      }, Math.min(remaining, limit));
    });
    try { return await Promise.race([operation(controller.signal), timeout]); }
    finally { clearTimeout(timer); }
  }
  function api(path, body) {
    return bounded(async signal => {
      const response = await fetchImpl(origin + "/api/" + path, {
        method: body ? "POST" : "GET", redirect: "error", signal,
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      if (!response.ok) throw Error(path + " HTTP " + response.status);
      return response.json();
    }, requestMs, path);
  }
  const admin = () => api("admin/state");
  const control = body => api("admin/avatar/control", body);
  async function lock(locked) {
    const result = await control({ action: "set-draw-key-lock", locked });
    if (!result.ok || result.drawKeyLocked !== locked || result.state?.drawKeyLocked !== locked) {
      throw Error("Lock state not confirmed");
    }
  }

  const resources = {};
  let baselineEpoch, baselinePanicRevision;
  let panicSent = false;
  let started = false, unlock = false, restoreRevision;
  try {
    const [baseline, view] = await Promise.all([admin(), api("stage/state")]);
    if (!baseline?.director?.rehearsal) {
      throw Error("Refusing to run against non-rehearsal server (baseline.director.rehearsal is required)");
    }
    if (baseline.serverEpoch == null) throw Error("Missing baseline serverEpoch");
    baselineEpoch = baseline.serverEpoch;
    baselinePanicRevision = baseline.director?.panicRevision ?? null;
    if (baseline.director.stage.connected || baseline.drawKeyLocked !== false || view.drawKeyLocked !== false ||
        !view.nextPrize || view.stageMode !== "lottery" || view.drawBlocked || view.video?.active ||
        !view.avatar?.enabled || baseline.director.active || baseline.director.live !== "off") {
      throw Error("Expected idle, unlocked, draw-ready rehearsal with no primary projection");
    }
    report.recordsBefore = baseline.records.length;
    resources.profile = await mkdtempImpl(join(tmpdir(), "b1-occlusion-"));
    const stage = await launchImpl(config.browser, resources.profile, report, resources, until);
    await stage.call("Page.navigate", { url: origin + "/" });
    await until(() => stage.evaluate('document.documentElement.dataset.stagePrimary === "true"'), "B1 primary lease");
    await stage.evaluate("(" + installProbe.toString() + ")()");
    started = true;
    unlock = true;
    await lock(true);
    await until(() => stage.evaluate('document.querySelector("#stageKeyLockBadge")?.hidden === false'), "B1 lock badge");

    async function sample() {
      const [state, page] = await Promise.all([admin(), stage.evaluate(`({
        ...window.drill, primary: document.documentElement.dataset.stagePrimary === "true",
        focused: document.hasFocus(), locked: document.querySelector("#stageKeyLockBadge")?.hidden === false
      })`)]);
      const lease = state.director.stage;
      report.samples++;
      report.recordsAfter = state.records.length;
      report.visibility = page.visibility;
      report.rigObserved ||= Boolean(lease.rigReady);
      if (!page.primary || !lease.connected || !lease.lastSeen || Date.now() - lease.lastSeen > 5200 ||
          page.drops !== 0) report.leaseDrops++;
      if (!report.renderStalled && (lease.renderStalled || /renderStalled|未收到角色畫面更新/.test(lease.warning))) {
        report.renderStalled++;
      }
      if (report.leaseDrops || report.renderStalled) throw Error("Lost B1 lease or renderer");
      if (!page.locked || !state.drawKeyLocked || !state.director.rehearsal || state.serverEpoch !== baselineEpoch) {
        throw Error("Stage restarted or lost its lock");
      }
      if (report.blockedAttempts || report.recordsAfter !== report.recordsBefore ||
          state.nextRoundId !== baseline.nextRoundId || state.selectedPrizeId !== baseline.selectedPrizeId ||
          state.version !== baseline.version) throw Error("Draw or prize switch attempted, or lottery changed");
      return page;
    }

    await sample();
    await pressImpl(stage, "Space", " ", 32);
    await pressImpl(stage, "Enter", "Enter", 13);
    await pressImpl(stage, "ArrowRight", "ArrowRight", 39);
    await pressImpl(stage, "KeyD", "D", 68, 8);
    await stage.evaluate('document.querySelector("#stagePrizeBoard").click()');
    const { keys } = await sample();
    if (!["Space", "Enter", "ArrowRight", "KeyD"].every(code => keys.includes(code))) {
      throw Error("B1 did not swallow every controlled key");
    }

    const covers = [await coverImpl(resources.cdp, "B2", "#163454"), await coverImpl(resources.cdp, "B3", "#502441")];
    const start = performance.now();
    let current, nextSwitch = 0;
    for (let tick = 0; ; tick++) {
      checkRunning();
      const elapsed = performance.now() - start;
      if (!current || (elapsed >= nextSwitch && elapsed < duration * 1000)) {
        current = covers[report.switches.length % 2];
        await current.front();
        await until(() => current.evaluate("document.hasFocus()"), "foreground cover", 2500);
        report.switches.push({ at: Date.now(), window: current === covers[0] ? "B2" : "B3" });
        nextSwitch += interval * 1000;
      }
      const [page, foreground, background, focused] = await Promise.all([
        sample(), current.window(), stage.window(), current.evaluate("document.hasFocus()")
      ]);
      const a = foreground.bounds, b = background.bounds;
      if (!focused || page.focused || a.windowState !== "fullscreen" || b.windowState === "minimized" ||
          a.left > b.left || a.top > b.top || a.left + a.width < b.left + b.width ||
          a.top + a.height < b.top + b.height) throw Error("B1 is not fully covered");
      if (elapsed >= duration * 1000) break;
      await wait(Math.max(0, start + (tick + 1) * 1000 - performance.now()));
    }
    report.elapsedSec = (performance.now() - start) / 1000;

    await stage.front();
    await until(() => stage.evaluate("document.hasFocus() && !document.hidden"), "B1 visible again");
    await sample();
    // The 4.5 s Studio watchdog pauses while hidden and resets on visibilitychange.
    // Let it run after uncovering B1 before panic tears down the renderer.
    if (report.rigObserved) {
      for (let i = 0; i < 6; i++) {
        checkRunning();
        await wait(1000);
        await sample();
      }
    }
    checkRunning();
    panicSent = true;
    await pressImpl(stage, "KeyX", "X", 88, 8);
    restoreRevision = await until(async () => {
      const state = await admin();
      return state.drawKeyLocked && !state.avatar.enabled && state.director.panicRevision;
    }, "Shift+X panic while locked");
    report.panicVerified = true;
    await sample();
  } catch (error) {
    report.errors.push(error.message);
  } finally {
    if (restoreRevision || panicSent || unlock) {
      cleanupEnd = performance.now() + Math.min(CLEANUP_BUDGET_MS, deps.cleanupBudgetMs ?? CLEANUP_BUDGET_MS);
      let changed = false;
      async function readSameRehearsalEpoch() {
        const state = await admin();
        if (!state?.director?.rehearsal || state.serverEpoch !== baselineEpoch) {
          changed = true;
          throw Error("Skipped cleanup: server restarted or left rehearsal mode (serverEpoch mismatch)");
        }
        return state;
      }
      if (restoreRevision || panicSent) {
        try {
          let latest = await readSameRehearsalEpoch();
          if (!restoreRevision) {
            // A signal can arrive before Stage's panic POST completes.
            for (let i = 0; i < 5 && latest.avatar?.enabled !== false; i++) {
              await bounded(() => sleepImpl(150), CLEANUP_BUDGET_MS, "Panic wait");
              latest = await readSameRehearsalEpoch();
            }
            const rev = latest.director?.panicRevision;
            if (latest.avatar?.enabled === false && rev && rev !== baselinePanicRevision) {
              restoreRevision = rev;
            }
          }
          if (restoreRevision) {
            const result = await control({ action: "restore", panicRevision: restoreRevision });
            if (!result.state?.avatar?.enabled) throw Error("Restore not confirmed");
          }
        } catch (error) { report.errors.push(error.message); }
      }
      for (let attempt = 1; unlock && !changed && attempt <= 3; attempt++) {
        try {
          await readSameRehearsalEpoch();
          await lock(false);
          break;
        } catch (error) {
          if (changed) report.errors.push(error.message);
          else if (attempt === 3) report.errors.push("Verify unlock in A1: " + error.message);
        }
      }
    }
    const { cdp, child, profile } = resources;
    if (cdp) {
      try { await cdp.send("Browser.close", {}, undefined, CDP_CLOSE_TIMEOUT_MS); } catch {}
      try { cdp.close(); } catch {}
    }
    if (child?.pid) {
      try {
        const result = await terminateChildImpl(child, deps);
        if (result?.terminated === false) report.errors.push("Browser cleanup: termination failed");
      } catch (error) { report.errors.push("Browser cleanup: " + error.message); }
    }
    if (profile) {
      try { await rmImpl(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); }
      catch (error) { report.errors.push("Profile cleanup: " + error.message); }
    }
  }
  Object.assign(report, computeVerdict(report, { started, duration }));
  if (config.out) {
    const clean = sanitizeReport({ ...report, outWritten: true });
    try { await writeReport(config.out, clean); return clean; }
    catch (error) {
      report.errors.push("Report write: " + error.message);
      Object.assign(report, computeVerdict(report, { started, duration }));
    }
  }
  return sanitizeReport(report);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes("--help")) console.log(help);
  else {
    let report, interrupted;
    const controller = new AbortController();
    const signals = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
    function interrupt(signal) {
      interrupted = signal;
      controller.abort(signal);
    }
    try {
      const config = options(args);
      for (const signal of signals) process.on(signal, interrupt);
      report = await drill(config, { isInterrupted: () => interrupted, abortSignal: controller.signal });
    } catch (error) {
      report = sanitizeReport({ dryRun: args.includes("--dry-run"), exitCode: 1, verdict: "SETUP ERROR",
        errors: [error.code?.startsWith("ERR_PARSE_ARGS") ? "Invalid arguments. See --help." : error.message] });
    } finally {
      for (const signal of signals) process.off(signal, interrupt);
    }
    if (args.includes("--json")) console.log(JSON.stringify(report, null, 2));
    else {
      for (const error of report.errors) console.error(error);
      if (report.samples) {
        console.log(`samples=${report.samples} leaseDrops=${report.leaseDrops} renderStalled=${report.renderStalled} blockedAttempts=${report.blockedAttempts} panic=${report.panicVerified}`);
      }
      if (report.incompleteReason) console.warn(report.incompleteReason);
      console.log(report.verdict);
    }
    process.exitCode = report.exitCode;
  }
}
