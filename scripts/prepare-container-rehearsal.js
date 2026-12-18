const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { parseArgs } = require("node:util");
const defaultProduct = path.resolve(__dirname, "../product");

function buildSyntheticCsv() {
  return {
    participants: [
      "ticket_no,participant_id,name,department,group,role,eligible",
      ...Array.from({ length: 16 }, (_, i) => ["T" + i, "ID" + i, "演示" + (i + 1), "測試部", "TEST", "FT", "Y"].join(","))
    ],
    pool_quotas: ["pool,group,role,winner_quota,allowed_tiers", "Test,TEST,FT,11,Small|Grand"],
    prizes: [
      "prize_id,label,item_name,sub_items,tier,count,draw_count",
      "P1,第二輪,旅行禮券,,Grand,1,1",
      "P2,第一輪,暖心小禮物,,Small,10,10"
    ],
    awards: ["section_id,section_title,name,department", "A1,測試頒獎,演示甲,測試部", "A1,測試頒獎,演示乙,測試部"]
  };
}

function checkOnly({ productDir = defaultProduct } = {}) {
  productDir = path.resolve(productDir);
  require.resolve("webpack/bin/webpack.js", { paths: [productDir] });
  const parsers = require("../server/csvData");
  const { validateDataset } = require("../product/src/lottery/lotteryEngine.cjs");
  const csv = buildSyntheticCsv();
  function parse(name, parser, count) {
    const { rows, errors } = parser(csv[name].join("\r\n"));
    if (errors.length || rows.length !== count) throw Error("Invalid synthetic " + name);
    return rows;
  }
  const participants = parse("participants", parsers.parseParticipantsCsv, 16);
  const prizes = parse("prizes", parsers.parsePrizesCsv, 2);
  const poolQuotas = parse("pool_quotas", parsers.parsePoolQuotasCsv, 1);
  const awards = parse("awards", parsers.parseAwardsCsv, 2);
  if (validateDataset({ participants, prizes, poolQuotas }).errors.length) throw Error("Invalid synthetic dataset");
  return { ok: true, mode: "check-only", productDir, webpackResolved: true,
    participants: participants.length, prizes: prizes.length, awards: awards.length };
}

function buildDist({ productDir, distDir }) {
  // Never reuse the live dist directory. Webpack cleans its output path.
  const webpack = require.resolve("webpack/bin/webpack.js", { paths: [productDir] });
  execFileSync(process.execPath, [webpack, "--mode=production", "--output-path", distDir], {
    cwd: productDir, windowsHide: true, stdio: ["ignore", "pipe", "inherit"], maxBuffer: 4 * 1024 * 1024
  });
}

function prepare({ runWebpack = buildDist } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "onigiri-rehearsal-"));
  try {
    const dataDir = path.join(root, "data");
    const distDir = path.join(root, "dist");
    fs.mkdirSync(dataDir);
    fs.mkdirSync(path.join(root, "cache"));
    fs.mkdirSync(path.join(dataDir, "videos"));
    const csv = buildSyntheticCsv();
    for (const [name, rows] of Object.entries(csv)) {
      fs.writeFileSync(path.join(dataDir, name + ".csv"), "\uFEFF" + rows.join("\r\n") + "\r\n", { flag: "wx" });
    }
    runWebpack({ productDir: defaultProduct, distDir });
    for (const file of ["index.html", "admin.html", "admin.js", "lottery.js", "img/onigiri-winner.svg"]) {
      fs.accessSync(path.join(distDir, file), fs.constants.R_OK);
    }
    return root;
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

function parseCliArgs(argv) {
  const { values } = parseArgs({ args: argv, allowPositionals: false, options: {
    help: { type: "boolean" }, "check-only": { type: "boolean" }
  } });
  return values;
}

if (require.main === module) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help) console.log("Usage: node scripts/prepare-container-rehearsal.js [--help] [--check-only]");
    else if (args["check-only"]) console.log(JSON.stringify(checkOnly(), null, 2));
    else console.log(prepare());
  } catch (err) {
    console.error(err.stdout?.toString() || err.message);
    process.exitCode = 1;
  }
}

module.exports = { prepare, checkOnly, buildSyntheticCsv, parseCliArgs };
