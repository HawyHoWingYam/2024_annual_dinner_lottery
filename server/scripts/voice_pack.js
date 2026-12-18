#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {parseArgs} = require("node:util");
const {createPackStore, readBytes} = require("../audioPacks");
const production = require("../voiceProduction");

const usage = [
  "node server/scripts/voice_pack.js <command> [options]",
  "  prepare   --version ID --out WORK (--model ID | --edge --cache DIR | --edge-beats [--cache DIR])",
  "            (--data DIR | --fixture [--public-only] | --pilot --cache DIR)",
  "            [--role-matrix FILE | --voices LIST --personalities LIST --emotions LIST] [--style original|expressive|edge-beats|colloquial] [--original]",
  "  review    --work WORK [--require-render-origin] [--data DIR] [--cache DIR] [--out HTML] [--public-preview | --inline-local]",
  "  coverage  --work WORK [--strict] [--require-render-origin] [--data DIR] [--cache DIR] [--review JSON] [--role-matrix FILE | --voices LIST --personalities LIST --emotions LIST]",
  "  candidate --work WORK [--comparison DIR] [--automatic-comparison DIR] [--opening-comparison DIR] --selection JSON --version ID --out NEW_WORK [--python EXE]",
  "  build     --work WORK --review JSON --out PACK (--data DIR | --fixture) [--cache DIR] [--require-render-origin]",
  "  install   --pack PACK --cache DIR (--data DIR | --fixture) [--edge]",
  "  verify    --cache DIR (--data DIR | --fixture) [--edge]",
  "  export    --out PACK --cache DIR (--data DIR | --fixture) [--edge]",
  "  rollback  --cache DIR (--data DIR | --fixture) [--edge]",
  "  status    --cache DIR",
  "詳見 docs/voice-production.md。"
].join("\n");

const isolated = "請使用獨立排練快取。";

// The server also supports a custom data directory. Never open its packs
// for a fixture write, even before its first voice pack has been installed.
function checkFixtureLocation(cache) {
  const reserved = path.resolve(__dirname, "..", "data", "audio_cache").toLowerCase();
  const parent = path.dirname(cache);
  const stat = file => fs.lstatSync(file, {throwIfNoEntry:false});
  if (cache.toLowerCase() === reserved) throw new Error(isolated);
  for (const dir of [parent, cache, path.join(cache, "packs")]) {
    const info = stat(dir);
    if (info && !info.isDirectory()) throw new Error(isolated);
  }
  if (stat(parent) && path.join(fs.realpathSync.native(parent), path.basename(cache)).toLowerCase() === reserved) {
    throw new Error(isolated);
  }
  for (const dir of [parent, cache]) {
    if (["participants.csv", "prizes.csv", "pool_quotas.csv", "awards.csv"].some(name => stat(path.join(dir, name)))) {
      throw new Error(isolated);
    }
  }
}

// CLI packs retain the build's fixture flag. Earlier event packs can lack
// that field. The separate rehearsal launcher uses synthetic instead.
function testPack(folder) {
  if (!fs.lstatSync(folder).isDirectory()) throw new Error("音庫只接受本機實體資料夾。");
  const manifest = JSON.parse(readBytes(path.join(folder, "manifest.json"), 64 * 1024 * 1024));
  return manifest.fixture === true || manifest.synthetic === true;
}

function checkInstalled(store, args, command) {
  const s = store.getPackStatus();
  if (args.fixture && s.error) throw new Error(isolated);
  for (const [channel, active, previous] of [
    ["roles", s.activeVersion, s.previousVersion], ["edge", s.edgeVersion, s.previousEdgeVersion]
  ]) {
    const restoring = command === "rollback" && channel === (args.edge ? "edge" : "roles");
    const versions = args.fixture ? [active, previous] : restoring ? [previous] : [];
    for (const version of versions) {
      if (version && testPack(path.join(store.root, channel + "-" + version)) !== Boolean(args.fixture)) {
        throw new Error(isolated);
      }
    }
  }
}

async function main(argv) {
  const extra = ["comparison", "automatic-comparison", "opening-comparison", "selection", "python"];
  const strings = ["model", "version", "cache", "data", "work", "out", "review", "pack", "voices", "personalities", "emotions", "role-matrix", "style", ...extra];
  const flags = ["fixture", "edge", "edge-beats", "public-only", "public-preview", "inline-local", "pilot", "original", "help",
    "strict", "require-render-origin"];
  const {values: args, positionals} = parseArgs({
    args: argv, allowPositionals: true,
    options: Object.fromEntries([
      ...strings.map(key => [key, {type: "string"}]),
      ...flags.map(key => [key, {type: "boolean"}])
    ])
  });
  const [command] = positionals;
  if (args.help || !command) return usage;
  const required = {
    candidate: ["work", "selection", "version", "out"],
    prepare: ["version", "out"], coverage: ["work"], review: ["work"], build: ["work", "review", "out"],
    install: ["pack", "cache"], export: ["out", "cache"], verify: ["cache"], rollback: ["cache"], status: ["cache"]
  };
  if (positionals.length !== 1 || !Object.hasOwn(required, command)) throw new Error(usage);
  if (args.strict && command!=="coverage") throw new Error("--strict 只適用於 coverage。");
  if (args["require-render-origin"] && !["review","coverage","build"].includes(command)) {
    throw new Error("--require-render-origin 只適用於 review、coverage、build。");
  }
  for (const key of required[command]) if (!args[key]) throw new Error("欠缺 --" + key);
  if (command==="candidate") {
    if (Object.keys(args).some(key=>![...required.candidate,...extra].includes(key))) {
      throw new Error("候選工作只接受來源工作、比較目錄、選擇清單、新版本、輸出及 Python。");
    }
    if (!args.comparison && !args["automatic-comparison"] && !args["opening-comparison"]) throw new Error("欠缺聲卡、自動主持或開獎比較頁。");
    return require("../voiceCandidate").candidate(args);
  }
  if (extra.some(key=>Object.hasOwn(args,key))) throw new Error("只有 candidate 可使用比較資料及 Python 選項。");
  if (args["public-only"] && command !== "prepare") throw new Error("--public-only 只適用於 prepare。");
  if (args.pilot && command !== "prepare") throw new Error("--pilot 只適用於 prepare。");
  if (["prepare", "review", "coverage", "build"].includes(command)) return production[command](args);
  const cache = path.resolve(args.cache);
  const writing = ["install", "rollback"].includes(command);
  if (args.fixture && writing) checkFixtureLocation(cache);
  if (command === "install" && testPack(args.pack) !== Boolean(args.fixture)) {
    throw new Error("音庫來源與 --fixture 或 --data 不符。" + isolated);
  }
  const store = createPackStore(cache);
  if (command === "status") return store.getPackStatus();
  if (writing) checkInstalled(store, args, command);
  const options = {...production.loadShow(args), edgeOnly: Boolean(args.edge), fixture: Boolean(args.fixture)};
  switch (command) {
    case "install": return store.importPack(args.pack, options);
    case "verify": return store.verifyPack(options);
    case "export": return store.exportPack(args.out, options);
    case "rollback": return store.rollbackPack(options);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(result => {
    console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  }).catch(error => {
    if (error.report) console.log(JSON.stringify(error.report, null, 2));
    console.error(error.message);
    process.exitCode = Number.isInteger(error.exitCode) ? error.exitCode : 1;
  });
}

module.exports = main;
