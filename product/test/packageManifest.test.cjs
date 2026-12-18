const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const raw = fs.readFileSync(path.resolve(__dirname, "..", "package.json"), "utf8");
const pkg = JSON.parse(raw);

test("package scripts form a plain object", () => {
  assert.ok(pkg.scripts && Object.getPrototypeOf(pkg.scripts) === Object.prototype);
});

test("npm test invokes the product test runner", () => {
  assert.match(pkg.scripts.test, /^\s*node\s+(?:\.\/)?scripts\/run-tests\.cjs(?:\s|$)/);
  const runner = path.resolve(__dirname, "..", "scripts", "run-tests.cjs");
  assert.ok(fs.statSync(runner).isFile());
});

test("npm run build invokes webpack in production mode", () => {
  assert.match(pkg.scripts.build, /^\s*webpack(?:\s+[^;&|\s]+)*\s+--mode=production(?:\s|$)/);
});

test("package declares a Node.js floor of at least 22", () => {
  const floor = pkg.engines?.node;
  assert.equal(typeof floor, "string");
  const match = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(floor);
  assert.ok(match, "Expected engines.node in >=major.minor.patch format");
  assert.ok(Number(match[1]) >= 22);
});

test("package has no install, packaging, publish or uninstall hooks", () => {
  const hooks = [
    "preinstall", "install", "postinstall", "prepare", "preprepare", "postprepare",
    "prepack", "postpack", "prepublish", "prepublishOnly", "publish", "postpublish",
    "preuninstall", "uninstall", "postuninstall",
  ];
  for (const hook of hooks) {
    assert.equal(Object.hasOwn(pkg.scripts, hook), false, "Forbidden hook: " + hook);
  }
});

function* strings(value) {
  if (typeof value === "string") {
    yield value;
  } else if (value && typeof value === "object") {
    for (const child of Object.values(value)) yield* strings(child);
  }
}

const checks = [
  ["Windows drive paths", /[a-zA-Z]:[\\/]/],
  ["UNC paths", /\\\\[^\\]/],
  ["Unix user paths", /(?:^|[\s"'=])\/(?:Users|home)\//],
  ["local dependency protocols", /\b(?:file|link):/i],
  ["credentialed URLs", /[a-z]+:\/\/[^/\s@]+:[^/\s@]+@/i],
  ["secret tokens or private keys", /ghp_|github_pat_|AKIA|BEGIN .*PRIVATE KEY|xox[baprs]-/],
];

for (const [label, pattern] of checks) {
  test("package manifest contains no " + label, () => {
    // Keep potentially sensitive matches out of assertion output.
    assert.equal(pattern.test(raw), false, "Found " + label + " in raw JSON");
    for (const value of strings(pkg)) {
      assert.equal(pattern.test(value), false, "Found " + label + " in decoded JSON");
    }
  });
}
