"use strict";

// Offline installer for the fixed fictional fixture only. No engine, CSV,
// production packs or generator are imported by the rehearsal server.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {exampleShow, VOICES} = require("./demoSpeech");
const {digest, buildExpectedClipPlan, planSignature} = require("../speechPlan");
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

function physical(dir) {
  // Windows can give the system temp folder an 8.3 spelling. Resolve that
  // trusted prefix only, while rejecting redirection below the fixture root.
  const tmp = path.resolve(os.tmpdir());
  const rel = path.relative(tmp, dir);
  const expected = !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep)
    ? path.join(fs.realpathSync(tmp), rel) : dir;
  if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory() || path.relative(expected, fs.realpathSync(dir)) !== "") {
    throw new Error("示範只接受本機實體資料夾。");
  }
}

function isolated(root) {
  if (path.dirname(root) !== path.resolve(os.tmpdir()) || !/^mc-e2e-[\w-]+$/.test(path.basename(root))) {
    throw new Error("只可在隔離的 mc-e2e 臨時資料夾使用示範備播。");
  }
  physical(root);
  const mark = path.join(root, "synthetic.only");
  if (!fs.existsSync(mark) || readBytes(mark, 64).toString() !== "isolated") {
    throw new Error("缺少隔離場次標記。");
  }
}

// A test can build its own package only immediately below its isolated root.
function sourceFolder(source = SOURCE, cacheRoot) {
  const folder = path.resolve(source);
  const parent = path.dirname(folder);
  if (folder !== SOURCE) {
    if (path.basename(folder) !== VERSION || (cacheRoot && parent !== cacheRoot)) {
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

function preflightDemoBackup(source = SOURCE) {
  const folder = sourceFolder(source);
  if (!fs.existsSync(folder)) throw new Error("欠缺示範備播 artifacts/demo-backup-v1。");
  physical(folder);
  const file = path.join(folder, "manifest.json");
  if (!fs.existsSync(file)) throw new Error("示範備播未完成，請先完成 demo-backup-v1。");
  const manifest = JSON.parse(readBytes(file, 2 * 1024 * 1024).toString("utf8"));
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
  const cache = path.resolve(cacheDir);
  const root = path.dirname(path.dirname(cache));
  if (cache !== path.join(root, "data", "audio_cache")) {
    throw new Error("只接受隔離場次的示範音庫。");
  }
  isolated(root);
  physical(path.dirname(cache));
  physical(cache);
  if (fs.existsSync(path.join(cache, "packs"))) physical(path.join(cache, "packs"));
  const marker = path.join(cache, ".synthetic-testing");
  if (!fs.existsSync(marker) || readBytes(marker, 64).toString() !== "synthetic") {
    throw new Error("缺少隔離音庫標記。");
  }
  const data = {awardsSections, prizes, edgeOnly: true, synthetic: true};
  if (planSignature(buildExpectedClipPlan(data)) !== demoBackupJobs().planHash) {
    throw new Error("備播只支援內建虛構名單、讀音及獎品。");
  }
  const folder = sourceFolder(source, root);
  preflightDemoBackup(folder);
  // importPack checks every byte again as it stages the edge layer atomically.
  return createPackStore(cache).importPack(folder, data);
}

module.exports = {
  VERSION, SOURCE, SUMMARY, demoBackupJobs, preflightDemoBackup, installDemoBackup,
  sourceFolder, packageInfo, physical
};
