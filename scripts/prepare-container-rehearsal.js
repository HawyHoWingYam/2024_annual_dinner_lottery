const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function prepare() {
  const productDir = path.resolve(__dirname, "../product");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "onigiri-rehearsal-"));
  const dataDir = path.join(root, "data");
  const distDir = path.join(root, "dist");
  fs.mkdirSync(dataDir);
  fs.mkdirSync(path.join(root, "cache"));
  fs.mkdirSync(path.join(dataDir, "videos"));
  const csv = {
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
  for (const [name, rows] of Object.entries(csv)) {
    fs.writeFileSync(path.join(dataDir, name + ".csv"), "\uFEFF" + rows.join("\r\n") + "\r\n", { flag: "wx" });
  }
  // Never reuse the live dist directory. Webpack cleans its output path.
  const webpack = require.resolve("webpack/bin/webpack.js", { paths: [productDir] });
  execFileSync(process.execPath, [webpack, "--mode=production", "--output-path", distDir], {
    cwd: productDir, windowsHide: true, stdio: ["ignore", "pipe", "inherit"], maxBuffer: 4 * 1024 * 1024
  });
  for (const file of ["index.html", "admin.html", "admin.js", "lottery.js", "img/onigiri-winner.svg"]) {
    fs.accessSync(path.join(distDir, file), fs.constants.R_OK);
  }
  return root;
}

if (require.main === module) {
  try { console.log(prepare()); }
  catch (err) {
    console.error(err.stdout?.toString() || err.message);
    process.exitCode = 1;
  }
}

module.exports = { prepare };
