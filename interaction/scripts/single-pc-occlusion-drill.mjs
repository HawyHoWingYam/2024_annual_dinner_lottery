// Run against an idle rehearsal. Do not disable Chromium's native background throttling.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const help = `Windows headed Stage occlusion drill (Node 22+)
  node scripts/single-pc-occlusion-drill.mjs [options]
  --url <origin>             Default http://127.0.0.1:18888
  --duration-sec <seconds>   Default 600 (use 10 for smoke only)
  --switch-interval-sec <s>  Default 60, alternate fullscreen B2/B3 windows
  --browser <path>           Chrome or Edge executable (auto-detected on Windows)
  --out <report.json>        Write a JSON report
  --help                     Show this help

Requires rehearsal mode and an active Studio rig for 600s clearance.
Use an idle rehearsal with a drawable prize and no other primary projection.
The drill locks B1, sends keys and a board click, tests Shift+X, restores and unlocks.
Keep the desktop unlocked. Simulated covers do not replace the six-window AV rehearsal.
Exit 0 = pass, 1 = usage/setup error or incomplete, 2 = failed verification.`;

export function options(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    url: { type: "string", default: "http://127.0.0.1:18888" },
    "duration-sec": { type: "string", default: "600" },
    "switch-interval-sec": { type: "string", default: "60" },
    browser: { type: "string" }, out: { type: "string" }, help: { type: "boolean" }
  } });
  if (values.help) return null;
  const url = new URL(values.url);
  if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.hash ||
      url.username || url.password) throw Error("--url must be an HTTP(S) origin");
  function seconds(key) {
    const n = Number(values[key]);
    if (!Number.isSafeInteger(n) || n <= 0) throw Error("--" + key + " must be a positive integer");
    return n;
  }
  return { origin: url.origin, duration: seconds("duration-sec"), interval: seconds("switch-interval-sec"),
    browser: values.browser, out: values.out };
}

function browserPath() {
  const env = process.env;
  for (const dir of [env.PROGRAMFILES, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean)) {
    for (const app of ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"]) {
      const file = join(dir, app);
      if (existsSync(file)) return file;
    }
  }
  throw Error("Chrome/Edge not found. Supply --browser <path>.");
}

async function connect(endpoint, report) {
  const ws = new WebSocket(endpoint);
  const pending = new Map();
  let seq = 0;
  ws.onmessage = ({ data }) => {
    const { id, method, params, error, result } = JSON.parse(data);
    if (method === "Network.requestWillBeSent") {
      const request = params.request;
      const path = new URL(request.url).pathname;
      if (["/api/draw", "/api/stage/select-prize"].includes(path)) report.blockedAttempts++;
      if (path === "/api/stage/presence" && request.postData?.includes("未收到角色畫面更新")) {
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
    const timer = setTimeout(() => { ws.close(); reject(Error("CDP connection timeout")); }, 8000);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(Error("CDP connection failed")); };
  });
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(Error("CDP disconnected"));
      const id = ++seq;
      const timer = setTimeout(() => finish({ message: "timeout" }), 5000);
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
  const child = spawn(browser || browserPath(), ["--user-data-dir=" + profile, "--remote-debugging-port=0",
    "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
  resources.child = child;
  let failure;
  child.on("error", error => { failure = error; });
  const endpoint = await until(async () => {
    if (failure) throw failure;
    if (child.exitCode !== null) throw Error("Browser exited before CDP became available");
    const file = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
    const [port, path] = file.trim().split(/\r?\n/);
    return path && "ws://127.0.0.1:" + port + path;
  }, "browser debugging port", 20000);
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
  const { launchImpl = launch, coverImpl = cover, pressImpl = press, sleepImpl = sleep,
    isInterrupted = () => false, fetchImpl = fetch } = deps;
  function checkRunning() {
    const signal = isInterrupted();
    if (signal) throw Error("Interrupted by " + signal);
  }
  async function until(probe, description, timeout = 10000) {
    const end = performance.now() + timeout;
    do {
      checkRunning();
      const value = await probe();
      if (value) return value;
      await sleepImpl(150);
    } while (performance.now() < end);
    throw Error("Timed out waiting for " + description);
  }

  const { origin, duration, interval } = config;
  const report = { duration, interval, samples: 0, leaseDrops: 0, renderStalled: 0, blockedAttempts: 0,
    switches: [], visibility: [], panicVerified: false, rigObserved: false, errors: [] };
  async function api(path, body) {
    const response = await fetchImpl(origin + "/api/" + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(4000),
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    if (!response.ok) throw Error(path + " HTTP " + response.status);
    return response.json();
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
    resources.profile = await mkdtemp(join(tmpdir(), "b1-occlusion-"));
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
      await sleepImpl(Math.max(0, start + (tick + 1) * 1000 - performance.now()));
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
        await sleepImpl(1000);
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
              await sleepImpl(150);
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
      await cdp.send("Browser.close").catch(() => {});
      cdp.close();
    }
    if (child?.pid) {
      for (let i = 0; i < 30 && child.exitCode === null && !child.signalCode; i++) await sleepImpl(100);
      if (child.exitCode === null && !child.signalCode) child.kill();
    }
    if (profile) {
      await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
        .catch(error => report.errors.push("Profile cleanup: " + error.message));
    }
  }
  Object.assign(report, computeVerdict(report, { started, duration }));
  if (config.out) await writeFile(config.out, JSON.stringify(report, null, 2) + "\n");
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = options();
    if (!config) console.log(help);
    else {
      let interrupted;
      for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { interrupted = signal; });
      const report = await drill(config, { isInterrupted: () => interrupted });
      for (const error of report.errors) console.error(error);
      if (report.samples) {
        console.log(`samples=${report.samples} leaseDrops=${report.leaseDrops} renderStalled=${report.renderStalled} blockedAttempts=${report.blockedAttempts} panic=${report.panicVerified}`);
      }
      if (report.incompleteReason) console.warn(report.incompleteReason);
      console.log(report.verdict);
      process.exitCode = report.exitCode;
    }
  } catch (error) {
    console.error("SETUP ERROR:", error.message);
    process.exitCode = 1;
  }
}
