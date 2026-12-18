const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const http = require("node:http");
const { Writable } = require("node:stream");
const { createApp, isWindowsReservedFilename, validateExactVideoFilename, unlinkFileWithRetry } = require("./server");

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lottery-guard-"));
  const dataDir = path.join(root, "data");
  const cacheDir = path.join(root, "cache");
  const staticDir = path.join(root, "static");
  for (const dir of [dataDir, cacheDir, staticDir]) fs.mkdirSync(dir);
  for (const name of ["participants.csv", "prizes.csv", "pool_quotas.csv"]) {
    fs.copyFileSync(path.join(__dirname, "data", name), path.join(dataDir, name));
  }
  const app = createApp({ dataDir, cacheDir, staticDir, ...options });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await app.closeWatcher();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const api = "http://127.0.0.1:" + server.address().port + "/api";

  const videos = path.join(dataDir, "videos");
  fs.mkdirSync(videos, { recursive: true });
  const uploadUrl = api + "/admin/videos/upload";
  async function upload(filename, body, status) {
    const response = await fetch(uploadUrl, { method: "POST", headers: { "X-File-Name": filename }, body });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result.error));
    if (status === 413) assert.equal(response.headers.get("connection"), "close");
    assert.equal(result.ok, status === 200);
    return result;
  }
  async function remove(filename, status, query = "") {
    const response = await fetch(api + "/admin/videos/" + encodeURIComponent(filename) + query, { method: "DELETE" });
    const result = await response.json();
    assert.equal(response.status, status, filename);
    return result;
  }
  return { api, videos, dataDir, upload, uploadUrl, remove };
}

const locked = code => Object.assign(new Error(code), { code });
const reserved = ["CON.mp4", "nul.webm", "AUX.extra.mp4", "COM1.mov", "LPT9.m4v"];

function lockingFs(errors = []) {
  const calls = [];
  let closed;
  return {
    ...fs, calls,
    createWriteStream(file, options) {
      closed = false;
      calls.push([file, options]);
      const stream = fs.createWriteStream(file, options);
      stream.once("close", () => { closed = true; calls.push("close"); });
      return stream;
    },
    renameSync(src, dest) {
      calls.push("rename");
      if (!closed) throw locked("EBUSY");
      if (errors.length) throw locked(errors.shift());
      fs.renameSync(src, dest);
    },
    unlinkSync(file) {
      calls.push("unlink");
      if (!closed) throw locked("EBUSY");
      fs.unlinkSync(file);
    }
  };
}

test("exclusive UUID upload closes before retrying Windows rename", async t => {
  const videoFs = lockingFs(["EPERM", "EBUSY"]);
  const f = await fixture(t, { videoFs, videoRenameRetryMs: 0 });
  await f.upload("clip.mp4", "video", 200);
  const [[file, options], ...events] = videoFs.calls;
  assert.match(file, /clip\.mp4\.\d+\.[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}\.tmp$/i);
  assert.equal(options.flags, "wx");
  assert.deepEqual(events, ["close", "rename", "rename", "rename"]);
  assert.deepEqual(fs.readdirSync(f.videos), ["clip.mp4"]);
  assert.equal(fs.readFileSync(path.join(f.videos, "clip.mp4"), "utf8"), "video");
});

for (const [name, body, status] of [["oversize", "large", 413], ["empty", "", 400], ["locked", "ok", 500]]) {
  test(name + " upload removes temp only after close", async t => {
    const videoFs = lockingFs(Array(5).fill("EPERM"));
    const f = await fixture(t, { videoFs, maxVideoUploadBytes: 3, videoRenameRetryMs: 0 });
    await f.upload("clip.mp4", body, status);
    const retries = status === 500 ? Array(5).fill("rename") : [];
    assert.deepEqual(videoFs.calls.slice(1), ["close", ...retries, "unlink"]);
    assert.deepEqual(fs.readdirSync(f.videos), []);
  });
}

test("oversize first chunk cleans up a temp created during destroy without an open event", async t => {
  const events = [];
  const videoFs = {
    ...fs,
    createWriteStream(file, options) {
      const stream = new Writable({
        destroy(err, done) {
          events.push("destroy");
          fs.writeFile(file, "", { flag: options.flags }, done);
        }
      });
      stream.once("open", () => events.push("open"));
      stream.once("close", () => events.push("close"));
      return stream;
    },
    unlinkSync(file) {
      fs.unlinkSync(file);
      events.push("unlink");
    }
  };
  const f = await fixture(t, { videoFs, maxVideoUploadBytes: 1 });
  await f.upload("clip.mp4", "large", 413);
  assert.deepEqual(events, ["destroy", "close", "unlink"]);
  assert.deepEqual(fs.readdirSync(f.videos), []);
});

test("aborted upload cleans up after opening its temp file", { timeout: 5000 }, async t => {
  const videoFs = lockingFs();
  const opened = Promise.withResolvers();
  const removed = Promise.withResolvers();
  const f = await fixture(t, { videoFs: {
    ...videoFs,
    createWriteStream(...args) {
      const stream = videoFs.createWriteStream(...args);
      stream.once("open", opened.resolve);
      return stream;
    },
    unlinkSync(file) {
      videoFs.unlinkSync(file);
      removed.resolve();
    }
  } });
  const req = http.request(f.uploadUrl, { method: "POST", headers: { "X-File-Name": "clip.mp4" } });
  req.on("error", opened.reject);
  req.write("partial");
  await opened.promise;
  req.destroy();
  await removed.promise;
  assert.deepEqual(videoFs.calls.slice(1), ["close", "unlink"]);
  assert.deepEqual(fs.readdirSync(f.videos), []);
});

test("exclusive creation collision preserves the unrelated temp file", async t => {
  const f = await fixture(t, { videoFs: {
    ...fs,
    createWriteStream(file, options) {
      fs.writeFileSync(file, "other");
      return fs.createWriteStream(file, options);
    }
  } });
  await f.upload("clip.mp4", "data", 500);
  const [file] = fs.readdirSync(f.videos);
  assert.equal(fs.readFileSync(path.join(f.videos, file), "utf8"), "other");
});

test("cleanup retries locks and accepts missing temp files", async () => {
  const errors = ["EBUSY", "EACCES", "EPERM", "ENOENT"];
  await unlinkFileWithRetry("test", { baseDelayMs: 0, fsImpl: {
    unlinkSync() { throw locked(errors.shift()); }
  } });
  assert.equal(errors.length, 0);
});

test("Windows devices and invalid exact filenames are rejected", async t => {
  for (const value of [undefined, null, 1, ["CON.mp4"]]) assert.equal(isWindowsReservedFilename(value), false);
  const f = await fixture(t);
  for (const name of reserved) await f.upload(name, "video", 400);
  for (const name of [...reserved, "NUL.mp4", "../a.mp4", "a/b.mp4", "a\\b.mp4", "a..b.mp4", ".a.mp4", "x.mp4 "]) {
    await f.remove(name, 400);
  }
  for (const name of ["..", "x\x00.mp4", "x?.mp4", "x".repeat(252) + ".mp4", "  .mp4", "x.mp4."]) {
    assert.equal(validateExactVideoFilename(name).ok, false);
  }
  assert.deepEqual(fs.readdirSync(f.videos), []);
});

test("DELETE preserves spaces, literal percent escapes and version checks", async t => {
  const f = await fixture(t);
  const single = path.join(f.videos, "clip 1.mp4");
  const double = "clip  1.mp4";
  fs.writeFileSync(single, "keep");
  await f.remove(double, 404);
  fs.writeFileSync(path.join(f.videos, double), "delete");
  for (const query of ["?expectedSizeBytes=1", "?expectedMtimeMs=1"]) {
    assert.equal((await f.remove(double, 409, query)).code, "VIDEO_CHANGED");
  }
  await f.remove(double, 200);
  await f.remove("clip%201.mp4", 404);
  assert.deepEqual(fs.readdirSync(f.videos), ["clip 1.mp4"]);
  assert.equal(fs.readFileSync(single, "utf8"), "keep");
});

test("audio serves nested regular files with nosniff and blocks invalid paths and junctions", async t => {
  const f = await fixture(t);
  const root = path.join(f.dataDir, "audio_cache");
  const dir = path.join(root, "packs", "roles-demo", "audio");
  fs.mkdirSync(dir, { recursive: true });
  async function audio(name, status) {
    const response = await fetch(f.api + "/avatar/audio/" + name);
    assert.equal(response.status, status, name);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    return response;
  }
  for (const [ext, type] of [["wav", "audio/wav"], ["mp3", "audio/mpeg"]]) {
    fs.writeFileSync(path.join(dir, "test." + ext), "audio");
    const response = await audio("packs/roles-demo/audio/test." + ext, 200);
    assert.equal(response.headers.get("content-type"), type);
    assert.equal(await response.text(), "audio");
  }
  for (const name of ["", "..%2Ftest.wav", "a%2F.%2Fx.wav", "a%5Cx.wav", ".hidden/x.wav",
    "a//x.wav", "x.txt", "CON.wav", "x%00.wav", "%20.wav", "x%3A.wav", "%2Fx.wav"]) {
    await audio(name, 400);
  }
  fs.mkdirSync(path.join(root, "dir.mp3"));
  await audio("dir.mp3", 404);
  await audio("missing.wav", 404);
  fs.writeFileSync(path.join(f.dataDir, "outside.wav"), "private");
  fs.symlinkSync(f.dataDir, path.join(root, "external"), "junction");
  await audio("external/outside.wav", 404);
});

test("audio and video fail closed when lstat reports a symbolic link", async t => {
  const f = await fixture(t);
  const root = path.join(f.dataDir, "audio_cache");
  fs.mkdirSync(root, { recursive: true });
  const files = [path.join(root, "link.wav"), path.join(f.videos, "link.mp4")];
  for (const file of files) fs.writeFileSync(file, "private");
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file, ...args) => {
    const stat = lstat(file, ...args);
    if (files.includes(file)) stat.isSymbolicLink = () => true;
    return stat;
  });
  await f.remove("link.mp4", 404);
  const response = await fetch(f.api + "/avatar/audio/link.wav");
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");

  // Also exercise real file links when Windows grants symlink privileges.
  fs.lstatSync.mock.restore();
  const outside = path.join(f.dataDir, "outside.wav");
  fs.writeFileSync(outside, "private");
  try {
    fs.symlinkSync(outside, path.join(root, "real.wav"), "file");
    fs.symlinkSync(outside, path.join(f.videos, "real.mp4"), "file");
  } catch (err) {
    if (err.code === "EPERM" && process.platform === "win32") return;
    throw err;
  }
  await f.remove("real.mp4", 404);
  assert.equal((await fetch(f.api + "/avatar/audio/real.wav")).status, 404);
  assert.equal(fs.readFileSync(outside, "utf8"), "private");
});
