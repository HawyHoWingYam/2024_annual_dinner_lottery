"use strict";

// Private fixture only. Nothing is installed in the product server.
const assert = require("node:assert/strict");
const { AsyncLocalStorage } = require("node:async_hooks");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { prepareFixture } = require("./show-server.cjs");
const { createApp } = require("../server/server");
const { audioInfo, timedSegments } = require("../server/audioFormat");
const { createPackStore, reviewToken } = require("../server/audioPacks");
const { digest } = require("../server/speechPlan");
const csv = require("../server/csvData");

// The regular fixture deduplicates every cue into one identical MP3. Repeat
// only whole, already encoded test bursts to make a full traversal observable.
async function spreadTones(root, dataDir) {
  const cache = path.join(dataDir, "audio_cache");
  assert.equal(fs.readFileSync(path.join(root, "synthetic.only"), "utf8"), "isolated");
  assert.equal(fs.readFileSync(path.join(cache, ".synthetic-testing"), "utf8"), "synthetic");
  const original = path.join(cache, "packs", "edge-synthetic-1");
  const manifest = JSON.parse(fs.readFileSync(path.join(original, "manifest.json"), "utf8"));
  assert.equal(manifest.synthetic, true);
  assert.equal(manifest.channel, "edge");
  const hash = manifest.entries[0].sha256;
  assert(manifest.entries.every(e => e.sha256 === hash && e.ext === "mp3"));
  const tone = fs.readFileSync(path.join(original, "audio", hash + ".mp3"));
  const burst = tone.subarray(0, tone.length / 6);
  assert.equal(digest(tone), hash);
  assert(Buffer.concat(Array(6).fill(burst)).equals(tone));
  manifest.version = "console-tones";
  const source = path.join(root, "console-tones");
  fs.mkdirSync(source);
  fs.mkdirSync(path.join(source, "audio"));
  const variants = Array.from({length: 12}, (_, i) => {
    const data = Buffer.concat(Array(i + 6).fill(burst));
    const sha256 = digest(data);
    const { durationMs } = audioInfo(data, "mp3");
    fs.writeFileSync(path.join(source, "audio", sha256 + ".mp3"), data, {flag: "wx"});
    return { durationMs, sha256 };
  });
  const used = new Map();
  for (const entry of manifest.entries) {
    if (!used.has(entry.takeId)) used.set(entry.takeId, variants[used.size % variants.length]);
    Object.assign(entry, used.get(entry.takeId));
    entry.segments = timedSegments(entry.spokenText, entry.durationMs);
    entry.approval = reviewToken(entry);
  }
  assert.equal(new Set(manifest.entries.map(e => e.sha256)).size, variants.length);
  fs.writeFileSync(path.join(source, "manifest.json"), JSON.stringify(manifest), {flag: "wx"});
  await createPackStore(cache).importPack(source, {
    edgeOnly: true, synthetic: true,
    awardsSections: csv.loadAwardsFile(dataDir).sections, prizes: csv.loadDataFiles(dataDir).prizes
  });
  return cache;
}

function monitor(cache) {
  const context = new AsyncLocalStorage();
  const operations = [];
  const requests = [];
  // Observe the API used in audioPacks.readBytes, not lower-level reads of
  // its descriptor. A sendFile stream is a separate delivery, not a second
  // blocking verification of the selected clip.
  for (const name of ["readFileSync", "lstatSync", "statSync", "readdirSync", "createReadStream"]) {
    const original = fs[name];
    fs[name] = function (file, ...args) {
      if (typeof file !== "string" || !file.startsWith(cache + path.sep)) {
        return original.call(this, file, ...args);
      }
      const rel = file.slice(cache.length + 1).split(path.sep).join("/");
      const scope = context.getStore();
      const event = { at: Date.now(), request: scope && !scope.done ? scope.id : null, name, file: rel };
      const start = performance.now();
      try {
        const result = original.call(this, file, ...args);
        if (name === "readFileSync") event.bytes = Buffer.byteLength(result);
        return result;
      } catch (error) {
        event.error = error.code || "failed";
        throw error;
      } finally {
        event.ms = +(performance.now() - start).toFixed(4);
        operations.push(event);
      }
    };
  }
  return app => {
    assert(operations.some(op => op.name === "readFileSync" && op.file === "packs/edge.json"),
      "Audio probe did not observe the initial synthetic pack load");
    return http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/_console-load") {
        res.writeHead(200, {"Content-Type":"application/json", "Cache-Control":"no-store"});
        res.end(JSON.stringify({ time: Date.now(), operations, requests }));
        return;
      }
      const url = new URL(req.url, "http://127.0.0.1");
      const route = url.pathname === "/api/state" ? url.pathname + "?" + url.searchParams.get("view") : url.pathname;
      const row = { id: requests.length, at: Date.now(), route, method: req.method };
      requests.push(row);
      const start = performance.now();
      res.once("finish", () => {
        row.done = Date.now();
        row.status = res.statusCode;
        row.ms = +(performance.now() - start).toFixed(3);
      });
      context.run(row, () => app(req, res));
    });
  };
}

async function boot() {
  const [folder, dist, port, studioPort, role] = process.argv.slice(2);
  const root = fs.realpathSync.native(folder);
  assert.equal(path.dirname(root), fs.realpathSync.native(os.tmpdir()));
  assert.match(path.basename(root), /^mc-e2e-[\w-]+$/);
  assert(!fs.lstatSync(folder).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(root), []);
  assert(["stage", "studio"].includes(role));
  assert(fs.existsSync(path.join(dist, "mc-voice-worklet.js")));
  const { dataDir, cacheDir } = await prepareFixture(root);
  const cache = await spreadTones(root, dataDir);
  process.env.MC_NO_STUDIO = role === "stage" ? "1" : "0";
  process.env.MC_NO_VOICE = "1";
  // The temporary parent can use a Windows 8.3 alias. Match the same
  // canonical parent that createApp uses for audioPacks.
  const observedCache = path.join(fs.realpathSync.native(dataDir), "audio_cache");
  assert.equal(fs.realpathSync.native(cache), observedCache);
  const instrument = monitor(observedCache);
  const app = createApp({ dataDir, cacheDir, staticDir: dist, watchFiles: true,
    offline: true, rehearsal: { enableDevices:false },
    live2dStudioUrl: "http://127.0.0.1:" + Number(studioPort) });
  const server = instrument(app);
  server.listen(Number(port), "127.0.0.1", () => console.log("READY " + server.address().port));
  process.stdin.once("data", async () => {
    await app.closeWatcher();
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}

if (require.main === module) boot().catch(error => { console.error(error); process.exit(1); });
