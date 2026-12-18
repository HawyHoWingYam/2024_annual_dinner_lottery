"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const files = ["Dockerfile", "docker-compose.yml", ".dockerignore"];
const sparse = files.some(file => !fs.existsSync(path.join(ROOT, file)));
const options = sparse ? { skip: "Root Docker/ignore files absent in sparse checkout" } : {};

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");
}

function lines(file) {
  return read(file).split("\n").map(line => line.trim())
    .filter(line => line && !line.startsWith("#"));
}

test("Docker builds from tagged images and installs locked production dependencies safely", options, () => {
  const steps = lines("Dockerfile").join("\n").replace(/\\\n/g, " ").split("\n");
  const images = steps.filter(step => /^FROM\s/i.test(step));
  assert.ok(images.length, "Missing FROM");
  for (const step of images) {
    const image = step.replace(/^FROM\s+(?:--platform=\S+\s+)?/i, "").split(/\s/)[0].split("@")[0];
    assert.match(image, /:[\w][\w.-]*$/);
    assert.doesNotMatch(image, /:latest$/i);
  }

  const installs = [];
  for (const step of steps) {
    assert.doesNotMatch(step, /\b(?:curl|wget|sudo)\b|\bchmod\s+(?:-\S+\s+)*0?777\b|^ADD\s+.*https?:\/\//i);
    if (/^RUN\s/i.test(step)) {
      installs.push(...step.split(/[;&|]/).filter(cmd => /\bnpm\s+ci\b/.test(cmd)));
    }
  }
  assert.ok(installs.length, "Missing npm ci");
  for (const cmd of installs) {
    assert.match(cmd, /\s--omit=dev(?:\s|$)/);
    assert.match(cmd, /\s--ignore-scripts(?:\s|$)/);
  }

  const runtime = steps.slice(steps.lastIndexOf(images.at(-1)));
  const user = runtime.findLastIndex(step => /^USER\s/i.test(step));
  assert.ok(user >= 0, "Missing runtime USER");
  assert.match(runtime[user], /^USER\s+(?!(?:root|0+)(?=:|$))[\w.-]+(?::[\w.-]+)?$/i);
  assert.ok(user < runtime.findIndex(step => /^(?:CMD|ENTRYPOINT|HEALTHCHECK)\s/i.test(step)),
    "Set USER before runtime commands and probes");
  const probes = runtime.filter(step => /^HEALTHCHECK\s/i.test(step));
  assert.ok(probes.length, "Missing runtime HEALTHCHECK");
  for (const probe of probes) assert.match(probe, /^HEALTHCHECK\s+(?:--\S+\s+)*CMD\s+.+/i);
});

// Group the repository's block-style YAML by indentation, keeping nested
// mount properties separate from service-level settings.
function blocks(rows) {
  const groups = [];
  for (const row of rows) {
    if (!row.startsWith(" ")) groups.push([row]);
    else groups.at(-1).push(row);
  }
  return groups.map(([key, ...children]) => {
    const indent = children[0]?.search(/\S/) ?? 0;
    return [key, children.map(line => line.slice(indent))];
  });
}

function field(groups, name) {
  const matches = groups.filter(([key]) => key === name + ":");
  assert.equal(matches.length, 1, "Expected one block for " + name);
  return matches[0][1];
}

test("Compose services publish only on loopback and restrict privileges and bind mounts", options, () => {
  const rows = read("docker-compose.yml").split("\n")
    .map(line => line.replace(/(?:^|\s+)#.*$/, "").trimEnd().replace(/['"]/g, ""))
    .filter(Boolean);
  for (const row of rows) {
    assert.doesNotMatch(row, /^\s*(?:(?:network_mode|pid|ipc):\s*host\b|privileged:\s*(?:true|yes|on|1)\b|cap_add:)|\/var\/run\/docker\.sock/i);
  }
  const services = blocks(field(blocks(rows), "services"));
  assert.ok(services.length, "Missing services");
  for (const [name, service] of services) {
    const settings = blocks(service);
    assert.ok(service.includes("read_only: true"), name + " must be read-only");
    assert.ok(field(settings, "cap_drop").includes("- ALL"));
    assert.ok(field(settings, "security_opt").includes("- no-new-privileges:true"));
    const health = field(settings, "healthcheck");
    assert.ok(health.some(line => /^test:\s*\[CMD(?:-SHELL)?,/.test(line)));
    assert.ok(!health.some(line => /^disable:\s*true$/i.test(line)));

    const ports = field(settings, "ports");
    assert.ok(ports.length, "Missing port mappings");
    for (const port of ports) {
      assert.match(port, /^-\s+(?:127\.0\.0\.1|\[::1\]):(?:\d+|\$\{\w+(?::-?\d+)?\}):\d+(?:\/(?:tcp|udp))?$/);
    }

    const mounts = blocks(field(settings, "volumes"));
    assert.ok(mounts.length, "Missing rehearsal mounts");
    for (const [type, mount] of mounts) {
      assert.equal(type, "- type: bind");
      const sources = mount.filter(line => line.startsWith("source:"));
      assert.equal(sources.length, 1);
      assert.match(sources[0], /^source:\s+\$\{LOTTERY_REHEARSAL_DIR:\?[^}]+\}(?:\/[\w-]+)*$/);
      assert.deepEqual(field(blocks(mount), "bind"), ["create_host_path: false"]);
    }
  }
});

// Match a path or its parent directories. A **/ prefix spans zero or more directories.
function ignorePattern(rule) {
  const pattern = rule.replace(/^!|\/$/g, "").replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*\*|\*/g, glob => {
      if (glob === "**/") return "(?:.*/)?";
      return glob === "**" ? ".*" : "[^/]*";
    });
  return new RegExp("^" + pattern + "(?:/|$)");
}

test("Docker context excludes sensitive files, dependencies, models and tests after negations", options, () => {
  const rules = lines(".dockerignore");
  for (const rule of ["**", ".git", "artifacts", "**/node_modules", "server/cache", "server/data",
    ".env", ".env.*", ".codex-tasks", "**/*.test.js", "**/*.test.cjs", "**/*.test.mjs"]) {
    assert.ok(rules.includes(rule), "Missing exclusion " + rule);
  }
  const patterns = rules.map(rule => ({ regex: ignorePattern(rule), exclude: !rule.startsWith("!") }));
  function ignored(file) {
    return patterns.reduce((result, { regex, exclude }) => regex.test(file) ? exclude : result, false);
  }
  assert.equal(ignored("server/server.js"), false, "Runtime allowlist must take effect");
  for (const file of [
    ".git", ".git/HEAD", ".git/config", "artifacts/mc-onnx/python.exe",
    "node_modules/pkg/index.js", "server/node_modules/express/index.js", "product/node_modules/webpack/index.js",
    "server/cache/state.json", "server/cache/lottery_results.csv", "server/data/participants.csv",
    ".env", ".env.local", ".codex-tasks/spec.md", "weights.onnx", "model.safetensors",
    "server/dockerSecurityHygiene.test.js", "server/dockerConfig.test.js"
  ]) assert.ok(ignored(file), "Unexpected build context entry " + file);
});

for (const file of files) {
  test(file + " is clean UTF-8 without workstation paths or credentials", options, () => {
    const raw = read(file);
    // Avoid printing a potential credential in assertion diagnostics.
    assert.ok(!/[\uFEFF\uFFFD]/u.test(raw), "BOM or invalid UTF-8");
    assert.ok(!/[a-z]:\\|file:\/\/|\/(?:Users|home)\/|\\\\/i.test(raw), "Local workstation path");
    assert.ok(!/ghp_|github_pat_|glpat-|sk-|AKIA[0-9A-Z]{16}|BEGIN .*PRIVATE KEY|Bearer\s+|_authToken/i.test(raw),
      "Potential secret or token");
    assert.ok(!/:\/\/[^/\s@]+:[^/\s@]+@|(?:password|secret|token|api_key)["']?\s*[:=]/i.test(raw),
      "Potential embedded credentials");
  });
}
