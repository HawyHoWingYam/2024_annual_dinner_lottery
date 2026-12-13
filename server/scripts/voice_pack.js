#!/usr/bin/env node
"use strict";

const path = require("node:path");
const {parseArgs} = require("node:util");
const {createPackStore} = require("../audioPacks");
const production = require("../voiceProduction");

const usage = [
  "node server/scripts/voice_pack.js <command> [options]",
  "  prepare   --version ID --out WORK (--model ID | --edge --cache DIR | --edge-beats [--cache DIR])",
  "            (--data DIR | --fixture | --pilot --cache DIR)",
  "            [--voices LIST] [--personalities LIST] [--emotions LIST] [--original]",
  "  review    --work WORK [--out HTML] [--public-preview]",
  "  build     --work WORK --review JSON --out PACK (--data DIR | --fixture)",
  "  install   --pack PACK --cache DIR (--data DIR | --fixture) [--edge]",
  "  verify    --cache DIR (--data DIR | --fixture) [--edge]",
  "  export    --out PACK --cache DIR (--data DIR | --fixture) [--edge]",
  "  rollback  --cache DIR (--data DIR | --fixture) [--edge]",
  "  status    --cache DIR",
  "詳見 docs/voice-production.md。"
].join("\n");

async function main(argv) {
  const strings = ["model", "version", "cache", "data", "work", "out", "review", "pack", "voices", "personalities", "emotions"];
  const flags = ["fixture", "edge", "edge-beats", "public-preview", "pilot", "original", "help"];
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
    prepare: ["version", "out"], review: ["work"], build: ["work", "review", "out"],
    install: ["pack", "cache"], export: ["out", "cache"], verify: ["cache"], rollback: ["cache"], status: ["cache"]
  };
  if (positionals.length !== 1 || !Object.hasOwn(required, command)) throw new Error(usage);
  for (const key of required[command]) if (!args[key]) throw new Error("欠缺 --" + key);
  if (args.pilot && command !== "prepare") throw new Error("--pilot 只適用於 prepare。");
  if (["prepare", "review", "build"].includes(command)) return production[command](args);
  const cache = path.resolve(args.cache);
  if (args.fixture && ["install","rollback"].includes(command) &&
      cache.toLowerCase() === path.resolve(__dirname,"..","data","audio_cache").toLowerCase()) {
    throw new Error("請使用獨立排練快取。");
  }
  const store = createPackStore(cache);
  if (command === "status") return store.getPackStatus();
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
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = main;
