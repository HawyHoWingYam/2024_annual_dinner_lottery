#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const net = require("node:net");
const { createHash, randomUUID } = require("node:crypto");
const { parseArgs } = require("node:util");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { createInterface } = require("node:readline");
const { SYNTHETIC, checkEventPaths, checkMirrorPath, canonicalPath, isSameOrNested } = require("./eventPaths.cjs");

const ROOT = path.resolve(__dirname, "../..");
const PRODUCT = path.join(ROOT, "product");
const BUILDS = path.join(ROOT, "artifacts", "show-dist");
const BUILD_OWNER_MARKER = ".onigiri-build-owner.json";
const HOST = "127.0.0.1";
const RIG = "characters/onigiri_mc/rig.json";
const devicePolicy = c => c.rehearsal && !c.enableDevices ? "camera=(), microphone=()" : "microphone=()";
const DEMO_VIDEO = "3B-practice.webm";
const DEMO_VIDEO_SIZE = 612424;
const DEMO_VIDEO_SHA = "af25adf93e2dcea7ee20ec7e4ef03a0cf0595bb4afc6ad75523da53b3ee1d2ed";
const url = port => "http://" + HOST + ":" + port;
const log = (event, info = {}) => console.log(JSON.stringify({ event, ...info }));
const json = file => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const sha = data => createHash("sha256").update(data).digest("hex");
const directory = dir => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory();
const regular = file => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile();

function check(condition, reason) {
  if (!condition) throw Object.assign(new Error(reason), { reason });
}

function checkNotOverlappingBuilds({ dataDir, cacheDir, mirrorDir }) {
  const builds = canonicalPath(BUILDS);
  for (const dir of [dataDir, cacheDir, mirrorDir]) {
    if (dir == null) continue;
    check(!isSameOrNested(path.resolve(dir), BUILDS) && !isSameOrNested(canonicalPath(dir), builds),
      "Event data, cache and mirror directories must be disjoint from the managed build directory (artifacts/show-dist)");
  }
}

function checkLocalPath(value, key) {
  const trimmed = value.trim();
  check(trimmed, "Empty --" + key);
  check(!value.includes("\0"), "Invalid --" + key);
  check(!/^[\\/]{2}|^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed), "Use local paths only");
}

function verifyMirror({ dataDir, cacheDir, mirrorDir }) {
  if (dataDir != null) checkLocalPath(dataDir, "data-dir");
  if (cacheDir != null) checkLocalPath(cacheDir, "cache-dir");
  checkLocalPath(mirrorDir, "mirror-dir");
  const { mirror } = checkMirrorPath({ data: dataDir, cache: cacheDir, mirror: mirrorDir });
  const exists = Boolean(directory(mirror));
  const statePath = path.join(mirror, "state.json");
  const entry = exists && fs.lstatSync(statePath, { throwIfNoEntry: false });
  check(!entry || (!entry.isSymbolicLink() && entry.isFile()), "Mirror state.json must be a regular file, not a link");
  let probeDir = mirror;
  while (!directory(probeDir) && path.dirname(probeDir) !== probeDir) probeDir = path.dirname(probeDir);
  try {
    fs.accessSync(probeDir, fs.constants.W_OK);
    if (entry) {
      fs.accessSync(statePath, fs.constants.R_OK | fs.constants.W_OK);
      // Privileged POSIX accounts can pass access() even for a read-only file.
      if (!(entry.mode & 0o222)) throw new Error("Read-only state");
    }
  } catch {
    check(false, "Mirror directory or state.json is not writable");
  }
  return { path: mirror, exists, writable: true };
}

const loopback = "127.0.0.1,localhost,::1";
const proxyKeys = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "FTP_PROXY", "GIT_HTTP_PROXY",
  "NPM_CONFIG_PROXY", "NPM_CONFIG_HTTPS_PROXY", "NODE_USE_ENV_PROXY"]);

function buildStudioEnv(baseEnv = process.env, lotteryPort) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (/^VITE_STAGE_(ALLOWED_ORIGINS|PARENT_ORIGIN|ALLOWED_PORTS|PARENT_PORT)$/i.test(key)) delete env[key];
  }
  if (Number.isInteger(lotteryPort) && lotteryPort >= 1 && lotteryPort <= 65535) {
    env.VITE_STAGE_ALLOWED_ORIGINS = url(lotteryPort) + ",http://localhost:" + lotteryPort;
    env.VITE_STAGE_ALLOWED_PORTS = String(lotteryPort);
    env.VITE_STAGE_PARENT_PORT = String(lotteryPort);
  }
  return env;
}

function buildChildEnv(baseEnv = process.env, { offline = false } = {}) {
  const env = { ...baseEnv };
  const bypass = new Set(loopback.split(","));
  const forced = { AGENT_DRIVER_ALLOW_LAN: "0" };
  if (offline) Object.assign(forced, {
    MC_OFFLINE: "1", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_DATASETS_OFFLINE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1", PIP_NO_INDEX: "1"
  });
  // Windows child environments fold case, including mixed-case overrides.
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === "NO_PROXY") {
      if (!offline) for (const host of (env[key] || "").split(",")) if (host.trim()) bypass.add(host.trim());
      delete env[key];
    } else if (Object.hasOwn(forced, upper) || (offline && proxyKeys.has(upper))) delete env[key];
  }
  const hosts = [...bypass].join(",");
  return { ...env, ...forced, NO_PROXY: hosts, no_proxy: hosts };
}

function config(argv) {
  const flags = ["rehearsal", "demo-voices", "demo-whole", "demo-extra", "demo-auto", "demo-backup", "demo-video",
    "enable-devices", "offline", "check-only", "no-studio", "no-open", "rebuild", "no-build"];
  const strings = ["lottery-port", "studio-port", "studio-dir", "data-dir", "cache-dir",
    "mirror-dir", "dist-dir", "rehearsal-dir", "inference"];
  const { values: opts } = parseArgs({ args: argv, options: Object.fromEntries([
    ...flags.map(key => [key, { type: "boolean" }]),
    ...strings.map(key => [key, { type: "string" }])
  ]) });
  for (const key of strings) {
    if (opts[key] === undefined) continue;
    checkLocalPath(opts[key], key);
  }
  check(!opts.rehearsal || !(opts["data-dir"] || opts["cache-dir"] || opts["mirror-dir"]),
    "Rehearsal forbids event data, cache or mirror paths");
  check(opts.rehearsal || !opts["demo-video"], "Use --rehearsal with --demo-video");
  if (opts["demo-auto"]) {
    check(opts.rehearsal, "Use --rehearsal with --demo-auto");
    opts["demo-voices"] = opts["demo-whole"] = opts["demo-extra"] = true;
  }
  check(!opts["demo-extra"] || opts["demo-whole"], "Use --demo-whole with --demo-extra");
  check(opts.rehearsal || !(opts["demo-voices"] || opts["demo-whole"] || opts["demo-backup"] || opts["enable-devices"]),
    "Use --rehearsal with --demo-voices, --demo-whole, --demo-backup or --enable-devices");
  check(!opts["demo-whole"] || opts["demo-voices"], "Use --demo-voices with --demo-whole");
  check(!opts["demo-backup"] || opts["demo-voices"], "Use --demo-voices with --demo-backup");
  check(opts.rehearsal || !opts["rehearsal-dir"], "Use --rehearsal with --rehearsal-dir");
  check(Boolean(opts["data-dir"]) === Boolean(opts["cache-dir"]), "Provide both --data-dir and --cache-dir");
  check(!opts.rebuild || !(opts["no-build"] || opts["dist-dir"]), "Rebuild needs a new managed output directory");
  const inference = opts.inference ? opts.inference.trim().toLowerCase() : "auto";
  check(inference === "auto" || inference === "cpu", "Invalid --inference (expected auto or cpu)");
  const port = (key, fallback) => {
    const value = opts[key] || String(fallback);
    check(/^\d+$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535, "Invalid --" + key);
    return Number(value);
  };
  const lotteryPort = port("lottery-port", 18888);
  const studioPort = port("studio-port", 5173);
  const studio = !opts["no-studio"];
  const ports = studio ? [lotteryPort, studioPort] : [lotteryPort];
  check(new Set(ports).size === ports.length, "Active ports must be different");
  const envMirror = !opts.rehearsal && typeof process.env.MIRROR_DIR === "string" ? process.env.MIRROR_DIR.trim() : "";
  const rawMirror = opts["mirror-dir"] ? opts["mirror-dir"].trim() : envMirror;
  if (rawMirror) checkLocalPath(rawMirror, "mirror-dir");
  const configValues = {
    lotteryPort, studioPort, studio, ports,
    demoVoices: !!opts["demo-voices"], demoWhole: !!opts["demo-whole"], demoExtra: !!opts["demo-extra"],
    demoAuto: !!opts["demo-auto"],
    demoBackup: !!opts["demo-backup"], demoVideo: !!opts["demo-video"], enableDevices: !!opts["enable-devices"],
    offline: !!(opts.rehearsal || opts.offline),
    rehearsal: !!opts.rehearsal, checkOnly: !!opts["check-only"],
    noBuild: !!opts["no-build"], rebuild: !!opts.rebuild,
    inference,
    rehearsalDir: opts["rehearsal-dir"] && path.resolve(opts["rehearsal-dir"]),
    dist: opts["dist-dir"] && path.resolve(opts["dist-dir"]),
    studioDir: path.resolve(opts["studio-dir"] || path.join(ROOT, "..", "langcore-live2d-studio")),
    dataDir: opts.rehearsal ? null : path.resolve(opts["data-dir"] || path.join(ROOT, "server", "data")),
    cacheDir: opts.rehearsal ? null : path.resolve(opts["cache-dir"] || path.join(ROOT, "server", "cache")),
    mirrorDir: opts.rehearsal || !rawMirror ? null : path.resolve(rawMirror)
  };
  if (!opts.rehearsal) checkNotOverlappingBuilds(configValues);
  return configValues;
}

async function portAvailable(port) {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", e => reject(Object.assign(e, { reason: "Cannot bind " + url(port) + " (" + e.code + ")" })));
    probe.listen({ host: HOST, port, exclusive: true }, () => probe.close(resolve));
  });
}

// Content-addressed builds. Webpack's clean option is only ever used inside a
// new directory. A partial build is ignored on the next run.
function hashTree(dir, roots, source = false) {
  const hash = createHash("sha256");
  function visit(rel) {
    if (source && (rel === "src/lottery/storyboard" || rel.startsWith("src/lottery/storyboard/"))) return;
    const full = path.join(dir, rel);
    if (directory(full)) {
      for (const name of fs.readdirSync(full).sort()) visit(rel + "/" + name);
      return;
    }
    if (source && (
      /\.test\.cjs$|\.md$|\/\.DS_Store$/.test(rel) ||
      rel === "src/lottery/stage-design-prototype.html" ||
      /^src\/worker\/.+\.png$/i.test(rel)
    )) return;
    const stat = fs.lstatSync(full);
    check(stat.isFile(), "Unsupported file link in build inputs");
    hash.update(JSON.stringify([rel, stat.size]));
    hash.update(fs.readFileSync(full));
  }
  for (const rel of roots) visit(rel);
  return hash.digest("hex");
}

const STAGE_FILES = ["index.html", "admin.html", "lottery.js", "admin.js",
  "worker/female-walk-01.webp", "worker/male-walk-01.webp"];

function checkDist(dir, demoWhole = false, demoExtra = false, demoAuto = false) {
  check(directory(dir), "Front-end build is missing");
  const files = [...STAGE_FILES, "img/onigiri-winner.svg"];
  for (const name of files) check(regular(path.join(dir, name)), "Missing front-end file " + name);
  // Express publishes the entire static directory. Reject mixed folders,
  // stale bundles and links to material outside the prepared build.
  const entries = new Set([...files.filter(name => !name.includes("/")), "img", "worker", "lottery",
    "admin.js.LICENSE.txt", "lottery.js.LICENSE.txt"]);
  function validateFolder(folder) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      check(folder !== dir || entries.has(entry.name), "Unexpected content in front-end output");
      if (entry.isDirectory()) validateFolder(path.join(folder, entry.name));
      else check(entry.isFile() && /\.(?:js|html|svg|webp|png|jpe?g|gif|LICENSE\.txt)$/i.test(entry.name),
        "Unexpected static asset or file link");
    }
  }
  validateFolder(dir);
  const stage = fs.readFileSync(path.join(dir, "lottery.js"), "utf8");
  const admin = fs.readFileSync(path.join(dir, "admin.js"), "utf8");
  check(stage.includes("noRig") && stage.includes("stage/presence") &&
    admin.includes("studioDisabled") && admin.includes("rehearsalNotice") &&
    admin.includes("mc-offline") && admin.includes("panicRevision") && admin.includes("expectedFailure"),
    "Incompatible Stage or Admin bundle");
  check(!demoAuto || admin.includes("demoAuto"), "Admin bundle lacks the automatic demo notice. Rebuild the front-end");
  check(!demoExtra || admin.includes("demoExtra"), "Admin bundle lacks the extended demo notice. Rebuild the front-end");
  check(!demoWhole || admin.includes("demoWhole"), "Admin bundle lacks the whole-phrase notice. Rebuild the front-end");
}

function frontend(c) {
  if (!c.checkOnly || c.studio || !c.dist) {
    for (const dir of [path.dirname(BUILDS), BUILDS]) {
      if (fs.existsSync(dir)) check(directory(dir), "Expected a local build directory");
    }
  }
  if (c.dist) {
    checkDist(c.dist, c.demoWhole, c.demoExtra, c.demoAuto);
    return { mode: "external", dir: c.dist };
  }
  const key = hashTree(PRODUCT, ["package-lock.json", "package.json", "webpack.config.js", "postcss.config.js",
    "src/admin", "src/admin.html", "src/index.html", "src/lottery", "src/img", "src/worker"], true);
  if (!c.rebuild && directory(BUILDS)) {
    for (const name of fs.readdirSync(BUILDS).sort().reverse()) {
      if (!name.startsWith(key.slice(0, 16) + "-")) continue;
      try {
        const folder = path.join(BUILDS, name);
        const dir = path.join(folder, "dist");
        if (!directory(folder) || !regular(path.join(folder, "ready.json"))) continue;
        const meta = json(path.join(folder, "ready.json"));
        if (meta.key !== key) continue;
        checkDist(dir, c.demoWhole, c.demoExtra, c.demoAuto);
        if (hashTree(dir, ["."]) === meta.output) return { mode: "reused", dir, key };
      } catch { /* Ignore an incomplete previous build. */ }
    }
  }
  check(!c.noBuild, "No matching build. Run without -NoBuild");
  check(regular(path.join(PRODUCT, "node_modules/webpack/package.json")), "Install locked product dependencies before building");
  if (c.checkOnly) return { mode: "needed", key };
  fs.mkdirSync(BUILDS, { recursive: true });
  const folder = fs.mkdtempSync(path.join(BUILDS, key.slice(0, 16) + "-"));
  fs.writeFileSync(path.join(folder, BUILD_OWNER_MARKER), JSON.stringify({ managedBy: "startShow", kind: "build", key }),
    { flag: "wx", flush: true });
  const dir = path.join(folder, "dist");
  log("building");
  const result = spawnSync(process.execPath, ["-e", BUILD, dir], {
    cwd: PRODUCT, windowsHide: true, timeout: 120000, encoding: "utf8", env: { ...buildChildEnv(process.env, { offline: c.offline }), NODE_ENV: "production" }
  });
  check(result.status === 0, "Webpack failed. Check product dependencies and build configuration");
  checkDist(dir, c.demoWhole, c.demoExtra, c.demoAuto);
  fs.writeFileSync(path.join(folder, "ready.json"), JSON.stringify({ key, output: hashTree(dir, ["."]) }),
    { flag: "wx", flush: true });
  return { mode: "built", dir, key };
}
const BUILD = [
  "const config = require('./webpack.config.js');",
  "config.mode='production'; config.output.path=process.argv[1];",
  "require('webpack')(config,(error,stats)=>{if(error||stats.hasErrors())process.exitCode=1;});"
].join("\n");

// Serialize selection as well as pruning: a reused build could disappear
// between verifying ready.json and publishing its lease.
async function leaseBuild(root, selectBuild, viteCacheName) {
  const id = sha(process.platform === "win32" ? root.toLowerCase() : root).slice(0, 32);
  const name = "onigiri-build-" + id;
  const pipe = process.platform === "win32" ? "\\\\.\\pipe\\" + name :
    process.platform === "linux" ? "\0" + name : path.join(os.tmpdir(), name + ".sock");
  const lock = net.createServer(socket => socket.destroy());
  const deadline = Date.now() + 135000;
  while (true) {
    try {
      lock.listen(pipe);
      await once(lock, "listening");
      break;
    } catch (err) {
      if (err.code !== "EADDRINUSE" || Date.now() >= deadline) throw err;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  try {
    const build = selectBuild();
    const leases = path.join(root, ".leases");
    fs.mkdirSync(leases, { recursive: true });
    check(directory(root) && directory(leases), "Expected a local build lease directory");
    const relative = path.relative(root, build.dir);
    const [parent] = relative.split(path.sep);
    const distName = parent && parent !== ".." && !path.isAbsolute(relative) ? parent : null;
    const lease = { pid: process.pid, distName, viteCacheName: viteCacheName ?? null, startedAt: Date.now() };
    const file = path.join(leases, process.pid + "-" + randomUUID() + ".json");
    const release = () => fs.rmSync(file, { force: true });
    fs.writeFileSync(file + ".tmp", JSON.stringify(lease), { flag: "wx" });
    fs.renameSync(file + ".tmp", file);
    try {
      pruneShowDist(root, leases, new Set([distName, viteCacheName]));
      return { build, release };
    } catch (err) {
      release();
      throw err;
    }
  } finally {
    await new Promise(resolve => lock.close(resolve));
  }
}

function buildMetadata(folder, name) {
  const file = path.join(folder, name);
  try { return regular(file) ? json(file) : null; }
  catch { return null; }
}

function pruneShowDist(root, leases, keepNames) {
  const deadLeasedNames = new Set();
  for (const name of fs.readdirSync(leases)) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(leases, name);
    let lease;
    try {
      lease = json(file);
    } catch (err) {
      if (err.code === "ENOENT") continue; // Concurrent shutdown.
      return []; // Never prune with uncertain ownership.
    }
    if (!lease || typeof lease !== "object" || !Number.isSafeInteger(lease.pid) || lease.pid <= 0) return [];
    try {
      process.kill(lease.pid, 0);
    } catch (err) {
      if (err.code === "ESRCH") {
        for (const leased of [lease.distName, lease.viteCacheName]) {
          if (typeof leased === "string" && leased) deadLeasedNames.add(leased);
        }
        fs.rmSync(file, { force: true });
        continue;
      }
      if (err.code !== "EPERM") return [];
    }
    keepNames.add(lease.distName);
    keepNames.add(lease.viteCacheName);
  }
  const now = Date.now();
  const recentMs = 5 * 60 * 1000;
  const removed = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || keepNames.has(entry.name)) continue;
    const managedVite = /^vite-\d+\.\d+\.\d+(?:-.+)?$/.test(entry.name);
    const managedBuild = /^[0-9a-f]{16}-.+$/.test(entry.name);
    if (!managedVite && !managedBuild) continue;
    const full = path.join(root, entry.name);
    try {
      const stat = fs.lstatSync(full);
      if (!stat.isDirectory() || now - stat.mtimeMs <= recentMs) continue;
      if (fs.existsSync(path.join(full, "state.json")) || fs.existsSync(path.join(full, "participants.csv"))) continue;
      if (!deadLeasedNames.has(entry.name)) {
        const ready = managedBuild && buildMetadata(full, "ready.json");
        const marker = buildMetadata(full, BUILD_OWNER_MARKER);
        const completed = typeof ready?.key === "string" && typeof ready?.output === "string";
        const owned = marker?.managedBy === "startShow" && marker.kind === (managedBuild ? "build" : "vite-cache");
        if (!completed && !owned) continue;
      }
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(entry.name);
    } catch { /* Skip active or locked directories. */ }
  }
  return removed;
}

function diskInfo(targetDir) {
  let probe = targetDir || ROOT;
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const st = fs.statfsSync(probe || ROOT);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    const totalBytes = Number(st.blocks) * Number(st.bsize);
    return {
      freeBytes,
      freeGb: Math.round((freeBytes / (1024 ** 3)) * 100) / 100,
      totalGb: Math.round((totalBytes / (1024 ** 3)) * 100) / 100,
      lowSpace: freeBytes < 2 * 1024 ** 3
    };
  } catch {
    return null;
  }
}

function studioInfo(c) {
  const file = name => path.join(c.studioDir, name);
  check(regular(file("package.json")) && regular(file("config/vite.config.ts")) &&
    regular(file("node_modules/vite/package.json")), "Studio or Vite is missing. Verify -StudioDir or choose -NoStudio");
  const pkg = json(file("package.json"));
  const vite = json(file("node_modules/vite/package.json"));
  check(pkg.name === "langcore-live2d-studio" && vite.name === "vite" && /^\d+\.\d+\.\d+$/.test(vite.version),
    "Wrong Studio project");
  check(regular(file("public/" + RIG)), "Missing onigiri_mc rig");
  const bytes = fs.readFileSync(file("public/" + RIG));
  const rig = JSON.parse(bytes);
  check(rig.schema === 2 && /^2\./.test(rig.version) && /onigiri-mc/.test(rig.modelName) &&
    Array.isArray(rig.parts) && rig.parts.length && rig.parts.every(part =>
      /^\.\/characters\/onigiri_mc\/parts\/[\w.-]+\.png$/.test(part.src) && regular(file("public/" + part.src))),
    "Incompatible or incomplete Studio rig");
  const lockFile = regular(file("package-lock.json")) ? file("package-lock.json") : file("package.json");
  const lockSha = sha(fs.readFileSync(lockFile)).slice(0, 16);
  const viteCacheName = "vite-" + vite.version + "-" + lockSha;
  return { version: pkg.version, vite: vite.version, lockSha, viteCacheName, rig: rig.version, sha256: sha(bytes) };
}

function readPracticeVideo(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  const reason = "Missing or invalid 3B practice video. Check the fixture or start a new rehearsal";
  check(stat?.isFile() && stat.size === DEMO_VIDEO_SIZE, reason);
  const bytes = fs.readFileSync(file);
  check(sha(bytes) === DEMO_VIDEO_SHA, reason);
  return bytes;
}

// Reserve the practice filename. Also catch a renamed copy without hashing
// large event videos or depending on the testing fixture in an event install.
function checkPracticeVideo(dataDir, enabled) {
  const folder = path.join(dataDir, "videos");
  if (!fs.existsSync(folder)) {
    check(!enabled, "Missing rehearsal videos directory");
    return false;
  }
  const { isAllowedVideoFilename } = require("../mediaStore");
  let present = false;
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (entry.name.toLowerCase() === DEMO_VIDEO.toLowerCase()) {
      check(enabled && entry.name === DEMO_VIDEO, "3B practice video requires --rehearsal --demo-video and its original filename");
      readPracticeVideo(file);
      present = true;
    } else if (entry.isFile() && isAllowedVideoFilename(entry.name) && fs.statSync(file).size === DEMO_VIDEO_SIZE) {
      check(sha(fs.readFileSync(file)) !== DEMO_VIDEO_SHA, "Renamed 3B practice video found. Use a separate video folder");
    }
  }
  return present;
}

function inspectPacksReadOnly(dataDir, awards, data) {
  const audioCacheDir = path.join(dataDir, "audio_cache");
  const packsDir = path.join(audioCacheDir, "packs");
  const rolesPointer = Boolean(regular(path.join(packsDir, "roles.json")));
  const edgePointer = Boolean(regular(path.join(packsDir, "edge.json")));
  const plan = require("../speechPlan").buildExpectedClipPlan({
    awardsSections: awards.sections,
    prizes: data.prizes
  });
  if (!directory(audioCacheDir)) {
    return {
      rolesPointer, edgePointer, activeVersion: null, edgeVersion: null,
      rolesCount: 0, edgeRolesCount: 0, rolesError: null, edgeError: null,
      expectedClips: plan.length, rolesCoverage: null, edgeCoverage: null
    };
  }
  const store = require("../audioPacks").createPackStore(audioCacheDir, { preflight: true });
  const status = store.getPackStatus();
  const measureCoverage = (rolesList, edgeOnly) => {
    if (!rolesList.length || (edgeOnly ? !status.edgeVersion : !status.activeVersion)) return null;
    let total = 0;
    const audio = store.inspectAudio(edgeOnly);
    let manifestReady = 0;
    let verifiedAudioReady = 0;
    for (const role of rolesList) {
      for (const item of plan) {
        total += 1;
        const entry = store.lookup({
          clipKey: item.key, text: item.text, pronunciation: item.pronunciation,
          voiceId: role.voiceId, personality: role.personality, emotion: role.emotion, edgeOnly
        }, false);
        if (entry) {
          manifestReady += 1;
          if (audio.verified(entry)) verifiedAudioReady += 1;
        }
      }
    }
    const manifestAllReady = total > 0 && manifestReady === total;
    const verifiedAllReady = verifiedAudioReady === total && audio.counts.verifiedFiles === audio.counts.uniqueFiles;
    return { ready: verifiedAudioReady, total, manifestReady, manifestAllReady, verifiedAudioReady,
      verifiedAllReady, ...audio.counts, allReady: manifestAllReady && verifiedAllReady };
  };
  return {
    rolesPointer, edgePointer,
    activeVersion: status.activeVersion,
    edgeVersion: status.edgeVersion,
    rolesCount: status.roles.length,
    edgeRolesCount: status.edgeRoles.length,
    rolesError: status.rolesError,
    edgeError: status.edgeError,
    expectedClips: plan.length,
    rolesCoverage: measureCoverage(status.roles, false),
    edgeCoverage: measureCoverage(status.edgeRoles, true)
  };
}

function verifyData({ dataDir, cacheDir, mirrorDir = null }, isolated = false) {
  if (!isolated) checkNotOverlappingBuilds({ dataDir, cacheDir, mirrorDir });
  check(directory(dataDir), "Missing event data directory");
  check(!fs.existsSync(cacheDir) || directory(cacheDir), "Invalid event cache directory");
  const dataPath = fs.realpathSync.native(dataDir);
  const cachePath = cacheLocation(cacheDir);
  if (!isolated) {
    checkEventPaths({ data: dataPath, cache: cachePath, mirror: mirrorDir });
    checkPracticeVideo(dataPath, false);
  }
  const separate = (base, dir) => {
    const relative = path.relative(base, dir);
    return path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep);
  };
  check(separate(dataPath, cachePath) && separate(cachePath, dataPath), "Data and cache must be separate directories");
  fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
  fs.accessSync(directory(cacheDir) ? cacheDir : path.dirname(cacheDir), fs.constants.W_OK);
  const csv = require("../csvData");
  const data = csv.loadDataFiles(dataDir);
  const awards = csv.loadAwardsFile(dataDir);
  check(data.ok && !awards.errors.length &&
    require("../../product/src/lottery/lotteryEngine.cjs").validateDataset(data).ok, "Invalid event CSVs");
  const help = require("../help");
  const lotteryState = require("../lotteryState");
  let state, rawSchema = null, backupPresent, backupMatches, auditPresent, auditMatches = null;
  try {
    const rawPath = path.join(cacheDir, help.STATE_FILENAME);
    const bakPath = path.join(cacheDir, help.BACKUP_FILENAME);
    const auditPath = path.join(cacheDir, help.AUDIT_CSV_FILENAME);
    const rawBytes = help.readOptional(rawPath);
    if (rawBytes !== null) {
      const parsedRaw = JSON.parse(rawBytes.toString("utf8").replace(/^\uFEFF/, ""));
      rawSchema = parsedRaw.schemaVersion === undefined ? 1 : parsedRaw.schemaVersion;
    }
    state = help.loadState(cacheDir);
    lotteryState.assertMatchesDataset(state, data);
    backupPresent = Boolean(regular(bakPath));
    backupMatches = rawBytes !== null && backupPresent ? sha(rawBytes) === sha(fs.readFileSync(bakPath)) : null;
    auditPresent = Boolean(regular(auditPath));
    if (auditPresent) {
      try { auditMatches = fs.readFileSync(auditPath).equals(Buffer.from(help.buildAuditCsv(state.records), "utf8")); }
      catch { auditMatches = false; }
    }
  } catch {
    check(false, "Event results do not match the dataset. Stop and verify the lottery backup");
  }
  let availableVideos, missingAwardVideos, packs;
  try {
    availableVideos = new Set(require("../mediaStore").scanVideoFiles(path.join(dataDir, "videos")).map(v => v.filename));
    missingAwardVideos = awards.sections
      .filter(sec => sec.videoFile && !availableVideos.has(sec.videoFile))
      .map(sec => ({ sectionId: sec.sectionId, videoFile: sec.videoFile }));
    packs = inspectPacksReadOnly(dataDir, awards, data);
  } catch (err) {
    if (err?.reason || err?.code === "MODULE_NOT_FOUND") throw err;
    check(false, "Cannot inspect event audio packs or videos: " + (err?.code || err?.message || "I/O error"));
  }
  return {
    participants: data.participants.length,
    records: state.records.length,
    version: state.version,
    rawSchema,
    decodedSchema: state.schemaVersion,
    migrationNeeded: rawSchema === 1,
    backupPresent,
    backupMatches,
    auditPresent,
    auditMatches,
    auditPending: auditPresent ? auditMatches !== true : state.records.length > 0,
    packs,
    missingAwardVideos,
    missingAwardVideoCount: missingAwardVideos.length
  };
}

function cacheLocation(dir) {
  return fs.existsSync(dir) ? fs.realpathSync.native(dir) :
    path.join(fs.realpathSync.native(path.dirname(dir)), path.basename(dir));
}

function checkDemoSources({ demoVoices, demoBackup, demoWhole, demoExtra, demoAuto }) {
  if (demoBackup) require("../testing/demoBackup").preflightDemoBackup();
  if (demoWhole) {
    const packs = require("../testing/demoWhole");
    const expected = demoAuto ? packs.AUTO_VERSION : demoExtra ? packs.EXTRA_VERSION : packs.VERSION;
    const error = "Missing or invalid " + expected + ". Run node server/scripts/demo_whole.cjs --check" +
      (demoAuto ? " --auto" : demoExtra ? " --extra" : "");
    let library;
    try { library = demoAuto ? packs.preflightDemoAutomatic() : demoExtra ? packs.preflightDemoExtra() : packs.preflightDemoWhole(); }
    catch { check(false, error); }
    check(library?.version === expected && library.synthetic && library.channel === "roles" &&
      library.roles === 70 && library.entries === 1580 && library.assets === 802 &&
      library.replacements === (demoAuto ? 20 : demoExtra ? 10 : 6), error);
  } else if (demoVoices) {
    const { VERSION } = require("../testing/demoSpeech");
    const folder = path.join(ROOT, "artifacts", VERSION);
    const file = path.join(folder, "manifest.json");
    check(directory(folder) && regular(file), "Missing offline demo-speech-v1. See docs/demo-speech.md");
    const demo = json(file);
    check(demo.synthetic === true && demo.demoModel === VERSION && demo.version === VERSION &&
      demo.roles?.length === 70 && demo.channel === "roles", "Wrong offline demo library");
  }
}

function checkRehearsal(dir, c) {
  if (!dir) return;
  check(/^mc-e2e-[\w-]+$/.test(path.basename(dir)) &&
    fs.realpathSync.native(path.dirname(dir)) === fs.realpathSync.native(os.tmpdir()),
    "Use a direct mc-e2e-* folder under the system temp directory");
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  check(stat.isDirectory(), "Invalid rehearsal root");
  if (!fs.readdirSync(dir).length) return;
  function checkTree(folder) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) checkTree(file);
      else check(entry.isFile() && fs.lstatSync(file).nlink === 1, "Rehearsal links are not allowed");
    }
  }
  checkTree(dir);
  const backup = path.join(dir, "demo-backup");
  check(fs.existsSync(backup) === c.demoBackup &&
    (!c.demoBackup || (regular(backup) && fs.readFileSync(backup, "utf8") === require("../testing/demoBackup").VERSION)),
    "Start a new rehearsal to change its backup library");
  try { require("../../e2e/show-server.cjs").checkVoiceLibrary(dir, c); }
  catch { check(false, "Start a new rehearsal to change its voice library"); }
  check(regular(path.join(dir, "synthetic.only")) &&
    fs.readFileSync(path.join(dir, "synthetic.only"), "utf8") === "isolated" &&
    regular(path.join(dir, "data/audio_cache", SYNTHETIC)), "Not an isolated rehearsal");
  checkPracticeVideo(path.join(dir, "data"), c.demoVideo);
  verifyData({ dataDir: path.join(dir, "data"), cacheDir: path.join(dir, "results") }, true);
}

// A short PCM tone for the file-serving check. The fixture's indexed packs
// separately contain synthetic MP3 cues to exercise the production reader.
function tone() {
  const body = Buffer.alloc(44 + 3200);
  body.write("RIFF", 0);
  body.writeUInt32LE(body.length - 8, 4);
  body.write("WAVEfmt ", 8);
  body.writeUInt32LE(16, 16);
  body.writeUInt16LE(1, 20);
  body.writeUInt16LE(1, 22);
  body.writeUInt32LE(16000, 24);
  body.writeUInt32LE(32000, 28);
  body.writeUInt16LE(2, 32);
  body.writeUInt16LE(16, 34);
  body.write("data", 36);
  body.writeUInt32LE(body.length - 44, 40);
  for (let i = 0; i < 1600; i++) body.writeInt16LE(Math.round(2000 * Math.sin(i * Math.PI * 440 / 8000)), 44 + i * 2);
  return body;
}

async function prepareData(c) {
  if (!c.rehearsal) return { dataDir: c.dataDir, cacheDir: c.cacheDir };
  const root = c.rehearsalDir || fs.mkdtempSync(path.join(os.tmpdir(), "mc-e2e-"));
  if (!fs.existsSync(root)) fs.mkdirSync(root);
  checkRehearsal(root, c);
  const rehearsal = {demoVoices:c.demoVoices, enableDevices:c.enableDevices,
    ...(c.demoBackup ? {demoBackup:true} : {}), ...(c.demoWhole ? {demoWhole:true} : {}),
    ...(c.demoExtra ? {demoExtra:true} : {}), ...(c.demoAuto ? {demoAuto:true} : {}),
    ...(c.demoVideo ? {demoVideo:true} : {})};
  const fixture = await require("../../e2e/show-server.cjs").prepareFixture(root, rehearsal);
  check(fixture.dataDir && fixture.cacheDir, "Missing rehearsal paths");
  fs.mkdirSync(fixture.cacheDir, { recursive: true });
  const wav = path.join(fixture.dataDir, "audio_cache", "launcher-tone.wav");
  if (!fs.existsSync(wav)) fs.writeFileSync(wav, tone(), { flag: "wx" });
  // No network TTS under any circumstances in the synthetic rehearsal.
  const ttsService = require("../ttsService").createTtsService({
    cacheDir: path.join(fixture.dataDir, "audio_cache"),
    synthesizeSegment: async () => { throw new Error("Offline rehearsal"); }
  });
  return { ...fixture, ttsService, root, rehearsal };
}

// The sibling runs in its own process. Use only the Vite frontend plugins
// and the local HTTP Agent, never the device, tray or remote presence hooks.
const VITE = [
  "import {createServer,loadConfigFromFile,version} from 'vite';",
  "let server, stopping=false;",
  "async function stop(){if(stopping)return;stopping=true;await server?.close();process.exit(0)}",
  "process.stdin.once('end',stop); process.stdin.once('data',stop); process.stdin.resume();",
  "const config=await loadConfigFromFile({command:'serve',mode:'development'},'config/vite.config.ts');",
  "const plugins=config.config.plugins.filter(p=>Array.isArray(p)||",
  "  ['favicon-no-content','langcore-agent-driver-bridge'].includes(p?.name));",
  "const [port,policy,cacheDir]=process.argv.slice(1);",
  "server=await createServer({configFile:false,base:'./',plugins,worker:{format:'es'},cacheDir,logLevel:'error',",
  // Editing an unrelated Studio page during a show must never reload
  // the live iframe. A performance uses one version until restart.
  "  server:{host:'127.0.0.1',strictPort:true,port:Number(port),open:false,hmr:false,watch:null,",
  "  fs:{allow:[process.cwd(),cacheDir]},headers:{'X-Content-Type-Options':'nosniff',...(policy?{'Permissions-Policy':policy}:{})}}});",
  "await server.listen();",
  "console.log(JSON.stringify({ready:true,engine:'Vite',port:server.httpServer.address().port,version}));"
].join("\n");

const SERVICE_STARTUP_TIMEOUT_MS = 45000;

function killServiceTree(child) {
  const killChild = () => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(process.platform === "win32" ? undefined : "SIGKILL");
      }
    } catch { /* Already gone. */ }
  };
  // Let taskkill enumerate descendants before terminating their parent.
  if (process.platform === "win32" && Number.isInteger(child.pid)) {
    try {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true, stdio: "ignore", timeout: 2000 });
      killer.once("error", killChild);
      killer.once("close", killChild);
      killer.unref();
      return;
    } catch { /* Fall through to direct termination. */ }
  }
  killChild();
}

function service(label, executable, args, cwd, children, options = {}) {
  const { signal, offline = false, startupTimeoutMs = SERVICE_STARTUP_TIMEOUT_MS, closeGraceMs = 4000,
    closeForceMs = 3000, killTree = killServiceTree } = options;
  const child = spawn(executable, args, {
    cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: buildChildEnv(options.env ?? process.env, { offline })
  });
  child.stdin.on("error", () => {});
  child.stderr.resume(); // Native diagnostics may contain local names and paths.
  let stopping = false;
  let accepted = false;
  const lines = createInterface({ input: child.stdout });
  let closed = false, closing, timeout;
  const exited = new Promise(resolve => {
    const finish = () => { closed = true; resolve(); };
    child.once("close", finish);
    child.once("error", finish);
  });
  async function waitForClose(ms) {
    if (closed) return;
    let timer;
    try {
      await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
    } finally { clearTimeout(timer); }
  }
  async function shutdown() {
    stopping = true;
    try {
      try { child.stdin?.end(); } catch { /* Already closed or failed to spawn. */ }
      await waitForClose(closeGraceMs);
      if (!closed) {
        try { killTree(child); } catch { /* Still bound the wait for inherited pipes. */ }
        await waitForClose(closeForceMs);
      }
      if (!closed) {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref?.();
      }
    } finally {
      clearTimeout(timeout);
      lines.close();
    }
  }
  let onAbort;
  const ready = new Promise((resolve, reject) => {
    const fail = reason => reject(Object.assign(new Error(reason), { reason }));
    onAbort = () => {
      clearTimeout(timeout);
      const reason = label + " startup aborted";
      reject(Object.assign(new Error(reason), { reason, aborted: true }));
    };
    timeout = setTimeout(() => fail(label + " startup timed out"), startupTimeoutMs);
    child.once("error", () => { clearTimeout(timeout); fail(label + " could not start"); });
    child.once("exit", () => {
      clearTimeout(timeout);
      if (!accepted) fail(label + " exited before readiness");
      else if (!stopping) log("warning", { reason: label + " disconnected. No automatic restart or mode switch" });
    });
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    lines.on("line", line => {
      let value;
      try { value = JSON.parse(line); } catch { return; }
      if (value?.ready !== true || accepted) return;
      clearTimeout(timeout);
      accepted = true;
      resolve(value);
    });
  });
  children.push({
    name: label,
    running: () => child.exitCode === null && child.signalCode === null && accepted,
    close() { return closing ??= shutdown(); }
  });
  return ready.finally(() => signal?.removeEventListener("abort", onAbort));
}

async function closeChildren(children) {
  await Promise.allSettled(children.map(child => child.close()));
}

async function get(port, route, type = "json") {
  const res = await fetch(url(port) + route, {
    signal: AbortSignal.timeout(6000), redirect: "error", cache: "no-store"
  });
  check(res.status === 200, "Unexpected HTTP " + res.status + " at " + route);
  if (type === "bytes") return Buffer.from(await res.arrayBuffer());
  check(res.headers.get("content-type")?.includes("application/json"), "Expected JSON from " + route);
  return res.json();
}

async function startDependencies(c, details, children, signal, hooks = {}) {
  const { spawnService = service, fetchCheck = get, buildRoot = BUILDS } = hooks;
  let complete = false;
  try {
    if (signal?.aborted) return;
    if (c.studio) {
      const cache = path.join(buildRoot, details.studio.viteCacheName);
      fs.mkdirSync(cache, { recursive: true });
      try {
        fs.writeFileSync(path.join(cache, BUILD_OWNER_MARKER),
          JSON.stringify({ managedBy: "startShow", kind: "vite-cache", name: details.studio.viteCacheName }),
          { flag: "wx", flush: true });
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
      const ready = await spawnService("Studio", process.execPath, ["--input-type=module", "-e", VITE,
        String(c.studioPort), devicePolicy(c), cache], c.studioDir, children,
        { signal, offline: c.offline, env: buildStudioEnv(process.env, c.lotteryPort) });
      if (signal?.aborted) return;
      check(ready.port === c.studioPort && ready.engine === "Vite" && ready.version === details.studio.vite,
        "Wrong Studio service version or port");
      if (signal?.aborted) return;
      const agent = await fetchCheck(c.studioPort, "/api/agent/status");
      if (signal?.aborted) return;
      check(agent?.ok && Array.isArray(agent.clients) && agent.clients.length === agent.connectedClients &&
        Object.hasOwn(agent, "primaryClientId") && Number.isInteger(agent.queueLength), "Invalid Studio Agent response");
      if (signal?.aborted) return;
      const rig = await fetchCheck(c.studioPort, "/" + RIG, "bytes");
      if (signal?.aborted) return;
      check(sha(rig) === details.studio.sha256, "Wrong live Studio model");
    }
    if (signal?.aborted) return;
    complete = true;
  } finally {
    if (!complete || signal?.aborted) await closeChildren(children);
  }
}

async function checkStage(c, dir) {
  for (const file of STAGE_FILES) {
    const route = file === "index.html" ? "/" : "/" + file;
    const body = await get(c.lotteryPort, route, "bytes");
    check(body.length && body.equals(fs.readFileSync(path.join(dir, file))), "Unexpected deployed file " + file);
  }
  const stage = await get(c.lotteryPort, "/api/state?view=stage");
  const admin = await get(c.lotteryPort, "/api/state?view=admin");
  check(stage.healthOk && admin.health?.ok && !admin.storageError && stage.serverEpoch > 0 &&
    stage.serverEpoch === admin.serverEpoch && stage.version === admin.version &&
    stage.nextRoundId === admin.nextRoundId && admin.director?.studioDisabled === !c.studio &&
    admin.director.offline === c.offline,
    "Lottery identity, state or version mismatch");
  if (c.rehearsal) {
    check(admin.director.rehearsal?.demoVoices === c.demoVoices && admin.director.rehearsal?.enableDevices === c.enableDevices &&
      Boolean(admin.director.rehearsal?.demoBackup) === c.demoBackup &&
      Boolean(admin.director.rehearsal?.demoWhole) === c.demoWhole &&
      Boolean(admin.director.rehearsal?.demoExtra) === c.demoExtra &&
      Boolean(admin.director.rehearsal?.demoAuto) === c.demoAuto &&
      Boolean(admin.director.rehearsal?.demoVideo) === c.demoVideo &&
      !stage.director.rehearsal, "Mismatched rehearsal flags");
    if (c.demoVideo) {
      const route = require("../mediaStore").buildVideoUrl(DEMO_VIDEO);
      const item = admin.videos.items.find(video => video.filename === DEMO_VIDEO);
      check(item?.url === route && !stage.video.active && !admin.videos.active.active &&
        sha(await get(c.lotteryPort, route, "bytes")) === DEMO_VIDEO_SHA,
        "3B practice video is missing, active or invalid");
    }
    if (c.demoVoices) {
      const expected = c.demoAuto ? require("../testing/demoWhole").AUTO_VERSION :
        c.demoExtra ? require("../testing/demoWhole").EXTRA_VERSION :
        c.demoWhole ? require("../testing/demoWhole").VERSION : require("../testing/demoSpeech").VERSION;
      check(admin.director.pack?.activeVersion === expected && !admin.director.pack.error,
        "Spoken rehearsal voice library failed validation");
    }
    if (c.demoBackup) {
      check(admin.director.pack?.edgeVersion === require("../testing/demoBackup").VERSION && !admin.director.pack.error,
        "Spoken rehearsal backup failed validation");
    }
    check((await get(c.lotteryPort, "/api/avatar/audio/launcher-tone.wav", "bytes")).equals(tone()),
      "Rehearsal WAV check failed");
  }
  return {
    version: stage.version, roundId: stage.round?.roundId ?? null, status: stage.round?.status ?? null,
    records: admin.records.length, participants: admin.datasetSummary.participants,
    auditPending: admin.auditPending, settingsWarning: Boolean(admin.director.settingsWarning),
    audioCoverage: Boolean(admin.avatar.cacheCoverage?.allReady), missingVideos: admin.awards.missingVideos.length
  };
}

async function main(argv) {
  const c = config(argv);
  if (c.offline) {
    const env = buildChildEnv(process.env, { offline: true });
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key];
    Object.assign(process.env, env);
  }
  check(Number(process.versions.node.split(".")[0]) >= 22, "Node.js 22 or later is required");
  const children = [];
  let server, app, lock, lease, depsPromise;
  const stop = new AbortController();
  const requestStop = () => stop.abort();
  const stopped = new Promise(resolve => stop.signal.addEventListener("abort", resolve, { once: true }));
  process.once("SIGINT", requestStop);
  process.once("SIGTERM", requestStop);
  try {
    for (const port of c.ports) await portAvailable(port);
    Object.assign(process.env, {
      NO_OPEN: "1", MC_NO_STUDIO: c.studio ? "0" : "1",
      MC_INFERENCE: c.inference, LIVE2D_STUDIO_URL: url(c.studioPort)
    });
    const { createApp } = require("../server");
    let practiceVideo;
    if (c.rehearsal) {
      checkRehearsal(c.rehearsalDir, c);
      checkDemoSources(c);
      if (c.demoVideo) practiceVideo = readPracticeVideo(path.join(ROOT, "server/testing/fixtures", DEMO_VIDEO));
    }
    const info = {
      offline: c.offline, rehearsal: c.rehearsal, demoVoices: c.demoVoices, demoBackup: c.demoBackup,
      ...(c.demoWhole ? {demoWhole:true} : {}), ...(c.demoExtra ? {demoExtra:true} : {}),
      ...(c.demoAuto ? {demoAuto:true} : {}),
      ...(c.demoVideo ? {demoVideo:true} : {}),
      enableDevices: c.enableDevices, inference: c.inference,
      node: process.version, server: require("../package.json").version,
      ports: c.ports, studio: c.studio ? studioInfo(c) : null,
      eventData: c.rehearsal ? "synthetic" : verifyData(c),
      mirror: c.rehearsal || !c.mirrorDir ? null : verifyMirror(c),
      disk: diskInfo(c.rehearsal ? os.tmpdir() : c.cacheDir)
    };
    if (c.checkOnly) {
      log("check", { ...info, build: frontend(c) });
      return;
    }
    lease = await leaseBuild(BUILDS, () => frontend(c), info.studio?.viteCacheName);
    info.build = lease.build;
    if (stop.signal.aborted) return;
    const dirs = await prepareData(c);
    const cache = cacheLocation(dirs.cacheDir);
    const id = sha(Buffer.from(process.platform === "win32" ? cache.toLowerCase() : cache)).slice(0, 32);
    const pipe = process.platform === "win32" ? "\\\\.\\pipe\\onigiri-" + id : path.join(os.tmpdir(), "onigiri-" + id + ".sock");
    lock = net.createServer(socket => socket.destroy());
    await new Promise((resolve, reject) => {
      lock.once("error", err => reject(Object.assign(err, { reason: "The event cache is already in use or unavailable" })));
      lock.listen(pipe, resolve);
    });
    // Carry the boundary with either directory if an operator moves it on
    // its own. Upgrade older rehearsals only after claiming their cache.
    if (c.rehearsal) {
      for (const folder of [dirs.dataDir, dirs.cacheDir]) {
        const marker = path.join(folder, SYNTHETIC);
        if (!fs.existsSync(marker)) fs.writeFileSync(marker, "synthetic", { flag: "wx", flush: true });
      }
    }
    // A second process must not inject a video into a running rehearsal.
    if (c.rehearsal && c.demoVideo && !checkPracticeVideo(dirs.dataDir, true)) {
      fs.writeFileSync(path.join(dirs.dataDir, "videos", DEMO_VIDEO), practiceVideo, { flag: "wx", flush: true });
    }
    depsPromise = startDependencies(c, info, children, stop.signal);
    depsPromise.catch(() => {});
    await Promise.race([depsPromise, stopped]);
    if (stop.signal.aborted) return;
    app = createApp({
      ...dirs,
      ...(c.mirrorDir ? { mirrorDir: c.mirrorDir } : {}),
      offline: c.offline,
      staticDir: info.build.dir,
      watchFiles: true,
      live2dStudioUrl: url(c.studioPort)
    });
    server = http.createServer((req, res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Permissions-Policy", devicePolicy(c));
      app(req, res);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: HOST, port: c.lotteryPort, exclusive: true }, resolve);
    });
    const health = await checkStage(c, info.build.dir);
    check(children.every(child => child.running()), "A service exited during startup");
    const base = url(c.lotteryPort);
    if (c.rehearsal) {
      console.log(c.enableDevices ? "REHEARSAL ONLY - devices require manual activation."
        : "REHEARSAL ONLY - no physical camera or microphone.");
      console.log(c.demoBackup ? "Offline demo - 70 voice combinations with synthetic Cantonese backup." :
        c.demoVoices ? "Offline demo - 70 voice combinations. Backup uses test tones." : "Test tones only.");
      if (c.demoWhole) console.log("Whole-phrase rehearsal - lively + excited. Countdown, congratulations and bonus." +
        (c.demoExtra ? " Includes the photo invitation and redraw." : ""));
      if (c.demoAuto) console.log("Also use ten complete Cantonese takes for automatic draws and awards.");
      if (c.demoVideo) console.log("3B rehearsal - select " + DEMO_VIDEO + " manually from the Admin video list.");
    }
    if (c.offline) console.log("Offline playback - no network speech synthesis or pre-baking.");
    console.log("Stage   " + base + "/");
    console.log("Admin   " + base + "/admin.html");
    console.log("Press Ctrl+C or enter stop to close the services started here.");
    log("ready", { ...info, eventData: health, stage: base + "/", admin: base + "/admin.html",
      rehearsalDir: dirs.root });
    if (!health.audioCoverage || health.missingVideos || health.auditPending || health.settingsWarning) {
      log("warning", { reason: "Review audio coverage, linked videos, settings and audit indicators in Admin" });
    }
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", input => { if (input.trim().toLowerCase() === "stop") requestStop(); });
    await stopped;
  } finally {
    process.stdin.pause();
    const hadServer = Boolean(server?.address());
    if (server?.listening) {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    try { await app?.closeWatcher(); }
    finally {
      await closeChildren(children);
      if (depsPromise) {
        let timer;
        await Promise.race([depsPromise.catch(() => {}), new Promise(resolve => { timer = setTimeout(resolve, 1000); })]);
        clearTimeout(timer);
      }
      if (lock?.listening) await new Promise(resolve => lock.close(resolve));
      lease?.release();
      if (hadServer || children.length) log("stopped");
    }
  }
}

function formatErrorReason(err) {
  if (err?.reason) return err.reason;
  if (err?.code === "MODULE_NOT_FOUND") {
    const firstLine = typeof err.message === "string" ? err.message.split(/\r?\n/)[0].trim() : "";
    const detail = firstLine ? `${err.code}: ${firstLine}` : err.code;
    return `${detail} (run npm ci in server/ or product/)`;
  }
  return err?.code || "Invalid local configuration or missing dependency";
}

module.exports = { VITE, leaseBuild, pruneShowDist, BUILD_OWNER_MARKER, BUILDS,
  verifyData, service, SERVICE_STARTUP_TIMEOUT_MS,
  verifyMirror, buildChildEnv, buildStudioEnv, closeChildren, startDependencies,
  formatErrorReason };

if (require.main === module) {
  main(process.argv.slice(2)).catch(err => {
    log("error", { reason: formatErrorReason(err) });
    process.exitCode = 1;
  });
}
