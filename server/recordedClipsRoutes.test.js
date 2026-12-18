"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { createApp } = require("./server");
const { DEFAULT_MAX_FILE_BYTES } = require("./recordedClipsStore");

// 100 ms of mono 8 kHz PCM, two MPEG-1 frames and a short Opus stream.
const wav = Buffer.concat([
  Buffer.from("524946466406000057415645666d74201000000001000100401f0000803e0000020010006461746140060000", "hex"),
  Buffer.alloc(1600)
]);
const frame = Buffer.alloc(417);
frame.write("fffb9000", "hex");
const mp3 = Buffer.concat([frame, frame]);
function page(seq, flags, granule, packet) {
  const header = Buffer.alloc(28);
  header.write("OggS");
  header[5] = flags;
  header.writeBigInt64LE(BigInt(granule), 6);
  header.writeUInt32LE(seq, 18);
  header[26] = 1;
  header[27] = packet.length;
  return Buffer.concat([header, packet]);
}
const ogg = Buffer.concat([
  page(0, 2, 0, Buffer.concat([Buffer.from("OpusHead\x01\x01"), Buffer.alloc(9)])),
  page(1, 0, 0, Buffer.from("OpusTags")),
  page(2, 4, 960, Buffer.from([0xf8, 0xff, 0xfe]))
]);

async function fixture(t, rehearsal = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clip-http-"));
  const dataDir = path.join(root, "data");
  const cacheDir = path.join(root, "cache");
  const staticDir = path.join(root, "static");
  for (const dir of [dataDir, cacheDir, staticDir]) fs.mkdirSync(dir);
  for (const name of ["participants.csv", "prizes.csv", "pool_quotas.csv"]) {
    fs.copyFileSync(path.join(__dirname, "data", name), path.join(dataDir, name));
  }
  const avatarBridge = { getCachedStatus: () => ({ online: false, checkedAt: Date.now() }) };
  const app = createApp({ dataDir, cacheDir, staticDir, rehearsal, avatarBridge, offline: true });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await app.closeWatcher();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const api = origin + "/api";
  const url = api + "/recorded-clips";
  const admin = () => json(api + "/state?view=admin");
  const upload = (name, label) => json(url, {
    method: "POST", body: wav, headers: {
      "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(name),
      ...(label && { "X-Clip-Label": encodeURIComponent(label) })
    }
  }, 201);
  const post = (route, body, status) => json(api + route, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  }, status);
  const control = (body, status) => post("/admin/avatar/control", body, status);
  const remove = (id, status) => json(url + "/" + id, { method: "DELETE" }, status);
  return { origin, api, url, admin, upload, post, control, remove, dir: path.join(dataDir, "recorded_clips") };
}

async function json(url, options, status = 200) {
  const response = await fetch(url, options);
  const body = await response.json();
  assert.equal(response.status, status, body.error);
  if (status >= 400) {
    assert.equal(body.ok, false);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  }
  return body;
}

test("startup and catalog reads leave missing clip directories untouched and rehearsals isolated", async t => {
  const live = await fixture(t);
  const rehearsal = await fixture(t, { enableDevices: false });
  for (const app of [live, rehearsal]) {
    assert.equal(fs.existsSync(app.dir), false);
    const response = await fetch(app.url);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { clips, limits } = await response.json();
    assert.deepEqual(clips, []);
    assert.equal(limits.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
    assert.deepEqual((await app.admin()).recordedClips, []);
    assert.equal(fs.existsSync(app.dir), false);
  }
  const { clip } = await live.upload("live.wav");
  assert.deepEqual((await json(rehearsal.url)).clips, []);
  await json(rehearsal.origin + clip.url, {}, 404);
  const other = await rehearsal.upload("rehearsal.wav");
  assert.deepEqual((await live.admin()).recordedClips, [clip]);
  await json(live.origin + other.clip.url, {}, 404);
  fs.writeFileSync(path.join(live.dir, "external.wav"), wav);
  assert.equal((await live.admin()).recordedClips.length, 1);
  assert.equal((await json(live.url)).clips.length, 2);
  assert.equal((await live.admin()).recordedClips.length, 2);
});

test("binary clips accept supported formats, sanitize labels and decode each source once", async t => {
  const h = await fixture(t);
  const result = await h.upload("音效.wav", "  舞台\u0001  %20   音效 ");
  assert.equal(result.clip.label, "舞台 %20 音效");
  assert.deepEqual(result.clips, [result.clip]);
  for (const [ext, type, body] of [
    ["mp3", "audio/mpeg", mp3], ["ogg", "audio/ogg", ogg], ["wav", "audio/x-wav; charset=binary", wav],
    ["wav", "audio/wav", wav], ["mp3", "audio/mp3", mp3], ["wav", "", wav]
  ]) {
    const response = await json(h.url + "?filename=sample." + ext + "&label=Hello%2520World", {
      method: "POST", headers: type ? { "Content-Type": type } : {}, body
    }, 201);
    assert.equal(response.ok, true);
    assert.equal(response.clip.label, "Hello%20World");
    assert.equal(response.clip.ext, "." + ext);
    const file = await fetch(h.origin + response.clip.url);
    assert.equal(file.headers.get("content-type"), response.clip.mime);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), body);
  }
});

test("clip routes enforce Host, Origin and exact binary exceptions before parsing JSON", async t => {
  const { url, origin } = await fixture(t);
  for (const [method, suffix] of [["GET", ""], ["POST", ""], ["DELETE", "/id"], ["GET", "/files/a.wav"]]) {
    const target = url + suffix;
    const response = await fetch(target, { method, headers: { Origin: "https://example.org" } });
    assert.equal(response.status, 403);
    // Use node:http because fetch replaces the supplied Host.
    const req = http.request(target, { method, headers: { Host: "example.org" } });
    req.end();
    const [res] = await once(req, "response");
    res.resume();
    assert.equal(res.statusCode, 403);
  }
  const preflight = await fetch(url, { method: "OPTIONS", headers: { Origin: origin } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers"), /X-Clip-Label/);
  for (const type of ["application/json", "multipart/form-data", "text/plain", "audio/flac"]) {
    const result = await json(url, { method: "POST", headers: { "Content-Type": type }, body: wav }, 415);
    assert.equal(result.code, "UNSUPPORTED_MEDIA_TYPE");
  }
  for (const suffix of ["/files/a.wav", "-other", "/upload"]) {
    await json(url + suffix, { method: "POST", body: wav }, 415);
  }
  for (const [suffix, headers, code] of [
    ["", { "X-File-Name": "%GG" }, "INVALID_FILENAME"],
    ["", { "X-File-Name": "..%2Fsecret.wav" }, "INVALID_FILENAME"],
    ["?filename=x.wav", { "X-Clip-Label": "%GG" }, "INVALID_INPUT"],
    ["?filename=a.wav&filename=b.wav", {}, "INVALID_FILENAME"],
    ["?filename=a.wav&label=a&label=b", {}, "INVALID_INPUT"]
  ]) {
    assert.equal((await json(url + suffix, { method: "POST", body: wav, headers }, 400)).code, code);
  }
  const bad = await json(url + "?filename=bad.wav", { method: "POST", body: Buffer.from("bad") }, 400);
  assert.equal(bad.code, "INVALID_AUDIO");
});

test("chunked upload over 20 MiB returns JSON 413 without a socket reset or partial file", async t => {
  const { url, dir } = await fixture(t);
  async function* chunks() {
    const chunk = Buffer.alloc(64 * 1024);
    for (let sent = 0; sent <= DEFAULT_MAX_FILE_BYTES; sent += chunk.length) yield chunk;
  }
  const result = await json(url + "?filename=huge.wav", { method: "POST", duplex: "half", body: chunks() }, 413);
  assert.equal(result.code, "FILE_TOO_LARGE");
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("clip files serve exact bytes, validators and HEAD with bounded and unsatisfiable ranges", async t => {
  const h = await fixture(t);
  const { clip } = await h.upload("test.wav");
  const url = h.origin + clip.url;
  for (const method of ["GET", "HEAD"]) {
    for (const [headers, status] of [
      [{}, 200], [{ Range: "bytes=0-15" }, 206], [{ Range: "bytes=0-15", "If-Range": clip.etag }, 206],
      [{ Range: "bytes=0-15", "If-Range": '"stale"' }, 200], [{ Range: "bytes=9999-" }, 416]
    ]) {
      const response = await fetch(url, { method, headers });
      assert.equal(response.status, status);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("accept-ranges"), "bytes");
      if (status === 416) {
        assert.equal(response.headers.get("content-range"), "bytes */" + wav.length);
      } else {
        assert.equal(response.headers.get("etag"), clip.etag);
        assert.equal(response.headers.get("content-length"), String(status === 206 ? 16 : wav.length));
        if (status === 206) assert.equal(response.headers.get("content-range"), "bytes 0-15/" + wav.length);
      }
      const body = method === "HEAD" || status === 416 ? Buffer.alloc(0) : status === 206 ? wav.subarray(0, 16) : wav;
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), body);
    }
  }
  await json(h.url + "/files/..%2Fprivate.wav", {}, 400);
  await json(h.url + "/files/missing.wav", {}, 404);
});

async function events(api) {
  const response = await fetch(api + "/events", { signal: AbortSignal.timeout(10000) });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return async (event, match) => {
    for (;;) {
      while (!buffer.includes("\n\n")) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        buffer += value;
      }
      const end = buffer.indexOf("\n\n");
      const message = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (!message.startsWith("event: " + event + "\n")) continue;
      const data = JSON.parse(message.split("\ndata: ")[1]);
      if (match(data)) return data;
    }
  };
}

test("SSE announces mutations, Stage gets only an opaque URL and protected clips cannot be deleted", async t => {
  const h = await fixture(t);
  const next = await events(h.api);
  const stageId = "clip-stage";
  assert.equal((await h.post("/stage/presence", { stageId })).primary, true);
  const { clip } = await h.upload("private-voice.wav", "Staff only");
  const update = await next("update", data => data.reason === "recorded-clip-upload");
  const admin = await h.admin();
  assert.deepEqual(admin.recordedClips, [clip]);
  assert.equal(admin.recordedClipsRevision, 1);
  const cmd = { action: "play-recorded-clip", clipId: clip.id };
  assert.equal((await h.control({ ...cmd, expectedPlaybackRevision: "old" }, 409)).code, "STALE_SPEECH");
  const result = await h.post("/admin/avatar/control?view=stage", {
    ...cmd, expectedPlaybackRevision: admin.director.playbackRevision, url: "https://example.org/fake"
  });
  const play = await next("mc", data => data.type === "play");
  assert.equal(play.stageId, stageId);
  assert.equal(play.cueId, result.cueId);
  assert.equal(play.text, "");
  assert.deepEqual(play.segments, []);
  assert.match(play.audioUrl, /^\/api\/recorded-clips\/files\//);
  assert.deepEqual(Buffer.from(await (await fetch(h.origin + play.audioUrl)).arrayBuffer()), wav);
  const stage = await json(h.api + "/state?view=stage");
  for (const value of [update, play, result, stage]) {
    assert.doesNotMatch(JSON.stringify(value), /recordedClips|private-voice|Staff only|example\.org/);
  }
  const protect = async id => assert.equal((await h.remove(id, 409)).code, "CLIP_PROTECTED");
  await protect(clip.id);
  const queued = (await h.upload("second.wav")).clip;
  assert.equal((await h.control({ ...cmd, clipId: queued.id })).waiting, true);
  await protect(queued.id);
  const report = event => h.post("/stage/mc", { event, stageId, cueId: play.cueId, seq: play.seq });
  assert.equal((await report("started")).accepted, true);
  await protect(clip.id);
  assert.equal((await report("failed")).accepted, true);
  await protect(clip.id);
  await h.control({ action: "skip" });
  const removed = await h.remove(clip.id, 200);
  assert.equal(removed.filename, clip.filename);
  assert.equal(removed.id, clip.id);
  assert.deepEqual(removed.clips, [queued]);
  await next("update", data => data.reason === "recorded-clip-delete");
  const after = await h.admin();
  assert.deepEqual(after.recordedClips, [queued]);
  assert.equal(after.recordedClipsRevision, 3);
  await json(h.origin + play.audioUrl, {}, 404);
  assert.equal((await h.remove(clip.id, 404)).code, "NOT_FOUND");
  assert.equal((await h.remove("bad", 400)).code, "INVALID_CLIP_ID");
  assert.equal((await h.control(cmd, 404)).code, "NOT_FOUND");
});

test("recorded control validates IDs and blocks 3A, video, human, hidden and panic playback", async t => {
  const h = await fixture(t);
  await h.post("/stage/presence", { stageId: "primary" });
  const { clip } = await h.upload("custom.wav");
  const action = "play-recorded-clip";
  for (const clipId of ["", "  ", 1, {}, "invalid"]) {
    assert.equal((await h.control({ action, clipId }, 400)).code, "INVALID_CLIP_ID");
  }
  const blocked = () => h.control({ action, clipId: clip.id }, 409);
  for (const mode of ["audio", "video", "human"]) {
    await h.control({ action: "set-mode", mode });
    await blocked();
  }
  await h.control({ action: "set-mode", mode: "manual" });
  await h.control({ action: "set-slot", slotOverride: "hidden" });
  await blocked();
  await h.control({ action: "set-slot", slotOverride: "auto" });
  await h.control({ action, clipId: clip.id });
  await h.control({ action: "panic-hide" });
  await blocked();
  await h.remove(clip.id, 200);
});
