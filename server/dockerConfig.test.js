"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const sparse = !fs.existsSync(path.join(ROOT, "Dockerfile")) &&
  !fs.existsSync(path.join(ROOT, ".gitignore"));
const options = sparse ? { skip: "Root Docker/ignore files absent in sparse checkout" } : {};

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");
}

function lines(file) {
  return read(file).split("\n").map(line => line.trim())
    .filter(line => line && !line.startsWith("#"));
}

test("Docker installs locked production dependencies and checks assets as node", options, () => {
  const instructions = lines("Dockerfile").join("\n").replace(/\\\n/g, "");
  const steps = instructions.split("\n");
  assert.equal(steps[0], "FROM node:22-bookworm-slim");
  const env = steps.filter(step => /^ENV /i.test(step));
  assert.deepEqual(env, [steps[1]]);
  assert.deepEqual(env[0].slice(4).split(/\s+/).sort(), [
    "HOST=0.0.0.0", "MC_NO_STUDIO=1", "NODE_ENV=production",
    "NO_OPEN=1", "PORT=18888"
  ]);

  // Pin the copy sources and destinations together with the context allowlist below.
  const smoke = steps.find(step => step.startsWith("RUN node -e "));
  assert.ok(smoke);
  for (const fragment of [
    "require('./server.js')", "require('./scripts/container-health.js')",
    "require('./sfxStore.js')", "for (const name of SFX_CATALOG)",
    "resolveSfxFile(name)", "fs.accessSync(asset.filePath, fs.constants.R_OK)"
  ]) assert.ok(smoke.includes(fragment), fragment);

  assert.deepEqual(steps.slice(2), [
    "WORKDIR /app/server",
    "COPY server/package.json server/package-lock.json ./",
    "RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && rm -rf /root/.npm",
    "COPY server/*.js ./",
    "COPY server/assets/sfx/*.wav ./assets/sfx/",
    "COPY server/scripts/container-health.js server/scripts/eventPaths.cjs ./scripts/",
    "COPY product/src/lottery/lotteryEngine.cjs /app/product/src/lottery/",
    "USER node",
    smoke,
    "WORKDIR /app/product/dist",
    "EXPOSE 18888",
    'HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 CMD ["node", "../../server/scripts/container-health.js"]',
    'CMD ["node", "../../server/server.js"]'
  ]);
});

// Check the repository's block-style YAML without loading a YAML package.
// Keep indentation so service and mount read_only settings cannot substitute for each other.
test("lottery has a read-only root, loopback port and isolated rehearsal mounts", options, () => {
  const yaml = read("docker-compose.yml").split("\n")
    .filter(line => line.trim() && !line.trimStart().startsWith("#")).join("\n");
  assert.match(yaml, /^services:\n  lottery:\n/);
  const blocks = yaml.split("\n").slice(2).join("\n").split(/\n(?=    \w)/);
  const fields = new Map(blocks.map(block => {
    const match = /^    (\w+):[ \n]([\s\S]+)$/.exec(block);
    assert.ok(match, block);
    return [match[1], match[2]];
  }));
  assert.equal(fields.size, blocks.length, "duplicate service keys");
  assert.deepEqual([...fields.keys()].sort(), [
    "build", "cap_drop", "environment", "healthcheck", "init", "ports",
    "read_only", "security_opt", "volumes"
  ]);
  assert.equal(fields.get("build"), "      context: .\n      dockerfile: Dockerfile");
  assert.equal(fields.get("init"), "true");
  assert.equal(fields.get("read_only"), "true");
  assert.equal(fields.get("cap_drop"), "      - ALL");
  assert.equal(fields.get("security_opt"), "      - no-new-privileges:true");
  assert.equal(fields.get("environment"), '      MC_NO_STUDIO: "1"');
  assert.equal(fields.get("ports"), '      - "127.0.0.1:${LOTTERY_REHEARSAL_PORT:-18888}:18888"');
  assert.equal(fields.get("healthcheck"), [
    '      test: ["CMD", "node", "../../server/scripts/container-health.js"]',
    "      interval: 15s", "      timeout: 5s", "      retries: 3", "      start_period: 10s"
  ].join("\n"));

  const mounts = fields.get("volumes").split(/^      - type: bind\n/m);
  assert.equal(mounts.shift(), "");
  assert.equal(mounts.length, 3);
  for (const target of ["/app/product/dist", "/app/server/data", "/app/server/cache"]) {
    const mount = mounts.find(item => item.includes("        target: " + target + "\n"));
    assert.ok(mount, target);
    const [source, ...settings] = mount.trimEnd().split("\n");
    assert.match(source, /^        source: "\$\{LOTTERY_REHEARSAL_DIR:\?[^}]+\}\/(dist|data|cache)"$/);
    assert.ok(source.endsWith("/" + path.basename(target) + '"'));
    assert.deepEqual(settings, [
      "        target: " + target,
      ...(target === "/app/product/dist" ? ["        read_only: true"] : []),
      "        bind:", "          create_host_path: false"
    ]);
  }
});

// Docker patterns are rooted at the context. A matching directory also matches
// its descendants, and **/ can consume zero directories.
function dockerMatcher(rules) {
  const patterns = rules.map(rule => {
    const glob = rule.replace(/^!/, "").replace(/^\/|\/$/g, "");
    const pattern = glob.replace(/\*\*\/|\*\*|\*|[.+?^$(){}|[\]\\]/g, token => {
      if (token === "**/") return "(?:.*/)?";
      if (token === "**") return ".*";
      if (token === "*") return "[^/]*";
      return "\\" + token;
    });
    return { ignored: !rule.startsWith("!"), regex: new RegExp("^" + pattern + "(?:/|$)") };
  });
  return file => {
    let ignored = false;
    for (const pattern of patterns) {
      if (pattern.regex.test(file)) ignored = pattern.ignored;
    }
    return ignored;
  };
}

function runtimeFiles() {
  const modules = new Set(["server/server.js", "server/scripts/container-health.js"]);
  // Set iteration visits newly discovered modules and terminates on cycles.
  for (const file of modules) {
    const requires = /\brequire\s*\(\s*(['"])(\.\.?\/[^'"]+)\1\s*\)/g;
    for (const [, , specifier] of read(file).matchAll(requires)) {
      if (specifier.startsWith("./testing/")) continue;
      const resolved = require.resolve(path.resolve(ROOT, path.dirname(file), specifier));
      modules.add(path.relative(ROOT, resolved).split(path.sep).join("/"));
    }
  }

  // Read the literal catalog without executing sfxStore (which imports Express).
  const catalog = /const SFX_CATALOG = Object\.freeze\((\[[^\]]+\])\)/.exec(read("server/sfxStore.js"));
  assert.ok(catalog);
  const sounds = JSON.parse(catalog[1]);
  assert.equal(new Set(sounds).size, 4);
  for (const sound of sounds) assert.match(sound, /^[\w-]+\.wav$/);
  return ["Dockerfile", "server/package.json", "server/package-lock.json",
    ...modules, ...sounds.map(name => "server/assets/sfx/" + name)];
}

test("Docker context admits exactly the runtime dependency graph and assets", options, () => {
  const rules = lines(".dockerignore");
  const files = runtimeFiles();
  const deny = [
    ".git", ".git/**", "artifacts", "artifacts/**", ".codex-tasks", ".codex-tasks/**",
    "**/node_modules", "**/node_modules/**", "*.onnx", "*.pth", "*.safetensors", "*.tmp",
    ".env", ".env.*", "server/cache", "server/cache/**", "server/cache/state.json",
    "server/data", "server/data/**", "**/*.test.js", "**/*.test.cjs", "**/*.test.mjs"
  ];
  assert.equal(rules[0], "**");
  assert.deepEqual(rules.slice(-deny.length).sort(), deny.slice().sort());
  const allow = rules.slice(1, -deny.length);
  const directories = new Set();
  for (const file of files) {
    let dir = path.posix.dirname(file);
    while (dir !== ".") {
      directories.add(dir);
      dir = path.posix.dirname(dir);
    }
  }
  const expected = files.map(file => "!" + file);
  for (const dir of directories) expected.push("!" + dir + "/", dir + "/*");
  assert.deepEqual(allow.slice().sort(), expected.sort());
  const ignored = dockerMatcher(rules);
  const excluded = dockerMatcher(deny);
  for (const file of files) {
    assert.ok(fs.statSync(path.join(ROOT, file)).isFile(), file);
    assert.equal(excluded(file), false, file);
    assert.equal(ignored(file), false, file);
  }
  for (const dir of directories) {
    assert.equal(ignored(dir + "/unlisted.js"), true, dir);
  }
  for (const file of [
    ".git", ".git/config", "artifacts/mc-onnx/Scripts/python.exe",
    "artifacts/llvc/KoeAI-LLVC.llvc.onnx", ".codex-tasks/task.md",
    "node_modules/pkg/index.js", "server/node_modules/express/index.js",
    "product/node_modules/webpack/index.js", "model.onnx", "nested/weights.pth",
    "nested/model.safetensors", "scratch/upload.tmp", "server/cache/state.json",
    "server/cache/state.json.bak", "server/cache/lottery_results.csv",
    "server/data/recorded_clips/sample.wav",
    "server/data/participants.csv", "server/data/awards.csv", "server/server.test.js",
    "server/dockerConfig.test.js", ".env", ".env.local", "interaction/cloud/.dev.vars"
  ]) assert.equal(ignored(file), true, file);
});

test("Git ignores local tooling, models, secrets and event state", options, () => {
  const rules = lines(".gitignore");
  for (const rule of [
    "migration-assets*/", "*-migration-assets*/", "shenzhen-migration-assets-*/",
    "*.onnx", "*.pth", "*.pt", "*.safetensors", "*.ckpt", "*.bin",
    ".venv/", "venv/", ".venv-*/", "*.pyo", ".pytest_cache/",
    ".playwright-mcp/", ".browsers/", "playwright-report/", "test-results/",
    "*.tmp", "*.bak", "Thumbs.db", ".env", ".env.local", ".env.*.local",
    "interaction/cloud/.dev.vars", "server/cache/", "artifacts/", ".codex-tasks/",
    "interaction-data/", "server/data/videos/*"
  ]) assert.ok(rules.includes(rule), rule);
  assert.ok(rules.lastIndexOf("!server/data/videos/.gitkeep") > rules.lastIndexOf("server/data/videos/*"));
  const clips = rules.indexOf("server/data/recorded_clips/*");
  assert.ok(clips >= 0);
  assert.equal(rules[clips + 1], "!server/data/recorded_clips/.gitkeep");
});
