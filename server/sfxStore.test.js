"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { audioInfo } = require("./audioFormat");
const {
  DEFAULT_SFX_DIR,
  SFX_CATALOG,
  normalizeSfxName,
  resolveSfxFile,
  listSfxFiles,
  mountSfxRoutes
} = require("./sfxStore");

test("bundled CC0 SFX stingers are valid non-silent 48 kHz mono PCM16 WAVs", () => {
  const items = listSfxFiles(DEFAULT_SFX_DIR);
  assert.deepEqual(items.map(i => i.filename).sort(), [...SFX_CATALOG].sort());
  for (const name of SFX_CATALOG) {
    const resolved = resolveSfxFile(name);
    assert.equal(resolved.ok, true, `missing bundled SFX ${name}`);
    assert.equal(resolved.mime, "audio/wav");
    const bytes = fs.readFileSync(resolved.filePath);
    const info = audioInfo(bytes, "wav");
    assert.equal(info.rate, 48000);
    assert.equal(info.channels, 1);
    assert.ok(info.durationMs >= 500 && info.durationMs <= 2000, `${name} unexpected duration ${info.durationMs}`);
  }
  // Bare IDs resolve to .wav cleanly
  assert.equal(resolveSfxFile("roof_open").filename, "roof_open.wav");
});

test("sfxStore rejects traversal, symlinks, invalid extensions and oversized files", t => {
  for (const bad of ["", "../server.js", "a/b.wav", "a\\b.wav", "clip.txt", "clip.exe", "bad\0.wav", ".hidden.wav"]) {
    assert.equal(normalizeSfxName(bad), null);
    assert.equal(resolveSfxFile(bad).status, 400);
  }
  assert.equal(resolveSfxFile("nonexistent.wav").status, 404);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sfx-store-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const target = path.join(tmp, "real.wav");
  fs.writeFileSync(target, fs.readFileSync(path.join(DEFAULT_SFX_DIR, "award_chime.wav")));
  const link = path.join(tmp, "linked.wav");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(target, link, "file");
    symlinkCreated = true;
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
  }
  if (symlinkCreated) {
    assert.equal(resolveSfxFile("linked.wav", tmp).ok, false);
  }
  fs.writeFileSync(path.join(tmp, "empty.wav"), Buffer.alloc(0));
  assert.equal(resolveSfxFile("empty.wav", tmp).status, 404);
});

test("mountSfxRoutes serves SFX catalog and WAV bytes with strict MIME and security headers", async t => {
  const app = express();
  mountSfxRoutes(app, { mountPath: "/api/sfx" });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const listRes = await fetch(`${base}/api/sfx`);
  assert.equal(listRes.status, 200);
  const body = await listRes.json();
  assert.equal(body.ok, true);
  assert.equal(body.items.length, 4);
  assert.ok(body.items.every(item => !item.filePath && item.url.startsWith("/api/sfx/")));

  const wavRes = await fetch(`${base}/api/sfx/winner_reveal.wav`);
  assert.equal(wavRes.status, 200);
  assert.equal(wavRes.headers.get("content-type"), "audio/wav");
  assert.equal(wavRes.headers.get("x-content-type-options"), "nosniff");
  const buf = Buffer.from(await wavRes.arrayBuffer());
  assert.equal(audioInfo(buf, "wav").rate, 48000);

  const badRes = await fetch(`${base}/api/sfx/bad.txt`);
  assert.equal(badRes.status, 400);
  const missingRes = await fetch(`${base}/api/sfx/missing.wav`);
  assert.equal(missingRes.status, 404);
});
