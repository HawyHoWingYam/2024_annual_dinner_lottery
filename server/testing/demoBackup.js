"use strict";

// Offline installer for the fixed fictional fixture only. No engine, CSV,
// production packs or generator are imported by the rehearsal server.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {exampleShow, VOICES} = require("./demoSpeech");
const {digest, buildExpectedClipPlan, planSignature, publicCaption, sanitizeNonTieredText} = require("../speechPlan");
const {audioInfo} = require("../audioFormat");
const {prepareJobs, validateManifest, readBytes, audioFileName, createPackStore} = require("../audioPacks");

const VERSION = "demo-backup-v1";
const SOURCE = path.resolve(__dirname, "../../artifacts", VERSION);
const SUMMARY = Object.freeze({
  version: VERSION, synthetic: true, channel: "edge", roles: 2, entries: 84,
  assets: 72, nameTakes: 32, publicTakes: 40
});

function demoBackupJobs() {
  const jobs = prepareJobs(exampleShow(), {
    version: VERSION, channel: "edge", roles: VOICES.map(voiceId => ({voiceId}))
  });
  const takes = new Map(jobs.entries.map(row => [row.takeId, row]));
  const names = [...takes.values()].filter(row => row.category === "award-winner");
  if (jobs.entries.length !== SUMMARY.entries || takes.size !== SUMMARY.assets ||
      names.length !== SUMMARY.nameTakes || jobs.roles.length !== SUMMARY.roles) {
    throw new Error("虛構示範原稿或聲線數量有變。");
  }
  return {...jobs, synthetic: true, demoModel: VERSION, reviewStatus: "synthetic-unreviewed"};
}

function resolvePath(value) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new Error("示範路徑無效。");
  }
  return path.resolve(value);
}

function realPath(p) {
  return (fs.realpathSync.native || fs.realpathSync)(p);
}

function samePath(a, b) {
  const left = resolvePath(a);
  const right = resolvePath(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function matchesRoot(parent, root) {
  return samePath(parent, root) || samePath(parent, realPath(root)) ||
    samePath(parent, path.join(os.tmpdir(), path.basename(root)));
}

function directory(dir, optional = false) {
  const stat = fs.lstatSync(dir, {throwIfNoEntry:false});
  if (!stat && optional) return;
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error("示範只接受本機實體資料夾。");
}

function physical(dir) {
  // Windows can give the system temp folder an 8.3 spelling. Resolve that
  // trusted prefix only, while rejecting redirection below the fixture root.
  const tmp = path.resolve(os.tmpdir());
  const resolved = resolvePath(dir);
  directory(resolved);
  const rel = path.relative(tmp, resolved);
  const expected = !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep)
    ? path.join(realPath(tmp), rel) : resolved;
  if (!samePath(realPath(resolved), expected)) {
    throw new Error("示範只接受本機實體資料夾。");
  }
}

function decode(bytes) {
  return new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(bytes);
}

function markerMatches(file, expected) {
  const stat = fs.lstatSync(file, {throwIfNoEntry:false});
  if (!stat?.isFile() || stat.isSymbolicLink()) return false;
  try {
    return decode(readBytes(file, 64)) === expected;
  } catch {
    return false;
  }
}

function isolated(root) {
  root = resolvePath(root);
  const original = path.resolve(os.tmpdir());
  const parent = path.dirname(root);
  if ((!samePath(parent, original) && !samePath(parent, realPath(original))) ||
      !/^mc-e2e-[\w-]+$/.test(path.basename(root))) {
    throw new Error("只可在隔離的 mc-e2e 臨時資料夾使用示範備播。");
  }
  physical(root);
  const mark = path.join(root, "synthetic.only");
  if (!markerMatches(mark, "isolated")) {
    throw new Error("缺少隔離場次標記。");
  }
}

// A test can build its own package only immediately below its isolated root.
function sourceFolder(source = SOURCE, cacheRoot) {
  const folder = resolvePath(source);
  const parent = path.dirname(folder);
  if (!samePath(folder, SOURCE)) {
    if (path.basename(folder) !== VERSION || (cacheRoot && !matchesRoot(parent, cacheRoot))) {
      throw new Error("只接受專用 demo-backup-v1 來源。");
    }
    isolated(parent);
  }
  physical(parent);
  return folder;
}

function packageInfo(bytes) {
  const info = audioInfo(bytes, "mp3");
  if (info.rate !== 24000 || info.channels !== 1 || info.durationMs < 500) {
    throw new Error("示範備播需要完整的 24 kHz 單聲道 MP3。");
  }
  return info;
}

function assertNonTieredEntries(entries) {
  function check(text, split = false) {
    let pub = publicCaption(text);
    if (split) pub = pub.replace(/^[\s|/、,，]+|[\s|/、,，]+$/g, "");
    if (sanitizeNonTieredText(pub) !== pub || /\b(?:PRIVATE-\d+|NAME-\d+-\d+)\b/i.test(pub)) {
      throw new Error("示範對白不可包含分級或內部識別詞彙。");
    }
  }
  for (const row of entries) {
    check(row.text);
    check(row.spokenText);
    if (Array.isArray(row.segments)) for (const segment of row.segments) check(segment?.text, true);
  }
}

function preflightDemoBackup(source = SOURCE) {
  const folder = sourceFolder(source);
  if (!fs.lstatSync(folder, {throwIfNoEntry:false})) throw new Error("欠缺示範備播 artifacts/demo-backup-v1。");
  physical(folder);
  const file = path.join(folder, "manifest.json");
  if (!fs.lstatSync(file, {throwIfNoEntry:false})) throw new Error("示範備播未完成，請先完成 demo-backup-v1。");
  let manifest;
  try {
    const json = decode(readBytes(file, 2 * 1024 * 1024));
    if (json.includes("\r\n")) throw new Error("CRLF");
    manifest = JSON.parse(json);
  } catch {
    throw new Error("虛構備播標記、聲線或錄音數量不符。");
  }
  const expected = demoBackupJobs();
  if (manifest?.version !== VERSION || manifest.demoModel !== VERSION || manifest.synthetic !== true ||
      manifest.reviewStatus !== expected.reviewStatus || manifest.channel !== "edge" ||
      manifest.style !== "original" || manifest.model !== expected.model ||
      manifest.planHash !== expected.planHash || JSON.stringify(manifest.roles) !== JSON.stringify(expected.roles) ||
      !Array.isArray(manifest.entries) || manifest.entries.length !== SUMMARY.entries ||
      manifest.entries.some(row => row?.ext !== "mp3" || row.timingSource !== "estimated") ||
      new Set(manifest.entries.map(row => row.sha256)).size !== SUMMARY.assets) {
    throw new Error("虛構備播標記、聲線或錄音數量不符。");
  }
  assertNonTieredEntries(manifest.entries);
  const takes = validateManifest(manifest, {...exampleShow(), synthetic:true, edgeOnly:true});
  const audio = path.join(folder, "audio");
  physical(audio);
  for (const row of takes.values()) {
    const bytes = readBytes(path.join(audio, audioFileName(row)));
    if (digest(bytes) !== row.sha256 || packageInfo(bytes).durationMs !== row.durationMs) {
      throw new Error("示範備播錄音摘要或長度不符。");
    }
  }
  return {...SUMMARY};
}

async function installDemoBackup(cacheDir, {awardsSections, prizes}, source = SOURCE) {
  const cache = resolvePath(cacheDir);
  const root = path.dirname(path.dirname(cache));
  if (!samePath(cache, path.join(root, "data", "audio_cache"))) {
    throw new Error("只接受隔離場次的示範音庫。");
  }
  isolated(root);
  physical(path.dirname(cache));
  physical(cache);
  const packs = path.join(cache, "packs");
  const packsStat = fs.lstatSync(packs, {throwIfNoEntry:false});
  if (packsStat) physical(packs);
  const marker = path.join(cache, ".synthetic-testing");
  if (!markerMatches(marker, "synthetic")) {
    throw new Error("缺少隔離音庫標記。");
  }
  const data = {awardsSections, prizes, edgeOnly: true, synthetic: true};
  if (planSignature(buildExpectedClipPlan(data)) !== demoBackupJobs().planHash) {
    throw new Error("備播只支援內建虛構名單、讀音及獎品。");
  }
  const folder = sourceFolder(source, root);
  preflightDemoBackup(folder);
  // importPack checks every byte again as it stages the edge layer atomically.
  try {
    return await createPackStore(cache).importPack(folder, data);
  } catch (error) {
    if (!packsStat) {
      try { fs.rmdirSync(packs); } catch { /* Missing or in use. Preserve the import error. */ }
    }
    throw error;
  }
}

module.exports = {
  VERSION, SOURCE, SUMMARY, demoBackupJobs, preflightDemoBackup, installDemoBackup,
  sourceFolder, packageInfo, physical, assertNonTieredEntries
};
