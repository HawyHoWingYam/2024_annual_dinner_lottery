const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "../../..");

function evaluateConfig(file, stubs) {
  const filename = path.join(root, "product", file);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module,
    __dirname: path.dirname(filename),
    require(id) {
      assert.ok(Object.hasOwn(stubs, id), "Unexpected dependency: " + id);
      return stubs[id];
    }
  }, { filename });
  return module.exports;
}

test("webpack development server and API proxies use IPv4 loopback", () => {
  const calls = [];
  const config = evaluateConfig("webpack.dev.js", {
    "webpack-merge": { merge: (base, dev) => ({ ...base, ...dev }) },
    "./webpack.config": {},
    "../server/server.js": { run: (...args) => calls.push(args) }
  });
  assert.deepEqual(calls, [[18888, "n"]]);
  assert.equal(config.mode, "development");
  assert.equal(config.devtool, "eval-source-map");
  const { devServer } = config;
  assert.equal(devServer.host, "127.0.0.1");
  assert.equal(devServer.allowedHosts, "auto");
  assert.equal(devServer.port, 9000);
  assert.equal(devServer.hot, true);
  assert.equal(devServer.compress, false);
  assert.equal(devServer.open, true);
  assert.ok(Array.isArray(devServer.proxy) && devServer.proxy.length > 0);
  for (const proxy of devServer.proxy) {
    assert.equal(proxy.target, "http://127.0.0.1:18888");
    assert.deepEqual([...proxy.context], ["/api", "/server/data"]);
  }
});

test("production webpack excludes dev server, eval devtools and worker PNGs", () => {
  class Plugin {}
  class CopyPlugin {
    constructor({ patterns }) {
      this.patterns = patterns;
    }
  }
  const config = evaluateConfig("webpack.config.js", {
    path,
    webpack: { BannerPlugin: Plugin },
    "clean-webpack-plugin": { CleanWebpackPlugin: Plugin },
    "html-webpack-plugin": Plugin,
    "copy-webpack-plugin": CopyPlugin
  });
  assert.doesNotMatch(fs.readFileSync(path.join(root, "product/webpack.config.js"), "utf8"), /webpack-dev-server/);
  assert.equal(config.devServer, undefined);
  assert.doesNotMatch(String(config.devtool), /eval/i);
  const patterns = config.plugins
    .filter(plugin => plugin instanceof CopyPlugin)
    .flatMap(plugin => plugin.patterns);
  for (const filename of ["mc-voice-worker.js", "mc-voice-worklet.js"]) {
    assert.ok(!patterns.some(pattern => pattern.to === filename), filename);
  }
  const workers = patterns.filter(pattern => pattern.from === "src/worker");
  assert.ok(workers.length > 0);
  for (const worker of workers) {
    assert.ok(worker.globOptions.ignore.includes("**/*.png"));
  }
});

function hasRigRequirements(baseDir = root) {
  return fs.existsSync(path.join(baseDir, "scripts/requirements-rig.txt"));
}

const voiceFiles = [
  "server/scripts/requirements-offline-tts-gpu.txt",
  "server/scripts/requirements-voice-gpu.txt",
  "server/scripts/requirements-voice.txt"
];

function readPins(file) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  const pins = source.split(/\r?\n/).filter(line => line.trim() && !line.trimStart().startsWith("#"));
  assert.ok(pins.length > 0, file);
  for (const pin of pins) {
    assert.match(pin, /^[A-Za-z0-9._-]+==[A-Za-z0-9.+_-]+$/, file + ": " + pin);
  }
  return { source, pins };
}

test("rig requirements document both Python versions and preserve exact pins", t => {
  if (!hasRigRequirements()) {
    t.skip("sparse checkout without scripts/requirements-rig.txt");
    return;
  }
  const { source, pins } = readPins("scripts/requirements-rig.txt");
  assert.ok(source.startsWith("# Validated with Python 3.11 / 3.12 on Windows x64."));
  assert.doesNotMatch(source, /3\.11\.5/);
  assert.deepEqual(pins, ["numpy==2.1.3", "Pillow==12.2.0"]);
});

test("voice requirements use exact pins and isolate Blackwell PyTorch from ONNX", t => {
  if (!hasRigRequirements() && !voiceFiles.every(file => fs.existsSync(path.join(root, file)))) {
    t.skip("sparse checkout without Python requirements files");
    return;
  }
  const [blackwellFile, gpuFile, cpuFile] = voiceFiles;
  const { pins } = readPins(blackwellFile);
  assert.deepEqual(pins.sort(), [
    "torch==2.11.0+cu128", "torchaudio==2.11.0+cu128", "torchvision==0.26.0+cu128",
    "transformers==5.27.1", "pycantonese==5.0.0", "numpy==2.5.5", "scipy==1.18.1",
    "soundfile==0.13.1", "safetensors==0.8.0", "tokenizers==0.23.3",
    "huggingface_hub==2.8.0", "pyloudnorm==0.1.1", "PyYAML==6.0.5", "pillow==13.0.0"
  ].sort());
  const gpu = readPins(gpuFile);
  assert.ok(gpu.pins.includes("onnxruntime-gpu==1.23.2"));
  assert.ok(!gpu.pins.some(pin => /^torch/i.test(pin)));
  readPins(cpuFile);
});

if (process.env.SKIP_SPARSE_SELF_TEST !== "1") {
  test("sparse checkout without scripts/requirements-rig.txt skips only requirements checks", t => {
    function runCheckout(withRig) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "webpack-checkout-"));
      t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
      const product = path.join(tmp, "product");
      const copiedTest = path.join(product, "src/lottery", path.basename(__filename));
      fs.mkdirSync(path.dirname(copiedTest), { recursive: true });
      fs.copyFileSync(__filename, copiedTest);
      for (const file of ["webpack.dev.js", "webpack.config.js"]) {
        fs.copyFileSync(path.join(root, "product", file), path.join(product, file));
      }
      if (withRig) {
        fs.mkdirSync(path.join(tmp, "scripts"));
        fs.writeFileSync(path.join(tmp, "scripts/requirements-rig.txt"),
          "# Validated with Python 3.11 / 3.12 on Windows x64.\nnumpy==2.1.3\nPillow==12.2.0\n");
        fs.mkdirSync(path.join(tmp, "server/scripts"), { recursive: true });
        fs.writeFileSync(path.join(tmp, voiceFiles[1]), "onnxruntime-gpu==1.23.2\n");
        fs.writeFileSync(path.join(tmp, voiceFiles[2]), "onnxruntime==1.23.2\n");
      }
      assert.equal(hasRigRequirements(tmp), withRig);
      const env = { ...process.env, SKIP_SPARSE_SELF_TEST: "1" };
      // Start an independent test runner with human-readable output.
      delete env.NODE_TEST_CONTEXT;
      const result = spawnSync(process.execPath, ["--test", copiedTest], {
        cwd: product, encoding: "utf8", windowsHide: true, env
      });
      assert.ifError(result.error);
      return result;
    }

    const sparse = runCheckout(false);
    assert.equal(sparse.status, 0, sparse.stdout + sparse.stderr);
    assert.match(sparse.stdout, /pass 2\b/);
    assert.match(sparse.stdout, /fail 0\b/);
    assert.match(sparse.stdout, /skipped 2\b/);
    assert.match(sparse.stdout, /sparse checkout without scripts\/requirements-rig\.txt/);
    assert.match(sparse.stdout, /sparse checkout without Python requirements files/);

    const missingBlackwell = runCheckout(true);
    assert.notEqual(missingBlackwell.status, 0);
    assert.match(missingBlackwell.stdout, /fail 1\b/);
    assert.match(missingBlackwell.stdout, /skipped 0\b/);
    assert.match(missingBlackwell.stdout, /ENOENT.*requirements-offline-tts-gpu\.txt/);
  });
}
