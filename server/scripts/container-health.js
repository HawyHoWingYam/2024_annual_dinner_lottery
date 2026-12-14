const fs = require("node:fs");
const path = require("node:path");

async function check(baseUrl, dataDir, cacheDir) {
  for (const dir of [dataDir, cacheDir]) fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
  const signal = AbortSignal.timeout(4000);
  const pages = [["/", "lottery.js"], ["/admin.html", "admin.js"]];
  for (const [route, bundle] of pages) {
    const page = await fetch(baseUrl + route, { signal });
    if (!page.ok || !(await page.text()).includes(bundle)) throw new Error("Missing page " + route);
    const asset = await fetch(baseUrl + "/" + bundle, { method: "HEAD", signal });
    if (!asset.ok || !asset.headers.get("content-type")?.includes("javascript")) {
      throw new Error("Missing client bundle " + bundle);
    }
  }
  const response = await fetch(baseUrl + "/api/state?view=stage", { signal });
  if (!response.ok || !(await response.json()).healthOk) throw new Error("Lottery data not ready");
}

if (require.main === module) {
  check("http://127.0.0.1:" + (process.env.PORT || "18888"),
    path.resolve(__dirname, "../data"), path.resolve(__dirname, "../cache"))
    .catch(err => { console.error(err.message); process.exitCode = 1; });
}

module.exports = { check };
