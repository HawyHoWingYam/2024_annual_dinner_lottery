const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function discoverTestFiles(rootDir) {
  const files = [];
  function visit(dir, recursive) {
    const absolute = path.join(rootDir, dir);
    if (!fs.lstatSync(absolute, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      const relative = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".test.cjs")) files.push(relative);
      if (recursive && entry.isDirectory()) visit(relative, true);
    }
  }
  visit(path.join("src", "lottery"), false);
  visit("test", true);
  return files.sort();
}

function runTests({ rootDir = path.resolve(__dirname, ".."), extraArgs = [], spawn = spawnSync } = {}) {
  const files = discoverTestFiles(rootDir);
  if (!files.length) {
    console.error("No *.test.cjs files found in src/lottery or test under", rootDir);
    return 1;
  }
  const result = spawn(process.execPath, ["--test", ...extraArgs, ...files], {
    cwd: rootDir, stdio: "inherit", windowsHide: true
  });
  if (result.error) {
    console.error(result.error);
    return 1;
  }
  return typeof result.status === "number" ? result.status : 1;
}

module.exports = { discoverTestFiles, runTests };

if (require.main === module) {
  process.exitCode = runTests({ extraArgs: process.argv.slice(2) });
}
