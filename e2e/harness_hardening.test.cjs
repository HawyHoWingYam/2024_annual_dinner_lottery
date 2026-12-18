"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { prepareFixture } = require("./show-server.cjs");

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-e2e-"));
  t.after(() => fs.rmSync(dir, { recursive:true, maxRetries:3 }));
  return dir;
}

function resumed(t) {
  const root = temp(t);
  fs.writeFileSync(path.join(root, "synthetic.only"), "isolated");
  fs.mkdirSync(path.join(root, "data"));
  return root;
}

test("fresh and resumed synthetic fixture", async t => {
  const root = temp(t);
  const first = await prepareFixture(root);
  assert(fs.statSync(first.dataDir).isDirectory());
  assert.deepEqual(await prepareFixture(root), first);
  fs.mkdirSync(first.cacheDir);
  assert.deepEqual(await prepareFixture(root), first);
});

test("marker must be a regular file containing exactly isolated", async t => {
  const root = resumed(t);
  const marker = path.join(root, "synthetic.only");
  fs.writeFileSync(marker, "isolated\n");
  await assert.rejects(prepareFixture(root), assert.AssertionError);
  fs.unlinkSync(marker);
  fs.mkdirSync(marker);
  await assert.rejects(prepareFixture(root), /Invalid fixture type/);
});

for (const dir of ["data", "results", "data/videos", "data/audio_cache", "data/audio_cache/packs"]) {
  test("reject junction or directory link at " + dir, async t => {
    const root = resumed(t);
    const target = path.join(root, dir);
    if (dir === "data") fs.rmdirSync(target);
    fs.mkdirSync(path.dirname(target), {recursive:true});
    fs.symlinkSync(temp(t), target, "junction");
    await assert.rejects(prepareFixture(root), /Linked fixture path/);
  });
}

for (const file of ["synthetic.only", "data/participants.csv", "results/state.json", "demo-voices", "demo-backup"]) {
  test("reject linked " + file, async t => {
    const root = resumed(t);
    const outside = path.join(temp(t), "external");
    fs.writeFileSync(outside, "isolated");
    fs.mkdirSync(path.join(root, "results"));
    const target = path.join(root, file);
    if (file === "synthetic.only") fs.unlinkSync(target);
    try {
      fs.symlinkSync(outside, target, "file");
    } catch (error) {
      if (process.platform !== "win32" || error.code !== "EPERM") throw error;
      // Windows without CreateSymbolicLink privilege. Exercise the same lstat gate.
      t.diagnostic("File symlink privilege unavailable; using a real junction at the file path");
      fs.symlinkSync(path.dirname(outside), target, "junction");
    }
    await assert.rejects(prepareFixture(root), /Linked fixture path/);
  });
}

test("shutdown listeners share one teardown even when events overlap", () => {
  // Isolate signal handlers and process.exit from the test runner.
  const child = spawnSync(process.execPath, ["-e", `
    const assert = require("node:assert/strict");
    const { registerShutdown } = require("./show-server.cjs");
    const calls = [];
    const app = { closeWatcher: async () => calls.push("watcher") };
    const server = {
      closeAllConnections: () => calls.push("connections"),
      close(done) { calls.push("server"); done(); }
    };
    const exit = process.exit.bind(process);
    process.exit = code => {
      assert.equal(code, 0);
      assert.deepEqual(calls, ["watcher", "connections", "server"]);
      exit(0);
    };
    registerShutdown(app, server);
    assert.equal(process.stdin.isPaused(), false);
    const inputs = [[process.stdin, ["data", "end", "close"]], [process, ["SIGTERM", "SIGINT"]]];
    for (const [source, events] of inputs) {
      for (const event of events) {
        const handler = source.listeners(event).find(fn => fn.name === "shutdown");
        assert.ok(handler, event);
        handler();
      }
    }
    process.exitCode = 1;
  `], { cwd:__dirname, encoding:"utf8", timeout:5000, windowsHide:true });
  assert.equal(child.status, 0, child.stderr);
});

for (const name of ["show-server.cjs", "console_load_server.cjs"]) {
  for (const input of ["", "stop\n"]) {
    test(name + (input ? " stop plus EOF" : " stdin EOF"), async t => {
      const root = temp(t), dist = temp(t);
      fs.writeFileSync(path.join(dist, "mc-voice-worklet.js"), "");
      const args = [path.join(__dirname, name), root, dist, "0", "5173",
        name === "show-server.cjs" ? "5001" : "stage"];
      const child = spawn(process.execPath, args, { windowsHide:true });
      const closed = once(child, "close");
      let output = "", ready = false;
      let timer = setTimeout(() => child.kill(), 30000);
      child.stderr.on("data", chunk => { output += chunk; });
      child.stdout.on("data", chunk => {
        output += chunk;
        if (!ready && /READY \d+/.test(output)) {
          ready = true;
          clearTimeout(timer);
          timer = setTimeout(() => child.kill(), 6000);
          child.stdin.end(input);
        }
      });
      try {
        const [code] = await closed;
        assert(ready, output);
        assert.equal(code, 0, output);
      } finally {
        clearTimeout(timer);
      }
    });
  }
}
